use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use tauri::ipc::{Channel, Response};
use tauri::State;
use unrealfs::UeEnvironment;
use unrealfs::components::Placement;
use unrealfs::skeletal_mesh::{Bone, MaterialSlot, Section, Socket};

use crate::error::CommandError;
use crate::catalog::{CatalogState, UnrealClip, entry_closure_rel, entry_unreal_clips, load_unreal_env, workspace_mappings, workspace_root};
use crate::model3d::OpenProgress;
use crate::run_blocking;

#[derive(Default)]
pub struct UnrealState {
    envs: Mutex<HashMap<u32, Arc<Mutex<UeEnvironment>>>>,
    next_id: AtomicU32,
}

impl UnrealState {
    pub fn clear(&self) {
        let envs = std::mem::take(&mut *self.envs.lock().unwrap());
        std::thread::spawn(move || drop(envs));
    }

    fn get(&self, id: u32) -> Result<Arc<Mutex<UeEnvironment>>, String> {
        self.envs.lock().unwrap().get(&id).cloned().ok_or_else(|| format!("unreal environment {} not found", id))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeshView<'a> {
    path: &'a str,
    source: &'a str,
    placement: Option<&'a Placement>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    copies: Vec<f32>,
    channels: Option<u8>,
    name: &'a str,
    is_static: bool,
    version: &'a str,
    skeleton: &'a Option<String>,
    sockets: &'a [Socket],
    physics_bones: &'a [String],
    bones: &'a [Bone],
    materials: Vec<MaterialView>,
    sections: &'a [Section],
    morphs: Vec<(&'a str, usize)>,
}

#[derive(Serialize)]
struct MaterialView {
    #[serde(flatten)]
    slot: MaterialSlot,
    info: Option<unrealfs::material::MaterialInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AnimView {
    path: String,
    name: String,
    skeleton: Option<String>,
    #[serde(rename = "num_frames")]
    num_frames: u32,
    length: f32,
    has_bone_tracks: bool,
    curves: Vec<String>,
    additive: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    axes: Vec<unrealfs::blend_space::BlendAxis>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    choices: Vec<unrealfs::montage::Choice>,
}

fn animations(env: &mut UeEnvironment, only: Option<&str>) -> Vec<AnimView> {
    env.animation_list()
        .into_iter()
        .filter(|a| only.map_or(a.segments != 1 || !a.choices.is_empty(), |p| a.path == p))
        .filter(|a| {
            (a.has_bone_tracks || !a.curves.is_empty())
                && a.info.additive.as_deref().is_none_or(|t| t == "AAT_LocalSpaceBase" || t == "AAT_RotationOffsetMeshSpace")
        })
        .map(|a| AnimView {
            path: a.path,
            name: a.info.name,
            skeleton: a.info.skeleton,
            num_frames: a.info.num_frames,
            length: a.info.length,
            has_bone_tracks: a.has_bone_tracks,
            curves: a.curves,
            additive: a.info.additive,
            axes: a.axes,
            choices: a.choices,
        })
        .collect()
}

#[tauri::command]
pub async fn unreal_open(
    catalog: State<'_, CatalogState>,
    state: State<'_, UnrealState>,
    id: String,
    on_progress: Channel<OpenProgress>,
) -> Result<Response, CommandError> {
    let t = Instant::now();
    let (files, missing) = entry_closure_rel(&catalog, &id)?;
    let clips = entry_unreal_clips(&catalog, &id)?;
    let mappings = workspace_mappings(&catalog);
    let open = move || -> Result<(UeEnvironment, String), String> {
        let read = AtomicU32::new(0);
        let mut env = load_unreal_env(&files, mappings.as_deref(), &|| {
            let done = read.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = on_progress.send(OpenProgress { done, total: files.len() as u32 * 2, textures: None, clips: None, clips_done: false, clip_search: None });
        });
        let file_count = files.len() as u32;
        let report = |loaded: u32, meshes: u32| {
            let _ = on_progress.send(OpenProgress {
                done: file_count + loaded * file_count.max(1) / meshes.max(1),
                total: file_count * 2,
                textures: None,
                clips: None,
                clips_done: false,
                clip_search: None,
            });
        };
        let json = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build_open_json(&mut env, files.first().map_or("", |(rel, _)| rel), &missing, &clips, &report)))
            .map_err(|_| "unreal parser panicked".to_string())?;
        Ok((env, json))
    };
    let (env, json) = crate::activity::spawn_blocking(move || crate::resources::guarded(open)).await.map_err(|e| e.to_string())??;
    crate::resources::check_packet(json.len())?;
    let env_id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    state.envs.lock().unwrap().insert(env_id, Arc::new(Mutex::new(env)));
    let json = json.replacen('{', &format!("{{\"envId\":{},", env_id), 1);
    eprintln!("[unreal] open {}: env {} in {} ms", id, env_id, t.elapsed().as_millis());
    Ok(Response::new(json.into_bytes()))
}

fn build_open_json(
    env: &mut UeEnvironment,
    root: &str,
    missing: &[String],
    clips: &[UnrealClip],
    report: &dyn Fn(u32, u32),
) -> String {
    let level = env.level_meshes(root);
    let entries: Vec<_> = env.meshes().into_iter().filter(|e| level.as_ref().is_none_or(|used| used.contains(&e.path))).collect();
    let mut errors: Vec<String> = env.errors().to_vec();
    let needs_mappings = env.needs_mappings();
    let sockets = env.sockets();
    let grounds = env.load_landscapes(root);
    let mut loaded: Vec<_> = grounds.iter().collect();
    for (i, e) in entries.iter().enumerate() {
        if unityfs::pressure::check().is_err() {
            break;
        }
        match env.load_mesh(&e.path) {
            Ok(_) => loaded.push(e),
            Err(err) => errors.push(err),
        }
        report(i as u32 + 1, entries.len() as u32);
    }
    env.follow_leaders(root);
    let instances = env.mesh_instances(root);
    let lights = env.level_lights(root);
    let fog = env.level_fog(root);
    let material_paths: Vec<String> = loaded
        .iter()
        .flat_map(|e| env.mesh(&e.path).map(|m| m.materials.iter().filter_map(|s| s.material.clone()).collect::<Vec<_>>()).unwrap_or_default())
        .chain(instances.iter().flat_map(|i| i.materials.iter().flatten().cloned()))
        .collect();
    let mut infos: HashMap<String, Option<unrealfs::material::MaterialInfo>> = HashMap::new();
    for m in material_paths {
        if !infos.contains_key(&m) {
            let info = env.material_info(&m);
            infos.insert(m, info);
        }
    }
    let mut sizes: HashMap<String, usize> = HashMap::new();
    for path in infos.values().flatten().flat_map(|info| info.textures.iter().map(|t| t.texture.clone())) {
        if !sizes.contains_key(&path) {
            if let Some(size) = env.package_size(&path) {
                sizes.insert(path, size);
            }
        }
    }
    let animations = animations(env, None);
    let views = loaded.iter().flat_map(|&e| {
        let placed: Vec<_> = instances.iter().filter(|i| i.path == e.path).map(|i| (e, Some(i))).collect();
        if placed.is_empty() && level.is_none() { vec![(e, None)] } else { placed }
    });
    let meshes: Vec<MeshView> = views
        .filter_map(|(e, instance)| {
            let m = env.mesh(&e.path)?;
            Some(MeshView {
                path: instance.map_or(e.path.as_str(), |i| i.key.as_str()),
                source: &e.path,
                placement: instance.and_then(|i| i.placement.as_ref()),
                copies: instance.map(|i| i.copies.iter().flat_map(|t| t.translation.into_iter().chain(t.rotation).chain(t.scale)).collect()).unwrap_or_default(),
                channels: instance.map(|i| i.channels),
                name: &m.name,
                is_static: e.is_static,
                version: &m.version,
                skeleton: &m.skeleton,
                sockets: &m.sockets,
                physics_bones: &m.physics_bones,
                bones: &m.bones,
                materials: instance
                    .map_or_else(|| m.materials.clone(), |i| i.dress(&m.materials))
                    .into_iter()
                    .map(|slot| MaterialView { info: slot.material.as_ref().and_then(|p| infos.get(p).cloned().flatten()), slot })
                    .collect(),
                sections: &m.sections,
                morphs: m.morphs.iter().map(|t| (t.name.as_str(), t.vertices.len())).collect(),
            })
        })
        .collect();
    serde_json::json!({
        "meshes": meshes,
        "sockets": sockets,
        "lights": lights,
        "fog": fog,
        "animations": animations,
        "errors": errors,
        "needsMappings": needs_mappings,
        "missing": missing,
        "clips": clips,
        "sizes": sizes,
    })
    .to_string()
}

fn push_f32(out: &mut Vec<u8>, v: &[f32]) {
    out.extend(v.iter().flat_map(|x| x.to_le_bytes()));
}

fn push_u32(out: &mut Vec<u8>, v: &[u32]) {
    out.extend(v.iter().flat_map(|x| x.to_le_bytes()));
}

#[tauri::command]
pub async fn unreal_mesh(state: State<'_, UnrealState>, env_id: u32, path: String) -> Result<Response, CommandError> {
    let env = state.get(env_id)?;
    Ok(run_blocking(move || mesh_bytes(&env, &path)).await?)
}

fn mesh_bytes(env: &Mutex<UeEnvironment>, path: &str) -> Result<Response, String> {
    let env = env.lock().unwrap();
    let m = env.mesh(path).ok_or_else(|| format!("mesh {} not loaded", path))?;
    let mut morph = Vec::new();
    for t in &m.morphs {
        for (i, &v) in t.vertices.iter().enumerate() {
            morph.push(v as f32);
            morph.extend_from_slice(&t.position_deltas[i * 3..i * 3 + 3]);
            morph.extend_from_slice(&t.normal_deltas[i * 3..i * 3 + 3]);
        }
    }
    let counts = [
        m.positions.len(),
        m.normals.len(),
        m.uvs.len(),
        m.uvs2.len(),
        m.indices.len(),
        m.skin_indices.len(),
        m.skin_weights.len(),
        morph.len(),
    ];
    let mut out = Vec::with_capacity(32 + counts.iter().sum::<usize>() * 4);
    push_u32(&mut out, &counts.map(|c| c as u32));
    push_f32(&mut out, &m.positions);
    push_f32(&mut out, &m.normals);
    push_f32(&mut out, &m.uvs);
    push_f32(&mut out, &m.uvs2);
    push_u32(&mut out, &m.indices);
    push_u32(&mut out, &m.skin_indices);
    push_f32(&mut out, &m.skin_weights);
    push_f32(&mut out, &morph);
    Ok(Response::new(out))
}

#[tauri::command]
pub async fn unreal_texture(state: State<'_, UnrealState>, env_id: u32, path: String) -> Result<Response, CommandError> {
    let env = state.get(env_id)?;
    crate::activity::spawn_blocking(move || {
        let tex = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| env.lock().unwrap().texture(&path)))
            .map_err(|_| format!("{}: texture decoder panicked", path))??;
        let mut out = Vec::with_capacity(8 + tex.rgba.len());
        push_u32(&mut out, &[tex.width as u32, tex.height as u32]);
        out.extend_from_slice(&tex.rgba);
        Ok(Response::new(out))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn unreal_animation(state: State<'_, UnrealState>, env_id: u32, path: String, at: Vec<f32>) -> Result<Response, CommandError> {
    let env = state.get(env_id)?;
    crate::activity::spawn_blocking(move || {
        let sample = || {
            let mut env = env.lock().unwrap();
            let anim = env.sample_animation(&path, &at)?;
            let retargets = env.retargets(&path, &anim);
            Ok::<_, String>((anim, retargets))
        };
        let (anim, retargets) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(sample))
            .map_err(|_| format!("{}: animation parser panicked", path))??;
        let meta = serde_json::json!({
            "name": anim.info.name,
            "num_frames": anim.info.num_frames,
            "length": anim.info.length,
            "bones": anim.bones,
            "channels": anim.channels,
            "curves": anim.curves,
            "loop_frame": anim.loop_frame,
            "retargets": retargets.iter().map(|r| r.as_ref().map(|r| serde_json::json!({ "mode": r.mode, "source": r.source }))).collect::<Vec<_>>(),
        })
        .to_string();
        let mut out = crate::framed_header(meta, (anim.samples.len() + anim.curve_samples.len()) * 4);
        push_f32(&mut out, &anim.samples);
        push_f32(&mut out, &anim.curve_samples);
        Ok(Response::new(out))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn unreal_add_clip(
    catalog: State<'_, CatalogState>,
    state: State<'_, UnrealState>,
    env_id: u32,
    entry_id: String,
    path: String,
) -> Result<Response, CommandError> {
    let clip = entry_unreal_clips(&catalog, &entry_id)?
        .into_iter()
        .find(|c| c.path == path)
        .ok_or_else(|| format!("{} is not an animation of {}", path, entry_id))?;
    let root = workspace_root(&catalog).ok_or("no workspace")?;
    let env = state.get(env_id)?;
    crate::activity::spawn_blocking(move || {
        let mut env = env.lock().unwrap();
        for p in clip.paths().chain(&clip.sources) {
            for (name, bytes) in unrealfs::read_package_files(p, &root.join(p)) {
                env.add_file(&name, bytes);
            }
        }
        let stem = |p: &str| p.rsplit_once('.').map_or(p, |(s, _)| s).to_string();
        let (main, companions) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let main = animations(&mut env, Some(&stem(&clip.path)));
            let companions: Vec<AnimView> = clip.companions.iter().flat_map(|p| animations(&mut env, Some(&stem(p)))).collect();
            (main, companions)
        }))
        .map_err(|_| format!("{}: animation parser panicked", path))?;
        let json = serde_json::json!({ "main": main, "companions": companions });
        Ok(Response::new(serde_json::to_vec(&json).map_err(|e| e.to_string())?))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn unreal_free(state: State<'_, UnrealState>, env_id: u32) {
    let env = state.envs.lock().unwrap().remove(&env_id);
    std::thread::spawn(move || drop(env));
}

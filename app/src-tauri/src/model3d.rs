use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use flate2::Compression;
use flate2::write::DeflateEncoder;
use rayon::prelude::*;
use serde::Serialize;
use tauri::ipc::{Channel, Response};
use tauri::{Manager, State};
use unspiv_core::env::Environment;
use unspiv_core::env::references::{bundle_game_objects, model_file_game_objects, referenced_game_objects};

use unspiv_core::env::sources::open_sources;
use unspiv_core::env::state_machine::{Machine, machines};
use unspiv_core::env::timeline::{TimelineSet, timelines};

use crate::error::CommandError;
use crate::catalog::{CatalogState, FolderClip, ModelBones, entry_closure_open, entry_closure_split, entry_engine, entry_folder_clips, entry_unreal_clips, is_folder_clip, link_shapes_of};

fn drop_in_background<T: Send + 'static>(value: T) {
    std::thread::spawn(move || drop(value));
}

fn deflate(data: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::with_capacity(data.len() / 4), Compression::fast());
    encoder.write_all(data).ok()?;
    encoder.finish().ok()
}

type TextureSlot = OnceLock<Mutex<Option<Vec<u8>>>>;

#[derive(Default)]
pub struct Model3dState {
    envs: Mutex<HashMap<u32, Arc<Environment>>>,
    next_index: AtomicU32,
    textures: Mutex<HashMap<(u32, i64), Arc<TextureSlot>>>,
}

impl Model3dState {
    pub fn clear(&self) {
        let envs = std::mem::take(&mut *self.envs.lock().unwrap());
        let textures = std::mem::take(&mut *self.textures.lock().unwrap());
        std::thread::spawn(move || drop((envs, textures)));
    }

    fn free(&self, indices: &[u32]) {
        let envs: Vec<_> = {
            let mut envs = self.envs.lock().unwrap();
            indices.iter().filter_map(|i| envs.remove(i)).collect()
        };
        let textures: Vec<_> = self.textures.lock().unwrap().extract_if(|(i, _), _| indices.contains(i)).collect();
        std::thread::spawn(move || drop((envs, textures)));
    }

    fn get(&self, index: u32) -> Result<Arc<Environment>, String> {
        self.envs.lock().unwrap().get(&index).cloned().ok_or_else(|| format!("environment {} not found", index))
    }
}

#[derive(Clone, Serialize)]
pub struct OpenProgress {
    pub done: u32,
    pub total: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub textures: Option<Vec<(u32, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clips: Option<Vec<FolderClip>>,
    #[serde(rename = "clipsDone", skip_serializing_if = "std::ops::Not::not")]
    pub clips_done: bool,
    #[serde(rename = "clipSearch", skip_serializing_if = "Option::is_none")]
    pub clip_search: Option<ClipSearch>,
}

#[derive(Clone, Serialize)]
pub struct ClipSearch {
    shared: bool,
    ratio: Option<f64>,
}

const CLIPS_WAIT: Duration = Duration::from_millis(300);

fn load_env(path: &PathBuf, open: impl FnOnce(&std::path::Path) -> Result<Environment, String> + std::panic::UnwindSafe) -> Result<(String, Environment), String> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let env = std::panic::catch_unwind(|| open(path))
        .map_err(|_| format!("{}: parse panicked", name))?
        .map_err(|e| format!("{}: {}", path.display(), e))?;
    Ok((name, env))
}

#[derive(Default)]
struct Packet {
    blobs: Vec<Vec<u8>>,
    len: usize,
}

impl Packet {
    fn add_blobs(&mut self, blobs: Vec<Vec<u8>>) -> String {
        let spans: Vec<String> = blobs
            .into_iter()
            .map(|b| {
                let offset = self.len;
                let span = format!("[{},{}]", offset, b.len());
                self.len += b.len().next_multiple_of(4);
                self.blobs.push(b);
                span
            })
            .collect();
        format!("[{}]", spans.join(","))
    }

    fn finish(self, json: String) -> Vec<u8> {
        let mut out = crate::framed_header(json, self.len);
        for b in &self.blobs {
            out.extend_from_slice(b);
            out.resize(out.len().next_multiple_of(4), 0);
        }
        drop_in_background(self.blobs);
        out
    }
}

impl Model3dState {
    fn file_json(&self, name: &str, env: &mut Environment, packet: &mut Packet) -> (u32, String) {
        let index = self.next_index.fetch_add(1, Ordering::Relaxed);
        let blobs = packet.add_blobs(env.take_blobs());
        let lazy_clips: Vec<serde_json::Value> = env
            .lazy_clips()
            .iter()
            .map(|c| {
                let stored = env.asset_manager().stored_id(c.path_id).map(|(file, id)| format!("{file}#{id}"));
                serde_json::json!({ "pathId": c.path_id.to_string(), "name": c.name, "stored": stored })
            })
            .collect();
        let json = format!(
            r#"{{"fileIndex":{},"name":{},"objects":{},"hash":{},"assetInfo":{},"blobs":{},"lazyClips":{}}}"#,
            index,
            serde_json::to_string(name).unwrap(),
            env.getObjects(),
            env.getObjectHash(),
            env.getAssetInfo(),
            blobs,
            serde_json::to_string(&lazy_clips).unwrap(),
        );
        env.release_json();
        (index, json)
    }

    fn register(&self, name: &str, mut env: Environment, packet: &mut Packet) -> (u32, String) {
        let (index, json) = self.file_json(name, &mut env, packet);
        self.envs.lock().unwrap().insert(index, Arc::new(env));
        (index, json)
    }

    fn prefetch_meshes(&self, indices: &[u32]) {
        let envs: Vec<std::sync::Weak<Environment>> = {
            let map = self.envs.lock().unwrap();
            indices.iter().filter_map(|i| map.get(i).map(Arc::downgrade)).collect()
        };
        std::thread::spawn(move || {
            for env in envs {
                if let Some(env) = env.upgrade() {
                    env.prefetch_meshes();
                }
            }
        });
    }

    fn prefetch_textures(&self, indices: &[u32]) -> Vec<(u32, i64)> {
        let envs: Vec<(u32, Arc<Environment>)> = {
            let map = self.envs.lock().unwrap();
            indices.iter().filter_map(|i| map.get(i).map(|e| (*i, e.clone()))).collect()
        };
        let materials: HashSet<i64> = envs.iter().flat_map(|(_, e)| e.renderer_materials().iter().copied()).collect();
        let refs: HashSet<i64> = envs
            .iter()
            .flat_map(|(_, e)| materials.iter().filter_map(|m| e.material_refs(*m)).flatten().copied())
            .collect();
        let mut jobs = Vec::new();
        {
            let mut slots = self.textures.lock().unwrap();
            for (index, env) in &envs {
                for (path_id, asset) in env.texture_ids() {
                    if refs.contains(&path_id) {
                        let slot = slots.entry((*index, path_id)).or_default();
                        jobs.push((*index, Arc::downgrade(env), Arc::downgrade(slot), path_id, asset));
                    }
                }
            }
        }
        let targets = jobs.iter().map(|(index, _, _, path_id, _)| (*index, *path_id)).collect();
        std::thread::spawn(move || {
            jobs.into_par_iter().for_each(|(_, env, slot, path_id, asset)| {
                let (Some(env), Some(slot)) = (env.upgrade(), slot.upgrade()) else { return };
                slot.get_or_init(|| Mutex::new(env.getTextureData(path_id, Some(asset))));
            });
        });
        targets
    }
}

#[cfg(windows)]
pub(crate) async fn transfer(webview: &tauri::Webview, data: Vec<u8>, request_id: Option<u32>) -> Response {
    let Some(request_id) = request_id else { return Response::new(data) };
    let data = Arc::new(data);
    match post_shared(webview, data.clone(), request_id).await {
        Ok(_) => Response::new(Vec::new()),
        Err(e) => {
            applog!("[model3d] shared buffer failed, falling back to IPC: {}", e);
            Response::new(Arc::try_unwrap(data).unwrap_or_else(|d| d.to_vec()))
        }
    }
}

#[cfg(not(windows))]
pub(crate) async fn transfer(_webview: &tauri::Webview, data: Vec<u8>, _request_id: Option<u32>) -> Response {
    Response::new(data)
}

async fn deliver(webview: &tauri::Webview, data: Vec<u8>, request_id: Option<u32>) -> Response {
    let (size, t) = (data.len(), Instant::now());
    let response = transfer(webview, data, request_id).await;
    eprintln!("[model3d] sent {} KB in {} ms", size / 1024, t.elapsed().as_millis());
    response
}

type LoadedEnv = Result<(String, Environment), String>;

fn open_model(paths: &[PathBuf], part_flags: &[bool], reported: impl Fn(LoadedEnv) -> LoadedEnv + Sync) -> Vec<LoadedEnv> {
    open_sources(
        paths,
        part_flags,
        |p| reported(load_env(p, Environment::open_path_lazy_clips)),
        |r| r.as_ref().ok().map(|(_, env)| env.asset_manager()),
        |p, targets| reported(load_env(p, |p| Environment::open_reachable_lazy_clips(p, targets))),
    )
}

fn bones_of(loaded: &[LoadedEnv], part_flags: &[bool]) -> ModelBones {
    let mut bones = ModelBones::default();
    for (result, part) in loaded.iter().zip(part_flags) {
        let Ok((_, env)) = result else { continue };
        bones.paths.extend(env.path_hashes());
        bones.humanoid |= env.has_humanoid_avatar();
        bones.synthetic |= !part && env.has_synthetic_avatar();
        bones.weight_fields.extend(env.weight_fields());
    }
    bones
}

pub fn source_clips(catalog: &CatalogState, id: &str, with_shared: bool, wanted: &(dyn Fn() -> bool + Sync)) -> Result<Vec<String>, String> {
    if entry_engine(catalog, id).as_deref() == Some(unspiv_core::unreal::ENGINE_ID) {
        return Ok(entry_unreal_clips(catalog, id)?.iter().flat_map(|c| c.paths().cloned()).collect());
    }
    let (paths, _, _, part_flags) = entry_closure_open(catalog, id)?;
    let mut folder_clips = entry_folder_clips(catalog, id)?;
    if folder_clips.is_empty() {
        return Ok(Vec::new());
    }
    let trips = unityfs::pressure::trips();
    let bones = {
        let loaded = open_model(&paths, &part_flags, |r| r);
        crate::resources::check_trips(trips).map_err(String::from)?;
        if let Some(Err(e)) = loaded.first() {
            return Err(e.clone());
        }
        bones_of(&loaded, &part_flags)
    };
    let Some(mut clips) = folder_clips.list(&bones, wanted) else { return Ok(Vec::new()) };
    if with_shared {
        folder_clips.list_shared(&bones, wanted, wanted, &mut |found| clips.extend(found));
    }
    let opened: HashSet<String> = paths.iter().filter_map(|p| Some(p.file_name()?.to_string_lossy().into_owned())).collect();
    Ok(clips.into_iter().map(|c| c.path).filter(|path| !opened.contains(path.rsplit('/').next().unwrap_or(path))).collect())
}

fn referenced_by_file(loaded: &[LoadedEnv], part_flags: &[bool]) -> Option<Vec<Vec<String>>> {
    loaded.first()?.as_ref().ok()?;
    let mut slots = Vec::new();
    let mut managers = Vec::new();
    for (i, result) in loaded.iter().enumerate() {
        if let Ok((_, env)) = result {
            slots.push(i);
            managers.push(env.asset_manager());
        }
    }
    let main = slots.iter().enumerate().filter(|(_, i)| **i == 0 || part_flags[**i]).map(|(n, _)| n).collect();
    let mut ids = vec![Vec::new(); loaded.len()];
    for object in referenced_game_objects(&managers, &main)? {
        ids[slots[object.source]].push(object.path_id.to_string());
    }
    Some(ids)
}

fn timelines_of(loaded: &[LoadedEnv], part_flags: &[bool]) -> Vec<TimelineSet> {
    let (slots, managers): (Vec<usize>, Vec<_>) = loaded.iter().enumerate().filter_map(|(i, r)| Some((i, r.as_ref().ok()?.1.asset_manager()))).unzip();
    let main = slots.iter().enumerate().filter(|(_, i)| **i == 0 || part_flags[**i]).map(|(n, _)| n).collect();
    let mut found = timelines(&managers, &main);
    for timeline in &mut found {
        timeline.source = slots[timeline.source];
    }
    found
}

fn machines_of(loaded: &[LoadedEnv], part_flags: &[bool]) -> Vec<Machine> {
    let (slots, managers): (Vec<usize>, Vec<_>) = loaded.iter().enumerate().filter_map(|(i, r)| Some((i, r.as_ref().ok()?.1.asset_manager()))).unzip();
    let main = slots.iter().enumerate().filter(|(_, i)| **i == 0 || part_flags[**i]).map(|(n, _)| n).collect();
    let mut found = machines(&managers, &main);
    for machine in &mut found {
        machine.source = slots[machine.source];
    }
    found
}

#[tauri::command]
pub async fn model3d_open(
    webview: tauri::Webview,
    catalog: State<'_, CatalogState>,
    state: State<'_, Model3dState>,
    id: String,
    on_progress: Channel<OpenProgress>,
    request_id: Option<u32>,
) -> Result<Response, CommandError> {
    let t = Instant::now();
    let handle = webview.app_handle().clone();
    crate::activity::spawn_blocking(move || {
        crate::resources::make_room(|| handle.state::<crate::assets::AssetsState>().clear_recent())
    })
    .await
    .map_err(|e| e.to_string())?;
    let trips = unityfs::pressure::trips();
    link_shapes_of(webview.app_handle(), vec![id.clone()]).await?;
    let (paths, deferred_clips, missing, part_flags) = entry_closure_open(&catalog, &id)?;
    let folder_clips = entry_folder_clips(&catalog, &id)?;
    let total = paths.len() as u32 * 2;
    let locations: Vec<String> = paths.iter().map(|p| p.to_string_lossy().replace('\\', "/")).collect();
    let done = Arc::new(AtomicU32::new(0));
    let channel = on_progress.clone();
    let report = {
        let done = done.clone();
        move || {
            let done = done.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = on_progress.send(OpenProgress { done, total, textures: None, clips: None, clips_done: false, clip_search: None });
        }
    };
    let (loaded, part_flags, referenced, timelines, machines, mut folder_clips, foreign) = {
        let report = report.clone();
        crate::activity::spawn_blocking(move || {
            let reported = |r: LoadedEnv| {
                report();
                r
            };
            let loaded = open_model(&paths, &part_flags, reported);
            let referenced = referenced_by_file(&loaded, &part_flags);
            let timelines = timelines_of(&loaded, &part_flags);
            let machines = machines_of(&loaded, &part_flags);
            let mut foreign = folder_clips.foreign_clips();
            let foreign: HashMap<usize, Vec<String>> = paths.iter().enumerate().filter_map(|(i, path)| Some((i, foreign.remove(path)?))).collect();
            (loaded, part_flags, referenced, timelines, machines, folder_clips, foreign)
        })
        .await
        .map_err(|e| e.to_string())?
    };
    crate::resources::check_trips(trips)?;
    let mut files = Vec::new();
    let mut indices = Vec::new();
    let mut index_of = HashMap::new();
    let mut errors = Vec::new();
    let mut packet = Packet::default();
    let bones = bones_of(&loaded, &part_flags);
    for (i, (result, part)) in loaded.into_iter().zip(part_flags).enumerate() {
        match result {
            Ok((name, env)) => {
                let model_file_objects: Vec<String> =
                    if part || i == 0 { model_file_game_objects(env.asset_manager()).iter().map(|(_, id)| id.to_string()).collect() } else { Vec::new() };
                let bundle_objects: Vec<String> =
                    if part || i == 0 { bundle_game_objects(env.asset_manager()).iter().map(|(_, id)| id.to_string()).collect() } else { Vec::new() };
                let (index, json) = state.register(&name, env, &mut packet);
                indices.push(index);
                index_of.insert(i, index);
                let json = format!(r#"{{"path":{},{}"#, serde_json::to_string(&locations[i]).unwrap(), &json[1..]);
                files.push(match &referenced {
                    _ if part || i == 0 => format!(
                        r#"{{"part":{},"modelFileObjects":{},"bundleObjects":{},{}"#,
                        part,
                        serde_json::to_string(&model_file_objects).unwrap(),
                        serde_json::to_string(&bundle_objects).unwrap(),
                        &json[1..]
                    ),
                    Some(ids) => format!(r#"{{"referenced":{},{}"#, serde_json::to_string(&ids[i]).unwrap(), &json[1..]),
                    _ => json,
                });
            }
            Err(e) => errors.push(e),
        }
        report();
    }
    let size = files.iter().map(String::len).sum::<usize>();
    if let Err(e) = crate::resources::check_packet(size) {
        state.free(&indices);
        return Err(e);
    }
    state.prefetch_meshes(&indices);
    let textures: Vec<(u32, String)> =
        state.prefetch_textures(&indices).into_iter().map(|(index, path_id)| (index, path_id.to_string())).collect();
    let _ = channel.send(OpenProgress { done: total, total, textures: Some(textures.clone()), clips: None, clips_done: false, clip_search: None });
    let to_json = |clips: Vec<(String, String)>| -> Vec<serde_json::Value> {
        clips.into_iter().map(|(path, name)| serde_json::json!({ "path": path, "name": name })).collect()
    };
    let (clips_tx, clips_rx) = mpsc::channel();
    let search = channel.clone();
    folder_clips.report_to(Box::new(move |shared, ratio| {
        let _ = search.send(OpenProgress { done: total, total, textures: None, clips: None, clips_done: false, clip_search: Some(ClipSearch { shared, ratio }) });
    }));
    let (app, first_file) = (webview.app_handle().clone(), indices.first().copied());
    std::thread::spawn(move || {
        let store = folder_clips.store();
        let is_open = || first_file.is_some_and(|index| app.state::<Model3dState>().get(index).is_ok());
        let own = folder_clips.list(&bones, &is_open);
        let is_listed = own.is_some();
        let _ = clips_tx.send(own.unwrap_or_default());
        store.save();
        if is_listed {
            let turn = || crate::activity::wait_until_quiet_while(&is_open);
            folder_clips.list_shared(&bones, &turn, &is_open, &mut |clips| {
                let _ = clips_tx.send(clips);
            });
            store.save();
        }
    });
    let (clips, late) = crate::activity::spawn_blocking(move || (clips_rx.recv_timeout(CLIPS_WAIT).unwrap_or_default(), clips_rx))
        .await
        .map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        let send = |clips: Vec<FolderClip>, clips_done: bool| channel.send(OpenProgress { done: total, total, textures: None, clips: Some(clips), clips_done, clip_search: None });
        late.into_iter().for_each(|clips| {
            let _ = send(clips, false);
        });
        send(Vec::new(), true)
    });
    let deferred_clips = to_json(deferred_clips);
    let foreign_clips: HashMap<u32, Vec<String>> = foreign.into_iter().filter_map(|(i, ids)| Some((*index_of.get(&i)?, ids))).collect();
    let timelines: Vec<serde_json::Value> = timelines
        .iter()
        .filter_map(|timeline| {
            let mut json = serde_json::to_value(timeline).ok()?;
            json["fileIndex"] = (*index_of.get(&timeline.source)?).into();
            Some(json)
        })
        .collect();
    let machines: Vec<serde_json::Value> = machines
        .iter()
        .filter_map(|machine| {
            let mut json = serde_json::to_value(machine).ok()?;
            json["fileIndex"] = (*index_of.get(&machine.source)?).into();
            Some(json)
        })
        .collect();
    let body = format!(
        r#"{{"files":[{}],"missing":{},"errors":{},"clips":{},"deferredClips":{},"foreignClips":{},"textures":{},"timelines":{},"machines":{}}}"#,
        files.join(","),
        serde_json::to_string(&missing).unwrap(),
        serde_json::to_string(&errors).unwrap(),
        serde_json::to_string(&clips).unwrap(),
        serde_json::to_string(&deferred_clips).unwrap(),
        serde_json::to_string(&foreign_clips).unwrap(),
        serde_json::to_string(&textures).unwrap(),
        serde_json::to_string(&timelines).unwrap(),
        serde_json::to_string(&machines).unwrap(),
    );
    eprintln!(
        "[model3d] open {}: {} files, {} missing, {} errors, {} KB json + {} KB blobs in {} ms",
        id,
        files.len(),
        missing.len(),
        errors.len(),
        body.len() / 1024,
        packet.len / 1024,
        t.elapsed().as_millis()
    );
    Ok(deliver(&webview, packet.finish(body), request_id).await)
}

#[tauri::command]
pub async fn model3d_open_file(
    webview: tauri::Webview,
    catalog: State<'_, CatalogState>,
    state: State<'_, Model3dState>,
    entry_id: String,
    path: String,
    lazy: Option<bool>,
    request_id: Option<u32>,
) -> Result<Response, CommandError> {
    if !is_folder_clip(&catalog, &path) && !entry_closure_split(&catalog, &entry_id)?.1.iter().any(|(p, _)| *p == path) {
        return Err(format!("not a clip of {}: {}", entry_id, path).into());
    }
    let t = Instant::now();
    let path = PathBuf::from(path);
    let lazy = lazy.unwrap_or(false);
    let (name, env) = crate::activity::spawn_blocking(move || crate::resources::guarded(|| load_env(&path, if lazy { Environment::open_clips_lazy } else { Environment::open_clips })))
        .await
        .map_err(|e| e.to_string())??;
    let mut packet = Packet::default();
    let json = if lazy {
        state.register(&name, env, &mut packet).1
    } else {
        let mut env = env;
        state.file_json(&name, &mut env, &mut packet).1
    };
    eprintln!(
        "[model3d] open file {}: {} KB json + {} KB blobs in {} ms",
        name,
        json.len() / 1024,
        packet.len / 1024,
        t.elapsed().as_millis()
    );
    Ok(deliver(&webview, packet.finish(json), request_id).await)
}

#[tauri::command]
pub async fn model3d_clip(
    webview: tauri::Webview,
    state: State<'_, Model3dState>,
    file_index: u32,
    path_id: String,
    request_id: Option<u32>,
) -> Result<Response, CommandError> {
    let env = state.get(file_index)?;
    let path_id = parse_path_id(&path_id)?;
    let t = Instant::now();
    let (clip, blobs) = crate::activity::spawn_blocking(move || env.clip_packet(path_id)).await.map_err(|e| e.to_string())??;
    let mut packet = Packet::default();
    let spans = packet.add_blobs(blobs);
    let json = format!(r#"{{"fileIndex":{},"name":"","objects":[{}],"hash":{{}},"assetInfo":null,"blobs":{}}}"#, file_index, clip, spans);
    eprintln!("[model3d] clip {}: {} KB json + {} KB blobs in {} ms", path_id, json.len() / 1024, packet.len / 1024, t.elapsed().as_millis());
    Ok(deliver(&webview, packet.finish(json), request_id).await)
}

fn parse_path_id(path_id: &str) -> Result<i64, String> {
    path_id.parse::<i64>().map_err(|_| format!("invalid path id: {}", path_id))
}

fn mesh_bytes(
    env: &Environment,
    path_id: i64,
    source_file_name: Option<String>,
    matrix: Option<Vec<f32>>,
    normal_matrix: Option<Vec<f32>>,
) -> Vec<u8> {
    let src = || source_file_name.clone();
    let vertices = match &matrix {
        Some(m) => env.getTransformedMeshVertices(path_id, src(), m),
        None => env.getMeshVertices(path_id, src()),
    };
    let normals = match &normal_matrix {
        Some(m) => env.getTransformedMeshNormals(path_id, src(), m),
        None => env.getMeshNormals(path_id, src()),
    };
    let floats = |v: Option<Vec<f32>>| v.map(|v| v.into_iter().map(f32::to_bits).collect::<Vec<u32>>());
    let parts: [Option<Vec<u32>>; 10] = [
        floats(vertices),
        floats(normals),
        floats(env.getMeshUV0s(path_id, src())),
        floats(env.getMeshUV1s(path_id, src())),
        env.getMeshIndices(path_id, src()),
        env.getMeshSkinIndices(path_id, src()),
        floats(env.getMeshSkinWeights(path_id, src())),
        floats(env.getMeshBlendShapeVertices(path_id, src())),
        floats(env.getMeshColors(path_id, src())),
        floats(env.getMeshTangents(path_id, src(), matrix.as_deref())),
    ];
    env.release_mesh(path_id, source_file_name);
    let total: usize = parts.iter().map(|p| p.as_ref().map_or(0, Vec::len)).sum();
    let mut out = Vec::with_capacity(32 + total * 4);
    for p in &parts {
        let n = p.as_ref().map_or(-1, |v| v.len() as i32);
        out.extend_from_slice(&n.to_le_bytes());
    }
    for p in parts.iter().flatten() {
        for x in p {
            out.extend_from_slice(&x.to_le_bytes());
        }
    }
    out
}

#[tauri::command]
pub async fn model3d_mesh(
    state: State<'_, Model3dState>,
    file_index: u32,
    path_id: String,
    source_file_name: Option<String>,
    matrix: Option<Vec<f32>>,
    normal_matrix: Option<Vec<f32>>,
) -> Result<Response, CommandError> {
    let env = state.get(file_index)?;
    let path_id = parse_path_id(&path_id)?;
    crate::activity::spawn_blocking(move || {
        Response::new(mesh_bytes(&env, path_id, source_file_name, matrix, normal_matrix))
    })
    .await
    .map_err(|e| e.to_string().into())
}

#[cfg(windows)]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn model3d_mesh_shared(
    webview: tauri::Webview,
    state: State<'_, Model3dState>,
    file_index: u32,
    path_id: String,
    source_file_name: Option<String>,
    matrix: Option<Vec<f32>>,
    normal_matrix: Option<Vec<f32>>,
    request_id: u32,
) -> Result<u64, String> {
    let env = state.get(file_index)?;
    let path_id = parse_path_id(&path_id)?;
    let data = crate::activity::spawn_blocking(move || mesh_bytes(&env, path_id, source_file_name, matrix, normal_matrix))
        .await
        .map_err(|e| e.to_string())?;
    post_shared(&webview, Arc::new(data), request_id).await
}

impl Model3dState {
    fn texture_job(
        &self,
        file_index: u32,
        path_id: &str,
        source_file_name: Option<String>,
    ) -> Result<impl FnOnce() -> Option<Vec<u8>> + Send + 'static, String> {
        let env = self.get(file_index)?;
        let path_id = parse_path_id(path_id)?;
        let slot = self.textures.lock().unwrap().get(&(file_index, path_id)).cloned();
        Ok(move || {
            let decode = || env.getTextureData(path_id, source_file_name.clone());
            match &slot {
                Some(slot) => slot.get_or_init(|| Mutex::new(decode())).lock().unwrap().take().or_else(decode),
                None => decode(),
            }
        })
    }
}

#[tauri::command]
pub async fn model3d_texture(
    state: State<'_, Model3dState>,
    file_index: u32,
    path_id: String,
    source_file_name: Option<String>,
) -> Result<Response, CommandError> {
    let job = state.texture_job(file_index, &path_id, source_file_name)?;
    crate::activity::spawn_blocking(move || Response::new(job().and_then(|rgba| deflate(&rgba)).unwrap_or_default()))
        .await
        .map_err(|e| e.to_string().into())
}

#[tauri::command]
pub async fn model3d_lightmap(
    state: State<'_, Model3dState>,
    file_index: u32,
    path_id: String,
    source_file_name: Option<String>,
) -> Result<Response, CommandError> {
    let env = state.get(file_index)?;
    let path_id = parse_path_id(&path_id)?;
    crate::activity::spawn_blocking(move || Response::new(env.getLightmap(path_id, source_file_name).unwrap_or_default()))
        .await
        .map_err(|e| e.to_string().into())
}

#[cfg(windows)]
async fn post_shared(webview: &tauri::Webview, data: Arc<Vec<u8>>, request_id: u32) -> Result<u64, String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE, ICoreWebView2_17, ICoreWebView2Environment12,
    };
    use windows_core::{HSTRING, Interface, PCWSTR};
    if data.is_empty() {
        return Ok(0);
    }
    let size = data.len() as u64;
    let (tx, mut rx) = tauri::async_runtime::channel::<Result<(), String>>(1);
    webview
        .with_webview(move |platform| {
            let post = || -> windows_core::Result<()> {
                unsafe {
                    let environment: ICoreWebView2Environment12 = platform.environment().cast()?;
                    let buffer = environment.CreateSharedBuffer(size)?;
                    let mut ptr: *mut u8 = std::ptr::null_mut();
                    buffer.Buffer(&mut ptr)?;
                    std::ptr::copy_nonoverlapping(data.as_ptr(), ptr, data.len());
                    let webview: ICoreWebView2_17 = platform.controller().CoreWebView2()?.cast()?;
                    let json = HSTRING::from(format!(r#"{{"requestId":{}}}"#, request_id));
                    webview.PostSharedBufferToScript(
                        &buffer,
                        COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
                        PCWSTR(json.as_ptr()),
                    )?;
                    buffer.Close()
                }
            };
            let _ = tx.try_send(post().map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or("webview closed")??;
    Ok(size)
}

#[cfg(windows)]
#[tauri::command]
pub async fn model3d_texture_shared(
    webview: tauri::Webview,
    state: State<'_, Model3dState>,
    file_index: u32,
    path_id: String,
    source_file_name: Option<String>,
    request_id: u32,
) -> Result<u64, CommandError> {
    let job = state.texture_job(file_index, &path_id, source_file_name)?;
    let rgba = crate::activity::spawn_blocking(job).await.map_err(|e| e.to_string())?;
    Ok(post_shared(&webview, Arc::new(rgba.unwrap_or_default()), request_id).await?)
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn model3d_texture_shared() -> Result<u64, CommandError> {
    Err("shared buffer is not supported".into())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn model3d_mesh_shared() -> Result<u64, CommandError> {
    Err("shared buffer is not supported".into())
}

#[tauri::command]
pub fn model3d_drop_prefetch(state: State<'_, Model3dState>, file_indices: Vec<u32>) {
    state.textures.lock().unwrap().retain(|(i, _), _| !file_indices.contains(i));
}

#[tauri::command]
pub fn model3d_free(state: State<'_, Model3dState>, file_indices: Vec<u32>) {
    state.free(&file_indices);
}

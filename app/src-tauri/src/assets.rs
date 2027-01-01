use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use tauri::ipc::Response;
use tauri::State;
use unityfs::assets::AssetManager;
use unityfs::classes::sprite::SpriteAtlases;
use unityfs::layers::{self, Layers};
use unityfs::reader::Endian;
use unityfs::{SerializedFile, UnityValue};
use unspiv_core::unity::detect::UNITY_VIEW_ORDER as VIEW_ORDER;

use crate::error::CommandError;
use crate::assets_unreal::UnrealAsset;
use crate::catalog::{CatalogState, entry_closure_rel, entry_engine, entry_selection, workspace_mappings};

#[derive(Default)]
pub struct AssetsState {
    files: Mutex<HashMap<u32, Arc<Opened>>>,
    next_id: AtomicU32,
    recent: Mutex<Vec<RecentFile>>,
    clip_sources: Mutex<HashMap<u32, Arc<Vec<std::path::PathBuf>>>>,
}

#[derive(Clone)]
struct RecentFile {
    path: std::path::PathBuf,
    opened: Arc<Opened>,
    own: Vec<String>,
    bytes: usize,
}

const RECENT_MAX: usize = 8;
const RECENT_BYTES: usize = 512 << 20;

fn heap_bytes(am: &AssetManager) -> usize {
    let mut seen = std::collections::HashSet::new();
    am.files.values().map(|sf| &sf.data).chain(am.raw_files.values())
        .filter_map(|source| match source {
            unityfs::reader::ByteSource::Heap(data) => seen.insert(data.as_ptr() as usize).then_some(data.len()),
            unityfs::reader::ByteSource::Mmap(_) => None,
        })
        .sum()
}

impl AssetsState {
    pub fn clear(&self) {
        self.files.lock().unwrap().clear();
        self.recent.lock().unwrap().clear();
        self.clip_sources.lock().unwrap().clear();
    }

    pub fn clear_recent(&self) {
        self.recent.lock().unwrap().clear();
    }

    fn take_recent(&self, path: &std::path::Path) -> Option<RecentFile> {
        let mut recent = self.recent.lock().unwrap();
        let i = recent.iter().position(|r| r.path == path)?;
        let hit = recent.remove(i);
        recent.insert(0, hit.clone());
        Some(hit)
    }

    fn remember(&self, file: RecentFile) {
        let mut recent = self.recent.lock().unwrap();
        recent.retain(|r| r.path != file.path);
        recent.insert(0, file);
        let mut total = 0;
        let keep = recent.iter().take(RECENT_MAX).take_while(|r| {
            total += r.bytes;
            total <= RECENT_BYTES
        }).count();
        recent.truncate(keep);
    }
}

enum Opened {
    Unity(AssetManager),
    Unreal(UnrealAsset),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectView {
    pub file: String,
    pub path_id: String,
    pub class_id: i32,
    #[serde(rename = "type")]
    pub type_name: String,
    pub name: String,
    pub size: usize,
}

const NAMED_CLASSES: &[i32] = &[21, 27, 28, 43, 48, 49, 74, 83, 89, 90, 91, 117, 152, 187, 188, 213, 221, 329, 687078895];
const MONO_BEHAVIOUR: i32 = 114;

fn top_fields(obj: &unityfs::objectreader::ObjectReader) -> Vec<&str> {
    obj.serialized_type
        .as_ref()
        .map(|t| t.nodes.iter().filter(|n| n.m_Level == 1).map(|n| n.m_Name.as_str()).take(4).collect())
        .unwrap_or_default()
}

fn mono_behaviour_layout(obj: &unityfs::objectreader::ObjectReader) -> Option<(usize, usize)> {
    let fields = top_fields(obj);
    (obj.class_id == MONO_BEHAVIOUR && fields.get(2) == Some(&"m_Script") && fields.get(3) == Some(&"m_Name"))
        .then(|| if obj.version >= 14 { (16, 28) } else { (12, 20) })
}

fn read_i32_at(sf: &SerializedFile, at: usize) -> Option<i32> {
    let b: [u8; 4] = sf.data.get(at..at + 4)?.try_into().ok()?;
    Some(match sf.endian {
        Endian::Little => i32::from_le_bytes(b),
        Endian::Big => i32::from_be_bytes(b),
    })
}

fn read_i64_at(sf: &SerializedFile, at: usize) -> Option<i64> {
    let b: [u8; 8] = sf.data.get(at..at + 8)?.try_into().ok()?;
    Some(match sf.endian {
        Endian::Little => i64::from_le_bytes(b),
        Endian::Big => i64::from_be_bytes(b),
    })
}

fn script_class_name(am: &AssetManager, file: &str, sf: &SerializedFile, obj: &unityfs::objectreader::ObjectReader, cache: &mut HashMap<(String, i64), Option<String>>) -> Option<String> {
    let (script_at, _) = mono_behaviour_layout(obj)?;
    let at = obj.byte_start + script_at;
    let file_id = read_i32_at(sf, at)?;
    let path_id = if obj.version >= 14 { read_i64_at(sf, at + 4)? } else { read_i32_at(sf, at + 4)? as i64 };
    let (script_file, _) = am.resolve_pptr(file, file_id, path_id)?;
    cache
        .entry((script_file.to_string(), path_id))
        .or_insert_with(|| am.read_object_value(script_file, 0, path_id).ok().and_then(|v| v.get("m_ClassName")?.as_str().map(str::to_string)).filter(|n| !n.is_empty()))
        .clone()
}

fn quick_name(sf: &SerializedFile, obj: &unityfs::objectreader::ObjectReader) -> Option<String> {
    let fields = top_fields(obj);
    let offset = if fields.first() == Some(&"m_Name") || (fields.is_empty() && NAMED_CLASSES.contains(&obj.class_id)) {
        0
    } else if let Some((_, name_at)) = mono_behaviour_layout(obj) {
        name_at
    } else {
        return None;
    };
    let at = obj.byte_start + offset;
    let head = sf.data.get(at..at + 4)?;
    let len = match sf.endian {
        Endian::Little => u32::from_le_bytes(head.try_into().ok()?),
        Endian::Big => u32::from_be_bytes(head.try_into().ok()?),
    } as usize;
    if len == 0 || len > 1024 || offset + 4 + len > obj.byte_size {
        return None;
    }
    String::from_utf8(sf.data.get(at + 4..at + 4 + len)?.to_vec()).ok()
}

fn add_dependencies(am: &mut AssetManager, deps: &[std::path::PathBuf]) {
    for dep in deps {
        if let Err(e) = am.add_dependency(dep) {
            applog!("[assets] dependency not loaded: {}", e);
        }
    }
}

fn container_names(am: &AssetManager) -> HashMap<i64, String> {
    let mut out = HashMap::new();
    for (name, sf) in &am.files {
        for obj in sf.objects.iter().filter(|o| o.class_id == 142) {
            let Ok(v) = am.read_object_value(name, 0, obj.path_id) else { continue };
            let Some(UnityValue::Array(items)) = v.get("m_Container") else { continue };
            for it in items {
                let (Some(UnityValue::String(path)), Some(asset)) = (it.get("first"), it.get("second").and_then(|s| s.get("asset"))) else {
                    continue;
                };
                if let Some((_, id)) = pptr(asset) {
                    out.entry(id).or_insert_with(|| path.rsplit('/').next().unwrap_or(path).to_string());
                }
            }
        }
    }
    out
}

fn pptr(v: &UnityValue) -> Option<(i32, i64)> {
    match v {
        UnityValue::PPtr { file_id, path_id } => Some((*file_id, *path_id)),
        _ => Some((v.get("m_FileID").and_then(as_i64)? as i32, v.get("m_PathID").and_then(as_i64)?)),
    }
}

fn as_i64(v: &UnityValue) -> Option<i64> {
    match v {
        UnityValue::Int64(x) => Some(*x),
        UnityValue::UInt64(x) => Some(*x as i64),
        UnityValue::Int32(x) => Some(*x as i64),
        UnityValue::UInt32(x) => Some(*x as i64),
        UnityValue::Int16(x) => Some(*x as i64),
        UnityValue::UInt16(x) => Some(*x as i64),
        UnityValue::Int8(x) => Some(*x as i64),
        UnityValue::UInt8(x) => Some(*x as i64),
        _ => None,
    }
}

fn as_f64(v: &UnityValue) -> Option<f64> {
    match v {
        UnityValue::Float(x) => Some(*x as f64),
        UnityValue::Double(x) => Some(*x),
        other => as_i64(other).map(|x| x as f64),
    }
}

#[tauri::command]
pub async fn assets_open(catalog: State<'_, CatalogState>, state: State<'_, AssetsState>, id: String) -> Result<Response, CommandError> {
    let t = Instant::now();
    let (files, _) = entry_closure_rel(&catalog, &id)?;
    let mut files = files.into_iter();
    let (rel, path) = files.next().ok_or("empty entry")?;
    let deps: Vec<std::path::PathBuf> = files.map(|(_, p)| p).collect();
    let unreal = entry_engine(&catalog, &id).as_deref() == Some(unspiv_core::unreal::ENGINE_ID);
    let mappings = workspace_mappings(&catalog);
    let selection = entry_selection(&catalog, &id);
    let clip_sources = if unreal { Vec::new() } else { crate::catalog::entry_clip_sources(&catalog, &id) };
    let cached = if unreal { None } else { state.take_recent(&path) };
    if unityfs::pressure::is_memory_low() {
        state.clear_recent();
    }
    let open = move || -> Result<(Arc<Opened>, Vec<ObjectView>, Option<RecentFile>), String> {
        if unreal {
            let (asset, objects) = std::panic::catch_unwind(|| crate::assets_unreal::open(&path, &rel, mappings.as_deref()))
                .map_err(|_| "parser panicked".to_string())??;
            return Ok((Arc::new(Opened::Unreal(asset)), objects, None));
        }
        let (recent, fresh) = match cached {
            Some(hit) => (hit, false),
            None => {
                let mut am = std::panic::catch_unwind(|| AssetManager::open_path(&path)).map_err(|_| "parser panicked".to_string())??;
                let own: Vec<String> = am.files.keys().cloned().collect();
                if am.files.values().any(|sf| sf.objects.iter().any(|o| o.class_id == 213)) {
                    add_dependencies(&mut am, &deps);
                }
                let bytes = heap_bytes(&am);
                (RecentFile { path: path.clone(), opened: Arc::new(Opened::Unity(am)), own, bytes }, true)
            }
        };
        let Opened::Unity(am) = recent.opened.as_ref() else { return Err("not a Unity file".to_string()) };
        let own = &recent.own;
        let names = container_names(&am);
        let mut objects = Vec::new();
        let mut scripts = HashMap::new();
        for (file, sf) in am.files.iter().filter(|(f, _)| own.contains(f)) {
            for obj in sf.objects.iter().filter(|o| o.class_id != 142 && selection.wants(file, o.class_id, o.path_id)) {
                let name = quick_name(sf, obj)
                    .or_else(|| (obj.class_id == 48).then(|| shader_object_name(am, file, obj.path_id)).flatten())
                    .or_else(|| names.get(&obj.path_id).cloned())
                    .or_else(|| script_class_name(am, file, sf, obj, &mut scripts))
                    .unwrap_or_default();
                objects.push(ObjectView {
                    file: file.clone(),
                    path_id: obj.path_id.to_string(),
                    class_id: obj.class_id,
                    type_name: obj.type_name().to_string(),
                    name,
                    size: obj.byte_size,
                });
            }
        }
        let rank = |o: &ObjectView| VIEW_ORDER.iter().position(|(c, _, _)| *c == o.class_id).unwrap_or(VIEW_ORDER.len());
        objects.sort_by(|a, b| {
            rank(a)
                .cmp(&rank(b))
                .then_with(|| a.type_name.cmp(&b.type_name))
                .then_with(|| unspiv_core::catalog::natural_cmp(&a.name, &b.name))
                .then_with(|| a.path_id.cmp(&b.path_id))
        });
        let opened = recent.opened.clone();
        Ok((opened, objects, fresh.then_some(recent)))
    };
    let (opened, objects, fresh) = crate::activity::spawn_blocking(move || {
        crate::resources::make_room(|| {});
        crate::resources::guarded(open)
    })
    .await
    .map_err(|e| e.to_string())??;
    let json = serde_json::to_string(&objects).map_err(|e| e.to_string())?;
    crate::resources::check_packet(json.len())?;
    if let Some(file) = fresh {
        state.remember(file);
    }
    let handle = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    state.files.lock().unwrap().insert(handle, opened);
    if !clip_sources.is_empty() {
        state.clip_sources.lock().unwrap().insert(handle, Arc::new(clip_sources));
    }
    eprintln!("[assets] open {}: {} objects in {} ms", id, objects.len(), t.elapsed().as_millis());
    Ok(Response::new(format!(r#"{{"handle":{},"objects":{}}}"#, handle, json).into_bytes()))
}

const JSON_LIMIT: usize = 2 * 1024 * 1024;

#[tauri::command]
pub async fn assets_preview(state: State<'_, AssetsState>, handle: u32, file: String, path_id: String) -> Result<Response, CommandError> {
    let path_id: i64 = path_id.parse().map_err(|_| format!("bad path id: {}", path_id))?;
    let opened = state.files.lock().unwrap().get(&handle).cloned().ok_or_else(|| format!("assets {} not open", handle))?;
    let sources = state.clip_sources.lock().unwrap().get(&handle).cloned().unwrap_or_default();
    crate::activity::spawn_blocking(move || {
        let (meta, payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match &*opened {
            Opened::Unity(am) => preview(am, &file, path_id, &opened, &sources),
            Opened::Unreal(asset) => crate::assets_unreal::preview(asset, path_id as usize),
        }))
        .map_err(|_| "parser panicked".to_string())??;
        let mut out = crate::framed_header(meta.to_string(), payload.len());
        out.extend_from_slice(&payload);
        Ok(Response::new(out))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn assets_reserve_file(dir: String, name: String, fallback: String, ext: String) -> Result<String, CommandError> {
    let stem = unityfs::export::export_file_name(&name, &fallback);
    let file = if ext.is_empty() { stem } else { format!("{}.{}", stem, ext) };
    let path = unityfs::export::reserve_unique_file(std::path::Path::new(&dir), &file).map_err(|e| e.to_string())?;
    Ok(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(file))
}

#[tauri::command]
pub async fn assets_export_hdr(state: State<'_, AssetsState>, handle: u32, file: String, path_id: String, dir: String, name: String, fallback: String) -> Result<String, CommandError> {
    let path_id: i64 = path_id.parse().map_err(|_| format!("bad path id: {}", path_id))?;
    let opened = state.files.lock().unwrap().get(&handle).cloned().ok_or_else(|| format!("assets {} not open", handle))?;
    crate::activity::spawn_blocking(move || -> Result<String, String> {
        let Opened::Unity(am) = &*opened else { return Err("not a Unity texture".to_string()) };
        let sf = am.files.get(&file).ok_or_else(|| format!("{} not found", file))?;
        let value = am.read_object_value(&file, 0, path_id)?;
        let class_id = sf.objects.iter().find(|o| o.path_id == path_id).map_or(0, |o| o.class_id);
        let (w, h, rgba) = if layers::is_layered(class_id) {
            let images = layers::read_hdr_layers(class_id, &value, am, &sf.unity_version, sf.target_platform).ok_or("not an HDR texture")?;
            let sheet = images.sheet().ok_or("could not lay out the texture layers")?;
            (sheet.width, sheet.height, sheet.pixels)
        } else {
            let image = unityfs::hdr::texture_bytes(&value, am);
            unityfs::hdr::decode_hdr_texture(&value, &image, sf.target_platform, true).ok_or("not an HDR texture")?
        };
        let exr = unityfs::hdr::encode_exr(w, h, &rgba)?;
        let target = format!("{}.exr", unityfs::export::export_file_name(&name, &fallback));
        let path = unityfs::export::reserve_unique_file(std::path::Path::new(&dir), &target).map_err(|e| e.to_string())?;
        std::fs::write(&path, exr).map_err(|e| e.to_string())?;
        Ok(path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(target))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(CommandError::from)
}

#[tauri::command]
pub fn assets_close(state: State<'_, AssetsState>, handle: u32) {
    let file = state.files.lock().unwrap().remove(&handle);
    std::thread::spawn(move || drop(file));
    state.clip_sources.lock().unwrap().remove(&handle);
}

pub type Preview = (serde_json::Value, Vec<u8>);

fn preview(am: &AssetManager, file: &str, path_id: i64, opened: &Arc<Opened>, sources: &[std::path::PathBuf]) -> Result<Preview, String> {
    let sf = am.files.get(file).ok_or_else(|| format!("{} not found", file))?;
    let obj = sf.objects.iter().find(|o| o.path_id == path_id).ok_or("object not found")?;
    let value = am.read_object_value(file, 0, path_id)?;
    Ok(match obj.class_id {
        28 => texture_preview(am, &value, path_id, file)?,
        id if layers::is_layered(id) => layers_preview(am, sf, id, &value)?,
        213 => sprite_preview(am, file, &value)?,
        83 => media_meta("audio", &value, unityfs::classes::audioclip::playable(unityfs::classes::audioclip::audio_bytes(&value, am, file))),
        329 | 152 => video_preview(am, &value),
        128 => font_preview(&value),
        49 => text_preview(&value),
        48 => shader_preview(&value, &sf.unity_version),
        74 => anim_preview(am, file, &clip_names(opened, am, sources), &value, &sf.unity_version),
        _ => json_preview(&value),
    })
}

const SHADER_SKIP: [&str; 11] = ["progVertex", "progFragment", "progGeometry", "progHull", "progDomain", "progRayTracing", "m_PropInfo", "compressedBlob", "offsets", "compressedLengths", "decompressedLengths"];

fn shader_object_name(am: &AssetManager, file: &str, path_id: i64) -> Option<String> {
    unityfs::shader::shader_name(&am.read_object_skipping(file, 0, path_id, &SHADER_SKIP).ok()?)
}

fn shader_preview(value: &UnityValue, version: &unityfs::UnityVersion) -> Preview {
    match unityfs::shader::shader_text(value, version) {
        Some(text) => (serde_json::json!({ "kind": "text", "encoding": "utf-8", "size": text.len(), "ext": "shader", "info": unityfs::shader::platform_names(value) }), text.into_bytes()),
        None => json_preview(value),
    }
}

type ClipNamesCache = Option<(std::sync::Weak<Opened>, Vec<std::path::PathBuf>, Arc<unityfs::anim::ClipNames>)>;

static CLIP_NAMES: Mutex<ClipNamesCache> = Mutex::new(None);

fn clip_names(opened: &Arc<Opened>, am: &AssetManager, sources: &[std::path::PathBuf]) -> Arc<unityfs::anim::ClipNames> {
    let mut cache = CLIP_NAMES.lock().unwrap();
    if let Some((owner, cached_sources, names)) = cache.as_ref() {
        if owner.upgrade().is_some_and(|o| Arc::ptr_eq(&o, opened)) && cached_sources == sources {
            return names.clone();
        }
    }
    let mut names = unityfs::anim::ClipNames::collect(am);
    names.add_files(sources, &unityfs::anim::wanted_paths(am));
    let names = Arc::new(names);
    *cache = Some((Arc::downgrade(opened), sources.to_vec(), names.clone()));
    names
}

fn anim_preview(am: &AssetManager, file: &str, names: &unityfs::anim::ClipNames, value: &UnityValue, version: &unityfs::UnityVersion) -> Preview {
    match unityfs::anim::anim_yaml(value, names, version) {
        Some(text) => {
            let muscle = value.get("m_MuscleClip");
            let length = muscle.and_then(|m| m.get("m_StopTime")).and_then(as_f64).unwrap_or(0.0) - muscle.and_then(|m| m.get("m_StartTime")).and_then(as_f64).unwrap_or(0.0);
            let rate = value.get("m_SampleRate").and_then(as_f64).unwrap_or(0.0);
            let refs = unityfs::anim::pptr_references(value, version, am, file);
            let mut info = vec![duration(length.max(0.0)), format!("{} fps", rate)];
            if !refs.is_empty() {
                info.push(format!("PPtr {}", refs.len()));
            }
            (serde_json::json!({ "kind": "text", "encoding": "utf-8", "size": text.len(), "ext": "anim", "info": info, "refs": refs }), text.into_bytes())
        }
        None => json_preview(value),
    }
}

fn texture_preview(am: &AssetManager, value: &UnityValue, path_id: i64, file: &str) -> Result<Preview, String> {
    let (w, h, rgba) = unspiv_core::env::texture_rgba(am, value, path_id, Some(file)).ok_or("could not decode texture")?;
    let format = value.get("m_TextureFormat").and_then(as_i64).unwrap_or(-1);
    let mut info = vec![format!("{}×{}", w, h), texture_format_name(format)];
    if let Some(mips) = value.get("m_MipCount").and_then(as_i64).filter(|&m| m > 1) {
        info.push(format!("mips {}", mips));
    }
    Ok((serde_json::json!({ "kind": "image", "width": w, "height": h, "format": format, "hdr": unityfs::hdr::is_hdr_format(format as i32), "info": info }), rgba))
}

pub fn sheet_preview(images: &Layers<u8>, format: serde_json::Value, format_name: String, hdr: bool) -> Result<Preview, String> {
    let sheet = images.sheet().ok_or("could not lay out the texture layers")?;
    let count = images.images.len();
    let layers = if sheet.shown < count { format!("layers {}/{}", sheet.shown, count) } else { format!("layers {}", count) };
    let info = [format!("{}×{}", images.width, images.height), format_name, layers];
    let rgba = sheet.pixels.chunks_exact(sheet.width * 4).rev().flatten().copied().collect();
    Ok((serde_json::json!({ "kind": "image", "width": sheet.width, "height": sheet.height, "format": format, "hdr": hdr, "info": info }), rgba))
}

fn layers_preview(am: &AssetManager, sf: &SerializedFile, class_id: i32, value: &UnityValue) -> Result<Preview, String> {
    let format = layers::texture_format(value, &sf.unity_version).ok_or("unsupported texture format")?;
    let images = layers::read_layers(class_id, value, am, &sf.unity_version, sf.target_platform).ok_or("could not decode texture")?;
    sheet_preview(&images, format.into(), texture_format_name(format as i64), unityfs::hdr::is_hdr_format(format))
}

fn sprite_preview(am: &AssetManager, file: &str, value: &UnityValue) -> Result<Preview, String> {
    let image = SpriteAtlases::open(am).image(file, value).ok_or("the sprite image could not be read; its texture may be in another file")?;
    let rgba = image.rgba.chunks_exact(image.width * 4).rev().flatten().copied().collect();
    Ok((serde_json::json!({ "kind": "image", "width": image.width, "height": image.height, "info": [format!("{}×{}", image.width, image.height)] }), rgba))
}

fn font_preview(value: &UnityValue) -> Preview {
    let Some(data) = unityfs::classes::font::font_data(value) else { return json_preview(value) };
    let mime = unityfs::classes::font::mime(data);
    let kind = if mime.is_empty() { "binary" } else { "font" };
    let ext = unityfs::classes::font::extension(data);
    (serde_json::json!({ "kind": kind, "mime": mime, "ext": ext, "info": [ext.to_uppercase()] }), data.to_vec())
}

fn video_preview(am: &AssetManager, value: &UnityValue) -> Preview {
    let data = unityfs::classes::videoclip::video_bytes(value, am);
    if data.is_empty() {
        return (serde_json::json!({ "kind": "none", "message": "no data" }), data);
    }
    let ext = unityfs::classes::videoclip::extension(&data, value);
    let mime = unityfs::classes::videoclip::mime(&ext);
    let kind = if mime.is_empty() { "binary" } else { "video" };
    let length = value.get("m_FrameCount").and_then(as_f64).zip(value.get("m_FrameRate").and_then(as_f64)).filter(|(_, r)| *r > 0.0).map(|(n, r)| n / r);
    let mut info = vec![ext.to_uppercase()];
    if let (Some(w), Some(h)) = (value.get("Width").and_then(as_i64), value.get("Height").and_then(as_i64)) {
        info.push(format!("{}×{}", w, h));
    }
    if let Some(rate) = value.get("m_FrameRate").and_then(as_f64).filter(|r| *r > 0.0) {
        info.push(format!("{} fps", (rate * 100.0).round() / 100.0));
    }
    info.extend(length.map(duration));
    (serde_json::json!({ "kind": kind, "mime": mime, "ext": ext, "length": length, "info": info }), data)
}

fn media_meta(kind: &str, value: &UnityValue, data: Vec<u8>) -> Preview {
    let (mut mime, mut ext) = sniff_media(&data);
    if kind == "audio" && mime == "video/mp4" {
        (mime, ext) = ("audio/mp4", "m4a");
    }
    let length = value.get("m_Length").and_then(as_f64);
    let mut meta = serde_json::json!({ "kind": kind, "mime": mime, "ext": ext, "length": length, "info": audio_info(value, ext, length) });
    if data.is_empty() {
        meta = serde_json::json!({ "kind": "none", "message": "no data" });
    } else if mime.is_empty() {
        let tag = String::from_utf8_lossy(&data[..data.len().min(4)]).into_owned();
        meta = serde_json::json!({ "kind": "none", "message": format!("unsupported format ({})", tag), "ext": ext });
    }
    (meta, data)
}

fn duration(seconds: f64) -> String {
    let tenths = (seconds.max(0.0) * 10.0).round() as u64;
    format!("{}:{:02}.{}", tenths / 600, tenths / 10 % 60, tenths % 10)
}

fn audio_info(value: &UnityValue, ext: &str, length: Option<f64>) -> Vec<String> {
    let codec = value.get("m_CompressionFormat").and_then(as_i64).map(|c| {
        ["PCM", "Vorbis", "ADPCM", "MP3", "PSMVAG", "HEVAG", "XMA", "AAC", "GCADPCM", "ATRAC9"].get(c as usize).map_or_else(|| format!("codec {}", c), |n| n.to_string())
    });
    let mut info: Vec<String> = codec.into_iter().collect();
    if !ext.is_empty() && ext != "bytes" && !info.iter().any(|c| c.eq_ignore_ascii_case(ext)) {
        info.push(ext.to_uppercase());
    }
    if let Some(ch) = value.get("m_Channels").and_then(as_i64).filter(|&c| c > 0) {
        info.push(format!("{} ch", ch));
    }
    if let Some(hz) = value.get("m_Frequency").and_then(as_i64).filter(|&f| f > 0) {
        info.push(format!("{} Hz", hz));
    }
    if let Some(bits) = value.get("m_BitsPerSample").and_then(as_i64).filter(|&b| b > 0) {
        info.push(format!("{} bit", bits));
    }
    info.extend(length.filter(|l| *l > 0.0).map(duration));
    info
}

fn texture_format_name(format: i64) -> String {
    const NAMES: [&str; 83] = [
        "", "Alpha8", "ARGB4444", "RGB24", "RGBA32", "ARGB32", "ARGBFloat", "RGB565", "BGR24", "R16", "DXT1", "DXT3", "DXT5", "RGBA4444", "BGRA32", "RHalf", "RGHalf", "RGBAHalf", "RFloat", "RGFloat",
        "RGBAFloat", "YUY2", "RGB9e5Float", "RGBFloat", "BC6H", "BC7", "BC4", "BC5", "DXT1Crunched", "DXT5Crunched", "PVRTC_RGB2", "PVRTC_RGBA2", "PVRTC_RGB4", "PVRTC_RGBA4", "ETC_RGB4", "ATC_RGB4", "ATC_RGBA8", "", "", "",
        "", "EAC_R", "EAC_R_SIGNED", "EAC_RG", "EAC_RG_SIGNED", "ETC2_RGB", "ETC2_RGBA1", "ETC2_RGBA8", "ASTC_4x4", "ASTC_5x5", "ASTC_6x6", "ASTC_8x8", "ASTC_10x10", "ASTC_12x12", "ASTC_RGBA_4x4", "ASTC_RGBA_5x5", "ASTC_RGBA_6x6", "ASTC_RGBA_8x8", "ASTC_RGBA_10x10", "ASTC_RGBA_12x12",
        "ETC_RGB4_3DS", "ETC_RGBA8_3DS", "RG16", "R8", "ETC_RGB4Crunched", "ETC2_RGBA8Crunched", "ASTC_HDR_4x4", "ASTC_HDR_5x5", "ASTC_HDR_6x6", "ASTC_HDR_8x8", "ASTC_HDR_10x10", "ASTC_HDR_12x12", "RG32", "RGB48", "RGBA64", "R8_SIGNED", "RG16_SIGNED", "RGB24_SIGNED", "RGBA32_SIGNED", "R16_SIGNED",
        "RG32_SIGNED", "RGB48_SIGNED", "RGBA64_SIGNED",
    ];
    usize::try_from(format).ok().and_then(|i| NAMES.get(i)).filter(|n| !n.is_empty()).map_or_else(|| format!("format {}", format), |n| n.to_string())
}

pub fn sniff_media(d: &[u8]) -> (&'static str, &'static str) {
    if d.starts_with(b"OggS") {
        ("audio/ogg", "ogg")
    } else if d.starts_with(b"RIFF") && d.get(8..12) == Some(b"WAVE") {
        ("audio/wav", "wav")
    } else if d.get(4..8) == Some(b"ftyp") {
        ("video/mp4", "mp4")
    } else if d.starts_with(b"ID3") || (d.len() > 1 && d[0] == 0xFF && d[1] & 0xE0 == 0xE0) {
        ("audio/mpeg", "mp3")
    } else if d.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        ("video/webm", "webm")
    } else if d.starts_with(b"FSB5") {
        ("", "fsb")
    } else {
        ("", "bytes")
    }
}

fn text_preview(value: &UnityValue) -> Preview {
    let bytes = match value.get("m_Script") {
        Some(UnityValue::String(s)) => s.as_bytes().to_vec(),
        Some(UnityValue::Bytes(b)) => b.clone(),
        _ => Vec::new(),
    };
    match text_encoding(&bytes) {
        Some(encoding) => (serde_json::json!({ "kind": "text", "encoding": encoding, "size": bytes.len(), "info": [encoding.to_uppercase()] }), bytes),
        None => (serde_json::json!({ "kind": "binary", "size": bytes.len() }), bytes),
    }
}

fn text_encoding(bytes: &[u8]) -> Option<&'static str> {
    let utf16 = |rest: &[u8], le: bool| {
        let units = rest.chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) });
        rest.len() % 2 == 0 && char::decode_utf16(units).all(|c| c.is_ok())
    };
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return std::str::from_utf8(rest).is_ok().then_some("utf-8");
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return utf16(rest, true).then_some("utf-16le");
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return utf16(rest, false).then_some("utf-16be");
    }
    (std::str::from_utf8(bytes).is_ok() && !bytes.contains(&0)).then_some("utf-8")
}

fn json_preview(value: &UnityValue) -> Preview {
    json_text_preview(&unspiv_core::env::unity_value_to_json(value))
}

pub fn json_text_preview(value: &serde_json::Value) -> Preview {
    let mut text = serde_json::to_string_pretty(value).unwrap_or_default();
    let truncated = text.len() > JSON_LIMIT;
    if truncated {
        let mut end = JSON_LIMIT;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    (serde_json::json!({ "kind": "json", "truncated": truncated }), text.into_bytes())
}

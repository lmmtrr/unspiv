use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use rayon::prelude::*;
use unspiv_core::catalog::natural_cmp;
use crate::scenes::get_model_group_key;

pub(crate) fn is_definitely_not_unity_bundle(path: &Path) -> bool {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let ext_lower = ext.to_lowercase();
        match ext_lower.as_str() {
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tga" | "tiff" | "psd" | "psb" | "ico" => true,
            "json" | "txt" | "xml" | "yaml" | "yml" | "ini" | "conf" | "md" | "meta" => true,
            "moc3" | "moc" => true,
            "skel" | "atlas" => true,
            "wav" | "mp3" | "ogg" | "flac" | "aac" | "m4a" | "wma" => true,
            "mp4" | "avi" | "mkv" | "mov" | "wmv" | "flv" | "webm" => true,
            "zip" | "7z" | "unitypackage" | "rar" | "tar" | "bz2" | "xz" => true,
            "dll" | "exe" | "pdb" | "so" | "dylib" => true,
            "html" | "css" | "js" | "ts" => true,
            "uasset" | "uexp" | "ubulk" | "uptnl" | "umap" | "utoc" | "ucas" | "pak" => true,
            _ => false,
        }
    } else {
        false
    }
}

const UGUI_CLASSES: [i32; 8] = [1, 28, 74, 114, 115, 213, 224, 687078895];

pub(crate) fn write_ugui_meta(source: &Path, bundle_path: &Path, out_dir: &Path) -> Result<bool, String> {
    let asset_manager = unityfs::AssetManager::open_classes(source, &UGUI_CLASSES)?;
    let mut rect_transforms = std::collections::BTreeMap::new();
    let mut go_names = std::collections::BTreeMap::new();
    let mut sprites = Vec::new();
    let mut image_sprites = std::collections::BTreeMap::new();
    let mut clips = Vec::new();
    for (asset_name, sf) in &asset_manager.files {
        for obj in &sf.objects {
            if obj.class_id == 1 {
                if let Ok(v) = asset_manager.read_object_value(asset_name, 0, obj.path_id) {
                    if let Some(unityfs::value::UnityValue::String(name)) = v.get("m_Name") {
                        go_names.insert(obj.path_id, name.clone());
                    }
                }
            } else if obj.class_id == 213 {
                if let Ok(v) = asset_manager.read_object_value(asset_name, 0, obj.path_id) {
                    sprites.push((asset_name, obj.path_id, v));
                }
            } else if obj.class_id == 74 {
                if let Ok(v) = asset_manager.read_object_value(asset_name, 0, obj.path_id) {
                    clips.push(v);
                }
            } else if obj.class_id == 114 {
                if let Ok(v) = asset_manager.read_object_value(asset_name, 0, obj.path_id) {
                    if let (Some(unityfs::value::UnityValue::PPtr { path_id: go_id, .. }), Some(unityfs::value::UnityValue::PPtr { path_id: sprite_id, .. })) = (v.get("m_GameObject"), v.get("m_Sprite")) {
                        image_sprites.insert(*go_id, *sprite_id);
                    }
                }
            } else if obj.class_id == 224 {
                if let Ok(v) = asset_manager.read_object_value(asset_name, 0, obj.path_id) {
                    rect_transforms.insert(obj.path_id, v);
                }
            }
        }
    }
    let atlases = unityfs::classes::sprite::SpriteAtlases::open(&asset_manager);
    let mut body_rect = None;
    let mut face_content_rect = None;
    let mut texture_names = std::collections::BTreeMap::new();
    for (asset_name, sf) in &asset_manager.files {
        for obj in &sf.objects {
            if obj.class_id == 28 {
                if let Ok(v) = asset_manager.read_object_skipping(asset_name, 0, obj.path_id, &["image data"]) {
                    if let Some(name) = v.get("m_Name").and_then(|x| x.as_str()).and_then(unityfs::texture_file_name) {
                        texture_names.insert(obj.path_id, name);
                    }
                }
            }
        }
    }
    #[derive(serde::Serialize)]
    struct Point { x: f32, y: f32 }
    #[derive(serde::Serialize)]
    struct Scale { x: f32, y: f32, z: f32 }
    #[derive(serde::Serialize)]
    struct RectData { x: f32, y: f32, w: f32, h: f32 }
    #[derive(serde::Serialize)]
    struct SpriteMeta {
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        #[serde(rename = "textureRect")]
        texture_rect: RectData,
        #[serde(rename = "textureRectOffset")]
        texture_rect_offset: Point,
        texture: String,
        rotation: u32,
    }
    #[derive(serde::Serialize)]
    struct BodySpriteMeta {
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        #[serde(rename = "textureRectOffset")]
        texture_rect_offset: Point,
        texture: String,
        ow: f32,
        oh: f32,
        rotation: u32,
    }
    #[derive(serde::Serialize)]
    struct RectTransformData {
        #[serde(rename = "anchorMin")]
        anchor_min: Point,
        #[serde(rename = "anchorMax")]
        anchor_max: Point,
        #[serde(rename = "anchoredPosition")]
        anchored_position: Point,
        #[serde(rename = "sizeDelta")]
        size_delta: Point,
        pivot: Point,
        #[serde(rename = "localScale")]
        local_scale: Scale,
    }
    fn get_float(v: &unityfs::value::UnityValue) -> Option<f32> {
        match v {
            unityfs::value::UnityValue::Float(f) => Some(*f),
            unityfs::value::UnityValue::Double(d) => Some(*d as f32),
            unityfs::value::UnityValue::Int8(i) => Some(*i as f32),
            unityfs::value::UnityValue::UInt8(u) => Some(*u as f32),
            unityfs::value::UnityValue::Int16(i) => Some(*i as f32),
            unityfs::value::UnityValue::UInt16(u) => Some(*u as f32),
            unityfs::value::UnityValue::Int32(i) => Some(*i as f32),
            unityfs::value::UnityValue::UInt32(u) => Some(*u as f32),
            unityfs::value::UnityValue::Int64(i) => Some(*i as f32),
            unityfs::value::UnityValue::UInt64(u) => Some(*u as f32),
            _ => None,
        }
    }
    fn get_point(val: &unityfs::value::UnityValue) -> Point {
        let x = val.get("x").and_then(get_float).unwrap_or(0.0);
        let y = val.get("y").and_then(get_float).unwrap_or(0.0);
        Point { x, y }
    }
    fn get_scale(val: &unityfs::value::UnityValue) -> Scale {
        let x = val.get("x").and_then(get_float).unwrap_or(1.0);
        let y = val.get("y").and_then(get_float).unwrap_or(1.0);
        let z = val.get("z").and_then(get_float).unwrap_or(1.0);
        Scale { x, y, z }
    }
    fn get_rect_transform(val: &unityfs::value::UnityValue) -> RectTransformData {
        RectTransformData {
            anchor_min: val.get("m_AnchorMin").map(get_point).unwrap_or(Point { x: 0.5, y: 0.5 }),
            anchor_max: val.get("m_AnchorMax").map(get_point).unwrap_or(Point { x: 0.5, y: 0.5 }),
            anchored_position: val.get("m_AnchoredPosition").map(get_point).unwrap_or(Point { x: 0.0, y: 0.0 }),
            size_delta: val.get("m_SizeDelta").map(get_point).unwrap_or(Point { x: 100.0, y: 100.0 }),
            pivot: val.get("m_Pivot").map(get_point).unwrap_or(Point { x: 0.5, y: 0.5 }),
            local_scale: val.get("m_LocalScale").map(get_scale).unwrap_or(Scale { x: 1.0, y: 1.0, z: 1.0 }),
        }
    }
    for rt in rect_transforms.values() {
        if let Some(unityfs::value::UnityValue::PPtr { file_id: _, path_id: go_id }) = rt.get("m_GameObject") {
            if let Some(name) = go_names.get(go_id) {
                let name_lower = name.to_lowercase();
                if name_lower == "body" {
                    body_rect = Some(get_rect_transform(rt));
                } else if name_lower == "facecontent" {
                    face_content_rect = Some(get_rect_transform(rt));
                }
            }
        }
    }
    if body_rect.is_none() {
        for rt in rect_transforms.values() {
            if let Some(unityfs::value::UnityValue::PPtr { file_id: _, path_id: go_id }) = rt.get("m_GameObject") {
                if let Some(name) = go_names.get(go_id) {
                    let name_lower = name.to_lowercase();
                    if name_lower == "image" {
                        body_rect = Some(get_rect_transform(rt));
                        break;
                    }
                }
            }
        }
    }
    if face_content_rect.is_none() {
        for rt in rect_transforms.values() {
            if let Some(unityfs::value::UnityValue::PPtr { file_id: _, path_id: go_id }) = rt.get("m_GameObject") {
                if let Some(name) = go_names.get(go_id) {
                    let name_lower = name.to_lowercase();
                    if name_lower == "facial" || name_lower == "face" {
                        face_content_rect = Some(get_rect_transform(rt));
                        break;
                    }
                }
            }
        }
    }
    let mut faces_meta = std::collections::BTreeMap::new();
    let mut body_sprite_rect = None;
    let mut body_sprite_rank: Option<u8> = None;
    for (asset_name, _, sprite) in &sprites {
        let name = sprite.get("m_Name").and_then(|x| x.as_str()).unwrap_or("");
        let name_lower = name.to_lowercase();
        let rect_val = match sprite.get("m_Rect") {
            Some(v) => v,
            None => continue,
        };
        let w = rect_val.get("width").and_then(get_float).unwrap_or(0.0);
        let h = rect_val.get("height").and_then(get_float).unwrap_or(0.0);
        let x = rect_val.get("x").and_then(get_float).unwrap_or(0.0);
        let y = rect_val.get("y").and_then(get_float).unwrap_or(0.0);
        let render = atlases.render_data(asset_name, sprite);
        let rotation = render.as_ref().map_or(0, |r| r.packing_rotation);
        let tex_rect = render.as_ref().and_then(|r| r.texture_rect).map_or(RectData { x, y, w, h }, |r| {
            if rotation == unityfs::classes::sprite::PACKING_ROTATE_90 {
                RectData { x: r.x, y: r.y, w: r.h, h: r.w }
            } else {
                RectData { x: r.x, y: r.y, w: r.w, h: r.h }
            }
        });
        let tex_offset = render.as_ref().and_then(|r| r.texture_rect_offset).map_or(Point { x: 0.0, y: 0.0 }, |o| Point { x: o.x, y: o.y });
        let tex_file = render
            .as_ref()
            .and_then(|r| r.texture.as_ref())
            .and_then(|(_, pid)| texture_names.get(pid))
            .cloned()
            .unwrap_or_default();
        if tex_rect.w <= 16.0 || tex_rect.h <= 16.0 || w <= 16.0 || h <= 16.0 {
            continue;
        }
        let body_rank = if name_lower == "body" {
            Some(0)
        } else if name_lower.parse::<u32>().is_ok() && w >= 500.0 && h >= 500.0 {
            Some(1)
        } else if name_lower.contains("stand") {
            Some(2)
        } else {
            None
        };
        if let Some(rank) = body_rank {
            if body_sprite_rank.is_some_and(|r| r < rank) {
                continue;
            }
            body_sprite_rank = Some(rank);
            body_sprite_rect = Some(BodySpriteMeta {
                x: tex_rect.x,
                y: tex_rect.y,
                w: tex_rect.w,
                h: tex_rect.h,
                texture_rect_offset: tex_offset,
                texture: tex_file,
                ow: w,
                oh: h,
                rotation,
            });
        } else if name_lower != "silhouette" {
            let meta = SpriteMeta {
                x,
                y,
                w,
                h,
                texture_rect: tex_rect,
                texture_rect_offset: tex_offset,
                texture: tex_file,
                rotation,
            };
            faces_meta.insert(name_lower, meta);
        }
    }
    if body_sprite_rect.is_none() && faces_meta.is_empty() {
        return Ok(false);
    }
    let mut pngs: Vec<String> = fs::read_dir(out_dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.path().is_file())
                .filter_map(|e| e.file_name().to_str().map(|n| n.to_string()))
                .filter(|n| n.to_ascii_lowercase().ends_with(".png") && !n.to_ascii_lowercase().contains("silhouette"))
                .collect()
        })
        .unwrap_or_default();
    pngs.sort_unstable_by(|a, b| natural_cmp(a, b));
    let atlas_name = body_sprite_rect
        .as_ref()
        .map(|b| b.texture.clone())
        .into_iter()
        .chain(faces_meta.values().map(|f| f.texture.clone()))
        .find(|t| !t.is_empty() && pngs.contains(t))
        .or_else(|| pngs.first().cloned())
        .unwrap_or_default();
    let sprite_names: std::collections::HashMap<i64, String> = sprites
        .iter()
        .filter_map(|(_, id, v)| v.get("m_Name").and_then(|x| x.as_str()).map(|n| (*id, n.to_lowercase())))
        .collect();
    let default_face = ["facecontent", "facial", "face"].iter().find_map(|target| {
        go_names
            .iter()
            .filter(|(_, n)| n.to_lowercase() == *target)
            .filter_map(|(go_id, _)| image_sprites.get(go_id))
            .filter_map(|sid| sprite_names.get(sid))
            .find(|n| faces_meta.contains_key(n.as_str()))
            .cloned()
    });
    let mut face_animations = serde_json::Map::new();
    for clip in &clips {
        let Some(keys) = sprite_clip_keys(clip, &sprite_names) else { continue };
        let Some((_, first)) = keys.first() else { continue };
        if face_animations.contains_key(first) || keys.iter().all(|(_, f)| f == first) || !keys.iter().all(|(_, f)| faces_meta.contains_key(f.as_str())) {
            continue;
        }
        let duration = clip
            .get("m_MuscleClip")
            .and_then(|m| m.get("m_StopTime"))
            .and_then(get_float)
            .unwrap_or_else(|| keys.last().map_or(0.0, |(t, _)| *t));
        if duration <= 0.0 {
            continue;
        }
        let keys: Vec<serde_json::Value> = keys.iter().map(|(t, f)| serde_json::json!({ "time": t, "face": f })).collect();
        face_animations.insert(first.clone(), serde_json::json!({ "duration": duration, "keys": keys }));
    }
    let final_json = serde_json::json!({
        "atlas": atlas_name,
        "bodyRect": body_rect,
        "faceContentRect": face_content_rect,
        "bodySpriteRect": body_sprite_rect,
        "faces": faces_meta,
        "defaultFace": default_face,
        "faceAnimations": face_animations,
    });
    let model_name = get_model_group_key(bundle_path);
    let meta_path = out_dir.join(format!("{}.meta.json", model_name));
    let file = std::fs::File::create(&meta_path).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(file, &final_json).map_err(|e| e.to_string())?;
    Ok(true)
}

fn sprite_clip_keys(clip: &unityfs::value::UnityValue, sprite_names: &std::collections::HashMap<i64, String>) -> Option<Vec<(f32, String)>> {
    use unityfs::value::UnityValue;
    let binding = clip.get("m_ClipBindingConstant")?;
    let Some(UnityValue::Array(bindings)) = binding.get("genericBindings") else { return None };
    let Some(UnityValue::Array(mapping)) = binding.get("pptrCurveMapping") else { return None };
    let is_sprite_curve = |b: &UnityValue| {
        matches!(b.get("isPPtrCurve"), Some(UnityValue::UInt8(1)) | Some(UnityValue::Boolean(true)))
            && matches!(b.get("typeID"), Some(UnityValue::Int32(114)))
    };
    let curve = bindings.iter().position(is_sprite_curve)?;
    let Some(UnityValue::Array(words)) = clip.get("m_MuscleClip")?.get("m_Clip")?.get("data")?.get("m_StreamedClip")?.get("data") else { return None };
    let words: Vec<u32> = words.iter().filter_map(|w| match w { UnityValue::UInt32(u) => Some(*u), _ => None }).collect();
    let mut keys: Vec<(f32, String)> = Vec::new();
    let mut i = 0;
    while i + 2 <= words.len() {
        let time = f32::from_bits(words[i]);
        let count = words[i + 1] as usize;
        i += 2;
        for _ in 0..count {
            if i + 5 > words.len() {
                return None;
            }
            let index = words[i] as usize;
            let value = f32::from_bits(words[i + 4]);
            i += 5;
            if index != curve || !time.is_finite() && time > 0.0 {
                continue;
            }
            let Some(UnityValue::PPtr { path_id, .. }) = mapping.get(value as usize) else { return None };
            let name = sprite_names.get(path_id)?.clone();
            let time = if time.is_finite() { time.max(0.0) } else { 0.0 };
            if keys.last().is_some_and(|(_, f)| *f == name) {
                continue;
            }
            keys.push((time, name));
        }
    }
    Some(keys)
}

pub(crate) fn is_unity_bundle_file(path: &Path) -> bool {
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 256];
    match f.read(&mut header) {
        Ok(n) => unityfs::is_unity_container(&header[..n]),
        Err(_) => false,
    }
}

pub(crate) fn find_unity_bundles(files: &[PathBuf]) -> HashSet<PathBuf> {
    files
        .par_iter()
        .filter(|p| !is_definitely_not_unity_bundle(p) && is_unity_bundle_file(p))
        .cloned()
        .collect()
}

pub(crate) fn extract_unity_bundle(bundle_path: &Path, out_dir: &Path) -> bool {
    extract_unity_bundle_as(bundle_path, bundle_path, out_dir)
}

pub(crate) fn extract_unity_bundle_as(bundle_path: &Path, name_path: &Path, out_dir: &Path) -> bool {
    extract_unity_bundle_with_progress(bundle_path, name_path, out_dir, None, &mut |_, _| {})
}

pub(crate) fn extract_unity_bundle_with_progress(bundle_path: &Path, name_path: &Path, out_dir: &Path, wanted: Option<&HashSet<(String, i64)>>, on_progress: &mut dyn FnMut(usize, usize)) -> bool {
    if let Err(e) = unityfs::extract_unity_assets_from_path_with_progress(bundle_path, out_dir, wanted, on_progress) {
        applog!("Failed to extract Unity assets from {:?}: {}", name_path, e);
        return false;
    }
    if let Err(e) = write_ugui_meta(bundle_path, name_path, out_dir) {
        applog!("Failed to read Unity UI (uGUI) sprite data from {:?}: {}", name_path, e);
    }
    true
}

pub(crate) fn extract_unity_bytes(bytes: Vec<u8>, name_path: &Path, out_dir: &Path) -> bool {
    let staged = out_dir.with_extension("download");
    if let Err(e) = fs::write(&staged, &bytes) {
        applog!("Failed to stage downloaded bundle {:?}: {}", name_path, e);
        return false;
    }
    drop(bytes);
    let extracted = extract_unity_bundle_as(&staged, name_path, out_dir);
    let _ = fs::remove_file(&staged);
    extracted
}

pub(crate) fn has_model_files(files: &[PathBuf]) -> bool {
    files.iter().any(|p| {
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        name.contains(".atlas") || name.contains(".moc") || name.ends_with("meta.json")
    })
}

pub(crate) fn copy_relative(src_root: &Path, files: &[PathBuf], dest_root: &Path) -> bool {
    let mut copied = false;
    for file_path in files {
        let Ok(rel_path) = file_path.strip_prefix(src_root) else {
            continue;
        };
        let dest_path = dest_root.join(rel_path);
        if let Some(parent) = dest_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if fs::copy(file_path, &dest_path).is_ok() {
            copied = true;
        }
    }
    copied
}

pub(crate) fn stage_directory(dir: &Path, files: Vec<PathBuf>, bundles: &HashSet<PathBuf>, dest: &Path, cancel: &AtomicBool) -> bool {
    let mut added = false;
    for bundle_path in bundles {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        if extract_unity_bundle(bundle_path, &dest.join(get_model_group_key(bundle_path))) {
            added = true;
        }
    }
    let rest: Vec<PathBuf> = files.into_iter().filter(|f| !bundles.contains(f)).collect();
    if bundles.is_empty() || has_model_files(&rest) {
        added |= copy_relative(dir, &rest, dest);
    }
    added
}

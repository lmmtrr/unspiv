use unityfs::layers::Layers;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use unrealfs::package::{ObjectExport, Package};
use unrealfs::properties::{PropValue, Properties, read_object_header};
use unrealfs::reader::Reader;
use unspiv_core::unity::detect::UNREAL_VIEW_ORDER as VIEW_ORDER;

use crate::assets::{ObjectView, Preview, json_text_preview, sniff_media};

pub struct UnrealAsset {
    pub pkg: Package,
    pub path: PathBuf,
}

pub fn open(path: &Path, rel: &str, mappings: Option<&Path>) -> Result<(UnrealAsset, Vec<ObjectView>), String> {
    let files = unrealfs::read_package_files(rel, path);
    let mut uasset = None;
    let mut uexp = None;
    let mut ubulk = None;
    let mut uptnl = None;
    for (name, data) in files {
        match Path::new(&name).extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
            Some("uasset" | "umap") => uasset = Some(data),
            Some("uexp") => uexp = Some(data),
            Some("ubulk") => ubulk = Some(data),
            Some("uptnl") => uptnl = Some(data),
            _ => {}
        }
    }
    let uasset = uasset.ok_or_else(|| format!("{}: could not read the .uasset", path.display()))?;
    let mut pkg = match uexp {
        Some(uexp) => Package::parse(rel, &uasset, uexp, ubulk)?,
        None if Package::has_embedded_exports(&uasset) => Package::parse_embedded(rel, &uasset, ubulk)?,
        None => return Err(format!("{}: the .uexp file is missing", path.display())),
    };
    pkg.uptnl = uptnl;
    if pkg.unversioned_properties {
        if let Some(file) = mappings {
            let data = std::fs::read(&file).map_err(|e| format!("{}: {}", file.display(), e))?;
            pkg.mappings = Some(Arc::new(unrealfs::usmap::Mappings::parse(&data)?));
        }
    }
    let mut objects: Vec<ObjectView> = pkg
        .exports
        .iter()
        .enumerate()
        .map(|(i, e)| ObjectView {
            file: rel.to_string(),
            path_id: i.to_string(),
            class_id: 0,
            type_name: pkg.export_class_name(e).unwrap_or("").to_string(),
            name: e.object_name.clone(),
            size: e.serial_size.max(0) as usize,
        })
        .collect();
    let rank = |o: &ObjectView| VIEW_ORDER.iter().position(|(c, _)| *c == o.type_name).unwrap_or(VIEW_ORDER.len());
    objects.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.type_name.cmp(&b.type_name))
            .then_with(|| unspiv_core::catalog::natural_cmp(&a.name, &b.name))
    });
    Ok((UnrealAsset { pkg, path: path.to_path_buf() }, objects))
}

pub fn preview(asset: &UnrealAsset, index: usize) -> Result<Preview, String> {
    let pkg = &asset.pkg;
    let export = pkg.exports.get(index).ok_or("object not found")?;
    let class = pkg.export_class_name(export).unwrap_or("");
    match class {
        "Texture2D" | "TextureCube" | "Texture2DArray" => texture_preview(pkg, export),
        "SoundWave" => sound_preview(pkg, export),
        "FileMediaSource" => media_source_preview(asset, export),
        "DataTable" => Ok(json_text_preview(&data_table_json(pkg)?)),
        "StringTable" => Ok(json_text_preview(&string_table_json(pkg, export)?)),
        _ => Ok(json_text_preview(&object_json(pkg, export)?)),
    }
}

pub fn extract(path: &Path, rel: &str, mappings: Option<&Path>) -> Result<(Vec<(String, Vec<u8>)>, Vec<String>), String> {
    let (asset, _) = open(path, rel, mappings)?;
    let pkg = &asset.pkg;
    let fallback = path.file_stem().map_or_else(|| "asset".to_string(), |s| s.to_string_lossy().into_owned());
    let mut files = Vec::new();
    let mut errors = Vec::new();
    for export in &pkg.exports {
        let class = pkg.export_class_name(export).unwrap_or("");
        if !unspiv_core::unity::detect::is_unreal_viewable(class) {
            continue;
        }
        let stem = unityfs::export::export_file_name(&export.object_name, &fallback);
        let result = match class {
            "Texture2D" | "TextureCube" | "Texture2DArray" => texture_png(pkg, export).map(|data| Some(("png".to_string(), data))),
            "SoundWave" => sound_preview(pkg, export).map(|p| media_file(p)),
            "FileMediaSource" => media_source_preview(&asset, export).and_then(|p| match p.0["kind"].as_str() {
                Some("json") => object_json(pkg, export).map(|v| Some(json_file(&v))),
                _ => Ok(media_file(p)),
            }),
            "DataTable" => data_table_json(pkg).map(|v| Some(json_file(&v))),
            "StringTable" => string_table_json(pkg, export).map(|v| Some(json_file(&v))),
            _ => object_json(pkg, export).map(|v| Some(json_file(&v))),
        };
        match result {
            Ok(Some((ext, data))) => files.push((format!("{}.{}", stem, ext), data)),
            Ok(None) => errors.push(format!("{} {}: no data", class, export.object_name)),
            Err(e) => errors.push(format!("{} {}: {}", class, export.object_name, e)),
        }
    }
    Ok((files, errors))
}

fn texture_layers(pkg: &Package, export: &ObjectExport) -> Result<(Layers<u8>, String), String> {
    let tex = unrealfs::texture::read_texture_layers(pkg, export)?;
    Ok((Layers { width: tex.width, height: tex.height, cube: tex.cube, images: tex.images }, tex.format))
}

fn texture_png(pkg: &Package, export: &ObjectExport) -> Result<Vec<u8>, String> {
    let sheet = texture_layers(pkg, export)?.0.sheet().ok_or("could not lay out the texture layers")?;
    unityfs::export::encode_png(&sheet.pixels, sheet.width, sheet.height).map_err(|e| e.to_string())
}

fn media_file((meta, data): Preview) -> Option<(String, Vec<u8>)> {
    if data.is_empty() {
        return None;
    }
    Some((meta["ext"].as_str().unwrap_or("bin").to_string(), data))
}

fn json_file(value: &serde_json::Value) -> (String, Vec<u8>) {
    ("json".to_string(), serde_json::to_vec_pretty(value).unwrap_or_default())
}

fn object_json(pkg: &Package, export: &ObjectExport) -> Result<serde_json::Value, String> {
    Ok(props_json(pkg, &properties(pkg, export)?))
}

fn properties(pkg: &Package, export: &ObjectExport) -> Result<Properties, String> {
    let data = pkg.export_data(export)?;
    read_object_header(pkg, export, &mut Reader::new(data))
}

fn texture_preview(pkg: &Package, export: &ObjectExport) -> Result<Preview, String> {
    if pkg.export_class_name(export) != Some("Texture2D") {
        let (images, format) = texture_layers(pkg, export)?;
        return crate::assets::sheet_preview(&images, format.clone().into(), format, false);
    }
    let tex = unrealfs::texture::read_texture_export(pkg, export)?;
    let row = tex.width * 4;
    let mut rgba = Vec::with_capacity(tex.rgba.len());
    for y in (0..tex.height).rev() {
        rgba.extend_from_slice(&tex.rgba[y * row..(y + 1) * row]);
    }
    let info = [format!("{}×{}", tex.width, tex.height), format!("{}", tex.format)];
    Ok((serde_json::json!({ "kind": "image", "width": tex.width, "height": tex.height, "format": tex.format, "rect": null, "info": info }), rgba))
}

fn sound_preview(pkg: &Package, export: &ObjectExport) -> Result<Preview, String> {
    let (format, audio, length, error) = match unrealfs::sound::read_sound(pkg, export) {
        Ok(sound) => (sound.format, crate::unreal_sound::playable(sound.data), sound.duration, None),
        Err(e) => (String::new(), scan_ogg(pkg.export_data(export)?), None, Some(e)),
    };
    let audio = if audio.is_empty() { pkg.ubulk.as_deref().map(scan_ogg).unwrap_or_default() } else { audio };
    let (mime, ext) = sniff_media(&audio);
    let meta = if audio.is_empty() {
        serde_json::json!({ "kind": "none", "message": error.unwrap_or_else(|| "no audio data".to_string()) })
    } else if mime.is_empty() {
        let label = if format.is_empty() { String::from_utf8_lossy(&audio[..audio.len().min(4)]).into_owned() } else { format };
        serde_json::json!({ "kind": "none", "message": format!("unsupported format ({})", label), "ext": ext })
    } else {
        serde_json::json!({ "kind": "audio", "mime": mime, "ext": ext, "length": length })
    };
    Ok((meta, audio))
}

fn scan_ogg(data: &[u8]) -> Vec<u8> {
    let find = |from: usize| data.get(from..).and_then(|d| d.windows(4).position(|w| w == b"OggS")).map(|p| p + from);
    let mut out = Vec::new();
    let mut pos = match find(0) {
        Some(p) => p,
        None => return out,
    };
    loop {
        let Some(header) = data.get(pos..pos + 27) else { break };
        if &header[..4] != b"OggS" {
            match find(pos) {
                Some(p) => {
                    pos = p;
                    continue;
                }
                None => break,
            }
        }
        let segments = header[26] as usize;
        let Some(table) = data.get(pos + 27..pos + 27 + segments) else { break };
        let len = 27 + segments + table.iter().map(|&b| b as usize).sum::<usize>();
        let Some(page) = data.get(pos..pos + len) else { break };
        out.extend_from_slice(page);
        let last = header[5] & 0x04 != 0;
        pos += len;
        if last {
            break;
        }
    }
    out
}

fn media_source_preview(asset: &UnrealAsset, export: &ObjectExport) -> Result<Preview, String> {
    let props = properties(&asset.pkg, export)?;
    let file = match props.get("FilePath") {
        Some(PropValue::Name(p)) if !p.is_empty() => p.replace('\\', "/"),
        _ => return Ok(json_text_preview(&props_json(&asset.pkg, &props))),
    };
    let found = find_media_file(&asset.path, &file).or_else(|| find_media_file(&asset.path, &Path::new(&file).with_extension("usm").to_string_lossy()));
    let Some(found) = found else {
        return Ok((serde_json::json!({ "kind": "none", "message": format!("media file not found: {}", file) }), Vec::new()));
    };
    if found.extension().is_some_and(|e| e.eq_ignore_ascii_case("usm")) {
        if let Some(data) = crate::cri::usm_wrapped(&found)? {
            let (mime, ext) = sniff_media(&data);
            return Ok((serde_json::json!({ "kind": "video", "mime": mime, "ext": ext }), data));
        }
    }
    if found.extension().is_some_and(|e| e.eq_ignore_ascii_case("bk2")) {
        return Ok((serde_json::json!({ "kind": "bink", "path": found.to_string_lossy() }), Vec::new()));
    }
    let data = std::fs::read(&found).map_err(|e| format!("{}: {}", found.display(), e))?;
    let (mime, ext) = sniff_media(&data);
    let ext = if ext == "bytes" {
        found.extension().and_then(|e| e.to_str()).unwrap_or("bin").to_ascii_lowercase()
    } else {
        ext.to_string()
    };
    let meta = if mime.is_empty() {
        serde_json::json!({ "kind": "none", "message": format!("unsupported format ({})", found.display()), "ext": ext })
    } else {
        let kind = if mime.starts_with("audio/") { "audio" } else { "video" };
        serde_json::json!({ "kind": kind, "mime": mime, "ext": ext })
    };
    Ok((meta, data))
}

fn find_media_file(package: &Path, file: &str) -> Option<PathBuf> {
    let relative = file.trim_start_matches("./");
    let rel_path = Path::new(relative);
    if rel_path.is_absolute() || !rel_path.components().all(|c| matches!(c, std::path::Component::Normal(_))) {
        return None;
    }
    let mut dir = package.parent();
    while let Some(d) = dir {
        for candidate in [d.join(rel_path), d.join("Movies").join(rel_path)] {
            if unrealfs::lazy::ensure(&candidate).is_ok() && candidate.is_file() {
                return Some(candidate);
            }
        }
        dir = d.parent();
    }
    None
}

fn data_table_json(pkg: &Package) -> Result<serde_json::Value, String> {
    let rows = unrealfs::data_table::read_data_table(pkg).ok_or("package has no DataTable export")??;
    let mut map = serde_json::Map::new();
    for (name, props) in &rows {
        map.insert(name.clone(), props_json(pkg, props));
    }
    Ok(serde_json::Value::Object(map))
}

fn string_table_json(pkg: &Package, export: &ObjectExport) -> Result<serde_json::Value, String> {
    let data = pkg.export_data(export)?;
    let mut r = Reader::new(data);
    read_object_header(pkg, export, &mut r)?;
    let read = |r: &mut Reader| -> Result<serde_json::Value, String> {
        let namespace = r.fstring()?;
        let count = r.count(8)?;
        let mut entries = serde_json::Map::new();
        for _ in 0..count {
            let key = r.fstring()?;
            entries.insert(key, serde_json::Value::String(r.fstring()?));
        }
        Ok(serde_json::json!({ "namespace": namespace, "entries": entries }))
    };
    read(&mut r).or_else(|_| object_json(pkg, export))
}

fn props_json(pkg: &Package, props: &Properties) -> serde_json::Value {
    let mut keys: Vec<&String> = props.keys().collect();
    keys.sort();
    let mut map = serde_json::Map::new();
    for k in keys {
        map.insert(k.clone(), value_json(pkg, &props[k]));
    }
    serde_json::Value::Object(map)
}

fn value_json(pkg: &Package, v: &PropValue) -> serde_json::Value {
    match v {
        PropValue::Bool(b) => serde_json::json!(b),
        PropValue::Int(i) => serde_json::json!(i),
        PropValue::Float(f) => serde_json::json!(f),
        PropValue::Name(s) => serde_json::json!(s),
        PropValue::Object(0) => serde_json::Value::Null,
        PropValue::Object(i) => match pkg.import_path(*i) {
            Some(p) => serde_json::json!(p),
            None => pkg.object_name(*i).map_or(serde_json::Value::Null, |n| serde_json::json!(n)),
        },
        PropValue::Vector(x) => serde_json::json!(x),
        PropValue::Color(x) => serde_json::json!(x),
        PropValue::Struct(s) => props_json(pkg, s),
        PropValue::Array(a) => serde_json::Value::Array(a.iter().map(|x| value_json(pkg, x)).collect()),
        PropValue::Bytes(b) => serde_json::json!(b),
        PropValue::Map(m) => serde_json::Value::Array(m.iter().map(|(k, x)| serde_json::json!([value_json(pkg, k), value_json(pkg, x)])).collect()),
        PropValue::Other => serde_json::Value::Null,
    }
}

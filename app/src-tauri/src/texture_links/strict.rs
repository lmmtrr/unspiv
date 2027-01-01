use std::collections::HashSet;
use std::path::Path;

use unspiv_core::scan::ListedFile;

use super::normalize;
use crate::binary::media_kind;

const MASK_INFIXES: [&str; 6] = ["-mask", "_mask", ".mask", "-alpha", "_alpha", ".alpha"];
const MASK_EXTS: [&str; 2] = [".png", ".webp"];

fn json_strings(value: Option<&serde_json::Value>) -> Vec<String> {
    value.and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect()).unwrap_or_default()
}

fn model_textures(path: &Path) -> Vec<String> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name.ends_with(".model3.json") || name.ends_with(".model.json") || name == "model.json" {
        let Some(json) = std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()) else { return Vec::new() };
        let mut list = json_strings(json.pointer("/FileReferences/Textures"));
        list.extend(json_strings(json.get("textures")));
        return list;
    }
    if !name.contains(".atlas") || media_kind(path).is_some_and(|k| k.0 != "text") {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(path) else { return Vec::new() };
    let mut list: Vec<String> = String::from_utf8_lossy(&bytes)
        .lines()
        .map(str::trim)
        .filter(|l| !l.contains(':') && media_kind(Path::new(l)).is_some_and(|k| k.0 == "image"))
        .map(String::from)
        .collect();
    if list.is_empty() {
        return list;
    }
    let mut stems: Vec<String> = list.iter().filter_map(|page| page.rsplit_once('.')).map(|(stem, _)| stem.to_string()).collect();
    stems.extend(name.split_once(".atlas").map(|(stem, _)| stem.to_string()));
    list.extend(stems.iter().flat_map(|stem| mask_names(stem)));
    list
}

fn mask_names(stem: &str) -> impl Iterator<Item = String> + '_ {
    MASK_INFIXES.iter().flat_map(move |infix| MASK_EXTS.iter().map(move |ext| format!("{stem}{infix}{ext}")))
}

pub(super) fn used_textures(files: &[ListedFile]) -> HashSet<String> {
    files
        .iter()
        .flat_map(|f| {
            let dir = f.path.parent().unwrap_or(Path::new(""));
            model_textures(&f.path).into_iter().map(move |t| normalize(&dir.join(t).to_string_lossy()))
        })
        .collect()
}

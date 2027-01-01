use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use unspiv_core::catalog::natural_cmp;
use unspiv_core::list_files;
use unspiv_core::scan::{ListedFile, list_file_entries};

#[derive(serde::Serialize, Clone)]
pub(crate) struct SceneData {
    name: String,
    #[serde(rename = "mainExt")]
    main_ext: String,
    #[serde(rename = "atlasExt")]
    atlas_ext: String,
    files: Vec<String>,
    #[serde(rename = "isMerged")]
    is_merged: bool,
    #[serde(rename = "motionFiles", skip_serializing_if = "Vec::is_empty")]
    motion_files: Vec<String>,
    #[serde(rename = "settingsFile", skip_serializing_if = "Option::is_none")]
    settings_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    root: Option<String>,
}

const MODEL_FILE_SUFFIXES: &[&str] = &[".model3.json", ".model.json", ".meta.json", ".skel", ".atlas", ".moc3", ".moc", ".json"];

pub(crate) fn model_file_key(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy().to_lowercase();
    MODEL_FILE_SUFFIXES.iter().find_map(|s| name.find(s).filter(|&i| i > 0).map(|i| name[..i].to_string()))
}

impl SceneData {
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    pub(crate) fn set_root(&mut self, root: String) {
        self.root = Some(root);
    }

    pub(crate) fn root(&self) -> Option<&str> {
        self.root.as_deref()
    }

    pub(crate) fn same_scene(&self, other: &SceneData) -> bool {
        self.root == other.root && self.name == other.name && self.main_ext == other.main_ext
    }

    pub(crate) fn main_path(&self) -> String {
        format!("{}{}", self.name, self.main_ext)
    }

    pub(crate) fn matches_file_key(&self, key: &str) -> bool {
        let name = self.name.rsplit('/').next().unwrap_or(&self.name).to_lowercase();
        let dotted = format!("{key}.");
        name == key || self.files.iter().map(|f| f.to_lowercase()).any(|f| f == key || f.starts_with(&dotted))
    }
}

pub(crate) fn get_model_group_key(path: &Path) -> String {
    let mut stem = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "bundle".to_string());
    stem = stem.to_lowercase();
    for ext in &[".ab", ".asset", ".assets", ".assetbundle", ".bundle", ".bytes", ".prefab", ".unity3d"] {
        if stem.ends_with(ext) {
            stem = stem[..stem.len() - ext.len()].to_string();
        }
    }
    for marker in &["l2d_", "live2d_", "spine_", "chara_", "character_"] {
        if let Some(idx) = stem.find(marker) {
            let start_digits = idx + marker.len();
            let mut end_digits = start_digits;
            while end_digits < stem.len() && stem.as_bytes()[end_digits].is_ascii_digit() {
                end_digits += 1;
            }
            if end_digits > start_digits {
                stem = stem[..end_digits].to_string();
                break;
            }
        }
    }
    let suffixes = &[
        "texture", "textures", "tex",
        "moc", "moc3",
        "physics", "physics3",
        "pose", "pose3",
        "motion", "motion3",
        "expression", "expressions", "exp", "exp3",
        "userdata", "userdata3",
        "cdi", "cdi3",
        "postprocess", "postprocessing",
        "material", "materials", "mat",
        "controller", "controllers",
        "animator", "animation", "animations",
        "prefab", "prefabs",
        "asset", "assets",
        "bundle", "bundles",
        "model", "model3"
    ];
    let mut changed = true;
    while changed {
        changed = false;        
        if let Some(idx) = stem.rfind('_') {
            let part = &stem[idx + 1 ..];
            if part.len() >= 8 && part.chars().all(|c| c.is_ascii_hexdigit()) {
                stem = stem[..idx].to_string();
                changed = true;
                continue;
            }
        }        
        if let Some(idx) = stem.rfind('_') {
            let part = &stem[idx + 1 ..];
            if !part.is_empty() && part.len() <= 3 && part.chars().all(|c| c.is_ascii_digit()) {
                stem = stem[..idx].to_string();
                changed = true;
                continue;
            }
        }        
        if let Some(idx) = stem.rfind('_') {
            let suffix = &stem[idx..];
            let prefix = &stem[..idx];
            if prefix.contains(suffix) {
                stem = prefix.to_string();
                changed = true;
                continue;
            }
        }        
        for suffix in suffixes {
            let suffix_with_underscore = format!("_{}", suffix);
            if stem.ends_with(&suffix_with_underscore) {
                stem = stem[..stem.len() - suffix_with_underscore.len()].to_string();
                changed = true;
                break;
            }
        }        
        if stem.ends_with('_') || stem.ends_with('.') || stem.ends_with('-') {
            stem.pop();
            changed = true;
        }
    }
    let sanitize = |s: &str| s.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "");
    let sanitized = sanitize(&stem);
    if !sanitized.is_empty() {
        return sanitized;
    }
    let fallback = path
        .file_stem()
        .map(|s| sanitize(&s.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if fallback.is_empty() {
        "bundle".to_string()
    } else {
        fallback
    }
}

pub(crate) fn is_live2d_texture_name(name: &str) -> bool {
    let name_lower = name.to_lowercase();
    if !name_lower.ends_with(".png") {
        return false;
    }
    let stem = &name_lower[..name_lower.len() - 4];
    if !stem.starts_with("texture") {
        return false;
    }
    let rest = if stem.starts_with("texture_") {
        &stem["texture_".len()..]
    } else {
        &stem["texture".len()..]
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit())
}

pub(crate) fn move_into_subdir(dir: &Path, sub: &str, filename: &str) -> bool {
    let src = dir.join(filename);
    let dest_dir = dir.join(sub);
    let dest = dest_dir.join(filename);
    if src.exists() {
        let _ = fs::create_dir_all(&dest_dir);
        if let Err(e) = fs::rename(&src, &dest) {
            if fs::copy(&src, &dest).is_ok() {
                let _ = fs::remove_file(&src);
            } else {
                applog!("Failed to move {:?}: {}", src, e);
            }
        }
    }
    dest.exists() || src.exists()
}

fn loose_file_key(name: &str) -> String {
    let key: String = name.rsplit(['/', '\\']).next().unwrap_or(name).to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect();
    key.replace("exp3exp3", "exp3")
}

pub(crate) fn repair_model3_references(dir: &Path) {
    let names: Vec<String> = fs::read_dir(dir).into_iter().flatten().flatten().filter(|e| e.path().is_file()).filter_map(|e| e.file_name().into_string().ok()).collect();
    let mut by_key: HashMap<String, Vec<&String>> = HashMap::new();
    for name in &names {
        by_key.entry(loose_file_key(name)).or_default().push(name);
    }
    let fixed = |value: &serde_json::Value| -> Option<serde_json::Value> {
        let path = value.as_str().filter(|p| !p.is_empty() && !dir.join(p).exists())?;
        match by_key.get(&loose_file_key(path))?.as_slice() {
            [name] => Some(serde_json::Value::String(name.to_string())),
            _ => None,
        }
    };
    for name in names.iter().filter(|n| n.to_lowercase().ends_with(".model3.json")) {
        let path = dir.join(name);
        let Some(mut json) = fs::read(&path).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()) else { continue };
        let Some(references) = json.get_mut("FileReferences").and_then(|r| r.as_object_mut()) else { continue };
        let mut changed = false;
        let mut repair = |value: &mut serde_json::Value| {
            if let Some(found) = fixed(value) {
                *value = found;
                changed = true;
            }
        };
        for (key, value) in references.iter_mut() {
            match value {
                serde_json::Value::Array(items) if key != "Expressions" => items.iter_mut().for_each(&mut repair),
                serde_json::Value::Array(items) => items.iter_mut().filter_map(|item| item.get_mut("File")).for_each(&mut repair),
                serde_json::Value::Object(groups) => groups.values_mut().filter_map(|g| g.as_array_mut()).flatten().filter_map(|item| item.get_mut("File")).for_each(&mut repair),
                value => repair(value),
            }
        }
        let missing = |item: &serde_json::Value| item.get("File").and_then(|f| f.as_str()).is_some_and(|f| !dir.join(f).exists());
        let mut lists: Vec<&mut Vec<serde_json::Value>> = Vec::new();
        for (key, value) in references.iter_mut() {
            match value {
                serde_json::Value::Array(items) if key == "Expressions" => lists.push(items),
                serde_json::Value::Object(groups) if key == "Motions" => lists.extend(groups.values_mut().filter_map(|g| g.as_array_mut())),
                _ => {}
            }
        }
        for list in lists {
            let before = list.len();
            list.retain(|item| !missing(item));
            changed |= list.len() != before;
        }
        if changed && let Err(e) = fs::write(&path, json.to_string()) {
            applog!("Failed to write {:?}: {}", path, e);
        }
    }
}

pub(crate) fn sort_live2d_files(root: &Path) {
    let mut by_dir: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for file in list_files(root) {
        if let (Some(dir), Some(name)) = (file.parent(), file.file_name().and_then(|n| n.to_str())) {
            by_dir.entry(dir.to_path_buf()).or_default().push(name.to_string());
        }
    }
    for (dir, names) in by_dir {
        sort_model3_files(&dir, &names);
    }
}

fn sort_model3_files(dir: &Path, names: &[String]) {
    let place = |sub: &str, name: &str| -> Option<String> {
        if name.is_empty() || name.contains(['/', '\\', ':']) || !(dir.join(name).is_file() || dir.join(sub).join(name).is_file()) {
            return None;
        }
        move_into_subdir(dir, sub, name);
        dir.join(sub).join(name).is_file().then(|| format!("{}/{}", sub, name))
    };
    let mut has_settings = false;
    for name in names.iter().filter(|n| n.to_lowercase().ends_with(".model3.json")) {
        let path = dir.join(name);
        let Some(mut json) = fs::read(&path).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()) else { continue };
        let Some(references) = json.get_mut("FileReferences").and_then(|r| r.as_object_mut()) else { continue };
        has_settings = true;
        let mut changed = false;
        let mut update = |sub: &str, value: &mut serde_json::Value| {
            if let Some(placed) = value.as_str().and_then(|file| place(sub, file)) {
                *value = serde_json::Value::String(placed);
                changed = true;
            }
        };
        if let Some(textures) = references.get_mut("Textures").and_then(|t| t.as_array_mut()) {
            textures.iter_mut().for_each(|texture| update("textures", texture));
        }
        if let Some(groups) = references.get_mut("Motions").and_then(|m| m.as_object_mut()) {
            groups.values_mut().filter_map(|g| g.as_array_mut()).flatten().filter_map(|motion| motion.get_mut("File")).for_each(|file| update("motions", file));
        }
        if changed && let Err(e) = serde_json::to_vec_pretty(&json).map_err(|e| e.to_string()).and_then(|data| fs::write(&path, data).map_err(|e| e.to_string())) {
            applog!("Failed to write {:?}: {}", path, e);
        }
    }
    if !has_settings {
        return;
    }
    for name in names {
        if is_live2d_texture_name(name) {
            place("textures", name);
        } else if name.to_lowercase().ends_with(".motion3.json") {
            place("motions", name);
        }
    }
}

pub(crate) fn auto_generate_model3_json(
    dir: &Path,
    moc_file_name: &str,
    moc_stem: &str,
    dir_files: &[String],
) -> Result<(), String> {
    let mut textures = Vec::new();
    let mut physics = None;
    let mut display_info = None;
    let mut userdata = None;
    let mut pose = None;
    let mut expressions = Vec::new();
    let mut motions = HashMap::new();
    for filename in dir_files {
        let filename_lower = filename.to_lowercase();
        if is_live2d_texture_name(filename) {
            if move_into_subdir(dir, "textures", filename) {
                textures.push(format!("textures/{}", filename));
            }
        } else if filename_lower.ends_with(".physics3.json") {
            physics = Some(filename.clone());
        } else if filename_lower.ends_with(".cdi3.json") {
            display_info = Some(filename.clone());
        } else if filename_lower.ends_with(".userdata3.json") {
            userdata = Some(filename.clone());
        } else if filename_lower.ends_with(".pose3.json") {
            pose = Some(filename.clone());
        } else if filename_lower.ends_with(".exp3.json") {
            expressions.push(serde_json::json!({
                "Name": filename.strip_suffix(".exp3.json").unwrap_or(filename).to_string(),
                "File": filename.clone()
            }));
        } else if filename_lower.ends_with(".motion3.json") {
            if move_into_subdir(dir, "motions", filename) {
                let group = motions.entry("".to_string()).or_insert_with(Vec::new);
                group.push(serde_json::json!({
                    "File": format!("motions/{}", filename)
                }));
            }
        }
    }
    if textures.is_empty() {
        for rel in find_relative_files_by_suffix(dir, ".png") {
            if !rel.to_lowercase().contains("preview") {
                textures.push(rel);
            }
        }
    }
    if expressions.is_empty() {
        for rel in find_relative_files_by_suffix(dir, ".exp3.json") {
            let file_name = rel.rsplit('/').next().unwrap_or(&rel);
            let name = file_name
                .get(..file_name.len() - ".exp3.json".len())
                .unwrap_or(file_name);
            expressions.push(serde_json::json!({
                "Name": name,
                "File": rel
            }));
        }
    }
    if motions.is_empty() {
        for rel in find_relative_files_by_suffix(dir, ".motion3.json") {
            let group = motions.entry("".to_string()).or_insert_with(Vec::new);
            group.push(serde_json::json!({ "File": rel }));
        }
    }
    textures.sort_unstable_by(|a, b| natural_cmp(a, b));
    let mut file_references = serde_json::json!({
        "Moc": moc_file_name,
        "Textures": textures
    });
    if let Some(p) = physics {
        file_references["Physics"] = serde_json::Value::String(p);
    }
    if let Some(d) = display_info {
        file_references["DisplayInfo"] = serde_json::Value::String(d);
    }
    if let Some(u) = userdata {
        file_references["UserData"] = serde_json::Value::String(u);
    }
    if let Some(p_pose) = pose {
        file_references["Pose"] = serde_json::Value::String(p_pose);
    }
    if !expressions.is_empty() {
        file_references["Expressions"] = serde_json::Value::Array(expressions);
    }
    if !motions.is_empty() {
        file_references["Motions"] = serde_json::to_value(motions).unwrap_or(serde_json::Value::Null);
    }
    let model3_json = serde_json::json!({
        "Version": 3,
        "FileReferences": file_references
    });
    let output_path = dir.join(format!("{}.model3.json", moc_stem));
    let file = fs::File::create(output_path).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(file, &model3_json).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn auto_generate_model_v2_json(
    dir: &Path,
    moc_file_name: &str,
    moc_stem: &str,
    dir_files: &[String],
) -> Result<(), String> {
    let mut textures = Vec::new();
    let mut physics = None;
    let mut pose = None;
    let mut expressions = Vec::new();
    let mut motions = HashMap::new();
    let textures_dir = dir.join("textures");
    for filename in dir_files {
        let filename_lower = filename.to_lowercase();
        if is_live2d_texture_name(filename) || (filename_lower.ends_with(".png") && !filename_lower.contains("preview")) {
            if move_into_subdir(dir, "textures", filename) {
                textures.push(format!("textures/{}", filename));
            }
        } else if filename_lower.ends_with(".physics.json") || filename_lower == "physics.json" {
            physics = Some(filename.clone());
        } else if filename_lower.ends_with(".pose.json") || filename_lower == "pose.json" {
            pose = Some(filename.clone());
        } else if filename_lower.ends_with(".exp.json") {
            expressions.push(serde_json::json!({
                "name": filename.strip_suffix(".exp.json").unwrap_or(filename).to_string(),
                "file": filename.clone()
            }));
        } else if filename_lower.ends_with(".mtn") {
            if move_into_subdir(dir, "motions", filename) {
                let group = motions.entry("idle".to_string()).or_insert_with(Vec::new);
                group.push(serde_json::json!({
                    "file": format!("motions/{}", filename)
                }));
            }
        }
    }
    if textures.is_empty() && textures_dir.exists() {
        if let Ok(entries) = fs::read_dir(&textures_dir) {
            for entry in entries.filter_map(|e| e.ok()) {
                let p = entry.path();
                if p.is_file() {
                    if let Some(fname) = p.file_name().and_then(|f| f.to_str()) {
                        if fname.to_lowercase().ends_with(".png") {
                            textures.push(format!("textures/{}", fname));
                        }
                    }
                }
            }
        }
    }
    if textures.is_empty() {
        textures.extend(find_relative_files_by_suffix(dir, ".png").into_iter().filter(|rel| !rel.to_lowercase().contains("preview")));
    }
    if textures.is_empty() {
        return Err(format!(
            "No textures found for Live2D model: {}",
            moc_file_name
        ));
    }
    textures.sort();
    let mut model2_json = serde_json::json!({
        "version": "Sample 1.0.0",
        "model": moc_file_name,
        "textures": textures
    });
    if let Some(p) = physics {
        model2_json["physics"] = serde_json::Value::String(p);
    }
    if let Some(p_pose) = pose {
        model2_json["pose"] = serde_json::Value::String(p_pose);
    }
    if !expressions.is_empty() {
        model2_json["expressions"] = serde_json::Value::Array(expressions);
    }
    if !motions.is_empty() {
        model2_json["motions"] = serde_json::to_value(motions).unwrap_or(serde_json::Value::Null);
    }
    let output_path = dir.join(format!("{}.model.json", moc_stem));
    let file = fs::File::create(output_path).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(file, &model2_json).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn v2_model_json_has_motions(path: &Path) -> bool {
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&content) else {
        return false;
    };
    value
        .get("motions")
        .and_then(|m| m.as_object())
        .map(|groups| {
            groups
                .values()
                .any(|g| g.as_array().is_some_and(|entries| !entries.is_empty()))
        })
        .unwrap_or(false)
}

pub(crate) fn find_relative_files_by_suffix(dir: &Path, suffix: &str) -> Vec<String> {
    let suffix_lower = suffix.to_lowercase();
    let mut result: Vec<String> = list_files(dir)
        .into_iter()
        .filter_map(|p| {
            p.strip_prefix(dir)
                .ok()
                .map(|rel| rel.to_string_lossy().replace('\\', "/"))
        })
        .filter(|rel| rel.to_lowercase().ends_with(&suffix_lower))
        .collect();
    result.sort_unstable_by(|a, b| natural_cmp(a, b));
    result
}

pub(crate) fn normalize_path_key(path: &Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                parts.pop();
            }
            other => parts.push(other.as_os_str().to_string_lossy().to_lowercase()),
        }
    }
    parts.join("/")
}

pub(crate) fn find_ancestor_v2_model_json(dir_path: &Path, base_path: &Path, moc_path: &Path) -> Option<PathBuf> {
    const MAX_SETTINGS_BYTES: u64 = 1 << 20;
    let moc_key = normalize_path_key(moc_path);
    let mut current = dir_path.parent();
    while let Some(dir) = current {
        if !dir.starts_with(base_path) {
            break;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            if dir == base_path {
                break;
            }
            current = dir.parent();
            continue;
        };
        let mut candidates: Vec<PathBuf> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                let name = p
                    .file_name()
                    .and_then(|f| f.to_str())
                    .map(|f| f.to_lowercase())
                    .unwrap_or_default();
                name.ends_with(".json")
                    && !name.ends_with(".exp.json")
                    && !name.ends_with(".physics.json")
                    && !name.ends_with(".pose.json")
                    && p.metadata().is_ok_and(|m| m.is_file() && m.len() <= MAX_SETTINGS_BYTES)
            })
            .collect();
        candidates.sort();
        for candidate in candidates {
            let Ok(content) = fs::read_to_string(&candidate) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(content.trim_start_matches('\u{feff}')) else {
                continue;
            };
            let Some(model) = value.get("model").and_then(|m| m.as_str()) else {
                continue;
            };
            let has_textures = value
                .get("textures")
                .and_then(|t| t.as_array())
                .is_some_and(|t| !t.is_empty());
            if has_textures && normalize_path_key(&dir.join(model)) == moc_key {
                return Some(candidate);
            }
        }
        if dir == base_path {
            break;
        }
        current = dir.parent();
    }
    None
}

pub(crate) fn is_valid_v2_model_json(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    if let Ok(content) = fs::read_to_string(path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
            if v.get("model").and_then(|m| m.as_str()).is_some() {
                if let Some(texs) = v.get("textures").and_then(|t| t.as_array()) {
                    if !texs.is_empty() {
                        return true;
                    }
                }
            }
        }
    }
    false
}

pub(crate) fn process_files(dir_path: &Path, base_path: &Path, merge_sequential: bool) -> Result<Vec<SceneData>, String> {
    let names: Vec<String> = fs::read_dir(dir_path)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .filter(|e| e.path().is_file())
        .filter_map(|e| e.file_name().to_str().map(String::from))
        .collect();
    process_file_names(dir_path, base_path, merge_sequential, &names)
}

fn process_file_names(dir_path: &Path, base_path: &Path, merge_sequential: bool, names: &[String]) -> Result<Vec<SceneData>, String> {
    let mut file_groups = Vec::new();
    let mut atlas_bases = HashSet::with_capacity(64);
    let mut atlas_original_extensions: HashMap<String, String> = HashMap::with_capacity(64);
    let mut file_paths = HashMap::with_capacity(256);
    let mut all_atlas_info: HashMap<String, String> = HashMap::with_capacity(64);
    let mut dir_files = Vec::new();
    let mut moc3_files = Vec::new();
    let mut moc_files = Vec::new();
    let mut meta_json_files = Vec::new();
    let mut has_meta_json = false;
    let dir_prefix = dir_path
        .strip_prefix(base_path)
        .ok()
        .map(|p| p.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/"))
        .filter(|p| !p.is_empty())
        .map(|p| format!("{}/", p))
        .unwrap_or_default();
    for filename in names {
        let filename = filename.as_str();
        let entry_path = dir_path.join(filename);
        dir_files.push(filename.to_string());
        let relative_path = entry_path
            .strip_prefix(base_path)
            .map(|p| {
                p.to_string_lossy()
                    .into_owned()
                    .replace(std::path::MAIN_SEPARATOR, "/")
            })
            .unwrap_or_else(|_| filename.to_string());
        let filename_lower = filename.to_ascii_lowercase();
        file_paths.insert(filename_lower.clone(), relative_path.clone());
        if filename_lower.contains(".atlas") {
            let is_image = filename_lower.ends_with(".png") || filename_lower.ends_with(".jpg") || filename_lower.ends_with(".jpeg") || filename_lower.ends_with(".webp");
            if !is_image {
                if let Some(idx) = filename_lower.rfind(".atlas") {
                    let base_name_part = &filename[..idx];
                    let extension_part = &filename[idx..];
                    all_atlas_info.insert(base_name_part.to_string(), extension_part.to_string());
                }
            }
        } else if filename_lower.contains(".moc3") {
            moc3_files.push((filename.to_string(), relative_path.clone()));
        } else if filename_lower.contains(".moc") && !filename_lower.contains(".moc3") {
            moc_files.push((filename.to_string(), relative_path.clone()));
        } else if filename_lower == "meta.json" {
            has_meta_json = true;
        } else if filename_lower.ends_with(".meta.json") {
            meta_json_files.push(filename.to_string());
        }
    }
    for (filename, relative_path) in moc3_files {
        let filename_lower = filename.to_lowercase();
        if filename_lower.ends_with(".moc3") {
            let moc3_len = 5;
            let moc_stem = &filename[..filename.len() - moc3_len];
            let model3_json_path = dir_path.join(format!("{}.model3.json", moc_stem));
            if !model3_json_path.exists() {
                let _ = auto_generate_model3_json(dir_path, &filename, moc_stem, &dir_files);
            }
            let base_name_part =
                &relative_path[..relative_path.len() - moc3_len];
            file_groups.push(SceneData {
                name: base_name_part.to_string(),
                main_ext: ".moc3".to_string(),
                atlas_ext: "".to_string(),
                files: Vec::new(),
                is_merged: false,
                motion_files: Vec::new(),
                settings_file: None,
                root: None,
            });
        }
    }
    for (filename, relative_path) in moc_files {
        let filename_lower = filename.to_lowercase();
        if filename_lower.ends_with(".moc") {
            let moc_len = 4;
            let moc_stem = &filename[..filename.len() - moc_len];
            let model_json_path = dir_path.join(format!("{}.model.json", moc_stem));
            let model_json_path_short = dir_path.join(format!("{}.json", moc_stem));
            let generic_model_json = dir_path.join("model.json");
            let has_valid_json = is_valid_v2_model_json(&model_json_path)
                || is_valid_v2_model_json(&model_json_path_short)
                || is_valid_v2_model_json(&generic_model_json);
            let ancestor_json = if has_valid_json {
                None
            } else {
                find_ancestor_v2_model_json(dir_path, base_path, &dir_path.join(&filename))
            };
            if !has_valid_json && ancestor_json.is_none() {
                let _ = auto_generate_model_v2_json(dir_path, &filename, moc_stem, &dir_files);
            }
            let declares_motions = match &ancestor_json {
                Some(p) => v2_model_json_has_motions(p),
                None => [&model_json_path, &model_json_path_short, &generic_model_json]
                    .iter()
                    .any(|p| v2_model_json_has_motions(p)),
            };
            let settings_file = ancestor_json.as_ref().and_then(|p| {
                p.strip_prefix(base_path)
                    .ok()
                    .map(|rel| rel.to_string_lossy().replace('\\', "/"))
            });
            let motion_files = if declares_motions {
                Vec::new()
            } else {
                find_relative_files_by_suffix(dir_path, ".mtn")
            };
            let base_name_part =
                &relative_path[..relative_path.len() - moc_len];
            file_groups.push(SceneData {
                name: base_name_part.to_string(),
                main_ext: ".moc".to_string(),
                atlas_ext: "".to_string(),
                files: Vec::new(),
                is_merged: false,
                motion_files,
                settings_file,
                root: None,
            });
        }
    }
    if has_meta_json {
        file_groups.push(SceneData {
            name: format!("{}meta", dir_prefix),
            main_ext: ".json".to_string(),
            atlas_ext: "".to_string(),
            files: Vec::new(),
            is_merged: false,
            motion_files: Vec::new(),
            settings_file: None,
            root: None,
        });
    }
    for meta_filename in meta_json_files {
        let stem = meta_filename.strip_suffix(".meta.json")
            .or_else(|| meta_filename.strip_suffix(".META.JSON"))
            .unwrap_or(&meta_filename);
        file_groups.push(SceneData {
            name: format!("{}{}", dir_prefix, stem),
            main_ext: ".meta.json".to_string(),
            atlas_ext: "".to_string(),
            files: Vec::new(),
            is_merged: false,
            motion_files: Vec::new(),
            settings_file: None,
            root: None,
        });
    }
    let mut potential_extra_atlases = HashSet::new();
    for (base_name, extension) in &all_atlas_info {
        let base_name_lower = base_name.to_ascii_lowercase();
        if base_name_lower.contains("_bg") || base_name_lower.contains("_fg") {
            potential_extra_atlases.insert(base_name.clone());
        } else {
            atlas_bases.insert(base_name.clone());
            atlas_original_extensions.insert(base_name.clone(), extension.clone());
        }
    }
    let atlas_bases_lower: HashSet<String> = atlas_bases.iter().map(|b| b.to_ascii_lowercase()).collect();
    for extra_base_name in potential_extra_atlases {
        let extra_base_name_lower = extra_base_name.to_ascii_lowercase();
        for suffix in ["_bg", "_fg"] {
            if let Some(pos) = extra_base_name_lower.rfind(suffix) {
                let has_corresponding_normal_atlas = atlas_bases_lower.contains(&extra_base_name_lower[..pos]);
                if !has_corresponding_normal_atlas {
                    atlas_bases.insert(extra_base_name.clone());
                    if let Some(extension) = all_atlas_info.get(&extra_base_name) {
                        atlas_original_extensions.insert(extra_base_name.clone(), extension.clone());
                    }
                }
                break;
            }
        }
    }
    let mut sorted_files: Vec<(&str, &str)> = file_paths.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    sorted_files.sort_unstable();
    for base_name in &atlas_bases {
        let base_lower = base_name.to_ascii_lowercase();
        let atlas_extension = atlas_original_extensions
            .get(base_name)
            .cloned()
            .unwrap_or_default();
        let main_file_info = ["skel", "json", "asset"].into_iter().find_map(|kind| {
            let pattern = format!("{}.{}", base_lower, kind);
            with_prefix(&sorted_files, &pattern).find_map(|(_, rp)| {
                let original_fn = Path::new(rp).file_name().and_then(|f| f.to_str())?;
                let ext_part = original_fn.get(base_lower.len()..)?;
                Some((rp.to_string(), ext_part.to_string()))
            })
        });
        if let Some((main_path, main_extension)) = main_file_info {
            let base_name_for_group = main_path.strip_suffix(&main_extension).unwrap_or(&main_path).to_string();
            let mut bg_files = find_extra_files(&base_lower, "_bg", &sorted_files, &main_extension);
            let fg_files = find_extra_files(&base_lower, "_fg", &sorted_files, &main_extension);
            bg_files.extend(fg_files);
            file_groups.push(SceneData {
                name: base_name_for_group,
                main_ext: main_extension,
                atlas_ext: atlas_extension,
                files: bg_files,
                is_merged: false,
                motion_files: Vec::new(),
                settings_file: None,
                root: None,
            });
        }
    }
    file_groups.sort_unstable_by(|a, b| natural_cmp(&a.name, &b.name));
    if merge_sequential && file_groups.len() > 1 {
        if file_groups.len() > 20 {
            file_groups.truncate(20);
        }
        let mut main_ext = String::new();
        let mut atlas_ext = String::new();
        let mut all_bases = Vec::new();
        let mut is_compatible = true;
        for group in &file_groups {
            if main_ext.is_empty() {
                main_ext = group.main_ext.clone();
                atlas_ext = group.atlas_ext.clone();
            } else if main_ext != group.main_ext || atlas_ext != group.atlas_ext {
                is_compatible = false;
                break;
            }
            all_bases.push(group.name.clone());
            for extra in &group.files {
                let stem = extra.strip_suffix(group.main_ext.as_str()).unwrap_or(extra);
                all_bases.push(format!("{}{}", group.name, stem));
            }
        }
        if is_compatible && !all_bases.is_empty() {
            let folder_name = dir_path
                .file_name()
                .and_then(|f| f.to_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    all_bases[0]
                        .trim_end_matches(|c: char| c.is_ascii_digit() || c == '_' || c == '-')
                        .to_string()
                });
            return Ok(vec![SceneData {
                name: format!("{}{}", dir_prefix, folder_name),
                main_ext,
                atlas_ext,
                files: all_bases,
                is_merged: true,
                motion_files: Vec::new(),
                settings_file: None,
                root: None,
            }]);
        }
    }
    Ok(file_groups)
}

pub(crate) fn with_prefix<'a>(sorted: &'a [(&'a str, &'a str)], prefix: &'a str) -> impl Iterator<Item = (&'a str, &'a str)> + 'a {
    let start = sorted.partition_point(|(k, _)| *k < prefix);
    sorted[start..].iter().copied().take_while(move |(k, _)| k.starts_with(prefix))
}

fn spine_files(dir: &Path, scene: &SceneData) -> HashSet<String> {
    let parts = scene.files.iter().filter_map(|f| f.get(..f.len().checked_sub(scene.main_ext.len())?)).map(|suffix| format!("{}{}", scene.name, suffix));
    let mut files = HashSet::new();
    for base in std::iter::once(scene.name.clone()).chain(parts) {
        let atlas = format!("{}{}", base, scene.atlas_ext);
        let text = fs::read(dir.join(&atlas)).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        files.extend(text.lines().map(|l| l.trim().to_lowercase()).filter(|l| l.ends_with(".png")));
        files.extend([format!("{}{}", base, scene.main_ext), atlas, format!("{}.blendtex", base)].map(|f| f.to_lowercase()));
    }
    files
}

fn chosen_spine_files(dir: &Path, wanted: Option<&str>) -> Option<HashSet<String>> {
    let mut scenes = process_directory(dir, dir, false).ok()?;
    if let Some(wanted) = wanted {
        add_extra_scene(&mut scenes, wanted);
    }
    scenes.retain(|s| !s.atlas_ext.is_empty());
    let chosen: Vec<&SceneData> = match wanted.and_then(|w| scenes.iter().find(|s| s.name.to_lowercase() == w.to_lowercase())) {
        Some(scene) => vec![scene],
        None => scenes.iter().collect(),
    };
    (!chosen.is_empty()).then(|| chosen.into_iter().flat_map(|s| spine_files(dir, s)).collect())
}

pub(crate) fn has_spine_images(dir: &Path, wanted: Option<&str>) -> bool {
    chosen_spine_files(dir, wanted).is_some_and(|files| files.iter().filter(|f| f.ends_with(".png")).all(|f| dir.join(f).exists()))
}

pub(crate) fn remove_unused_images(dir: &Path, wanted: Option<&str>) {
    let Some(files) = chosen_spine_files(dir, wanted) else { return };
    let pages: Vec<&str> = files.iter().filter_map(|f| f.strip_suffix(".png")).collect();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        let is_used = |stem: &str| pages.iter().any(|page| stem == *page || stem.strip_prefix(page).is_some_and(|rest| rest.starts_with(['_', '-'])));
        if name.strip_suffix(".png").is_some_and(|stem| !is_used(stem)) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub(crate) fn remove_other_spines(dir: &Path, wanted: &str) {
    let Ok(mut scenes) = process_directory(dir, dir, false) else { return };
    add_extra_scene(&mut scenes, wanted);
    let is_wanted = |s: &&SceneData| s.name.to_lowercase() == wanted.to_lowercase();
    let Some(chosen) = scenes.iter().find(is_wanted) else { return };
    let kept = spine_files(dir, chosen);
    let mut others: HashSet<String> = scenes.iter().filter(|s| !is_wanted(s) && !s.atlas_ext.is_empty()).flat_map(|s| spine_files(dir, s)).collect();
    let names = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().to_lowercase());
    others.extend(names.filter(|name| name.contains(".atlas") || name.contains(".skel")));
    for name in others.difference(&kept).filter(|name| !name.contains(['/', '\\'])) {
        let _ = fs::remove_file(dir.join(name));
    }
}

pub(crate) fn add_extra_scene(scenes: &mut Vec<SceneData>, wanted: &str) {
    let stem = |name: &str| name.rsplit('/').next().unwrap_or(name).to_lowercase();
    let wanted = wanted.to_lowercase();
    if scenes.iter().any(|s| stem(&s.name) == wanted) {
        return;
    }
    let found = scenes.iter().filter(|s| !s.is_merged).find_map(|s| {
        let name = s.files.iter().filter_map(|f| Some(format!("{}{}", s.name, f.get(..f.len().checked_sub(s.main_ext.len())?)?))).find(|name| stem(name) == wanted)?;
        Some(SceneData { name, files: Vec::new(), ..s.clone() })
    });
    scenes.extend(found);
}

pub(crate) fn find_extra_files(
    base_name_lower: &str,
    suffix: &str,
    sorted_files: &[(&str, &str)],
    main_model_extension: &str,
) -> Vec<String> {
    let mut extra_files = Vec::new();
    let prefix_for_match = format!("{}{}", base_name_lower, suffix);
    let main_model_extension_lower = main_model_extension.to_ascii_lowercase();
    for (filename_lower, path) in with_prefix(sorted_files, &prefix_for_match) {
        if filename_lower.ends_with(&main_model_extension_lower) {
            let stem_part_lower =
                &filename_lower[..filename_lower.len() - main_model_extension_lower.len()];
            if stem_part_lower.starts_with(&prefix_for_match)
                && stem_part_lower.len() >= prefix_for_match.len()
            {
                let filename_part_original_case = if let Some(last_slash) = path.rfind('/') {
                    &path[last_slash + 1..]
                } else {
                    path
                };
                if base_name_lower.len() <= filename_part_original_case.len() {
                    extra_files.push(filename_part_original_case[base_name_lower.len()..].to_string());
                }
            }
        }
    }
    extra_files.sort_unstable_by(|a, b| natural_cmp(a, b));
    extra_files
}

pub(crate) fn process_directory(dir_path: &Path, base_path: &Path, merge_sequential: bool) -> Result<Vec<SceneData>, String> {
    process_listed(dir_path, base_path, merge_sequential, &list_file_entries(dir_path))
}

fn may_start_scene(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains(".atlas") || lower.contains(".moc") || lower.ends_with("meta.json")
}

pub(crate) fn process_listed(dir_path: &Path, base_path: &Path, merge_sequential: bool, files: &[ListedFile]) -> Result<Vec<SceneData>, String> {
    let scene_dirs: HashSet<&Path> = files
        .iter()
        .filter(|f| f.path.file_name().and_then(|n| n.to_str()).is_some_and(may_start_scene))
        .filter_map(|f| f.path.parent())
        .collect();
    let mut by_dir: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for f in files {
        if !f.path.parent().is_some_and(|d| scene_dirs.contains(d)) {
            continue;
        }
        let Some(rel_dir) = f.path.strip_prefix(dir_path).ok().and_then(Path::parent) else { continue };
        if rel_dir.components().any(|c| c.as_os_str().to_string_lossy().starts_with('_')) {
            continue;
        }
        let (Some(dir), Some(name)) = (f.path.parent(), f.path.file_name().and_then(|n| n.to_str())) else { continue };
        by_dir.entry(dir.to_path_buf()).or_default().push(name.to_string());
    }
    let mut all_file_groups = Vec::new();
    for (dir, names) in by_dir {
        all_file_groups.extend(process_file_names(&dir, base_path, merge_sequential, &names)?);
    }
    all_file_groups.sort_unstable_by(|a, b| natural_cmp(&a.name, &b.name));
    Ok(all_file_groups)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn walks_survive_symlink_loops() {
        let root = tempfile::tempdir().unwrap();
        let sub = root.path().join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("a.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(root.path(), sub.join("loop")).unwrap();
        let files = list_files(root.path());
        assert_eq!(files, vec![sub.join("a.txt")]);
        assert!(process_directory(root.path(), root.path(), false).unwrap().is_empty());
    }
}

#[cfg(test)]
mod process_files_tests {
    use super::*;

    #[test]
    fn listed_scenes_skip_underscore_dirs() {
        let root = tempfile::tempdir().unwrap();
        let d = root.path();
        for dir in ["chara/sub", "_old", "chara/_wip"] {
            fs::create_dir_all(d.join(dir)).unwrap();
        }
        for f in ["top.atlas", "top.skel", "chara/sub/s.atlas", "chara/sub/s.json", "_old/o.atlas", "_old/o.skel", "chara/_wip/w.atlas", "chara/_wip/w.skel"] {
            fs::write(d.join(f), b"x").unwrap();
        }
        let names: Vec<String> = process_directory(d, d, false).unwrap().iter().map(|s| s.name.clone()).collect();
        assert_eq!(names, ["chara/sub/s", "top"]);
    }

    #[test]
    fn spine_scene_names_keep_repeated_extensions() {
        let root = tempfile::tempdir().unwrap();
        let d = root.path();
        for f in ["a.json.atlas", "a.json.json", "b.json.json.atlas", "b.json.json.json", "c.skel.atlas", "c.skel.skel"] {
            fs::write(d.join(f), b"x").unwrap();
        }
        let scenes = process_directory(d, d, false).unwrap();
        let names: Vec<&str> = scenes.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["a.json", "b.json.json", "c.skel"]);
        assert!(scenes.iter().all(|s| d.join(format!("{}{}", s.name, s.main_ext)).is_file() && d.join(format!("{}{}", s.name, s.atlas_ext)).is_file()));
    }

    #[test]
    fn other_skeletons_of_the_bundle_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        for f in ["Fox.skel", "Fox.png", "Fox_mask.png", "cat_01.atlas", "cat.skel", "owl.skel", "owl.png", "shared.png"] {
            std::fs::write(d.join(f), b"x").unwrap();
        }
        std::fs::write(d.join("Fox.atlas"), "Fox.png\nsize:1,1\n\nshared.png\nsize:1,1\n").unwrap();
        std::fs::write(d.join("owl.atlas"), "owl.png\nsize:1,1\n\nshared.png\nsize:1,1\n").unwrap();
        super::remove_other_spines(d, "dog");
        assert_eq!(std::fs::read_dir(d).unwrap().count(), 10);
        super::remove_other_spines(d, "fox");
        let mut left: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["Fox.atlas", "Fox.png", "Fox.skel", "Fox_mask.png", "shared.png"]);
    }

    #[test]
    fn images_outside_the_atlas_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        for f in ["fox.skel", "Fox.png", "Fox_mask.png", "wall.png"] {
            std::fs::write(d.join(f), b"x").unwrap();
        }
        std::fs::write(d.join("fox.atlas"), "Fox.png\nsize:1,1\n").unwrap();
        super::remove_unused_images(d, None);
        assert_eq!(["Fox.png", "Fox_mask.png", "wall.png"].map(|f| d.join(f).exists()), [true, true, false]);
        assert!(super::has_spine_images(d, Some("fox")));
        std::fs::remove_file(d.join("Fox.png")).unwrap();
        assert!(!super::has_spine_images(d, Some("fox")));
    }

    #[test]
    fn a_background_part_can_be_opened_alone() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        for f in ["fox.atlas", "fox.skel", "fox_BG_01.atlas", "fox_BG_01.skel"] {
            std::fs::write(d.join(f), b"x").unwrap();
        }
        let mut scenes = process_directory(d, d, false).unwrap();
        assert_eq!(scenes.len(), 1);
        super::add_extra_scene(&mut scenes, "fox");
        super::add_extra_scene(&mut scenes, "owl");
        assert_eq!(scenes.len(), 1);
        super::add_extra_scene(&mut scenes, "fox_bg_01");
        let part = &scenes[1];
        assert_eq!((part.name.as_str(), part.main_ext.as_str(), part.atlas_ext.as_str(), part.files.len()), ("fox_BG_01", ".skel", ".atlas", 0));
    }

    #[test]
    fn model3_references_follow_the_written_names() {
        let dir = tempfile::tempdir().unwrap();
        for f in ["fox.moc3", "EMO_Idle.exp3.json", "EMO_Sad.exp3.json", "texture_00.png"] {
            std::fs::write(dir.path().join(f), b"x").unwrap();
        }
        let references = serde_json::json!({ "Moc": "FO X .moc3", "Textures": ["texture_00.png"], "Expressions": [{ "File": "EMO_Idle.exp3.exp3.json" }, { "File": "EMO_Sad .exp3.json" }, { "File": "gone.exp3.json" }], "Motions": { "Idle": [{ "File": "gone.motion3.json" }] } });
        let path = dir.path().join("fox.model3.json");
        std::fs::write(&path, serde_json::json!({ "FileReferences": references }).to_string()).unwrap();
        super::repair_model3_references(dir.path());
        let json: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let expected = serde_json::json!({ "Moc": "fox.moc3", "Textures": ["texture_00.png"], "Expressions": [{ "File": "EMO_Idle.exp3.json" }, { "File": "EMO_Sad.exp3.json" }], "Motions": { "Idle": [] } });
        assert_eq!(json["FileReferences"], expected);
    }

    #[test]
    fn live2d_files_are_sorted_into_folders() {
        let root = tempfile::tempdir().unwrap();
        let d = root.path().join("fox");
        let plain = root.path().join("plain");
        fs::create_dir_all(d.join("voice")).unwrap();
        fs::create_dir_all(&plain).unwrap();
        for f in ["fox.moc3", "owl.moc3", "skin.png", "texture_01.png", "icon.png", "idle.motion3.json", "extra.motion3.json", "smile.exp3.json", "voice/a.motion3.json"] {
            fs::write(d.join(f), b"x").unwrap();
        }
        fs::write(plain.join("texture_00.png"), b"x").unwrap();
        let write = |name: &str, textures: &[&str]| {
            let references = serde_json::json!({ "Moc": name, "Textures": textures, "Expressions": [{ "File": "smile.exp3.json" }], "Motions": { "Idle": [{ "File": "idle.motion3.json" }, { "File": "voice/a.motion3.json" }, { "File": "gone.motion3.json" }] } });
            fs::write(d.join(format!("{}.model3.json", name)), serde_json::json!({ "FileReferences": references }).to_string()).unwrap();
        };
        write("fox", &["skin.png", "texture_01.png"]);
        write("owl", &["skin.png"]);
        super::sort_live2d_files(root.path());
        super::sort_live2d_files(root.path());
        let read = |name: &str| serde_json::from_slice::<serde_json::Value>(&fs::read(d.join(name)).unwrap()).unwrap()["FileReferences"].clone();
        let (fox, owl) = (read("fox.model3.json"), read("owl.model3.json"));
        assert_eq!(fox["Textures"], serde_json::json!(["textures/skin.png", "textures/texture_01.png"]));
        assert_eq!(owl["Textures"], serde_json::json!(["textures/skin.png"]));
        assert_eq!(fox["Motions"]["Idle"], serde_json::json!([{ "File": "motions/idle.motion3.json" }, { "File": "voice/a.motion3.json" }, { "File": "gone.motion3.json" }]));
        assert_eq!(fox["Expressions"], serde_json::json!([{ "File": "smile.exp3.json" }]));
        for f in ["textures/skin.png", "textures/texture_01.png", "motions/idle.motion3.json", "motions/extra.motion3.json", "voice/a.motion3.json", "smile.exp3.json", "icon.png", "fox.moc3"] {
            assert!(d.join(f).is_file(), "{}", f);
        }
        assert!(plain.join("texture_00.png").is_file());
    }

    #[test]
    fn spine_and_live2d_scenes() {
        let root = tempfile::tempdir().unwrap();
        let d = root.path();
        for f in ["a.atlas", "a.skel", "b.atlas", "b.json", "c.atlas.txt", "c.skel.bytes", "x_bg.atlas", "x_bg.skel", "x.atlas", "x.skel", "m.moc", "texture_00.png", "idle.mtn"] {
            fs::write(d.join(f), b"x").unwrap();
        }
        let scenes: Vec<String> = process_directory(d, d, false)
            .unwrap()
            .iter()
            .map(|s| format!("{}|{}|{}|{}", s.name, s.main_ext, s.atlas_ext, s.files.join(",")))
            .collect();
        assert_eq!(scenes, ["a|.skel|.atlas|", "b|.json|.atlas|", "c|.skel.bytes|.atlas.txt|", "m|.moc||", "x|.skel|.atlas|_bg.skel"]);
        let json: serde_json::Value = serde_json::from_str(&fs::read_to_string(d.join("m.model.json")).unwrap()).unwrap();
        assert_eq!(json["textures"], serde_json::json!(["textures/texture_00.png"]));
        assert_eq!(json["motions"]["idle"][0]["file"], "motions/idle.mtn");
    }
}

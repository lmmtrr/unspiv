use std::collections::BTreeSet;
use std::io::Read;
use std::path::Path;

use crate::{FileRecord, Scanner};
use unrealfs::package::{Package, is_package_header};

pub struct UnrealScanner;

pub const ENGINE_ID: &str = "unreal";

pub const HINT_SKIN_TABLE: &str = "ue_skin_table";

pub const HINT_HUMANOID: &str = "ue_humanoid";

pub const HINT_LEVEL: &str = "ue_level";

const HUMANOID_BONES: [&str; 4] = ["head", "pelvis", "spine", "thigh"];

pub const SKIN_TABLE_FIELDS: [&str; 2] = ["CharacterSkinMesh_Body", "CharacterSkinMesh_Head"];

impl Scanner for UnrealScanner {
    fn id(&self) -> &'static str {
        ENGINE_ID
    }

    fn sniff(&self, path: &Path, head: &[u8]) -> bool {
        let ext = path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase());
        matches!(ext.as_deref(), Some("uasset" | "umap")) && is_package_header(head)
    }

    fn scan(&self, path: &Path, record: &mut FileRecord) -> Result<(), String> {
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        scan_bytes(path, &bytes, record)
    }

    fn scan_open(&self, path: &Path, head: &[u8], mut file: std::fs::File, record: &mut FileRecord) -> Result<(), String> {
        let mut bytes = head.to_vec();
        file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        scan_bytes(path, &bytes, record)
    }

    fn scan_bytes(&self, path: &Path, bytes: &[u8], record: &mut FileRecord) -> Result<(), String> {
        scan_bytes(path, bytes, record)
    }
}

fn scan_bytes(path: &Path, bytes: &[u8], record: &mut FileRecord) -> Result<(), String> {
    let pkg = Package::parse_header(&record.path, bytes)?;
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let own = key_of(&stem);
    record.provides = vec![own.clone()];
    if let Some(folder) = parent_folder(&record.path) {
        record.provides.push(folder_key_of(folder, &stem));
    }
    let mut requires = BTreeSet::new();
    for imported in pkg.imported_packages() {
        if !is_builtin_package(imported) {
            let key = key_of(imported);
            if key == own {
                let mut parts = imported.rsplit('/');
                let last = parts.next().unwrap_or_default();
                if let Some(folder) = parts.next().filter(|f| !f.is_empty()) {
                    requires.insert(folder_key_of(folder, last));
                }
            } else {
                requires.insert(key);
            }
        }
    }
    for k in &record.provides {
        requires.remove(k);
    }
    record.requires = requires.into_iter().collect();
    let mut types = pkg.asset_class_counts();
    for class in pkg.exports.iter().filter(|e| e.outer_index != 0).filter_map(|e| pkg.export_class_name(e)).filter(|c| unrealfs::texture::is_texture_class(c)) {
        *types.entry(class.to_string()).or_insert(0) += 1;
    }
    if types.contains_key("DataTable") && SKIN_TABLE_FIELDS.iter().all(|f| pkg.names.iter().any(|n| n == f)) {
        record.hints.push(HINT_SKIN_TABLE.to_string());
    }
    if types.contains_key("SkeletalMesh") && is_humanoid(&pkg.names) {
        record.hints.push(HINT_HUMANOID.to_string());
    }
    if types.contains_key("World") && pkg.exports.iter().filter_map(|e| pkg.export_class_name(e)).any(unrealfs::level::is_mesh_component) {
        record.hints.push(HINT_LEVEL.to_string());
    }
    record.types = types.into_iter().collect();
    Ok(())
}

pub fn key_of(package: &str) -> String {
    let last = package.rsplit('/').next().unwrap_or(package);
    let last = last.split('.').next().unwrap_or(last);
    format!("ue:{}", last.to_lowercase())
}

pub fn folder_key_of(folder: &str, package: &str) -> String {
    let last = key_of(package);
    format!("ue:{}/{}", folder.to_lowercase(), &last["ue:".len()..])
}

fn is_humanoid(names: &[String]) -> bool {
    let lower: Vec<String> = names.iter().map(|n| n.to_ascii_lowercase()).collect();
    HUMANOID_BONES.iter().all(|b| lower.iter().any(|n| n.contains(b)))
}

fn parent_folder(path: &str) -> Option<&str> {
    let mut parts = path.rsplit(['/', '\\']);
    parts.next();
    parts.next().filter(|f| !f.is_empty())
}

fn is_builtin_package(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("/script/") || lower.starts_with("/engine/") || lower.starts_with("/temp/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_and_file_share_key() {
        assert_eq!(key_of("/Game/Battle/Character/Ch001/Model/Ch001_Model"), "ue:ch001_model");
        assert_eq!(key_of("Ch001_Model"), "ue:ch001_model");
        assert_eq!(key_of("/Game/Ch001/Material/MI_Hair.MI_Hair"), "ue:mi_hair");
        assert!(is_builtin_package("/Script/Engine"));
        assert!(is_builtin_package("/Engine/EngineMaterials/DefaultMaterial"));
        assert!(!is_builtin_package("/Game/Ch001/Model/Ch001_Model"));
    }

    #[test]
    fn same_name_package_in_other_folder() {
        assert_eq!(folder_key_of("Textures", "/Game/Spine/Boss/Boss102/Textures/sp_boss102"), "ue:textures/sp_boss102");
        assert_eq!(folder_key_of("Textures", "sp_boss102"), "ue:textures/sp_boss102");
        assert_eq!(parent_folder("Boss/Boss102/Textures/sp_boss102.uasset"), Some("Textures"));
        assert_eq!(parent_folder("sp_boss102.uasset"), None);
    }
}

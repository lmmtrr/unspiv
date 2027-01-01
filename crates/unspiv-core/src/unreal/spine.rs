use crate::{CatalogEntry, DepGraph, Detector, FileRecord, naming};

use crate::unreal::scan::ENGINE_ID;

pub const KIND_SPINE: &str = "spine";
pub const CATEGORY_2D: &str = "2d";

const ATLAS: &str = unrealfs::spine::ATLAS_CLASS;
const SKELETON: &str = unrealfs::spine::SKELETON_CLASS;

pub struct UnrealSpineDetector;

fn folder(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

fn base_key(file_name: &str) -> String {
    let mut s = naming::stem(file_name).to_ascii_lowercase();
    for suffix in ["data", "skeleton", "skel", "atlas"] {
        for sep in ['-', '_'] {
            if let Some(rest) = s.strip_suffix(&format!("{}{}", sep, suffix)) {
                s = rest.to_string();
            }
        }
    }
    s
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count()
}

fn is_unreal(r: &FileRecord) -> bool {
    r.engine == ENGINE_ID
}

impl Detector for UnrealSpineDetector {
    fn detect(&self, graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
        let records = &graph.index.records;
        let atlases: Vec<usize> =
            (0..records.len()).filter(|&i| is_unreal(&records[i]) && records[i].has_type(ATLAS) && !records[i].has_type(SKELETON)).collect();
        for (i, r) in records.iter().enumerate() {
            if !is_unreal(r) || !r.has_type(SKELETON) {
                continue;
            }
            let mut parts = Vec::new();
            if !r.has_type(ATLAS) {
                let dir = folder(&r.path);
                let key = base_key(r.file_name());
                let same_folder: Vec<usize> = atlases.iter().copied().filter(|&a| folder(&records[a].path) == dir).collect();
                let picked = same_folder
                    .iter()
                    .copied()
                    .find(|&a| base_key(records[a].file_name()) == key)
                    .or_else(|| if same_folder.len() == 1 { same_folder.first().copied() } else { None })
                    .or_else(|| {
                        same_folder
                            .iter()
                            .copied()
                            .filter(|&a| common_prefix(&base_key(records[a].file_name()), &key) > 0)
                            .max_by_key(|&a| common_prefix(&base_key(records[a].file_name()), &key))
                    });
                let Some(atlas) = picked else { continue };
                parts.push(atlas);
            }
            let mut starts = vec![i];
            starts.extend(&parts);
            let (files, missing) = graph.closure_many(&starts);
            let stem = naming::stem(r.file_name());
            let name = ["-data", "_data", "-skeleton", "_skeleton"]
                .iter()
                .find_map(|s| stem.strip_suffix(s).filter(|n| !n.is_empty()))
                .unwrap_or(stem);
            out.push(CatalogEntry {
                id: r.path.clone(),
                name: name.to_string(),
                kind: KIND_SPINE.to_string(),
                engine: ENGINE_ID.to_string(),
                root: i,
                file_count: files.len(),
                missing_count: missing.len(),
                category: Some(CATEGORY_2D.to_string()),
                parts,
                object: None,
                unlisted: false,
                scene: None,
                variants: Vec::new(),
                piece: false,
                beside_model: false,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys() {
        assert_eq!(base_key("sp_boss003-data.uasset"), "sp_boss003");
        assert_eq!(base_key("sp_boss003-atlas.uasset"), "sp_boss003");
        assert_eq!(base_key("sp_boss102.uasset"), "sp_boss102");
    }
}

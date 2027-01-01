#![allow(dead_code)]

use std::path::PathBuf;

use unspiv_core::index::{ImageUse, INDEX_FORMAT, Rig, SkinnedMesh, PlacedModel, SubAsset, UnsetMesh};
use unspiv_core::unity::is_builtin_key;
use unspiv_core::{Catalog, CatalogEntry, DepGraph, Detector, FileRecord, Index};

pub struct Rec(pub FileRecord);

pub fn unity(path: &str) -> Rec {
    Rec(FileRecord { path: path.to_string(), engine: "unity".to_string(), ..Default::default() })
}

pub fn unreal(path: &str) -> Rec {
    Rec(FileRecord { path: path.to_string(), engine: "unreal".to_string(), ..Default::default() })
}

impl Rec {
    pub fn provides(mut self, keys: &[&str]) -> Self {
        self.0.provides.extend(keys.iter().map(|k| k.to_string()));
        self
    }

    pub fn requires(mut self, keys: &[&str]) -> Self {
        self.0.requires.extend(keys.iter().map(|k| k.to_string()));
        self
    }

    pub fn types(mut self, types: &[(&str, u32)]) -> Self {
        self.0.types.extend(types.iter().map(|(t, n)| (t.to_string(), *n)));
        self
    }

    pub fn hint(mut self, hint: &str) -> Self {
        self.0.hints.push(hint.to_string());
        self
    }

    pub fn asset_name(mut self, name: &str) -> Self {
        self.0.asset_name = Some(name.to_string());
        self
    }

    pub fn skeletons(mut self, names: &[&str]) -> Self {
        self.0.skeletons.extend(names.iter().map(|n| n.to_string()));
        self
    }

    pub fn slot_prefabs(mut self, names: &[&str]) -> Self {
        self.0.slot_prefabs.extend(names.iter().map(|n| n.to_string()));
        self
    }

    pub fn rig(mut self, bones: u32, body_words: u32, avatar: bool) -> Self {
        self.0.rig = Some(Rig { bones, body_words, avatar });
        self
    }

    pub fn mesh(mut self, name: &str, bones: u32, size: u64) -> Self {
        self.0.meshes.push(SkinnedMesh { name: name.to_string(), bones, size });
        self
    }

    pub fn unset_mesh(mut self, name: &str, bones: u32) -> Self {
        self.0.unset_meshes.push(UnsetMesh { name: name.to_string(), bones });
        self
    }

    pub fn uses_image(mut self, key: u32, path_id: i64) -> Self {
        self.0.image_uses.push(ImageUse { key, path_id });
        self
    }

    pub fn shape(mut self, shape: u64) -> Self {
        self.0.shapes.push(shape);
        self
    }

    pub fn placed(mut self, file: &str, path_id: i64, name: &str, mesh: u64) -> Self {
        self.0.placed.push(PlacedModel { object: SubAsset { file: file.to_string(), path_id, class_id: 1, name: name.to_string() }, active: true, looks: mesh, shape: mesh });
        self
    }

    pub fn prefab(mut self, file: &str, path_id: i64, name: &str) -> Self {
        self.0.prefabs.push(SubAsset { file: file.to_string(), path_id, class_id: 1, name: name.to_string() });
        self
    }

    pub fn object(mut self, file: &str, path_id: i64, class_id: i32, name: &str) -> Self {
        self.0.objects.push(SubAsset { file: file.to_string(), path_id, class_id, name: name.to_string() });
        self
    }
}

pub fn graph(records: Vec<Rec>) -> DepGraph {
    let index = Index { format: INDEX_FORMAT, root: PathBuf::new(), records: records.into_iter().map(|r| r.0).collect(), ignored: Vec::new() };
    DepGraph::build(index, is_builtin_key)
}

pub fn index_of(g: &DepGraph, path: &str) -> usize {
    g.index.records.iter().position(|r| r.path == path).unwrap_or_else(|| panic!("no record {}", path))
}

pub fn paths(g: &DepGraph, files: &[usize]) -> Vec<String> {
    files.iter().map(|&i| g.index.records[i].path.clone()).collect()
}

pub fn detect(g: &DepGraph, detectors: &[&dyn Detector]) -> Vec<CatalogEntry> {
    Catalog::build(g, detectors).entries
}

pub fn ids(entries: &[CatalogEntry]) -> Vec<&str> {
    entries.iter().map(|e| e.id.as_str()).collect()
}

pub fn entry<'a>(entries: &'a [CatalogEntry], id: &str) -> &'a CatalogEntry {
    entries.iter().find(|e| e.id == id).unwrap_or_else(|| panic!("no entry {} in {:?}", id, ids(entries)))
}

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use unspiv_core::unity::detect;

use super::Workspace;
use super::stage::StagePlan;

pub(super) enum ExportSource {
    Unity,
    UnityClips(String),
    UnrealFile,
    UnrealAsset(String),
}

pub(super) enum ModelSource {
    Unity(StagePlan),
    Unreal(String, Vec<(String, PathBuf)>),
}

pub(super) struct ModelExport {
    pub(super) folder: &'static str,
    pub(super) name: String,
    pub(super) source: ModelSource,
}

pub(super) struct ExportItem {
    pub(super) folder: &'static str,
    pub(super) path: PathBuf,
    pub(super) source: ExportSource,
    pub(super) objects: Option<HashMap<String, HashSet<i64>>>,
    pub(super) deps: Vec<PathBuf>,
    pub(super) name_sources: Vec<PathBuf>,
    pub(super) json: bool,
}

impl ExportItem {
    pub(super) fn place_in(&self, root: &Path) -> PathBuf {
        let rel = self.path.strip_prefix(root).map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(self.path.file_name().unwrap_or_default()));
        match &self.source {
            ExportSource::UnityClips(name) => rel.with_file_name(name),
            _ => rel,
        }
    }
}

#[derive(Default)]
pub(super) struct ExportFiles {
    pub(super) folder: &'static str,
    pub(super) models: Vec<ModelExport>,
    pub(super) list: Vec<ExportItem>,
    pub(super) seen: HashMap<(&'static str, PathBuf), usize>,
    pub(super) mappings: Option<PathBuf>,
}

impl ExportFiles {
    fn item(&mut self, path: PathBuf, source: ExportSource, objects: Option<HashMap<String, HashSet<i64>>>) -> &mut ExportItem {
        let i = *self.seen.entry((self.folder, path.clone())).or_insert_with(|| {
            self.list.push(ExportItem { folder: self.folder, path, source, objects, deps: Vec::new(), name_sources: Vec::new(), json: false });
            self.list.len() - 1
        });
        &mut self.list[i]
    }

    pub(super) fn push(&mut self, path: PathBuf, source: ExportSource) -> &mut ExportItem {
        let item = self.item(path, source, None);
        item.objects = None;
        item
    }

    pub(super) fn push_object(&mut self, path: PathBuf, file: &str, path_id: i64, deps: Vec<PathBuf>) {
        let item = self.item(path, ExportSource::Unity, Some(HashMap::new()));
        item.json = true;
        if let Some(objects) = item.objects.as_mut() {
            objects.entry(file.to_string()).or_default().insert(path_id);
        }
        if item.deps.is_empty() {
            item.deps = deps;
        }
    }

    pub(super) fn add_records(&mut self, ws: &Workspace, e: &unspiv_core::CatalogEntry, records: Vec<usize>, name_clips: bool) {
        let index = &ws.graph.index;
        for i in records {
            let abs = if name_clips { e.path_of(index, i) } else { index.abs_path(&index.records[i]) };
            if index.records[i].engine == "unreal" {
                for f in unrealfs::package_files(&abs) {
                    self.push(f, ExportSource::UnrealFile);
                }
            } else {
                let record = &index.records[i];
                let sources = if name_clips && record.has_type("AnimationClip") { unspiv_core::unity::clip_name_sources(&ws.graph, i).into_iter().map(|s| index.abs_path(&index.records[s])).collect() } else { Vec::new() };
                let item = self.push(abs, ExportSource::Unity);
                if i == e.root && e.kind == detect::KIND_ASSETS {
                    item.json = true;
                }
                if item.name_sources.is_empty() {
                    item.name_sources = sources;
                }
            }
        }
        if e.engine == "unreal"
            && let Some(f) = &ws.mappings
        {
            self.push(f.clone(), ExportSource::UnrealFile);
        }
    }
}

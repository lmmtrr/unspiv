use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::unity::detect;

use crate::workspace::Workspace;
use super::stage::StagePlan;

pub enum ExportSource {
    Unity,
    UnityClips(String),
    UnrealFile,
    UnrealAsset(String),
}

pub enum ModelSource {
    Unity(StagePlan),
    Unreal(String, Vec<(String, PathBuf)>),
}

pub struct ModelExport {
    pub folder: &'static str,
    pub name: String,
    pub source: ModelSource,
}

pub struct ExportItem {
    pub folder: &'static str,
    pub screen: String,
    pub path: PathBuf,
    pub source: ExportSource,
    pub objects: Option<HashMap<String, HashSet<i64>>>,
    pub deps: Vec<PathBuf>,
    pub name_sources: Vec<PathBuf>,
    pub json: bool,
}

impl ExportItem {
    pub fn place_in(&self, root: &Path) -> PathBuf {
        let rel = self.path.strip_prefix(root).map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(self.path.file_name().unwrap_or_default()));
        match &self.source {
            ExportSource::UnityClips(name) => rel.with_file_name(name),
            _ => rel,
        }
    }
}

#[derive(Default)]
pub struct ExportFiles {
    pub folder: &'static str,
    pub screen: String,
    pub models: Vec<ModelExport>,
    pub list: Vec<ExportItem>,
    pub seen: HashMap<(&'static str, String, PathBuf), usize>,
    pub mappings: Option<PathBuf>,
}

impl ExportFiles {
    fn item(&mut self, path: PathBuf, source: ExportSource, objects: Option<HashMap<String, HashSet<i64>>>) -> &mut ExportItem {
        let i = *self.seen.entry((self.folder, self.screen.clone(), path.clone())).or_insert_with(|| {
            self.list.push(ExportItem { folder: self.folder, screen: self.screen.clone(), path, source, objects, deps: Vec::new(), name_sources: Vec::new(), json: false });
            self.list.len() - 1
        });
        &mut self.list[i]
    }

    pub fn push(&mut self, path: PathBuf, source: ExportSource) -> &mut ExportItem {
        let item = self.item(path, source, None);
        item.objects = None;
        item
    }

    pub fn push_object(&mut self, path: PathBuf, file: &str, path_id: i64, deps: Vec<PathBuf>) {
        let item = self.item(path, ExportSource::Unity, Some(HashMap::new()));
        item.json = true;
        if let Some(objects) = item.objects.as_mut() {
            objects.entry(file.to_string()).or_default().insert(path_id);
        }
        if item.deps.is_empty() {
            item.deps = deps;
        }
    }

    pub fn push_linked(&mut self, path: PathBuf, objects: Option<HashMap<String, HashSet<i64>>>, deps: Vec<PathBuf>, name_sources: Vec<PathBuf>) {
        let item = self.item(path, ExportSource::Unity, Some(HashMap::new()));
        match objects {
            Some(objects) => {
                if let Some(wanted) = item.objects.as_mut() {
                    for (file, ids) in objects {
                        wanted.entry(file).or_default().extend(ids);
                    }
                }
            }
            None => item.objects = None,
        }
        if item.deps.is_empty() {
            item.deps = deps;
        }
        if item.name_sources.is_empty() {
            item.name_sources = name_sources;
        }
    }

    pub fn add_records(&mut self, ws: &Workspace, e: &crate::CatalogEntry, records: Vec<usize>, name_clips: bool) {
        let index = &ws.graph.index;
        for i in records {
            let abs = if name_clips { e.path_of(index, i) } else { index.abs_path(&index.records[i]) };
            if index.records[i].engine == "unreal" {
                for f in unrealfs::package_files(&abs) {
                    self.push(f, ExportSource::UnrealFile);
                }
            } else {
                let record = &index.records[i];
                let sources = if name_clips && record.has_type("AnimationClip") { crate::unity::clip_name_sources(&ws.graph, i).into_iter().map(|s| index.abs_path(&index.records[s])).collect() } else { Vec::new() };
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

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::unity::detect;
use crate::unity::model_files::{ModelParts, ModelSearch};
use crate::workspace::Workspace;

const STAGE_SEARCH_MIN: usize = 200;

pub struct StagePlan {
    files: Vec<PathBuf>,
    kept: Vec<PathBuf>,
    pub group: String,
    search: Option<ModelSearch>,
    pub is_spine: bool,
    exact: bool,
    pub scene: Option<String>,
}

impl StagePlan {
    pub fn new(ws: &Workspace, e: &crate::CatalogEntry, exact: bool) -> Self {
        let index = &ws.graph.index;
        let group = crate::scenes::get_model_group_key(&index.abs_path(&index.records[e.root]));
        let (mut records, _) = e.closure(&ws.graph);
        let is_spine = e.kind == detect::KIND_SPINE;
        let needs_search = (is_spine && (exact || records.len() > 1)) || (e.kind == detect::KIND_LIVE2D && (exact || e.scene.is_some() || records.len() > STAGE_SEARCH_MIN));
        let search = needs_search.then(|| ModelSearch::new(&ws.graph, &records, e.scene.clone()));
        let mut kept = vec![e.root];
        ws.add_group_siblings(e, &mut kept);
        ws.add_group_siblings(e, &mut records);
        let paths = |records: &[usize]| records.iter().map(|&f| index.abs_path(&index.records[f])).collect::<Vec<PathBuf>>();
        Self { files: paths(&records), kept: paths(&kept), group, search, is_spine, exact, scene: e.scene.clone() }
    }

    pub fn parts(&self) -> Option<ModelParts> {
        self.search.as_ref().and_then(|s| {
            guarded(|| match (self.is_spine, self.exact) {
                (true, true) => s.run_one_spine(),
                (true, false) => s.run_spine(),
                (false, true) => s.run_exact(),
                (false, false) => s.run(),
            })
        })
    }

    fn used_files(&self, parts: Option<&ModelParts>) -> Vec<PathBuf> {
        let mut files = self.files.clone();
        if let Some(parts) = parts {
            files.retain(|f| parts.files.contains(f) || (((self.is_spine && !self.exact) || parts.objects.is_empty()) && self.kept.contains(f)));
        }
        files
    }

    pub fn sources(&self) -> Vec<PathBuf> {
        let mut files = self.used_files(self.parts().as_ref());
        if let Some(root) = self.kept.first().filter(|root| !files.contains(root)) {
            files.push(root.clone());
        }
        files
    }

    pub fn extract(&self, parts: Option<&ModelParts>, out: &Path, on_ratio: &mut dyn FnMut(f64), cancel: &AtomicBool) -> usize {
        let mut files = self.used_files(parts);
        if self.is_spine && let Some(root) = self.kept.first() && let Some(at) = files.iter().position(|f| f == root) {
            let root = files.remove(at);
            files.push(root);
        }
        let sizes: Vec<u64> = files.iter().map(|f| std::fs::metadata(f).map_or(1, |m| m.len().max(1))).collect();
        let total = sizes.iter().sum::<u64>() as f64;
        let mut before = 0u64;
        for (f, &size) in files.iter().zip(&sizes) {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            crate::unity_stage::extract_unity_bundle_with_progress(f, f, out, parts.and_then(|p| p.objects.get(f)), &mut |done, count| {
                on_ratio((before as f64 + size as f64 * done as f64 / count.max(1) as f64) / total);
            });
            before += size;
        }
        crate::scenes::repair_model3_references(out);
        files.len()
    }
}

fn guarded(search: impl FnOnce() -> Option<ModelParts>) -> Option<ModelParts> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(search)).unwrap_or(None)
}

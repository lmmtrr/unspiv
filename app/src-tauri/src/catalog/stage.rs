use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::Channel;
use unspiv_core::unity::detect;
use unspiv_core::unity::model_files::{ModelParts, ModelSearch};

use crate::error::CommandError;
use super::{CatalogState, Workspace, entry_closure_rel, entry_engine, slash, workspace_mappings};
use super::unreal::extract_unreal_spine;

pub(super) fn remove_stage_dirs(app: &AppHandle, evicted: Vec<StageResult>) {
    if evicted.is_empty() {
        return;
    }
    let base = app.state::<crate::temp::AppState>().instance_dir.join("catalog");
    std::thread::spawn(move || {
        for r in evicted {
            let dir = PathBuf::from(&r.dir);
            if dir.starts_with(&base) {
                let _ = std::fs::remove_dir_all(&dir);
            }
        }
    });
}

#[derive(Clone, Serialize)]
pub struct StageResult {
    dir: String,
    scenes: Vec<crate::scenes::SceneData>,
}

#[tauri::command]
pub async fn catalog_stage(app: AppHandle, id: String, pin: Option<bool>, on_progress: Channel<f64>) -> Result<StageResult, CommandError> {
    let pin = pin.unwrap_or(false);
    if let Some(hit) = app.state::<CatalogState>().staged.lock().unwrap().get(&id, pin) {
        return Ok(hit);
    }
    let app2 = app.clone();
    let id2 = id.clone();
    let result = crate::activity::spawn_blocking(move || crate::resources::guarded(|| stage_entry(&app2, &id2, &on_progress)))
        .await
        .map_err(|e| e.to_string())??;
    let (result, evicted) = app.state::<CatalogState>().staged.lock().unwrap().insert(id, result, pin);
    remove_stage_dirs(&app, evicted);
    Ok(result)
}

#[tauri::command]
pub fn catalog_stage_limit(app: AppHandle, limit: usize) {
    let evicted = app.state::<CatalogState>().staged.lock().unwrap().set_limit(limit);
    remove_stage_dirs(&app, evicted);
}

const STAGE_SEARCH_MIN: usize = 200;

pub(super) struct StagePlan {
    files: Vec<PathBuf>,
    kept: Vec<PathBuf>,
    group: String,
    search: Option<ModelSearch>,
    pub(super) is_spine: bool,
    exact: bool,
    pub(super) scene: Option<String>,
}

impl StagePlan {
    pub(super) fn new(ws: &Workspace, e: &unspiv_core::CatalogEntry, exact: bool) -> Self {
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

    pub(super) fn parts(&self) -> Option<ModelParts> {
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

    pub(super) fn sources(&self) -> Vec<PathBuf> {
        let mut files = self.used_files(self.parts().as_ref());
        if let Some(root) = self.kept.first().filter(|root| !files.contains(root)) {
            files.push(root.clone());
        }
        files
    }

    pub(super) fn extract(&self, parts: Option<&ModelParts>, out: &Path, on_ratio: &mut dyn FnMut(f64), cancel: &AtomicBool) -> usize {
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

fn stage_entry(app: &AppHandle, id: &str, on_progress: &Channel<f64>) -> Result<StageResult, String> {
    if entry_engine(&app.state::<CatalogState>(), id).as_deref() == Some(unspiv_core::unreal::ENGINE_ID) {
        return stage_unreal_entry(app, id);
    }
    let t = Instant::now();
    let plan = {
        let state = app.state::<CatalogState>();
        let guard = state.workspace.lock().unwrap();
        let ws = guard.as_ref().ok_or("no workspace")?;
        let e = ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
        StagePlan::new(ws, &e, false)
    };
    let dest = new_stage_dir(app)?;
    let mut sent = 0u32;
    let mut on_ratio = |ratio: f64| {
        let percent = (ratio * 100.0) as u32;
        if percent > sent {
            sent = percent;
            let _ = on_progress.send(ratio);
        }
    };
    let count = plan.extract(plan.parts().as_ref(), &dest.join(&plan.group), &mut on_ratio, &AtomicBool::new(false));
    let mut scenes = crate::scenes::process_directory(&dest, &dest, false)?;
    crate::scenes::sort_live2d_files(&dest);
    if let Some(wanted) = plan.scene.filter(|_| plan.is_spine) {
        crate::scenes::add_extra_scene(&mut scenes, &wanted);
    }
    eprintln!("[catalog] stage {}: {} files -> {} scenes in {} ms", id, count, scenes.len(), t.elapsed().as_millis());
    Ok(StageResult { dir: dir_with_slash(&dest), scenes })
}

fn new_stage_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.state::<crate::temp::AppState>().instance_dir.join("catalog");
    let _ = std::fs::create_dir_all(&base);
    Ok(tempfile::Builder::new()
        .prefix("entry_")
        .tempdir_in(&base)
        .map_err(|e| format!("Failed to create temp dir: {}", e))?
        .keep())
}

fn dir_with_slash(dir: &Path) -> String {
    let mut s = slash(&dir.to_string_lossy());
    if !s.ends_with('/') {
        s.push('/');
    }
    s
}

fn stage_unreal_entry(app: &AppHandle, id: &str) -> Result<StageResult, String> {
    let t = Instant::now();
    let state = app.state::<CatalogState>();
    let (files, _) = entry_closure_rel(&state, id)?;
    let mappings = workspace_mappings(&state);
    let dest = new_stage_dir(app)?;
    extract_unreal_spine(id, &files, mappings.as_deref(), &dest.join(entry_stem(id)))?;
    let scenes = crate::scenes::process_directory(&dest, &dest, false)?;
    eprintln!("[catalog] stage {}: {} packages -> {} scenes in {} ms", id, files.len(), scenes.len(), t.elapsed().as_millis());
    Ok(StageResult { dir: dir_with_slash(&dest), scenes })
}

fn entry_stem(id: &str) -> String {
    Path::new(id).file_stem().map_or_else(|| "spine".to_string(), |s| s.to_string_lossy().into_owned())
}

fn guarded(search: impl FnOnce() -> Option<ModelParts>) -> Option<ModelParts> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(search)).unwrap_or(None)
}

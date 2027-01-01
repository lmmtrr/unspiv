use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::Channel;
use unspiv_core::export::stage::StagePlan;

use crate::error::CommandError;
use super::{CatalogState, entry_closure_rel, entry_engine, slash, workspace_mappings};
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


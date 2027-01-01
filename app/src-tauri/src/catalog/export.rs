use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::Channel;
use unspiv_core::export::{ExportPlan, UnrealFiles, UnrealOutputs};

use crate::error::CommandError;
use super::{CatalogState, link_shapes_of};
use super::unreal::extract_unreal_spine;

struct AppUnreal;

impl UnrealFiles for AppUnreal {
    fn asset(&self, path: &Path, package: &str, mappings: Option<&Path>) -> Result<UnrealOutputs, String> {
        crate::assets_unreal::extract(path, package, mappings)
    }

    fn spine(&self, id: &str, packages: &[(String, PathBuf)], mappings: Option<&Path>, out: &Path) -> Result<(), String> {
        extract_unreal_spine(id, packages, mappings, out)
    }
}

static EXPORT_JOBS: std::sync::LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = std::sync::LazyLock::new(Default::default);

pub(super) struct ExportJob {
    id: Option<String>,
    pub(super) cancel: Arc<AtomicBool>,
}

impl ExportJob {
    pub(super) fn start(id: Option<String>) -> Self {
        let cancel = match &id {
            Some(id) => EXPORT_JOBS.lock().unwrap().entry(id.clone()).or_default().clone(),
            None => Arc::default(),
        };
        Self { id, cancel }
    }
}

impl Drop for ExportJob {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            EXPORT_JOBS.lock().unwrap().remove(id);
        }
    }
}

#[derive(Clone, Serialize)]
pub struct ExportProgress {
    pub(super) done: usize,
    pub(super) total: usize,
}

#[tauri::command]
pub async fn catalog_export_entries(
    app: AppHandle,
    ids: Vec<String>,
    dest: String,
    hdr: Option<bool>,
    job: Option<String>,
    on_progress: Channel<ExportProgress>,
) -> Result<usize, CommandError> {
    let job = ExportJob::start(job);
    link_shapes_of(&app, ids.clone()).await?;
    let plan = {
        let state = app.state::<CatalogState>();
        let guard = state.workspace.lock().unwrap();
        ExportPlan::new(guard.as_ref().ok_or("no workspace")?, &ids)
    };
    let dest = PathBuf::from(dest);
    crate::activity::spawn_blocking(move || {
        let report = |done, total| {
            let _ = on_progress.send(ExportProgress { done, total });
        };
        plan.run(&dest, hdr.unwrap_or(false), &AppUnreal, &report, &job.cancel)
    })
    .await
    .map_err(|e| e.to_string().into())
}

#[tauri::command]
pub fn catalog_export_cancel(job: String) {
    EXPORT_JOBS.lock().unwrap().entry(job).or_default().store(true, Ordering::Relaxed);
}

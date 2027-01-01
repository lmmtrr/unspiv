use std::collections::HashSet;
use std::path::PathBuf;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::{Channel, InvokeBody};
use unspiv_core::env::pose::{PoseRequest, UnityPose};
use unspiv_core::export::glb::{unused_glb_path, write_glbs};
use unspiv_core::unity::detect;

use crate::error::CommandError;
use crate::unreal_glb::UnrealPose;
use super::{CatalogState, entry_closure_rel, entry_closure_split, entry_engine, workspace_mappings};
use super::export::{ExportJob, ExportProgress};

#[derive(serde::Deserialize)]
pub struct GlbItem {
    id: String,
    name: String,
}

#[derive(Serialize)]
pub struct GlbExportResult {
    written: usize,
    failed: Vec<String>,
}

enum GlbSource {
    Unity(Vec<PathBuf>, Vec<bool>),
    Unreal(Vec<(String, PathBuf)>),
}

#[tauri::command]
pub async fn catalog_export_glb(
    app: AppHandle,
    items: Vec<GlbItem>,
    dest: String,
    maps: Option<bool>,
    job: Option<String>,
    on_progress: Channel<ExportProgress>,
) -> Result<GlbExportResult, CommandError> {
    let (jobs, mappings): (Vec<(String, GlbSource)>, Option<PathBuf>) = {
        let state = app.state::<CatalogState>();
        let jobs = items
            .into_iter()
            .filter_map(|item| {
                let source = if entry_engine(&state, &item.id).as_deref() == Some("unreal") {
                    GlbSource::Unreal(entry_closure_rel(&state, &item.id).ok()?.0)
                } else {
                    let (paths, _, _, parts) = entry_closure_split(&state, &item.id).ok()?;
                    GlbSource::Unity(paths, parts)
                };
                Some((item.name, source))
            })
            .collect::<Vec<_>>();
        let mappings = if jobs.iter().any(|(_, s)| matches!(s, GlbSource::Unreal(_))) { workspace_mappings(&state) } else { None };
        (jobs, mappings)
    };
    let dest = PathBuf::from(dest).join(detect::KIND_MODEL3D);
    let job = ExportJob::start(job);
    crate::activity::spawn_blocking(move || {
        let build = |source: &GlbSource| {
            let trips = unityfs::pressure::trips();
            let bytes = match source {
                GlbSource::Unity(paths, parts) => unspiv_core::env::glb::build_glb_from_paths(paths, parts, maps.unwrap_or(true)),
                GlbSource::Unreal(files) => crate::unreal_glb::build_unreal_glb(files, mappings.as_deref(), maps.unwrap_or(true), &UnrealPose::default(), None),
            }?;
            crate::resources::check_trips(trips).map(|_| bytes).map_err(String::from)
        };
        let report = |done, total| {
            let _ = on_progress.send(ExportProgress { done, total });
        };
        let (written, failed) = write_glbs(&jobs, &dest, &build, &report, &job.cancel)?;
        Ok(GlbExportResult { written, failed })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn catalog_export_posed_glb(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, CommandError> {
    let request = match request.body() {
        InvokeBody::Raw(bytes) => PoseRequest::<serde_json::Value>::parse(bytes)?,
        InvokeBody::Json(value) => PoseRequest::parse(&serde_json::from_value::<Vec<u8>>(value.clone()).map_err(|e| e.to_string())?)?,
    };
    let (source, mappings) = {
        let state = app.state::<CatalogState>();
        if entry_engine(&state, &request.id).as_deref() == Some("unreal") {
            (GlbSource::Unreal(entry_closure_rel(&state, &request.id)?.0), workspace_mappings(&state))
        } else {
            let (paths, _, _, parts) = entry_closure_split(&state, &request.id)?;
            (GlbSource::Unity(paths, parts), None)
        }
    };
    crate::activity::spawn_blocking(move || {
        let clip = request.clip.as_ref();
        let bytes = std::panic::catch_unwind(|| match &source {
            GlbSource::Unity(paths, _) => {
                let pose: UnityPose = serde_json::from_value(request.pose).map_err(|e| e.to_string())?;
                unspiv_core::env::glb::build_posed_glb(paths, true, &pose, clip)
            }
            GlbSource::Unreal(files) => {
                let pose: UnrealPose = serde_json::from_value(request.pose).map_err(|e| e.to_string())?;
                crate::unreal_glb::build_unreal_glb(files, mappings.as_deref(), true, &pose, clip)
            }
        })
        .unwrap_or_else(|_| Err("panicked".into()));
        let bytes = bytes.inspect_err(|e| applog!("[catalog] glb {}: {}", request.name, e))?;
        let dest = PathBuf::from(&request.dest);
        std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        let path = unused_glb_path(&dest, &request.name, &HashSet::new());
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

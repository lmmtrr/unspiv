use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::{Channel, InvokeBody};
use unspiv_core::env::pose::{PoseRequest, UnityPose};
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

const GLB_PARALLEL: usize = 4;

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
        let cancel = &job.cancel;
        let t = Instant::now();
        let total = jobs.len();
        let done = AtomicUsize::new(0);
        let reserved: Mutex<HashSet<PathBuf>> = Mutex::new(HashSet::new());
        let failed: Mutex<Vec<String>> = Mutex::new(Vec::new());
        let _ = on_progress.send(ExportProgress { done: 0, total });
        let pool = unspiv_core::scan::worker_pool().num_threads(GLB_PARALLEL.min(rayon::current_num_threads()).max(1)).build().map_err(|e| e.to_string())?;
        let written = pool.install(|| {
            jobs.par_iter()
                .filter(|(name, source)| {
                    if cancel.load(Ordering::Relaxed) {
                        return false;
                    }
                    let started = Instant::now();
                    let trips = unityfs::pressure::trips();
                    let result = std::panic::catch_unwind(|| match source {
                        GlbSource::Unity(paths, parts) => unspiv_core::env::glb::build_glb_from_paths(paths, parts, maps.unwrap_or(true)),
                        GlbSource::Unreal(files) => crate::unreal_glb::build_unreal_glb(files, mappings.as_deref(), maps.unwrap_or(true), &UnrealPose::default(), None),
                    })
                    .unwrap_or_else(|_| Err("panicked".into()))
                    .and_then(|bytes| crate::resources::check_trips(trips).map(|_| bytes).map_err(String::from));
                    let ok = match result {
                        Ok(bytes) => {
                            let path = {
                                let mut reserved = reserved.lock().unwrap();
                                let path = unused_glb_path(&dest, name, &reserved);
                                reserved.insert(path.clone());
                                path
                            };
                            let _ = std::fs::create_dir_all(&dest);
                            match std::fs::write(&path, &bytes) {
                                Ok(()) => {
                                    eprintln!("[catalog] glb {}: {} KB in {} ms", name, bytes.len() / 1024, started.elapsed().as_millis());
                                    true
                                }
                                Err(err) => {
                                    applog!("[catalog] glb write {}: {}", path.display(), err);
                                    false
                                }
                            }
                        }
                        Err(err) => {
                            applog!("[catalog] glb {}: {}", name, err);
                            false
                        }
                    };
                    if !ok {
                        failed.lock().unwrap().push(name.clone());
                    }
                    let _ = on_progress.send(ExportProgress { done: done.fetch_add(1, Ordering::Relaxed) + 1, total });
                    ok
                })
                .count()
        });
        eprintln!("[catalog] glb: {} / {} models in {} ms", written, total, t.elapsed().as_millis());
        Ok(GlbExportResult { written, failed: failed.into_inner().unwrap() })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn unused_glb_path(dest: &Path, name: &str, reserved: &HashSet<PathBuf>) -> PathBuf {
    let name = super::export::folder_name(name);
    let mut path = dest.join(format!("{}.glb", name));
    let mut n = 2;
    while reserved.contains(&path) || path.exists() {
        path = dest.join(format!("{} ({}).glb", name, n));
        n += 1;
    }
    path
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

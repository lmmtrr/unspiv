use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::Channel;
use unspiv_core::unity::detect;

use crate::error::CommandError;
use super::{CatalogState, Selection, link_shapes_of, listed_mono_behaviours};
use super::copy::{move_file, same_content};
use super::export_list::{ExportFiles, ExportSource, ModelExport, ModelSource};
use super::stage::StagePlan;
use super::unreal::extract_unreal_spine;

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

pub(super) fn export_folder(e: &unspiv_core::CatalogEntry, r: &unspiv_core::FileRecord) -> &'static str {
    match e.kind.as_str() {
        detect::KIND_SPINE => detect::KIND_SPINE,
        detect::KIND_LIVE2D => detect::KIND_LIVE2D,
        detect::KIND_UGUI => detect::KIND_UGUI,
        detect::KIND_MODEL3D => detect::KIND_MODEL3D,
        _ => detect::entry_media(e, r),
    }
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
    let (root, mut files, unlisted) = {
        let state = app.state::<CatalogState>();
        let guard = state.workspace.lock().unwrap();
        let ws = guard.as_ref().ok_or("no workspace")?;
        let index = &ws.graph.index;
        let mut files = ExportFiles::default();
        let mut unlisted = Vec::new();
        for id in &ids {
            let Some(e) = ws.entry(id) else { continue };
            files.folder = export_folder(&e, &index.records[e.root]);
            if e.unlisted {
                unlisted.push((index.abs_path(&index.records[e.root]), listed_mono_behaviours(&index.records[e.root])));
                continue;
            }
            let is_unreal = e.engine == unspiv_core::unreal::ENGINE_ID;
            if matches!(e.kind.as_str(), detect::KIND_SPINE | detect::KIND_LIVE2D) {
                let source = if is_unreal {
                    let packages = e.closure(&ws.graph).0.iter().map(|&f| (index.records[f].path.clone(), index.abs_path(&index.records[f]))).collect();
                    ModelSource::Unreal(e.id.clone(), packages)
                } else {
                    ModelSource::Unity(StagePlan::new(ws, &e, true))
                };
                files.models.push(ModelExport { folder: files.folder, name: folder_name(&e.name), source });
                continue;
            }
            let (mut records, _) = e.files_to_open(&ws.graph);
            if is_unreal && e.kind == detect::KIND_ASSETS {
                let r = &index.records[e.root];
                files.push(index.abs_path(r), ExportSource::UnrealAsset(r.path.clone()));
                continue;
            }
            if e.kind == detect::KIND_UGUI {
                ws.add_group_siblings(&e, &mut records);
            }
            if let Some(o) = e.object.as_ref().filter(|_| e.prefab().is_none()) {
                let deps = if o.class_id == 213 {
                    records.iter().filter(|&&r| r != e.root && index.records[r].engine != unspiv_core::unreal::ENGINE_ID).map(|&r| index.abs_path(&index.records[r])).collect()
                } else {
                    Vec::new()
                };
                files.push_object(index.abs_path(&index.records[e.root]), &o.file, o.path_id, deps);
                continue;
            }
            files.add_records(ws, &e, records, true);
        }
        if files.list.iter().any(|item| matches!(item.source, ExportSource::UnrealAsset(_))) || files.models.iter().any(|m| matches!(m.source, ModelSource::Unreal(..))) {
            files.mappings = ws.mappings.clone();
        }
        (index.root.clone(), files, unlisted)
    };
    let dest = PathBuf::from(dest);
    crate::activity::spawn_blocking(move || {
        let resolved: Vec<(PathBuf, Vec<(String, i64)>)> = unlisted.par_iter().map(|(path, listed)| (path.clone(), unlisted_objects(path, listed))).collect();
        files.folder = "monobehaviour";
        for (path, objects) in resolved {
            for (file, path_id) in objects {
                files.push_object(path.clone(), &file, path_id, Vec::new());
            }
        }
        let report = |done, total| {
            let _ = on_progress.send(ExportProgress { done, total });
        };
        export_files(&root, &files, &dest, hdr.unwrap_or(false), &report, &job.cancel)
    })
    .await
    .map_err(|e| e.to_string().into())
}

fn unlisted_objects(path: &Path, listed: &HashSet<(String, i64)>) -> Vec<(String, i64)> {
    let Ok(Ok(meta)) = std::panic::catch_unwind(|| unityfs::metadata::Metadata::open(path)) else { return Vec::new() };
    let selection = Selection::Unlisted(listed.clone());
    meta.files
        .iter()
        .flat_map(|f| f.file.objects.iter().filter(|o| selection.wants(&f.name, o.class_id, o.path_id)).map(|o| (f.name.clone(), o.path_id)))
        .collect()
}

#[tauri::command]
pub fn catalog_export_cancel(job: String) {
    EXPORT_JOBS.lock().unwrap().entry(job).or_default().store(true, Ordering::Relaxed);
}

fn export_files(root: &Path, files: &ExportFiles, dest: &Path, hdr: bool, report: &(dyn Fn(usize, usize) + Sync), cancel: &AtomicBool) -> usize {
    let t = Instant::now();
    let copy = |f: &Path, to: PathBuf| -> bool {
        if let Some(parent) = to.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::copy(f, &to).map_err(|err| applog!("[catalog] copy {}: {}", f.display(), err)).is_ok()
    };
    let total = files.models.len() + files.list.len();
    let done = AtomicUsize::new(0);
    report(0, total);
    let unreal_write = Mutex::new(());
    let write_outputs = |dir: &Path, outputs: Vec<(String, Vec<u8>)>| -> usize {
        let _guard = unreal_write.lock().unwrap();
        outputs.iter().filter(|(name, data)| write_unique(dir, name, data)).count()
    };
    let placing = Mutex::new(());
    let from_models: usize = files
        .models
        .par_iter()
        .map(|model| {
            if cancel.load(Ordering::Relaxed) {
                return 0;
            }
            let n = export_model(model, dest, files.mappings.as_deref(), &placing, cancel).unwrap_or_else(|err| {
                applog!("[catalog] export {}: {}", model.name, err);
                0
            });
            report(done.fetch_add(1, Ordering::Relaxed) + 1, total);
            n
        })
        .sum();
    let from_files: usize = files
        .list
        .par_iter()
        .map(|item| {
            let f = &item.path;
            let dest = &dest.join(item.folder);
            if cancel.load(Ordering::Relaxed) {
                return 0;
            }
            let rel = f.strip_prefix(root).map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(f.file_name().unwrap_or_default()));
            let result = match &item.source {
                ExportSource::UnrealFile => Ok(copy(f, dest.join(&rel)) as usize),
                ExportSource::Unity | ExportSource::UnityClips(_) => {
                    let options = unityfs::export::ExportOptions { by_file: false, metadata: false, objects: item.objects.clone(), dependencies: item.deps.clone(), name_sources: item.name_sources.clone(), mono_behaviour_json: item.json, hdr };
                    unityfs::export::export_bundle_file(f, dest, &options)
                }
                ExportSource::UnrealAsset(package) => std::panic::catch_unwind(|| crate::assets_unreal::extract(f, package, files.mappings.as_deref()))
                    .unwrap_or_else(|_| Err(format!("failed to read {}", package)))
                    .map(|(outputs, errors)| {
                        for err in errors {
                            applog!("[catalog] export {}: {}", f.display(), err);
                        }
                        write_outputs(dest, outputs)
                    }),
            };
            let n = result.unwrap_or_else(|err| {
                applog!("[catalog] export {}: {} (copied as is)", f.display(), err);
                let sources = match &item.source {
                    ExportSource::Unity | ExportSource::UnityClips(_) | ExportSource::UnrealFile => vec![f.clone()],
                    ExportSource::UnrealAsset(_) => unrealfs::package_files(f),
                };
                sources.iter().filter(|s| copy(s, dest.join(s.file_name().unwrap_or_default()))).count()
            });
            report(done.fetch_add(1, Ordering::Relaxed) + 1, total);
            n
        })
        .sum();
    let written = from_models + from_files;
    eprintln!("[catalog] export: {} files from {} sources in {} ms", written, total, t.elapsed().as_millis());
    written
}

fn export_model(model: &ModelExport, dest: &Path, mappings: Option<&Path>, placing: &Mutex<()>, cancel: &AtomicBool) -> Result<usize, String> {
    let parent = dest.join(model.folder);
    std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let temp = tempfile::Builder::new().prefix(".export_").tempdir_in(&parent).map_err(|e| e.to_string())?;
    let out = temp.path().join("model");
    match &model.source {
        ModelSource::Unity(plan) => {
            let parts = plan.parts();
            let wanted = plan.scene.as_deref();
            plan.extract(parts.as_ref(), &out, &mut |_| {}, cancel);
            if plan.is_spine && (parts.is_none() || !crate::scenes::has_spine_images(&out, wanted)) {
                if parts.is_some() {
                    let _ = std::fs::remove_dir_all(&out);
                    plan.extract(None, &out, &mut |_| {}, cancel);
                }
                crate::scenes::remove_unused_images(&out, wanted);
            }
            for f in files_under(&out).iter().filter(|f| f.to_string_lossy().ends_with(".meta.json")) {
                let _ = std::fs::remove_file(out.join(f));
            }
            crate::scenes::process_directory(&out, &out, false)?;
            crate::scenes::sort_live2d_files(&out);
            if let Some(wanted) = wanted.filter(|_| plan.is_spine) {
                crate::scenes::remove_other_spines(&out, wanted);
            }
        }
        ModelSource::Unreal(id, packages) => extract_unreal_spine(id, packages, mappings, &out)?,
    }
    if cancel.load(Ordering::Relaxed) {
        return Ok(0);
    }
    let _guard = placing.lock().unwrap();
    match place_model(&out, &parent, &model.name) {
        0 => Err("no files".to_string()),
        n => Ok(n),
    }
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(e.path()),
                _ => found.extend(e.path().strip_prefix(dir).map(PathBuf::from)),
            }
        }
    }
    found.sort();
    found
}

fn place_model(from: &Path, parent: &Path, name: &str) -> usize {
    let files = files_under(from);
    if files.is_empty() {
        return 0;
    }
    let names = std::iter::once(name.to_string()).chain((2..).map(|n| format!("{} ({})", name, n)));
    for target in names.map(|n| parent.join(n)) {
        if target.exists() {
            if files_under(&target) == files && files.iter().all(|f| same_content(&from.join(f), &target.join(f))) {
                return files.len();
            }
            continue;
        }
        return files
            .iter()
            .filter(|f| {
                let to = target.join(f);
                to.parent().is_some_and(|p| std::fs::create_dir_all(p).is_ok()) && move_file(&from.join(f), &to)
            })
            .count();
    }
    0
}

pub(super) fn folder_name(name: &str) -> String {
    let clean: String = name.chars().take(100).map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
    match clean.trim().trim_end_matches(['.', ' ']) {
        "" => "model".to_string(),
        name => name.to_string(),
    }
}

fn write_unique(dir: &Path, file_name: &str, data: &[u8]) -> bool {
    match unityfs::export::write_unique_file(dir, file_name, data) {
        Ok(written) => written.is_some(),
        Err(err) => {
            applog!("[catalog] write {}: {}", dir.join(file_name).display(), err);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{folder_name, place_model};

    #[test]
    fn a_model_folder_is_reused_only_for_the_same_files() {
        let dir = tempfile::tempdir().unwrap();
        let export = |data: &str| {
            let from = dir.path().join(".export").join("model");
            std::fs::create_dir_all(from.join("sub")).unwrap();
            std::fs::write(from.join("texture_00.png"), data).unwrap();
            std::fs::write(from.join("sub/a.json"), "x").unwrap();
            place_model(&from, dir.path(), "fox")
        };
        assert_eq!([export("one"), export("one"), export("two"), export("two")], [2; 4]);
        let read = |f: &str| std::fs::read_to_string(dir.path().join(f)).unwrap();
        assert_eq!([read("fox/texture_00.png"), read("fox (2)/texture_00.png"), read("fox (2)/sub/a.json")], ["one", "two", "x"]);
        assert!(!dir.path().join("fox (3)").exists());
    }

    #[test]
    fn folder_names_are_valid() {
        assert_eq!(["a/b:c", "fox. ", "...", "ねこ 1"].map(folder_name), ["a_b_c", "fox", "model", "ねこ 1"]);
    }
}

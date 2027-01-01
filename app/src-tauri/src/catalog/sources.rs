use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri::ipc::Channel;
use unspiv_core::env::clip_store::ClipStore;
use unspiv_core::export::{export_folder, folder_name};
use unspiv_core::export::list::{ExportFiles, ExportItem, ExportSource};
use unspiv_core::export::stage::StagePlan;
use unspiv_core::files::move_file;
use unspiv_core::unity::{KIND_MODEL3D, detect};

use crate::error::CommandError;
use super::{CatalogState, SHARE_DIR, Workspace, clip_file_name, is_clip_only, is_listed, link_shapes_of};
use super::copy::{CopyMeter, copy_files, prune_empty_dirs, write_clips, write_copy};
use super::export::{ExportJob, ExportProgress};
use super::unreal::joined_sequences;

fn clips_file_name(r: &unspiv_core::FileRecord) -> String {
    let stem = unspiv_core::naming::stem(r.file_name());
    if unspiv_core::naming::is_hash_only(r.file_name()) {
        format!("{}_AnimationClip__{stem}.bundle", unityfs::sanitized_base_name(&clip_file_name(r)))
    } else {
        format!("{stem}_AnimationClip.bundle")
    }
}

fn model_sources(ws: &Workspace, ids: &[String], extra: &[String]) -> Result<ExportFiles, String> {
    let entries = ids.iter().map(|id| ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))).collect::<Result<Vec<_>, _>>()?;
    let first = entries.first().ok_or("no entry")?;
    let index = &ws.graph.index;
    let mut records: Vec<usize> = entries.iter().flat_map(|e| e.closure(&ws.graph).0).collect();
    let in_closure: HashSet<usize> = records.iter().copied().collect();
    let extra: HashSet<&str> = extra.iter().map(String::as_str).collect();
    let mut mixed = Vec::new();
    for (i, r) in index.records.iter().enumerate() {
        if in_closure.contains(&i) || !is_listed(index, r, &extra) {
            continue;
        }
        if r.engine != "unity" {
            records.push(i);
            records.extend(joined_sequences(&ws.graph, i));
        } else if r.has_type("AnimationClip") {
            if is_clip_only(r) { &mut records } else { &mut mixed }.push(i);
        }
    }
    let mut seen = HashSet::new();
    records.retain(|&i| seen.insert(i));
    let mut files = ExportFiles::default();
    files.add_records(ws, first, records, false);
    for r in mixed.into_iter().map(|i| &index.records[i]) {
        files.push(index.abs_path(r), ExportSource::UnityClips(clips_file_name(r)));
    }
    Ok(files)
}

#[derive(Serialize)]
pub struct CopyResult {
    copied: usize,
}

#[tauri::command]
pub async fn catalog_copy_entry(app: AppHandle, id: String, extra: Vec<String>, dest: String, share: Option<bool>, on_progress: Channel<u32>) -> Result<CopyResult, CommandError> {
    let meter = CopyMeter::new(on_progress);
    link_shapes_of(&app, vec![id.clone()]).await?;
    let (root, files) = {
        let state = app.state::<CatalogState>();
        let guard = state.workspace.lock().unwrap();
        let ws = guard.as_ref().ok_or("no workspace")?;
        (ws.graph.index.root.clone(), model_sources(ws, std::slice::from_ref(&id), &extra)?)
    };
    let dest = PathBuf::from(dest);
    crate::activity::spawn_blocking(move || CopyResult { copied: copy_files(&root, &files, &dest, share.unwrap_or(false), &meter) })
        .await
        .map_err(|e| e.to_string().into())
}

struct SourceModel {
    name: String,
    ids: Vec<String>,
}

#[derive(Default)]
struct SourcePlan {
    root: PathBuf,
    models: Vec<SourceModel>,
    files: ExportFiles,
    plans: Vec<(&'static str, String, StagePlan)>,
    store: Option<Arc<ClipStore>>,
    entries: usize,
}

impl SourcePlan {
    fn new(ws: &Workspace, ids: &[String]) -> Self {
        let index = &ws.graph.index;
        let mut plan = Self { root: index.root.clone(), store: Some(ws.clips.clone()), ..Default::default() };
        let mut models: Vec<(usize, Vec<Cow<'_, unspiv_core::CatalogEntry>>)> = Vec::new();
        let mut model_of: HashMap<usize, usize> = HashMap::new();
        for e in ids.iter().filter_map(|id| ws.entry(id)) {
            plan.entries += 1;
            if e.kind == KIND_MODEL3D {
                let at = *model_of.entry(e.root).or_insert_with(|| {
                    models.push((e.root, Vec::new()));
                    models.len() - 1
                });
                models[at].1.push(e);
                continue;
            }
            let root = &index.records[e.root];
            let is_unreal = e.engine == unspiv_core::unreal::ENGINE_ID;
            plan.files.folder = if e.unlisted { "monobehaviour" } else { export_folder(&e, root) };
            if !is_unreal && matches!(e.kind.as_str(), detect::KIND_SPINE | detect::KIND_LIVE2D) {
                plan.plans.push((plan.files.folder, e.name.clone(), StagePlan::new(ws, &e, false)));
                continue;
            }
            let mut records = e.files_to_open(&ws.graph).0;
            if e.unlisted || (is_unreal && e.kind == detect::KIND_ASSETS) {
                records = vec![e.root];
            } else if e.kind == detect::KIND_UGUI {
                ws.add_group_siblings(&e, &mut records);
            } else if let Some(o) = e.object.as_ref().filter(|_| e.prefab().is_none())
                && o.class_id != 213
            {
                records = vec![e.root];
            }
            plan.files.add_records(ws, &e, records, false);
        }
        let mut taken = HashSet::from([SHARE_DIR.to_string()]);
        for (root, entries) in models {
            let is_one = entries.iter().all(|e| e.name == entries[0].name);
            let name = if is_one { folder_name(&entries[0].name) } else { folder_name(unspiv_core::naming::stem(index.records[root].file_name())) };
            plan.models.push(SourceModel { name: unused_name(&name, &mut taken), ids: entries.iter().map(|e| e.id.clone()).collect() });
        }
        plan
    }
}

fn unused_name(name: &str, taken: &mut HashSet<String>) -> String {
    std::iter::once(name.to_string()).chain((2..).map(|n| format!("{} ({})", name, n))).find(|n| taken.insert(n.to_lowercase())).unwrap_or_default()
}

struct SourceCopier<'a> {
    root: &'a Path,
    shared: Option<PathBuf>,
    placed: Mutex<HashMap<PathBuf, (PathBuf, PathBuf)>>,
}

impl<'a> SourceCopier<'a> {
    fn new(root: &'a Path, shared: Option<PathBuf>) -> Self {
        Self { root, shared, placed: Mutex::default() }
    }

    fn reuse(&self, source: &Path, rel: &Path) -> bool {
        let Some(shared) = &self.shared else { return false };
        let mut placed = self.placed.lock().unwrap();
        let Some((_, at)) = placed.get_mut(rel).filter(|(from, _)| from == source) else { return false };
        if at == shared {
            return true;
        }
        let (from, to) = (at.join(rel), shared.join(rel));
        if let Some(parent) = to.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if !move_file(&from, &to) {
            return false;
        }
        prune_empty_dirs(&from, at);
        *at = shared.clone();
        true
    }

    fn copy(&self, item: &ExportItem, dest: &Path) -> Option<bool> {
        let (from, rel) = (&item.path, item.place_in(self.root));
        if self.reuse(from, &rel) {
            return Some(true);
        }
        if matches!(item.source, ExportSource::UnityClips(_)) {
            if !write_clips(from, dest, &rel, None) {
                return None;
            }
        } else if !write_copy(from, &dest.join(&rel)) {
            return Some(false);
        }
        self.placed.lock().unwrap().entry(rel).or_insert_with(|| (from.clone(), dest.to_path_buf()));
        Some(true)
    }

    fn copy_all(&self, files: &ExportFiles, dest: &Path, cancel: &AtomicBool, report: &(dyn Fn(usize, usize) + Sync)) -> (usize, usize) {
        let mut in_order: Vec<&ExportItem> = files.list.iter().collect();
        in_order.sort_by(|a, b| a.path.cmp(&b.path));
        let (done, written, failed) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicUsize::new(0));
        in_order.into_iter().par_bridge().filter(|_| !cancel.load(Ordering::Relaxed)).for_each(|item| {
            match self.copy(item, &dest.join(item.folder)) {
                Some(true) => written.fetch_add(1, Ordering::Relaxed),
                Some(false) => failed.fetch_add(1, Ordering::Relaxed),
                None => 0,
            };
            report(done.fetch_add(1, Ordering::Relaxed) + 1, files.list.len());
        });
        (written.into_inner(), failed.into_inner())
    }
}

#[derive(Serialize)]
pub struct SourceExportResult {
    written: usize,
    failed: usize,
}

fn copy_model(state: &CatalogState, plan: &SourcePlan, model: &SourceModel, with_shared: bool, copier: &SourceCopier, dest: &Path, cancel: &AtomicBool) -> Result<usize, String> {
    let mut extra = Vec::new();
    for id in &model.ids {
        extra.extend(crate::model3d::source_clips(state, id, with_shared, &|| !cancel.load(Ordering::Relaxed))?);
    }
    if cancel.load(Ordering::Relaxed) {
        return Ok(0);
    }
    let files = {
        let guard = state.workspace.lock().unwrap();
        let ws = guard.as_ref().filter(|ws| plan.store.as_ref().is_some_and(|s| Arc::ptr_eq(s, &ws.clips))).ok_or("another folder was opened")?;
        model_sources(ws, &model.ids, &extra)?
    };
    let dest = dest.join(&model.name);
    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    match copier.copy_all(&files, &dest, cancel, &|_, _| {}) {
        (written, 0) => Ok(written),
        (_, failed) => Err(format!("{} files were not copied", failed)),
    }
}

#[tauri::command]
pub async fn catalog_export_sources(
    app: AppHandle,
    ids: Vec<String>,
    dest: String,
    shared_clips: bool,
    share: bool,
    job: Option<String>,
    on_progress: Channel<ExportProgress>,
) -> Result<SourceExportResult, CommandError> {
    let job = ExportJob::start(job);
    crate::activity::spawn_blocking(move || {
        let t = Instant::now();
        let state = app.state::<CatalogState>();
        let cancel = &*job.cancel;
        let mut plan = {
            let guard = state.workspace.lock().unwrap();
            SourcePlan::new(guard.as_ref().ok_or("no workspace")?, &ids)
        };
        let total = plan.entries;
        let send = |done: usize| {
            let _ = on_progress.send(ExportProgress { done, total });
        };
        send(0);
        let found: Vec<(&'static str, Vec<PathBuf>)> = std::mem::take(&mut plan.plans)
            .par_iter()
            .filter(|_| !cancel.load(Ordering::Relaxed))
            .map(|(folder, name, stage)| {
                eprintln!("[catalog] sources of {}", name);
                (*folder, stage.sources())
            })
            .collect();
        for (folder, paths) in found {
            plan.files.folder = folder;
            paths.into_iter().for_each(|path| {
                plan.files.push(path, ExportSource::Unity);
            });
        }
        let dest = PathBuf::from(dest);
        let flat = total - plan.models.iter().map(|m| m.ids.len()).sum::<usize>();
        let (mut written, mut failed) = SourceCopier::new(&plan.root, None).copy_all(&plan.files, &dest, cancel, &|done, files| send(flat * done / files.max(1)));
        let models = dest.join(detect::KIND_MODEL3D);
        let copier = SourceCopier::new(&plan.root, share.then(|| models.join(SHARE_DIR)));
        let mut done = flat;
        for model in &plan.models {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            match copy_model(&state, &plan, model, shared_clips, &copier, &models, cancel) {
                Ok(n) => written += n,
                Err(err) => {
                    applog!("[catalog] sources of {}: {}", model.name, err);
                    failed += model.ids.len();
                }
            }
            done += model.ids.len();
            send(done);
        }
        if let Some(store) = &plan.store {
            store.save();
        }
        eprintln!("[catalog] sources: {} files of {} items in {} ms", written, total, t.elapsed().as_millis());
        Ok(SourceExportResult { written, failed })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::path::Path;

    use super::{SourceCopier, unused_name};
    use super::super::copy::tests::put;
    use unspiv_core::export::list::{ExportFiles, ExportSource};

    fn copy_sources(copier: &SourceCopier, src: &Path, names: &[&str], dest: &Path) -> (usize, usize) {
        let mut files = ExportFiles::default();
        names.iter().for_each(|name| {
            files.push(src.join(name), ExportSource::Unity);
        });
        copier.copy_all(&files, dest, &false.into(), &|_, _| {})
    }

    #[test]
    fn a_batch_keeps_one_copy_of_files_used_by_several_models() {
        let (root, src) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let (root, src) = (root.path(), src.path());
        ["d/common", "d/a", "d/b"].iter().for_each(|name| put(&src.join(name), name.as_bytes()));
        let copier = SourceCopier::new(src, Some(root.join("_shared")));
        assert_eq!(copy_sources(&copier, src, &["d/common", "d/a"], &root.join("A")), (2, 0));
        assert!(root.join("A/d/common").is_file());
        assert_eq!(copy_sources(&copier, src, &["d/common", "d/b"], &root.join("B")), (2, 0));
        assert_eq!(copy_sources(&copier, src, &["d/common", "d/missing"], &root.join("C")), (1, 1));
        assert_eq!(std::fs::read(root.join("_shared/d/common")).unwrap(), b"d/common");
        assert!(["A", "B", "C"].iter().all(|model| !root.join(model).join("d/common").exists()));
        assert!(root.join("A/d/a").is_file() && root.join("B/d/b").is_file());
    }

    #[test]
    fn a_batch_without_sharing_gives_every_model_its_own_copy() {
        let (root, src) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        put(&src.path().join("x"), b"x");
        let copier = SourceCopier::new(src.path(), None);
        ["A", "B"].iter().for_each(|model| assert_eq!(copy_sources(&copier, src.path(), &["x"], &root.path().join(model)), (1, 0)));
        assert!(["A/x", "B/x"].iter().all(|file| root.path().join(file).is_file()));
    }

    #[test]
    fn model_folders_never_share_a_name() {
        let mut taken = HashSet::from(["_shared".to_string()]);
        assert_eq!(["Fox", "fox", "_shared"].map(|name| unused_name(name, &mut taken)), ["Fox", "fox (2)", "_shared (2)"]);
    }
}

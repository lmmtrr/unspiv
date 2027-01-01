use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager};
use unspiv_core::{Catalog, DepGraph, Listing, ScanOptions, ScanOutput, Scanner, is_scannable_file, scan_files, scan_paths_listed};
use unspiv_core::env::clip_store::ClipStore;
use unspiv_core::scan::{ListedFile, PackedSource, scan_packed};
use unspiv_core::unity::{AssetFileDetector, Model2dDetector, Model3dDetector, UnityScanner, detect, is_builtin_key};
use unspiv_core::unreal::{UnrealModelDetector, UnrealScanner, UnrealSpineDetector};
use unspiv_core::unreal::variants::hide_pieces;

use crate::drop::DropProgress;
use crate::error::CommandError;
use crate::unreal_pak::{Containers, Mounted};
use super::{CatalogState, Workspace, is_animation_file, is_share_name, replace_pak_dir, slash};
use super::stage::remove_stage_dirs;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryView {
    id: String,
    name: String,
    kind: String,
    engine: String,
    folder: u32,
    file_count: usize,
    missing_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    media: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    sub_asset: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    scene: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    variants: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    variant: Option<usize>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    beside_model: bool,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanStats {
    files: usize,
    scanned: usize,
    cached: usize,
    errors: usize,
    key_errors: usize,
    millis: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    root: String,
    folders: Vec<String>,
    entries: Vec<EntryView>,
    stats: ScanStats,
}

impl OpenResult {
    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

const MOUNT_SHARE: f64 = 0.2;

const LIST_SHARE: f64 = 0.08;

const SCAN_END: f64 = 0.95;

fn loose_scan_end(loose: usize, packed: usize) -> f64 {
    LIST_SHARE + (SCAN_END - LIST_SHARE) * loose as f64 / (loose + packed).max(1) as f64
}

pub(crate) struct CatalogScan {
    pub(crate) result: OpenResult,
    pub(crate) records: Vec<PathBuf>,
    pub(crate) cri: Vec<(PathBuf, String)>,
    pub(crate) consumed: Vec<String>,
    pub(crate) packed: Vec<ListedFile>,
    pub(crate) pack_error: Option<CommandError>,
    pub(crate) opened: Option<OpenedWorkspace>,
}

pub(crate) struct OpenedWorkspace {
    workspace: Workspace,
    pak_dir: Option<PathBuf>,
}

impl OpenedWorkspace {
    pub(crate) fn commit(self, app: &AppHandle, is_refresh: bool) {
        app.state::<crate::assets::AssetsState>().clear_recent();
        let state = app.state::<CatalogState>();
        state.branching.lock().unwrap().clear();
        let old = state.workspace.lock().unwrap().replace(self.workspace);
        std::thread::spawn(move || drop(old));
        let evicted = state.staged.lock().unwrap().clear();
        if is_refresh {
            state.retired.lock().unwrap().extend(evicted);
        } else {
            remove_stage_dirs(app, evicted);
            remove_stage_dirs(app, std::mem::take(&mut *state.retired.lock().unwrap()));
        }
        replace_pak_dir(app, self.pak_dir);
    }

    pub(crate) fn discard(self) {
        std::thread::spawn(move || {
            self.pak_dir.iter().for_each(|dir| discard_pak_dir(dir));
            drop(self.workspace);
        });
    }
}

fn discard_pak_dir(dir: &Path) {
    crate::unreal_pak::forget(dir);
    let _ = std::fs::remove_dir_all(dir);
}

pub(crate) fn open_blocking(app: &AppHandle, input: Vec<String>, listing: &Listing, progress: &DropProgress) -> Result<CatalogScan, CommandError> {
    let cache_dir = crate::storage::index_dir(app).ok();
    progress.span(0.0, MOUNT_SHARE);
    let Containers { rest: paths, mut mounted, consumed, error: pack_error } = crate::unreal_pak::mount_dropped(app, input, listing, progress)?;
    progress.span(if mounted.is_some() { MOUNT_SHARE } else { 0.0 }, 1.0);
    let instance_dir = app.state::<crate::temp::AppState>().instance_dir.clone();
    let cache_dir = cache_dir.filter(|_| !paths.iter().any(|p| Path::new(p).starts_with(&instance_dir)));
    let built = build_workspace(&paths, mounted.as_ref(), cache_dir.clone(), listing, progress);
    let pak_dir = mounted.as_ref().map(|m| m.dir.clone());
    let packed = mounted.as_mut().map(|m| std::mem::take(&mut m.files)).unwrap_or_default();
    if let (Err(_), Some(dir)) = (&built, &pak_dir) {
        discard_pak_dir(dir);
    }
    if let Some(dir) = &cache_dir {
        crate::storage::prune_dir_lru(dir, crate::storage::INDEX_MAX_BYTES);
    }
    if progress.cancelled() {
        if let Ok(Some((workspace, _))) = built {
            OpenedWorkspace { workspace, pak_dir }.discard();
        }
        return Err(CommandError::new(CommandError::CANCELLED, "cancelled"));
    }
    let Some((ws, stats)) = built? else {
        return Ok(CatalogScan { result: OpenResult { root: String::new(), folders: Vec::new(), entries: Vec::new(), stats: ScanStats::default() }, records: Vec::new(), cri: Vec::new(), consumed, packed, pack_error, opened: None });
    };
    eprintln!(
        "[catalog] {} entries, {} files ({} scanned, {} cached, {} errors) in {} ms",
        ws.catalog.entries.len(),
        stats.files,
        stats.scanned,
        stats.cached,
        stats.errors,
        stats.millis
    );
    let root = slash(&ws.graph.index.root.to_string_lossy());
    let mut folders = FolderTable::default();
    let entries = ws.catalog.entries.iter().filter(|e| !detect::is_hidden(e)).map(|e| entry_view(&ws.graph, e, &mut folders)).collect();
    let folders = folders.names;
    let records = ws.graph.index.records.iter().map(|r| ws.graph.index.abs_path(r)).collect();
    let index = &ws.graph.index;
    let cri = index.ignored.iter().filter_map(|f| Some((index.root.join(&f.path), f.cri.clone()?))).collect();
    progress.stage(0.55, 0.55);
    let opened = Some(OpenedWorkspace { workspace: ws, pak_dir });
    Ok(CatalogScan { result: OpenResult { root, folders, entries, stats }, records, cri, consumed, packed, pack_error, opened })
}

pub(crate) fn differs_from_opened(app: &AppHandle, dir: &Path, files: &[ListedFile]) -> bool {
    let state = app.state::<CatalogState>();
    let guard = state.workspace.lock().unwrap();
    guard.as_ref().is_some_and(|ws| Some(&ws.graph.index.root) == canonical(dir).as_ref() && unspiv_core::scan::differs_from(&ws.graph.index, dir, files))
}

#[derive(Serialize)]
pub struct CompareResult {
    added: Vec<String>,
    changed: Vec<String>,
    removed: Vec<String>,
}

#[tauri::command]
pub async fn catalog_compare(app: AppHandle, base: String) -> Result<CompareResult, CommandError> {
    let cache_dir = crate::storage::index_dir(&app).ok();
    crate::activity::spawn_blocking(move || -> Result<CompareResult, String> {
        let (unity, unreal) = (UnityScanner, UnrealScanner);
        let scanners: [&dyn Scanner; 2] = [&unreal, &unity];
        let out = unspiv_core::scan_paths(&[PathBuf::from(&base)], &scanners, &ScanOptions { cache_dir, jobs: 0, cancel: None }, &|_, _| {});
        let base_graph = DepGraph::build(out.index, is_builtin_key);
        let mut base_catalog = Catalog::build(&base_graph, &[&Model3dDetector, &Model2dDetector, &UnrealModelDetector, &UnrealSpineDetector, &AssetFileDetector]);
        hide_pieces(&mut base_catalog.entries, |_| false);
        detect::hide_other_models(&mut base_catalog.entries, |_| false);
        base_catalog.entries.retain(|e| !detect::is_hidden(e));
        let state = app.state::<CatalogState>();
        let guard = state.workspace.lock().unwrap();
        let ws = guard.as_ref().ok_or("no workspace")?;
        let diff = unspiv_core::diff::diff_indexes(&ws.graph.index, &base_graph.index);
        let changes = unspiv_core::diff::entry_changes(&ws.graph, &ws.catalog, &diff);
        let pick = |c: unspiv_core::diff::Change| ws.catalog.entries.iter().zip(&changes).filter(|(e, x)| **x == c && !detect::is_hidden(e)).map(|(e, _)| e.id.clone()).collect();
        let removed = unspiv_core::diff::removed_entries(&base_graph, &base_catalog, &diff).into_iter().map(str::to_string).collect();
        Ok(CompareResult { added: pick(unspiv_core::diff::Change::Added), changed: pick(unspiv_core::diff::Change::Changed), removed })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(CommandError::from)
}

fn build_workspace(paths: &[String], mounted: Option<&Mounted>, cache_dir: Option<PathBuf>, listing: &Listing, progress: &DropProgress) -> Result<Option<(Workspace, ScanStats)>, String> {
    let t = Instant::now();
    let (unity, unreal) = (UnityScanner, UnrealScanner);
    let scanners: [&dyn Scanner; 2] = [&unreal, &unity];
    let paths: Vec<PathBuf> = paths.iter().map(PathBuf::from).filter(|p| !p.is_file() || is_scannable_file(p, &scanners)).collect();
    if paths.is_empty() && mounted.is_none() {
        return Ok(None);
    }
    progress.stage(0.0, LIST_SHARE);
    let files_only = paths.iter().all(|p| p.is_file());
    let shares = if files_only { Vec::new() } else { sibling_share_dirs(&paths) };
    let (mut out, mut scan_end) = if files_only {
        (scan_files(&paths, &scanners), LIST_SHARE)
    } else {
        let scan_targets: Vec<PathBuf> = paths.iter().chain(&shares).cloned().collect();
        let packed_count = mounted.map_or(0, |m| m.packages.len());
        let loose_end = OnceLock::new();
        let out = scan_paths_listed(&scan_targets, &scanners, &ScanOptions { cache_dir: cache_dir.clone(), jobs: rayon::current_num_threads(), cancel: Some(progress.cancel_flag()) }, listing, &|done, total| {
            loose_end.get_or_init(|| {
                let end = loose_scan_end(total, packed_count);
                progress.stage(LIST_SHARE, end);
                end
            });
            progress.report(done, total);
        });
        (out, loose_end.into_inner().unwrap_or(LIST_SHARE))
    };
    let mut paths = paths;
    if let Some(m) = mounted {
        progress.stage(scan_end, SCAN_END);
        let read = |rel: &str| unrealfs::lazy::read_header(&m.dir.join(rel));
        let cancel = progress.cancel_flag();
        let source = PackedSource { root: &m.dir, stamp: m.stamp, files: &m.packages, read: &read, cancel: Some(&cancel) };
        let packed = scan_packed(&source, &UnrealScanner, cache_dir.as_deref(), &|done, total| progress.report(done, total));
        scan_end = if packed.scanned > 0 { SCAN_END } else { scan_end };
        out = out.merge(packed);
        paths.push(m.dir.clone());
    }
    if progress.cancelled() {
        return Err(CommandError::CANCELLED.to_string());
    }
    progress.rest_from(scan_end);
    let (graph, mut catalog, stats) = build_catalog(out, &paths, &shares, progress);
    if files_only && mounted.is_none() {
        detect::merge_models(&graph, &mut catalog.entries);
    } else {
        for dir in paths.iter().filter(|p| p.is_dir()).filter_map(|p| canonical(p)) {
            detect::merge_folder_models(&graph, &mut catalog.entries, &dir);
        }
    }
    let dropped_files: HashSet<PathBuf> = paths.iter().filter(|p| p.is_file()).filter_map(|p| canonical(p)).collect();
    detect::hide_other_models(&mut catalog.entries, |e| dropped_files.contains(&graph.index.abs_path(&graph.index.records[e.root])));
    progress.stage(0.45, 0.45);
    disambiguate(&graph, &mut catalog);
    let stats = ScanStats { millis: t.elapsed().as_millis() as u64, ..stats };
    let index_file = cache_dir.filter(|_| mounted.is_none() && paths.iter().all(|p| p.is_dir())).map(|dir| unspiv_core::index::cache_file_in(&dir, &graph.index.root));
    let clips = Arc::new(ClipStore::new(&graph.index, index_file));
    let by_id = catalog.entries.iter().enumerate().map(|(i, e)| (e.id.clone(), i)).collect();
    let has_unreal = graph.index.records.iter().any(|r| r.engine == unspiv_core::unreal::ENGINE_ID);
    let packed_mappings = mounted.and_then(|m| unrealfs::find_mappings(&m.dir, 0));
    let mappings = if has_unreal { packed_mappings.or_else(|| unrealfs::find_mappings(&graph.index.root, 3)) } else { None };
    let loose = loose_records(&graph, &catalog, &paths);
    let dropped = paths.iter().filter_map(|p| canonical(p)).collect();
    Ok(Some((Workspace { graph, catalog, by_id, clips, names: OnceLock::new(), mappings, groups: OnceLock::new(), flat_models: OnceLock::new(), loose, dropped, shaped: HashSet::new() }, stats)))
}

fn loose_records(graph: &DepGraph, catalog: &Catalog, paths: &[PathBuf]) -> Vec<usize> {
    let dropped: HashSet<PathBuf> = paths.iter().filter(|p| p.is_file()).filter_map(|p| canonical(p)).collect();
    if dropped.is_empty() {
        return Vec::new();
    }
    let reached: HashSet<usize> =
        catalog.entries.iter().filter(|e| e.kind != detect::KIND_ASSETS).flat_map(|e| e.closure(graph).0).collect();
    (0..graph.index.records.len())
        .filter(|i| dropped.contains(&graph.index.abs_path(&graph.index.records[*i])))
        .filter(|i| !reached.contains(i) && graph.index.records[*i].error.is_none() && !is_animation_file(&graph.index.records[*i]))
        .collect()
}

fn build_catalog(out: ScanOutput, paths: &[PathBuf], shares: &[PathBuf], progress: &DropProgress) -> (DepGraph, Catalog, ScanStats) {
    let errors = out.index.records.iter().filter(|r| r.error.is_some()).count();
    let key_errors = out.index.records.iter().filter(|r| r.error.as_deref().is_some_and(unityfs::unitycn::is_key_error)).count();
    let (files, scanned, cached) = (out.index.records.len(), out.scanned, out.reused);
    progress.stage(0.0, 0.0);
    let mut graph = DepGraph::build(out.index, is_builtin_key);
    unspiv_core::unity::links::link_missing(&mut graph);
    progress.stage(0.3, 0.3);
    let mut catalog = Catalog::build(&graph, &[&Model3dDetector, &Model2dDetector, &UnrealModelDetector, &UnrealSpineDetector, &AssetFileDetector]);
    if !shares.is_empty() {
        catalog
            .entries
            .retain(|e| !shares.iter().any(|s| graph.index.abs_path(&graph.index.records[e.root]).starts_with(s)));
    }
    let dropped_files: Vec<PathBuf> = paths.iter().filter(|p| p.is_file()).filter_map(|p| canonical(p)).collect();
    hide_pieces(&mut catalog.entries, |e| dropped_files.contains(&graph.index.abs_path(&graph.index.records[e.root])));
    if !dropped_files.is_empty() {
        let dropped_dirs: Vec<PathBuf> = paths.iter().filter(|p| p.is_dir()).filter_map(|p| canonical(p)).collect();
        let is_dropped = |i: usize| dropped_files.contains(&graph.index.abs_path(&graph.index.records[i]));
        let in_dirs = |i: usize| {
            let abs = graph.index.abs_path(&graph.index.records[i]);
            dropped_dirs.iter().any(|d| abs.starts_with(d))
        };
        let file_hit = catalog.entries.iter().any(|e| is_dropped(e.root));
        catalog.entries = catalog
            .entries
            .par_iter()
            .filter(|e| in_dirs(e.root) || if file_hit { is_dropped(e.root) } else { e.closure(&graph).0.into_iter().any(is_dropped) })
            .cloned()
            .collect();
    }
    (graph, catalog, ScanStats { files, scanned, cached, errors, key_errors, millis: 0 })
}

fn canonical(p: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(p).ok().map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\")))
}

fn sibling_share_dirs(paths: &[PathBuf]) -> Vec<PathBuf> {
    let dropped: Vec<PathBuf> = paths.iter().filter_map(|p| canonical(p)).collect();
    let mut out: Vec<PathBuf> = Vec::new();
    for p in &dropped {
        let dir = if p.is_file() { p.parent() } else { Some(p.as_path()) };
        let Some(dir) = dir else { continue };
        let Some(parent) = dir.parent() else { continue };
        let Ok(entries) = std::fs::read_dir(parent) else { continue };
        for entry in entries.flatten() {
            let share = parent.join(entry.file_name());
            if is_share_name(&entry.file_name().to_string_lossy())
                && share.is_dir()
                && share != dir
                && !dropped.iter().any(|d| share.starts_with(d))
                && !out.contains(&share)
            {
                out.push(share);
            }
        }
    }
    out
}

fn disambiguate(graph: &DepGraph, catalog: &mut Catalog) {
    let keys: Vec<(String, String, i32)> =
        catalog.entries.par_iter().map(|e| (folder_of(graph, e.root), e.name.clone(), e.object.as_ref().map_or(-1, |o| o.class_id))).collect();
    let mut count: HashMap<&(String, String, i32), usize> = HashMap::new();
    for k in &keys {
        *count.entry(k).or_default() += 1;
    }
    for (e, k) in catalog.entries.iter_mut().zip(&keys) {
        if count[k] > 1 {
            let file = graph.index.records[e.root].file_name();
            let tag = unspiv_core::naming::hash32(file).map(|h| h[..8].to_string()).unwrap_or_else(|| file.to_string());
            e.name = format!("{} ({})", e.name, tag);
        }
    }
}

fn folder_of(graph: &DepGraph, i: usize) -> String {
    let abs = slash(&graph.index.abs_path(&graph.index.records[i]).to_string_lossy());
    match abs.rfind('/') {
        Some(p) => abs[..=p].to_string(),
        None => abs,
    }
}

#[derive(Default)]
struct FolderTable {
    names: Vec<String>,
    ids: HashMap<String, u32>,
}

impl FolderTable {
    fn id(&mut self, rel_path: &str) -> u32 {
        let dir = if Path::new(rel_path).is_absolute() { "" } else { rel_path.rfind('/').map_or("", |p| &rel_path[..=p]) };
        if let Some(&id) = self.ids.get(dir) {
            return id;
        }
        let id = self.names.len() as u32;
        self.names.push(dir.to_string());
        self.ids.insert(dir.to_string(), id);
        id
    }
}

fn entry_view(graph: &DepGraph, e: &unspiv_core::CatalogEntry, folders: &mut FolderTable) -> EntryView {
    EntryView {
        id: e.id.clone(),
        name: e.name.clone(),
        kind: e.kind.clone(),
        engine: e.engine.clone(),
        folder: folders.id(&graph.index.records[e.root].path),
        file_count: e.file_count,
        missing_count: e.missing_count,
        category: e.category.clone(),
        media: (e.kind == unspiv_core::unity::detect::KIND_ASSETS)
            .then(|| detect::entry_media(e, &graph.index.records[e.root]).to_string()),
        sub_asset: e.object.is_some() && e.prefab().is_none(),
        scene: e.scene.clone(),
        variants: e.variants.iter().map(|v| v.name.clone()).collect(),
        variant: e.default_variant(),
        beside_model: e.beside_model,
    }
}

#[tauri::command]
pub fn startup_paths(app: AppHandle) -> Vec<String> {
    let paths: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
    crate::storage::allow_asset_paths(&app, &paths);
    paths
}

#[cfg(test)]
mod tests {
    use super::{LIST_SHARE, SCAN_END, loose_scan_end};

    #[test]
    fn loose_files_leave_scan_progress_to_packed_ones() {
        assert!((loose_scan_end(10, 0) - SCAN_END).abs() < 1e-9);
        assert_eq!(loose_scan_end(0, 10), LIST_SHARE);
        assert!(loose_scan_end(1, 99) < LIST_SHARE + 0.01);
    }
}

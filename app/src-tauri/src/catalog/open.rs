use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use unspiv_core::{Catalog, DepGraph, Listing, ScanOptions, Scanner, is_scannable_file, scan_files, scan_paths_listed};
use unspiv_core::scan::{ListedFile, PackedSource, scan_packed};
use unspiv_core::unity::{AssetFileDetector, Model2dDetector, Model3dDetector, UnityScanner, detect, is_builtin_key};
use unspiv_core::unreal::{UnrealModelDetector, UnrealScanner, UnrealSpineDetector};
use unspiv_core::unreal::variants::hide_pieces;
use unspiv_core::workspace::{BuildOptions, Workspace, canonical, sibling_share_dirs, slash};

use crate::drop::DropProgress;
use crate::error::CommandError;
use crate::unreal_pak::{Containers, Mounted};
use super::{CatalogState, replace_pak_dir};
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
    let entries = ws.listed().map(|e| entry_view(&ws.graph, e, &mut folders)).collect();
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
    let options = BuildOptions {
        files_only: files_only && mounted.is_none(),
        index_dir: cache_dir.filter(|_| mounted.is_none() && paths.iter().all(|p| p.is_dir())),
        packed_dir: mounted.map(|m| m.dir.as_path()),
    };
    let (workspace, stats) = Workspace::build(out, &paths, &shares, options, &|at| progress.stage(at, at));
    let stats = ScanStats { files: stats.files, scanned: stats.scanned, cached: stats.cached, errors: stats.errors, key_errors: stats.key_errors, millis: t.elapsed().as_millis() as u64 };
    Ok(Some((workspace, stats)))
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

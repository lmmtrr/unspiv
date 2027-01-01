mod clips;
mod copy;
pub(crate) mod export;
pub(crate) mod glb;
pub(crate) mod open;
pub(crate) mod sources;
pub(crate) mod stage;
mod unreal;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Manager};
use unspiv_core::env::clip_store::ClipStore;
use unspiv_core::unity::links::KnownShapes;
use unspiv_core::workspace::{ClipNames, SHARE_DIR, Selection, Workspace, clip_file_name, is_clip_only, is_share_name, listed_mono_behaviours, parent_dir, slash};

pub(crate) use clips::{FolderClip, ModelBones, entry_folder_clips, is_folder_clip};
pub(crate) use open::{CatalogScan, OpenResult, differs_from_opened, open_blocking};
pub(crate) use unreal::{UnrealClip, entry_unreal_clips, load_unreal_env};
use stage::{StageResult, remove_stage_dirs};

#[derive(Default)]
pub struct CatalogState {
    workspace: Mutex<Option<Workspace>>,
    staged: Mutex<crate::stage_cache::StageCache<StageResult>>,
    retired: Mutex<Vec<StageResult>>,
    pak_dir: Mutex<Option<PathBuf>>,
    branching: Mutex<HashMap<PathBuf, bool>>,
}

fn replace_pak_dir(app: &AppHandle, dir: Option<PathBuf>) {
    let old = std::mem::replace(&mut *app.state::<CatalogState>().pak_dir.lock().unwrap(), dir);
    if let Some(old) = old {
        crate::unreal_pak::forget(&old);
        std::thread::spawn(move || {
            let _ = std::fs::remove_dir_all(old);
        });
    }
}

fn is_listed(index: &unspiv_core::Index, r: &unspiv_core::FileRecord, paths: &HashSet<&str>) -> bool {
    !paths.is_empty() && (paths.contains(r.path.as_str()) || paths.contains(slash(&index.abs_path(r).to_string_lossy()).as_str()))
}

fn link_shapes(state: &CatalogState, id: &str) {
    let mut known = KnownShapes::new();
    let mut opened: Option<Arc<ClipStore>> = None;
    loop {
        let request = {
            let mut guard = state.workspace.lock().unwrap();
            let Some(ws) = guard.as_mut() else { return };
            if !Arc::ptr_eq(opened.get_or_insert_with(|| ws.clips.clone()), &ws.clips) {
                return;
            }
            ws.link_known_shapes(id, &known)
        };
        let Some(request) = request else { return };
        let (mesh, files) = request.read();
        known.insert(mesh, files);
    }
}

pub async fn link_shapes_of(app: &AppHandle, ids: Vec<String>) -> Result<(), String> {
    let app = app.clone();
    let link = move || ids.iter().for_each(|id| link_shapes(&app.state::<CatalogState>(), id));
    crate::activity::spawn_blocking(link).await.map_err(|e| e.to_string())
}

pub fn entry_closure_split(
    state: &CatalogState,
    id: &str,
) -> Result<(Vec<PathBuf>, Vec<(String, String)>, Vec<String>, Vec<bool>), String> {
    link_shapes(state, id);
    let guard = state.workspace.lock().unwrap();
    let files = guard.as_ref().ok_or("no workspace")?.model_files(id)?;
    Ok((files.paths, files.clips, files.missing, files.parts))
}

pub fn entry_closure_open(state: &CatalogState, id: &str) -> Result<(Vec<PathBuf>, Vec<(String, String)>, Vec<String>, Vec<bool>), String> {
    let (mut model, clips, missing, mut part_flags) = entry_closure_split(state, id)?;
    let guard = state.workspace.lock().unwrap();
    let ws = guard.as_ref().ok_or("no workspace")?;
    let e = ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
    let index = &ws.graph.index;
    let has_controller = |f: &usize| ["AnimatorController", "AnimatorOverrideController"].iter().any(|t| index.records[*f].has_type(t));
    let controllers: HashMap<String, PathBuf> =
        e.files_to_open(&ws.graph).0.into_iter().filter(has_controller).map(|f| index.abs_path(&index.records[f])).map(|p| (slash(&p.to_string_lossy()), p)).collect();
    let (opened, deferred): (Vec<_>, Vec<_>) = clips.into_iter().partition(|(path, _)| controllers.contains_key(path));
    model.extend(opened.iter().map(|(path, _)| controllers[path].clone()));
    part_flags.resize(model.len(), false);
    Ok((model, deferred, missing, part_flags))
}

fn is_share_dir(dir: &str) -> bool {
    !dir.is_empty() && is_share_name(dir.rsplit('/').next().unwrap_or(dir))
}

pub fn reset(app: &AppHandle) {
    let state = app.state::<CatalogState>();
    state.branching.lock().unwrap().clear();
    *state.workspace.lock().unwrap() = None;
    let evicted = state.staged.lock().unwrap().clear();
    remove_stage_dirs(app, evicted);
    replace_pak_dir(app, None);
}

pub fn entry_closure_rel(state: &CatalogState, id: &str) -> Result<(Vec<(String, PathBuf)>, Vec<String>), String> {
    let guard = state.workspace.lock().unwrap();
    let ws = guard.as_ref().ok_or("no workspace")?;
    let e = ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
    let (files, missing) = e.closure(&ws.graph);
    let index = &ws.graph.index;
    let out = files.into_iter().map(|f| (index.records[f].path.clone(), index.abs_path(&index.records[f]))).collect();
    Ok((out, missing))
}

pub fn entry_selection(state: &CatalogState, id: &str) -> Selection {
    let guard = state.workspace.lock().unwrap();
    let Some(ws) = guard.as_ref() else { return Selection::All };
    let Some(e) = ws.entry(id) else { return Selection::All };
    match &e.object {
        Some(o) => Selection::One(o.clone()),
        None if e.unlisted => Selection::Unlisted(listed_mono_behaviours(&ws.graph.index.records[e.root])),
        None => Selection::All,
    }
}

pub fn entry_clip_sources(state: &CatalogState, id: &str) -> Vec<PathBuf> {
    let guard = state.workspace.lock().unwrap();
    let Some(ws) = guard.as_ref() else { return Vec::new() };
    let Some(e) = ws.entry(id) else { return Vec::new() };
    let index = &ws.graph.index;
    if !index.records[e.root].has_type("AnimationClip") {
        return Vec::new();
    }
    unspiv_core::unity::clip_name_sources(&ws.graph, e.root).into_iter().map(|s| index.abs_path(&index.records[s])).collect()
}

pub fn entry_engine(state: &CatalogState, id: &str) -> Option<String> {
    let guard = state.workspace.lock().unwrap();
    guard.as_ref()?.entry(id).map(|e| e.engine.clone())
}

pub fn workspace_mappings(state: &CatalogState) -> Option<PathBuf> {
    state.workspace.lock().unwrap().as_ref().and_then(|ws| ws.mappings.clone())
}

pub fn workspace_root(state: &CatalogState) -> Option<PathBuf> {
    state.workspace.lock().unwrap().as_ref().map(|ws| ws.graph.index.root.clone())
}

mod clips;
mod copy;
pub(crate) mod export;
mod export_list;
pub(crate) mod glb;
pub(crate) mod open;
pub(crate) mod sources;
pub(crate) mod stage;
mod unreal;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use rayon::prelude::*;
use tauri::{AppHandle, Manager};
use unspiv_core::{Catalog, DepGraph};
use unspiv_core::clip_owner::NameWords;
use unspiv_core::env::clip_store::ClipStore;
use unspiv_core::unity::{KIND_MODEL3D, detect};
use unspiv_core::unity::links::{KnownShapes, ShapeRequest};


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

const VARIANT_MARK: &str = "?variant=";

struct Workspace {
    graph: DepGraph,
    catalog: Catalog,
    by_id: HashMap<String, usize>,
    clips: Arc<ClipStore>,
    names: OnceLock<Arc<ClipNames>>,
    mappings: Option<PathBuf>,
    groups: OnceLock<HashMap<GroupKey, Vec<usize>>>,
    flat_models: OnceLock<HashMap<usize, usize>>,
    loose: Vec<usize>,
    dropped: Vec<PathBuf>,
    shaped: HashSet<usize>,
}

type GroupKey = (String, String, String);

struct ClipNames {
    words: NameWords,
    others: HashSet<String>,
    characters: Vec<String>,
}

fn is_listed(index: &unspiv_core::Index, r: &unspiv_core::FileRecord, paths: &HashSet<&str>) -> bool {
    !paths.is_empty() && (paths.contains(r.path.as_str()) || paths.contains(slash(&index.abs_path(r).to_string_lossy()).as_str()))
}

fn group_key_of(r: &unspiv_core::index::FileRecord) -> GroupKey {
    (r.engine.clone(), parent_dir(&r.path).to_string(), crate::scenes::get_model_group_key(Path::new(&r.path)))
}

impl Workspace {
    fn names(&self) -> Arc<ClipNames> {
        let build = || {
            let files = self.graph.index.records.iter().enumerate().filter(|(_, r)| r.engine == "unity");
            let words = NameWords::new(files.map(|(i, r)| (i, clip_file_name(r), r.has_type("AnimationClip"))));
            let models = self.catalog.entries.iter().filter(|m| m.kind == KIND_MODEL3D && m.engine == "unity");
            let others = words.others(models.map(|m| m.name.as_str()));
            let characters = self.catalog.entries.iter().filter(|m| m.kind == KIND_MODEL3D && m.engine == "unity" && m.category.as_deref() == Some(unspiv_core::unity::CATEGORY_CHARACTER));
            let characters = characters.map(|m| m.name.clone()).collect();
            Arc::new(ClipNames { words, others, characters })
        };
        self.names.get_or_init(build).clone()
    }

    fn entry(&self, id: &str) -> Option<Cow<'_, unspiv_core::CatalogEntry>> {
        let find = |id: &str| self.by_id.get(id).map(|&i| &self.catalog.entries[i]);
        if let Some(e) = find(id) {
            return Some(Cow::Borrowed(e));
        }
        let (base, index) = id.rsplit_once(VARIANT_MARK)?;
        find(base)?.with_variant(index.parse().ok()?).map(Cow::Owned)
    }

    fn link_known_shapes(&mut self, id: &str, known: &KnownShapes) -> Option<ShapeRequest> {
        let (root, parts) = self.entry(id).filter(|e| e.kind == KIND_MODEL3D).map(|e| (e.root, e.parts.clone()))?;
        let starts: Vec<usize> = std::iter::once(root).chain(parts).filter(|i| !self.shaped.contains(i)).collect();
        if starts.is_empty() {
            return None;
        }
        let request = unspiv_core::unity::links::link_known_shapes(&mut self.graph, &starts, known);
        if request.is_none() {
            self.shaped.extend(starts);
        }
        request
    }

    fn add_group_siblings(&self, e: &unspiv_core::CatalogEntry, records: &mut Vec<usize>) {
        let records_all = &self.graph.index.records;
        let groups = self.groups.get_or_init(|| {
            let t = Instant::now();
            let keys: Vec<GroupKey> = records_all.par_iter().map(group_key_of).collect();
            let mut map: HashMap<GroupKey, Vec<usize>> = HashMap::new();
            for (i, k) in keys.into_iter().enumerate() {
                map.entry(k).or_default().push(i);
            }
            eprintln!("[catalog] group index: {} records in {} ms", records_all.len(), t.elapsed().as_millis());
            map
        });
        let Some(members) = groups.get(&group_key_of(&records_all[e.root])) else { return };
        let models = self.flat_models.get_or_init(|| {
            let is_flat = |kind: &str| matches!(kind, detect::KIND_SPINE | detect::KIND_LIVE2D | detect::KIND_UGUI);
            self.catalog.entries.iter().enumerate().filter(|(_, m)| is_flat(&m.kind)).map(|(i, m)| (m.root, i)).collect()
        });
        let mut seen: HashSet<usize> = records.iter().copied().collect();
        let others = members.iter().filter(|&&i| i != e.root && !seen.contains(&i)).filter_map(|i| models.get(i));
        let foreign: HashSet<usize> = others.flat_map(|&m| self.catalog.entries[m].closure(&self.graph).0).collect();
        for &i in members {
            if !foreign.contains(&i) && seen.insert(i) {
                records.push(i);
            }
        }
    }
}

fn is_share_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(SHARE_DIR)
}

fn slash(s: &str) -> String {
    s.replace('\\', "/")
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

fn is_clip_only(r: &unspiv_core::index::FileRecord) -> bool {
    r.has_type("AnimationClip")
        && r.types.iter().all(|(t, _)| {
            matches!(
                t.as_str(),
                "AnimationClip" | "AnimatorController" | "AnimatorOverrideController" | "AssetBundle" | "PreloadData"
            )
        })
}

fn is_animation_file(r: &unspiv_core::index::FileRecord) -> bool {
    ["AnimationClip", "AnimatorController", "AnimatorOverrideController"].iter().any(|t| r.has_type(t))
        && !["Mesh", "MeshRenderer", "SkinnedMeshRenderer"].iter().any(|t| r.has_type(t))
}

pub fn entry_closure_split(
    state: &CatalogState,
    id: &str,
) -> Result<(Vec<PathBuf>, Vec<(String, String)>, Vec<String>, Vec<bool>), String> {
    link_shapes(state, id);
    let guard = state.workspace.lock().unwrap();
    let ws = guard.as_ref().ok_or("no workspace")?;
    let e = ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
    let (files, missing) = e.files_to_open(&ws.graph);
    let index = &ws.graph.index;
    let starts: HashSet<usize> = std::iter::once(e.root).chain(e.parts.iter().copied()).collect();
    let mut direct = HashSet::new();
    let mut stack: Vec<usize> = starts.iter().copied().collect();
    while let Some(n) = stack.pop() {
        if direct.insert(n) && (starts.contains(&n) || !is_animation_file(&index.records[n])) {
            stack.extend(ws.graph.deps(n));
        }
    }
    let mut model = Vec::new();
    let mut part_flags = Vec::new();
    let mut clips = Vec::new();
    for f in files {
        let r = &index.records[f];
        if !direct.contains(&f) && !is_animation_file(r) {
            continue;
        }
        if f != e.root && is_clip_only(r) {
            let name = unspiv_core::naming::record_name(r, &["AnimationClip"]);
            clips.push((slash(&index.abs_path(r).to_string_lossy()), name));
        } else {
            model.push(e.path_of(index, f));
            part_flags.push(e.parts.contains(&f));
        }
    }
    if !missing.is_empty() && e.kind == KIND_MODEL3D {
        let engine = &index.records[e.root].engine;
        for &f in ws.loose.iter().filter(|&&f| index.records[f].engine == *engine) {
            model.push(index.abs_path(&index.records[f]));
            part_flags.push(false);
        }
    }
    clips.sort_by(|a, b| unspiv_core::catalog::natural_cmp(&a.1, &b.1));
    Ok((model, clips, missing, part_flags))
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

fn parent_dir(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i])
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

fn clip_file_name(r: &unspiv_core::FileRecord) -> String {
    unspiv_core::naming::record_name(r, &["AnimationClip"])
}

pub enum Selection {
    All,
    One(unspiv_core::index::SubAsset),
    Unlisted(HashSet<(String, i64)>),
}

impl Selection {
    pub fn wants(&self, file: &str, class_id: i32, path_id: i64) -> bool {
        match self {
            Selection::All => true,
            Selection::One(o) => o.file == file && o.path_id == path_id,
            Selection::Unlisted(listed) => class_id == 114 && !listed.contains(&(file.to_string(), path_id)),
        }
    }
}

fn listed_mono_behaviours(r: &unspiv_core::index::FileRecord) -> HashSet<(String, i64)> {
    r.objects.iter().filter(|o| o.class_id == 114).map(|o| (o.file.clone(), o.path_id)).collect()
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

const SHARE_DIR: &str = "_shared";

pub fn workspace_mappings(state: &CatalogState) -> Option<PathBuf> {
    state.workspace.lock().unwrap().as_ref().and_then(|ws| ws.mappings.clone())
}

pub fn workspace_root(state: &CatalogState) -> Option<PathBuf> {
    state.workspace.lock().unwrap().as_ref().map(|ws| ws.graph.index.root.clone())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::{Arc, OnceLock};

    use unspiv_core::{Catalog, DepGraph, FileRecord, Index};
    use unspiv_core::env::clip_store::ClipStore;
    use unspiv_core::unity::Model2dDetector;

    use super::Workspace;

    fn flat_workspace(files: &[(&str, &[&str], &[&str], Option<&str>)]) -> Workspace {
        let record = |&(path, provides, references, hint): &(&str, &[&str], &[&str], Option<&str>)| FileRecord {
            path: path.to_string(),
            engine: "unity".to_string(),
            provides: provides.iter().map(|k| k.to_string()).collect(),
            requires: references.iter().map(|k| k.to_string()).collect(),
            hints: hint.iter().map(|h| h.to_string()).collect(),
            ..Default::default()
        };
        let index = Index { records: files.iter().map(record).collect(), ..Default::default() };
        let clips = Arc::new(ClipStore::new(&index, None));
        let graph = DepGraph::build(index, |_| false);
        let catalog = Catalog::build(&graph, &[&Model2dDetector]);
        let by_id = catalog.entries.iter().enumerate().map(|(i, e)| (e.id.clone(), i)).collect();
        Workspace { graph, catalog, by_id, clips, names: OnceLock::new(), mappings: None, groups: OnceLock::new(), flat_models: OnceLock::new(), loose: Vec::new(), dropped: Vec::new(), shaped: HashSet::new() }
    }

    #[test]
    fn numbered_models_do_not_pull_each_other_in() {
        for hint in ["live2d", "spine"] {
            let ws = flat_workspace(&[
                ("m/fox_2", &["a"], &[], Some(hint)),
                ("m/fox_7", &["b"], &["c"], Some(hint)),
                ("m/fox_7_tex", &["c"], &[], None),
                ("m/fox_motion", &["d"], &[], None),
            ]);
            let files = |id: &str| {
                let e = ws.entry(id).unwrap();
                let mut records = e.closure(&ws.graph).0;
                ws.add_group_siblings(&e, &mut records);
                records.sort_unstable();
                records
            };
            assert_eq!(files("m/fox_2"), [0, 3]);
            assert_eq!(files("m/fox_7"), [1, 2, 3]);
        }
    }
}

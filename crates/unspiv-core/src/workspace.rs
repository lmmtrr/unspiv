use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use rayon::prelude::*;

use crate::{Catalog, DepGraph, ScanOptions, ScanOutput, Scanner, is_scannable_file, scan_files, scan_paths};
use crate::clip_owner::NameWords;
use crate::env::clip_store::ClipStore;
use crate::unity::{AssetFileDetector, KIND_MODEL3D, Model2dDetector, Model3dDetector, UnityScanner, detect, is_builtin_key};
use crate::unity::links::{KnownShapes, ShapeRequest};
use crate::unreal::{UnrealModelDetector, UnrealSpineDetector};
use crate::unreal::variants::hide_pieces;

pub const VARIANT_MARK: &str = "?variant=";

pub struct Workspace {
    pub graph: DepGraph,
    pub catalog: Catalog,
    pub by_id: HashMap<String, usize>,
    pub clips: Arc<ClipStore>,
    pub names: OnceLock<Arc<ClipNames>>,
    pub mappings: Option<PathBuf>,
    pub groups: OnceLock<HashMap<GroupKey, Vec<usize>>>,
    pub flat_models: OnceLock<HashMap<usize, usize>>,
    pub loose: Vec<usize>,
    pub dropped: Vec<PathBuf>,
    pub shaped: HashSet<usize>,
}

pub type GroupKey = (String, String, String);

pub struct ClipNames {
    pub words: NameWords,
    pub others: HashSet<String>,
    pub characters: Vec<String>,
}

fn group_key_of(r: &crate::index::FileRecord) -> GroupKey {
    (r.engine.clone(), parent_dir(&r.path).to_string(), crate::scenes::get_model_group_key(Path::new(&r.path)))
}

#[derive(Default)]
pub struct ModelFiles {
    pub paths: Vec<PathBuf>,
    pub parts: Vec<bool>,
    pub clips: Vec<(String, String)>,
    pub missing: Vec<String>,
}

impl Workspace {
    pub fn build(out: ScanOutput, paths: &[PathBuf], shares: &[PathBuf], options: BuildOptions, progress: &dyn Fn(f64)) -> (Self, ScanStats) {
        let (graph, mut catalog, stats) = build_catalog(out, paths, shares, progress);
        if options.files_only {
            detect::merge_models(&graph, &mut catalog.entries);
        } else {
            for dir in paths.iter().filter(|p| p.is_dir()).filter_map(|p| canonical(p)) {
                detect::merge_folder_models(&graph, &mut catalog.entries, &dir);
            }
        }
        let dropped_files: HashSet<PathBuf> = paths.iter().filter(|p| p.is_file()).filter_map(|p| canonical(p)).collect();
        detect::hide_other_models(&mut catalog.entries, |e| dropped_files.contains(&graph.index.abs_path(&graph.index.records[e.root])));
        progress(0.45);
        disambiguate(&graph, &mut catalog);
        let index_file = options.index_dir.map(|dir| crate::index::cache_file_in(&dir, &graph.index.root));
        let clips = Arc::new(ClipStore::new(&graph.index, index_file));
        let by_id = catalog.entries.iter().enumerate().map(|(i, e)| (e.id.clone(), i)).collect();
        let has_unreal = graph.index.records.iter().any(|r| r.engine == crate::unreal::ENGINE_ID);
        let packed_mappings = options.packed_dir.and_then(|dir| unrealfs::find_mappings(dir, 0));
        let mappings = if has_unreal { packed_mappings.or_else(|| unrealfs::find_mappings(&graph.index.root, 3)) } else { None };
        let loose = loose_records(&graph, &catalog, paths);
        let dropped = paths.iter().filter_map(|p| canonical(p)).collect();
        let workspace = Self { graph, catalog, by_id, clips, names: OnceLock::new(), mappings, groups: OnceLock::new(), flat_models: OnceLock::new(), loose, dropped, shaped: HashSet::new() };
        (workspace, stats)
    }

    pub fn open_unity(paths: &[PathBuf], progress: &(dyn Fn(usize, usize) + Sync)) -> Option<(Self, ScanStats)> {
        let scanners: [&dyn Scanner; 1] = [&UnityScanner];
        let paths: Vec<PathBuf> = paths.iter().filter(|p| !p.is_file() || is_scannable_file(p, &scanners)).cloned().collect();
        if paths.is_empty() {
            return None;
        }
        let files_only = paths.iter().all(|p| p.is_file());
        let shares = if files_only { Vec::new() } else { sibling_share_dirs(&paths) };
        let out = if files_only {
            scan_files(&paths, &scanners)
        } else {
            let targets: Vec<PathBuf> = paths.iter().chain(&shares).cloned().collect();
            scan_paths(&targets, &scanners, &ScanOptions { cache_dir: None, jobs: rayon::current_num_threads(), cancel: None }, progress)
        };
        Some(Self::build(out, &paths, &shares, BuildOptions { files_only, ..Default::default() }, &|_| {}))
    }

    pub fn glb_name(&self, e: &crate::CatalogEntry) -> String {
        let path = &self.graph.index.records[e.root].path;
        let folder = if Path::new(path).is_absolute() { "" } else { path.rfind('/').map_or("", |at| &path[..=at]) };
        short_file_name(&format!("{}{}", folder, e.name))
    }

    pub fn listed(&self) -> impl Iterator<Item = &crate::CatalogEntry> {
        self.catalog.entries.iter().filter(|e| !detect::is_hidden(e))
    }

    pub fn link_shapes(&mut self, id: &str) {
        let mut known = KnownShapes::new();
        while let Some(request) = self.link_known_shapes(id, &known) {
            let (mesh, files) = request.read();
            known.insert(mesh, files);
        }
    }

    pub fn model_files(&self, id: &str) -> Result<ModelFiles, String> {
        let e = self.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
        let (files, missing) = e.files_to_open(&self.graph);
        let index = &self.graph.index;
        let starts: HashSet<usize> = std::iter::once(e.root).chain(e.parts.iter().copied()).collect();
        let mut direct = HashSet::new();
        let mut stack: Vec<usize> = starts.iter().copied().collect();
        while let Some(n) = stack.pop() {
            if direct.insert(n) && (starts.contains(&n) || !is_animation_file(&index.records[n])) {
                stack.extend(self.graph.deps(n));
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
                let name = crate::naming::record_name(r, &["AnimationClip"]);
                clips.push((slash(&index.abs_path(r).to_string_lossy()), name));
            } else {
                model.push(e.path_of(index, f));
                part_flags.push(e.parts.contains(&f));
            }
        }
        if !missing.is_empty() && e.kind == KIND_MODEL3D {
            let engine = &index.records[e.root].engine;
            for &f in self.loose.iter().filter(|&&f| index.records[f].engine == *engine) {
                model.push(index.abs_path(&index.records[f]));
                part_flags.push(false);
            }
        }
        clips.sort_by(|a, b| crate::catalog::natural_cmp(&a.1, &b.1));
        Ok(ModelFiles { paths: model, parts: part_flags, clips, missing })
    }
    pub fn names(&self) -> Arc<ClipNames> {
        let build = || {
            let files = self.graph.index.records.iter().enumerate().filter(|(_, r)| r.engine == "unity");
            let words = NameWords::new(files.map(|(i, r)| (i, clip_file_name(r), r.has_type("AnimationClip"))));
            let models = self.catalog.entries.iter().filter(|m| m.kind == KIND_MODEL3D && m.engine == "unity");
            let others = words.others(models.map(|m| m.name.as_str()));
            let characters = self.catalog.entries.iter().filter(|m| m.kind == KIND_MODEL3D && m.engine == "unity" && m.category.as_deref() == Some(crate::unity::CATEGORY_CHARACTER));
            let characters = characters.map(|m| m.name.clone()).collect();
            Arc::new(ClipNames { words, others, characters })
        };
        self.names.get_or_init(build).clone()
    }

    pub fn entry(&self, id: &str) -> Option<Cow<'_, crate::CatalogEntry>> {
        let find = |id: &str| self.by_id.get(id).map(|&i| &self.catalog.entries[i]);
        if let Some(e) = find(id) {
            return Some(Cow::Borrowed(e));
        }
        let (base, index) = id.rsplit_once(VARIANT_MARK)?;
        find(base)?.with_variant(index.parse().ok()?).map(Cow::Owned)
    }

    pub fn link_known_shapes(&mut self, id: &str, known: &KnownShapes) -> Option<ShapeRequest> {
        let (root, parts) = self.entry(id).filter(|e| e.kind == KIND_MODEL3D).map(|e| (e.root, e.parts.clone()))?;
        let starts: Vec<usize> = std::iter::once(root).chain(parts).filter(|i| !self.shaped.contains(i)).collect();
        if starts.is_empty() {
            return None;
        }
        let request = crate::unity::links::link_known_shapes(&mut self.graph, &starts, known);
        if request.is_none() {
            self.shaped.extend(starts);
        }
        request
    }

    pub fn add_group_siblings(&self, e: &crate::CatalogEntry, records: &mut Vec<usize>) {
        let records_all = &self.graph.index.records;
        let groups = self.groups.get_or_init(|| {
            let t = Instant::now();
            let keys: Vec<GroupKey> = records_all.par_iter().map(group_key_of).collect();
            let mut map: HashMap<GroupKey, Vec<usize>> = HashMap::new();
            for (i, k) in keys.into_iter().enumerate() {
                map.entry(k).or_default().push(i);
            }
            tracelog!("[catalog] group index: {} records in {} ms", records_all.len(), t.elapsed().as_millis());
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

const FILE_NAME_CHARS: usize = 80;

fn short_file_name(name: &str) -> String {
    let chars: Vec<char> = name.chars().map(|c| if c < ' ' || "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
    if chars.len() <= FILE_NAME_CHARS {
        return chars.into_iter().collect();
    }
    let dot = chars.iter().rposition(|&c| c == '.').filter(|&at| at > 0 && chars.len() - at <= 8);
    let ext: String = dot.map_or_else(String::new, |at| chars[at..].iter().collect());
    let stem: String = chars[..FILE_NAME_CHARS - ext.chars().count()].iter().collect();
    format!("{}{}", stem.trim_end_matches([' ', '.', ',']), ext)
}

pub fn is_share_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(SHARE_DIR)
}

pub fn slash(s: &str) -> String {
    s.replace('\\', "/")
}

pub fn is_clip_only(r: &crate::index::FileRecord) -> bool {
    r.has_type("AnimationClip")
        && r.types.iter().all(|(t, _)| {
            matches!(
                t.as_str(),
                "AnimationClip" | "AnimatorController" | "AnimatorOverrideController" | "AssetBundle" | "PreloadData"
            )
        })
}

pub fn is_animation_file(r: &crate::index::FileRecord) -> bool {
    ["AnimationClip", "AnimatorController", "AnimatorOverrideController"].iter().any(|t| r.has_type(t))
        && !["Mesh", "MeshRenderer", "SkinnedMeshRenderer"].iter().any(|t| r.has_type(t))
}

pub fn parent_dir(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i])
}

pub fn clip_file_name(r: &crate::FileRecord) -> String {
    crate::naming::record_name(r, &["AnimationClip"])
}

pub enum Selection {
    All,
    One(crate::index::SubAsset),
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

pub fn listed_mono_behaviours(r: &crate::index::FileRecord) -> HashSet<(String, i64)> {
    r.objects.iter().filter(|o| o.class_id == 114).map(|o| (o.file.clone(), o.path_id)).collect()
}

pub const SHARE_DIR: &str = "_shared";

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

#[derive(Default)]
pub struct ScanStats {
    pub files: usize,
    pub scanned: usize,
    pub cached: usize,
    pub errors: usize,
    pub key_errors: usize,
}

#[derive(Default)]
pub struct BuildOptions<'a> {
    pub files_only: bool,
    pub index_dir: Option<PathBuf>,
    pub packed_dir: Option<&'a Path>,
}

fn build_catalog(out: ScanOutput, paths: &[PathBuf], shares: &[PathBuf], progress: &dyn Fn(f64)) -> (DepGraph, Catalog, ScanStats) {
    let errors = out.index.records.iter().filter(|r| r.error.is_some()).count();
    let key_errors = out.index.records.iter().filter(|r| r.error.as_deref().is_some_and(unityfs::unitycn::is_key_error)).count();
    let (files, scanned, cached) = (out.index.records.len(), out.scanned, out.reused);
    progress(0.0);
    let mut graph = DepGraph::build(out.index, is_builtin_key);
    crate::unity::links::link_missing(&mut graph);
    progress(0.3);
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
    (graph, catalog, ScanStats { files, scanned, cached, errors, key_errors })
}

pub fn canonical(p: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(p).ok().map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\")))
}

pub fn sibling_share_dirs(paths: &[PathBuf]) -> Vec<PathBuf> {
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
            let tag = crate::naming::hash32(file).map(|h| h[..8].to_string()).unwrap_or_else(|| file.to_string());
            e.name = format!("{} ({})", e.name, tag);
        }
    }
}

pub fn folder_of(graph: &DepGraph, i: usize) -> String {
    let abs = slash(&graph.index.abs_path(&graph.index.records[i]).to_string_lossy());
    match abs.rfind('/') {
        Some(p) => abs[..=p].to_string(),
        None => abs,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::{Arc, OnceLock};

    use crate::{Catalog, DepGraph, FileRecord, Index};
    use crate::env::clip_store::ClipStore;
    use crate::unity::Model2dDetector;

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
    fn long_file_names_keep_their_extension() {
        assert_eq!(super::short_file_name("a/b:c"), "a_b_c");
        assert_eq!(super::short_file_name(&format!("{}.prefab", "x".repeat(100))), format!("{}.prefab", "x".repeat(73)));
        assert_eq!(super::short_file_name(&format!("{}, {}", "x".repeat(78), "y".repeat(9))), "x".repeat(78));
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

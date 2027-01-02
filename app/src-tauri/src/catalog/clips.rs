use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;
use unspiv_core::clip_owner::{ClipFileName, Identity, clips_of_model, is_claimed, is_named_after};
use unspiv_core::env::ClipBindings;
use unspiv_core::env::clip_store::ClipStore;

use super::{CatalogState, ClipNames, clip_file_name, is_share_dir, parent_dir, slash};

const FOLDER_CLIPS_MAX: usize = 256;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FolderClip {
    pub path: String,
    pub name: String,
    pub fits: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub shared: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<String>,
}

impl FolderClip {
    fn of(path: &str, file_name: &str, clip: &ClipBindings, fits: bool) -> Self {
        let name = clip.names.first().map_or(file_name, String::as_str).to_string();
        Self { path: path.to_string(), name, fits, shared: false, clip: Some(clip.path_id.to_string()) }
    }
}

#[derive(Default)]
pub struct ModelBones {
    pub paths: HashSet<u32>,
    pub humanoid: bool,
    pub synthetic: bool,
    pub weight_fields: HashSet<u32>,
}

impl ModelBones {
    fn fits(&self, b: &ClipBindings) -> bool {
        b.matches(&self.paths, self.humanoid)
    }

    fn has_field(&self, b: &ClipBindings) -> bool {
        b.fields.iter().any(|f| self.weight_fields.contains(f))
    }

    fn own_clips(&self, file: &ClipBindings) -> ClipBindings {
        let mut own = ClipBindings::default();
        file.clips.iter().filter(|b| b.is_made_for(&self.paths, self.humanoid) || self.has_field(b)).for_each(|b| own.add(b.clone()));
        own
    }

    fn is_moved_by(&self, b: &ClipBindings) -> bool {
        self.paths.is_empty() || b.touches(|p| self.paths.contains(p)) || self.has_field(b)
    }

    fn is_surely_moved_by(&self, b: &ClipBindings) -> bool {
        (b.humanoid && self.humanoid) || b.paths.iter().any(|p| self.paths.contains(p)) || self.has_field(b)
    }
}

#[derive(Clone)]
struct ClipSource {
    record: usize,
    path: String,
    name: String,
    has_model: bool,
}

pub struct FolderClips {
    folder: Vec<ClipSource>,
    unfiltered: usize,
    workspace: Vec<ClipSource>,
    own: HashSet<usize>,
    linked: HashSet<usize>,
    main: Vec<(usize, PathBuf)>,
    other_models: Vec<(usize, PathBuf)>,
    fitting: HashMap<usize, ClipBindings>,
    of_player: HashSet<usize>,
    unclaimed: Vec<ClipSource>,
    model: String,
    parts: Vec<String>,
    names: Arc<ClipNames>,
    store: Arc<ClipStore>,
    report: ClipReport,
}

pub type ClipReport = Box<dyn Fn(bool, Option<f64>) + Send + Sync>;

impl FolderClips {
    pub fn is_empty(&self) -> bool {
        self.folder.is_empty() && self.workspace.is_empty()
    }

    pub fn report_to(&mut self, report: ClipReport) {
        self.report = report;
    }

    fn read(&self, records: &[usize], total: usize, wanted: &(dyn Fn() -> bool + Sync)) -> bool {
        let is_read = self.store.read_counted(records, wanted, &|done, _| {
            if done * 100 / total != (done - 1) * 100 / total {
                (self.report)(false, Some(done as f64 / total as f64));
            }
        });
        if records.len() == total {
            (self.report)(false, None);
        }
        is_read
    }

    pub fn list(&mut self, bones: &ModelBones, wanted: &(dyn Fn() -> bool + Sync)) -> Option<Vec<FolderClip>> {
        let t = Instant::now();
        let (own, picked) = self.pick(wanted)?;
        let proven = own.as_ref().is_some_and(|own| own.proven);
        if !bones.synthetic {
            self.workspace.retain(|c| self.linked.contains(&c.record) || (proven && is_named_after(own.as_ref().map(|own| own.word.as_str()), &c.name)));
        }
        self.unclaimed = own.as_ref().map_or_else(Vec::new, |own| self.unclaimed_beside(&own.word, &picked));
        let own_records = self.own.clone();
        self.keep(|c| picked.contains(&c.record) || own_records.contains(&c.record));
        let in_folder: Vec<usize> = self.folder.iter().map(|c| c.record).collect();
        if !self.workspace.is_empty() && !self.read(&in_folder, in_folder.len() + self.workspace.len(), wanted) {
            return None;
        }
        if in_folder.iter().any(|&i| self.store.get(i).moves && bones.fits(self.store.get(i))) {
            self.workspace.retain(|c| self.own.contains(&c.record) || self.linked.contains(&c.record) || is_named_after(own.as_ref().map(|own| own.word.as_str()), &c.name));
        }
        let records: Vec<usize> = self.folder.iter().chain(&self.workspace).map(|c| c.record).collect();
        if !self.read(&records, records.len(), wanted) {
            return None;
        }
        if !proven {
            self.fitting = self.store.own_clips_if_model_has_any(&self.main, &records, wanted)?;
        } else if !bones.synthetic {
            let other_models = self.folder.iter().filter(|c| c.has_model);
            let doubtful: Vec<usize> = self.workspace.iter().chain(other_models).map(|c| c.record).filter(|i| !self.own.contains(i) && !self.linked.contains(i)).collect();
            self.fitting = self.store.own_clips(&self.main, &doubtful, wanted)?;
        }
        for &record in records.iter().filter(|i| self.of_player.contains(i)) {
            self.fitting.insert(record, bones.own_clips(self.store.get(record)));
        }
        if !self.fitting.is_empty() {
            let foreign: HashSet<usize> = self.fitting.iter().filter(|(_, own)| own.clips.is_empty()).map(|(&i, _)| i).collect();
            self.keep(|c| !foreign.contains(&c.record));
        }
        let clips = self.by_bones(bones);
        eprintln!("[catalog] {} clips from {} files, {} MB read so far, in {} ms", clips.len(), records.len(), self.store.read_bytes() / 1_000_000, t.elapsed().as_millis());
        Some(clips)
    }

    fn unclaimed_beside(&self, own: &str, picked: &HashSet<usize>) -> Vec<ClipSource> {
        let all = || self.folder.iter().chain(&self.workspace);
        let folders: HashSet<&str> = all().filter(|c| picked.contains(&c.record) && is_named_after(Some(own), &c.name)).map(|c| parent_dir(&c.path)).collect();
        let rivals = self.names.words.rivals(&self.model, own, self.names.characters.iter().map(String::as_str));
        let is_free = |c: &&ClipSource| !c.has_model && !picked.contains(&c.record) && !self.own.contains(&c.record) && !self.of_player.contains(&c.record) && folders.contains(parent_dir(&c.path)) && !is_claimed(&c.name, &rivals);
        all().filter(is_free).cloned().collect()
    }

    pub fn list_shared(&self, bones: &ModelBones, turn: &(dyn Fn() -> bool + Sync), wanted: &(dyn Fn() -> bool + Sync), show: &mut dyn FnMut(Vec<FolderClip>)) {
        let sources: HashMap<usize, &ClipSource> = self.unclaimed.iter().map(|c| (c.record, c)).collect();
        let records: Vec<usize> = self.unclaimed.iter().map(|c| c.record).collect();
        let (t, mut count) = (Instant::now(), 0);
        self.store.clips_of_skeleton(&self.main, bones.humanoid, &records, turn, wanted, &|done, total| (self.report)(true, Some(done as f64 / total as f64)), &mut |found| {
            let clips: Vec<FolderClip> = found.iter().flat_map(|(record, b)| entries_of(sources[record], b, b.alternatives(), |b| bones.is_surely_moved_by(b))).map(|(_, clip)| FolderClip { shared: true, ..clip }).collect();
            count += clips.len();
            show(clips);
        });
        eprintln!("[catalog] {} clips of the same skeleton from {} files in {} ms", count, records.len(), t.elapsed().as_millis());
    }

    pub fn foreign_clips(&self) -> HashMap<PathBuf, Vec<String>> {
        let records: Vec<usize> = self.other_models.iter().map(|(record, _)| *record).collect();
        if records.is_empty() || !self.store.read(&records, &|| true) {
            return HashMap::new();
        }
        let fitting = self.store.own_clips_if_model_has_any(&self.main, &records, &|| true).unwrap_or_default();
        let foreign_in = |record: usize| {
            let own: HashSet<i64> = fitting.get(&record)?.clips.iter().map(|c| c.path_id).collect();
            Some(self.store.get(record).clips.iter().map(|c| c.path_id).filter(|id| !own.contains(id)).map(|id| id.to_string()).collect())
        };
        self.other_models.iter().filter_map(|(record, path)| Some((path.clone(), foreign_in(*record)?))).collect()
    }

    fn keep(&mut self, kept: impl Fn(&ClipSource) -> bool) {
        self.unfiltered = self.folder[..self.unfiltered].iter().filter(|c| kept(c)).count();
        self.folder.retain(&kept);
        self.workspace.retain(&kept);
    }

    fn clips_in(&self, c: &ClipSource) -> (&ClipBindings, &[ClipBindings]) {
        match self.fitting.get(&c.record) {
            Some(own) => (own, &own.clips),
            None => (self.store.get(c.record), self.store.get(c.record).alternatives()),
        }
    }

    fn pick(&self, wanted: &(dyn Fn() -> bool + Sync)) -> Option<(Option<Identity>, HashSet<usize>)> {
        let sources: Vec<&ClipSource> = self.folder.iter().chain(&self.workspace).filter(|c| !self.own.contains(&c.record)).collect();
        if sources.is_empty() {
            return Some((None, HashSet::new()));
        }
        let stopped = std::cell::Cell::new(false);
        let own = self.names.words.identity(&self.model, &self.parts, |files| {
            let names = self.store.clip_names(files, wanted);
            stopped.set(names.is_none());
            names
        });
        if stopped.get() {
            return None;
        }
        let files: Vec<ClipFileName> = sources.iter().map(|c| ClipFileName { name: c.name.clone(), listed: true }).collect();
        let picked = clips_of_model(own.as_ref().map(|own| own.word.as_str()), &self.names.others, &files);
        let records = sources.iter().zip(picked).filter(|(c, picked)| *picked || self.linked.contains(&c.record)).map(|(c, _)| c.record).collect();
        Some((own, records))
    }

    fn by_bones(&self, bones: &ModelBones) -> Vec<FolderClip> {
        let (own_folder, shared) = self.folder.split_at(self.unfiltered);
        let mut out: Vec<FolderClip> = own_folder.iter().flat_map(|c| self.moving(c, bones, |b| bones.is_moved_by(b))).collect();
        let mut rest = Vec::new();
        out.extend(self.matching(shared, |b| bones.fits(b), &mut rest));
        out.extend(self.matching(&self.workspace, |b| bones.has_field(b) || if bones.synthetic { b.humanoid } else { bones.fits(b) }, &mut rest));
        let mut rest: Vec<FolderClip> = rest.into_iter().filter(|c| !self.own.contains(&c.record) && !self.linked.contains(&c.record)).flat_map(|c| self.moving(c, bones, |b| bones.is_surely_moved_by(b))).collect();
        rest.iter_mut().for_each(|clip| clip.fits = false);
        rest.sort_by(|a, b| unspiv_core::catalog::natural_cmp(&a.name, &b.name));
        out.extend(rest);
        out
    }

    fn moving(&self, c: &ClipSource, bones: &ModelBones, keep: impl Fn(&ClipBindings) -> bool) -> Vec<FolderClip> {
        let (b, alternatives) = self.clips_in(c);
        match alternatives {
            [] if !keep(b) => Vec::new(),
            [] => vec![FolderClip { path: c.path.clone(), name: c.name.clone(), fits: bones.fits(b), shared: false, clip: None }],
            all => {
                let mut all: Vec<FolderClip> = all.iter().filter(|b| keep(b)).map(|b| FolderClip::of(&c.path, &c.name, b, bones.fits(b))).collect();
                all.sort_by(|a, b| unspiv_core::catalog::natural_cmp(&a.name, &b.name));
                all
            }
        }
    }

    fn matching<'a>(&self, sources: &'a [ClipSource], keep: impl Fn(&ClipBindings) -> bool, rest: &mut Vec<&'a ClipSource>) -> Vec<FolderClip> {
        let mut out: Vec<(bool, FolderClip)> = Vec::new();
        for c in sources {
            let (b, alternatives) = self.clips_in(c);
            let before = out.len();
            out.extend(entries_of(c, b, alternatives, &keep));
            if out.len() == before {
                rest.push(c);
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| unspiv_core::catalog::natural_cmp(&a.1.name, &b.1.name)));
        out.into_iter().map(|(_, clip)| clip).collect()
    }

    pub fn store(&self) -> Arc<ClipStore> {
        self.store.clone()
    }
}

fn entries_of(c: &ClipSource, b: &ClipBindings, alternatives: &[ClipBindings], keep: impl Fn(&ClipBindings) -> bool) -> Vec<(bool, FolderClip)> {
    match alternatives {
        [] if !keep(b) => Vec::new(),
        [] => {
            let name = if b.names.is_empty() { c.name.clone() } else { b.names.join(", ") };
            vec![(b.paths.is_empty(), FolderClip { path: c.path.clone(), name, fits: true, shared: false, clip: None })]
        }
        all => all.iter().filter(|b| keep(b)).map(|b| (b.paths.is_empty(), FolderClip::of(&c.path, &c.name, b, true))).collect(),
    }
}

pub fn is_folder_clip(state: &CatalogState, path: &str) -> bool {
    let guard = state.workspace.lock().unwrap();
    let Some(ws) = guard.as_ref() else { return false };
    let index = &ws.graph.index;
    index.records.iter().any(|r| r.has_type("AnimationClip") && slash(&index.abs_path(r).to_string_lossy()) == path)
}

pub fn entry_folder_clips(state: &CatalogState, id: &str) -> Result<FolderClips, String> {
    let guard = state.workspace.lock().unwrap();
    let ws = guard.as_ref().ok_or("no workspace")?;
    let e = ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
    let records = &ws.graph.index.records;
    let folder = parent_dir(&records[e.root].path);
    let base = e.name.to_lowercase();
    let root_abs = ws.graph.index.abs_path(&records[e.root]);
    let other_drops: Vec<&PathBuf> = ws.dropped.iter().filter(|d| !root_abs.starts_with(d)).collect();
    let mut clips: Vec<(bool, ClipSource)> = Vec::new();
    let mut shared: Vec<(bool, ClipSource)> = Vec::new();
    let mut workspace: Vec<(bool, ClipSource)> = Vec::new();
    for (i, r) in records.iter().enumerate() {
        if !r.has_type("AnimationClip") {
            continue;
        }
        let dir = parent_dir(&r.path);
        let nested = if folder.is_empty() { !dir.is_empty() } else { dir.len() > folder.len() && dir.starts_with(folder) && dir.as_bytes()[folder.len()] == b'/' };
        let list = if dir == folder {
            &mut clips
        } else if nested
            || (is_share_dir(dir) && parent_dir(dir) == parent_dir(folder) && !folder.is_empty())
            || (!other_drops.is_empty() && {
                let abs = ws.graph.index.abs_path(r);
                other_drops.iter().any(|d| abs.starts_with(d))
            })
        {
            &mut shared
        } else {
            &mut workspace
        };
        let name = clip_file_name(r);
        let unrelated = !name.to_lowercase().contains(&base);
        list.push((unrelated, ClipSource { record: i, path: slash(&ws.graph.index.abs_path(r).to_string_lossy()), name, has_model: r.has_type("SkinnedMeshRenderer") }));
    }
    clips.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| unspiv_core::catalog::natural_cmp(&a.1.name, &b.1.name)));
    let unfiltered = if clips.len() > FOLDER_CLIPS_MAX { 0 } else { clips.len() };
    clips.extend(shared);
    let own: HashSet<usize> = e.closure(&ws.graph).0.into_iter().collect();
    let main: Vec<usize> = std::iter::once(e.root).chain(e.parts.iter().copied()).collect();
    let is_other_model = |i: &usize| !main.contains(i) && records[*i].has_type("AnimationClip") && records[*i].has_type("SkinnedMeshRenderer");
    let other_models = own.iter().copied().filter(is_other_model).map(|i| (i, ws.graph.index.abs_path(&records[i]))).collect();
    let is_scene_model = !records[e.root].placed.is_empty() && e.prefab().is_some();
    let of_player = clips.iter().filter(|_| is_scene_model).map(|(_, c)| c.record).filter(|&i| parent_dir(&records[i].path) == folder).collect();
    let sources = |clips: Vec<(bool, ClipSource)>| clips.into_iter().map(|(_, c)| c).collect();
    Ok(FolderClips {
        folder: sources(clips),
        unfiltered,
        workspace: sources(workspace),
        parts: own.iter().map(|&i| clip_file_name(&records[i])).collect(),
        own,
        linked: unspiv_core::unity::clips_of_same_model(&ws.graph, e.root).into_iter().collect(),
        main: main.into_iter().map(|i| (i, e.path_of(&ws.graph.index, i))).collect(),
        other_models,
        fitting: HashMap::new(),
        of_player,
        unclaimed: Vec::new(),
        model: e.name.clone(),
        names: ws.names(),
        store: ws.clips.clone(),
        report: Box::new(|_, _| {}),
    })
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};
    use std::path::Path;
    use std::sync::Arc;

    use unspiv_core::{FileRecord, Index};
    use unspiv_core::clip_owner::NameWords;
    use unspiv_core::env::ClipBindings;
    use unspiv_core::env::clip_cache::{ClipFile, clip_cache_file, save_clips};
    use unspiv_core::env::clip_store::ClipStore;

    use super::{ClipSource, FolderClip, FolderClips, ModelBones};
    use super::super::ClipNames;

    fn folder_clips(root: &Path, files: Vec<(&str, ClipBindings)>, unfiltered: usize) -> FolderClips {
        let record = |path: &str| FileRecord { path: path.to_string(), engine: "unity".to_string(), types: vec![("AnimationClip".to_string(), 1)], ..Default::default() };
        let index = Index { root: root.to_path_buf(), records: files.iter().map(|(name, _)| record(name)).collect(), ..Default::default() };
        let index_file = root.join("index.bin");
        let saved: Vec<(ClipFile, ClipBindings)> = files.iter().map(|(name, b)| (ClipFile { path: name.to_string(), size: 0, mtime: 0 }, b.clone())).collect();
        save_clips(&clip_cache_file(&index_file), &saved.iter().map(|(f, b)| (f, b, None)).collect::<Vec<_>>()).unwrap();
        let words = NameWords::new(files.iter().enumerate().map(|(i, (name, _))| (i, name.to_string(), true)));
        FolderClips {
            folder: files.iter().enumerate().map(|(record, (name, _))| ClipSource { record, path: name.to_string(), name: name.to_string(), has_model: false }).collect(),
            unfiltered,
            workspace: Vec::new(),
            own: HashSet::new(),
            linked: HashSet::new(),
            main: Vec::new(),
            other_models: Vec::new(),
            fitting: HashMap::new(),
            of_player: HashSet::new(),
            unclaimed: Vec::new(),
            model: "Fox_model".to_string(),
            parts: Vec::new(),
            names: Arc::new(ClipNames { words, others: HashSet::from(["fox".to_string(), "owl".to_string()]), characters: vec!["Fox_model".to_string(), "Owl_model".to_string()] }),
            store: Arc::new(ClipStore::new(&index, Some(index_file))),
            report: Box::new(|_, _| {}),
        }
    }

    fn file(clips: Vec<ClipBindings>) -> ClipBindings {
        let mut out = ClipBindings::default();
        clips.into_iter().for_each(|c| out.add(c));
        out
    }

    fn bones(paths: &[u32], humanoid: bool) -> ModelBones {
        ModelBones { paths: paths.iter().copied().collect(), humanoid, ..Default::default() }
    }

    #[test]
    fn same_folder_clips_are_listed_unless_they_move_nothing_of_the_model() {
        let root = tempfile::tempdir().unwrap();
        let clip = |paths: &[u32], humanoid: bool| file(vec![ClipBindings { paths: paths.iter().copied().collect(), humanoid, ..Default::default() }]);
        let files = vec![("a", clip(&[], true)), ("b", clip(&[1, 2], false)), ("c", clip(&[3, 8, 9], false)), ("d", clip(&[8, 9], false))];
        let out = folder_clips(root.path(), files, 4).list(&bones(&[1, 2, 3], true), &|| true).unwrap();
        assert_eq!(out.iter().map(|c| (c.path.as_str(), c.fits)).collect::<Vec<_>>(), [("a", true), ("b", true), ("c", false)]);
    }

    #[test]
    fn files_with_several_moving_clips_are_listed_per_clip() {
        let clip = |name: &str, path_id: i64, path: u32, moves: bool| ClipBindings { names: vec![name.to_string()], path_id, paths: HashSet::from([path]), moves, ..Default::default() };
        let files = || {
            vec![
                ("a", file(vec![clip("walk", 11, 1, true), clip("idle", 12, 1, true), clip("prop", 13, 9, true)])),
                ("b", file(vec![clip("body", 21, 1, true), clip("face", 22, 1, false)])),
            ]
        };
        let list = |unfiltered: usize| {
            let root = tempfile::tempdir().unwrap();
            let out = folder_clips(root.path(), files(), unfiltered).list(&bones(&[1], false), &|| true).unwrap();
            out.into_iter().map(|c| format!("{} {} {}", c.name, c.clip.as_deref().unwrap_or("-"), c.fits)).collect::<Vec<_>>()
        };
        assert_eq!(list(2), ["idle 12 true", "walk 11 true", "b - true"]);
        assert_eq!(list(0), ["body, face - true", "idle 12 true", "walk 11 true"]);
    }

    #[test]
    fn a_scene_character_gets_only_the_clips_of_the_player_made_for_it() {
        let clip = |name: &str, paths: &[u32], muscles: bool| ClipBindings { names: vec![name.to_string()], path_id: 1, paths: paths.iter().copied().collect(), humanoid: muscles, muscles, moves: true, ..Default::default() };
        let list = |humanoid: bool| {
            let root = tempfile::tempdir().unwrap();
            let all = vec![clip("walk", &[1, 2], false), clip("wave", &[1], true), clip("rival", &[8, 9], true), clip("rival run", &[1, 8, 9], false), clip("button", &[], false)];
            let mut clips = folder_clips(root.path(), vec![("data", file(all)), ("other", file(vec![clip("bow", &[], true)]))], 2);
            clips.of_player = HashSet::from([0, 1]);
            clips.list(&bones(&[1, 2, 3], humanoid), &|| true).unwrap().into_iter().map(|c| c.name).collect::<Vec<_>>()
        };
        assert_eq!(list(false), ["walk"]);
        assert_eq!(list(true), ["walk", "wave"]);
    }

    #[test]
    fn only_the_clips_of_the_character_are_read() {
        let root = tempfile::tempdir().unwrap();
        let clip = |name: &str, paths: &[u32]| ClipBindings { names: vec![name.to_string()], paths: paths.iter().copied().collect(), ..Default::default() };
        let pair = |a: &str, b: &str, paths: &[u32]| file(vec![clip(a, paths), clip(b, paths)]);
        let files = vec![("Fox_walk", pair("Fox_a", "Fox_b", &[1])), ("Fox_skin", pair("Fox_c", "Fox_d", &[1, 8, 9])), ("Fox_prop", pair("Fox_e", "Fox_f", &[8])), ("Owl_walk", ClipBindings::default())];
        let mut clips = folder_clips(root.path(), files, 0);
        let store = clips.store();
        let out = clips.list(&bones(&[1], false), &|| true).unwrap();
        assert_eq!(out.iter().map(|c| (c.path.as_str(), c.fits)).collect::<Vec<_>>(), [("Fox_walk", true), ("Fox_skin", false)]);
        assert_eq!(store.read_bytes(), 0);
    }

    #[test]
    fn clips_of_nobody_made_for_the_skeleton_follow_the_own_ones() {
        let root = tempfile::tempdir().unwrap();
        let clip = |name: &str| file(vec![ClipBindings { names: vec![name.to_string()], humanoid: true, muscles: true, moves: true, ..Default::default() }]);
        let files = ["Fox_walk", "Owl_walk", "wave", "bow"].map(|name| (name, clip(name))).to_vec();
        let mut clips = folder_clips(root.path(), files, 0);
        let bones = bones(&[1], true);
        let names = |clips: Vec<FolderClip>| clips.into_iter().map(|c| c.name).collect::<Vec<_>>();
        assert_eq!(names(clips.list(&bones, &|| true).unwrap()), ["Fox_walk"]);
        let mut shared = Vec::new();
        clips.list_shared(&bones, &|| true, &|| true, &mut |found| shared.extend(names(found)));
        shared.sort();
        assert_eq!(shared, ["bow", "wave"]);
    }

    #[test]
    fn clips_of_other_folders_are_used_only_when_the_own_folder_has_none() {
        let list = |own_paths: &[u32]| {
            let root = tempfile::tempdir().unwrap();
            let clip = |paths: &[u32]| file(vec![ClipBindings { paths: paths.iter().copied().collect(), moves: true, ..Default::default() }]);
            let files = vec![("a/pack_1", clip(own_paths)), ("b/pack_1", clip(&[1])), ("b/Fox_run", clip(&[1]))];
            let mut clips = folder_clips(root.path(), files, 1);
            clips.workspace = clips.folder.split_off(1);
            let out = clips.list(&ModelBones { synthetic: true, ..bones(&[1], true) }, &|| true).unwrap();
            out.into_iter().map(|c| c.path).collect::<Vec<_>>()
        };
        assert_eq!(list(&[1]), ["a/pack_1", "b/Fox_run"]);
        assert_eq!(list(&[9]), ["b/Fox_run", "b/pack_1"]);
    }

    #[test]
    fn clips_of_other_folders_need_a_proven_name_when_the_model_has_an_avatar() {
        let list = |names: [&str; 2]| {
            let root = tempfile::tempdir().unwrap();
            let clip = |name: &str, paths: &[u32]| ClipBindings { names: vec![name.to_string()], paths: paths.iter().copied().collect(), moves: true, ..Default::default() };
            let pair = |paths: &[u32]| file(names.iter().map(|name| clip(name, paths)).collect());
            let files = vec![("clips/Fox", pair(&[1])), ("clips/Owl", pair(&[1])), ("ui/Fox_menu", pair(&[9]))];
            let mut clips = folder_clips(root.path(), files, 0);
            clips.workspace = std::mem::take(&mut clips.folder);
            let out = clips.list(&bones(&[1], false), &|| true).unwrap();
            out.into_iter().map(|c| (c.path, c.fits)).collect::<Vec<_>>()
        };
        assert_eq!(list(["Fox_run", "Fox_walk"]), [("clips/Fox".to_string(), true), ("clips/Fox".to_string(), true)]);
        assert!(list(["run", "walk"]).is_empty());
    }

    #[test]
    fn clips_linked_to_the_model_need_no_name_but_have_to_fit() {
        let list = |linked: &[usize]| {
            let root = tempfile::tempdir().unwrap();
            let clip = |name: &str, paths: &[u32]| ClipBindings { names: vec![name.to_string()], paths: paths.iter().copied().collect(), moves: true, ..Default::default() };
            let pair = |paths: &[u32]| file(vec![clip("run", paths), clip("walk", paths)]);
            let files = vec![("clips/common", pair(&[1])), ("clips/Owl", pair(&[1])), ("clips/props", pair(&[1, 7, 8, 9]))];
            let mut clips = folder_clips(root.path(), files, 0);
            clips.workspace = std::mem::take(&mut clips.folder);
            clips.linked = linked.iter().copied().collect();
            let out = clips.list(&bones(&[1], false), &|| true).unwrap();
            out.into_iter().map(|c| format!("{} {} {}", c.path, c.name, c.fits)).collect::<Vec<_>>()
        };
        assert_eq!(list(&[0, 2]), ["clips/common run true", "clips/common walk true"]);
        assert!(list(&[]).is_empty());
    }

    #[test]
    fn a_closed_model_stops_reading_clips() {
        let root = tempfile::tempdir().unwrap();
        assert!(folder_clips(root.path(), vec![("Fox_walk", ClipBindings::default())], 1).list(&bones(&[1], false), &|| false).is_none());
    }
}

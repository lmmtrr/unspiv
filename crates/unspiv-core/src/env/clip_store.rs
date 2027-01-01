use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use rayon::prelude::*;

use super::ClipBindings;
use super::clip_cache::{ClipFile, SavedClips, clip_cache_file, load_clips, save_clips};
use super::clip_fit::{Positions, RestPose, read_positions};
use crate::Index;
use crate::scan::{disk_position, in_disk_order};

struct Slot {
    record: usize,
    file: ClipFile,
    path: PathBuf,
    bindings: OnceLock<ClipBindings>,
    positions: OnceLock<Positions>,
}

const SAMPLE: usize = 16;
const BATCH: usize = 64;
const SHOW_EVERY: Duration = Duration::from_secs(1);

pub struct ClipStore {
    cache_file: Option<PathBuf>,
    slots: Vec<Option<Slot>>,
    saved: Mutex<usize>,
    read_bytes: AtomicU64,
}

static POOL: LazyLock<Option<rayon::ThreadPool>> = LazyLock::new(|| crate::scan::worker_pool().num_threads((rayon::current_num_threads() / 2).max(1)).build().ok());

fn in_pool<T: Send>(records: &[usize], wanted: &(dyn Fn() -> bool + Sync), run: impl Fn(usize) -> T + Sync) -> Option<Vec<T>> {
    let mut in_order = records.to_vec();
    in_order.sort_unstable();
    let all = || in_order.into_iter().par_bridge().map(|record| wanted().then(|| run(record))).collect();
    match &*POOL {
        Some(pool) => pool.install(all),
        None => all(),
    }
}

fn is_numbered(bindings: &ClipBindings) -> bool {
    bindings.clips.iter().all(|c| c.path_id >= unityfs::player::NUMBERS_PER_FILE)
}

impl ClipStore {
    pub fn new(index: &Index, index_file: Option<PathBuf>) -> Self {
        let cache_file = index_file.as_deref().map(clip_cache_file);
        let mut known = cache_file.as_deref().and_then(load_clips).unwrap_or_default();
        if let Some(file) = cache_file.as_deref().filter(|_| !known.is_empty()) {
            let _ = std::fs::File::options().write(true).open(file).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        }
        let mut slot = |record: usize, r: &crate::FileRecord| {
            let file = ClipFile { path: r.path.clone(), size: r.size, mtime: r.mtime };
            let (bindings, positions) = known.remove(&file).filter(|(bindings, _)| !r.is_player_data() || is_numbered(bindings)).map(|(bindings, positions)| (OnceLock::from(bindings), positions.map(OnceLock::from).unwrap_or_default())).unwrap_or_default();
            Slot { record, file, path: index.abs_path(r), bindings, positions }
        };
        let slots: Vec<Option<Slot>> = index.records.iter().enumerate().map(|(i, r)| (r.engine == crate::unity::scan::ENGINE_ID && r.has_type("AnimationClip")).then(|| slot(i, r))).collect();
        let saved = slots.iter().flatten().map(|s| usize::from(s.bindings.get().is_some()) + usize::from(s.positions.get().is_some())).sum();
        Self { cache_file, slots, saved: Mutex::new(saved), read_bytes: AtomicU64::new(0) }
    }

    pub fn get(&self, record: usize) -> &ClipBindings {
        static NONE: LazyLock<ClipBindings> = LazyLock::new(ClipBindings::default);
        let Some(slot) = self.slots.get(record).and_then(Option::as_ref) else { return &NONE };
        slot.bindings.get_or_init(|| {
            self.read_bytes.fetch_add(slot.file.size, Ordering::Relaxed);
            std::panic::catch_unwind(|| ClipBindings::read(&slot.path)).ok().and_then(Result::ok).unwrap_or_default()
        })
    }

    fn positions(&self, record: usize) -> &Positions {
        static NONE: LazyLock<Positions> = LazyLock::new(Positions::default);
        let Some(slot) = self.slots.get(record).and_then(Option::as_ref) else { return &NONE };
        slot.positions.get_or_init(|| read_positions(&slot.path, self.get(record)))
    }

    pub fn read(&self, records: &[usize], wanted: &(dyn Fn() -> bool + Sync)) -> bool {
        self.read_counted(records, wanted, &|_, _| {})
    }

    pub fn read_counted(&self, records: &[usize], wanted: &(dyn Fn() -> bool + Sync), progress: &(dyn Fn(usize, usize) + Sync)) -> bool {
        let done = AtomicUsize::new(0);
        in_pool(records, wanted, |record| {
            self.get(record);
            progress(done.fetch_add(1, Ordering::Relaxed) + 1, records.len());
        })
        .is_some()
    }

    pub fn own_clips_if_model_has_any(&self, model: &[(usize, PathBuf)], records: &[usize], wanted: &(dyn Fn() -> bool + Sync)) -> Option<HashMap<usize, ClipBindings>> {
        let with_clips: Vec<usize> = model.iter().map(|(i, _)| *i).filter(|&i| self.path(i).is_some()).collect();
        if with_clips.is_empty() || !self.read(&with_clips, wanted) {
            return wanted().then(HashMap::new);
        }
        let pose = RestPose::read(model.iter().map(|(_, path)| path.as_path()));
        if !with_clips.iter().any(|&i| pose.fits_any(self.get(i), || self.positions(i))) {
            return Some(HashMap::new());
        }
        self.clips_fitting(&pose, model, records, wanted)
    }

    pub fn own_clips(&self, model: &[(usize, PathBuf)], records: &[usize], wanted: &(dyn Fn() -> bool + Sync)) -> Option<HashMap<usize, ClipBindings>> {
        if records.is_empty() {
            return Some(HashMap::new());
        }
        self.clips_fitting(&RestPose::read(model.iter().map(|(_, path)| path.as_path())), model, records, wanted)
    }

    pub fn clips_of_skeleton(&self, model: &[(usize, PathBuf)], humanoid: bool, records: &[usize], turn: &(dyn Fn() -> bool + Sync), wanted: &(dyn Fn() -> bool + Sync), progress: &dyn Fn(usize, usize), found: &mut dyn FnMut(Vec<(usize, ClipBindings)>)) {
        let pose = RestPose::read(model.iter().map(|(_, path)| path.as_path()));
        let proven = |records: &[usize]| -> Option<Vec<(usize, ClipBindings)>> {
            if !records.iter().all(|&i| self.is_read(i)) && !turn() {
                return None;
            }
            let judged = in_pool(records, wanted, |record| Some((record, pose.proven_clips(humanoid, self.get(record), || self.positions(record))?)))?;
            Some(judged.into_iter().flatten().collect())
        };
        let count = records.len().min(SAMPLE);
        let sample: Vec<usize> = (0..count).map(|i| records[i * records.len() / count]).collect();
        let Some(mut ready) = proven(&sample).filter(|fitting| !fitting.is_empty() && fitting.len() * 2 >= count) else { return };
        let rest: Vec<&Slot> = records.iter().filter(|record| !sample.contains(record)).filter_map(|&record| self.slots.get(record)?.as_ref()).collect();
        let rest = in_disk_order(rest, |slot| &slot.path, |slot| slot.file.mtime, disk_position);
        let mut shown = Instant::now();
        let mut done = count;
        progress(done, records.len());
        for batch in rest.chunks(BATCH) {
            let Some(more) = proven(&batch.iter().map(|slot| slot.record).collect::<Vec<_>>()) else { break };
            ready.extend(more);
            done += batch.len();
            progress(done, records.len());
            if shown.elapsed() >= SHOW_EVERY {
                found(std::mem::take(&mut ready));
                shown = Instant::now();
            }
        }
        if !ready.is_empty() {
            found(ready);
        }
    }

    fn is_read(&self, record: usize) -> bool {
        self.slots.get(record).and_then(Option::as_ref).is_none_or(|slot| slot.bindings.get().is_some())
    }

    fn path(&self, record: usize) -> Option<&Path> {
        self.slots.get(record)?.as_ref().map(|slot| slot.path.as_path())
    }

    fn clips_fitting(&self, pose: &RestPose, model: &[(usize, PathBuf)], records: &[usize], wanted: &(dyn Fn() -> bool + Sync)) -> Option<HashMap<usize, ClipBindings>> {
        let others: Vec<usize> = records.iter().copied().filter(|i| model.iter().all(|(m, _)| m != i)).collect();
        let judged = in_pool(&others, wanted, |record| Some((record, pose.own_clips(self.get(record), || self.positions(record))?)))?;
        Some(judged.into_iter().flatten().collect())
    }

    pub fn clip_names(&self, records: &[usize], wanted: &(dyn Fn() -> bool + Sync)) -> Option<Vec<Vec<String>>> {
        self.read(records, wanted).then(|| records.iter().map(|&i| self.get(i).names.clone()).collect())
    }

    pub fn read_bytes(&self) -> u64 {
        self.read_bytes.load(Ordering::Relaxed)
    }

    pub fn save(&self) {
        let Some(cache_file) = &self.cache_file else { return };
        let mut saved = self.saved.lock().unwrap_or_else(PoisonError::into_inner);
        let ready: Vec<SavedClips> = self.slots.iter().flatten().filter_map(|s| Some((&s.file, s.bindings.get().filter(|b| !b.clips.is_empty())?, s.positions.get()))).collect();
        let count = ready.len() + ready.iter().filter(|(_, _, positions)| positions.is_some()).count();
        if count <= *saved {
            return;
        }
        match save_clips(cache_file, &ready) {
            Ok(()) => *saved = count,
            Err(e) => eprintln!("[unspiv-core] failed to save clips {}: {}", cache_file.display(), e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::FileRecord;

    #[test]
    fn clips_of_the_skeleton_are_shown_only_when_most_samples_fit() {
        let dir = std::env::temp_dir().join(format!("unspiv-skeleton-{}", std::process::id()));
        let count = 40;
        let record = |i: usize| FileRecord { path: i.to_string(), engine: "unity".into(), types: vec![("AnimationClip".into(), 1)], ..Default::default() };
        let index = Index { root: dir, records: (0..count).map(record).collect(), ..Default::default() };
        let found = |humanoid: bool, fits: fn(usize) -> bool| {
            let store = ClipStore::new(&index, None);
            for slot in store.slots.iter().flatten() {
                let mut bindings = ClipBindings::default();
                bindings.add(ClipBindings { humanoid: true, muscles: fits(slot.record), moves: true, ..Default::default() });
                slot.bindings.set(bindings).unwrap();
            }
            let mut out = Vec::new();
            store.clips_of_skeleton(&[], humanoid, &(0..count).collect::<Vec<_>>(), &|| unreachable!(), &|| true, &|_, _| {}, &mut |clips| out.extend(clips.into_iter().map(|(i, _)| i)));
            out.len()
        };
        assert_eq!(found(true, |_| true), count);
        assert_eq!(found(true, |i| i % 4 != 0), 30);
        assert_eq!(found(true, |i| i == 0), 0);
        assert_eq!(found(false, |_| true), 0);
    }

    #[test]
    fn clips_are_read_once_and_saved_until_the_file_changes() {
        let dir = std::env::temp_dir().join(format!("unspiv-clips-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let record = |path: &str, mtime: i64| FileRecord { path: path.into(), size: 1, mtime, engine: "unity".into(), types: vec![("AnimationClip".into(), 1)], ..Default::default() };
        let index = |mtime: i64| Index { root: dir.clone(), records: vec![record("a", 1), record("b", mtime)], ..Default::default() };
        let open = |mtime: i64| ClipStore::new(&index(mtime), Some(dir.join("index.bin")));
        let store = open(1);
        assert!(!store.read(&[0, 1], &|| false));
        assert_eq!(store.read_bytes(), 0);
        for slot in store.slots.iter().flatten() {
            let mut bindings = ClipBindings::default();
            bindings.add(ClipBindings { names: vec![slot.file.path.clone()], ..Default::default() });
            slot.bindings.set(bindings).unwrap();
        }
        store.save();
        assert_eq!(open(1).clip_names(&[1, 0], &|| true).unwrap(), [["b"], ["a"]]);
        let changed = open(2);
        assert_eq!(changed.clip_names(&[0, 1], &|| true).unwrap(), [vec!["a".to_string()], Vec::new()]);
        assert_eq!(changed.read_bytes(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

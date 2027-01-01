use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;
use tauri::ipc::Channel;

use super::{SHARE_DIR, is_share_name};
use super::export_list::{ExportFiles, ExportItem, ExportSource};

pub(super) struct CopyMeter {
    channel: Channel<u32>,
    percent: Mutex<u32>,
}

impl CopyMeter {
    pub(super) fn new(channel: Channel<u32>) -> Self {
        Self { channel, percent: Mutex::new(0) }
    }

    fn report(&self, done: usize, total: usize) {
        let now = (done * 100 / total.max(1)) as u32;
        let mut percent = self.percent.lock().unwrap();
        if now > *percent {
            *percent = now;
            let _ = self.channel.send(now);
        }
    }
}

pub(super) fn copy_files(root: &Path, files: &ExportFiles, dest: &Path, share: bool, meter: &CopyMeter) -> usize {
    let t = Instant::now();
    let done = AtomicUsize::new(0);
    let pool = share.then(|| SharePool::new(dest)).flatten();
    let copy = |item: &ExportItem| {
        let (f, rel) = (&item.path, item.place_in(root));
        if matches!(item.source, ExportSource::UnityClips(_)) {
            return write_clips(f, dest, &rel, pool.as_ref());
        }
        pool.as_ref().is_some_and(|p| p.place(f, &rel, |to| same_file(f, to))) || write_copy(f, &dest.join(rel))
    };
    let mut in_order: Vec<&ExportItem> = files.list.iter().collect();
    in_order.sort_by(|a, b| a.path.cmp(&b.path));
    let written = in_order
        .into_iter()
        .par_bridge()
        .filter(|item| {
            let copied = copy(item);
            meter.report(done.fetch_add(1, Ordering::Relaxed) + 1, files.list.len());
            copied
        })
        .count();
    eprintln!("[catalog] copy: {} / {} files in {} ms", written, files.list.len(), t.elapsed().as_millis());
    written
}

pub(super) fn write_clips(from: &Path, dest: &Path, rel: &Path, pool: Option<&SharePool>) -> bool {
    if pool.is_some_and(|p| p.place(from, rel, |to| is_known_copy(from, to))) {
        return true;
    }
    let is_reusable = |name: &str| !name.contains("Recorded");
    let clips = match std::panic::catch_unwind(|| unityfs::clip_bundle::clip_bundle(from, is_reusable)).unwrap_or_else(|_| Err("unreadable".to_string())) {
        Ok(Some(clips)) => clips,
        Ok(None) => return false,
        Err(err) => {
            applog!("[catalog] clips of {}: {}", from.display(), err);
            return false;
        }
    };
    let same_clips = |to: &Path| std::fs::metadata(to).is_ok_and(|m| m.len() == clips.len() as u64) && std::fs::read(to).is_ok_and(|read| read == clips);
    if pool.is_some_and(|p| p.place(from, rel, same_clips)) {
        return true;
    }
    let to = dest.join(rel);
    if let Some(parent) = to.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(err) = std::fs::write(&to, &clips) {
        applog!("[catalog] write {}: {}", to.display(), err);
        return false;
    }
    remember_origin(from, &to);
    true
}

type Stamp = (u64, std::time::SystemTime);

struct Origin {
    source: PathBuf,
    source_stamp: Stamp,
    stamp: Stamp,
}

static ORIGINS: std::sync::LazyLock<Mutex<HashMap<PathBuf, Origin>>> = std::sync::LazyLock::new(Default::default);

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.len(), meta.modified().ok()?))
}

fn remember_origin(from: &Path, to: &Path) {
    let (Some(source_stamp), Some(stamp)) = (stamp(from), stamp(to)) else { return };
    ORIGINS.lock().unwrap().insert(to.to_path_buf(), Origin { source: from.to_path_buf(), source_stamp, stamp });
}

fn is_known_copy(from: &Path, to: &Path) -> bool {
    let (Some(source_stamp), Some(stamp)) = (stamp(from), stamp(to)) else { return false };
    ORIGINS.lock().unwrap().get(to).is_some_and(|o| o.source == from && o.source_stamp == source_stamp && o.stamp == stamp)
}

fn same_file(a: &Path, b: &Path) -> bool {
    is_known_copy(a, b) || same_content(a, b)
}

pub(super) fn write_copy(from: &Path, to: &Path) -> bool {
    if let Some(parent) = to.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let copied = std::fs::copy(from, to).map_err(|err| applog!("[catalog] copy {}: {}", from.display(), err)).is_ok();
    if copied {
        remember_origin(from, to);
    }
    copied
}

pub(super) struct SharePool {
    shared: PathBuf,
    siblings: Vec<PathBuf>,
}

impl SharePool {
    fn new(dest: &Path) -> Option<Self> {
        let parent = dest.parent()?;
        let own = dest.file_name()?;
        let siblings = std::fs::read_dir(parent)
            .ok()?
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter(|e| e.file_name() != own && !is_share_name(&e.file_name().to_string_lossy()))
            .map(|e| e.path())
            .collect();
        let shared = parent.join(SHARE_DIR);
        Some(Self { shared, siblings })
    }

    fn place(&self, src: &Path, rel: &Path, same: impl Fn(&Path) -> bool) -> bool {
        let target = self.shared.join(rel);
        if target.exists() {
            let shared = target.is_file() && same(&target);
            if shared {
                remember_origin(src, &target);
            }
            return shared;
        }
        let copies: Vec<(&PathBuf, PathBuf)> =
            self.siblings.iter().map(|s| (s, s.join(rel))).filter(|(_, p)| p.is_file() && same(p)).collect();
        let Some(((first_root, first), rest)) = copies.split_first() else { return false };
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if !move_file(first, &target) {
            return false;
        }
        remember_origin(src, &target);
        prune_empty_dirs(first, first_root);
        for (root, p) in rest {
            if std::fs::remove_file(p).is_ok() {
                prune_empty_dirs(p, root);
            }
        }
        true
    }
}

pub(super) fn move_file(from: &Path, to: &Path) -> bool {
    if std::fs::rename(from, to).is_ok() {
        return true;
    }
    let ok = std::fs::copy(from, to).map_err(|err| applog!("[catalog] share {}: {}", from.display(), err)).is_ok();
    if ok {
        let _ = std::fs::remove_file(from);
    }
    ok
}

pub(super) fn prune_empty_dirs(file: &Path, root: &Path) {
    let mut dir = file.parent();
    while let Some(d) = dir {
        if d == root || !d.starts_with(root) || std::fs::remove_dir(d).is_err() {
            break;
        }
        dir = d.parent();
    }
}

pub(super) fn same_content(a: &Path, b: &Path) -> bool {
    use std::io::Read;
    let (Ok(ma), Ok(mb)) = (std::fs::metadata(a), std::fs::metadata(b)) else { return false };
    if ma.len() != mb.len() {
        return false;
    }
    let (Ok(fa), Ok(fb)) = (std::fs::File::open(a), std::fs::File::open(b)) else { return false };
    let (mut ra, mut rb) = (std::io::BufReader::new(fa), std::io::BufReader::new(fb));
    let (mut ba, mut bb) = (vec![0u8; 1 << 16], vec![0u8; 1 << 16]);
    loop {
        let n = match ra.read(&mut ba) {
            Ok(n) => n,
            Err(_) => return false,
        };
        if n == 0 {
            return true;
        }
        if rb.read_exact(&mut bb[..n]).is_err() || ba[..n] != bb[..n] {
            return false;
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use std::path::{Path, PathBuf};

    use super::{SharePool, is_known_copy, same_content, same_file, write_copy};

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("unspiv-share-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    pub fn put(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn export(root: &Path, model: &str, src: &Path, rel: &str) {
        let dest = root.join(model);
        std::fs::create_dir_all(&dest).unwrap();
        let pool = SharePool::new(&dest).unwrap();
        if !pool.place(src, Path::new(rel), |to| same_file(src, to)) {
            assert!(write_copy(src, &dest.join(rel)));
        }
    }

    #[test]
    fn moves_files_shared_by_two_models_into_shared() {
        let root = temp_root("move");
        let src = temp_root("move-src");
        put(&src.join("a.uexp"), b"same");
        put(&src.join("b.uexp"), b"same");
        put(&src.join("own.uexp"), b"own");
        export(&root, "A", &src.join("a.uexp"), "M/a.uexp");
        export(&root, "A", &src.join("own.uexp"), "M/own.uexp");
        export(&root, "B", &src.join("a.uexp"), "M/a.uexp");
        export(&root, "B", &src.join("b.uexp"), "M/b.uexp");
        export(&root, "C", &src.join("a.uexp"), "M/a.uexp");
        assert!(same_content(&src.join("a.uexp"), &root.join("_shared/M/a.uexp")));
        assert!(!root.join("A/M/a.uexp").exists());
        assert!(!root.join("B/M/a.uexp").exists());
        assert!(!root.join("C/M/a.uexp").exists());
        assert!(root.join("A/M/own.uexp").is_file());
        assert!(root.join("B/M/b.uexp").is_file());
        assert!(!root.join("_shared/M/b.uexp").exists());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn keeps_same_path_with_different_content() {
        let root = temp_root("differ");
        let src = temp_root("differ-src");
        put(&src.join("1/x.bin"), b"one");
        put(&src.join("2/x.bin"), b"two");
        export(&root, "A", &src.join("1/x.bin"), "x.bin");
        export(&root, "B", &src.join("2/x.bin"), "x.bin");
        assert!(!root.join("_shared").exists());
        assert!(same_content(&root.join("A/x.bin"), &src.join("1/x.bin")));
        assert!(same_content(&root.join("B/x.bin"), &src.join("2/x.bin")));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn copies_of_an_unchanged_source_are_known_without_reading() {
        let root = temp_root("known");
        let src = temp_root("known-src");
        put(&src.join("x.bin"), b"one");
        put(&src.join("other.bin"), b"one");
        export(&root, "A", &src.join("x.bin"), "x.bin");
        assert!(is_known_copy(&src.join("x.bin"), &root.join("A/x.bin")));
        export(&root, "B", &src.join("x.bin"), "x.bin");
        let shared = root.join("_shared/x.bin");
        assert!(is_known_copy(&src.join("x.bin"), &shared));
        assert!(!is_known_copy(&src.join("other.bin"), &shared));
        put(&src.join("x.bin"), b"longer");
        assert!(!is_known_copy(&src.join("x.bin"), &shared));
        export(&root, "C", &src.join("x.bin"), "x.bin");
        assert_eq!(std::fs::read(root.join("C/x.bin")).unwrap(), b"longer");
        assert_eq!(std::fs::read(&shared).unwrap(), b"one");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn removes_emptied_folders() {
        let root = temp_root("prune");
        let src = temp_root("prune-src");
        put(&src.join("x.bin"), b"x");
        export(&root, "A", &src.join("x.bin"), "d/e/x.bin");
        export(&root, "B", &src.join("x.bin"), "d/e/x.bin");
        assert!(root.join("_shared/d/e/x.bin").is_file());
        assert!(root.join("A").is_dir());
        assert!(!root.join("A/d").exists());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }
}

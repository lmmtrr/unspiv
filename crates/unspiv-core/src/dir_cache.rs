use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::index::{Reader, Writer};

const MAGIC: &[u8; 8] = b"UNSPVDIR";
const FORMAT: u64 = 1;
const MIN_DIRS: usize = 200;
const SETTLED_TICKS: i64 = 2 * 10_000_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct DirStamp {
    pub(crate) id: u64,
    pub(crate) written: i64,
    pub(crate) changed: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CachedFile {
    pub(crate) name: String,
    pub(crate) size: u64,
    pub(crate) mtime: i64,
}

type CachedDir = (DirStamp, Vec<CachedFile>);

pub(crate) struct DirCache {
    file: PathBuf,
    now: i64,
    old: HashMap<String, CachedDir>,
    seen: Mutex<Seen>,
}

#[derive(Default)]
struct Seen {
    dirs: Vec<(String, CachedDir)>,
    reused: usize,
}

impl DirCache {
    pub(crate) fn open(cache_dir: &Path, root: &Path, now: i64) -> DirCache {
        let file = crate::index::cache_file_in(cache_dir, root).with_extension("dirs");
        let old = std::fs::read(&file).ok().and_then(|bytes| decode(&bytes)).unwrap_or_default();
        DirCache { file, now, old, seen: Mutex::default() }
    }

    pub(crate) fn find(&self, rel: &str, stamp: DirStamp) -> Option<Vec<CachedFile>> {
        let found = self.old.get(rel).filter(|(old, _)| *old == stamp)?;
        let mut seen = self.seen.lock().unwrap();
        seen.reused += 1;
        seen.dirs.push((rel.to_string(), found.clone()));
        Some(found.1.clone())
    }

    pub(crate) fn add(&self, rel: &str, stamp: DirStamp, files: Vec<CachedFile>) {
        if stamp.written.max(stamp.changed) + SETTLED_TICKS < self.now {
            self.seen.lock().unwrap().dirs.push((rel.to_string(), (stamp, files)));
        }
    }

    pub(crate) fn save(self) {
        let seen = self.seen.into_inner().unwrap();
        if seen.dirs.len() < MIN_DIRS {
            return;
        }
        let result = if seen.reused == seen.dirs.len() && seen.reused == self.old.len() {
            std::fs::File::options().write(true).open(&self.file).and_then(|f| f.set_modified(std::time::SystemTime::now()))
        } else {
            write(&self.file, &encode(&seen.dirs))
        };
        if let Err(e) = result {
            eprintln!("[unspiv-core] failed to update folder cache {}: {}", self.file.display(), e);
        }
    }
}

fn write(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("dirs-tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(tmp, file)
}

fn encode(dirs: &[(String, CachedDir)]) -> Vec<u8> {
    let mut w = Writer(MAGIC.to_vec());
    w.uint(FORMAT);
    w.uint(dirs.len() as u64);
    for (rel, (stamp, files)) in dirs {
        w.str(rel);
        w.uint(stamp.id);
        w.int(stamp.written);
        w.int(stamp.changed);
        w.uint(files.len() as u64);
        for file in files {
            w.str(&file.name);
            w.uint(file.size);
            w.int(file.mtime);
        }
    }
    w.0
}

fn decode(bytes: &[u8]) -> Option<HashMap<String, CachedDir>> {
    let mut r = Reader { bytes: bytes.strip_prefix(MAGIC)?, pos: 0 };
    if r.uint()? != FORMAT {
        return None;
    }
    let dirs = r.list(|r| {
        let rel = r.str()?;
        let stamp = DirStamp { id: r.uint()?, written: r.int()?, changed: r.int()? };
        Some((rel, (stamp, r.list(|r| Some(CachedFile { name: r.str()?, size: r.uint()?, mtime: r.int()? }))?)))
    })?;
    Some(dirs.into_iter().collect())
}

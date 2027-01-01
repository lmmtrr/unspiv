use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;

use rayon::prelude::*;

use crate::dir_cache::{CachedFile, DirCache, DirStamp};
use crate::index::{CRI_FORMAT, FileRecord, IMAGE_USES_FORMAT, INDEX_FORMAT, IgnoredFile, Index, LIVE2D_FORMAT, MODEL_FILE_FORMAT, PREFABS_FORMAT, RIG_FORMAT, SCENE_MODELS_FORMAT};

pub const SNIFF_LEN: usize = 256;

pub trait Scanner: Send + Sync {
    fn id(&self) -> &'static str;
    fn sniff(&self, path: &Path, head: &[u8]) -> bool;
    fn scan(&self, path: &Path, record: &mut FileRecord) -> Result<(), String>;
    fn scan_open(&self, path: &Path, _head: &[u8], file: std::fs::File, record: &mut FileRecord) -> Result<(), String> {
        drop(file);
        self.scan(path, record)
    }
    fn scan_bytes(&self, path: &Path, _bytes: &[u8], _record: &mut FileRecord) -> Result<(), String> {
        Err(format!("{}: cannot be scanned from memory", path.display()))
    }
}

#[derive(Clone, Debug, Default)]
pub struct ScanOptions {
    pub cache_dir: Option<PathBuf>,
    pub jobs: usize,
    pub cancel: Option<Arc<AtomicBool>>,
}

impl ScanOptions {
    fn cancelled(&self) -> bool {
        self.cancel.as_ref().is_some_and(|c| c.load(Ordering::Relaxed))
    }
}

pub struct ScanOutput {
    pub index: Index,
    pub scanned: usize,
    pub reused: usize,
    pub ignored: usize,
}

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "__MACOSX", "target"];

pub fn list_files(dir: &Path) -> Vec<PathBuf> {
    list_file_entries(dir).into_iter().map(|f| f.path).collect()
}

#[derive(Clone)]
pub struct ListedFile {
    pub path: PathBuf,
    pub size: u64,
    pub mtime: i64,
}

pub fn list_file_entries(dir: &Path) -> Vec<ListedFile> {
    list_entries(dir, None, &|| true)
}

type Gate = dyn Fn() -> bool + Send + Sync;

fn list_entries(dir: &Path, cache_dir: Option<&Path>, may_go_on: &Gate) -> Vec<ListedFile> {
    let Ok(real) = std::fs::canonicalize(dir) else { return Vec::new() };
    let cache = cache_dir.filter(|_| keeps_dir_times(&real)).map(|cache| DirCache::open(cache, &strip_verbatim(real.clone()), filetime_now()));
    let walker = Walker { root: dir, visited: std::sync::Mutex::default(), cache, may_go_on };
    let files = walker.walk(dir, real, 0, false);
    if let Some(cache) = walker.cache
        && may_go_on()
    {
        cache.save();
    }
    files
}

struct SubDir {
    path: PathBuf,
    real: PathBuf,
    id: u64,
    is_linked: bool,
}

struct Walker<'a> {
    root: &'a Path,
    visited: std::sync::Mutex<std::collections::HashSet<PathBuf>>,
    cache: Option<DirCache>,
    may_go_on: &'a Gate,
}

impl Walker<'_> {
    fn walk(&self, dir: &Path, real: PathBuf, id: u64, is_linked: bool) -> Vec<ListedFile> {
        if !(self.may_go_on)() || !self.visited.lock().unwrap().insert(real.clone()) {
            return Vec::new();
        }
        let opened = OpenDir::open(dir);
        let cache = self.cache.as_ref().filter(|_| !is_linked).and_then(|cache| {
            let (written, changed) = opened.times()?;
            Some((cache, dir.strip_prefix(self.root).ok()?.to_str()?, DirStamp { id, written, changed }))
        });
        if let Some(files) = cache.and_then(|(cache, rel, stamp)| cache.find(rel, stamp)) {
            return files.into_iter().map(|f| ListedFile { path: dir.join(f.name), size: f.size, mtime: f.mtime }).collect();
        }
        let entries = opened.entries(dir, self.may_go_on);
        if !(self.may_go_on)() {
            return Vec::new();
        }
        if let Some((cache, rel, stamp)) = cache
            && let Some(files) = entries.iter().map(cached_media).collect()
        {
            cache.add(rel, stamp, files);
        }
        let mut items: Vec<Option<ListedFile>> = Vec::new();
        let mut dirs: Vec<(usize, SubDir)> = Vec::new();
        for e in entries {
            let p = dir.join(&e.name);
            let (kind, size, mtime) = match e.kind {
                EntryKind::Link => match std::fs::metadata(&p) {
                    Ok(meta) if meta.is_dir() => (EntryKind::Link, 0, 0),
                    Ok(meta) if meta.is_file() => (EntryKind::File, meta.len(), mtime_secs(&meta)),
                    _ => continue,
                },
                kind => (kind, e.size, e.mtime),
            };
            if kind == EntryKind::File {
                items.push(Some(ListedFile { path: p, size, mtime }));
                continue;
            }
            if SKIP_DIRS.iter().any(|s| e.name == *s) {
                continue;
            }
            let child_real = if kind == EntryKind::Link { std::fs::canonicalize(&p) } else { Ok(real.join(&e.name)) };
            let Ok(child_real) = child_real else { continue };
            items.push(None);
            dirs.push((dirs.len(), SubDir { path: p, real: child_real, id: e.id, is_linked: is_linked || kind == EntryKind::Link }));
        }
        if dirs.is_empty() {
            return items.into_iter().flatten().collect();
        }
        dirs.sort_by_key(|(_, d)| d.id);
        let mut subs: Vec<(usize, Vec<ListedFile>)> = dirs.into_iter().par_bridge().map(|(at, d)| (at, self.walk(&d.path, d.real, d.id, d.is_linked))).collect();
        subs.sort_unstable_by_key(|(at, _)| *at);
        let mut subs = subs.into_iter().map(|(_, files)| files);
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            match item {
                Some(f) => out.push(f),
                None => out.extend(subs.next().unwrap_or_default()),
            }
        }
        out
    }
}

fn cached_media(e: &DirEntryInfo) -> Option<CachedFile> {
    let is_media = e.kind == EntryKind::File && media_ext(Path::new(&e.name)).is_some();
    is_media.then(|| Some(CachedFile { name: e.name.to_str()?.to_string(), size: e.size, mtime: e.mtime }))?
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    File,
    Dir,
    Link,
}

struct DirEntryInfo {
    name: std::ffi::OsString,
    kind: EntryKind,
    size: u64,
    mtime: i64,
    id: u64,
}

fn read_dir_entries(dir: &Path) -> Vec<DirEntryInfo> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    rd.flatten()
        .filter_map(|e| {
            let ft = e.file_type().ok()?;
            if ft.is_symlink() {
                return Some(DirEntryInfo { name: e.file_name(), kind: EntryKind::Link, size: 0, mtime: 0, id: 0 });
            }
            let meta = e.metadata().ok()?;
            let kind = if meta.is_dir() {
                EntryKind::Dir
            } else if meta.is_file() {
                EntryKind::File
            } else {
                return None;
            };
            Some(DirEntryInfo { name: e.file_name(), kind, size: meta.len(), mtime: mtime_secs(&meta), id: 0 })
        })
        .collect()
}

#[cfg(not(windows))]
struct OpenDir;

#[cfg(not(windows))]
impl OpenDir {
    fn open(_dir: &Path) -> OpenDir {
        OpenDir
    }

    fn times(&self) -> Option<(i64, i64)> {
        None
    }

    fn entries(self, dir: &Path, _may_go_on: &Gate) -> Vec<DirEntryInfo> {
        read_dir_entries(dir)
    }
}

#[cfg(not(windows))]
fn keeps_dir_times(_real: &Path) -> bool {
    false
}

#[cfg(windows)]
struct OpenDir(Option<std::fs::File>);

#[cfg(windows)]
impl OpenDir {
    fn open(dir: &Path) -> OpenDir {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES};
        OpenDir(std::fs::OpenOptions::new().access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(dir).ok())
    }

    fn times(&self) -> Option<(i64, i64)> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandleEx};
        let mut info: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<FILE_BASIC_INFO>() as u32;
        let is_read = unsafe { GetFileInformationByHandleEx(self.0.as_ref()?.as_raw_handle(), FileBasicInfo, (&raw mut info).cast(), size) } != 0;
        is_read.then_some((info.LastWriteTime, info.ChangeTime))
    }

    fn entries(self, dir: &Path, may_go_on: &Gate) -> Vec<DirEntryInfo> {
        self.0.and_then(|handle| win_dir_entries(handle, may_go_on)).unwrap_or_else(|| read_dir_entries(dir))
    }
}

#[cfg(windows)]
fn keeps_dir_times(real: &Path) -> bool {
    use std::os::windows::io::AsRawHandle;
    use std::path::{Component, Prefix};
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::GetVolumeInformationByHandleW;
    let is_local = matches!(real.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::VerbatimDisk(_) | Prefix::Disk(_)));
    let Some(handle) = OpenDir::open(real).0.filter(|_| is_local) else { return false };
    let mut name = [0u16; 16];
    let is_read = unsafe { GetVolumeInformationByHandleW(handle.as_raw_handle(), null_mut(), 0, null_mut(), null_mut(), null_mut(), name.as_mut_ptr(), name.len() as u32) } != 0;
    let name = String::from_utf16_lossy(&name);
    is_read && matches!(name.trim_end_matches('\0'), "NTFS" | "ReFS")
}

const UNIX_EPOCH_FILETIME: i64 = 116_444_736_000_000_000;

fn filetime_now() -> i64 {
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    UNIX_EPOCH_FILETIME + (now.as_nanos() / 100) as i64
}

#[cfg(windows)]
fn win_dir_entries(handle: std::fs::File, may_go_on: &Gate) -> Option<Vec<DirEntryInfo>> {
    use std::mem::offset_of;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, GetLastError};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ID_BOTH_DIR_INFO, FileIdBothDirectoryInfo, GetFileInformationByHandleEx,
    };
    const NAME_SURROGATE: u32 = 0x2000_0000;
    const RECORD_NUMBER: u64 = (1 << 48) - 1;
    let mut buffer = vec![0u64; 8 << 10];
    let mut entries = Vec::new();
    while may_go_on() {
        let size = (buffer.len() * 8) as u32;
        if unsafe { GetFileInformationByHandleEx(handle.as_raw_handle(), FileIdBothDirectoryInfo, buffer.as_mut_ptr().cast(), size) } == 0 {
            return matches!(unsafe { GetLastError() }, ERROR_NO_MORE_FILES | ERROR_FILE_NOT_FOUND).then_some(entries);
        }
        let mut at = 0;
        loop {
            let entry = unsafe { buffer.as_ptr().cast::<u8>().add(at) };
            let info = unsafe { entry.cast::<FILE_ID_BOTH_DIR_INFO>().read_unaligned() };
            let name = unsafe { std::slice::from_raw_parts(entry.add(offset_of!(FILE_ID_BOTH_DIR_INFO, FileName)).cast::<u16>(), info.FileNameLength as usize / 2) };
            if name != [b'.' as u16] && name != [b'.' as u16, b'.' as u16] {
                let kind = if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 && info.EaSize & NAME_SURROGATE != 0 {
                    EntryKind::Link
                } else if info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
                    EntryKind::Dir
                } else {
                    EntryKind::File
                };
                let mtime = (info.LastWriteTime - UNIX_EPOCH_FILETIME).max(0) / 10_000_000;
                entries.push(DirEntryInfo { name: std::ffi::OsString::from_wide(name), kind, size: info.EndOfFile as u64, mtime, id: info.FileId as u64 & RECORD_NUMBER });
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            at += info.NextEntryOffset as usize;
        }
    }
    Some(Vec::new())
}

#[derive(Default)]
pub struct Listing {
    walked: std::sync::Mutex<Vec<(PathBuf, PathBuf, std::sync::Arc<Vec<ListedFile>>)>>,
    cache_dir: Option<PathBuf>,
    remembered: std::sync::Mutex<Option<Index>>,
    gate: Option<Box<Gate>>,
}

fn partial_mark(cache_file: &Path) -> PathBuf {
    cache_file.with_extension("partial")
}

fn yield_to_others() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
        SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}

fn give_way_to_ui() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
}

pub fn worker_pool() -> rayon::ThreadPoolBuilder {
    rayon::ThreadPoolBuilder::new().start_handler(|_| give_way_to_ui())
}

pub fn run_quietly<T: Send>(run: impl FnOnce() -> T + Send) -> Result<T, String> {
    let pool = rayon::ThreadPoolBuilder::new().num_threads(1).start_handler(|_| yield_to_others()).build().map_err(|e| e.to_string())?;
    Ok(pool.install(run))
}

pub fn differs_from(index: &Index, dir: &Path, files: &[ListedFile]) -> bool {
    let known: std::collections::HashMap<&str, (u64, i64)> =
        index.records.iter().map(|r| (r.path.as_str(), (r.size, r.mtime))).chain(index.ignored.iter().map(|f| (f.path.as_str(), (f.size, f.mtime)))).collect();
    known.len() != files.len() || files.par_iter().any(|f| known.get(rel_path(dir, &f.path).as_str()) != Some(&(f.size, f.mtime)))
}

impl Listing {
    pub fn with_gate(self, may_go_on: impl Fn() -> bool + Send + Sync + 'static) -> Listing {
        Listing { gate: Some(Box::new(may_go_on)), ..self }
    }

    pub fn remember(&self, dir: &Path, accepts: impl Fn(&Path) -> bool) -> bool {
        let Some(cache_dir) = &self.cache_dir else { return false };
        let Ok(real) = std::fs::canonicalize(dir).map(strip_verbatim) else { return false };
        let cache_file = crate::index::cache_file_in(cache_dir, &real);
        if partial_mark(&cache_file).exists() {
            return false;
        }
        let Some(index) = Index::load(&cache_file).filter(|i| i.root == real && !i.records.is_empty()) else { return false };
        let file = |path: &str, size: u64, mtime: i64| ListedFile { path: dir.join(path.replace('/', std::path::MAIN_SEPARATOR_STR)), size, mtime };
        let files: Vec<ListedFile> =
            index.records.iter().map(|r| file(&r.path, r.size, r.mtime)).chain(index.ignored.iter().map(|f| file(&f.path, f.size, f.mtime))).collect();
        if !files.iter().all(|f| accepts(&f.path)) {
            return false;
        }
        self.walked.lock().unwrap().push((real, dir.to_path_buf(), std::sync::Arc::new(files)));
        *self.remembered.lock().unwrap() = Some(index);
        true
    }

    fn take_index(&self, root: &Path) -> Option<Index> {
        self.remembered.lock().unwrap().take_if(|index| index.root == root)
    }

    pub fn cached(cache_dir: Option<PathBuf>) -> Listing {
        Listing { cache_dir, ..Listing::default() }
    }

    pub fn files(&self, dir: &Path) -> Vec<ListedFile> {
        let Ok(real) = std::fs::canonicalize(dir).map(strip_verbatim) else { return Vec::new() };
        let covers = |r: &PathBuf| real.strip_prefix(r).is_ok_and(|rel| !rel.components().any(|c| SKIP_DIRS.iter().any(|s| c.as_os_str() == *s)));
        let hit = self.walked.lock().unwrap().iter().find(|(r, _, _)| covers(r)).cloned();
        let (root_real, root, files) = hit.unwrap_or_else(|| {
            let entry = (real.clone(), dir.to_path_buf(), std::sync::Arc::new(list_entries(dir, self.cache_dir.as_deref(), self.gate.as_deref().unwrap_or(&|| true))));
            self.walked.lock().unwrap().push(entry.clone());
            entry
        });
        if root.as_os_str() == dir.as_os_str() {
            return files.to_vec();
        }
        let sub = root.join(real.strip_prefix(&root_real).unwrap_or(Path::new("")));
        files
            .iter()
            .filter_map(|f| {
                let rel = f.path.strip_prefix(&sub).ok()?;
                Some(ListedFile { path: dir.join(rel), ..f.clone() })
            })
            .collect()
    }
}

fn mtime_secs(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64)
}

const COMPANION_EXTS: &[&str] = &["uexp", "ubulk", "uptnl"];

fn is_companion_file(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| COMPANION_EXTS.iter().any(|c| e.eq_ignore_ascii_case(c)))
}

const MEDIA_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "tga", "dds", "psd", "wav", "mp3", "ogg", "flac", "aac", "m4a", "mp4", "webm", "mov", "mkv", "avi", "wmv",
];
const MEDIA_PROBES: usize = 16;

fn media_ext(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    MEDIA_EXTS.iter().find(|e| ext.eq_ignore_ascii_case(e)).copied()
}

fn plain_media_exts(paths: &[&Path], scanners: &[&dyn Scanner]) -> std::collections::HashSet<&'static str> {
    let mut by_ext: std::collections::HashMap<&'static str, Vec<&Path>> = std::collections::HashMap::new();
    for path in paths {
        if let Some(ext) = media_ext(path) {
            by_ext.entry(ext).or_default().push(path);
        }
    }
    by_ext
        .into_iter()
        .filter(|(_, found)| found.len() > MEDIA_PROBES)
        .filter(|(_, found)| !(0..MEDIA_PROBES).any(|i| is_scannable_file(found[i * (found.len() - 1) / (MEDIA_PROBES - 1)], scanners)))
        .map(|(ext, _)| ext)
        .collect()
}

const ORDER_MIN_FILES: usize = 1000;
const ORDER_PAIRS: usize = 32;

pub(crate) fn in_disk_order<T>(files: Vec<T>, path: impl Fn(&T) -> &PathBuf, mtime: impl Fn(&T) -> i64, position: impl Fn(&Path) -> Option<u64>) -> Vec<T> {
    if files.len() < ORDER_MIN_FILES {
        return files;
    }
    let mut by_time: Vec<usize> = (0..files.len()).collect();
    by_time.sort_by_key(|&i| mtime(&files[i]));
    let jump = |at: &dyn Fn(usize) -> usize| {
        let mut jumps: Vec<u64> = (0..ORDER_PAIRS)
            .map(|n| n * (files.len() - 2) / (ORDER_PAIRS - 1))
            .filter_map(|n| Some(position(path(&files[at(n)]))?.abs_diff(position(path(&files[at(n + 1)]))?)))
            .collect();
        jumps.sort_unstable();
        (jumps.len() > ORDER_PAIRS / 2).then(|| jumps[jumps.len() / 2])
    };
    let listed = jump(&|n| n);
    let timed = listed.and_then(|_| jump(&|n| by_time[n]));
    if !listed.zip(timed).is_some_and(|(listed, timed)| timed < listed / 2) {
        return files;
    }
    let mut files: Vec<Option<T>> = files.into_iter().map(Some).collect();
    by_time.into_iter().filter_map(|i| files[i].take()).collect()
}

#[cfg(not(windows))]
pub(crate) fn disk_position(_path: &Path) -> Option<u64> {
    None
}

#[cfg(windows)]
pub(crate) fn disk_position(path: &Path) -> Option<u64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::IO::DeviceIoControl;
    const FSCTL_GET_RETRIEVAL_POINTERS: u32 = 0x0009_0073;
    let file = std::fs::File::open(path).ok()?;
    let start = 0i64;
    let mut out = [0i64; 4];
    let mut len = 0u32;
    unsafe {
        DeviceIoControl(file.as_raw_handle(), FSCTL_GET_RETRIEVAL_POINTERS, (&raw const start).cast(), 8, out.as_mut_ptr().cast(), 32, &mut len, std::ptr::null_mut());
    }
    if len < 32 { None } else { u64::try_from(out[3]).ok() }
}

fn rel_path(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

fn read_head(path: &Path) -> std::io::Result<Vec<u8>> {
    open_head(path).map(|(_, head)| head)
}

fn open_head(path: &Path) -> std::io::Result<(std::fs::File, Vec<u8>)> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut buf = vec![0u8; SNIFF_LEN];
    let mut n = 0;
    while n < SNIFF_LEN {
        match f.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    buf.truncate(n);
    Ok((f, buf))
}

pub fn is_scannable_file(path: &Path, scanners: &[&dyn Scanner]) -> bool {
    !is_companion_file(path) && read_head(path).is_ok_and(|head| scanners.iter().any(|s| s.sniff(path, &head)))
}

pub fn scan_dir(
    root: &Path,
    scanners: &[&dyn Scanner],
    opts: &ScanOptions,
    progress: &(dyn Fn(usize, usize) + Sync),
) -> ScanOutput {
    scan_paths(&[root.to_path_buf()], scanners, opts, progress)
}

pub fn scan_files(files: &[PathBuf], scanners: &[&dyn Scanner]) -> ScanOutput {
    let files: Vec<PathBuf> = files.iter().map(|p| strip_verbatim(std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()))).collect();
    let parents: Vec<PathBuf> = files.iter().map(|p| p.parent().map(Path::to_path_buf).unwrap_or_else(|| p.clone())).collect();
    let root = common_ancestor(&parents);
    let scanned: Vec<Result<FileRecord, IgnoredFile>> = files
        .par_iter()
        .filter_map(|p| {
            let meta = std::fs::metadata(p).ok()?;
            let rel = rel_path(&root, p);
            let (size, mtime) = (meta.len(), mtime_secs(&meta));
            Some(scan_one(p, &rel, size, mtime, scanners).map_err(|cri| IgnoredFile { path: rel, size, mtime, cri }))
        })
        .collect();
    let (mut records, mut ignored_files): (Vec<_>, Vec<_>) = (Vec::new(), Vec::new());
    for r in scanned {
        match r {
            Ok(record) => records.push(record),
            Err(f) => ignored_files.push(f),
        }
    }
    records.sort_by(|a, b| a.path.cmp(&b.path));
    let (scanned, ignored) = (records.len(), ignored_files.len());
    ScanOutput { index: Index { format: INDEX_FORMAT, root, records, ignored: ignored_files }, scanned, reused: 0, ignored }
}

pub fn scan_paths(
    paths: &[PathBuf],
    scanners: &[&dyn Scanner],
    opts: &ScanOptions,
    progress: &(dyn Fn(usize, usize) + Sync),
) -> ScanOutput {
    scan_paths_listed(paths, scanners, opts, &Listing::cached(opts.cache_dir.clone()), progress)
}

pub fn scan_paths_listed(
    paths: &[PathBuf],
    scanners: &[&dyn Scanner],
    opts: &ScanOptions,
    listing: &Listing,
    progress: &(dyn Fn(usize, usize) + Sync),
) -> ScanOutput {
    let (single, mut targets): (Vec<PathBuf>, Vec<PathBuf>) =
        paths.iter().map(|p| strip_verbatim(std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()))).partition(|p| p.is_file());
    targets.sort();
    targets.dedup();
    let snapshot = targets.clone();
    targets.retain(|t| !snapshot.iter().any(|o| o != t && t.starts_with(o)));
    let mut single: Vec<PathBuf> = single.into_iter().filter(|f| !targets.iter().any(|t| f.starts_with(t))).collect();
    single.sort();
    single.dedup();
    let bases: Vec<PathBuf> =
        targets.iter().cloned().chain(single.iter().map(|f| f.parent().map(Path::to_path_buf).unwrap_or_else(|| f.clone()))).collect();
    let root = common_ancestor(&bases);
    let cache_file = opts.cache_dir.as_deref().filter(|_| single.is_empty()).map(|d| crate::index::cache_file_in(d, &root));
    let (old, files) = rayon::join(
        || cache_file.as_deref().and_then(|file| listing.take_index(&root).or_else(|| Index::load(file))).filter(|i| i.root == root).unwrap_or_default(),
        || {
            let mut files: Vec<ListedFile> = targets.iter().flat_map(|t| listing.files(t)).collect();
            files.extend(single.iter().filter_map(|f| {
                let meta = std::fs::metadata(f).ok()?;
                Some(ListedFile { path: f.clone(), size: meta.len(), mtime: mtime_secs(&meta) })
            }));
            files
        },
    );
    let games: Vec<String> = old.records.iter().filter(|r| r.is_player_root()).map(|r| r.path[..r.path.len() - r.file_name().len()].to_string()).collect();
    let is_in_game = |r: &FileRecord| games.iter().any(|dir| r.path.starts_with(dir));
    let is_outdated = |r: &FileRecord| {
        r.engine == crate::unity::scan::ENGINE_ID
            && ((old.format < SCENE_MODELS_FORMAT && is_in_game(r) && (r.has_type("SkinnedMeshRenderer") || !r.prefabs.is_empty()))
                || (old.format < PREFABS_FORMAT && r.types.is_empty())
                || (old.format < MODEL_FILE_FORMAT && r.has_type("GameObject") && r.has_type("Mesh") && r.has_type("SkinnedMeshRenderer"))
                || (old.format < RIG_FORMAT && (r.has_type("Mesh") || r.has_type("SkinnedMeshRenderer")))
                || (old.format < LIVE2D_FORMAT && r.has_hint(crate::unity::scan::HINT_LIVE2D))
                || (old.format < IMAGE_USES_FORMAT && crate::unity::image_uses::may_use_images(r)))
    };
    let old_ignored_len = old.ignored.len();
    let old_records_len = old.records.len();
    let mut old_ignored: std::collections::HashMap<String, IgnoredFile> = old.ignored.into_iter().map(|f| (f.path.clone(), f)).collect();
    let mut old_records: std::collections::HashMap<String, FileRecord> = old.records.into_iter().map(|r| (r.path.clone(), r)).collect();
    let mut records = Vec::new();
    let mut ignored_files = Vec::new();
    let mut todo = Vec::new();
    let mut newly_ignored = 0;
    let rels: Vec<String> = files.par_iter().map(|f| rel_path(&root, &f.path)).collect();
    for (ListedFile { path: p, size, mtime }, rel) in files.into_iter().zip(rels) {
        if let Some(r) = old_records.remove(rel.as_str()).filter(|r| r.size == size && r.mtime == mtime && r.error.is_none() && !is_outdated(r)) {
            records.push(r);
            continue;
        }
        if let Some(f) = old_ignored.remove(rel.as_str()).filter(|f| f.size == size && f.mtime == mtime && (old.format >= CRI_FORMAT || media_ext(&p).is_some() || is_companion_file(&p))) {
            ignored_files.push(f);
            continue;
        }
        if is_companion_file(&p) {
            newly_ignored += 1;
            ignored_files.push(IgnoredFile { path: rel, size, mtime, cri: None });
        } else {
            todo.push((p, rel, size, mtime));
        }
    }
    let plain = plain_media_exts(&todo.iter().map(|(p, ..)| p.as_path()).collect::<Vec<_>>(), scanners);
    let (skipped, todo): (Vec<_>, Vec<_>) = todo.into_iter().partition(|(p, ..)| media_ext(p).is_some_and(|ext| plain.contains(ext)));
    newly_ignored += skipped.len();
    ignored_files.extend(skipped.into_iter().map(|(_, path, size, mtime)| IgnoredFile { path, size, mtime, cri: None }));
    let todo = in_disk_order(todo, |(p, ..)| p, |(_, _, _, mtime)| *mtime, disk_position);
    let reused = records.len();
    let total = todo.len();
    let done = AtomicUsize::new(0);
    let run = || {
        todo.iter()
            .par_bridge()
            .filter_map(|(p, rel, size, mtime)| {
                if opts.cancelled() {
                    return None;
                }
                let r = scan_one(p, rel, *size, *mtime, scanners)
                    .map_err(|cri| IgnoredFile { path: rel.clone(), size: *size, mtime: *mtime, cri });
                progress(done.fetch_add(1, Ordering::Relaxed) + 1, total);
                Some(r)
            })
            .collect::<Vec<_>>()
    };
    let trips = unityfs::pressure::trips();
    let scanned_records = if opts.jobs > 0 {
        worker_pool().num_threads(opts.jobs).build().unwrap().install(run)
    } else {
        run()
    };
    let mut scanned = 0;
    for r in scanned_records {
        match r {
            Ok(record) => {
                scanned += 1;
                records.push(record);
            }
            Err(f) => {
                newly_ignored += 1;
                ignored_files.push(f);
            }
        }
    }
    records.sort_by(|a, b| a.path.cmp(&b.path));
    ignored_files.sort_by(|a, b| a.path.cmp(&b.path));
    let changed = scanned > 0
        || newly_ignored > 0
        || records.len() != old_records_len
        || ignored_files.len() != old_ignored_len;
    let ignored = ignored_files.len();
    let index = Index { format: INDEX_FORMAT, root, records, ignored: ignored_files };
    if let Some(cache) = cache_file.as_ref().filter(|_| unityfs::pressure::trips() == trips) {
        let result = if changed {
            index.save(cache)
        } else {
            std::fs::File::options().write(true).open(cache).and_then(|f| f.set_modified(std::time::SystemTime::now()))
        };
        if let Err(e) = result {
            eprintln!("[unspiv-core] failed to update index cache {}: {}", cache.display(), e);
        }
        let mark = partial_mark(cache);
        if opts.cancelled() {
            let _ = std::fs::write(mark, []);
        } else {
            let _ = std::fs::remove_file(mark);
        }
    }
    ScanOutput { index, scanned, reused, ignored }
}

pub struct PackedSource<'a> {
    pub root: &'a Path,
    pub stamp: u64,
    pub files: &'a [(String, u64)],
    pub read: &'a (dyn Fn(&str) -> Result<Vec<u8>, String> + Sync),
    pub cancel: Option<&'a AtomicBool>,
}

pub fn scan_packed(source: &PackedSource, scanner: &dyn Scanner, cache_dir: Option<&Path>, progress: &(dyn Fn(usize, usize) + Sync)) -> ScanOutput {
    let cache_file = cache_dir.map(|d| crate::index::cache_file_in(d, Path::new(&format!("packed:{:016x}", source.stamp))));
    if let Some(mut index) = cache_file.as_deref().and_then(Index::load) {
        let _ = cache_file.as_deref().map(|cache| std::fs::File::options().write(true).open(cache).and_then(|f| f.set_modified(std::time::SystemTime::now())));
        index.root = source.root.to_path_buf();
        index.format = INDEX_FORMAT;
        let reused = index.records.len();
        return ScanOutput { index, scanned: 0, reused, ignored: 0 };
    }
    let cancelled = || source.cancel.is_some_and(|c| c.load(Ordering::Relaxed));
    let total = source.files.len();
    let done = AtomicUsize::new(0);
    let mut records: Vec<FileRecord> = source
        .files
        .iter()
        .par_bridge()
        .filter_map(|(rel, size)| {
            if cancelled() {
                return None;
            }
            let mut record = FileRecord { path: rel.clone(), size: *size, engine: scanner.id().to_string(), ..Default::default() };
            let scan = || (source.read)(rel).and_then(|bytes| scanner.scan_bytes(Path::new(rel), &bytes, &mut record));
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(scan));
            record.error = result.unwrap_or_else(|_| Err("parser panicked".to_string())).err();
            progress(done.fetch_add(1, Ordering::Relaxed) + 1, total);
            Some(record)
        })
        .collect();
    records.sort_by(|a, b| a.path.cmp(&b.path));
    let index = Index { format: INDEX_FORMAT, root: source.root.to_path_buf(), records, ignored: Vec::new() };
    if let Some(Err(e)) = cache_file.as_deref().filter(|_| !cancelled()).map(|cache| index.save(cache)) {
        eprintln!("[unspiv-core] failed to save the packed index cache: {}", e);
    }
    ScanOutput { index, scanned: total, reused: 0, ignored: 0 }
}

impl ScanOutput {
    pub fn merge(self, other: ScanOutput) -> ScanOutput {
        if self.index.records.is_empty() {
            return ScanOutput { ignored: self.ignored + other.ignored, ..other };
        }
        if other.index.records.is_empty() {
            return self;
        }
        let root = common_ancestor(&[self.index.root.clone(), other.index.root.clone()]);
        let mut records = Vec::with_capacity(self.index.records.len() + other.index.records.len());
        let mut ignored = Vec::new();
        for index in [self.index, other.index] {
            let prefix = rel_path(&root, &index.root);
            let rebase = |path: String| if prefix.is_empty() { path } else { format!("{}/{}", prefix.trim_end_matches('/'), path) };
            records.extend(index.records.into_iter().map(|r| FileRecord { path: rebase(r.path), ..r }));
            ignored.extend(index.ignored.into_iter().map(|f| IgnoredFile { path: rebase(f.path), ..f }));
        }
        records.sort_by(|a, b| a.path.cmp(&b.path));
        let index = Index { format: INDEX_FORMAT, root, records, ignored };
        ScanOutput { index, scanned: self.scanned + other.scanned, reused: self.reused + other.reused, ignored: self.ignored + other.ignored }
    }
}

const CUE_SHEET_HEAD: u64 = 4096;

fn cri_kind(head: &[u8], file: &std::fs::File) -> Option<&'static str> {
    use std::io::Read;
    if head.starts_with(b"@UTF") {
        let mut start = head.to_vec();
        file.take(CUE_SHEET_HEAD).read_to_end(&mut start).ok()?;
        return start.windows(13).any(|w| w == b"WaveformTable").then_some("acb");
    }
    if head.starts_with(b"AFS2") {
        return Some("awb");
    }
    if head.starts_with(b"CRID") {
        return Some("usm");
    }
    if head.len() >= 4 && head[..4].iter().map(|b| b & 0x7f).eq(*b"HCA\0") {
        return Some("hca");
    }
    let mark = head.get(2..4).filter(|_| head.starts_with(&[0x80, 0])).map(|n| usize::from(u16::from_be_bytes([n[0], n[1]])))?;
    (head.get(mark.checked_sub(2)?..mark + 4)? == b"(c)CRI").then_some("adx")
}

fn scan_one(path: &Path, rel: &str, size: u64, mtime: i64, scanners: &[&dyn Scanner]) -> Result<FileRecord, Option<String>> {
    let (file, head) = open_head(path).map_err(|_| None)?;
    let Some(scanner) = scanners.iter().find(|s| s.sniff(path, &head)) else {
        return Err(cri_kind(&head, &file).map(str::to_string));
    };
    let mut record = FileRecord {
        path: rel.to_string(),
        size,
        mtime,
        engine: scanner.id().to_string(),
        ..Default::default()
    };
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| scanner.scan_open(path, &head, file, &mut record)));
    match result {
        Ok(Ok(())) => {}
        Ok(Err(e)) => record.error = Some(e),
        Err(_) => record.error = Some("parser panicked".to_string()),
    }
    Ok(record)
}

fn common_ancestor(paths: &[PathBuf]) -> PathBuf {
    let Some(first) = paths.first() else { return PathBuf::new() };
    let mut acc = first.clone();
    for p in &paths[1..] {
        while !p.starts_with(&acc) {
            if !acc.pop() {
                return PathBuf::new();
            }
        }
    }
    acc
}

fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => p,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn listing_reuses_walk_for_subdirectories() {
        let base = std::env::temp_dir().join(format!("unspiv-listing-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("a/b")).unwrap();
        std::fs::write(base.join("a/b/x.txt"), b"x").unwrap();
        std::fs::write(base.join("y.txt"), b"y").unwrap();
        let listing = Listing::default();
        let mut all: Vec<PathBuf> = listing.files(&base).into_iter().map(|f| f.path).collect();
        all.sort();
        std::fs::write(base.join("a/new.txt"), b"n").unwrap();
        let sub: Vec<PathBuf> = listing.files(&base.join("a")).into_iter().map(|f| f.path).collect();
        let fresh = Listing::default().files(&base.join("a")).len();
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(all, [base.join("a/b/x.txt"), base.join("y.txt")]);
        assert_eq!(sub, [base.join("a").join("b/x.txt")]);
        assert_eq!(fresh, 2);
    }

    struct TxtScanner(AtomicUsize);

    impl Scanner for TxtScanner {
        fn id(&self) -> &'static str {
            "txt"
        }
        fn sniff(&self, path: &Path, _head: &[u8]) -> bool {
            self.0.fetch_add(1, Ordering::Relaxed);
            path.extension().is_some_and(|e| e == "txt")
        }
        fn scan(&self, _path: &Path, _record: &mut FileRecord) -> Result<(), String> {
            Ok(())
        }
    }

    #[cfg(unix)]
    #[test]
    fn list_files_survives_symlink_loops_and_skips_dirs() {
        let base = std::env::temp_dir().join(format!("unspiv-walk-test-{}", std::process::id()));
        let sub = base.join("sub");
        std::fs::create_dir_all(sub.join("__MACOSX")).unwrap();
        std::fs::write(sub.join("a.txt"), b"a").unwrap();
        std::fs::write(sub.join("__MACOSX").join("._a.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(&base, sub.join("loop")).unwrap();
        assert_eq!(list_files(&base), vec![sub.join("a.txt")]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[test]
    fn unchanged_media_folders_are_listed_from_the_cache() {
        let temp = tempdir("dir-cache");
        let (data, cache) = (temp.join("data"), temp.join("cache"));
        for i in 0..210 {
            std::fs::create_dir_all(data.join(i.to_string())).unwrap();
            std::fs::write(data.join(format!("{i}/a.png")), b"a").unwrap();
        }
        std::fs::write(data.join("1/b.txt"), b"b").unwrap();
        let list = || {
            let mut files: Vec<(String, u64)> = list_entries(&data, Some(&cache), &|| true).into_iter().map(|f| (rel_path(&data, &f.path), f.size)).collect();
            files.sort();
            files
        };
        let is_saved = || std::fs::read_dir(&cache).is_ok_and(|mut files| files.next().is_some());
        let first = list();
        assert_eq!((first.len(), is_saved()), (211, false));
        std::thread::sleep(std::time::Duration::from_millis(2100));
        assert!(list() == first && is_saved());
        std::fs::write(data.join("0/a.png"), b"larger").unwrap();
        std::fs::write(data.join("1/b.txt"), b"larger").unwrap();
        std::fs::write(data.join("2/new.txt"), b"new").unwrap();
        std::fs::remove_file(data.join("3/a.png")).unwrap();
        std::fs::remove_dir_all(data.join("4")).unwrap();
        assert!(list_entries(&data, Some(&cache), &|| false).is_empty());
        let second = list();
        let size = |name: &str| second.iter().find(|(path, _)| path == name).map(|(_, size)| *size);
        assert_eq!([size("0/a.png"), size("1/b.txt"), size("2/new.txt"), size("3/a.png"), size("4/a.png")], [Some(1), Some(6), Some(3), None, None]);
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[cfg(windows)]
    fn tempdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("unspiv-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_folder_opens_from_its_last_complete_listing() {
        let base = std::env::temp_dir().join(format!("unspiv-scan-remember-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (data, cache) = (base.join("data"), base.join("cache"));
        std::fs::create_dir_all(data.join("sub")).unwrap();
        for name in ["a.txt", "sub/b.txt", "sub/c.dat"] {
            std::fs::write(data.join(name), b"a").unwrap();
        }
        let scanner = TxtScanner(AtomicUsize::new(0));
        let scan = |listing: &Listing, stop: bool| {
            let cancel = Arc::new(AtomicBool::new(false));
            let opts = ScanOptions { cache_dir: Some(cache.clone()), jobs: 1, cancel: Some(cancel.clone()) };
            scan_paths_listed(std::slice::from_ref(&data), &[&scanner], &opts, listing, &|_, _| cancel.store(stop, Ordering::Relaxed))
        };
        let listing = || Listing::cached(Some(cache.clone()));
        assert!(!listing().remember(&data, |_| true));
        scan(&listing(), true);
        assert!(!listing().remember(&data, |_| true));
        let index = scan(&listing(), false).index;
        assert!(!differs_from(&index, &data, &list_file_entries(&data)));
        std::fs::write(data.join("new.txt"), b"a").unwrap();
        assert!(!listing().remember(&data, |path| path.extension().is_some_and(|ext| ext == "txt")));
        let remembered = listing();
        assert!(remembered.remember(&data, |_| true));
        let again = scan(&remembered, false);
        assert_eq!((again.scanned, again.index.records.len()), (0, 2));
        assert!(differs_from(&again.index, &data, &list_file_entries(&data)));
        assert_eq!(scan(&listing(), false).scanned, 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_cancelled_scan_keeps_what_it_has_read() {
        let base = std::env::temp_dir().join(format!("unspiv-scan-cancel-{}", std::process::id()));
        let (data, cache) = (base.join("data"), base.join("cache"));
        std::fs::create_dir_all(&data).unwrap();
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(data.join(name), b"a").unwrap();
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let opts = ScanOptions { cache_dir: Some(cache), jobs: 1, cancel: Some(cancel.clone()) };
        let scanner = TxtScanner(AtomicUsize::new(0));
        let first = scan_paths(std::slice::from_ref(&data), &[&scanner], &opts, &|_, _| cancel.store(true, Ordering::Relaxed));
        assert_eq!(first.scanned, 1);
        cancel.store(false, Ordering::Relaxed);
        let second = scan_paths(std::slice::from_ref(&data), &[&scanner], &opts, &|_, _| {});
        assert_eq!((second.scanned, second.reused), (2, 1));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn an_older_index_rereads_only_files_that_may_hold_model_files() {
        let base = std::env::temp_dir().join(format!("unspiv-scan-upgrade-{}", std::process::id()));
        let (data, cache) = (base.join("data"), base.join("cache"));
        std::fs::create_dir_all(&data).unwrap();
        for name in ["model.txt", "prefab.txt", "texture.txt"] {
            std::fs::write(data.join(name), b"a").unwrap();
        }
        let opts = ScanOptions { cache_dir: Some(cache.clone()), jobs: 1, cancel: None };
        let scanner = TxtScanner(AtomicUsize::new(0));
        let mut index = scan_paths(std::slice::from_ref(&data), &[&scanner], &opts, &|_, _| {}).index;
        index.format = MODEL_FILE_FORMAT - 1;
        for record in &mut index.records {
            let types: &[&str] = match record.path.as_str() {
                "model.txt" => &["GameObject", "Mesh", "SkinnedMeshRenderer"],
                "prefab.txt" => &["GameObject", "SkinnedMeshRenderer"],
                _ => &["Texture2D"],
            };
            record.engine = crate::unity::scan::ENGINE_ID.to_string();
            record.types = types.iter().map(|t| (t.to_string(), 1)).collect();
        }
        index.save(&crate::index::cache_file_in(&cache, &index.root)).unwrap();
        let upgraded = scan_paths(std::slice::from_ref(&data), &[&scanner], &opts, &|_, _| {});
        assert_eq!((upgraded.scanned, upgraded.reused), (1, 2));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn files_are_read_by_time_only_when_that_is_closer_on_disk() {
        let count = ORDER_MIN_FILES as i64;
        let files: Vec<(PathBuf, i64)> = (0..count).map(|i| (PathBuf::from(i.to_string()), i * 377 % count)).collect();
        let index = |p: &Path| p.to_string_lossy().parse::<i64>().unwrap();
        let order = |position: &dyn Fn(&Path) -> Option<u64>| in_disk_order(files.clone(), |f| &f.0, |f| f.1, position);
        let mut by_time = files.clone();
        by_time.sort_by_key(|f| f.1);
        assert_eq!(order(&|p| Some((index(p) * 377 % count) as u64)), by_time);
        assert_eq!(order(&|p| Some(index(p) as u64)), files);
        assert_eq!(order(&|_| None), files);
    }

    struct HeadScanner(AtomicUsize);

    impl Scanner for HeadScanner {
        fn id(&self) -> &'static str {
            "head"
        }
        fn sniff(&self, _path: &Path, head: &[u8]) -> bool {
            self.0.fetch_add(1, Ordering::Relaxed);
            head == b"bundle"
        }
        fn scan(&self, _path: &Path, _record: &mut FileRecord) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn many_media_files_are_probed_instead_of_all_read() {
        let base = std::env::temp_dir().join(format!("unspiv-scan-media-{}", std::process::id()));
        let count = MEDIA_PROBES * 4;
        for (dir, data) in [("plain", b"image!"), ("disguised", b"bundle")] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
            (0..count).for_each(|i| std::fs::write(base.join(dir).join(format!("{i}.png")), data).unwrap());
            std::fs::write(base.join(dir).join("model.bin"), b"bundle").unwrap();
        }
        let scan = |dir: &str| {
            let scanner = HeadScanner(AtomicUsize::new(0));
            let out = scan_paths(&[base.join(dir)], &[&scanner], &ScanOptions::default(), &|_, _| {});
            (out.scanned, out.ignored, scanner.0.into_inner())
        };
        let (plain, disguised) = (scan("plain"), scan("disguised"));
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(plain, (1, count, MEDIA_PROBES + 1));
        assert_eq!((disguised.0, disguised.1), (count + 1, 0));
    }

    #[test]
    fn ignored_files_are_cached() {
        let base = std::env::temp_dir().join(format!("unspiv-scan-test-{}", std::process::id()));
        let (data, cache) = (base.join("data"), base.join("cache"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("a.txt"), b"a").unwrap();
        std::fs::write(data.join("b.bin"), b"b").unwrap();
        let opts = ScanOptions { cache_dir: Some(cache), jobs: 1, cancel: None };
        let scanner = TxtScanner(AtomicUsize::new(0));
        let first = scan_paths(std::slice::from_ref(&data), &[&scanner], &opts, &|_, _| {});
        assert_eq!((first.scanned, first.ignored), (1, 1));
        let sniffs = scanner.0.load(Ordering::Relaxed);
        let second = scan_paths(std::slice::from_ref(&data), &[&scanner], &opts, &|_, _| {});
        assert_eq!((second.scanned, second.reused, second.ignored), (0, 1, 1));
        assert_eq!(scanner.0.load(Ordering::Relaxed), sniffs, "nothing should be sniffed again");
        let _ = std::fs::remove_dir_all(&base);
    }
}

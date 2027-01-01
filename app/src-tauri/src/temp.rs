use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

pub(crate) const INSTANCE_DIR_PREFIX: &str = "inst_";

pub(crate) struct AppState {
    pub(crate) temp_dirs: Mutex<Vec<tempfile::TempDir>>,
    pub(crate) archive_dir: Mutex<Option<tempfile::TempDir>>,
    pub(crate) instance_dir: PathBuf,
    pub(crate) instance_lock: Mutex<Option<fs::File>>,
}

impl AppState {
    pub(crate) fn new() -> Self {
        let (instance_dir, instance_lock) = match create_instance_dir(&temp_root()) {
            Ok((dir, lock)) => (dir, Some(lock)),
            Err(e) => {
                applog!("Failed to create instance temp dir: {}", e);
                (temp_root(), None)
            }
        };
        Self {
            temp_dirs: Mutex::new(Vec::new()),
            archive_dir: Mutex::new(None),
            instance_dir,
            instance_lock: Mutex::new(instance_lock),
        }
    }
}

pub(crate) fn temp_root() -> PathBuf {
    std::env::temp_dir().join("unspiv")
}

pub(crate) fn lock_path_for(dir: &Path) -> PathBuf {
    let mut path = dir.as_os_str().to_owned();
    path.push(".lock");
    PathBuf::from(path)
}

pub(crate) fn create_instance_dir(root: &Path) -> std::io::Result<(PathBuf, fs::File)> {
    fs::create_dir_all(root)?;
    let pid = std::process::id();
    for attempt in 0..16u32 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = root.join(format!("{}{:x}_{:x}{:x}", INSTANCE_DIR_PREFIX, pid, nanos, attempt));
        let lock = match OpenOptions::new().write(true).create_new(true).open(lock_path_for(&dir)) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        if lock.try_lock().is_err() {
            continue;
        }
        fs::create_dir(&dir)?;
        return Ok((dir, lock));
    }
    Err(std::io::Error::other("could not acquire an instance temp dir"))
}

pub(crate) fn sweep_stale_temp(root: &Path, own_dir: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let own_lock = lock_path_for(own_dir);
    let mut handled = HashSet::new();
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path == own_dir || path == own_lock {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(INSTANCE_DIR_PREFIX) {
            let _ = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
            continue;
        }
        let id = name.strip_suffix(".lock").unwrap_or(&name).to_string();
        if !handled.insert(id.clone()) {
            continue;
        }
        let dir = root.join(&id);
        let lock_path = lock_path_for(&dir);
        let lock = match OpenOptions::new().write(true).open(&lock_path) {
            Ok(f) => match f.try_lock() {
                Ok(()) => Some(f),
                Err(_) => continue,
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => continue,
        };
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&lock_path);
        drop(lock);
    }
}

pub(crate) fn cleanup_instance_temp(state: &AppState) {
    state.temp_dirs.lock().unwrap().clear();
    state.archive_dir.lock().unwrap().take();
    if let Some(lock) = state.instance_lock.lock().unwrap().take() {
        let _ = fs::remove_dir_all(&state.instance_dir);
        drop(lock);
        let _ = fs::remove_file(lock_path_for(&state.instance_dir));
    }
}

pub(crate) fn unique_child(root: &Path, name: &str) -> PathBuf {
    let name = if name.is_empty() { "model" } else { name };
    let mut candidate = root.join(name);
    let mut counter = 2;
    while candidate.exists() {
        candidate = root.join(format!("{}_{}", name, counter));
        counter += 1;
    }
    candidate
}

pub(crate) fn unique_file(root: &Path, name: &str) -> PathBuf {
    let (stem, ext) = name.rsplit_once('.').map_or((name, String::new()), |(stem, ext)| (stem, format!(".{}", ext)));
    let mut candidate = root.join(name);
    let mut counter = 2;
    while candidate.exists() {
        candidate = root.join(format!("{}_{}{}", stem, counter, ext));
        counter += 1;
    }
    candidate
}

pub(crate) fn create_model_temp_dir(app_handle: &AppHandle) -> Result<tempfile::TempDir, String> {
    let spive_temp_root = app_handle.state::<AppState>().instance_dir.clone();
    let _ = fs::create_dir_all(&spive_temp_root);
    tempfile::Builder::new()
        .prefix("model_")
        .tempdir_in(spive_temp_root)
        .map_err(|e| format!("Failed to create temp dir: {}", e))
}

pub(crate) fn replace_archive_dir(app_handle: &AppHandle, dir: Option<tempfile::TempDir>) {
    let old = std::mem::replace(&mut *app_handle.state::<AppState>().archive_dir.lock().unwrap(), dir);
    discard_temp_dir(old);
}

pub(crate) fn discard_temp_dir(dir: Option<tempfile::TempDir>) {
    if let Some(dir) = dir {
        std::thread::spawn(move || drop(dir));
    }
}

pub(crate) fn keep_temp_dir(app_handle: &AppHandle, temp_dir: tempfile::TempDir) {
    let state = app_handle.state::<AppState>();
    let mut temp_dirs = state.temp_dirs.lock().unwrap();
    temp_dirs.push(temp_dir);
    if temp_dirs.len() > 2 {
        temp_dirs.remove(0);
    }
}

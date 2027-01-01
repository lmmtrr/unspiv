use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;
use tauri_plugin_opener::OpenerExt;
use crate::error::CommandError;
use crate::temp::temp_root;
use crate::run_blocking;

pub(crate) const SETTINGS_FILE: &str = "settings.json";

pub(crate) const THUMBNAIL_DIR: &str = "thumbnails";

pub(crate) const THUMBNAIL_MAX_BYTES: u64 = 200 * 1024 * 1024;

pub(crate) const INDEX_DIR: &str = "index";

pub(crate) const INDEX_MAX_BYTES: u64 = 500 * 1024 * 1024;

pub(crate) fn prepare_export_dir(app_handle: &AppHandle, custom_dir: Option<String>) -> Result<PathBuf, String> {
    let export_dir = match custom_dir.filter(|d| !d.trim().is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => app_handle
            .path()
            .download_dir()
            .map_err(|e| e.to_string())?
            .join("unspiv_export"),
    };
    fs::create_dir_all(&export_dir).map_err(|e| e.to_string())?;
    app_handle
        .fs_scope()
        .allow_directory(&export_dir, true)
        .map_err(|e| e.to_string())?;
    Ok(export_dir)
}

pub(crate) fn allow_asset_paths<P: AsRef<Path>>(app_handle: &AppHandle, paths: &[P]) {
    let scope = app_handle.asset_protocol_scope();
    for path in paths {
        let Ok(path) = std::path::absolute(path.as_ref()) else { continue };
        let dir = if path.is_dir() { Some(path.as_path()) } else if path.is_file() { path.parent() } else { None };
        if let Some(Err(e)) = dir.map(|dir| scope.allow_directory(dir, true)) {
            applog!("Failed to allow asset access for {:?}: {}", path, e);
        }
    }
}

pub(crate) fn is_readable(app_handle: &AppHandle, path: impl AsRef<Path>) -> bool {
    app_handle.asset_protocol_scope().is_allowed(path)
}

pub(crate) fn ensure_readable(app_handle: &AppHandle, path: impl AsRef<Path>) -> Result<(), CommandError> {
    let path = path.as_ref();
    if is_readable(app_handle, path) {
        Ok(())
    } else {
        let shown = path.display().to_string();
        Err(CommandError::new(CommandError::ACCESS_DENIED, format!("access denied: {shown}")).with("path", shown))
    }
}

pub(crate) fn extend_asset_paths(app_handle: &AppHandle, paths: &[String]) -> Result<(), CommandError> {
    paths.iter().try_for_each(|path| ensure_readable(app_handle, path))?;
    allow_asset_paths(app_handle, paths);
    Ok(())
}

#[tauri::command(async)]
pub fn get_export_dir(app_handle: AppHandle, custom_dir: Option<String>) -> Result<String, CommandError> {
    let export_dir = prepare_export_dir(&app_handle, custom_dir)?;
    Ok(export_dir.to_string_lossy().into_owned())
}

#[tauri::command(async)]
pub fn open_export_dir(app_handle: AppHandle, custom_dir: Option<String>) -> Result<(), CommandError> {
    let export_dir = prepare_export_dir(&app_handle, custom_dir)?;
    app_handle
        .opener()
        .open_path(export_dir.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string().into())
}

fn nearest_dir(path: &str) -> Option<PathBuf> {
    Path::new(path).ancestors().find(|p| p.is_dir()).map(|p| p.components().collect())
}

#[tauri::command(async)]
pub fn open_nearest_dir(app_handle: AppHandle, path: String) -> Result<(), CommandError> {
    let dir = nearest_dir(&path).ok_or_else(|| format!("{}: folder not found", path))?;
    app_handle
        .opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string().into())
}

#[tauri::command]
pub fn append_to_list(
    app_handle: AppHandle,
    text: String,
    custom_dir: Option<String>,
) -> Result<(), CommandError> {
    let export_dir = prepare_export_dir(&app_handle, custom_dir)?;
    let file_path = export_dir.join("unspiv_list.txt");
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(file_path)
        .map_err(|e| e.to_string())?;
    writeln!(file, "{}", text).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn list_dir_files_blocking(dir_path: String) -> Result<Vec<String>, String> {
    let dir = Path::new(&dir_path);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.path().is_file() {
            continue;
        }
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

#[tauri::command]
pub async fn list_dir_files(app_handle: AppHandle, dir_path: String) -> Result<Vec<String>, CommandError> {
    Ok(run_blocking(move || if is_readable(&app_handle, &dir_path) { list_dir_files_blocking(dir_path) } else { Ok(Vec::new()) }).await?)
}

pub(crate) fn get_file_stamp_blocking(path: String) -> Option<String> {
    let path = Path::new(&path);
    if path.starts_with(temp_root()) {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    Some(format!("{}-{}", modified, metadata.len()))
}

#[tauri::command]
pub async fn get_file_stamp(app_handle: AppHandle, path: String) -> Option<String> {
    crate::activity::spawn_blocking(move || is_readable(&app_handle, &path).then(|| get_file_stamp_blocking(path)).flatten())
        .await
        .ok()
        .flatten()
}

pub(crate) fn settings_path(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_handle.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(SETTINGS_FILE))
}

pub(crate) fn load_settings(app_handle: &AppHandle) -> Option<serde_json::Value> {
    let path = settings_path(app_handle).ok()?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .filter(|v| v.is_object())
}

pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let id = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.{}.tmp", std::process::id(), id));
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

#[tauri::command]
pub fn save_settings(
    app_handle: AppHandle,
    settings: serde_json::Map<String, serde_json::Value>,
) -> Result<(), CommandError> {
    let path = settings_path(&app_handle)?;
    let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    Ok(write_atomic(&path, &bytes).map_err(|e| e.to_string())?)
}

pub(crate) fn thumbnail_dir(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_handle.path().app_cache_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(THUMBNAIL_DIR))
}

pub(crate) fn thumbnail_path(app_handle: &AppHandle, key: &str) -> Result<PathBuf, String> {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in key.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Ok(thumbnail_dir(app_handle)?.join(format!("{:016x}.webp", hash)))
}

pub(crate) fn thumbnail_get_blocking(app_handle: AppHandle, key: String) -> Result<tauri::ipc::Response, String> {
    let path = thumbnail_path(&app_handle, &key)?;
    let bytes = fs::read(&path).unwrap_or_default();
    if !bytes.is_empty() {
        if let Ok(f) = OpenOptions::new().write(true).open(&path) {
            let _ = f.set_modified(SystemTime::now());
        }
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn thumbnail_get(app_handle: AppHandle, key: String) -> Result<tauri::ipc::Response, CommandError> {
    Ok(run_blocking(move || thumbnail_get_blocking(app_handle, key)).await?)
}

#[tauri::command]
pub async fn thumbnail_put(app_handle: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), CommandError> {
    let key = request
        .headers()
        .get("x-thumbnail-key")
        .and_then(|v| v.to_str().ok())
        .ok_or("Missing thumbnail key")?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw thumbnail bytes".into());
    };
    let path = thumbnail_path(&app_handle, key)?;
    let bytes = bytes.clone();
    Ok(run_blocking(move || write_atomic(&path, &bytes).map_err(|e| e.to_string())).await?)
}

pub(crate) fn index_dir(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_handle.path().app_cache_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(INDEX_DIR))
}

pub(crate) fn prune_dir_lru(dir: &Path, max_bytes: u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let meta = e.metadata().ok().filter(|m| m.is_file())?;
            Some((meta.modified().ok()?, meta.len(), e.path()))
        })
        .collect();
    let mut total: u64 = files.iter().map(|(_, len, _)| len).sum();
    if total <= max_bytes {
        return;
    }
    files.sort_unstable_by_key(|(modified, _, _)| *modified);
    files.pop();
    for (_, len, path) in files {
        if total <= max_bytes {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

pub(crate) fn thumbnail_prune_blocking(app_handle: AppHandle) -> Result<(), String> {
    prune_dir_lru(&thumbnail_dir(&app_handle)?, THUMBNAIL_MAX_BYTES);
    Ok(())
}

#[tauri::command]
pub async fn thumbnail_prune(app_handle: AppHandle) -> Result<(), CommandError> {
    Ok(run_blocking(move || thumbnail_prune_blocking(app_handle)).await?)
}

fn remove_dir_if_exists(dir: &Path) -> Result<(), String> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn thumbnail_clear(app_handle: AppHandle) -> Result<(), CommandError> {
    Ok(run_blocking(move || remove_dir_if_exists(&thumbnail_dir(&app_handle)?)).await?)
}

#[tauri::command]
pub async fn index_clear(app_handle: AppHandle) -> Result<(), CommandError> {
    Ok(run_blocking(move || remove_dir_if_exists(&index_dir(&app_handle)?)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_folder_falls_back_to_the_closest_one_that_exists() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.zip");
        std::fs::write(&file, b"x").unwrap();
        let inside = format!("{}/inner/", file.to_string_lossy());
        assert_eq!(nearest_dir(&inside).unwrap(), dir.path());
        assert_eq!(nearest_dir(&dir.path().to_string_lossy()).unwrap(), dir.path());
    }
}

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::{Duration, Instant};
use rayon::prelude::*;
use tauri::AppHandle;
use unspiv_core::catalog::natural_cmp;
use unspiv_core::Listing;
use unspiv_core::scan::{ListedFile, list_file_entries};
use crate::scenes::{SceneData, get_model_group_key, model_file_key, process_directory, process_files, process_listed, sort_live2d_files};
use crate::seven_zip::SevenZipProgress;
use crate::temp::{create_model_temp_dir, discard_temp_dir, keep_temp_dir, unique_child, unique_file};
use crate::tools::{archive_ext, extract_archive, http_get};
use crate::unity_stage::{extract_unity_bundle, extract_unity_bytes, find_unity_bundles, is_unity_bundle_file, stage_directory};
use crate::error::CommandError;
use crate::run_blocking;
use crate::unitypackage;

pub(crate) fn handle_dropped_path_blocking(
    path: String,
    merge_sequential: bool,
    prefer_archives: bool,
    app_handle: AppHandle,
    listing: &Listing,
    owned: &HashSet<PathBuf>,
    cancel: &AtomicBool,
) -> Result<HashMap<String, Vec<SceneData>>, CommandError> {
    let path_obj = Path::new(&path);
    if path_obj.is_dir() {
        let listed: Vec<ListedFile> = listing.files(path_obj).into_par_iter().filter(|f| !owned.contains(&f.path)).collect();
        let files: Vec<PathBuf> = listed.iter().map(|f| f.path.clone()).collect();
        let bundles = find_unity_bundles(&files);
        if bundles.is_empty() {
            return match scenes_in(path_obj, merge_sequential, &listed) {
                Err(e) if e.code == CommandError::NO_MODELS => nested_archives(path_obj, &files, merge_sequential, &app_handle, cancel).unwrap_or(Err(e)),
                Ok(map) => Ok(with_nested_archives(path_obj, &files, map, merge_sequential, prefer_archives, &app_handle, cancel)),
                result => result,
            };
        }
        let temp_dir = create_model_temp_dir(&app_handle)?;
        if !stage_directory(path_obj, files, &bundles, temp_dir.path(), cancel) {
            return Err(CommandError::new(CommandError::NO_MODELS, "Failed to extract any Unity bundles in directory"));
        }
        let temp_path = temp_dir.path().to_string_lossy().into_owned();
        let result = get_subdir_files(temp_path, merge_sequential);
        sort_live2d_files(temp_dir.path());
        keep_temp_dir(&app_handle, temp_dir);
        result
    } else if path_obj.is_file() {
        if is_unity_bundle_file(path_obj) {
            let temp_dir = create_model_temp_dir(&app_handle)?;
            extract_unity_bundle(path_obj, &temp_dir.path().join(get_model_group_key(path_obj)));
            let temp_path = temp_dir.path().to_string_lossy().into_owned();
            let result = get_subdir_files(temp_path, merge_sequential);
            sort_live2d_files(temp_dir.path());
            keep_temp_dir(&app_handle, temp_dir);
            return result;
        }
        if is_model_entry_file(path_obj) && let Some(result) = dropped_model_file(path_obj, merge_sequential) {
            return result;
        }
        Err(CommandError::new(CommandError::UNSUPPORTED_FILE_TYPE, "Unsupported file type"))
    } else {
        Err(CommandError::new(CommandError::INVALID_PATH, "Invalid path"))
    }
}

fn is_archive_file(path: &Path) -> bool {
    path.is_file() && archive_ext(path).is_some()
}

fn single_subdir(dir: &Path) -> Option<PathBuf> {
    let mut entries = fs::read_dir(dir).ok()?.filter_map(Result::ok);
    let first = entries.next()?;
    (entries.next().is_none() && first.file_type().ok()?.is_dir()).then(|| first.path())
}

fn unpacked_size(path: &Path) -> Option<u64> {
    match archive_ext(path)?.as_str() {
        "zip" => {
            let mut archive = zip::ZipArchive::new(fs::File::open(path).ok()?).ok()?;
            Some((0..archive.len()).filter_map(|i| archive.by_index_raw(i).ok().map(|f| f.size())).sum())
        }
        "7z" => Some(sevenz_rust2::Archive::open(path).ok()?.files.iter().map(|f| f.size()).sum()),
        "unitypackage" => unitypackage::unpacked_size(path).ok(),
        _ => None,
    }
}

fn written_size(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else { return 0 };
    entries
        .filter_map(Result::ok)
        .map(|entry| match entry.metadata() {
            Ok(meta) if meta.is_dir() => written_size(&entry.path()),
            Ok(meta) if meta.is_file() => fs::metadata(entry.path()).map_or(0, |m| m.len()),
            _ => 0,
        })
        .sum()
}

fn with_progress<T>(total: u64, measure: impl Fn() -> u64 + Send, on_progress: &(dyn Fn(u64, u64) + Sync), work: impl FnOnce() -> T) -> T {
    const POLL_INTERVAL: Duration = Duration::from_millis(100);
    if total == 0 {
        return work();
    }
    let result = std::thread::scope(|scope| {
        let (done, finished) = channel::<()>();
        scope.spawn(move || {
            let mut wait = POLL_INTERVAL;
            while finished.recv_timeout(wait) == Err(RecvTimeoutError::Timeout) {
                let started = Instant::now();
                on_progress(measure().min(total), total);
                wait = POLL_INTERVAL.max(started.elapsed() * 4);
            }
        });
        let result = work();
        drop(done);
        result
    });
    on_progress(total, total);
    result
}

pub(crate) fn expand_archives(
    paths: Vec<String>,
    prefer_archives: bool,
    on_progress: &(dyn Fn(u64, u64) + Sync),
    cancel: &AtomicBool,
    create_temp_dir: impl FnOnce() -> Result<tempfile::TempDir, String>,
) -> Result<(Vec<String>, Option<tempfile::TempDir>), CommandError> {
    let dirs: HashSet<String> = paths.iter().map(Path::new).filter(|p| p.is_dir()).map(path_key).collect();
    let archives: HashSet<String> = paths.iter().map(Path::new).filter(|p| is_archive_file(p)).map(|p| path_key(&p.with_extension(""))).collect();
    if archives.is_empty() {
        return Ok((paths, None));
    }
    let temp_dir = create_temp_dir()?;
    let mut jobs = Vec::new();
    for path in paths {
        let path_obj = Path::new(&path);
        if !is_archive_file(path_obj) {
            if !(prefer_archives && path_obj.is_dir() && archives.contains(&path_key(path_obj))) {
                jobs.push((path, None));
            }
        } else if prefer_archives || !dirs.contains(&path_key(&path_obj.with_extension(""))) {
            let stem = path_obj.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            let dest = unique_child(temp_dir.path(), stem.trim_end_matches(['.', ' ']));
            fs::create_dir_all(&dest).map_err(|e| format!("Failed to create temp dir: {}", e))?;
            jobs.push((path, Some(dest)));
        }
    }
    let total = jobs.par_iter().filter(|(_, dest)| dest.is_some()).filter_map(|(path, _)| unpacked_size(Path::new(path))).sum();
    crate::resources::require_disk(temp_dir.path(), total)?;
    let polled: Vec<PathBuf> =
        jobs.iter().filter(|(path, _)| archive_ext(Path::new(path)).is_some_and(|ext| ext != "7z")).filter_map(|(_, dest)| dest.clone()).collect();
    let seven_zip = SevenZipProgress::default();
    let measure = || seven_zip.done() + polled.iter().map(|dir| written_size(dir)).sum::<u64>();
    let extract = |(path, dest): (String, Option<PathBuf>)| {
        let Some(dest) = dest else { return Ok(path) };
        if cancel.load(Ordering::Relaxed) {
            return Err("cancelled".to_string());
        }
        let ext = archive_ext(Path::new(&path)).unwrap_or_default();
        extract_archive(&path, &dest, &ext, &seven_zip, cancel).map_err(|e| {
            if !cancel.load(Ordering::Relaxed) {
                applog!("Failed to extract archive {:?}: {}", path, e);
            }
            e
        })?;
        Ok(single_subdir(&dest).unwrap_or(dest).to_string_lossy().into_owned())
    };
    let results: Vec<Result<String, String>> = with_progress(total, measure, on_progress, || jobs.into_par_iter().map(extract).collect());
    if cancel.load(Ordering::Relaxed) {
        discard_temp_dir(Some(temp_dir));
        return Err(CommandError::new(CommandError::CANCELLED, "cancelled"));
    }
    let mut expanded = Vec::new();
    let mut error = None;
    for result in results {
        match result {
            Ok(path) => expanded.push(path),
            Err(e) => {
                error.get_or_insert(e);
            }
        }
    }
    match error {
        Some(e) if expanded.is_empty() => Err(e.into()),
        _ => Ok((expanded, Some(temp_dir))),
    }
}

fn archives_in(files: &[PathBuf]) -> Vec<(&PathBuf, String)> {
    files.iter().filter_map(|f| archive_ext(f).map(|ext| (f, ext))).collect()
}

fn require_room(archives: &[(&PathBuf, String)], dest_root: &Path) -> Result<(), CommandError> {
    let size = archives.par_iter().filter_map(|(archive, _)| unpacked_size(archive)).sum();
    crate::resources::require_disk(dest_root, size)
}

fn extract_nested(dir: &Path, archives: &[(&PathBuf, String)], dest_root: &Path, cancel: &AtomicBool) -> bool {
    let extracted = archives
        .par_iter()
        .map(|(archive, ext)| {
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            let rel = archive.strip_prefix(dir).unwrap_or(archive).with_extension("");
            let dest = dest_root.join(rel);
            if fs::create_dir_all(&dest).is_err() {
                return false;
            }
            match extract_archive(&archive.to_string_lossy(), &dest, ext, &SevenZipProgress::default(), cancel) {
                Ok(()) => true,
                Err(_) if cancel.load(Ordering::Relaxed) => false,
                Err(e) => {
                    applog!("Failed to extract archive {:?}: {}", archive, e);
                    false
                }
            }
        })
        .reduce(|| false, |a, b| a || b);
    extracted && !cancel.load(Ordering::Relaxed)
}

fn archive_names(path: &Path, ext: &str, cancel: &AtomicBool) -> Option<Vec<String>> {
    match ext {
        "zip" => {
            let archive = zip::ZipArchive::new(fs::File::open(path).ok()?).ok()?;
            Some(archive.file_names().filter_map(Result::ok).map(String::from).collect())
        }
        "7z" => Some(sevenz_rust2::Archive::open(path).ok()?.files.iter().map(|f| f.name().to_string()).collect()),
        "unitypackage" => unitypackage::names(path, cancel).ok(),
        _ => None,
    }
}

fn may_contain_model(path: &Path, ext: &str, cancel: &AtomicBool) -> bool {
    const HINTS: &[&str] = &[".moc3", ".moc", ".atlas", ".skel"];
    archive_names(path, ext, cancel).is_none_or(|names| {
        names.iter().any(|name| {
            let name = name.to_lowercase();
            HINTS.iter().any(|hint| name.contains(hint))
        })
    })
}

fn path_key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

fn with_nested_archives(
    dir: &Path,
    files: &[PathBuf],
    mut map: HashMap<String, Vec<SceneData>>,
    merge_sequential: bool,
    prefer_archives: bool,
    app_handle: &AppHandle,
    cancel: &AtomicBool,
) -> HashMap<String, Vec<SceneData>> {
    let archives = archives_in(files);
    if archives.is_empty() {
        return map;
    }
    let Some(scenes) = map.values_mut().next() else {
        return map;
    };
    let folder_of = |archive: &Path| Some(archive.with_extension("")).filter(|f| f.is_dir());
    let mut shadowed = HashSet::new();
    let mut pending = Vec::new();
    for (archive, ext) in archives {
        match folder_of(archive) {
            Some(folder) if prefer_archives => {
                shadowed.insert(path_key(&folder));
                pending.push((archive, ext));
            }
            Some(_) => {}
            None => pending.push((archive, ext)),
        }
    }
    if !shadowed.is_empty() {
        scenes.retain(|scene| {
            let mut path = PathBuf::from(dir);
            for part in scene.name().split('/') {
                path.push(part);
                if shadowed.contains(&path_key(&path)) {
                    return false;
                }
            }
            true
        });
    }
    let pending: Vec<_> = pending.into_par_iter().filter(|(archive, ext)| may_contain_model(archive, ext, cancel)).collect();
    if pending.is_empty() {
        return map;
    }
    let temp_dir = match create_model_temp_dir(app_handle) {
        Ok(t) => t,
        Err(e) => {
            applog!("Failed to create temp dir for archives: {}", e);
            return map;
        }
    };
    if require_room(&pending, temp_dir.path()).is_err() || !extract_nested(dir, &pending, temp_dir.path(), cancel) {
        discard_temp_dir(Some(temp_dir));
        return map;
    }
    let extracted = match process_directory(temp_dir.path(), temp_dir.path(), merge_sequential) {
        Ok(found) if !found.is_empty() => found,
        Ok(_) => return map,
        Err(e) => {
            applog!("Failed to scan extracted archives: {}", e);
            return map;
        }
    };
    let mut root = temp_dir.path().to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
    if !root.ends_with('/') {
        root.push('/');
    }
    let scenes = map.values_mut().next().expect("checked above");
    for mut scene in extracted {
        scene.set_root(root.clone());
        scenes.push(scene);
    }
    scenes.sort_by(|a, b| natural_cmp(a.name(), b.name()));
    keep_temp_dir(app_handle, temp_dir);
    map
}

fn nested_archives(
    dir: &Path,
    files: &[PathBuf],
    merge_sequential: bool,
    app_handle: &AppHandle,
    cancel: &AtomicBool,
) -> Option<Result<HashMap<String, Vec<SceneData>>, CommandError>> {
    let archives: Vec<_> = archives_in(files).into_par_iter().filter(|(archive, ext)| may_contain_model(archive, ext, cancel)).collect();
    if archives.is_empty() {
        return None;
    }
    let temp_dir = match create_model_temp_dir(app_handle) {
        Ok(t) => t,
        Err(e) => return Some(Err(e.into())),
    };
    if let Err(e) = require_room(&archives, temp_dir.path()) {
        discard_temp_dir(Some(temp_dir));
        return Some(Err(e));
    }
    if !extract_nested(dir, &archives, temp_dir.path(), cancel) {
        discard_temp_dir(Some(temp_dir));
        return None;
    }
    let result = get_subdir_files(temp_dir.path().to_string_lossy().into_owned(), merge_sequential);
    if result.is_ok() {
        keep_temp_dir(app_handle, temp_dir);
    }
    Some(result)
}

pub(crate) fn plain_canonical(path: &Path) -> Option<PathBuf> {
    let full = fs::canonicalize(path).ok()?;
    let text = full.to_string_lossy();
    Some(match text.strip_prefix(r"\\?\UNC\") {
        Some(share) => PathBuf::from(format!(r"\\{share}")),
        None => PathBuf::from(text.trim_start_matches(r"\\?\")),
    })
}

fn referenced_moc(settings: &Path) -> Option<PathBuf> {
    const MAX_SETTINGS_BYTES: u64 = 1 << 20;
    if fs::metadata(settings).ok()?.len() > MAX_SETTINGS_BYTES {
        return None;
    }
    let text = fs::read_to_string(settings).ok()?;
    let value: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let rel = value.get("model").or_else(|| value.get("FileReferences").and_then(|f| f.get("Moc")))?.as_str()?;
    plain_canonical(&settings.parent()?.join(rel)).filter(|p| p.is_file())
}

fn dropped_model_file(path: &Path, merge_sequential: bool) -> Option<Result<HashMap<String, Vec<SceneData>>, CommandError>> {
    let parent = plain_canonical(path.parent()?)?;
    let moc = referenced_moc(path).filter(|m| m.starts_with(&parent));
    let found = match &moc {
        Some(moc) => {
            let rel = moc.strip_prefix(&parent).ok()?.to_string_lossy().replace('\\', "/").to_lowercase();
            process_files(moc.parent()?, &parent, merge_sequential)
                .map(|scenes| scenes.into_iter().filter(|s| s.main_path().to_lowercase() == rel).collect::<Vec<_>>())
        }
        None => {
            let key = model_file_key(path)?;
            process_files(&parent, &parent, merge_sequential)
                .map(|scenes| scenes.into_iter().filter(|s| s.matches_file_key(&key)).collect::<Vec<_>>())
        }
    };
    let scenes = match found {
        Ok(scenes) => scenes,
        Err(e) => return Some(Err(e.into())),
    };
    if scenes.is_empty() {
        return None;
    }
    let mut dir = parent.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
    if !dir.ends_with('/') {
        dir.push('/');
    }
    Some(Ok(HashMap::from([(dir, scenes)])))
}

pub(crate) fn is_model_entry_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    name.ends_with(".json") || name.contains(".skel") || name.contains(".atlas") || name.contains(".moc")
}

const DOWNLOAD_MAX_BYTES: u64 = 2 << 30;

fn download_bytes(url: &str) -> Result<Vec<u8>, String> {
    let response = http_get(url)?;
    if response.content_length().is_some_and(|len| len > DOWNLOAD_MAX_BYTES) {
        return Err(format!("Download is larger than {} bytes", DOWNLOAD_MAX_BYTES));
    }
    let mut bytes = Vec::new();
    response.take(DOWNLOAD_MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| format!("Failed to read response: {}", e))?;
    if bytes.len() as u64 > DOWNLOAD_MAX_BYTES {
        return Err(format!("Download is larger than {} bytes", DOWNLOAD_MAX_BYTES));
    }
    Ok(bytes)
}

fn download_file_name(url: &str) -> Option<String> {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let last = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let cleaned: String = last.chars().map(|c| if c.is_control() || "<>:\"|*".contains(c) { '_' } else { c }).collect();
    let name = cleaned.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        return None;
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    let numbered_device = stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.as_bytes()[3].is_ascii_digit();
    Some(if numbered_device || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") { format!("_{}", name) } else { name.to_string() })
}

pub(crate) fn handle_urls_blocking(
    urls: Vec<String>,
    merge_sequential: bool,
    app_handle: AppHandle,
) -> Result<HashMap<String, Vec<SceneData>>, CommandError> {
    let temp_dir = create_model_temp_dir(&app_handle)?;
    let temp_path = temp_dir.path().to_string_lossy().into_owned();
    let mut downloaded_any = false;
    for url in urls {
        let bytes = match download_bytes(&url) {
            Ok(bytes) => bytes,
            Err(e) => {
                applog!("Failed to download {}: {}", url, e);
                continue;
            }
        };
        if bytes.is_empty() {
            continue;
        }
        let header_len = std::cmp::min(bytes.len(), 256);
        let is_unity = unityfs::is_unity_container(&bytes[..header_len]);
        let filename = download_file_name(&url).unwrap_or_default();
        if is_unity {
            let name_path = Path::new(&filename);
            let bundle_out_dir = temp_dir.path().join(get_model_group_key(name_path));
            if extract_unity_bytes(bytes, name_path, &bundle_out_dir) {
                downloaded_any = true;
            }
        } else if !filename.is_empty() {
            let dest_path = unique_file(temp_dir.path(), &filename);
            let extract_dir = if dest_path.file_name().is_some_and(|name| name == filename.as_str()) { temp_dir.path().to_path_buf() } else { dest_path.with_extension("") };
            if let Err(e) = std::fs::write(&dest_path, &bytes) {
                applog!("Failed to write downloaded file to {:?}: {}", dest_path, e);
            } else {
                downloaded_any = true;
                if let Some(ext_str) = archive_ext(Path::new(&filename)) {
                    let path_str = dest_path.to_string_lossy().into_owned();
                    let _ = std::fs::create_dir_all(&extract_dir);
                    if let Err(e) = extract_archive(&path_str, &extract_dir, &ext_str, &SevenZipProgress::default(), &AtomicBool::new(false)) {
                        applog!("Failed to extract archive {:?}: {}", dest_path, e);
                    }
                }
            }
        }
    }
    if !downloaded_any {
        return Err(CommandError::new(CommandError::DOWNLOAD_FAILED, "Failed to download or extract any files from the provided URLs"));
    }
    let result = get_subdir_files(temp_path, merge_sequential);
    keep_temp_dir(&app_handle, temp_dir);
    result
}

#[tauri::command]
pub async fn handle_urls(
    urls: Vec<String>,
    merge_sequential: bool,
    app_handle: AppHandle,
) -> Result<HashMap<String, Vec<SceneData>>, CommandError> {
    run_blocking(move || handle_urls_blocking(urls, merge_sequential, app_handle)).await
}

pub(crate) fn handle_dropped_paths_blocking(
    paths: Vec<String>,
    merge_sequential: bool,
    prefer_archives: bool,
    app_handle: AppHandle,
    listing: &Listing,
    owned: &HashSet<PathBuf>,
    cancel: &AtomicBool,
) -> Result<HashMap<String, Vec<SceneData>>, CommandError> {
    if paths.len() == 1 {
        return handle_dropped_path_blocking(paths[0].clone(), merge_sequential, prefer_archives, app_handle, listing, owned, cancel);
    }
    let (bundles, rest): (Vec<String>, Vec<String>) =
        paths.into_iter().partition(|path| Path::new(path).is_file() && is_unity_bundle_file(Path::new(path)));
    let mut out: HashMap<String, Vec<SceneData>> = HashMap::new();
    let mut error = None;
    for path in rest {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        match handle_dropped_path_blocking(path, merge_sequential, prefer_archives, app_handle.clone(), listing, owned, cancel) {
            Ok(map) => merge_scene_maps(&mut out, map),
            Err(e) => {
                error.get_or_insert(e);
            }
        }
    }
    if !bundles.is_empty() {
        let temp_dir = create_model_temp_dir(&app_handle)?;
        let mut bundle_dirs: HashMap<String, PathBuf> = HashMap::new();
        let mut added_any = false;
        for path in &bundles {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            let path_obj = Path::new(path);
            let out_dir = bundle_dirs.entry(get_model_group_key(path_obj)).or_insert_with_key(|key| unique_child(temp_dir.path(), key));
            added_any |= extract_unity_bundle(path_obj, out_dir);
        }
        if added_any {
            match get_subdir_files(temp_dir.path().to_string_lossy().into_owned(), merge_sequential) {
                Ok(map) => {
                    merge_scene_maps(&mut out, map);
                    sort_live2d_files(temp_dir.path());
                    keep_temp_dir(&app_handle, temp_dir);
                }
                Err(e) => {
                    error.get_or_insert(e);
                }
            }
        }
    }
    if out.is_empty() {
        return Err(error.unwrap_or_else(|| CommandError::new(CommandError::NO_MODELS, "No valid files or models found in dropped paths")));
    }
    Ok(out)
}

fn merge_scene_maps(out: &mut HashMap<String, Vec<SceneData>>, map: HashMap<String, Vec<SceneData>>) {
    for (root, scenes) in map {
        out.entry(root).or_default().extend(scenes);
    }
}

pub(crate) fn get_subdir_files(
    folder_path: String,
    merge_sequential: bool,
) -> Result<HashMap<String, Vec<SceneData>>, CommandError> {
    let root_path = Path::new(&folder_path);
    scenes_in(root_path, merge_sequential, &list_file_entries(root_path))
}

fn scenes_in(root_path: &Path, merge_sequential: bool, files: &[ListedFile]) -> Result<HashMap<String, Vec<SceneData>>, CommandError> {
    if !root_path.is_dir() {
        return Ok(HashMap::new());
    }
    let scenes = process_listed(root_path, root_path, merge_sequential, files)?;
    if scenes.is_empty() {
        let extracted: Vec<String> = files
            .iter()
            .filter_map(|f| f.path.strip_prefix(root_path).ok().map(|rel| rel.to_string_lossy().replace('\\', "/")))
            .collect();
        return Err(CommandError::new(CommandError::NO_MODELS, format!(
            "No supported Spine (.atlas) or Live2D (.moc3) models found in directory.\nExtracted files: {:?}",
            extracted
        )));
    }
    let mut normalized_path = root_path.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
    if !normalized_path.ends_with('/') {
        normalized_path.push('/');
    }
    Ok(HashMap::from([(normalized_path, scenes)]))
}

pub(crate) fn fetch_url_bytes_blocking(url: String) -> Result<tauri::ipc::Response, String> {
    download_bytes(&url).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn fetch_url_bytes(url: String) -> Result<tauri::ipc::Response, CommandError> {
    Ok(run_blocking(move || fetch_url_bytes_blocking(url)).await?)
}

pub(crate) fn probe_unity_url_blocking(url: String) -> Result<bool, String> {
    let mut response = http_get(&url)?;
    let mut header = [0u8; 256];
    let mut read = 0;
    while read < header.len() {
        match response.read(&mut header[read..]) {
            Ok(0) | Err(_) => break,
            Ok(n) => read += n,
        }
    }
    if read == 0 {
        return Err("Empty response".to_string());
    }
    Ok(unityfs::is_unity_container(&header[..read]))
}

#[tauri::command]
pub async fn probe_unity_url(url: String) -> Result<bool, CommandError> {
    Ok(run_blocking(move || probe_unity_url_blocking(url)).await?)
}

#[cfg(test)]
mod archive_tests {
    use super::{expand_archives, may_contain_model, unpacked_size, with_progress, written_size};
    use crate::unitypackage::tests::package;
    use std::io::Write;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn nested_archives_are_listed_before_extracting() {
        let root = tempfile::tempdir().unwrap();
        let d = root.path();
        for (name, inner) in [("model.zip", "chara/a.skel"), ("plain.zip", "readme.txt")] {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(d.join(name)).unwrap());
            zip.start_file(inner, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(b"x").unwrap();
            zip.finish().unwrap();
        }
        for (name, inner) in [("model.7z", "a.moc3"), ("plain.7z", "readme.txt")] {
            let src = d.join(format!("src_{name}"));
            std::fs::create_dir_all(&src).unwrap();
            std::fs::write(src.join(inner), b"x").unwrap();
            sevenz_rust2::compress_to_path(&src, d.join(name)).unwrap();
        }
        for (name, inner) in [("model.unitypackage", "Assets/a.moc3"), ("plain.unitypackage", "Assets/a.png")] {
            std::fs::write(d.join(name), package(&[("01/asset", b"x"), ("01/pathname", inner.as_bytes())])).unwrap();
        }
        assert!(may_contain_model(&d.join("model.unitypackage"), "unitypackage", &AtomicBool::new(false)));
        assert!(!may_contain_model(&d.join("plain.unitypackage"), "unitypackage", &AtomicBool::new(false)));
        std::fs::write(d.join("broken.7z"), b"not an archive").unwrap();
        assert!(may_contain_model(&d.join("model.zip"), "zip", &AtomicBool::new(false)));
        assert!(!may_contain_model(&d.join("plain.zip"), "zip", &AtomicBool::new(false)));
        assert!(may_contain_model(&d.join("model.7z"), "7z", &AtomicBool::new(false)));
        assert!(!may_contain_model(&d.join("plain.7z"), "7z", &AtomicBool::new(false)));
        assert!(may_contain_model(&d.join("broken.7z"), "7z", &AtomicBool::new(false)));
    }

    #[test]
    fn written_bytes_are_reported_while_a_file_is_still_open() {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let report = |done: u64, total: u64| tx.send((done, total)).unwrap_or_default();
        with_progress(30, || written_size(dir.path()), &report, || {
            let mut file = std::fs::File::create(dir.path().join("large.bin")).unwrap();
            for expected in [10, 20] {
                file.write_all(&[0; 10]).unwrap();
                let wait = std::time::Duration::from_secs(10);
                while rx.recv_timeout(wait).unwrap() != (expected, 30) {}
            }
        });
    }

    #[test]
    fn dropped_archives_are_extracted_whatever_they_contain() {
        let root = tempfile::tempdir().unwrap();
        let d = root.path();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(d.join("pics.zip")).unwrap());
        zip.start_file("inner/a.png", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"x").unwrap();
        zip.finish().unwrap();
        let src = d.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("b.bundle"), b"x").unwrap();
        sevenz_rust2::compress_to_path(&src, d.join("pics.7z")).unwrap();
        assert_eq!(unpacked_size(&d.join("pics.zip")), Some(1));
        assert_eq!(unpacked_size(&d.join("pics.7z")), Some(1));
        std::fs::write(d.join("broken.zip"), b"not an archive").unwrap();
        std::fs::write(d.join("c.bin"), b"x").unwrap();
        let path = |name: &str| d.join(name).to_string_lossy().into_owned();
        let expand = |names: &[&str], prefer: bool| expand_archives(names.iter().map(|n| path(n)).collect(), prefer, &|_, _| {}, &AtomicBool::new(false), || tempfile::tempdir().map_err(|e| e.to_string()));
        let (paths, temp) = expand(&["pics.zip", "pics.7z", "broken.zip", "c.bin"], false).unwrap();
        assert!(temp.is_some());
        assert_eq!(paths.len(), 3);
        assert!(std::path::Path::new(&paths[0]).join("a.png").is_file());
        assert!(std::path::Path::new(&paths[1]).join("b.bundle").is_file());
        assert_eq!(paths[2], path("c.bin"));
        assert!(expand(&["broken.zip"], false).is_err());
        for name in ["pics.zip", "pics.7z"] {
            let stopped = expand_archives(vec![path(name)], false, &|_, _| {}, &AtomicBool::new(true), || tempfile::tempdir().map_err(|e| e.to_string()));
            assert_eq!(stopped.unwrap_err().code, crate::error::CommandError::CANCELLED);
        }
        std::fs::write(d.join("art.unitypackage"), package(&[("01/asset", b"x"), ("01/pathname", b"Assets/c.png")])).unwrap();
        let (unpacked, _unpacked_temp) = expand(&["art.unitypackage"], false).unwrap();
        assert!(std::path::Path::new(&unpacked[0]).join("c.png").is_file());
        assert!(expand(&["c.bin"], false).unwrap().1.is_none());
        std::fs::create_dir_all(d.join("pics")).unwrap();
        assert_eq!(expand(&["pics", "pics.zip"], false).unwrap().0, [path("pics")]);
        let (preferred, _temp) = expand(&["pics", "pics.zip"], true).unwrap();
        assert_eq!(preferred.len(), 1);
        assert!(std::path::Path::new(&preferred[0]).join("a.png").is_file());
    }
}

use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;

use crate::drop::DropProgress;
use crate::error::CommandError;
use crate::loader::plain_canonical;

use rayon::prelude::*;
use tauri::{AppHandle, Manager};
use unrealfs::lazy::VirtualFiles;
use unrealfs::pack::PackTree;
use unrealfs::pak::{NOT_PAK_ERROR, PakFile, container_order};
use unrealfs::zen::IoStoreSet;
use unspiv_core::Listing;
use unspiv_core::scan::ListedFile;

const PAKS_SHARE: f64 = 0.15;
const TOCS_SHARE: f64 = 0.35;
const NO_PACKAGES_ERROR: &str = "no files were found in the .pak/.utoc files";

fn has_extension(path: &Path, ext: &str) -> bool {
    path.is_file() && path.extension().is_some_and(|e| e.eq_ignore_ascii_case(ext))
}

fn is_pak(path: &Path) -> bool {
    has_extension(path, "pak")
}

fn container_toc(path: &Path) -> Option<PathBuf> {
    if has_extension(path, "utoc") {
        return Some(path.to_path_buf());
    }
    if !has_extension(path, "ucas") {
        return None;
    }
    let stem = path.file_stem()?.to_string_lossy();
    let base = stem.rsplit_once("_s").filter(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())).map_or(stem.as_ref(), |(base, _)| base);
    let toc = path.with_file_name(format!("{}.utoc", base));
    toc.is_file().then_some(toc)
}

pub(crate) struct Mounted {
    pub(crate) dir: PathBuf,
    pub(crate) packages: Vec<(String, u64)>,
    pub(crate) files: Vec<ListedFile>,
    pub(crate) stamp: u64,
}

#[derive(Default)]
pub(crate) struct Containers {
    pub(crate) rest: Vec<String>,
    pub(crate) mounted: Option<Mounted>,
    pub(crate) consumed: Vec<String>,
    pub(crate) error: Option<CommandError>,
}

pub(crate) fn forget(dir: &Path) {
    unrealfs::lazy::forget(dir);
}

fn copy_mappings(containers: &[PathBuf], listed: &[ListedFile], dest: &Path) {
    let dirs: HashSet<&Path> = containers.iter().filter_map(|p| p.parent()).collect();
    let siblings = dirs.into_iter().filter_map(|dir| std::fs::read_dir(dir).ok()).flat_map(|entries| entries.flatten().map(|e| e.path()));
    for path in siblings.chain(listed.iter().map(|f| f.path.clone())) {
        if unrealfs::is_mappings_file(&path.to_string_lossy()) && path.is_file() {
            let _ = path.file_name().map(|name| std::fs::copy(&path, dest.join(name)));
        }
    }
}

fn write_packed_mappings(tree: &PackTree, files: &[ListedFile], dir: &Path) {
    for file in files.iter().filter(|f| unrealfs::is_mappings_file(&f.path.to_string_lossy())) {
        let Ok(rel) = file.path.strip_prefix(dir) else { continue };
        let data = tree.read(&unrealfs::lazy::normalize(&rel.to_string_lossy()), &file.path);
        if let (Some(Ok(data)), Some(name)) = (data, file.path.file_name()) {
            for (_, bytes) in data {
                let _ = std::fs::write(dir.join(name), bytes);
            }
        }
    }
}

fn container_error(message: String) -> CommandError {
    let code = match message.as_str() {
        unrealfs::pak::KEY_ERROR => "pak_key_required",
        unrealfs::pak::WRONG_KEY_ERROR | unrealfs::iostore::WRONG_KEY_ERROR => "pak_key_wrong",
        unrealfs::zen::GLOBAL_ERROR => "iostore_global_missing",
        NO_PACKAGES_ERROR => "no_unreal_packages",
        _ => CommandError::INTERNAL,
    };
    CommandError::new(code, message)
}

fn stamp_of(containers: &[PathBuf]) -> u64 {
    let mut hasher = DefaultHasher::new();
    for path in containers {
        let meta = std::fs::metadata(path).ok();
        let modified = meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
        (path, meta.map_or(0, |m| m.len()), modified).hash(&mut hasher);
    }
    hasher.finish()
}

fn note_failure(error: &mut Option<CommandError>, path: &Path, message: String) {
    applog!("[pak] {}: {}", path.display(), message);
    error.get_or_insert_with(|| container_error(message));
}

pub(crate) fn mount_dropped(app: &AppHandle, paths: Vec<String>, listing: &Listing, progress: &DropProgress) -> Result<Containers, CommandError> {
    let mut out = Containers::default();
    let mut dropped: HashSet<PathBuf> = HashSet::new();
    let mut paks: Vec<PathBuf> = Vec::new();
    let mut tocs: Vec<PathBuf> = Vec::new();
    let mut listed: Vec<ListedFile> = Vec::new();
    for text in paths {
        let path = PathBuf::from(&text);
        if is_pak(&path) {
            dropped.insert(path.clone());
            paks.push(path);
        } else if let Some(toc) = container_toc(&path) {
            dropped.insert(toc.clone());
            tocs.push(toc);
            out.consumed.push(text);
        } else {
            if path.is_dir() {
                listed.extend(listing.files(&path));
            }
            out.rest.push(text);
        }
    }
    for file in &listed {
        match file.path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
            Some("pak") => paks.push(file.path.clone()),
            Some("utoc") => tocs.push(file.path.clone()),
            _ => {}
        }
    }
    if paks.is_empty() && tocs.is_empty() {
        return Ok(out);
    }
    for list in [&mut paks, &mut tocs] {
        list.sort_by_cached_key(|p| container_order(p));
        list.dedup();
    }
    let mut containers: Vec<PathBuf> = Vec::new();
    let mut opened = Vec::new();
    let (pak_count, paks_done) = (paks.len(), AtomicUsize::new(0));
    let open_pak = |path: PathBuf| {
        let pak = PakFile::open(&path);
        progress.report(paks_done.fetch_add(1, Ordering::Relaxed) + 1, pak_count);
        (path, pak)
    };
    progress.stage(0.0, PAKS_SHARE);
    for (path, pak) in paks.into_par_iter().map(open_pak).collect::<Vec<_>>() {
        match pak {
            Ok(pak) => {
                opened.push(pak);
                out.consumed.push(path.to_string_lossy().into_owned());
                containers.push(path);
            }
            Err(e) if e == NOT_PAK_ERROR => {
                if dropped.contains(&path) {
                    out.rest.push(path.to_string_lossy().into_owned());
                }
            }
            Err(e) if dropped.contains(&path) => return Err(container_error(e)),
            Err(e) => note_failure(&mut out.error, &path, e),
        }
    }
    progress.check()?;
    let mut set = None;
    if !tocs.is_empty() {
        progress.stage(PAKS_SHARE, TOCS_SHARE);
        match IoStoreSet::open_readable(&tocs, &|done, total| progress.report(done, total)) {
            Ok((stores, failures)) => {
                for (path, e) in failures {
                    if dropped.contains(&path) {
                        return Err(container_error(e));
                    }
                    note_failure(&mut out.error, &path, e);
                }
                containers.extend(stores.stores.iter().map(|s| s.path.clone()));
                set = Some(stores);
            }
            Err(e) if tocs.iter().any(|p| dropped.contains(p)) => return Err(container_error(e)),
            Err(e) => note_failure(&mut out.error, &tocs[0], e),
        }
    }
    progress.check()?;
    if containers.is_empty() {
        return Ok(out);
    }
    let tocs: HashSet<&PathBuf> = containers.iter().filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("utoc"))).collect();
    out.consumed.extend(listed.iter().filter(|f| container_toc(&f.path).is_some_and(|toc| tocs.contains(&toc))).map(|f| f.path.to_string_lossy().into_owned()));
    progress.stage(TOCS_SHARE, 1.0);
    let (tree, files) = PackTree::new(opened, set, &|done, total| progress.report(done, total));
    if files.packages.is_empty() && files.files.is_empty() {
        return if dropped.is_empty() { Ok(out) } else { Err(container_error(NO_PACKAGES_ERROR.to_string())) };
    }
    progress.check()?;
    let dir = new_mount_dir(app)?;
    let native = |rel: &str| dir.join(rel.split('/').collect::<PathBuf>());
    let loose: Vec<ListedFile> = files.files.iter().map(|f| ListedFile { path: native(&f.path), size: f.size, mtime: 0 }).collect();
    copy_mappings(&containers, &listed, &dir);
    write_packed_mappings(&tree, &loose, &dir);
    unrealfs::lazy::mount(&dir, Box::new(tree));
    crate::storage::allow_asset_paths(app, std::slice::from_ref(&dir));
    let packages = files.packages.into_iter().map(|f| (f.path, f.size)).collect();
    out.mounted = Some(Mounted { dir, packages, files: loose, stamp: stamp_of(&containers) });
    Ok(out)
}

fn new_mount_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.state::<crate::temp::AppState>().instance_dir.join("pak");
    let failed = |e: std::io::Error| format!("Failed to create temp dir: {}", e);
    std::fs::create_dir_all(&base).map_err(failed)?;
    let dir = tempfile::Builder::new().prefix("pak_").tempdir_in(&base).map_err(failed)?.keep();
    Ok(plain_canonical(&dir).unwrap_or(dir))
}

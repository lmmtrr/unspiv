use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use unspiv_core::Listing;
use unspiv_core::scan::ListedFile;
use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri::ipc::Channel;

use crate::binary::{BinaryFile, binary_file, cri_file, dropped_files, is_media, list_dirs, media_files, packaged_file};
use crate::catalog::{CatalogScan, OpenResult};
use crate::error::CommandError;
use crate::loader::{expand_archives, handle_dropped_paths_blocking, is_model_entry_file, plain_canonical};
use crate::run_blocking;
use crate::scenes::SceneData;
use crate::temp::{discard_temp_dir, create_model_temp_dir, replace_archive_dir};
use crate::texture_links::TextureLinks;
use crate::unity_project::PackageCache;
use crate::unity_stage::is_unity_bundle_file;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DropResult {
    catalog: Option<OpenResult>,
    scenes: Vec<SceneData>,
    files: Vec<BinaryFile>,
    remembered: bool,
}

const EXTRACT_SHARE: f64 = 0.5;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Default)]
pub struct OpenJobs {
    current: Mutex<Arc<AtomicBool>>,
    running: Mutex<()>,
}

impl OpenJobs {
    fn begin(&self) -> Arc<AtomicBool> {
        let next = Arc::new(AtomicBool::new(false));
        std::mem::replace(&mut *self.current.lock().unwrap(), next.clone()).store(true, Ordering::Relaxed);
        next
    }

    fn cancel(&self) {
        self.current.lock().unwrap().store(true, Ordering::Relaxed);
    }
}

pub(crate) struct DropProgress {
    cancel: Arc<AtomicBool>,
    channel: Channel<f64>,
    state: Mutex<ProgressState>,
}

struct ProgressState {
    base: f64,
    span: (f64, f64),
    stage: (f64, f64),
    sent: f64,
    at: Option<Instant>,
}

impl DropProgress {
    pub(crate) fn new(channel: Channel<f64>, cancel: Arc<AtomicBool>) -> Self {
        Self { cancel, channel, state: Mutex::new(ProgressState { base: 0.0, span: (0.0, 1.0), stage: (0.0, 0.0), sent: 0.0, at: None }) }
    }

    pub(crate) fn cancel_flag(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }

    pub(crate) fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    pub(crate) fn check(&self) -> Result<(), CommandError> {
        if self.cancelled() { Err(CommandError::new(CommandError::CANCELLED, "cancelled")) } else { Ok(()) }
    }

    pub(crate) fn start_from(&self, base: f64) {
        self.state.lock().unwrap().base = base;
    }

    pub(crate) fn span(&self, lo: f64, hi: f64) {
        let mut s = self.state.lock().unwrap();
        s.span = (lo, hi);
        s.stage = (0.0, 0.0);
    }

    pub(crate) fn rest_from(&self, at: f64) {
        let mut s = self.state.lock().unwrap();
        let lo = s.span.0 + (s.span.1 - s.span.0) * at;
        s.span = (lo, s.span.1);
        s.stage = (0.0, 0.0);
    }

    pub(crate) fn stage(&self, lo: f64, hi: f64) {
        let mut s = self.state.lock().unwrap();
        s.stage = (lo, hi);
        self.send(&mut s, 0.0, true);
    }

    pub(crate) fn report(&self, done: usize, total: usize) {
        let mut s = self.state.lock().unwrap();
        let frac = if total == 0 { 1.0 } else { done as f64 / total as f64 };
        self.send(&mut s, frac, done >= total);
    }

    fn send(&self, s: &mut ProgressState, frac: f64, force: bool) {
        let local = s.stage.0 + (s.stage.1 - s.stage.0) * frac.clamp(0.0, 1.0);
        let ratio = s.base + (1.0 - s.base) * (s.span.0 + (s.span.1 - s.span.0) * local);
        if ratio <= s.sent || !(force || s.at.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL)) {
            return;
        }
        s.sent = ratio;
        s.at = Some(Instant::now());
        let _ = self.channel.send(ratio);
    }
}

#[tauri::command]
pub async fn drop_open(app: AppHandle, paths: Vec<String>, merge_sequential: bool, prefer_archives: bool, refresh: bool, on_progress: Channel<f64>) -> Result<DropResult, CommandError> {
    crate::storage::extend_asset_paths(&app, &paths)?;
    let progress = DropProgress::new(on_progress, app.state::<OpenJobs>().begin());
    run_blocking(move || {
        let jobs = app.state::<OpenJobs>();
        let _running = jobs.running.lock().unwrap_or_else(PoisonError::into_inner);
        open_blocking(app.clone(), paths, merge_sequential, prefer_archives, refresh, &progress)
    })
    .await
}

#[tauri::command]
pub async fn drop_verify(app: AppHandle, path: String) -> Result<bool, CommandError> {
    crate::storage::ensure_readable(&app, &path)?;
    let cancel = app.state::<OpenJobs>().current.lock().unwrap().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let dir = Path::new(&path);
        let stop = cancel.clone();
        let listing = Listing::cached(crate::storage::index_dir(&app).ok()).with_gate(move || crate::activity::wait_until_quiet(&stop));
        let files = unspiv_core::scan::run_quietly(|| listing.files(dir))?;
        Ok(!cancel.load(Ordering::Relaxed) && dir.is_dir() && crate::catalog::differs_from_opened(&app, dir, &files))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn is_plain_file(path: &Path) -> bool {
    crate::tools::archive_ext(path).is_none() && !path.extension().is_some_and(|ext| ["pak", "utoc"].iter().any(|e| ext.eq_ignore_ascii_case(e)))
}

#[tauri::command]
pub fn drop_cancel(jobs: State<'_, OpenJobs>) {
    jobs.cancel();
}

fn open_blocking(app: AppHandle, paths: Vec<String>, merge_sequential: bool, prefer_archives: bool, refresh: bool, progress: &DropProgress) -> Result<DropResult, CommandError> {
    progress.check()?;
    progress.stage(0.0, EXTRACT_SHARE);
    let on_extract = |done: u64, total: u64| progress.report(done as usize, total as usize);
    let (paths, archive_dir) = expand_archives(paths, prefer_archives, &on_extract, &progress.cancel, || create_model_temp_dir(&app))?;
    if archive_dir.is_some() {
        progress.start_from(EXTRACT_SHARE);
        crate::storage::allow_asset_paths(&app, &paths);
    }
    let listing = Listing::cached(crate::storage::index_dir(&app).ok().filter(|_| archive_dir.is_none()));
    let remembered = !refresh && matches!(paths.as_slice(), [path] if listing.remember(Path::new(path), is_plain_file));
    let mut scan = match crate::catalog::open_blocking(&app, paths.clone(), &listing, progress) {
        Ok(scan) => scan,
        Err(e) => {
            discard_temp_dir(archive_dir);
            return Err(e);
        }
    };
    let opened = scan.opened.take();
    match finish_open(&app, paths, merge_sequential, prefer_archives, archive_dir, &listing, scan, progress) {
        Ok(result) => {
            if let Some(opened) = opened {
                opened.commit(&app, refresh);
            }
            Ok(DropResult { remembered, ..result })
        }
        Err(e) => {
            if let Some(opened) = opened {
                opened.discard();
            }
            Err(e)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_open(
    app: &AppHandle,
    paths: Vec<String>,
    merge_sequential: bool,
    prefer_archives: bool,
    archive_dir: Option<tempfile::TempDir>,
    listing: &Listing,
    scan: CatalogScan,
    progress: &DropProgress,
) -> Result<DropResult, CommandError> {
    progress.stage(0.6, 0.6);
    let has_catalog = !scan.result.is_empty();
    let mut owned: HashSet<PathBuf> = scan.consumed.iter().map(PathBuf::from).collect();
    if has_catalog {
        let spelling = dropped_spelling(&paths);
        owned.extend(scan.records.iter().filter_map(|r| spelling(r)));
    }
    let legacy: Vec<String> = paths.iter().filter(|p| !owned.contains(Path::new(p)) && loader_accepts(Path::new(p))).cloned().collect();
    let (scenes, error) = if legacy.is_empty() {
        (Vec::new(), None)
    } else {
        match handle_dropped_paths_blocking(legacy, merge_sequential, prefer_archives, app.clone(), listing, &owned, &progress.cancel) {
            Ok(map) => (flatten(map), None),
            Err(e) => (Vec::new(), Some(e)),
        }
    };
    progress.stage(0.75, 0.75);
    let not_owned = |f: &ListedFile| !owned.contains(&f.path);
    let in_dirs: Vec<ListedFile> = list_dirs(app, &paths, listing).into_par_iter().filter(not_owned).collect();
    let dropped: Vec<ListedFile> = dropped_files(app, &paths).into_iter().filter(not_owned).collect();
    let has_models = has_catalog || !scenes.is_empty();
    let cri = CriFiles::new(&paths, scan.cri);
    let (cri_in_dirs, in_dirs) = cri.split(in_dirs);
    let (cri_dropped, dropped) = cri.split(dropped);
    let mut files = collect_files(&in_dirs, &dropped, has_catalog, !scenes.is_empty());
    files.extend(cri_in_dirs);
    files.extend(cri_dropped);
    let packages: Vec<PathBuf> = in_dirs.iter().map(|f| &f.path).filter(|path| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("unitypackage"))).cloned().collect();
    files.extend(app.state::<PackageCache>().models(&packages, &progress.cancel).into_iter().map(|(package, name)| packaged_file(&package, name)));
    files.extend(packed_files(&scan.packed, has_models, files.is_empty()));
    let has_media = files.iter().any(|f| f.media.is_some());
    if !has_models && !has_media && let Some(e) = scan.pack_error {
        return Err(e);
    }
    if !has_models && files.is_empty() && let Some(e) = error {
        return Err(e);
    }
    if progress.cancelled() {
        discard_temp_dir(archive_dir);
        return Err(CommandError::new(CommandError::CANCELLED, "cancelled"));
    }
    if has_models || !files.is_empty() {
        replace_archive_dir(app, archive_dir);
    }
    progress.stage(1.0, 1.0);
    Ok(DropResult { catalog: Some(scan.result), scenes, files, remembered: false })
}

struct CriFiles(HashMap<PathBuf, String>);

impl CriFiles {
    fn new(paths: &[String], found: Vec<(PathBuf, String)>) -> Self {
        let spelling = dropped_spelling(paths);
        CriFiles(found.into_iter().filter(|(path, _)| !is_media(path)).filter_map(|(path, ext)| Some((spelling(&path)?, ext))).collect())
    }

    fn split(&self, files: Vec<ListedFile>) -> (Vec<BinaryFile>, Vec<ListedFile>) {
        let mut found = Vec::new();
        let mut rest = Vec::new();
        for f in files {
            match self.0.get(&f.path).and_then(|ext| cri_file(&f, ext)) {
                Some(file) => found.push(file),
                None => rest.push(f),
            }
        }
        (found, rest)
    }
}

fn collect_files(in_dirs: &[ListedFile], dropped: &[ListedFile], has_catalog: bool, has_scenes: bool) -> Vec<BinaryFile> {
    let has_models = has_catalog || has_scenes;
    let links = TextureLinks::new(&[in_dirs, dropped].concat(), has_models);
    let leftover: Vec<ListedFile> = dropped.iter().filter(|f| !has_scenes || !loader_accepts(&f.path)).cloned().collect();
    let mut files = media_files(in_dirs, &links, has_models);
    files.extend(media_files(&leftover, &links, false));
    files.extend(leftover.iter().filter(|f| !is_media(&f.path)).map(|f| binary_file(f, &links)));
    if !has_models && files.is_empty() {
        files.extend(in_dirs.iter().filter(|f| f.path.extension().is_none_or(|ext| ext != "meta")).map(|f| binary_file(f, &links)));
    }
    files
}

fn packed_files(packed: &[ListedFile], has_models: bool, only_files: bool) -> Vec<BinaryFile> {
    let links = TextureLinks::new(&[], has_models);
    let mut files = media_files(packed, &links, has_models);
    if files.is_empty() && !has_models && only_files {
        files = packed.iter().map(|f| binary_file(f, &links)).collect();
    }
    files.into_iter().map(BinaryFile::packed).collect()
}

fn loader_accepts(path: &Path) -> bool {
    path.is_dir() || (path.is_file() && (is_model_entry_file(path) || is_unity_bundle_file(path)))
}

fn dropped_spelling(paths: &[String]) -> impl Fn(&Path) -> Option<PathBuf> {
    let roots: Vec<(PathBuf, PathBuf)> = paths.iter().map(PathBuf::from).filter_map(|p| plain_canonical(&p).map(|c| (c, p))).collect();
    move |r| roots.iter().find_map(|(c, p)| r.strip_prefix(c).ok().map(|rel| if rel.as_os_str().is_empty() { p.clone() } else { p.join(rel) }))
}

fn flatten(map: HashMap<String, Vec<SceneData>>) -> Vec<SceneData> {
    let mut out: Vec<SceneData> = Vec::new();
    for (root, scenes) in map {
        for mut scene in scenes {
            if scene.root().is_none() {
                scene.set_root(root.clone());
            }
            if !out.iter().any(|s| s.same_scene(&scene)) {
                out.push(scene);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{CriFiles, OpenJobs, collect_files, packed_files};
    use std::sync::atomic::Ordering;
    use unspiv_core::scan::{ListedFile, list_file_entries};

    fn names(files: Vec<crate::binary::BinaryFile>) -> Vec<String> {
        let mut v: Vec<String> = files
            .iter()
            .map(|f| serde_json::to_value(f).unwrap()["path"].as_str().unwrap().replace('\\', "/").rsplit('/').next().unwrap().to_string())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn a_new_open_or_a_cancel_stops_only_the_current_one() {
        let jobs = OpenJobs::default();
        let first = jobs.begin();
        let second = jobs.begin();
        assert!(first.load(Ordering::Relaxed) && !second.load(Ordering::Relaxed));
        jobs.cancel();
        assert!(second.load(Ordering::Relaxed));
        assert!(!jobs.begin().load(Ordering::Relaxed));
    }

    #[test]
    fn hides_images_linked_from_models() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        std::fs::create_dir_all(d.join("FBX")).unwrap();
        std::fs::create_dir_all(d.join("PNG")).unwrap();
        std::fs::write(d.join("FBX/hero.gltf"), r#"{"images":[{"uri":"body.png"}]}"#).unwrap();
        for f in ["PNG/body.png", "PNG/extra.png"] {
            std::fs::write(d.join(f), b"x").unwrap();
        }
        let files = collect_files(&list_file_entries(d), &[], false, false);
        let textures: Vec<String> = files
            .iter()
            .filter_map(|f| serde_json::to_value(f).unwrap()["textures"].as_object().cloned())
            .flatten()
            .map(|(_, t)| t.as_str().unwrap().replace('\\', "/"))
            .collect();
        assert_eq!(names(files), ["extra.png", "hero.gltf"]);
        assert_eq!(textures.len(), 1);
        assert!(textures[0].ends_with("PNG/body.png"));
    }

    #[test]
    fn packed_files_prefer_media() {
        let file = |name: &str| ListedFile { path: name.into(), size: 1, mtime: 0 };
        let all = [file("a.png"), file("b.json"), file("c.data")];
        assert_eq!(names(packed_files(&all, true, true)), ["a.png"]);
        assert_eq!(names(packed_files(&all, false, true)), ["a.png", "b.json"]);
        assert_eq!(names(packed_files(&all[2..], false, true)), ["c.data"]);
        assert_eq!(names(packed_files(&all[2..], true, true)), Vec::<String>::new());
    }

    #[test]
    fn cri_files_are_found_by_content() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let cue_sheet = [&b"@UTF"[..], &[0; 600], b"WaveformTable\0"].concat();
        let adx = [&[0x80, 0, 0, 0x14][..], &[0; 14], b"(c)CRI"].concat();
        let contents: [(&str, &[u8]); 8] = [
            ("voice.b", &cue_sheet),
            ("bank", b"AFS2\x02\x04\x02\0"),
            ("song.dat", b"\xc8\xc3\xc1\0\x02\0"),
            ("old.x", &adx),
            ("movie.bytes", b"CRID\0\0"),
            ("config.b", b"@UTF\0\0\0\x08AcfVersion"),
            ("named.acb", &cue_sheet),
            ("data.b", b"x"),
        ];
        for (name, bytes) in contents {
            std::fs::write(d.join(name), bytes).unwrap();
        }
        let index = unspiv_core::scan_paths(&[d.to_path_buf()], &[], &unspiv_core::ScanOptions::default(), &|_, _| {}).index;
        let found = index.ignored.iter().filter_map(|f| Some((index.root.join(&f.path), f.cri.clone()?))).collect();
        let (cri, rest) = CriFiles::new(&[d.to_string_lossy().into_owned()], found).split(list_file_entries(d));
        let mut kinds: Vec<String> = cri.iter().map(|f| serde_json::to_value(f).unwrap()["container"].as_str().unwrap().to_string()).collect();
        kinds.sort();
        assert_eq!(kinds, ["acb", "acb", "adx", "hca", "usm"]);
        let mut rest: Vec<String> = rest.iter().map(|f| f.path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        rest.sort();
        assert_eq!(rest, ["config.b", "data.b", "named.acb"]);
    }

    #[test]
    fn collects_media_and_leftovers() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        for f in ["a.atlas", "a.skel", "a.png", "bg.png", "notes.txt", "data.bin", "x.model3.json"] {
            std::fs::write(d.join(f), if f == "a.atlas" { &b"a.png\nsize: 1,1\n"[..] } else { &b"x"[..] }).unwrap();
        }
        let listed = list_file_entries(d);
        let file = |n: &str| listed.iter().find(|f| f.path.ends_with(n)).cloned().unwrap();
        let only_unknown: Vec<ListedFile> = vec![file("data.bin")];
        assert_eq!(names(collect_files(&listed, &[], true, false)), ["bg.png"]);
        assert_eq!(names(collect_files(&listed, &[], false, false)), ["a.png", "bg.png", "notes.txt", "x.model3.json"]);
        assert_eq!(names(collect_files(&[], &[file("x.model3.json"), file("bg.png"), file("data.bin")], false, true)), ["bg.png", "data.bin"]);
        assert_eq!(names(collect_files(&[], &[file("a.skel"), file("a.atlas"), file("a.png")], false, true)), Vec::<String>::new());
        assert_eq!(names(collect_files(&only_unknown, &[], false, false)), ["data.bin"]);
        assert_eq!(names(collect_files(&[], &only_unknown, true, false)), ["data.bin"]);
    }
}

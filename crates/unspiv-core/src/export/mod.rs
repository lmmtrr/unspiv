pub mod glb;
pub mod list;
mod screen;
pub mod stage;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;

use crate::files::{move_file, same_content};
use crate::unity::detect;
use crate::workspace::{SHARE_DIR, Selection, Workspace, listed_mono_behaviours};
use screen::{LinkedFile, ScreenPlan};
use list::{ExportFiles, ExportSource, ModelExport, ModelSource};
use stage::StagePlan;

pub type UnrealOutputs = (Vec<(String, Vec<u8>)>, Vec<String>);

pub trait UnrealFiles: Sync {
    fn asset(&self, path: &Path, package: &str, mappings: Option<&Path>) -> Result<UnrealOutputs, String>;
    fn spine(&self, id: &str, packages: &[(String, PathBuf)], mappings: Option<&Path>, out: &Path) -> Result<(), String>;
}

pub struct UnityOnly;

impl UnrealFiles for UnityOnly {
    fn asset(&self, _: &Path, package: &str, _: Option<&Path>) -> Result<UnrealOutputs, String> {
        Err(format!("{} is an Unreal package", package))
    }

    fn spine(&self, id: &str, _: &[(String, PathBuf)], _: Option<&Path>, _: &Path) -> Result<(), String> {
        Err(format!("{} is an Unreal package", id))
    }
}

pub struct ExportPlan {
    root: PathBuf,
    files: ExportFiles,
    unlisted: Vec<(PathBuf, HashSet<(String, i64)>)>,
    screens: Vec<ScreenPlan>,
}

impl ExportPlan {
    pub fn new(ws: &Workspace, ids: &[String]) -> Self {
        let index = &ws.graph.index;
        let mut files = ExportFiles::default();
        let mut unlisted = Vec::new();
        let mut screens = Vec::new();
        let mut screen_files = HashMap::new();
        let mut screen_names = HashSet::from([SHARE_DIR.to_string()]);
        for id in ids {
            let Some(e) = ws.entry(id) else { continue };
            files.folder = export_folder(&e, &index.records[e.root]);
            if e.unlisted {
                unlisted.push((index.abs_path(&index.records[e.root]), listed_mono_behaviours(&index.records[e.root])));
                continue;
            }
            let is_unreal = e.engine == crate::unreal::ENGINE_ID;
            if matches!(e.kind.as_str(), detect::KIND_SPINE | detect::KIND_LIVE2D) {
                let source = if is_unreal {
                    let packages = e.closure(&ws.graph).0.iter().map(|&f| (index.records[f].path.clone(), index.abs_path(&index.records[f]))).collect();
                    ModelSource::Unreal(e.id.clone(), packages)
                } else {
                    ModelSource::Unity(StagePlan::new(ws, &e, true))
                };
                files.models.push(ModelExport { folder: files.folder, name: folder_name(&e.name), source });
                continue;
            }
            if e.kind == detect::KIND_UGUI {
                screens.push(ScreenPlan::new(ws, &e, unused_name(&folder_name(&e.name), &mut screen_names), &mut screen_files));
                continue;
            }
            let (records, _) = e.files_to_open(&ws.graph);
            if is_unreal && e.kind == detect::KIND_ASSETS {
                let r = &index.records[e.root];
                files.push(index.abs_path(r), ExportSource::UnrealAsset(r.path.clone()));
                continue;
            }
            if let Some(o) = e.object.as_ref().filter(|_| e.prefab().is_none()) {
                let deps = if o.class_id == 213 {
                    records.iter().filter(|&&r| r != e.root && index.records[r].engine != crate::unreal::ENGINE_ID).map(|&r| index.abs_path(&index.records[r])).collect()
                } else {
                    Vec::new()
                };
                files.push_object(index.abs_path(&index.records[e.root]), &o.file, o.path_id, deps);
                continue;
            }
            files.add_records(ws, &e, records, true);
        }
        if files.list.iter().any(|item| matches!(item.source, ExportSource::UnrealAsset(_))) || files.models.iter().any(|m| matches!(m.source, ModelSource::Unreal(..))) {
            files.mappings = ws.mappings.clone();
        }
        Self { root: index.root.clone(), files, unlisted, screens }
    }

    pub fn run(mut self, dest: &Path, hdr: bool, unreal: &dyn UnrealFiles, report: &(dyn Fn(usize, usize) + Sync), cancel: &AtomicBool) -> usize {
        let resolved: Vec<(PathBuf, Vec<(String, i64)>)> = self.unlisted.par_iter().map(|(path, listed)| (path.clone(), unlisted_objects(path, listed))).collect();
        self.files.folder = "monobehaviour";
        for (path, objects) in resolved {
            for (file, path_id) in objects {
                self.files.push_object(path.clone(), &file, path_id, Vec::new());
            }
        }
        self.files.folder = detect::KIND_UGUI;
        let screens: Vec<Vec<LinkedFile>> = self.screens.par_iter().map(|s| if cancel.load(Ordering::Relaxed) { Vec::new() } else { s.files() }).collect();
        let shared = screen::shared_fonts(&screens);
        for (screen, linked) in self.screens.iter().zip(screens) {
            for f in linked {
                let (own, common) = f.split(&shared);
                for (name, part) in [(screen.name.as_str(), own), (SHARE_DIR, common)] {
                    let Some(f) = part else { continue };
                    self.files.screen = name.to_string();
                    self.files.push_linked(f.path, f.objects, f.deps, f.name_sources);
                }
            }
        }
        if self.screens.is_empty() {
            return export_files(&self.root, &self.files, dest, dest, hdr, unreal, report, cancel);
        }
        let parent = dest.join(detect::KIND_UGUI);
        let temp = std::fs::create_dir_all(&parent).and_then(|_| tempfile::Builder::new().prefix(".export_").tempdir_in(&parent));
        let temp = match temp {
            Ok(temp) => temp,
            Err(err) => {
                applog!("[catalog] export to {}: {}", parent.display(), err);
                return 0;
            }
        };
        let written = export_files(&self.root, &self.files, dest, temp.path(), hdr, unreal, report, cancel);
        if cancel.load(Ordering::Relaxed) {
            return written;
        }
        written + screen::place_screens(temp.path(), &parent)
    }
}

pub fn export_folder(e: &crate::CatalogEntry, r: &crate::FileRecord) -> &'static str {
    match e.kind.as_str() {
        detect::KIND_SPINE => detect::KIND_SPINE,
        detect::KIND_LIVE2D => detect::KIND_LIVE2D,
        detect::KIND_UGUI => detect::KIND_UGUI,
        detect::KIND_MODEL3D => detect::KIND_MODEL3D,
        _ => detect::entry_media(e, r),
    }
}

fn unlisted_objects(path: &Path, listed: &HashSet<(String, i64)>) -> Vec<(String, i64)> {
    let Ok(Ok(meta)) = std::panic::catch_unwind(|| unityfs::metadata::Metadata::open(path)) else { return Vec::new() };
    let selection = Selection::Unlisted(listed.clone());
    meta.files
        .iter()
        .flat_map(|f| f.file.objects.iter().filter(|o| selection.wants(&f.name, o.class_id, o.path_id)).map(|o| (f.name.clone(), o.path_id)))
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn export_files(root: &Path, files: &ExportFiles, dest: &Path, screens: &Path, hdr: bool, unreal: &dyn UnrealFiles, report: &(dyn Fn(usize, usize) + Sync), cancel: &AtomicBool) -> usize {
    let t = Instant::now();
    let copy = |f: &Path, to: PathBuf| -> bool {
        if let Some(parent) = to.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::copy(f, &to).map_err(|err| applog!("[catalog] copy {}: {}", f.display(), err)).is_ok()
    };
    let total = files.models.len() + files.list.len();
    let done = AtomicUsize::new(0);
    report(0, total);
    let unreal_write = Mutex::new(());
    let write_outputs = |dir: &Path, outputs: Vec<(String, Vec<u8>)>| -> usize {
        let _guard = unreal_write.lock().unwrap();
        outputs.iter().filter(|(name, data)| write_unique(dir, name, data)).count()
    };
    let placing = Mutex::new(());
    let from_models: usize = files
        .models
        .par_iter()
        .map(|model| {
            if cancel.load(Ordering::Relaxed) {
                return 0;
            }
            let n = export_model(model, dest, files.mappings.as_deref(), unreal, &placing, cancel).unwrap_or_else(|err| {
                applog!("[catalog] export {}: {}", model.name, err);
                0
            });
            report(done.fetch_add(1, Ordering::Relaxed) + 1, total);
            n
        })
        .sum();
    let from_files: usize = files
        .list
        .par_iter()
        .map(|item| {
            let f = &item.path;
            let is_screen = !item.screen.is_empty();
            let dest = &if is_screen { screens.join(&item.screen) } else { dest.join(item.folder) };
            if cancel.load(Ordering::Relaxed) {
                return 0;
            }
            let rel = f.strip_prefix(root).map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(f.file_name().unwrap_or_default()));
            let result = match &item.source {
                ExportSource::UnrealFile => Ok(copy(f, dest.join(&rel)) as usize),
                ExportSource::Unity | ExportSource::UnityClips(_) => {
                    let options = unityfs::export::ExportOptions { by_file: false, metadata: false, objects: item.objects.clone(), dependencies: item.deps.clone(), name_sources: item.name_sources.clone(), mono_behaviour_json: item.json, hdr };
                    unityfs::export::export_bundle_file(f, dest, &options)
                }
                ExportSource::UnrealAsset(package) => std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unreal.asset(f, package, files.mappings.as_deref())))
                    .unwrap_or_else(|_| Err(format!("failed to read {}", package)))
                    .map(|(outputs, errors)| {
                        for err in errors {
                            applog!("[catalog] export {}: {}", f.display(), err);
                        }
                        write_outputs(dest, outputs)
                    }),
            };
            let n = result.unwrap_or_else(|err| {
                applog!("[catalog] export {}: {} (copied as is)", f.display(), err);
                let sources = match &item.source {
                    ExportSource::Unity | ExportSource::UnityClips(_) | ExportSource::UnrealFile => vec![f.clone()],
                    ExportSource::UnrealAsset(_) => unrealfs::package_files(f),
                };
                sources.iter().filter(|s| copy(s, dest.join(s.file_name().unwrap_or_default()))).count()
            });
            report(done.fetch_add(1, Ordering::Relaxed) + 1, total);
            if is_screen { 0 } else { n }
        })
        .sum();
    let written = from_models + from_files;
    tracelog!("[catalog] export: {} files from {} sources in {} ms", written, total, t.elapsed().as_millis());
    written
}

fn export_model(model: &ModelExport, dest: &Path, mappings: Option<&Path>, unreal: &dyn UnrealFiles, placing: &Mutex<()>, cancel: &AtomicBool) -> Result<usize, String> {
    let parent = dest.join(model.folder);
    std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let temp = tempfile::Builder::new().prefix(".export_").tempdir_in(&parent).map_err(|e| e.to_string())?;
    let out = temp.path().join("model");
    match &model.source {
        ModelSource::Unity(plan) => {
            let parts = plan.parts();
            let wanted = plan.scene.as_deref();
            plan.extract(parts.as_ref(), &out, &mut |_| {}, cancel);
            if plan.is_spine && (parts.is_none() || !crate::scenes::has_spine_images(&out, wanted)) {
                if parts.is_some() {
                    let _ = std::fs::remove_dir_all(&out);
                    plan.extract(None, &out, &mut |_| {}, cancel);
                }
                crate::scenes::remove_unused_images(&out, wanted);
            }
            for f in files_under(&out).iter().filter(|f| f.to_string_lossy().ends_with(".meta.json")) {
                let _ = std::fs::remove_file(out.join(f));
            }
            crate::scenes::process_directory(&out, &out, false)?;
            crate::scenes::sort_live2d_files(&out);
            if let Some(wanted) = wanted.filter(|_| plan.is_spine) {
                crate::scenes::remove_other_spines(&out, wanted);
            }
        }
        ModelSource::Unreal(id, packages) => unreal.spine(id, packages, mappings, &out)?,
    }
    if cancel.load(Ordering::Relaxed) {
        return Ok(0);
    }
    let _guard = placing.lock().unwrap();
    match place_model(&out, &parent, &model.name) {
        0 => Err("no files".to_string()),
        n => Ok(n),
    }
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(e.path()),
                _ => found.extend(e.path().strip_prefix(dir).map(PathBuf::from)),
            }
        }
    }
    found.sort();
    found
}

fn place_model(from: &Path, parent: &Path, name: &str) -> usize {
    let files = files_under(from);
    if files.is_empty() {
        return 0;
    }
    let names = std::iter::once(name.to_string()).chain((2..).map(|n| format!("{} ({})", name, n)));
    for target in names.map(|n| parent.join(n)) {
        if target.exists() {
            if files_under(&target) == files && files.iter().all(|f| same_content(&from.join(f), &target.join(f))) {
                return files.len();
            }
            continue;
        }
        return files
            .iter()
            .filter(|f| {
                let to = target.join(f);
                to.parent().is_some_and(|p| std::fs::create_dir_all(p).is_ok()) && move_file(&from.join(f), &to)
            })
            .count();
    }
    0
}

pub fn unused_name(name: &str, taken: &mut HashSet<String>) -> String {
    std::iter::once(name.to_string()).chain((2..).map(|n| format!("{} ({})", name, n))).find(|n| taken.insert(n.to_lowercase())).unwrap_or_default()
}

pub fn folder_name(name: &str) -> String {
    let clean: String = name.chars().take(100).map(|c| if c.is_control() || "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect();
    match clean.trim().trim_end_matches(['.', ' ']) {
        "" => "model".to_string(),
        name => name.to_string(),
    }
}

fn write_unique(dir: &Path, file_name: &str, data: &[u8]) -> bool {
    match unityfs::export::write_unique_file(dir, file_name, data) {
        Ok(written) => written.is_some(),
        Err(err) => {
            applog!("[catalog] write {}: {}", dir.join(file_name).display(), err);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{folder_name, place_model, unused_name};
    use super::list::ExportFiles;

    #[test]
    fn a_model_folder_is_reused_only_for_the_same_files() {
        let dir = tempfile::tempdir().unwrap();
        let export = |data: &str| {
            let from = dir.path().join(".export").join("model");
            std::fs::create_dir_all(from.join("sub")).unwrap();
            std::fs::write(from.join("texture_00.png"), data).unwrap();
            std::fs::write(from.join("sub/a.json"), "x").unwrap();
            place_model(&from, dir.path(), "fox")
        };
        assert_eq!([export("one"), export("one"), export("two"), export("two")], [2; 4]);
        let read = |f: &str| std::fs::read_to_string(dir.path().join(f)).unwrap();
        assert_eq!([read("fox/texture_00.png"), read("fox (2)/texture_00.png"), read("fox (2)/sub/a.json")], ["one", "two", "x"]);
        assert!(!dir.path().join("fox (3)").exists());
    }

    #[test]
    fn a_shared_file_is_exported_for_each_screen() {
        let mut files = ExportFiles { folder: "ugui", ..Default::default() };
        let mut taken = std::collections::HashSet::new();
        for (name, id) in [("fox", 1), ("Fox", 2), ("owl", 3)] {
            files.screen = unused_name(name, &mut taken);
            for id in [id, id + 10] {
                files.push_linked("shared".into(), Some([("cab".to_string(), [id].into())].into()), Vec::new(), Vec::new());
            }
        }
        let found: Vec<(&str, usize)> = files.list.iter().map(|i| (i.screen.as_str(), i.objects.as_ref().unwrap()["cab"].len())).collect();
        assert_eq!(found, [("fox", 2), ("Fox (2)", 2), ("owl", 2)]);
    }

    #[test]
    fn folder_names_are_valid() {
        assert_eq!(["a/b:c", "fox. ", "...", "ねこ 1"].map(folder_name), ["a_b_c", "fox", "model", "ねこ 1"]);
    }
}

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rayon::prelude::*;

use super::CatalogState;

pub fn load_unreal_env(files: &[(String, PathBuf)], mappings: Option<&Path>, on_read: &(dyn Fn() + Sync)) -> unrealfs::UeEnvironment {
    let datas: Vec<Vec<(String, Vec<u8>)>> = files
        .par_iter()
        .map(|(rel, abs)| {
            let data = if unityfs::pressure::check().is_ok() { unrealfs::read_package_files(rel, abs) } else { Vec::new() };
            on_read();
            data
        })
        .collect();
    let mut env = unrealfs::UeEnvironment::default();
    if let Some(m) = mappings {
        if let Ok(bytes) = std::fs::read(m) {
            env.add_file(&m.to_string_lossy(), bytes);
        }
    }
    for (path, bytes) in datas.into_iter().flatten() {
        env.add_file(&path, bytes);
    }
    env
}

fn unreal_spine_outputs(id: &str, files: &[(String, PathBuf)], mappings: Option<&Path>) -> Result<Vec<unrealfs::spine::SpineOutput>, String> {
    let mut env = load_unreal_env(files, mappings, &|| {});
    let outputs = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| env.spine_outputs()))
        .map_err(|_| format!("failed to read Spine assets of {}", id))??;
    for e in env.errors() {
        applog!("[catalog] spine {}: {}", id, e);
    }
    Ok(outputs)
}

pub(super) fn extract_unreal_spine(id: &str, files: &[(String, PathBuf)], mappings: Option<&Path>, out: &Path) -> Result<(), String> {
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    let mut seen = HashSet::new();
    for o in unreal_spine_outputs(id, files, mappings)? {
        if seen.insert(o.file_name.to_lowercase()) {
            let target = crate::seven_zip::entry_path(out, &o.file_name).map_err(|e| e.to_string())?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(target, &o.data).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[derive(Clone, serde::Serialize)]
pub struct UnrealClip {
    pub path: String,
    pub name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub companions: Vec<String>,
    #[serde(skip)]
    pub sources: Vec<String>,
}

impl UnrealClip {
    pub fn paths(&self) -> impl Iterator<Item = &String> {
        std::iter::once(&self.path).chain(&self.companions)
    }
}

pub(super) fn joined_sequences(graph: &unspiv_core::DepGraph, i: usize) -> Vec<usize> {
    let records = &graph.index.records;
    if !unrealfs::montage::MONTAGE_CLASSES.iter().chain(unrealfs::blend_space::BLEND_SPACE_CLASSES).any(|c| records[i].has_type(c)) {
        return Vec::new();
    }
    graph.deps(i).iter().copied().filter(|&d| records[d].has_type("AnimSequence")).collect()
}

fn keep_branching(state: &CatalogState, montages: Vec<PathBuf>) -> HashSet<PathBuf> {
    let known = state.branching.lock().unwrap().clone();
    let read: Vec<(PathBuf, bool)> = montages
        .into_par_iter()
        .map(|path| {
            let branches = known.get(&path).copied().unwrap_or_else(|| {
                let parse = || unrealfs::package::Package::open(&path).is_ok_and(|pkg| unrealfs::montage::has_choices(&pkg));
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(parse)).unwrap_or(false)
            });
            (path, branches)
        })
        .collect();
    state.branching.lock().unwrap().extend(read.iter().cloned());
    read.into_iter().filter(|r| r.1).map(|r| r.0).collect()
}

pub fn entry_unreal_clips(state: &CatalogState, id: &str) -> Result<Vec<UnrealClip>, String> {
    let guard = state.workspace.lock().unwrap();
    let ws = guard.as_ref().ok_or("no workspace")?;
    let e = ws.entry(id).ok_or_else(|| format!("unknown entry: {}", id))?;
    let (files, _) = e.closure(&ws.graph);
    let (own, _) = ws.graph.closure(e.root);
    let records = &ws.graph.index.records;
    let skeletons: HashSet<usize> = files.iter().copied().filter(|&f| records[f].has_type("Skeleton")).collect();
    let files: HashSet<usize> = files.into_iter().collect();
    let own: HashSet<usize> = own.into_iter().collect();
    let is_single = |i: usize| !records[i].has_type("AnimSequence") && joined_sequences(&ws.graph, i).len() == 1;
    let mut found: Vec<(bool, String, String, Vec<String>, Option<PathBuf>)> = (0..records.len())
        .filter(|i| !files.contains(i) && (records[*i].has_type("AnimSequence") || !joined_sequences(&ws.graph, *i).is_empty()))
        .filter_map(|i| {
            let deps: Vec<usize> = ws.graph.deps(i).iter().copied().filter(|d| skeletons.contains(d)).collect();
            if deps.is_empty() {
                return None;
            }
            let part_only = !deps.iter().any(|d| own.contains(d));
            Some((part_only, records[i].path.clone(), unspiv_core::naming::display_name(records[i].file_name(), &[]), joined_sequences(&ws.graph, i).into_iter().map(|s| records[s].path.clone()).collect(), is_single(i).then(|| ws.graph.index.abs_path(&records[i]))))
        })
        .collect();
    drop(guard);
    let branching = keep_branching(state, found.iter().filter_map(|c| c.4.clone()).collect());
    found.retain(|c| c.4.as_ref().is_none_or(|path| branching.contains(path)));
    found.sort_by(|a, b| unspiv_core::catalog::natural_cmp(&a.1, &b.1));
    let mut clips: Vec<UnrealClip> = found
        .iter()
        .filter(|c| !c.0)
        .map(|(_, path, name, sources, _)| UnrealClip { path: path.clone(), name: name.clone(), companions: Vec::new(), sources: sources.clone() })
        .collect();
    for (_, path, name, sources, _) in found.into_iter().filter(|c| c.0) {
        match clips.iter_mut().find(|c| c.name == name && c.companions.is_empty()) {
            Some(c) => {
                c.companions.push(path);
                c.sources.extend(sources);
            }
            None => clips.push(UnrealClip { path, name, companions: Vec::new(), sources }),
        }
    }
    clips.sort_by(|a, b| unspiv_core::catalog::natural_cmp(&a.path, &b.path));
    Ok(clips)
}

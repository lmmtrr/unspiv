pub mod detect;
pub mod image_uses;
pub mod links;
pub mod model_files;
pub mod prefabs;
pub mod rig;
pub mod scan;
pub mod scene_models;

pub use detect::{AssetFileDetector, CATEGORY_CHARACTER, KIND_MODEL3D, Model2dDetector, Model3dDetector, asset_media, clips_of_same_model};
pub use scan::{UnityScanner, is_builtin_key};

const CLIP_SOURCE_DEPTH: usize = 3;
const CLIP_SOURCE_LIMIT: usize = 64;

pub fn clip_name_sources(graph: &crate::graph::DepGraph, root: usize) -> Vec<usize> {
    let records = &graph.index.records;
    let mut seen = std::collections::HashSet::from([root]);
    let mut frontier = vec![root];
    let mut sources = Vec::new();
    for &d in graph.deps(root) {
        if seen.insert(d) && names_paths(&records[d]) {
            sources.push(d);
        }
    }
    for _ in 0..CLIP_SOURCE_DEPTH {
        let mut next = Vec::new();
        for &f in &frontier {
            for &r in graph.referrers(f) {
                if seen.insert(r) {
                    if names_paths(&records[r]) {
                        sources.push(r);
                        push_meshes(graph, r, &mut seen, &mut sources);
                    }
                    next.push(r);
                }
            }
        }
        if next.is_empty() {
            break;
        }
        frontier = next;
    }
    let dir = folders(&records[root].path);
    let name = file_name(&records[root].path);
    let mut candidates: Vec<(usize, bool, usize, usize)> = records
        .iter()
        .enumerate()
        .filter(|(i, r)| !seen.contains(i) && r.engine == scan::ENGINE_ID && (r.has_type("Avatar") || r.has_type("Transform")))
        .map(|(i, r)| {
            let other = folders(&r.path);
            let shared = dir.iter().zip(&other).take_while(|(a, b)| a == b).count();
            let distance = dir.len() + other.len() - 2 * shared;
            (distance, !r.has_type("Avatar"), usize::MAX - common_prefix(&name, &file_name(&r.path)), i)
        })
        .collect();
    candidates.sort();
    for (_, _, _, i) in candidates {
        if sources.len() >= CLIP_SOURCE_LIMIT {
            break;
        }
        if !seen.insert(i) {
            continue;
        }
        sources.push(i);
        push_meshes(graph, i, &mut seen, &mut sources);
    }
    sources.truncate(CLIP_SOURCE_LIMIT);
    sources
}

fn push_meshes(graph: &crate::graph::DepGraph, i: usize, seen: &mut std::collections::HashSet<usize>, sources: &mut Vec<usize>) {
    for &d in graph.deps(i) {
        if graph.index.records[d].has_type("Mesh") && seen.insert(d) {
            sources.push(d);
        }
    }
}

fn folders(path: &str) -> Vec<String> {
    let parent = std::path::Path::new(path).parent().map(|p| p.to_path_buf()).unwrap_or_default();
    parent.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect()
}

fn file_name(path: &str) -> String {
    std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

fn names_paths(r: &crate::FileRecord) -> bool {
    r.engine == scan::ENGINE_ID && (r.has_type("Transform") || r.has_type("Avatar") || r.has_type("MonoBehaviour"))
}

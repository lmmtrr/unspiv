use std::collections::HashMap;

use rayon::prelude::*;
use serde::Serialize;

use crate::index::{FileRecord, Index};
use crate::{Catalog, DepGraph};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    Same,
    Added,
    Changed,
}

pub struct IndexDiff {
    pub files: Vec<Change>,
    pub matched: Vec<Option<usize>>,
    pub removed: Vec<usize>,
}

fn unity_key(r: &FileRecord) -> Option<String> {
    (r.engine == crate::unity::scan::ENGINE_ID && !r.provides.is_empty()).then(|| r.provides.join("|"))
}

fn suffixes(path: &str) -> impl Iterator<Item = String> + '_ {
    let lower = path.to_lowercase();
    let starts: Vec<usize> = std::iter::once(0).chain(lower.match_indices('/').map(|(i, _)| i + 1)).collect();
    starts.into_iter().map(move |s| lower[s..].to_string())
}

fn unique_map(items: impl Iterator<Item = (String, usize)>) -> HashMap<String, Option<usize>> {
    let mut map: HashMap<String, Option<usize>> = HashMap::new();
    for (k, i) in items {
        map.entry(k).and_modify(|v| *v = None).or_insert(Some(i));
    }
    map
}

fn same_content(a: &FileRecord, b: &FileRecord) -> bool {
    a.size == b.size && a.types == b.types && a.error.is_some() == b.error.is_some()
}

pub fn diff_indexes(current: &Index, base: &Index) -> IndexDiff {
    let by_key = unique_map(base.records.iter().enumerate().filter_map(|(i, r)| unity_key(r).map(|k| (k, i))));
    let by_suffix = unique_map(base.records.iter().enumerate().flat_map(|(i, r)| suffixes(&r.path).map(move |s| (s, i))));
    let matched: Vec<Option<usize>> = current
        .records
        .par_iter()
        .map(|r| unity_key(r).and_then(|k| by_key.get(&k).copied().flatten()).or_else(|| suffixes(&r.path).find_map(|s| by_suffix.get(&s).copied().flatten())))
        .collect();
    let files = current
        .records
        .iter()
        .zip(&matched)
        .map(|(r, m)| match m {
            None => Change::Added,
            Some(b) if same_content(r, &base.records[*b]) => Change::Same,
            Some(_) => Change::Changed,
        })
        .collect();
    let mut used = vec![false; base.records.len()];
    for b in matched.iter().flatten() {
        used[*b] = true;
    }
    let removed = (0..base.records.len()).filter(|&i| !used[i]).collect();
    IndexDiff { files, matched, removed }
}

pub fn entry_changes(graph: &DepGraph, catalog: &Catalog, diff: &IndexDiff) -> Vec<Change> {
    catalog
        .entries
        .par_iter()
        .map(|e| {
            if diff.files[e.root] == Change::Added {
                return Change::Added;
            }
            if e.closure(graph).0.iter().any(|&f| diff.files[f] != Change::Same) { Change::Changed } else { Change::Same }
        })
        .collect()
}

pub fn removed_entries<'a>(base_graph: &DepGraph, base_catalog: &'a Catalog, diff: &IndexDiff) -> Vec<&'a str> {
    let mut gone = vec![false; base_graph.len()];
    for &b in &diff.removed {
        gone[b] = true;
    }
    base_catalog.entries.iter().filter(|e| gone[e.root]).map(|e| e.name.as_str()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn record(path: &str, size: u64, provides: &[&str]) -> FileRecord {
        FileRecord {
            path: path.to_string(),
            size,
            engine: crate::unity::scan::ENGINE_ID.to_string(),
            provides: provides.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    fn index(root: &str, records: Vec<FileRecord>) -> Index {
        Index { format: crate::index::INDEX_FORMAT, root: PathBuf::from(root), records, ignored: Vec::new() }
    }

    #[test]
    fn matches_renamed_bundles_by_cab_and_loose_files_by_path_suffix() {
        let base = index("old", vec![record("a1.bundle", 10, &["cab-1"]), record("data/x.txt", 5, &[]), record("gone.bundle", 3, &["cab-9"])]);
        let current = index("new_parent", vec![record("b2.bundle", 10, &["cab-1"]), record("v2/data/x.txt", 6, &[]), record("fresh.bundle", 4, &["cab-5"])]);
        let d = diff_indexes(&current, &base);
        assert_eq!(d.files, vec![Change::Same, Change::Changed, Change::Added]);
        assert_eq!(d.removed, vec![2]);
    }
}

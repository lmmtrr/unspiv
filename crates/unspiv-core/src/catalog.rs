use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::graph::DepGraph;
use crate::index::{Index, SubAsset};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub engine: String,
    pub root: usize,
    pub file_count: usize,
    pub missing_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<SubAsset>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unlisted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variants: Vec<EntryVariant>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub piece: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub beside_model: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryVariant {
    pub name: String,
    pub parts: Vec<usize>,
}

impl CatalogEntry {
    pub fn prefab(&self) -> Option<&SubAsset> {
        self.object.as_ref().filter(|_| self.kind == crate::unity::KIND_MODEL3D)
    }

    pub fn path_of(&self, index: &Index, record: usize) -> PathBuf {
        let path = index.abs_path(&index.records[record]);
        match self.prefab().filter(|_| record == self.root) {
            Some(prefab) if !index.records[record].placed.is_empty() => unityfs::prefab::path_in(&path, &prefab.file, prefab.path_id),
            Some(prefab) => unityfs::prefab::path_of(&path, prefab.path_id),
            None => path,
        }
    }

    pub fn default_variant(&self) -> Option<usize> {
        self.variants.iter().position(|v| v.parts == self.parts)
    }

    pub fn with_variant(&self, index: usize) -> Option<Self> {
        let parts = self.variants.get(index)?.parts.clone();
        Some(Self { parts, ..self.clone() })
    }

    pub fn files_to_open(&self, graph: &DepGraph) -> (Vec<usize>, Vec<String>) {
        let is_scene_model = self.prefab().is_some() && !graph.index.records[self.root].placed.is_empty();
        if is_scene_model { (vec![self.root], Vec::new()) } else { self.closure(graph) }
    }

    pub fn closure(&self, graph: &DepGraph) -> (Vec<usize>, Vec<String>) {
        let mut starts = vec![self.root];
        starts.extend(&self.parts);
        graph.closure_many(&starts)
    }
}

pub trait Detector: Send + Sync {
    fn detect(&self, graph: &DepGraph, out: &mut Vec<CatalogEntry>);
}

pub struct Catalog {
    pub entries: Vec<CatalogEntry>,
}

impl Catalog {
    pub fn build(graph: &DepGraph, detectors: &[&dyn Detector]) -> Self {
        let mut entries = Vec::new();
        for d in detectors {
            d.detect(graph, &mut entries);
        }
        entries.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.id.cmp(&b.id)));
        Self { entries }
    }

    pub fn get(&self, id: &str) -> Option<&CatalogEntry> {
        self.entries.iter().find(|e| e.id == id)
    }
}

pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    natural_cmp_loose(a, b).then_with(|| a.cmp(b))
}

fn natural_cmp_loose(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (mut a, mut b) = (a.as_bytes(), b.as_bytes());
    loop {
        match (a.first(), b.first()) {
            (None, None) => return Ordering::Equal,
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let na = a.iter().take_while(|c| c.is_ascii_digit()).count();
                let nb = b.iter().take_while(|c| c.is_ascii_digit()).count();
                let (da, db) = (trim_zeros(&a[..na]), trim_zeros(&b[..nb]));
                let o = da.len().cmp(&db.len()).then_with(|| da.cmp(db));
                if o != Ordering::Equal {
                    return o;
                }
                a = &a[na..];
                b = &b[nb..];
            }
            (Some(x), Some(y)) => {
                let o = x.to_ascii_lowercase().cmp(&y.to_ascii_lowercase());
                if o != Ordering::Equal {
                    return o;
                }
                a = &a[1..];
                b = &b[1..];
            }
        }
    }
}

fn trim_zeros(d: &[u8]) -> &[u8] {
    let n = d.iter().take_while(|&&c| c == b'0').count();
    &d[n.min(d.len().saturating_sub(1))..]
}

#[cfg(test)]
mod tests {
    use super::natural_cmp;
    use std::cmp::Ordering;

    #[test]
    fn natural_order() {
        let mut v = vec!["file10", "File2", "file1", "file02", "a", "B", "file123456789012345678901234567890", "file99"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["a", "B", "file1", "File2", "file02", "file10", "file99", "file123456789012345678901234567890"]);
    }

    #[test]
    fn equal_only_when_identical() {
        assert_eq!(natural_cmp("abc", "abc"), Ordering::Equal);
        assert_ne!(natural_cmp("abc", "ABC"), Ordering::Equal);
        assert_ne!(natural_cmp("a1", "a01"), Ordering::Equal);
    }
}

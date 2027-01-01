use std::collections::{BTreeSet, HashMap, HashSet};

use unityfs::metadata::{Metadata, MetadataFile};
use unityfs::objectreader::ObjectReader;

use crate::env::references::pointers;
use crate::index::SubAsset;
use crate::unity::scan::{HINT_LIVE2D, HINT_UNREAD_IMAGE_USES, key_of};
use crate::{DepGraph, FileRecord};

const TEXTURE: i32 = 28;
const SPRITE: i32 = 213;
const MONO_BEHAVIOUR: i32 = 114;
const USERS: &[(i32, &str, Option<&str>)] = &[(21, "Material", Some("m_SavedProperties")), (157, "LightmapSettings", None), (1953259897, "TerrainLayer", None)];
const LIVE2D_TEXTURE: &str = "_mainTexture";

pub fn may_use_images(r: &FileRecord) -> bool {
    r.has_hint(HINT_LIVE2D) || USERS.iter().any(|(_, name, _)| r.has_type(name))
}

pub fn read_image_uses(meta: &Metadata, entry: &MetadataFile, out: &mut BTreeSet<(String, i64)>) -> bool {
    let is_live2d = |o: &ObjectReader| o.serialized_type.as_ref().is_some_and(|t| t.nodes.iter().any(|n| n.m_Level == 1 && n.m_Name == LIVE2D_TEXTURE));
    let mut found = HashSet::new();
    let mut all_read = true;
    for o in &entry.file.objects {
        let field = match USERS.iter().find(|(class, _, _)| *class == o.class_id) {
            Some((_, _, field)) => *field,
            None if o.class_id == MONO_BEHAVIOUR && is_live2d(o) => Some(LIVE2D_TEXTURE),
            None => continue,
        };
        let value = meta.read_value(entry, o);
        let Some(value) = value.as_ref().and_then(|v| field.map_or(Some(v), |f| v.get(f))) else {
            all_read = false;
            continue;
        };
        let mut links = Vec::new();
        pointers(value, &mut links);
        found.extend(links);
    }
    for (file_id, path_id) in found {
        let external = || entry.file.externals.get(usize::try_from(file_id - 1).ok()?).map(|e| key_of(&e.path_name));
        if let Some(key) = if file_id == 0 { Some(key_of(&entry.name)) } else { external() } {
            out.insert((key, path_id));
        }
    }
    all_read
}

pub struct UsedImages<'a> {
    by_key: HashMap<&'a str, HashSet<i64>>,
}

impl<'a> UsedImages<'a> {
    pub fn new(graph: &'a DepGraph) -> Self {
        let mut by_key: HashMap<&str, HashSet<i64>> = HashMap::new();
        for r in &graph.index.records {
            for uses in r.image_uses.chunk_by(|a, b| a.key == b.key) {
                if let Some(key) = r.key_at(uses[0].key) {
                    by_key.entry(key).or_default().extend(uses.iter().map(|u| u.path_id));
                }
            }
        }
        Self { by_key }
    }

    pub fn knows(&self, graph: &DepGraph, files: &[usize]) -> bool {
        let records = || files.iter().map(|&f| &graph.index.records[f]);
        records().any(|r| r.provides.iter().any(|key| self.by_key.contains_key(key.as_str()))) && !records().any(|r| r.has_hint(HINT_UNREAD_IMAGE_USES))
    }

    pub fn unused_in(&self, r: &FileRecord) -> Vec<usize> {
        let is_used = |o: &SubAsset| self.by_key.get(key_of(&o.file).as_str()).is_some_and(|ids| ids.contains(&o.path_id));
        let (used, unused): (Vec<usize>, Vec<usize>) = (0..r.objects.len()).filter(|&i| matches!(r.objects[i].class_id, TEXTURE | SPRITE)).partition(|&i| is_used(&r.objects[i]));
        let used_names: HashSet<&str> = used.iter().map(|&i| r.objects[i].name.as_str()).collect();
        unused.into_iter().filter(|&i| r.objects[i].class_id != SPRITE || !used_names.contains(r.objects[i].name.as_str())).collect()
    }
}

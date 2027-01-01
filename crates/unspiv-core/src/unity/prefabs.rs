use std::collections::{BTreeMap, HashSet};

use rayon::prelude::*;
use unityfs::metadata::{Metadata, MetadataFile};

use crate::FileRecord;
use crate::env::references::is_model_file;
use crate::index::SubAsset;
use crate::unity::rig::{hash_of, local_id, shape_of_skin};
use crate::unity::detect::{CATEGORY_CHARACTER, model3d_category};

const GAME_OBJECT: i32 = 1;
const SKINNED_RENDERER: i32 = 137;
const JUDGED_CLASSES: &[(i32, &str)] = &[
    (4, "Transform"),
    (23, "MeshRenderer"),
    (95, "Animator"),
    (111, "Animation"),
    (137, "SkinnedMeshRenderer"),
    (198, "ParticleSystem"),
    (320, "PlayableDirector"),
];

pub fn read_characters(meta: &Metadata, entry: &MetadataFile) -> Vec<(SubAsset, Option<u64>)> {
    let Some(table) = meta.bundle_table(entry) else { return Vec::new() };
    let mut seen = HashSet::new();
    let prefabs: Vec<_> = table.items.iter().filter(|item| !is_model_file(&item.path) && seen.insert(item.path_id)).collect();
    prefabs
        .into_par_iter()
        .filter(|item| entry.file.table_class(item.path_id) == Some(GAME_OBJECT) && is_character(table.objects(item).iter().filter_map(|&id| entry.file.table_class(id))))
        .map(|item| (SubAsset { file: entry.name.clone(), path_id: item.path_id, class_id: GAME_OBJECT, name: prefab_name(&item.path) }, shape_of_prefab(meta, entry, table.objects(item))))
        .collect()
}

fn shape_of_prefab(meta: &Metadata, entry: &MetadataFile, objects: &[i64]) -> Option<u64> {
    let value = |id: i64| meta.read_value(entry, entry.file.table_objects([id].into_iter()).first()?);
    let skins = objects.iter().filter(|&&id| entry.file.table_class(id) == Some(SKINNED_RENDERER)).filter_map(|&id| value(id));
    hash_of(skins.filter_map(|skin| Some(shape_of_skin(value(local_id(skin.get("m_GameObject")?)?)?.get("m_Name")?.as_str()?, &skin))))
}

fn prefab_name(path: &str) -> String {
    let file = path.rsplit('/').next().unwrap_or(path);
    file.rsplit_once('.').map_or(file, |(stem, _)| stem).to_string()
}

pub fn is_character(classes: impl Iterator<Item = i32>) -> bool {
    let mut counts: BTreeMap<&str, u32> = BTreeMap::new();
    for (_, name) in classes.filter_map(|class| JUDGED_CLASSES.iter().find(|(id, _)| *id == class)) {
        *counts.entry(name).or_insert(0) += 1;
    }
    let types = counts.into_iter().map(|(name, count)| (name.to_string(), count)).collect();
    model3d_category(&FileRecord { types, ..Default::default() }) == CATEGORY_CHARACTER
}

#[cfg(test)]
mod tests {
    use super::{is_character, prefab_name};

    #[test]
    fn a_prefab_is_judged_by_the_classes_it_loads() {
        let classes = |transforms: usize, statics: usize| [(4, transforms), (23, statics), (137, 2), (95, 1)].into_iter().flat_map(|(class, count)| std::iter::repeat_n(class, count));
        assert!(is_character(classes(60, 3)));
        assert!(!is_character(classes(49, 3)));
        assert!(!is_character(classes(60, 100)));
    }

    #[test]
    fn a_prefab_is_named_after_its_file() {
        assert_eq!(prefab_name("art/hero v1.5.prefab"), "hero v1.5");
        assert_eq!(prefab_name("hero"), "hero");
    }
}

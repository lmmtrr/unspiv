use std::collections::{BTreeSet, HashMap, HashSet};

use unityfs::metadata::{Metadata, MetadataFile};
use unityfs::objectreader::ObjectReader;
use unityfs::value::UnityValue;

use crate::index::{Rig, SkinnedMesh, UnsetMesh};

const BODY_WORDS: &[&str] = &[
    "head", "neck", "spine", "chest", "pelvis", "hip", "hips", "thigh", "calf", "knee", "ankle", "leg", "foot", "toe", "clavicle", "shoulder", "scapula", "arm",
    "forearm", "upperarm", "elbow", "wrist", "hand", "finger", "thumb", "jaw", "tail", "wing", "tentacle", "eye",
];
const BODY_SIGNS: &[char] = &['頭', '首', '腕', '肩', '指', '足', '尾'];

#[derive(Default)]
pub struct RigParts {
    pub rig: Option<Rig>,
    pub unset_meshes: Vec<UnsetMesh>,
    pub shape: Option<u64>,
}

pub(super) fn hash_of(items: impl Iterator<Item = Vec<u8>>) -> Option<u64> {
    let distinct: BTreeSet<Vec<u8>> = items.collect();
    let bytes = distinct.iter().flat_map(|item| (item.len() as u64).to_le_bytes().into_iter().chain(item.iter().copied()));
    (!distinct.is_empty()).then(|| bytes.fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)))
}

pub(super) fn shape_of_skin(name: &str, skin: &UnityValue) -> Vec<u8> {
    format!("{name}/{}/{:?}", array(skin, "m_Bones").len(), skin.get("m_AABB")).into_bytes()
}

pub fn read_rig(meta: &Metadata, entry: &MetadataFile) -> RigParts {
    let find = |id: i64| entry.file.object_map.get(&id).map(|&i| &entry.file.objects[i]);
    let named = |id: i64| find(id).and_then(|o| meta.object_name(entry, o));
    let mut names: HashMap<i64, Option<String>> = HashMap::new();
    let mut bones = 0;
    let mut unset_meshes = Vec::new();
    let mut shapes = Vec::new();
    for skin in of_class(entry, 137) {
        let Some(value) = meta.read_value(entry, skin) else { continue };
        let name = value.get("m_GameObject").and_then(local_id).and_then(named);
        shapes.extend(name.as_deref().map(|name| shape_of_skin(name, &value)));
        let ids: Vec<i64> = array(&value, "m_Bones").iter().filter_map(local_id).collect();
        let unique: HashSet<i64> = ids.iter().copied().collect();
        bones = bones.max(unique.len() as u32);
        for id in unique {
            names.entry(id).or_insert_with(|| named(local_id(meta.read_value(entry, find(id)?)?.get("m_GameObject")?)?));
        }
        if !ids.is_empty() && matches!(value.get("m_Mesh"), Some(UnityValue::PPtr { path_id: 0, .. })) {
            if let Some(name) = name {
                unset_meshes.push(UnsetMesh { name, bones: array(&value, "m_Bones").len() as u32 });
            }
        }
    }
    let has_avatar = || of_class(entry, 95).filter_map(|o| meta.read_value(entry, o)).any(|v| matches!(v.get("m_Avatar"), Some(UnityValue::PPtr { path_id, .. }) if *path_id != 0));
    let rig = (bones > 0).then(|| Rig { bones, body_words: body_words(names.values().flatten().map(String::as_str)), avatar: has_avatar() });
    RigParts { rig, unset_meshes, shape: hash_of(shapes.into_iter()) }
}

pub fn read_skinned_meshes(meta: &Metadata, entry: &MetadataFile) -> Vec<SkinnedMesh> {
    of_class(entry, 43)
        .filter_map(|o| {
            let bones = meta.array_len(entry, o, "m_BoneNameHashes").filter(|n| *n > 0)?;
            Some(SkinnedMesh { name: meta.object_name(entry, o)?, bones, size: o.byte_size as u64 })
        })
        .collect()
}

pub fn body_words<'a>(bones: impl Iterator<Item = &'a str>) -> u32 {
    let mut found: BTreeSet<&str> = BTreeSet::new();
    let mut signs: BTreeSet<char> = BTreeSet::new();
    for bone in bones {
        signs.extend(bone.chars().filter(|c| BODY_SIGNS.contains(c)));
        for word in words(bone) {
            found.extend(BODY_WORDS.iter().filter(|w| word == **w || (w.len() > 3 && (word.starts_with(**w) || word.ends_with(**w)))));
        }
    }
    (found.len() + signs.len()) as u32
}

fn words(name: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let chars: Vec<char> = name.chars().collect();
    let mut previous = ' ';
    for (i, &c) in chars.iter().enumerate() {
        if c.is_ascii_alphabetic() {
            let ends_acronym = previous.is_ascii_uppercase() && chars.get(i + 1).is_some_and(char::is_ascii_lowercase);
            let starts = !previous.is_ascii_alphabetic() || (c.is_ascii_uppercase() && (previous.is_ascii_lowercase() || ends_acronym));
            if starts {
                out.push(String::new());
            }
            out.last_mut().unwrap().push(c.to_ascii_lowercase());
        }
        previous = c;
    }
    out
}

pub(super) fn of_class(entry: &MetadataFile, class_id: i32) -> impl Iterator<Item = &ObjectReader> {
    entry.file.objects.iter().filter(move |o| o.class_id == class_id)
}

pub(super) fn array<'a>(value: &'a UnityValue, field: &str) -> &'a [UnityValue] {
    match value.get(field) {
        Some(UnityValue::Array(items)) => items,
        _ => &[],
    }
}

pub(super) fn local_id(pointer: &UnityValue) -> Option<i64> {
    match pointer {
        UnityValue::PPtr { file_id: 0, path_id } if *path_id != 0 => Some(*path_id),
        _ => None,
    }
}

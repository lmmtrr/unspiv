use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use crate::env::references::is_model_file;
use crate::index::{ImageUse, PlacedModel, Rig, SkinnedMesh, SubAsset, UnsetMesh};
use crate::{FileRecord, Scanner};
use unityfs::objectreader::ObjectReader;
use unityfs::metadata::{Metadata, looks_like_old_serialized_file, looks_like_serialized_file};
use unityfs::value::UnityValue;

pub struct UnityScanner;

pub const ENGINE_ID: &str = "unity";

impl Scanner for UnityScanner {
    fn id(&self) -> &'static str {
        ENGINE_ID
    }

    fn sniff(&self, path: &Path, head: &[u8]) -> bool {
        unityfs::is_unity_container(head) || looks_like_serialized_file(head) || std::fs::metadata(path).is_ok_and(|m| looks_like_old_serialized_file(head, m.len()))
    }

    fn scan(&self, path: &Path, record: &mut FileRecord) -> Result<(), String> {
        let meta = read_metadata(path)?;
        record.provides = meta.provides;
        record.requires = meta.requires;
        record.types = meta.types.into_iter().collect();
        record.hints = meta.hints.into_iter().map(str::to_string).collect();
        record.asset_name = meta.asset_name;
        record.objects = meta.objects;
        record.skeletons = meta.skeletons;
        record.slot_prefabs = meta.slot_prefabs;
        record.rig = meta.rig;
        record.meshes = meta.meshes;
        record.unset_meshes = meta.unset_meshes;
        record.image_uses = meta.image_uses;
        record.prefabs = meta.prefabs;
        record.placed = meta.placed;
        record.shapes = meta.shapes;
        Ok(())
    }
}

pub struct FileMetadata {
    pub provides: Vec<String>,
    pub requires: Vec<String>,
    pub types: BTreeMap<String, u32>,
    pub hints: BTreeSet<&'static str>,
    pub asset_name: Option<String>,
    pub objects: Vec<SubAsset>,
    pub skeletons: Vec<String>,
    pub slot_prefabs: Vec<String>,
    pub rig: Option<Rig>,
    pub meshes: Vec<SkinnedMesh>,
    pub unset_meshes: Vec<UnsetMesh>,
    pub image_uses: Vec<ImageUse>,
    pub prefabs: Vec<SubAsset>,
    pub placed: Vec<PlacedModel>,
    pub shapes: Vec<u64>,
}

pub const HINT_LIVE2D: &str = "live2d";
pub const HINT_SPINE: &str = "spine";
pub const HINT_MODEL_FILE: &str = "model_file";
pub const HINT_UNREAD_IMAGE_USES: &str = "unread_image_uses";

fn script_hint(fields: &[&str]) -> Option<&'static str> {
    let has = |f: &str| fields.contains(&f);
    if has("_moc") {
        Some(HINT_LIVE2D)
    } else if has("skeletonJSON") && has("atlasAssets") {
        Some(HINT_SPINE)
    } else {
        None
    }
}

fn container_hint(path: &str) -> Option<&'static str> {
    let p = path.to_ascii_lowercase();
    if p.ends_with(".model3.json") || p.ends_with(".moc3") || p.ends_with(".moc3.bytes") {
        Some(HINT_LIVE2D)
    } else if p.ends_with(".skel") || p.ends_with(".skel.bytes") || p.ends_with(".atlas") || p.ends_with(".atlas.txt") {
        Some(HINT_SPINE)
    } else {
        None
    }
}

fn add_script_hints(fields: Vec<Vec<&str>>, hints: &mut BTreeSet<&'static str>) {
    for f in fields {
        hints.extend(script_hint(&f));
    }
}

fn has_linked_atlas(skeleton: &UnityValue) -> bool {
    match skeleton.get("atlasAssets") {
        Some(UnityValue::Array(items)) => items.iter().any(|a| !matches!(a, UnityValue::PPtr { path_id: 0, .. })),
        _ => true,
    }
}

fn read_main_asset_name(meta: &Metadata, entry: &unityfs::metadata::MetadataFile) -> Option<String> {
    let name = meta.main_asset_name(entry)?;
    if !SPINE_DEFAULT_NAMES.contains(&name.as_str()) {
        return Some(name);
    }
    let texts = meta.object_names(entry, 49);
    [".skel.bytes", ".skel", ".atlas.txt", ".atlas"]
        .iter()
        .find_map(|ext| texts.iter().find_map(|t| t.strip_suffix(ext)).filter(|n| !n.is_empty()))
        .map(str::to_string)
        .or(Some(name))
}

fn read_live2d_models(meta: &Metadata, entry: &unityfs::metadata::MetadataFile) -> Vec<String> {
    let game_object = |component: &UnityValue| match component.get("m_GameObject") {
        Some(UnityValue::PPtr { file_id: 0, path_id }) => entry.file.objects.iter().find(|o| o.path_id == *path_id && o.class_id == 1),
        _ => None,
    };
    meta.script_values(entry, &["_moc"])
        .iter()
        .filter(|component| !matches!(component.get("_moc"), Some(UnityValue::PPtr { path_id: 0, .. })))
        .map(|component| game_object(component).and_then(|o| meta.object_name(entry, o)).unwrap_or_default())
        .collect()
}

pub fn unique_names(names: Vec<String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    names
        .into_iter()
        .map(|name| {
            let name = if name.is_empty() { "model".to_string() } else { name };
            let numbered = (2..).map(|n| format!("{} ({})", name, n));
            std::iter::once(name.clone()).chain(numbered).find(|n| seen.insert(n.to_lowercase())).unwrap_or(name)
        })
        .collect()
}

fn holds_only_model_files<'a>(mut prefab_paths: impl Iterator<Item = &'a str>) -> bool {
    prefab_paths.next().is_some_and(is_model_file) && prefab_paths.all(is_model_file)
}

fn read_slot_prefabs(meta: &Metadata, entry: &unityfs::metadata::MetadataFile, prefabs: &[(String, &ObjectReader)]) -> Vec<String> {
    prefabs
        .iter()
        .filter(|(path, _)| super::detect::mentions_slot(path))
        .filter_map(|(_, o)| meta.object_name(entry, o))
        .filter(|name| super::detect::split_slot(name).is_some())
        .collect()
}

const SPINE_DEFAULT_NAMES: &[&str] = &["SkeletonAnimation", "SkeletonGraphic", "SkeletonMecanim"];

pub fn read_metadata(path: &Path) -> Result<FileMetadata, String> {
    let meta = Metadata::open(path)?;
    let mut provides = BTreeSet::new();
    let mut requires = BTreeSet::new();
    let mut types = BTreeMap::new();
    let mut hints = BTreeSet::new();
    let mut asset_name = None;
    let mut objects = Vec::new();
    let mut skeletons = Vec::new();
    let mut live2d_models = Vec::new();
    let mut slot_prefabs = BTreeSet::new();
    let mut rig: Option<Rig> = None;
    let mut meshes = Vec::new();
    let mut unset_meshes = Vec::new();
    let mut used_images = BTreeSet::new();
    let mut prefabs = Vec::new();
    let mut shapes = Vec::new();
    let placed = if meta.is_player() || (!meta.is_bundle() && unityfs::player::is_in_player_folder(path)) { super::scene_models::read_scene_characters(&meta) } else { Vec::new() };
    let hash_only = path.file_name().is_some_and(|n| crate::naming::is_hash_only(&n.to_string_lossy()));
    for entry in &meta.files {
        provides.insert(key_of(&entry.name));
        requires.extend(entry.externals().map(key_of));
        for (prefab, shape) in super::prefabs::read_characters(&meta, entry) {
            prefabs.push(prefab);
            shapes.extend(shape);
        }
        for (t, n) in entry.type_counts() {
            *types.entry(t).or_insert(0) += n;
        }
        let mut entry_hints = BTreeSet::new();
        add_script_hints(entry.script_fields(), &mut entry_hints);
        let spine_values = if entry_hints.contains(HINT_SPINE) { meta.script_values(entry, &["skeletonJSON", "atlasAssets"]) } else { Vec::new() };
        let linked: Vec<&UnityValue> = spine_values.iter().filter(|s| has_linked_atlas(s)).collect();
        let no_atlas = !spine_values.is_empty() && linked.is_empty();
        if no_atlas {
            entry_hints.remove(HINT_SPINE);
        }
        if entry_hints.contains(HINT_LIVE2D) {
            let models = read_live2d_models(&meta, entry);
            if models.is_empty() {
                entry_hints.remove(HINT_LIVE2D);
            }
            live2d_models.extend(models);
        }
        hints.extend(entry_hints);
        let listed: std::collections::HashSet<i64> =
            if entry.has_class(114) { meta.container_objects(entry).into_iter().map(|(_, id)| id).collect() } else { Default::default() };
        for o in entry.file.objects.iter().filter(|o| !matches!(o.class_id, 48 | 74) && super::detect::UNITY_VIEW_ORDER.iter().any(|(c, _, _)| *c == o.class_id) && (o.class_id != 114 || listed.contains(&o.path_id))) {
            if let Some(name) = meta.object_name(entry, o) {
                objects.push(SubAsset { file: entry.name.clone(), path_id: o.path_id, class_id: o.class_id, name });
            }
        }
        for skeleton in &linked {
            let Some(UnityValue::PPtr { file_id: 0, path_id }) = skeleton.get("skeletonJSON") else { continue };
            skeletons.extend(objects.iter().find(|o| o.file == entry.name && o.class_id == 49 && o.path_id == *path_id).map(|o| unityfs::sanitized_base_name(&o.name)));
        }
        if !linked.is_empty() {
            skeletons.extend(meta.spine_variant_skeletons(entry));
        }
        if !super::image_uses::read_image_uses(&meta, entry, &mut used_images) {
            hints.insert(HINT_UNREAD_IMAGE_USES);
        }
        meshes.extend(super::rig::read_skinned_meshes(&meta, entry));
        if entry.has_class(137) {
            let parts = super::rig::read_rig(&meta, entry);
            rig = rig.into_iter().chain(parts.rig).max_by_key(|r| r.bones);
            unset_meshes.extend(parts.unset_meshes);
            shapes.extend(parts.shape);
        }
        if !meta.is_bundle() {
            continue;
        }
        if !hints.iter().any(|h| matches!(*h, HINT_LIVE2D | HINT_SPINE)) && entry.has_class(49) {
            hints.extend(meta.container(entry).iter().filter_map(|p| container_hint(p)).filter(|h| !(no_atlas && *h == HINT_SPINE)));
        }
        if entry.has_class(137) {
            let object_of = |id: i64| entry.file.object_map.get(&id).map(|&i| &entry.file.objects[i]).filter(|o| o.class_id == 1);
            let prefabs: Vec<(String, &ObjectReader)> = meta.container_objects(entry).into_iter().filter_map(|(path, id)| Some((path, object_of(id)?))).collect();
            if holds_only_model_files(prefabs.iter().map(|(path, _)| path.as_str())) {
                hints.insert(HINT_MODEL_FILE);
            }
            slot_prefabs.extend(read_slot_prefabs(&meta, entry, &prefabs));
        }
        if hash_only && asset_name.is_none() {
            asset_name = read_main_asset_name(&meta, entry);
        }
    }
    if !hints.contains(HINT_SPINE) {
        skeletons = unique_names(live2d_models);
    }
    for p in &provides {
        requires.remove(p);
    }
    let keys: std::collections::HashMap<&String, u32> = provides.iter().chain(&requires).zip(0..).collect();
    let image_uses = used_images.iter().filter_map(|(key, path_id)| Some(ImageUse { key: *keys.get(key)?, path_id: *path_id })).collect();
    Ok(FileMetadata {
        provides: provides.into_iter().collect(),
        requires: requires.into_iter().collect(),
        image_uses,
        types,
        hints,
        asset_name,
        objects,
        skeletons,
        slot_prefabs: slot_prefabs.into_iter().collect(),
        rig,
        meshes,
        unset_meshes,
        prefabs,
        placed,
        shapes,
    })
}

pub fn key_of(name: &str) -> String {
    let name = name.replace('\\', "/");
    name.rsplit('/').next().unwrap_or(&name).to_lowercase()
}

pub fn is_builtin_key(key: &str) -> bool {
    matches!(key, "unity default resources" | "unity_builtin_extra" | "unity editor resources")
        || key.starts_with("library/")
}

#[cfg(test)]
mod tests {
    use super::holds_only_model_files;

    #[test]
    fn a_bundle_of_imported_models_is_told_from_one_with_a_prefab() {
        let holds = |paths: &[&str]| holds_only_model_files(paths.iter().copied());
        assert!(holds(&["art/hero.fbx", "art/hero.FBX"]));
        assert!(!holds(&["art/hero.fbx", "prefabs/hero.prefab"]));
        assert!(!holds(&["prefabs/hero.prefab"]));
        assert!(!holds(&[]));
    }
}

use std::collections::{HashMap, HashSet};

use rayon::prelude::*;
use unityfs::UnityValue;
use unityfs::assets::AssetManager;

const GAME_OBJECT: i32 = 1;
const MONO_BEHAVIOUR: i32 = 114;
const RENDERERS: &[i32] = &[23, 137];
const STRUCTURE: &[i32] = &[GAME_OBJECT, 4, 23, 33, 137, 224];
const LEAVES: &[i32] = &[21, 28, 43, 48, 49, 74, 83, 90, 91, 95, 115, 128, 142, 147, 187, 213, 221, 329, 687078895];

const MODEL_EXTENSIONS: &[&str] = &["fbx", "obj", "dae", "blend", "3ds", "dxf", "max", "ma", "mb"];

type Node = (usize, usize, i64);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ReferencedObject {
    pub source: usize,
    pub asset: String,
    pub path_id: i64,
}

fn base_name(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.rsplit('/').next().unwrap_or(&path).to_lowercase()
}

pub(crate) fn pointers(value: &UnityValue, out: &mut Vec<(i32, i64)>) {
    match value {
        UnityValue::PPtr { file_id, path_id } if *path_id != 0 => out.push((*file_id, *path_id)),
        UnityValue::Array(items) => items.iter().for_each(|v| pointers(v, out)),
        UnityValue::Map(map) => map.values().for_each(|v| pointers(v, out)),
        _ => {}
    }
}

pub fn referenced_game_objects(sources: &[&AssetManager], main: &HashSet<usize>) -> Option<HashSet<ReferencedObject>> {
    let has_renderer = |am: &AssetManager| am.files.values().any(|sf| sf.objects.iter().any(|o| RENDERERS.contains(&o.class_id)));
    if !sources.iter().enumerate().any(|(i, am)| !main.contains(&i) && has_renderer(am)) {
        return Some(HashSet::new());
    }
    let files: Vec<(usize, &String)> = sources.iter().enumerate().flat_map(|(i, am)| am.files.keys().map(move |name| (i, name))).collect();
    let mut by_name: HashMap<String, usize> = HashMap::new();
    for (n, (_, name)) in files.iter().enumerate() {
        by_name.entry(base_name(name)).or_insert(n);
    }
    let classes: Vec<HashMap<i64, i32>> =
        files.par_iter().map(|(i, name)| sources[*i].files[*name].objects.iter().map(|o| (o.path_id, o.class_id)).collect()).collect();
    let externals: Vec<Vec<Option<usize>>> = files
        .iter()
        .map(|(i, name)| sources[*i].files[*name].externals.iter().map(|e| by_name.get(&base_name(&e.path_name)).copied()).collect())
        .collect();
    let mut queue: Vec<Node> = Vec::new();
    for (n, (i, _)) in files.iter().enumerate().filter(|(_, (i, _))| main.contains(i)) {
        queue.extend(classes[n].iter().filter(|(_, c)| !LEAVES.contains(c) && !STRUCTURE.contains(c)).map(|(id, _)| (*i, n, *id)));
    }
    let mut seen: HashSet<Node> = HashSet::new();
    while !queue.is_empty() {
        let found: Vec<Vec<Node>> = queue
            .par_iter()
            .map(|&(i, n, path_id)| {
                let name = files[n].1;
                let is_script = classes[n][&path_id] == MONO_BEHAVIOUR;
                if is_script && !sources[i].files[name].enable_type_tree && unityfs::managed::installed().is_none() {
                    return None;
                }
                let value = match sources[i].read_object_value(name, 0, path_id) {
                    Ok(value) => value,
                    Err(_) if is_script => return None,
                    Err(_) => return Some(Vec::new()),
                };
                let mut ptrs = Vec::new();
                pointers(&value, &mut ptrs);
                let targets = ptrs.into_iter().filter_map(|(file_id, id)| {
                    let target = if file_id == 0 { n } else { (*externals[n].get(usize::try_from(file_id - 1).ok()?)?)? };
                    let class = classes[target].get(&id)?;
                    (!main.contains(&files[target].0) && !LEAVES.contains(class)).then_some((files[target].0, target, id))
                });
                Some(targets.collect())
            })
            .collect::<Option<_>>()?;
        queue = found.into_iter().flatten().filter(|node| seen.insert(*node)).collect();
    }
    let is_game_object = |(_, n, id): &Node| classes[*n][id] == GAME_OBJECT;
    Some(seen.into_iter().filter(is_game_object).map(|(source, n, path_id)| ReferencedObject { source, asset: base_name(files[n].1), path_id }).collect())
}

pub fn model_file_game_objects(am: &AssetManager) -> Vec<(String, i64)> {
    let mut found = Vec::new();
    for (name, sf) in &am.files {
        let Some(bundle) = sf.objects.iter().find(|o| o.class_id == 142) else { continue };
        let Ok(value) = am.read_object_value(name, 0, bundle.path_id) else { continue };
        let Some(UnityValue::Array(items)) = value.get("m_Container") else { continue };
        let game_objects: HashSet<i64> = sf.objects.iter().filter(|o| o.class_id == GAME_OBJECT).map(|o| o.path_id).collect();
        found.extend(items.iter().filter_map(|item| match (item.get("first"), item.get("second").and_then(|s| s.get("asset"))) {
            (Some(UnityValue::String(path)), Some(UnityValue::PPtr { file_id: 0, path_id })) if is_model_file(path) && game_objects.contains(path_id) => Some((name.clone(), *path_id)),
            _ => None,
        }));
    }
    found
}

pub fn bundle_game_objects(am: &AssetManager) -> Vec<(String, i64)> {
    if let Some(prefab) = am.prefab {
        return am.files.iter().filter(|(_, sf)| sf.object_map.contains_key(&prefab)).map(|(name, _)| (name.clone(), prefab)).collect();
    }
    let mut found = Vec::new();
    for (name, sf) in &am.files {
        let Some(bundle) = sf.objects.iter().find(|o| o.class_id == 142) else { continue };
        let Ok(value) = am.read_object_value(name, 0, bundle.path_id) else { continue };
        let Some(UnityValue::Array(items)) = value.get("m_Container") else { continue };
        let game_objects: HashSet<i64> = sf.objects.iter().filter(|o| o.class_id == GAME_OBJECT).map(|o| o.path_id).collect();
        let mut listed: Vec<(i64, i64)> = items
            .iter()
            .filter_map(|item| {
                let info = item.get("second")?;
                match info.get("asset") {
                    Some(UnityValue::PPtr { file_id: 0, path_id }) if game_objects.contains(path_id) => Some((info.get("preloadIndex")?.as_i64()?, *path_id)),
                    _ => None,
                }
            })
            .collect();
        listed.sort_by_key(|(index, _)| *index);
        found.extend(listed.into_iter().map(|(_, id)| (name.clone(), id)));
    }
    found
}

pub const BONE_NAME_CLASSES: [i32; 4] = [GAME_OBJECT, 4, 137, 142];

pub fn skinned_bone_names(am: &AssetManager) -> Vec<HashSet<String>> {
    let model_files: HashSet<(String, i64)> = model_file_game_objects(am).into_iter().collect();
    let (mut prefab, mut imported) = (Vec::new(), Vec::new());
    for (name, sf) in &am.files {
        let read = |id: i64| am.read_object_value(name, 0, id).ok();
        let local = |value: &UnityValue, key: &str| match value.get(key) {
            Some(UnityValue::PPtr { file_id: 0, path_id }) if *path_id != 0 => Some(*path_id),
            _ => None,
        };
        let skins: Vec<Vec<i64>> = sf
            .objects
            .iter()
            .filter(|o| o.class_id == 137)
            .filter_map(|o| match read(o.path_id)?.get("m_Bones") {
                Some(UnityValue::Array(bones)) => Some(
                    bones
                        .iter()
                        .filter_map(|b| match b {
                            UnityValue::PPtr { file_id: 0, path_id } if *path_id != 0 => Some(*path_id),
                            _ => None,
                        })
                        .collect(),
                ),
                _ => None,
            })
            .filter(|bones: &Vec<i64>| !bones.is_empty())
            .collect();
        if skins.is_empty() {
            continue;
        }
        let transforms: HashMap<i64, (i64, i64)> = sf
            .objects
            .iter()
            .filter(|o| o.class_id == 4)
            .filter_map(|o| {
                let value = read(o.path_id)?;
                Some((o.path_id, (local(&value, "m_GameObject")?, local(&value, "m_Father").unwrap_or(0))))
            })
            .collect();
        let names: HashMap<i64, String> = sf
            .objects
            .iter()
            .filter(|o| o.class_id == GAME_OBJECT)
            .filter_map(|o| Some((o.path_id, read(o.path_id)?.get("m_Name")?.as_str()?.to_string())))
            .collect();
        for bones in skins {
            let mut root = bones[0];
            for _ in 0..transforms.len() {
                match transforms.get(&root) {
                    Some((_, father)) if transforms.contains_key(father) => root = *father,
                    _ => break,
                }
            }
            let is_imported = transforms.get(&root).is_some_and(|(go, _)| model_files.contains(&(name.clone(), *go)));
            let bones = bones.iter().filter_map(|b| names.get(&transforms.get(b)?.0).cloned()).collect();
            if is_imported { &mut imported } else { &mut prefab }.push(bones);
        }
    }
    if prefab.is_empty() { imported } else { prefab }
}

pub(crate) fn is_model_file(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| MODEL_EXTENSIONS.iter().any(|e| ext.eq_ignore_ascii_case(e)))
}

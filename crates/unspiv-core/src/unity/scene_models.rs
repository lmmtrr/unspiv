use std::collections::{HashMap, HashSet};

use unityfs::metadata::{Metadata, MetadataFile};
use unityfs::objectreader::ObjectReader;
use unityfs::player::Target;
use unityfs::value::UnityValue;

use crate::catalog::natural_cmp;
use crate::index::{PlacedModel, Rig, SubAsset};
use crate::unity::detect::is_creature;
use crate::unity::rig::{array, body_words, hash_of, local_id, of_class, shape_of_skin};

const GAME_OBJECT: i32 = 1;
const ANIMATORS: [i32; 2] = [95, 111];
const SKINNED_RENDERER: i32 = 137;
const MAX_DEPTH: usize = 512;

struct Skin {
    game_object: i64,
    bones: Vec<i64>,
    mesh: Target,
    materials: Vec<Target>,
    value: UnityValue,
}

#[derive(Default)]
struct Scene {
    parents: HashMap<i64, i64>,
    transforms: HashMap<i64, i64>,
    owners: HashMap<i64, i64>,
}

impl Scene {
    fn read(meta: &Metadata, entry: &MetadataFile) -> Self {
        let mut scene = Self::default();
        for o in of_class(entry, 4).chain(of_class(entry, 224)) {
            let Some(value) = meta.read_value(entry, o) else { continue };
            let Some(game_object) = value.get("m_GameObject").and_then(local_id) else { continue };
            scene.transforms.insert(game_object, o.path_id);
            scene.owners.insert(o.path_id, game_object);
            scene.parents.extend(value.get("m_Father").and_then(local_id).map(|father| (o.path_id, father)));
        }
        scene
    }

    fn above(&self, transform: i64) -> impl Iterator<Item = i64> {
        std::iter::successors(Some(transform), |t| self.parents.get(t).copied()).take(MAX_DEPTH)
    }

    fn animator_over(&self, skin: &Skin, animated: &HashSet<i64>) -> Option<i64> {
        let mut shared: Vec<i64> = self.above(*self.transforms.get(&skin.game_object)?).collect();
        for &bone in &skin.bones {
            let above: HashSet<i64> = self.above(bone).collect();
            shared.retain(|t| above.contains(t));
        }
        shared.into_iter().find(|t| self.owners.get(t).is_some_and(|g| animated.contains(g)))
    }
}

fn read_skin(meta: &Metadata, entry: &MetadataFile, object: &ObjectReader) -> Option<Skin> {
    let value = meta.read_value(entry, object)?;
    let mesh = entry.target_of(value.get("m_Mesh")?)?;
    Some(Skin {
        game_object: value.get("m_GameObject").and_then(local_id)?,
        bones: array(&value, "m_Bones").iter().filter_map(local_id).collect(),
        mesh,
        materials: array(&value, "m_Materials").iter().filter_map(|m| entry.target_of(m)).collect(),
        value,
    })
}

fn read_scene(meta: &Metadata, entry: &MetadataFile) -> Vec<PlacedModel> {
    let skins: Vec<Skin> = of_class(entry, SKINNED_RENDERER).filter_map(|o| read_skin(meta, entry, o)).collect();
    if skins.iter().all(|s| s.bones.is_empty()) {
        return Vec::new();
    }
    let scene = Scene::read(meta, entry);
    let mut animated = HashSet::new();
    let mut with_avatar = HashSet::new();
    for o in ANIMATORS.iter().flat_map(|&class| of_class(entry, class)) {
        let Some(value) = meta.read_value(entry, o) else { continue };
        let Some(game_object) = value.get("m_GameObject").and_then(local_id) else { continue };
        animated.insert(game_object);
        if value.get("m_Avatar").and_then(|a| entry.target_of(a)).is_some() {
            with_avatar.insert(game_object);
        }
    }
    let roots: HashSet<i64> = skins.iter().filter(|s| !s.bones.is_empty()).filter_map(|s| scene.animator_over(s, &animated)).collect();
    let outermost = |t: i64| scene.above(t).filter(|t| roots.contains(t)).last();
    let mut members: HashMap<i64, Vec<&Skin>> = HashMap::new();
    for skin in &skins {
        if let Some(root) = scene.transforms.get(&skin.game_object).and_then(|&t| outermost(t)) {
            members.entry(root).or_default().push(skin);
        }
    }
    let game_object = |id: i64| entry.file.object_map.get(&id).map(|&i| &entry.file.objects[i]).filter(|o| o.class_id == GAME_OBJECT).and_then(|o| meta.read_value(entry, o));
    let name_of = |id: i64| game_object(id)?.get("m_Name")?.as_str().map(str::to_string);
    members
        .into_iter()
        .filter_map(|(root, skins)| {
            let id = *scene.owners.get(&root)?;
            let bones: HashSet<i64> = skins.iter().flat_map(|s| s.bones.iter().copied()).collect();
            let names: Vec<String> = bones.iter().filter_map(|b| name_of(*scene.owners.get(b)?)).collect();
            let rig = Rig { bones: bones.len() as u32, body_words: body_words(names.iter().map(String::as_str)), avatar: with_avatar.contains(&id) };
            if !is_creature(&rig) {
                return None;
            }
            let value = game_object(id)?;
            Some(PlacedModel {
                object: SubAsset { file: entry.name.clone(), path_id: id, class_id: GAME_OBJECT, name: placed_name(value.get("m_Name")?.as_str()?).to_string() },
                active: !matches!(value.get("m_IsActive"), Some(UnityValue::Boolean(false) | UnityValue::UInt8(0))),
                looks: hash_of(skins.iter().flat_map(|s| std::iter::once(&s.mesh).chain(&s.materials)).map(bytes_of))?,
                shape: hash_of(skins.iter().filter_map(|s| Some(shape_of_skin(&name_of(s.game_object)?, &s.value))))?,
            })
        })
        .collect()
}

fn placed_name(name: &str) -> &str {
    let copy = name.strip_suffix(')').and_then(|n| n.rsplit_once(" (")).filter(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    copy.map_or(name, |(name, _)| name)
}

fn bytes_of((file, id): &Target) -> Vec<u8> {
    format!("{file}#{id}").into_bytes()
}

pub fn read_scene_characters(meta: &Metadata) -> Vec<PlacedModel> {
    let mut found: Vec<PlacedModel> = meta.files.iter().flat_map(|entry| read_scene(meta, entry)).collect();
    found.sort_by(|a, b| in_order(&a.object, &b.object));
    found
}

pub fn distinct<'a>(placed: impl Iterator<Item = (usize, &'a PlacedModel)>) -> Vec<(usize, &'a PlacedModel)> {
    let mut groups: HashMap<u64, Vec<(usize, &PlacedModel)>> = HashMap::new();
    for (record, p) in placed {
        groups.entry(p.looks).or_default().push((record, p));
    }
    let mut chosen: Vec<(usize, (usize, &PlacedModel))> = groups.into_values().filter_map(|same| Some((same.len(), best_of(same)?))).collect();
    chosen.sort_by(|(a_uses, (_, a)), (b_uses, (_, b))| b_uses.cmp(a_uses).then_with(|| in_order(&a.object, &b.object)));
    let mut seen = HashSet::new();
    let mut found: Vec<(usize, &PlacedModel)> = chosen.into_iter().map(|(_, p)| p).filter(|(_, p)| seen.insert((&p.object.name, p.shape))).collect();
    found.sort_by(|a, b| in_order(&a.1.object, &b.1.object));
    found
}

fn in_order(a: &SubAsset, b: &SubAsset) -> std::cmp::Ordering {
    natural_cmp(&a.name, &b.name).then_with(|| natural_cmp(&a.file, &b.file)).then(a.path_id.cmp(&b.path_id))
}

fn best_of(same: Vec<(usize, &PlacedModel)>) -> Option<(usize, &PlacedModel)> {
    let mut uses: HashMap<&str, usize> = HashMap::new();
    for (_, p) in &same {
        *uses.entry(&p.object.name).or_default() += 1;
    }
    let order = |a: &PlacedModel, b: &PlacedModel| {
        let by_use = uses[b.object.name.as_str()].cmp(&uses[a.object.name.as_str()]);
        by_use.then_with(|| natural_cmp(&a.object.name, &b.object.name)).then(b.active.cmp(&a.active)).then_with(|| in_order(&a.object, &b.object))
    };
    same.iter().copied().min_by(|(_, a), (_, b)| order(a, b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn placed(name: &str, file: &str, path_id: i64, active: bool, mesh: u64) -> PlacedModel {
        PlacedModel { object: SubAsset { file: file.into(), path_id, class_id: GAME_OBJECT, name: placed_name(name).into() }, active, looks: mesh, shape: mesh }
    }

    #[test]
    fn the_same_character_in_several_scenes_is_listed_once() {
        let models = [
            placed("hero (1)", "level10", 1, true, 1),
            placed("hero", "level2", 2, false, 1),
            placed("hero", "level3", 3, true, 1),
            placed("actor", "level1", 4, true, 1),
            placed("hero", "level4", 5, true, 2),
        ];
        let found = distinct(models.iter().enumerate());
        assert_eq!(found.iter().map(|(_, p)| (p.object.name.as_str(), p.object.file.as_str(), p.object.path_id)).collect::<Vec<_>>(), [("hero", "level3", 3), ("hero", "level4", 5)]);
    }

    #[test]
    fn other_materials_make_another_entry_only_under_another_name() {
        let mut models = vec![placed("hero", "level1", 1, true, 1), placed("hero", "level2", 2, true, 1), placed("hero", "level0", 3, true, 1), placed("rival", "level4", 4, true, 1)];
        models[2].looks = 8;
        models[3].looks = 9;
        assert_eq!(distinct(models.iter().enumerate()).iter().map(|(_, p)| (p.object.name.as_str(), p.object.path_id)).collect::<Vec<_>>(), [("hero", 1), ("rival", 4)]);
    }

    #[test]
    fn a_hash_ignores_order_and_repeats() {
        let of = |items: &[&str]| hash_of(items.iter().map(|i| i.as_bytes().to_vec()));
        assert_eq!(of(&["x", "y"]), of(&["y", "x", "y"]));
        assert!(of(&["x"]) != of(&["y"]) && of(&["xy"]) != of(&["x", "y"]) && of(&[]).is_none());
    }

    #[test]
    fn a_copy_number_is_not_part_of_the_name() {
        assert_eq!([placed_name("a (12)"), placed_name("a (b)"), placed_name("a ()"), placed_name("a")], ["a", "a (b)", "a ()", "a"]);
    }

    #[test]
    fn a_character_is_the_nearest_animator_holding_every_bone() {
        let pairs = [(1, 0), (2, 1), (3, 2), (4, 3), (5, 2)];
        let scene = Scene {
            parents: pairs.iter().filter(|(_, p)| *p != 0).copied().collect(),
            transforms: pairs.iter().map(|(t, _)| (t * 10, *t)).collect(),
            owners: pairs.iter().map(|(t, _)| (*t, t * 10)).collect(),
        };
        let skin = |bones: &[i64]| Skin { game_object: 40, bones: bones.to_vec(), mesh: Default::default(), materials: Vec::new(), value: UnityValue::Null };
        let animated = HashSet::from([10, 20, 30]);
        assert_eq!(scene.animator_over(&skin(&[4]), &animated), Some(3));
        assert_eq!(scene.animator_over(&skin(&[4, 5]), &animated), Some(2));
        assert_eq!(scene.animator_over(&skin(&[4, 5]), &HashSet::new()), None);
    }
}

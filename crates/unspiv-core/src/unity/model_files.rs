use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use unityfs::{AssetManager, UnityValue};

use crate::env::references::pointers;
use crate::graph::DepGraph;
use crate::unity::scan::{HINT_LIVE2D, HINT_SPINE, key_of, unique_names};

const GAME_OBJECT: i32 = 1;
const TRANSFORM: i32 = 4;
const RECT_TRANSFORM: i32 = 224;
const MONO_BEHAVIOUR: i32 = 114;
const ANIMATORS: &[i32] = &[95, 111];
const NOT_NEEDED: &[i32] = &[48, 115, 142];
const LEAVES: &[i32] = &[28, 43, 49, 74, 83, 128];
const SCREEN_LEAVES: &[i32] = &[28, 43, 49, 83, 128, 213];
const ASSET_BUNDLE: i32 = 142;
const FONT: i32 = 128;
const LINKED_ASSETS: &[i32] = &[21, 28, 43, 49, 74, 83, 91, 114, 128, 213, 221, 687078895];

pub type Node = (usize, i64);

pub trait Objects {
    fn class(&self, node: Node) -> Option<i32>;
    fn read(&self, node: Node) -> Option<UnityValue>;
    fn follow(&mut self, unit: usize, file_id: i32, path_id: i64) -> Option<Node>;
}

struct SourceFile {
    path: PathBuf,
    links: HashMap<String, usize>,
    has_model: bool,
    has_spine: bool,
    has_controller: bool,
    has_clips: bool,
}

pub struct ModelSearch {
    files: Vec<SourceFile>,
    model: Option<String>,
}

pub type ObjectIds = HashSet<(String, i64)>;

pub struct ModelParts {
    pub files: HashSet<PathBuf>,
    pub objects: HashMap<PathBuf, ObjectIds>,
}

pub struct ScreenParts {
    pub objects: HashMap<PathBuf, ObjectIds>,
    pub fonts: HashMap<PathBuf, ObjectIds>,
}

impl ModelSearch {
    pub fn new(graph: &DepGraph, closure: &[usize], model: Option<String>) -> Self {
        let place: HashMap<usize, usize> = closure.iter().enumerate().map(|(n, &record)| (record, n)).collect();
        let files = closure
            .iter()
            .map(|&record| {
                let r = &graph.index.records[record];
                let links = r.requires.iter().filter_map(|key| Some((key.clone(), *place.get(&graph.provider_of(key, &r.path)?)?))).collect();
                SourceFile {
                    path: graph.index.abs_path(r),
                    links,
                    has_model: r.has_hint(HINT_LIVE2D),
                    has_spine: r.has_hint(HINT_SPINE),
                    has_controller: r.has_type("AnimatorController"),
                    has_clips: r.has_type("AnimationClip"),
                }
            })
            .collect();
        Self { files, model }
    }

    pub fn run(&self) -> Option<ModelParts> {
        let (files, objects) = match &self.model {
            Some(name) => self.one_model(Some(name))?,
            None => (self.all_models()?, HashMap::new()),
        };
        Some(ModelParts { files, objects })
    }

    pub fn run_exact(&self) -> Option<ModelParts> {
        self.one_model(self.model.as_deref()).map(|(files, objects)| ModelParts { files, objects }).or_else(|| self.run())
    }

    fn one_model(&self, wanted: Option<&str>) -> Option<(HashSet<PathBuf>, HashMap<PathBuf, ObjectIds>)> {
        let mut bundles = Bundles::new(&self.files);
        if !bundles.open(0) {
            return None;
        }
        let mut models: Vec<(Node, String)> = Vec::new();
        for unit in 0..bundles.units.len() {
            for id in bundles.scripts(unit, Some("_moc"))? {
                let value = bundles.read((unit, id))?;
                if !has_moc(&value) {
                    continue;
                }
                let name = local(&value, "m_GameObject").and_then(|go| bundles.read((unit, go))).and_then(|go| Some(go.get("m_Name")?.as_str()?.to_string()));
                models.push(((unit, id), name.unwrap_or_default()));
            }
        }
        let (nodes, names): (Vec<Node>, Vec<String>) = models.into_iter().unzip();
        let found = match wanted {
            Some(wanted) => unique_names(names).iter().position(|name| name == wanted)?,
            None => (nodes.len() == 1).then_some(0)?,
        };
        let reached = model_objects(&mut bundles, &[(nodes[found], false)])?;
        let objects = bundles.by_file(reached);
        Some((objects.keys().cloned().collect(), objects))
    }

    pub fn run_one_spine(&self) -> Option<ModelParts> {
        let mut bundles = Bundles::new(&self.files);
        if !bundles.open(0) {
            return None;
        }
        let mut starts = Vec::new();
        for unit in 0..bundles.units.len() {
            for field in ["skeletonJSON", "customMaterialOverrides"] {
                starts.extend(bundles.scripts(unit, Some(field))?.into_iter().map(|id| (unit, id)));
            }
        }
        if let Some(wanted) = &self.model {
            starts = named_spines(&mut bundles, starts, wanted);
        }
        let reached = spine_objects(&mut bundles, &starts)?;
        let objects = bundles.by_file(reached);
        Some(ModelParts { files: objects.keys().cloned().collect(), objects })
    }

    pub fn run_spine(&self) -> Option<ModelParts> {
        let mut bundles = Bundles::new(&self.files);
        let mut starts = Vec::new();
        for n in (0..self.files.len()).filter(|&n| n == 0 || self.files[n].has_spine) {
            if !bundles.open(n) {
                return None;
            }
            for unit in 0..bundles.units.len() {
                if bundles.units[unit].0 != n {
                    continue;
                }
                for field in ["skeletonJSON", "customMaterialOverrides"] {
                    starts.extend(bundles.scripts(unit, Some(field))?.into_iter().map(|id| (unit, id)));
                }
            }
        }
        let reached = spine_objects(&mut bundles, &starts)?;
        let mut objects = bundles.by_file(reached);
        let root = &self.files[0].path;
        objects.remove(root);
        Some(ModelParts { files: objects.keys().chain([root]).cloned().collect(), objects })
    }

    pub fn run_screen(&self) -> Option<ScreenParts> {
        let mut bundles = Bundles::new(&self.files);
        if !bundles.open(0) {
            return None;
        }
        let mut starts = Vec::new();
        for unit in 0..bundles.units.len() {
            let (manager, name) = bundles.manager(unit)?;
            let objects = &manager.files[name].objects;
            let listed: Vec<Node> = objects.iter().filter(|o| o.class_id == ASSET_BUNDLE).flat_map(|o| listed_assets(&bundles, (unit, o.path_id))).collect();
            if listed.is_empty() {
                starts.extend(objects.iter().filter(|o| !NOT_NEEDED.contains(&o.class_id)).map(|o| (unit, o.path_id)));
            } else {
                starts.extend(listed);
            }
        }
        let reached = screen_objects(&mut bundles, starts)?;
        let fonts = reached.iter().copied().filter(|&node| bundles.class(node) == Some(FONT)).collect();
        Some(ScreenParts { fonts: bundles.by_file(fonts), objects: bundles.by_file(reached) })
    }

    fn all_models(&self) -> Option<HashSet<PathBuf>> {
        let mut bundles = Bundles::new(&self.files);
        let with_model: Vec<usize> = (0..self.files.len()).filter(|&n| n == 0 || self.files[n].has_model).collect();
        let mut starts = Vec::new();
        for n in with_model {
            if !bundles.open(n) {
                return None;
            }
            for unit in 0..bundles.units.len() {
                if bundles.units[unit].0 == n {
                    starts.extend(bundles.scripts(unit, None)?.into_iter().map(|id| ((unit, id), n == 0)));
                }
            }
        }
        let nodes = model_objects(&mut bundles, &starts)?;
        let mut used: HashSet<usize> = nodes.into_iter().map(|(unit, _)| bundles.units[unit].0).chain([0]).collect();
        let controllers: Vec<usize> = used.iter().copied().filter(|&n| n != 0 && self.files[n].has_controller).collect();
        used.extend(controllers.iter().flat_map(|&n| self.files[n].links.values().copied()).filter(|&n| self.files[n].has_clips));
        Some(used.into_iter().map(|n| self.files[n].path.clone()).collect())
    }
}

struct Bundles<'a> {
    files: &'a [SourceFile],
    opened: HashMap<usize, Option<AssetManager>>,
    units: Vec<(usize, String)>,
    unit_of: HashMap<(usize, String), usize>,
}

impl<'a> Bundles<'a> {
    fn new(files: &'a [SourceFile]) -> Self {
        Self { files, opened: HashMap::new(), units: Vec::new(), unit_of: HashMap::new() }
    }

    fn open(&mut self, n: usize) -> bool {
        if !self.opened.contains_key(&n) {
            let manager = AssetManager::open_path(&self.files[n].path).ok();
            for name in manager.iter().flat_map(|m| m.files.keys()) {
                self.unit_of.insert((n, key_of(name)), self.units.len());
                self.units.push((n, name.clone()));
            }
            self.opened.insert(n, manager);
        }
        self.opened[&n].is_some()
    }

    fn by_file(&self, nodes: HashSet<Node>) -> HashMap<PathBuf, ObjectIds> {
        let mut objects: HashMap<PathBuf, ObjectIds> = HashMap::new();
        for (unit, path_id) in nodes {
            let (n, name) = &self.units[unit];
            objects.entry(self.files[*n].path.clone()).or_default().insert((name.clone(), path_id));
        }
        objects
    }

    fn manager(&self, unit: usize) -> Option<(&AssetManager, &str)> {
        let (n, name) = &self.units[unit];
        Some((self.opened.get(n)?.as_ref()?, name))
    }

    fn scripts(&self, unit: usize, field: Option<&str>) -> Option<Vec<i64>> {
        let (manager, name) = self.manager(unit)?;
        let file = &manager.files[name];
        let ids: Vec<i64> = file.objects.iter().filter(|o| o.class_id == MONO_BEHAVIOUR).map(|o| o.path_id).collect();
        if !file.enable_type_tree {
            return (ids.is_empty() || unityfs::managed::installed().is_some()).then_some(ids);
        }
        let Some(field) = field else { return Some(ids) };
        let has_field = |o: &unityfs::objectreader::ObjectReader| o.serialized_type.as_ref().is_some_and(|t| t.nodes.iter().any(|n| n.m_Level == 1 && n.m_Name == field));
        Some(file.objects.iter().filter(|o| o.class_id == MONO_BEHAVIOUR && has_field(o)).map(|o| o.path_id).collect())
    }
}

impl Objects for Bundles<'_> {
    fn class(&self, (unit, path_id): Node) -> Option<i32> {
        let (manager, name) = self.manager(unit)?;
        Some(manager.get_object(name, path_id)?.class_id)
    }

    fn read(&self, (unit, path_id): Node) -> Option<UnityValue> {
        let (manager, name) = self.manager(unit)?;
        manager.read_object_value(name, 0, path_id).ok()
    }

    fn follow(&mut self, unit: usize, file_id: i32, path_id: i64) -> Option<Node> {
        if file_id == 0 {
            return Some((unit, path_id));
        }
        let (manager, name) = self.manager(unit)?;
        let key = key_of(&manager.files[name].externals.get(usize::try_from(file_id - 1).ok()?)?.path_name);
        let own = self.units[unit].0;
        if let Some(&found) = self.unit_of.get(&(own, key.clone())) {
            return Some((found, path_id));
        }
        let target = *self.files[own].links.get(&key)?;
        self.open(target);
        Some((*self.unit_of.get(&(target, key))?, path_id))
    }
}

fn local(value: &UnityValue, field: &str) -> Option<i64> {
    match value.get(field) {
        Some(UnityValue::PPtr { file_id: 0, path_id }) if *path_id != 0 => Some(*path_id),
        _ => None,
    }
}

fn has_moc(value: &UnityValue) -> bool {
    matches!(value.get("_moc"), Some(UnityValue::PPtr { path_id, .. }) if *path_id != 0)
}

fn components(objects: &impl Objects, game_object: Node) -> Vec<(Node, i32)> {
    let mut found = Vec::new();
    if let Some(list) = objects.read(game_object).as_ref().and_then(|v| v.get("m_Component")) {
        pointers(list, &mut found);
    }
    found.into_iter().filter(|(file_id, _)| *file_id == 0).filter_map(|(_, id)| Some(((game_object.0, id), objects.class((game_object.0, id))?))).collect()
}

fn is_transform(class: i32) -> bool {
    matches!(class, TRANSFORM | RECT_TRANSFORM)
}

fn climb(objects: &impl Objects, unit: usize, game_object: i64, out: &mut Vec<Node>) {
    let mut current = (unit, game_object);
    let mut seen = HashSet::new();
    let mut in_layout = false;
    out.push(current);
    while seen.insert(current) {
        let Some((transform, _)) = components(objects, current).into_iter().find(|(_, class)| is_transform(*class)) else { return };
        let Some(father) = objects.read(transform).and_then(|v| local(&v, "m_Father")) else { return };
        let Some(parent) = objects.read((unit, father)).and_then(|v| local(&v, "m_GameObject")) else { return };
        in_layout |= objects.class((unit, father)) == Some(RECT_TRANSFORM);
        current = (unit, parent);
        if in_layout {
            out.extend(components(objects, current).into_iter().filter(|(_, class)| ANIMATORS.contains(class)).map(|(node, _)| node));
        } else {
            out.push(current);
        }
    }
}

pub fn model_objects(objects: &mut impl Objects, scripts: &[(Node, bool)]) -> Option<HashSet<Node>> {
    let mut starts = Vec::new();
    let mut has_model = false;
    for &(node, in_root) in scripts {
        let value = objects.read(node)?;
        let game_object = local(&value, "m_GameObject");
        if has_moc(&value) {
            has_model = true;
            match game_object {
                Some(id) => climb(objects, node.0, id, &mut starts),
                None => starts.push(node),
            }
        } else if in_root && game_object.is_none() {
            starts.push(node);
        }
    }
    if !has_model {
        return None;
    }
    linked_objects(objects, starts)
}

fn named_spines(objects: &mut impl Objects, scripts: Vec<Node>, wanted: &str) -> Vec<Node> {
    let wanted = wanted.to_lowercase();
    let mut has_name = false;
    let mut named = Vec::new();
    for &node in &scripts {
        let Some(UnityValue::PPtr { file_id, path_id }) = objects.read(node).as_ref().and_then(|v| v.get("skeletonJSON")).cloned() else { continue };
        let text = objects.follow(node.0, file_id, path_id).and_then(|text| objects.read(text));
        let Some(name) = text.as_ref().and_then(|t| t.get("m_Name")).and_then(|n| n.as_str()).map(unityfs::sanitized_base_name) else { continue };
        let stem = crate::naming::skeleton_stem(&name).to_lowercase();
        let Some(rest) = stem.strip_prefix(&wanted) else { continue };
        has_name |= rest.is_empty();
        if rest.is_empty() || rest.starts_with("_bg") || rest.starts_with("_fg") {
            named.push(node);
        }
    }
    if has_name { named } else { scripts }
}

pub fn spine_objects(objects: &mut impl Objects, scripts: &[Node]) -> Option<HashSet<Node>> {
    let is_set = |v: Option<&UnityValue>| matches!(v, Some(UnityValue::PPtr { path_id, .. }) if *path_id != 0);
    let mut starts = Vec::new();
    let mut has_model = false;
    for &node in scripts {
        let value = objects.read(node)?;
        let is_data = is_set(value.get("skeletonJSON"));
        has_model |= is_data;
        if is_data || value.get("customMaterialOverrides").is_some() {
            starts.push(node);
        }
    }
    if !has_model {
        return None;
    }
    linked_objects(objects, starts)
}

fn listed_assets(objects: &impl Objects, bundle: Node) -> Vec<Node> {
    let Some(value) = objects.read(bundle) else { return Vec::new() };
    let mut found = Vec::new();
    if let Some(UnityValue::Array(items)) = value.get("m_Container") {
        items.iter().filter_map(|item| item.get("second")?.get("asset")).for_each(|asset| pointers(asset, &mut found));
    }
    found.into_iter().filter(|(file_id, _)| *file_id == 0).map(|(_, id)| (bundle.0, id)).filter(|node| objects.class(*node).is_some()).collect()
}

fn screen_objects(objects: &mut impl Objects, starts: Vec<Node>) -> Option<HashSet<Node>> {
    linked_objects_until(objects, starts, SCREEN_LEAVES)
}

fn linked_objects(objects: &mut impl Objects, starts: Vec<Node>) -> Option<HashSet<Node>> {
    linked_objects_until(objects, starts, LEAVES)
}

fn linked_objects_until(objects: &mut impl Objects, starts: Vec<Node>, leaves: &[i32]) -> Option<HashSet<Node>> {
    let mut seen: HashSet<Node> = starts.iter().copied().collect();
    let mut stack = starts;
    while let Some(node) = stack.pop() {
        let Some(class) = objects.class(node) else { continue };
        if leaves.contains(&class) {
            continue;
        }
        let Some(value) = objects.read(node) else {
            if class == MONO_BEHAVIOUR {
                return None;
            }
            continue;
        };
        let mut found = Vec::new();
        match class {
            GAME_OBJECT => value.get("m_Component").into_iter().for_each(|v| pointers(v, &mut found)),
            TRANSFORM | RECT_TRANSFORM => ["m_Children", "m_GameObject"].iter().filter_map(|k| value.get(k)).for_each(|v| pointers(v, &mut found)),
            _ => pointers(&value, &mut found),
        }
        let is_structure = class == GAME_OBJECT || is_transform(class);
        for (file_id, path_id) in found {
            let Some(target) = objects.follow(node.0, file_id, path_id) else { continue };
            let Some(target_class) = objects.class(target) else { continue };
            let is_scene_part = target.0 == node.0 && !is_structure && (!LINKED_ASSETS.contains(&target_class) || is_component(objects, target, target_class));
            if !NOT_NEEDED.contains(&target_class) && !is_scene_part && seen.insert(target) {
                stack.push(target);
            }
        }
    }
    Some(seen)
}

fn is_component(objects: &impl Objects, node: Node, class: i32) -> bool {
    class == MONO_BEHAVIOUR && objects.read(node).is_some_and(|v| local(&v, "m_GameObject").is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Scene(HashMap<Node, (i32, UnityValue)>);

    fn ptr(file_id: i32, path_id: i64) -> UnityValue {
        UnityValue::PPtr { file_id, path_id }
    }

    fn list(ids: &[i64]) -> UnityValue {
        UnityValue::Array(ids.iter().map(|&id| ptr(0, id)).collect())
    }

    impl Scene {
        fn put(&mut self, node: Node, class: i32, fields: Vec<(&str, UnityValue)>) {
            self.0.insert(node, (class, UnityValue::Map(fields.into_iter().map(|(k, v)| (k.to_string(), v)).collect())));
        }

        fn object(&mut self, id: i64, transform: i32, father: i64, children: &[i64], components: &[i64]) {
            let all: Vec<i64> = std::iter::once(id + 1).chain(components.iter().copied()).collect();
            self.put((0, id), GAME_OBJECT, vec![("m_Component", list(&all))]);
            self.put((0, id + 1), transform, vec![("m_GameObject", ptr(0, id)), ("m_Father", ptr(0, father)), ("m_Children", list(children))]);
        }
    }

    impl Objects for Scene {
        fn class(&self, node: Node) -> Option<i32> {
            self.0.get(&node).map(|o| o.0)
        }

        fn read(&self, node: Node) -> Option<UnityValue> {
            self.0.get(&node).map(|o| o.1.clone())
        }

        fn follow(&mut self, unit: usize, file_id: i32, path_id: i64) -> Option<Node> {
            Some((if file_id == 0 { unit } else { file_id as usize }, path_id))
        }
    }

    fn scene(wrapper: i32) -> Scene {
        let mut s = Scene::default();
        s.object(10, RECT_TRANSFORM, 0, &[21, 31], &[12]);
        s.put((0, 12), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 10)), ("icons", ptr(1, 1))]);
        s.object(20, RECT_TRANSFORM, 11, &[], &[22]);
        s.put((0, 22), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 20)), ("sprite", ptr(2, 1))]);
        s.object(30, wrapper, 11, &[41], &[32]);
        s.put((0, 32), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 30)), ("motions", ptr(3, 1))]);
        s.object(40, TRANSFORM, 31, &[], &[42]);
        s.put((0, 42), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 40)), ("_moc", ptr(4, 1)), ("screen", ptr(0, 22))]);
        s.put((1, 1), 28, vec![]);
        s.put((2, 1), 28, vec![]);
        s.put((3, 1), 74, vec![]);
        s.put((4, 1), MONO_BEHAVIOUR, vec![("texture", ptr(5, 1))]);
        s.put((5, 1), 28, vec![]);
        s
    }

    fn used_files(mut s: Scene) -> Option<Vec<usize>> {
        let mut scripts: Vec<(Node, bool)> = s.0.iter().filter(|((unit, _), (class, _))| *unit == 0 && *class == MONO_BEHAVIOUR).map(|(node, _)| (*node, true)).collect();
        scripts.sort();
        let mut files: Vec<usize> = model_objects(&mut s, &scripts)?.into_iter().map(|(unit, _)| unit).collect::<HashSet<_>>().into_iter().collect();
        files.sort();
        Some(files)
    }

    #[test]
    fn a_model_inside_a_screen_leaves_the_screen_images_out() {
        assert_eq!(used_files(scene(TRANSFORM)), Some(vec![0, 3, 4, 5]));
        assert_eq!(used_files(scene(RECT_TRANSFORM)), Some(vec![0, 4, 5]));
    }

    #[test]
    fn files_listed_by_the_root_asset_are_kept() {
        let mut s = scene(RECT_TRANSFORM);
        s.put((0, 50), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 0)), ("clips", ptr(3, 1))]);
        assert_eq!(used_files(s), Some(vec![0, 3, 4, 5]));
    }

    #[test]
    fn a_component_without_a_moc_is_not_a_model() {
        let mut s = scene(TRANSFORM);
        s.put((0, 42), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 40)), ("_moc", ptr(0, 0))]);
        assert_eq!(used_files(s), None);
    }

    #[test]
    fn models_of_one_file_get_different_names() {
        let names = ["fox", "Fox", "", "owl", ""].map(str::to_string).to_vec();
        assert_eq!(unique_names(names), ["fox", "Fox (2)", "model", "owl", "model (2)"]);
    }

    #[test]
    fn a_skeleton_keeps_its_textures_and_drops_unrelated_images() {
        let mut s = Scene::default();
        s.object(10, TRANSFORM, 0, &[], &[12]);
        s.put((0, 12), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 10)), ("background", ptr(1, 1)), ("data", ptr(0, 20))]);
        s.put((0, 20), MONO_BEHAVIOUR, vec![("skeletonJSON", ptr(0, 21)), ("atlasAssets", list(&[22]))]);
        s.put((0, 21), 49, vec![]);
        s.put((0, 22), MONO_BEHAVIOUR, vec![("atlasFile", ptr(0, 23)), ("materials", list(&[24]))]);
        s.put((0, 23), 49, vec![]);
        s.put((0, 24), 21, vec![("page", ptr(2, 1))]);
        s.put((1, 1), 28, vec![]);
        s.put((2, 1), 28, vec![]);
        s.put((2, 2), 28, vec![]);
        let reached = spine_objects(&mut s, &[(0, 20)]).unwrap();
        assert_eq!(reached, HashSet::from([(0, 20), (0, 21), (0, 22), (0, 23), (0, 24), (2, 1)]));
        s.put((0, 20), MONO_BEHAVIOUR, vec![("skeletonJSON", ptr(0, 0))]);
        assert_eq!(spine_objects(&mut s, &[(0, 20)]), None);
    }

    #[test]
    fn a_screen_uses_only_its_own_sprites_of_a_shared_atlas() {
        let mut s = Scene::default();
        s.object(10, RECT_TRANSFORM, 0, &[], &[12]);
        s.put((0, 12), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 10)), ("m_Sprite", ptr(1, 1)), ("m_Font", ptr(2, 1))]);
        s.put((1, 1), 213, vec![("m_SpriteAtlas", ptr(0, 3)), ("texture", ptr(0, 4))]);
        s.put((1, 2), 213, vec![("m_SpriteAtlas", ptr(0, 3))]);
        s.put((1, 3), 687078895, vec![("m_PackedSprites", UnityValue::Array(vec![ptr(1, 1), ptr(1, 2)]))]);
        s.put((1, 4), 28, vec![]);
        s.put((2, 1), 128, vec![]);
        s.put((2, 2), 28, vec![]);
        let reached = screen_objects(&mut s, vec![(0, 10)]).unwrap();
        assert_eq!(reached, HashSet::from([(0, 10), (0, 11), (0, 12), (1, 1), (2, 1)]));
        s.put((0, 12), MONO_BEHAVIOUR, vec![("m_GameObject", ptr(0, 10)), ("atlas", ptr(1, 3))]);
        let reached = screen_objects(&mut s, vec![(0, 10)]).unwrap();
        assert_eq!(reached, HashSet::from([(0, 10), (0, 11), (0, 12), (1, 1), (1, 2), (1, 3)]));
    }

    #[test]
    fn a_screen_keeps_the_sprites_its_clips_show() {
        let mut s = Scene::default();
        s.put((0, 1), 91, vec![("m_AnimationClips", list(&[2]))]);
        s.put((0, 2), 74, vec![("pptrCurveMapping", list(&[3]))]);
        s.put((0, 3), 213, vec![]);
        s.put((0, 4), 213, vec![]);
        assert_eq!(screen_objects(&mut s, vec![(0, 1)]).unwrap(), HashSet::from([(0, 1), (0, 2), (0, 3)]));
    }

    #[test]
    fn a_bundle_lists_its_own_assets() {
        let item = |file_id, id| UnityValue::Map([("second".to_string(), UnityValue::Map([("asset".to_string(), ptr(file_id, id))].into_iter().collect()))].into_iter().collect());
        let mut s = Scene::default();
        s.put((0, 1), ASSET_BUNDLE, vec![("m_PreloadTable", list(&[3])), ("m_Container", UnityValue::Array(vec![item(0, 2), item(1, 3), item(0, 9)]))]);
        s.put((0, 2), GAME_OBJECT, vec![]);
        s.put((0, 3), 213, vec![]);
        assert_eq!(listed_assets(&s, (0, 1)), [(0, 2)]);
    }

    #[test]
    fn a_named_skeleton_is_followed_with_its_background_parts() {
        let mut s = Scene::default();
        let names = ["Fox.skel", "fox_BG_01.skel", "owl.skel", "foxy.skel"];
        for (i, name) in names.iter().enumerate() {
            s.put((0, i as i64 + 1), MONO_BEHAVIOUR, vec![("skeletonJSON", ptr(0, i as i64 + 11))]);
            s.put((0, i as i64 + 11), 49, vec![("m_Name", UnityValue::String(name.to_string()))]);
        }
        let all: Vec<Node> = (1..5).map(|id| (0, id)).collect();
        assert_eq!(named_spines(&mut s, all.clone(), "fox"), [(0, 1), (0, 2)]);
        assert_eq!(named_spines(&mut s, all.clone(), "owl"), [(0, 3)]);
        assert_eq!(named_spines(&mut s, all.clone(), "fox_red"), all);
    }

    #[test]
    fn no_model_or_an_unreadable_script_gives_no_answer() {
        let mut s = scene(TRANSFORM);
        s.0.remove(&(0, 42));
        assert_eq!(used_files(s), None);
        let mut s = scene(TRANSFORM);
        assert_eq!(model_objects(&mut s, &[((0, 99), true)]), None);
    }
}

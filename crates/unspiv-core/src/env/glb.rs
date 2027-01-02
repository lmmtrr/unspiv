use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use rayon::prelude::*;
use serde_json::{Value, json};
use unityfs::{UnityValue, UnityVersion};
use unityfs::assets::AssetManager;
use unityfs::classes::mesh::Mesh;

use crate::catalog::natural_cmp;
use crate::env::prefabs::{Prefab, overlapping_prefabs};
use crate::env::references::{bundle_game_objects, model_file_game_objects, referenced_game_objects};
use crate::unity::links::is_hashed_id;
use crate::env::environment::{TINTS, CustomSkin, Environment, blend_shape_vertices, custom_skin_component, extract_uv_channel, files_by_name, mesh_vec3, property_name, read_mesh_with_stream, read_shader, read_with_stream, texture_rgba};

use super::pose::{Channel, Clip, PoseNode, PoseSkin, Target, Track, UnityPose, write_clip};

type Key = (String, i64);

struct Index {
    sources: Vec<AssetManager>,
    assets: HashMap<String, (usize, String)>,
    classes: HashMap<Key, i32>,
    owners: HashMap<i64, String>,
}

const CLASS_GAME_OBJECT: i32 = 1;
const CLASS_TRANSFORM: i32 = 4;
const CLASS_MATERIAL: i32 = 21;
const CLASS_MESH_RENDERER: i32 = 23;
const CLASS_TEXTURE2D: i32 = 28;
const CLASS_SHADER: i32 = 48;
const CLASS_MESH_FILTER: i32 = 33;
const CLASS_MESH: i32 = 43;
const CLASS_SKINNED_MESH_RENDERER: i32 = 137;
const CLASS_LOD_GROUP: i32 = 205;
const CLASS_RECT_TRANSFORM: i32 = 224;

fn base_name(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.rsplit('/').next().unwrap_or(&path).to_lowercase()
}

impl Index {
    fn new(sources: Vec<AssetManager>) -> Self {
        let mut assets = HashMap::new();
        let mut classes = HashMap::new();
        let mut owners: HashMap<i64, String> = HashMap::new();
        for (si, am) in sources.iter().enumerate() {
            for (name, sf) in am.files.iter() {
                let lower = base_name(name);
                assets.entry(lower.clone()).or_insert((si, name.clone()));
                for obj in sf.objects.iter() {
                    classes.insert((lower.clone(), obj.path_id), obj.class_id);
                    if is_hashed_id(obj.path_id) {
                        owners.entry(obj.path_id).and_modify(|o| if lower < *o { *o = lower.clone() }).or_insert_with(|| lower.clone());
                    }
                }
            }
        }
        Self { sources, assets, classes, owners }
    }

    fn resolve(&self, owner: &Key, ptr: Option<&UnityValue>) -> Option<Key> {
        let Some(UnityValue::PPtr { file_id, path_id }) = ptr else { return None };
        if *path_id == 0 {
            return None;
        }
        let asset = if *file_id == 0 {
            owner.0.clone()
        } else {
            let (si, name) = self.assets.get(&owner.0)?;
            let sf = self.sources[*si].files.get(name)?;
            let external = base_name(&sf.externals.get((*file_id - 1) as usize)?.path_name);
            if self.assets.contains_key(&external) { external } else { self.owners.get(path_id)?.clone() }
        };
        let key = (asset, *path_id);
        self.classes.contains_key(&key).then_some(key)
    }

    fn read(&self, key: &Key) -> Option<UnityValue> {
        let (si, name) = self.assets.get(&key.0)?;
        read_with_stream(&self.sources[*si], name, key.1)
    }

    fn read_mesh(&self, key: &Key) -> Option<UnityValue> {
        let (si, name) = self.assets.get(&key.0)?;
        read_mesh_with_stream(&self.sources[*si], name, key.1)
    }

    fn keys_of(&self, class_ids: &[i32]) -> Vec<Key> {
        self.classes.iter().filter(|(_, c)| class_ids.contains(c)).map(|(k, _)| k.clone()).collect()
    }

    fn custom_skin_keys(&self) -> Vec<Key> {
        let mut keys = Vec::new();
        for am in &self.sources {
            for (name, sf) in am.files.iter() {
                for obj in sf.objects.iter().filter(|o| o.class_id == 114) {
                    let Some(t) = &obj.serialized_type else { continue };
                    let has = |field: &str| t.nodes.iter().any(|n| n.m_Level == 1 && n.m_Name == field);
                    if has("boneWeightAndIndices") && has("bindposes") {
                        keys.push((base_name(name), obj.path_id));
                    }
                }
            }
        }
        keys
    }

    fn read_all(&self, class_ids: &[i32]) -> HashMap<Key, UnityValue> {
        self.keys_of(class_ids).into_par_iter().filter_map(|k| unityfs::pressure::check().ok().and_then(|_| self.read(&k)).map(|v| (k, v))).collect()
    }

    fn version(&self, key: &Key) -> Option<&UnityVersion> {
        let (manager, name) = self.manager(key)?;
        Some(&manager.files.get(name)?.unity_version)
    }

    fn manager(&self, key: &Key) -> Option<(&AssetManager, &str)> {
        let (si, name) = self.assets.get(&key.0)?;
        Some((&self.sources[*si], name.as_str()))
    }
}

fn num(v: Option<&UnityValue>) -> Option<f32> {
    match v? {
        UnityValue::Float(f) => Some(*f),
        UnityValue::Double(d) => Some(*d as f32),
        UnityValue::Boolean(b) => Some(if *b { 1.0 } else { 0.0 }),
        other => other.as_i64().map(|i| i as f32),
    }
}

fn field(v: &UnityValue, key: &str) -> f32 {
    num(v.get(key)).unwrap_or(0.0)
}

fn vec3(v: Option<&UnityValue>, default: [f32; 3]) -> [f32; 3] {
    match v {
        Some(v @ UnityValue::Map(_)) => [field(v, "x"), field(v, "y"), field(v, "z")],
        _ => default,
    }
}

fn truthy(v: Option<&UnityValue>, default: bool) -> bool {
    num(v).map_or(default, |n| n != 0.0)
}

fn name_of(v: &UnityValue) -> String {
    v.get("m_Name").and_then(|n| n.as_str()).unwrap_or("").to_string()
}

fn array(v: Option<&UnityValue>) -> &[UnityValue] {
    match v {
        Some(UnityValue::Array(a)) => a,
        _ => &[],
    }
}

fn pairs(v: Option<&UnityValue>) -> Vec<(&str, &UnityValue)> {
    array(v)
        .iter()
        .filter_map(|e| match e {
            UnityValue::Map(m) => Some((property_name(m.get("first")?)?, m.get("second")?)),
            UnityValue::Array(a) if a.len() == 2 => Some((property_name(&a[0])?, &a[1])),
            _ => None,
        })
        .collect()
}

struct NamedMesh {
    key: Key,
    name: String,
    bones: Vec<u32>,
    vertices: usize,
}

fn find_unset_meshes(index: &Index, renderers: &HashMap<Key, UnityValue>, game_objects: &HashMap<Key, UnityValue>, holds_bones: impl Fn(&Key, &UnityValue, &[u32]) -> bool) -> HashMap<Key, (Key, Vec<u32>)> {
    let unset: Vec<(&Key, &UnityValue, String, usize)> = renderers
        .iter()
        .filter(|(k, v)| index.classes.get(k) == Some(&CLASS_SKINNED_MESH_RENDERER) && matches!(v.get("m_Mesh"), Some(UnityValue::PPtr { path_id: 0, .. })))
        .filter_map(|(k, v)| Some((k, v, name_of(game_objects.get(&index.resolve(k, v.get("m_GameObject"))?)?), array(v.get("m_Bones")).len())))
        .filter(|(_, _, name, bones)| !name.is_empty() && *bones > 0)
        .collect();
    if unset.is_empty() {
        return HashMap::new();
    }
    let read = |key: Key| {
        let mesh = Mesh::read(&index.read_mesh(&key)?, index.version(&key)?).ok()?;
        Some(NamedMesh { vertices: mesh.get_vertex_count(), bones: mesh.m_BoneNameHashes?, name: mesh.m_Name, key })
    };
    let mut meshes: Vec<NamedMesh> = index.keys_of(&[CLASS_MESH]).into_par_iter().filter_map(read).collect();
    meshes.sort_by(|a, b| a.key.cmp(&b.key));
    unset.into_iter().filter_map(|(k, v, name, bones)| same_named_mesh(&meshes, &name, bones, |hashes| holds_bones(k, v, hashes)).map(|m| (k.clone(), (m.key.clone(), m.bones.clone())))).collect()
}

fn mesh_looks(renderers: impl Iterator<Item = (Key, Vec<Option<Key>>)>) -> HashMap<Key, Option<Vec<Option<Key>>>> {
    let mut looks: HashMap<Key, Option<Vec<Option<Key>>>> = HashMap::new();
    for (mesh, materials) in renderers.filter(|(_, materials)| materials.iter().any(Option::is_some)) {
        let look = looks.entry(mesh).or_insert_with(|| Some(materials.clone()));
        if look.as_ref() != Some(&materials) {
            *look = None;
        }
    }
    looks
}

fn has_no_own_bones(renderer: &Renderer) -> bool {
    !renderer.bones.is_empty() && renderer.bones.iter().all(Option::is_none)
}

fn same_named_mesh<'a>(meshes: &'a [NamedMesh], name: &str, bones: usize, holds_bones: impl Fn(&[u32]) -> bool) -> Option<&'a NamedMesh> {
    let named = || meshes.iter().filter(|m| m.name == name);
    let mut found: Vec<&NamedMesh> = named().filter(|m| m.bones.len() == bones).collect();
    if found.is_empty() {
        found = named().filter(|m| !m.bones.is_empty() && m.bones.len() < bones && holds_bones(&m.bones)).collect();
    }
    let first = *found.first()?;
    found.iter().all(|m| m.vertices == first.vertices).then_some(first)
}

fn bones_in_mesh_order(bones: &[Option<Key>], hashes: &[u32], path_of: impl Fn(&Key) -> Vec<String>) -> Option<Vec<Option<Key>>> {
    let mut by_hash: HashMap<u32, &Key> = HashMap::new();
    for bone in bones {
        let bone = bone.as_ref()?;
        let path = path_of(bone);
        for start in 0..path.len() {
            by_hash.entry(crc32fast::hash(path[start..].join("/").as_bytes())).or_insert(bone);
        }
    }
    let ordered: Vec<&Key> = hashes.iter().map(|h| by_hash.get(h).copied()).collect::<Option<_>>()?;
    let count = |keys: &mut dyn Iterator<Item = &Key>| keys.collect::<HashSet<_>>().len();
    let is_covered = ordered.len() < bones.len() || count(&mut ordered.iter().copied()) == count(&mut bones.iter().flatten());
    is_covered.then(|| ordered.into_iter().cloned().map(Some).collect())
}

fn hidden_default_parts(parts: &[(String, bool)]) -> Vec<usize> {
    let names: Vec<String> = parts.iter().map(|(name, _)| name.to_lowercase().replace([' ', '.', '-'], "_")).collect();
    let ending = |i: usize| names[i].rsplit('_').next().unwrap_or_default();
    let endings: HashSet<&str> = (0..parts.len()).filter(|i| parts[*i].1).map(ending).collect();
    let mut families: BTreeMap<(usize, String), (bool, BTreeMap<u32, Vec<(usize, String)>>)> = BTreeMap::new();
    for (i, name) in names.iter().enumerate() {
        let tokens: Vec<&str> = name.split('_').collect();
        for (depth, token) in tokens.iter().enumerate().skip(1) {
            let word = token.trim_end_matches(|c: char| c.is_ascii_digit());
            let Ok(number) = token[word.len()..].parse::<u32>() else { continue };
            if word.is_empty() || word.starts_with("lod") || !word.bytes().all(|c| c.is_ascii_lowercase()) {
                continue;
            }
            let family = families.entry((depth, format!("{}_{word}", tokens[..depth].join("_")))).or_default();
            if parts[i].1 {
                family.0 = true;
            } else {
                family.1.entry(number).or_default().push((i, tokens[depth + 1..].join("_")));
            }
        }
    }
    let mut seen = HashSet::new();
    let mut chosen = Vec::new();
    for (is_shown, sets) in families.into_values() {
        if sets.len() < 2 || sets.values().flatten().any(|(i, _)| seen.contains(i)) {
            continue;
        }
        seen.extend(sets.values().flatten().map(|(i, _)| *i));
        let mut sets = sets.into_values();
        let first = sets.next().unwrap_or_default();
        let others: HashSet<String> = sets.flatten().map(|(_, rest)| rest).collect();
        if !is_shown && first.iter().any(|(_, rest)| others.contains(rest)) {
            chosen.extend(first.into_iter().filter(|(i, rest)| !rest.is_empty() && endings.contains(ending(*i))).map(|(i, _)| i));
        }
    }
    chosen.sort_unstable();
    chosen
}

fn convert_matrix(e: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0; 16];
    for r in 0..4 {
        for c in 0..4 {
            let sign = if (r == 0) != (c == 0) { -1.0 } else { 1.0 };
            out[c * 4 + r] = e[r * 4 + c] * sign;
        }
    }
    out
}

#[derive(Default)]
pub struct Builder {
    pub bin: Vec<u8>,
    pub views: Vec<Value>,
    pub accessors: Vec<Value>,
}

pub const FLOAT: u32 = 5126;
pub const UNSIGNED_SHORT: u32 = 5123;
pub const UNSIGNED_INT: u32 = 5125;
pub const ARRAY_BUFFER: u32 = 34962;
pub const ELEMENT_ARRAY_BUFFER: u32 = 34963;

impl Builder {
    pub fn view(&mut self, bytes: &[u8], target: Option<u32>) -> usize {
        while self.bin.len() % 4 != 0 {
            self.bin.push(0);
        }
        let mut view = json!({ "buffer": 0, "byteOffset": self.bin.len(), "byteLength": bytes.len() });
        if let Some(t) = target {
            view["target"] = json!(t);
        }
        self.bin.extend_from_slice(bytes);
        self.views.push(view);
        self.views.len() - 1
    }

    pub fn accessor(&mut self, view: usize, component: u32, count: usize, kind: &str, minmax: Option<(Vec<f32>, Vec<f32>)>) -> usize {
        let mut a = json!({ "bufferView": view, "componentType": component, "count": count, "type": kind });
        if let Some((min, max)) = minmax {
            a["min"] = json!(min);
            a["max"] = json!(max);
        }
        self.accessors.push(a);
        self.accessors.len() - 1
    }

    pub fn floats(&mut self, data: &[f32], width: usize, kind: &str, minmax: bool, target: Option<u32>) -> usize {
        let bytes: Vec<u8> = data.iter().flat_map(|f| f.to_le_bytes()).collect();
        let view = self.view(&bytes, target);
        let mm = minmax.then(|| bounds(data, width));
        self.accessor(view, FLOAT, data.len() / width, kind, mm)
    }

    pub fn indices(&mut self, data: &[u32], vertex_count: usize) -> usize {
        if vertex_count <= u16::MAX as usize {
            let bytes: Vec<u8> = data.iter().flat_map(|&i| (i as u16).to_le_bytes()).collect();
            let view = self.view(&bytes, Some(ELEMENT_ARRAY_BUFFER));
            self.accessor(view, UNSIGNED_SHORT, data.len(), "SCALAR", None)
        } else {
            let bytes: Vec<u8> = data.iter().flat_map(|i| i.to_le_bytes()).collect();
            let view = self.view(&bytes, Some(ELEMENT_ARRAY_BUFFER));
            self.accessor(view, UNSIGNED_INT, data.len(), "SCALAR", None)
        }
    }

    pub fn sparse_vec3(&mut self, count: usize, indices: &[u32], values: &[f32]) -> usize {
        let index_bytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();
        let value_bytes: Vec<u8> = values.iter().flat_map(|f| f.to_le_bytes()).collect();
        let iv = self.view(&index_bytes, None);
        let vv = self.view(&value_bytes, None);
        let (mut min, mut max) = bounds(values, 3);
        if indices.len() < count {
            for k in 0..3 {
                min[k] = min[k].min(0.0);
                max[k] = max[k].max(0.0);
            }
        }
        self.accessors.push(json!({
            "componentType": FLOAT, "count": count, "type": "VEC3", "min": min, "max": max,
            "sparse": { "count": indices.len(), "indices": { "bufferView": iv, "componentType": UNSIGNED_INT }, "values": { "bufferView": vv } }
        }));
        self.accessors.len() - 1
    }
}

fn bounds(data: &[f32], width: usize) -> (Vec<f32>, Vec<f32>) {
    let mut min = vec![f32::INFINITY; width];
    let mut max = vec![f32::NEG_INFINITY; width];
    for chunk in data.chunks_exact(width) {
        for k in 0..width {
            min[k] = min[k].min(chunk[k]);
            max[k] = max[k].max(chunk[k]);
        }
    }
    if data.is_empty() {
        min = vec![0.0; width];
        max = vec![0.0; width];
    }
    (min, max)
}

#[derive(Clone)]
struct MorphTarget {
    name: String,
    indices: Vec<u32>,
    positions: Vec<f32>,
    normals: Option<Vec<f32>>,
}

#[derive(Clone)]
struct MeshData {
    name: String,
    positions: Vec<f32>,
    normals: Option<Vec<f32>>,
    uv0: Option<Vec<f32>>,
    uv1: Option<Vec<f32>>,
    submeshes: Vec<Vec<u32>>,
    joints: Option<Vec<u16>>,
    weights: Option<Vec<f32>>,
    bind_poses: Vec<[f32; 16]>,
    morphs: Vec<MorphTarget>,
}

fn decode_mesh(val: &UnityValue, version: &UnityVersion) -> Option<MeshData> {
    let mesh = Mesh::read(val, version).ok()?;
    let verts = mesh_vec3(&mesh, 0)?;
    let count = verts.len();
    if count == 0 {
        return None;
    }
    let positions: Vec<f32> = verts.iter().flat_map(|v| [-v.x, v.y, v.z]).collect();
    let normals = mesh_vec3(&mesh, 1)
        .filter(|n| n.len() == count)
        .map(|n| n.iter().flat_map(|v| [-v.x, v.y, v.z]).collect::<Vec<f32>>());
    let flip_uv = |uv: Vec<f32>| -> Option<Vec<f32>> {
        (uv.len() == count * 2).then(|| uv.chunks_exact(2).flat_map(|c| [c[0], 1.0 - c[1]]).collect())
    };
    let uv0 = mesh.extract_uvs().ok().and_then(|uvs| flip_uv(uvs.into_iter().flat_map(|(u, v)| [u, v]).collect()));
    let uv1 = extract_uv_channel(&mesh, 1).and_then(flip_uv);
    let submeshes = mesh
        .triangles()
        .ok()?
        .into_iter()
        .map(|triangles| {
            triangles
                .into_iter()
                .filter(|triangle| triangle.iter().all(|&index| (index as usize) < count))
                .flat_map(|[a, b, c]| [a, c, b])
                .collect()
        })
        .collect();
    let bind_poses: Vec<[f32; 16]> = mesh.m_BindPose.as_ref().map(|p| p.iter().map(|m| convert_matrix(&m.e)).collect()).unwrap_or_default();
    let (joints, weights) = if bind_poses.is_empty() {
        (None, None)
    } else {
        let skin = Environment::extract_skin_from_value(val).or_else(|| {
            let idx = mesh.extract_bone_indices().ok()?;
            let w = mesh.extract_bone_weights().ok()?;
            Some((idx.into_iter().flatten().collect(), w.into_iter().flat_map(|w| [w.x, w.y, w.z, w.w]).collect()))
        });
        match skin {
            Some((idx, w)) => normalize_skin(&idx, &w, count, bind_poses.len()),
            None => (None, None),
        }
    };
    Some(MeshData {
        name: mesh.m_Name.clone(),
        positions,
        normals,
        uv0,
        uv1,
        submeshes,
        joints,
        weights,
        bind_poses,
        morphs: decode_blend_shapes(val, count),
    })
}

fn normalize_skin(idx: &[u32], w: &[f32], count: usize, bones: usize) -> (Option<Vec<u16>>, Option<Vec<f32>>) {
    if idx.len() != count * 4 || w.len() != count * 4 {
        return (None, None);
    }
    let max_bone = bones as u32;
    let mut joints = Vec::with_capacity(count * 4);
    let mut weights = Vec::with_capacity(count * 4);
    for v in 0..count {
        let ws = &w[v * 4..v * 4 + 4];
        let is = &idx[v * 4..v * 4 + 4];
        let mut ok = [0.0f32; 4];
        for k in 0..4 {
            if ws[k] > 0.0 && is[k] < max_bone {
                ok[k] = ws[k];
            }
        }
        let total: f32 = ok.iter().sum();
        for k in 0..4 {
            let weight = if total > 0.0 { ok[k] / total } else if k == 0 { 1.0 } else { 0.0 };
            joints.push(if weight > 0.0 { is[k] as u16 } else { 0 });
            weights.push(weight);
        }
    }
    (Some(joints), Some(weights))
}

fn unique_joints(bones: &[Option<Key>], bind_poses: &[[f32; 16]], joints: &[u16], weights: &[f32]) -> (Vec<usize>, Vec<u16>) {
    let mut is_used = vec![false; bones.len()];
    for (&joint, _) in joints.iter().zip(weights).filter(|(_, w)| **w > 0.0) {
        if let Some(used) = is_used.get_mut(joint as usize) {
            *used = true;
        }
    }
    let used_bones: HashSet<&Key> = bones.iter().zip(&is_used).filter(|(_, used)| **used).filter_map(|(bone, _)| bone.as_ref()).collect();
    let mut kept: Vec<usize> = Vec::with_capacity(bones.len());
    let mut kept_of: HashMap<&Key, Vec<usize>> = HashMap::new();
    let mut slots = vec![0u16; bones.len()];
    for (i, bone) in bones.iter().enumerate() {
        let Some(bone) = bone else {
            if is_used[i] {
                slots[i] = kept.len() as u16;
                kept.push(i);
            }
            continue;
        };
        if !is_used[i] && used_bones.contains(bone) {
            continue;
        }
        let same = kept_of.entry(bone).or_default();
        if let Some(&slot) = same.iter().find(|&&slot| !is_used[i] || bind_poses[kept[slot]] == bind_poses[i]) {
            slots[i] = slot as u16;
            continue;
        }
        same.push(kept.len());
        slots[i] = kept.len() as u16;
        kept.push(i);
    }
    (kept, slots)
}

fn apply_custom_skin(base: &MeshData, skin: &CustomSkin) -> MeshData {
    let count = base.positions.len() / 3;
    let bind_poses: Vec<[f32; 16]> = skin.bind_poses.iter().map(convert_matrix).collect();
    let (idx, w) = skin.joints_weights();
    let (joints, weights) = normalize_skin(&idx, &w, count, bind_poses.len());
    let morphs = skin
        .shapes
        .iter()
        .map(|(name, vertices)| {
            let entries: BTreeMap<u32, [f32; 3]> =
                vertices.iter().filter(|(i, _)| (*i as usize) < count).map(|(i, p)| (*i, [-p[0], p[1], p[2]])).collect();
            MorphTarget {
                name: name.clone(),
                indices: entries.keys().copied().collect(),
                positions: entries.values().flatten().copied().collect(),
                normals: None,
            }
        })
        .collect();
    MeshData { bind_poses, joints, weights, morphs, ..base.clone() }
}

fn decode_blend_shapes(val: &UnityValue, count: usize) -> Vec<MorphTarget> {
    let Some(shapes) = val.get("m_Shapes") else { return Vec::new() };
    let vertices = blend_shape_vertices(val).unwrap_or_default();
    let frames = array(shapes.get("shapes"));
    array(shapes.get("channels"))
        .iter()
        .filter_map(|ch| {
            let name = name_of(ch);
            let name = if name.is_empty() { ch.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string() } else { name };
            let frame_index = field(ch, "frameIndex") as usize;
            let frame_count = (field(ch, "frameCount") as usize).max(1);
            let frame = frames.get(frame_index.checked_add(frame_count - 1)?)?;
            let first = field(frame, "firstVertex") as usize;
            let n = field(frame, "vertexCount") as usize;
            let has_normals = truthy(frame.get("hasNormals"), true);
            let mut entries: BTreeMap<u32, ([f32; 3], [f32; 3])> = BTreeMap::new();
            let slice = first.checked_mul(7).zip(first.checked_add(n).and_then(|e| e.checked_mul(7))).and_then(|(s, e)| vertices.get(s..e)).unwrap_or(&[]);
            for v in slice.chunks_exact(7) {
                if v[0] < 0.0 || v[0] as usize >= count {
                    continue;
                }
                entries.insert(v[0] as u32, ([-v[1], v[2], v[3]], [-v[4], v[5], v[6]]));
            }
            Some(MorphTarget {
                name,
                indices: entries.keys().copied().collect(),
                positions: entries.values().flat_map(|e| e.0).collect(),
                normals: has_normals.then(|| entries.values().flat_map(|e| e.1).collect()),
            })
        })
        .collect()
}

struct TextureData {
    name: String,
    png: Vec<u8>,
    alpha: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Debug)]
enum TextureOp {
    None,
    Double,
    Add,
    Highlight(Highlight),
    Mul,
    Normal,
    Occlusion,
    Emission,
    MaskedEmission { gain: u32, albedo: u8, tint: [u8; 3] },
    PaintedEmission { albedo: u8, tint: [u8; 3] },
    MetallicRoughness { smoothness: u8 },
}

impl TextureOp {
    fn is_overlay(self) -> bool {
        matches!(self, TextureOp::Add | TextureOp::Highlight(_) | TextureOp::Mul)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Debug)]
struct Highlight {
    base: [u32; 3],
    tint: [u32; 3],
    shift: [u32; 2],
    center: [u32; 2],
    turn: u32,
    flip: Flip,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Debug)]
enum Flip {
    None,
    Mirrored,
    Plain,
}

impl Highlight {
    fn read(colors: &HashMap<&str, &UnityValue>, floats: &HashMap<&str, f32>) -> Option<Self> {
        let rgb = |c: &UnityValue| ["r", "g", "b"].map(|k| srgb_to_linear(field(c, k)).to_bits());
        let uv = |name: &str, default: f32| colors.get(name).map_or([default; 2], |c| [field(c, "r"), field(c, "g")]).map(f32::to_bits);
        Some(Highlight {
            base: colors.get("_BaseColor").map_or([1.0f32.to_bits(); 3], |c| rgb(c)),
            tint: rgb(colors.get("_ActualSpecialHighlightTint")?),
            shift: uv("_SpecialHighlightTrans", 0.0),
            center: uv("_UvCenterExtend", 0.5),
            turn: (floats.get("_SpecialHighlightRot").copied().unwrap_or(0.0) * std::f32::consts::TAU).to_bits(),
            flip: match ["_Flip", "_InvertFlip"].map(|name| floats.get(name).is_some_and(|v| *v != 0.0)) {
                [false, _] => Flip::None,
                [true, true] => Flip::Mirrored,
                [true, false] => Flip::Plain,
            },
        })
    }

    fn bake(&self, w: usize, h: usize, rgba: &[u8]) -> (usize, Vec<u8>) {
        let (base, tint) = (self.base.map(f32::from_bits), self.tint.map(f32::from_bits));
        let (shift, center) = (self.shift.map(f32::from_bits), self.center.map(f32::from_bits));
        let (sin, cos) = f32::from_bits(self.turn).sin_cos();
        let linear: Vec<f32> = (0..256).map(|i| srgb_to_linear(i as f32 / 255.0)).collect();
        let at = |value: f32, size: usize| ((value * size as f32).floor().max(0.0) as usize).min(size - 1);
        let sides: &[f32] = if self.flip == Flip::None { &[1.0] } else { &[1.0, -1.0] };
        let span = w * sides.len();
        let mut out = vec![0; span * h * 4];
        for (i, to) in out.chunks_exact_mut(4).enumerate() {
            let (x, y) = (i % span, i / span);
            let px = &rgba[(y * w + x % w) * 4..][..3];
            let u = (((x % w) as f32 + 0.5) / w as f32 - center[0]) * sides[x / w] + shift[0];
            let v = (y as f32 + 0.5) / h as f32 + shift[1] - center[1];
            let covered = rgba[(at(v * cos - u * sin + center[1], h) * w + at(u * cos + v * sin + center[0], w)) * 4 + 3];
            to[3] = 255;
            if covered == 0 && px.iter().all(|c| *c == 0) {
                continue;
            }
            for c in 0..3 {
                let light = linear[px[c] as usize] * base[c] + covered as f32 / 255.0 * tint[c];
                to[c] = (linear_to_srgb(light).clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }
        (span, out)
    }

    fn split_sides(&self, uv: &[f32], tris: &[u32]) -> Option<Vec<f32>> {
        let wanted = match self.flip {
            Flip::None => return None,
            Flip::Mirrored => 1.0,
            Flip::Plain => -1.0,
        };
        let mut out = uv.to_vec();
        for &i in tris {
            let i = i as usize * 2;
            out[i] = uv[i].clamp(0.0, 1.0) / 2.0;
        }
        for tri in tris.chunks_exact(3) {
            let [a, b, c] = [tri[0], tri[1], tri[2]].map(|i| i as usize * 2);
            let area = (uv[b] - uv[a]) * (uv[c + 1] - uv[a + 1]) - (uv[b + 1] - uv[a + 1]) * (uv[c] - uv[a]);
            if area * wanted > 0.0 {
                [a, b, c].iter().for_each(|&i| out[i] = uv[i].clamp(0.0, 1.0) / 2.0 + 0.5);
            }
        }
        Some(out)
    }
}

type Image = (usize, usize, Vec<u8>);

fn masked_glow(gain: f32) -> impl Fn(&[u8]) -> [f32; 3] {
    const FLOOR: f32 = 0.02;
    move |px| [(px[1] as f32 / 255.0 * gain - FLOOR).max(0.0); 3]
}

fn painted_glow(px: &[u8]) -> [f32; 3] {
    [0, 1, 2].map(|c| srgb_to_linear(px[c] as f32 / 255.0) * px[3] as f32 / 255.0)
}

fn lil_glow(floats: &HashMap<&str, f32>, color: Option<&UnityValue>, has_mask: bool) -> Option<([f32; 3], f32)> {
    let float = |name: &str, fallback: f32| floats.get(name).copied().unwrap_or(fallback);
    let is_plain = !has_mask && float("_EmissionMap_UVMode", 0.0) == 0.0 && float("_EmissionBlendMode", 1.0) == 1.0;
    let strength = float("_EmissionBlend", 1.0) * color.map_or(1.0, |c| field(c, "a"));
    if float("_UseEmission", 0.0) <= 0.5 || !is_plain || strength <= 0.0 {
        return None;
    }
    let factor = color.map_or([1.0; 3], |c| ["r", "g", "b"].map(|k| field(c, k).max(0.0)));
    Some((factor.map(|v| v * strength), float("_EmissionMainStrength", 0.0).clamp(0.0, 1.0)))
}

fn is_lil_shader(name: &str) -> bool {
    name.rsplit('/').next().unwrap_or("").trim_start_matches("[Optional] ").to_lowercase().starts_with("liltoon")
}

fn bake_glow((w, h, mask): &Image, base: Option<&Image>, albedo: f32, tint: [f32; 3], glow_of: impl Fn(&[u8]) -> [f32; 3]) -> Vec<u8> {
    let mut out = Vec::with_capacity(w * h * 4);
    for y in 0..*h {
        for x in 0..*w {
            let glow = glow_of(&mask[(y * w + x) * 4..][..4]);
            let color = base.map_or([255.0; 4], |(bw, bh, rgba)| sample_bilinear(rgba, *bw, *bh, (x as f32 + 0.5) / *w as f32, (y as f32 + 0.5) / *h as f32));
            out.extend((0..3).map(|c| {
                let color = srgb_to_linear(color[c] / 255.0) * tint[c];
                (linear_to_srgb((glow[c] * (1.0 + (color - 1.0) * albedo)).clamp(0.0, 1.0)) * 255.0).round() as u8
            }));
            out.push(255);
        }
    }
    out
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn linear_to_srgb(c: f32) -> f32 {
    if c <= 0.0031308 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
}

pub fn count_translucent(rgba: &[u8]) -> usize {
    rgba.iter().skip(3).step_by(4).filter(|&&a| a < 250).count()
}

pub fn encode_png(w: usize, h: usize, rgba: &[u8], flip_rows: bool, alpha: bool) -> Option<Vec<u8>> {
    if w == 0 || h == 0 || rgba.len() < w * h * 4 {
        return None;
    }
    let stride = w * 4;
    let channels = if alpha { 4 } else { 3 };
    let mut pixels = Vec::with_capacity(w * h * channels);
    for row in 0..h {
        let y = if flip_rows { h - 1 - row } else { row };
        let line = &rgba[y * stride..y * stride + stride];
        if alpha {
            pixels.extend_from_slice(line);
        } else {
            for px in line.chunks_exact(4) {
                pixels.extend_from_slice(&px[..3]);
            }
        }
    }
    let mut png_bytes = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut png_bytes, w as u32, h as u32);
        enc.set_color(if alpha { png::ColorType::Rgba } else { png::ColorType::Rgb });
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(&pixels).ok()?;
    }
    Some(png_bytes)
}

fn read_texture(index: &Index, key: &Key) -> Option<(String, usize, usize, Vec<u8>)> {
    let val = index.read(key)?;
    let (am, asset) = index.manager(key)?;
    let (w, h, mut rgba) = texture_rgba(am, &val, key.1, Some(asset))?;
    if w == 0 || h == 0 || rgba.len() < w * h * 4 {
        return None;
    }
    rgba.truncate(w * h * 4);
    Some((name_of(&val), w, h, rgba))
}

fn sample_bilinear(src: &[u8], sw: usize, sh: usize, u: f32, v: f32) -> [f32; 4] {
    let x = (u * sw as f32 - 0.5).clamp(0.0, (sw - 1) as f32);
    let y = (v * sh as f32 - 0.5).clamp(0.0, (sh - 1) as f32);
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(sw - 1), (y0 + 1).min(sh - 1));
    let (fx, fy) = (x - x0 as f32, y - y0 as f32);
    let at = |px: usize, py: usize, c: usize| src[(py * sw + px) * 4 + c] as f32;
    std::array::from_fn(|c| {
        let top = at(x0, y0, c) * (1.0 - fx) + at(x1, y0, c) * fx;
        let bottom = at(x0, y1, c) * (1.0 - fx) + at(x1, y1, c) * fx;
        top * (1.0 - fy) + bottom * fy
    })
}

fn composite_layers(layers: &[(usize, usize, Vec<u8>)]) -> (usize, usize, Vec<u8>) {
    let w = layers.iter().map(|l| l.0).max().unwrap_or(0);
    let h = layers.iter().map(|l| l.1).max().unwrap_or(0);
    let mut acc = vec![0f32; w * h * 4];
    for (lw, lh, rgba) in layers {
        let same = *lw == w && *lh == h;
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let px = if same {
                    [rgba[i] as f32, rgba[i + 1] as f32, rgba[i + 2] as f32, rgba[i + 3] as f32]
                } else {
                    sample_bilinear(rgba, *lw, *lh, (x as f32 + 0.5) / w as f32, (y as f32 + 0.5) / h as f32)
                };
                let a = px[3] / 255.0;
                let out_a = a + acc[i + 3] * (1.0 - a);
                for c in 0..3 {
                    acc[i + c] = if out_a > 0.0 { (px[c] * a + acc[i + c] * acc[i + 3] * (1.0 - a)) / out_a } else { 0.0 };
                }
                acc[i + 3] = out_a;
            }
        }
    }
    let rgba = acc.chunks_exact(4).flat_map(|p| [p[0].round() as u8, p[1].round() as u8, p[2].round() as u8, (p[3] * 255.0).round() as u8]).collect();
    (w, h, rgba)
}

fn encode_texture(index: &Index, keys: &[Key], overlay: TextureOp) -> Option<TextureData> {
    if let TextureOp::MaskedEmission { albedo, tint, .. } | TextureOp::PaintedEmission { albedo, tint } = overlay {
        let (name, w, h, mask) = read_texture(index, keys.first()?)?;
        let base = keys.get(1).and_then(|k| read_texture(index, k)).map(|(_, w, h, rgba)| (w, h, rgba));
        let (image, albedo, tint) = ((w, h, mask), albedo as f32 / 255.0, tint.map(|c| c as f32 / 255.0));
        let rgba = match overlay {
            TextureOp::MaskedEmission { gain, .. } => bake_glow(&image, base.as_ref(), albedo, tint, masked_glow(f32::from_bits(gain))),
            _ => bake_glow(&image, base.as_ref(), albedo, tint, painted_glow),
        };
        return finish_texture(format!("{name}_glow"), w, h, rgba, overlay);
    }
    let mut loaded: Vec<(String, usize, usize, Vec<u8>)> = keys.iter().filter_map(|k| read_texture(index, k)).collect();
    let mut first = true;
    loaded.retain(|(_, w, h, rgba)| std::mem::take(&mut first) || count_translucent(rgba) >= ((w * h) as f64 * 0.005).ceil().max(1.0) as usize);
    if loaded.is_empty() {
        return None;
    }
    let (name, w, h, rgba) = loaded.remove(0);
    if loaded.is_empty() {
        return finish_texture(name, w, h, rgba, overlay);
    }
    let layers: Vec<(usize, usize, Vec<u8>)> = std::iter::once((w, h, rgba)).chain(loaded.into_iter().map(|(_, w, h, rgba)| (w, h, rgba))).collect();
    let (w, h, rgba) = composite_layers(&layers);
    finish_texture(name, w, h, rgba, overlay)
}

pub fn unpack_normal_map(rgba: &mut [u8]) -> Option<()> {
    let count = (rgba.len() / 4).max(1) as f64;
    let mean = |c: usize| rgba.iter().skip(c).step_by(4).map(|&v| v as f64).sum::<f64>() / count;
    let x_channel = if mean(0) > 250.0 { 3 } else { 0 };
    if (mean(x_channel) - 127.5).abs() > 48.0 || (mean(1) - 127.5).abs() > 48.0 {
        return None;
    }
    for px in rgba.chunks_exact_mut(4) {
        let (x, y) = (px[x_channel] as f32 / 127.5 - 1.0, px[1] as f32 / 127.5 - 1.0);
        let z = (1.0 - x * x - y * y).max(0.0).sqrt();
        px[0] = px[x_channel];
        px[2] = ((z + 1.0) * 127.5).round() as u8;
        px[3] = 255;
    }
    Some(())
}

fn finish_texture(mut name: String, w: usize, h: usize, mut rgba: Vec<u8>, overlay: TextureOp) -> Option<TextureData> {
    match overlay {
        TextureOp::None => {}
        TextureOp::Double => {
            rgba.chunks_exact_mut(4).flat_map(|px| &mut px[..3]).for_each(|c| *c = c.saturating_mul(2));
            name.push_str("_double");
        }
        TextureOp::Normal => unpack_normal_map(&mut rgba)?,
        TextureOp::Emission | TextureOp::MaskedEmission { .. } | TextureOp::PaintedEmission { .. } => {}
        TextureOp::Occlusion => rgba.chunks_exact_mut(4).for_each(|px| px[0] = px[1]),
        TextureOp::MetallicRoughness { smoothness } => {
            for px in rgba.chunks_exact_mut(4) {
                let smooth = px[3] as u32 * smoothness as u32 / 255;
                (px[2], px[1], px[0]) = (px[0], 255 - smooth as u8, 0);
            }
            name.push_str("_metallicRoughness");
        }
        TextureOp::Highlight(highlight) => {
            let (w, rgba) = highlight.bake(w, h, &rgba);
            return finish_texture(format!("{name}_highlight"), w, h, rgba, TextureOp::Add);
        }
        TextureOp::Add => {
            let is_visible = rgba.chunks_exact(4).any(|px| px[3] > 0 && px[..3].iter().any(|&c| c > 0));
            for px in rgba.chunks_exact_mut(4) {
                let alpha = if is_visible { px[3] as f32 / 255.0 } else { 1.0 };
                px[..3].iter_mut().for_each(|c| *c = (*c as f32 * alpha).round() as u8);
                let a = px[0].max(px[1]).max(px[2]);
                let scale = if a > 0 { 255.0 / a as f32 } else { 0.0 };
                for c in &mut px[..3] {
                    *c = (*c as f32 * scale).round().min(255.0) as u8;
                }
                px[3] = a;
            }
            name.push_str("_add");
        }
        TextureOp::Mul => {
            for px in rgba.chunks_exact_mut(4) {
                let lum = 0.299 * px[0] as f32 + 0.587 * px[1] as f32 + 0.114 * px[2] as f32;
                px[3] = 255 - lum.round().min(255.0) as u8;
                px[0] = 0;
                px[1] = 0;
                px[2] = 0;
            }
            name.push_str("_mul");
        }
    }
    let translucent = count_translucent(&rgba);
    let is_map = !matches!(overlay, TextureOp::None | TextureOp::Double | TextureOp::Add | TextureOp::Mul);
    let alpha = !is_map && (overlay.is_overlay() || translucent >= ((w * h) as f64 * 0.005).ceil().max(1.0) as usize);
    let png = encode_png(w, h, &rgba, true, alpha)?;
    Some(TextureData { name, png, alpha })
}

const MAIN_TEXTURES: [&str; 8] = ["_MainTex", "_BaseMap", "_BaseColorMap", "_BaseTex", "_Albedo", "_AlbedoMap", "_DiffuseTex", "_Diffuse"];

const EYE_LAYERS: [&str; 4] = ["white", "iris", "pupil", "highlight"];

fn eye_layer_props<'a>(tex_envs: &[(&'a str, &UnityValue)], floats: &HashMap<&str, f32>, valid: impl Fn(&str) -> bool) -> Vec<&'a str> {
    let disabled = |word: &str| {
        let names = [format!("_is{}enable", word), format!("_{}enable", word), format!("_use{}", word)];
        floats.iter().any(|(k, v)| *v == 0.0 && names.contains(&k.to_lowercase()))
    };
    let mut slots: [Option<&str>; 4] = [None; 4];
    for (name, _) in tex_envs {
        let lower = name.to_lowercase();
        if lower.contains("backup") || lower.contains("mask") {
            continue;
        }
        let Some(rank) = EYE_LAYERS.iter().position(|w| lower.contains(w)) else { continue };
        let word = EYE_LAYERS[rank];
        if slots[rank].is_some() || ((word == "white" || word == "highlight") && !lower.contains("eye")) || disabled(word) || !valid(name) {
            continue;
        }
        slots[rank] = Some(name);
    }
    slots.into_iter().flatten().collect()
}

impl MaterialInfo {
    fn texture_key(&self) -> Option<(Vec<Key>, TextureOp)> {
        let keys = if self.layers.is_empty() { vec![self.texture.clone()?] } else { self.layers.clone() };
        Some((keys, self.overlay))
    }

    fn texture_keys(&self) -> impl Iterator<Item = (Vec<Key>, TextureOp)> {
        let map = |map: &Option<MaterialMap>| map.as_ref().map(MaterialMap::texture_key);
        [self.texture_key(), map(&self.normal), map(&self.occlusion), map(&self.emission), map(&self.metallic)].into_iter().flatten()
    }
}

struct MaterialMap {
    texture: Key,
    base: Option<Key>,
    op: TextureOp,
    strength: f32,
}

impl MaterialMap {
    fn texture_key(&self) -> (Vec<Key>, TextureOp) {
        (std::iter::once(&self.texture).chain(&self.base).cloned().collect(), self.op)
    }
}

struct MaterialInfo {
    name: String,
    texture: Option<Key>,
    layers: Vec<Key>,
    scale: [f32; 2],
    offset: [f32; 2],
    color: [f32; 4],
    transparent: Option<bool>,
    overlay: TextureOp,
    decal: bool,
    soft: bool,
    normal: Option<MaterialMap>,
    occlusion: Option<MaterialMap>,
    emission: Option<MaterialMap>,
    emissive_factor: [f32; 3],
    only_glows: bool,
    metallic: Option<MaterialMap>,
}

const NORMAL_TEXTURES: [&str; 4] = ["_BumpMap", "_NormalMap", "_NormalTex", "_BumpTex"];

const NORMAL_SCALES: [&str; 2] = ["_BumpScale", "_NormalScale"];

const TRANSPARENT_RENDER_TYPES: [&str; 4] = ["transparent", "transparentcutout", "fade", "grasstransparentcutout"];

fn shader_queue(value: &str) -> Option<i64> {
    let value = value.trim();
    let split = value.find(|c: char| !c.is_ascii_alphabetic()).unwrap_or(value.len());
    let (name, rest) = value.split_at(split);
    let rest: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
    if name.is_empty() && rest.is_empty() {
        return None;
    }
    let offset = if rest.is_empty() { 0 } else { rest.parse::<i64>().ok()? };
    let base = match name.to_ascii_lowercase().as_str() {
        "" => 0,
        "background" => 1000,
        "geometry" => 2000,
        "alphatest" => 2450,
        "geometrylast" => 2500,
        "transparent" => 3000,
        "overlay" => 4000,
        _ => return None,
    };
    Some(base + offset)
}

fn chosen_pass<'a>(shader: &'a Value, floats: &HashMap<&str, f32>) -> Option<&'a Value> {
    shader["passes"].as_array()?.iter().find(|pass| pass["dstBlend"]["name"].as_str().is_some_and(|name| floats.contains_key(name)))
}

fn blends_softly(shader: &Value, floats: &HashMap<&str, f32>) -> bool {
    let Some(pass) = chosen_pass(shader, floats).filter(|_| shader["flatAlpha"] != true) else { return false };
    let state = |s: &Value| s["name"].as_str().and_then(|name| floats.get(name)).map(|v| *v as f64).or_else(|| s["val"].as_f64());
    state(&pass["srcBlend"]) == Some(5.0) && state(&pass["dstBlend"]) == Some(10.0)
}

fn shader_transparent(shader: &Value, floats: &HashMap<&str, f32>, explicit_queue: bool) -> Option<bool> {
    let render_type = shader["tags"]["rendertype"].as_str().unwrap_or("").to_lowercase();
    if TRANSPARENT_RENDER_TYPES.contains(&render_type.as_str()) {
        return Some(true);
    }
    if !explicit_queue && shader["tags"]["queue"].as_str().and_then(shader_queue).is_some_and(|q| q >= 2450) {
        return Some(true);
    }
    let all = shader["passes"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let state = |s: &Value| -> Option<f64> {
        let name = s["name"].as_str().unwrap_or("");
        let from_material = if name.is_empty() || name == "<noninit>" { None } else { floats.get(name).map(|v| *v as f64) };
        from_material.or_else(|| s["val"].as_f64())
    };
    let chosen = chosen_pass(shader, floats).filter(|pass| explicit_queue || state(&pass["dstBlend"]) != Some(0.0));
    let passes = chosen.map_or(all, std::slice::from_ref);
    if shader["flatAlpha"] == true {
        return Some(false);
    }
    if passes.iter().any(|p| state(&p["dstBlend"]).is_some_and(|d| d != 0.0)) {
        return Some(true);
    }
    if render_type == "opaque" && !passes.is_empty() {
        return Some(shader["cutsOut"] == true || (shader["discards"] == true && blends_without_depth(floats)));
    }
    None
}

fn blends_without_depth(floats: &HashMap<&str, f32>) -> bool {
    floats.get("_DstBlend").is_some_and(|&d| d != 0.0) && floats.get("_ZWrite") == Some(&0.0)
}

fn material_render_type(val: &UnityValue) -> String {
    let tags = val.get("stringTagMap");
    match tags {
        Some(m @ UnityValue::Map(_)) => m.get("RenderType").and_then(|v| v.as_str()).map(str::to_string),
        _ => pairs(tags).into_iter().find(|(k, _)| *k == "RenderType").and_then(|(_, v)| v.as_str().map(str::to_string)),
    }
    .unwrap_or_default()
    .to_lowercase()
}

fn material_queue(val: &UnityValue) -> i64 {
    val.get("m_CustomRenderQueue").and_then(|q| q.as_i64()).unwrap_or(-1)
}

fn material_keywords(val: &UnityValue) -> Vec<String> {
    let mut keywords: Vec<String> = array(val.get("m_ValidKeywords")).iter().filter_map(|k| k.as_str().map(str::to_string)).collect();
    if let Some(k) = val.get("m_ShaderKeywords").and_then(|k| k.as_str()) {
        keywords.extend(k.split_whitespace().map(str::to_string));
    }
    keywords
}

fn material_marked_transparent(val: &UnityValue) -> bool {
    const KEYWORDS: [&str; 4] = ["_ALPHATEST_ON", "_ALPHABLEND_ON", "_ALPHAPREMULTIPLY_ON", "_SURFACE_TYPE_TRANSPARENT"];
    let keywords = material_keywords(val);
    let queue = material_queue(val);
    keywords.iter().any(|k| KEYWORDS.contains(&k.as_str())) || TRANSPARENT_RENDER_TYPES.contains(&material_render_type(val).as_str()) || (queue != -1 && queue >= 2450)
}

fn material_transparent(val: &UnityValue, floats: &HashMap<&str, f32>, shader: Option<&Value>) -> Option<bool> {
    if material_marked_transparent(val) {
        return Some(true);
    }
    let render_type = material_render_type(val);
    let queue = material_queue(val);
    if let Some(result) = shader.and_then(|s| shader_transparent(s, floats, queue != -1)) {
        return Some(result);
    }
    if blends_without_depth(floats) {
        return Some(true);
    }
    if render_type == "opaque" || queue != -1 {
        return Some(false);
    }
    None
}

fn overlay_of(src: i32, dst: i32) -> Option<TextureOp> {
    match (src, dst) {
        (1 | 5, 1) => Some(TextureOp::Add),
        (2, 0) | (0, 3) => Some(TextureOp::Mul),
        _ => None,
    }
}

fn shader_overlay(shader: &Value, floats: &HashMap<&str, f32>) -> Option<TextureOp> {
    if shader["onlyGlows"] == true {
        return None;
    }
    let state = |s: &Value| s["name"].as_str().and_then(|name| floats.get(name)).map(|v| *v as i32).or_else(|| s["val"].as_f64().map(|v| v as i32));
    let mut overlays = shader["passes"].as_array()?.iter().map(|pass| overlay_of(state(&pass["srcBlend"])?, state(&pass["dstBlend"])?));
    let first = overlays.next()??;
    overlays.all(|overlay| overlay.as_ref() == Some(&first)).then_some(first)
}

fn blend_overlay(shader: Option<&Value>, floats: &HashMap<&str, f32>) -> Option<TextureOp> {
    let saved = || overlay_of(*floats.get("_SrcBlend")? as i32, *floats.get("_DstBlend")? as i32);
    shader.and_then(|shader| shader_overlay(shader, floats)).or_else(saved)
}

fn is_decal(shader: Option<&Value>, queue: i64) -> bool {
    const LAST_SURFACE_QUEUE: i64 = 2450;
    let fixed = |s: &Value| s["val"].as_f64().filter(|_| matches!(s["name"].as_str(), Some("" | "<noninit>")));
    let draws_over = |pass: &Value| fixed(&pass["zWrite"]) == Some(0.0) && matches!((fixed(&pass["srcBlend"]), fixed(&pass["dstBlend"])), (Some(1.0 | 5.0), Some(10.0)));
    let Some(shader) = shader.filter(|_| queue == -1) else { return false };
    let is_early = shader["tags"]["queue"].as_str().and_then(shader_queue).is_some_and(|q| q < LAST_SURFACE_QUEUE);
    is_early && shader["passes"].as_array().is_some_and(|passes| !passes.is_empty() && passes.iter().all(draws_over))
}

fn material_tint(shader: Option<&Value>, has_legacy_texture: bool, is_set: impl Fn(&str) -> bool) -> Option<(String, bool)> {
    if let Some(used) = shader.and_then(|s| s["tints"].as_array()) {
        return used.iter().filter_map(|t| Some((t["name"].as_str()?.to_string(), t["hdr"].as_bool()?))).find(|(name, _)| is_set(name));
    }
    let legacy = has_legacy_texture.then_some("_Color");
    legacy.into_iter().chain(TINTS).find(|name| is_set(name)).map(|name| (name.to_string(), false))
}

fn neutral_tint(shader: Option<&Value>, name: &str) -> [f32; 3] {
    let tint = shader.and_then(|s| s["tints"].as_array()?.iter().find(|t| t["name"] == name));
    tint.map_or([1.0; 3], |t| [0, 1, 2].map(|i| t["neutral"][i].as_f64().map_or(1.0, |v| v as f32)))
}

fn tiling_of<'a>(shader: Option<&Value>, texture: &str, color: impl Fn(&str) -> Option<&'a UnityValue>) -> Option<([f32; 2], [f32; 2])> {
    let is_tiled = shader?["tiled"].as_array()?.iter().any(|name| name == texture);
    let pair = |name: &str| color(name).map(|c| [field(c, "r"), field(c, "g")]);
    is_tiled.then(|| Some((pair("_Tiling")?, pair("_Offset")?)))?
}

fn material_info(index: &Index, key: &Key, val: &UnityValue, shader: Option<&Value>, maps: bool) -> MaterialInfo {
    let props = val.get("m_SavedProperties");
    let tex_envs = pairs(props.and_then(|p| p.get("m_TexEnvs")));
    let floats: HashMap<&str, f32> = ["m_Ints", "m_Floats"]
        .iter()
        .flat_map(|field| pairs(props.and_then(|p| p.get(field))))
        .filter_map(|(k, v)| Some((k, num(Some(v))?)))
        .collect();
    let colors: HashMap<&str, &UnityValue> = pairs(props.and_then(|p| p.get("m_Colors"))).into_iter().collect();
    let resolve_tex = |name: &str| -> Option<(Key, &UnityValue)> {
        let (_, env) = tex_envs.iter().find(|(k, _)| *k == name)?;
        let tex = index.resolve(key, env.get("m_Texture"))?;
        (index.classes.get(&tex) == Some(&CLASS_TEXTURE2D)).then_some((tex, *env))
    };
    let worn = floats.get("_StockingEnable").is_some_and(|on| *on > 0.5).then_some("_StockingMap");
    let named = MAIN_TEXTURES.into_iter().chain(worn).find_map(resolve_tex);
    let layer_envs: Vec<(Key, &UnityValue)> = if named.is_some() {
        Vec::new()
    } else {
        eye_layer_props(&tex_envs, &floats, |n| resolve_tex(n).is_some()).into_iter().filter_map(|n| resolve_tex(n)).collect()
    };
    let layers: Vec<Key> = if layer_envs.len() > 1 { layer_envs.iter().map(|(k, _)| k.clone()).collect() } else { Vec::new() };
    let main = named.or_else(|| if layers.is_empty() { None } else { layer_envs.first().cloned() }).or_else(|| {
        tex_envs.iter().find_map(|(k, _)| {
            let lower = k.to_lowercase();
            let skip = ["normal", "bump", "mask", "ramp", "matcap", "spec", "emission", "noise", "detail", "shadow", "light", "rim", "outline", "occlusion"];
            if skip.iter().any(|s| lower.contains(s)) { None } else { resolve_tex(k) }
        })
    });
    let only_glows = maps && shader.is_some_and(|s| s["onlyGlows"] == true);
    let main_name = main.as_ref().and_then(|(_, env)| tex_envs.iter().find(|(_, e)| std::ptr::eq(*e, *env))).map(|(name, _)| *name);
    let tiling = main_name.and_then(|name| tiling_of(shader, name, |n| colors.get(n).copied()));
    let (texture, scale, offset) = match (main, tiling) {
        (Some((tex, _)), Some((scale, offset))) => (Some(tex), scale, offset),
        (Some((tex, env)), None) => {
            let s = env.get("m_Scale");
            let o = env.get("m_Offset");
            let scale = s.map_or([1.0, 1.0], |s| [num(s.get("x")).unwrap_or(1.0), num(s.get("y")).unwrap_or(1.0)]);
            let offset = o.map_or([0.0, 0.0], |o| [field(o, "x"), field(o, "y")]);
            (Some(tex), scale, offset)
        }
        (None, _) => (None, [1.0, 1.0], [0.0, 0.0]),
    };
    let has_legacy_texture = resolve_tex("_MainTex").is_some();
    let color = material_tint(shader, has_legacy_texture, |n| colors.contains_key(n))
        .and_then(|(name, hdr)| Some((colors.get(name.as_str())?, hdr, neutral_tint(shader, &name))))
        .map(|(c, hdr, neutral)| {
            let part = |k: &str| "rgb".find(k).map_or(1.0, |i| neutral[i]);
            let ch = |k| (num(c.get(k)).unwrap_or(1.0) / part(k)).clamp(0.0, 1.0);
            let [r, g, b] = ["r", "g", "b"].map(|k| if hdr { ch(k) } else { srgb_to_linear(ch(k)) });
            [r, g, b, ch("a")]
        })
        .unwrap_or([1.0; 4]);
    let name = name_of(val);
    let has_ramp = tex_envs.iter().any(|(k, env)| k.to_lowercase().contains("ramp") && index.resolve(key, env.get("m_Texture")).is_some());
    let lower = name.to_lowercase();
    let overlay = if let Some(blend) = blend_overlay(shader, &floats) {
        blend
    } else if has_ramp || !lower.contains("eye") {
        TextureOp::None
    } else if lower.ends_with("add") {
        TextureOp::Add
    } else if lower.ends_with("mul") {
        TextureOp::Mul
    } else {
        TextureOp::None
    };
    let overlay = match overlay {
        TextureOp::Add => Highlight::read(&colors, &floats).map_or(overlay, TextureOp::Highlight),
        _ => overlay,
    };
    let (scale, offset) = if matches!(overlay, TextureOp::Highlight(_)) { ([1.0; 2], [0.0; 2]) } else { (scale, offset) };
    let keywords = material_keywords(val);
    let keyword = |names: &[&str]| keywords.iter().any(|k| names.contains(&k.as_str()));
    let with_maps = maps && overlay == TextureOp::None;
    let map = |enabled: bool, names: &[&str], op: TextureOp, strength: f32| -> Option<MaterialMap> {
        let (texture, _) = (with_maps && enabled && strength != 0.0).then(|| names.iter().find_map(|n| resolve_tex(n)))??;
        Some(MaterialMap { texture, base: None, op, strength })
    };
    let float = |names: &[&str]| names.iter().find_map(|n| floats.get(n)).copied().unwrap_or(1.0);
    let color_bytes = [color[0], color[1], color[2]].map(|c| (c * 255.0).round() as u8);
    let is_lil = shader.and_then(|s| s["name"].as_str()).is_some_and(is_lil_shader);
    let lil = lil_glow(&floats, colors.get("_EmissionColor").copied(), resolve_tex("_EmissionBlendMask").is_some()).filter(|_| with_maps && is_lil);
    let glow_mask = colors.get("_DefValue").filter(|_| with_maps && shader.is_some_and(|s| s["masksGlow"] == true)).map(|value| {
        let albedo = floats.get("_EmissionAlbedoScale").copied().unwrap_or(0.0).clamp(0.0, 1.0);
        let op = TextureOp::MaskedEmission { gain: field(value, "g").to_bits(), albedo: (albedo * 255.0).round() as u8, tint: color_bytes };
        resolve_tex("_DefMap").map(|(mask, _)| MaterialMap { texture: mask, base: texture.clone().filter(|_| albedo > 0.0), op, strength: 1.0 })
    });
    let emissive_factor = match colors.get("_EmissionColor") {
        _ if matches!(glow_mask, Some(None)) => [0.0; 3],
        _ if is_lil => lil.filter(|_| resolve_tex("_EmissionMap").is_some()).map_or([0.0; 3], |(factor, _)| factor),
        Some(c) if with_maps && (only_glows || glow_mask.is_some() || keyword(&["_EMISSION"])) => ["r", "g", "b"].map(|k| field(c, k).max(0.0)),
        _ => [0.0; 3],
    };
    let smoothness = if keyword(&["_SMOOTHNESS_TEXTURE_ALBEDO_CHANNEL_A"]) { 0.0 } else { float(&["_GlossMapScale", "_Smoothness"]).clamp(0.0, 1.0) };
    MaterialInfo {
        normal: map(true, &NORMAL_TEXTURES, TextureOp::Normal, float(&NORMAL_SCALES)),
        occlusion: map(true, &["_OcclusionMap"], TextureOp::Occlusion, float(&["_OcclusionStrength"]).clamp(0.0, 1.0)),
        emission: match &texture {
            Some(texture) if only_glows && with_maps && emissive_factor != [0.0; 3] => Some(MaterialMap { texture: texture.clone(), base: None, op: TextureOp::Emission, strength: 1.0 }),
            _ if is_lil => lil.zip(resolve_tex("_EmissionMap")).map(|((_, albedo), (glow, _))| {
                let op = TextureOp::PaintedEmission { albedo: (albedo * 255.0).round() as u8, tint: color_bytes };
                MaterialMap { texture: glow, base: texture.clone().filter(|_| albedo > 0.0), op, strength: 1.0 }
            }),
            _ if glow_mask.is_some() => glow_mask.flatten().filter(|_| emissive_factor != [0.0; 3]),
            _ => map(emissive_factor != [0.0; 3], &["_EmissionMap"], TextureOp::Emission, 1.0),
        },
        emissive_factor,
        only_glows: only_glows && with_maps,
        metallic: map(
            keyword(&["_METALLICGLOSSMAP", "_METALLICSPECGLOSSMAP"]),
            &["_MetallicGlossMap"],
            TextureOp::MetallicRoughness { smoothness: (smoothness * 255.0).round() as u8 },
            1.0,
        ),
        transparent: material_transparent(val, &floats, shader),
        name,
        texture,
        layers,
        scale,
        offset,
        color,
        overlay: if overlay == TextureOp::None && shader.is_some_and(|s| s["doublesBase"] == true) { TextureOp::Double } else { overlay },
        decal: is_decal(shader, material_queue(val)),
        soft: shader.is_some_and(|s| blends_softly(s, &floats)),
    }
}

struct TransformInfo {
    pos: [f32; 3],
    rot: [f32; 4],
    scale: [f32; 3],
    father: Option<Key>,
    children: Vec<Key>,
    go: Option<Key>,
}

type Trs = ([f32; 3], [f32; 4], [f32; 3]);

fn quat_mul(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

fn quat_inv(q: [f32; 4]) -> [f32; 4] {
    let n = q.iter().map(|c| c * c).sum::<f32>().max(f32::EPSILON);
    [-q[0] / n, -q[1] / n, -q[2] / n, q[3] / n]
}

fn quat_rotate(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    let p = quat_mul(quat_mul(q, [v[0], v[1], v[2], 0.0]), quat_inv(q));
    [p[0], p[1], p[2]]
}

fn rest_world(transforms: &HashMap<Key, TransformInfo>, key: &Key) -> Trs {
    let mut chain = Vec::new();
    let mut cur = Some(key);
    while let Some(k) = cur.filter(|_| chain.len() < 256) {
        let Some(t) = transforms.get(k) else { break };
        chain.push(t);
        cur = t.father.as_ref();
    }
    chain.iter().rev().fold(([0.0; 3], [0.0, 0.0, 0.0, 1.0], [1.0; 3]), |(pp, pr, ps), t| {
        let scaled = [ps[0] * t.pos[0], ps[1] * t.pos[1], ps[2] * t.pos[2]];
        let d = quat_rotate(pr, scaled);
        ([pp[0] + d[0], pp[1] + d[1], pp[2] + d[2]], quat_mul(pr, t.rot), [ps[0] * t.scale[0], ps[1] * t.scale[1], ps[2] * t.scale[2]])
    })
}

fn is_at_origin(pos: [f32; 3]) -> bool {
    pos.iter().all(|c| c.abs() < 1e-3)
}

fn relative_trs(parent: &Trs, child: &Trs) -> Trs {
    let inv = quat_inv(parent.1);
    let d = quat_rotate(inv, [child.0[0] - parent.0[0], child.0[1] - parent.0[1], child.0[2] - parent.0[2]]);
    let div = |a: f32, b: f32| if b.abs() > f32::EPSILON { a / b } else { a };
    (
        [div(d[0], parent.2[0]), div(d[1], parent.2[1]), div(d[2], parent.2[2])],
        quat_mul(inv, child.1),
        [div(child.2[0], parent.2[0]), div(child.2[1], parent.2[1]), div(child.2[2], parent.2[2])],
    )
}

#[derive(Clone)]
struct Renderer {
    id: Key,
    go: Key,
    mesh: Key,
    materials: Vec<Option<Key>>,
    bones: Vec<Option<Key>>,
    skinned: bool,
    custom: Option<Box<CustomSkin>>,
}

impl Renderer {
    fn mesh_key(&self) -> &Key {
        if self.custom.is_some() { &self.go } else { &self.mesh }
    }
}

struct Posed<'a> {
    pose: &'a UnityPose,
    clip: Option<&'a Clip>,
    files: Vec<[String; 2]>,
}

fn convert_bind_pose(m: &[f32]) -> [f32; 16] {
    std::array::from_fn(|i| if (i / 4 == 0) != (i % 4 == 0) { -m[i] } else { m[i] })
}

fn apply_nodes(transforms: &mut HashMap<Key, TransformInfo>, nodes: &[PoseNode], keys: &[Key]) {
    let listed: HashSet<&Key> = keys.iter().collect();
    transforms.retain(|k, _| listed.contains(k));
    for (node, key) in nodes.iter().zip(keys) {
        let t = transforms.get_mut(key).unwrap();
        t.father = node.parent.map(|p| keys[p].clone());
        (t.pos, t.rot, t.scale) = (node.translation, node.rotation, node.scale);
        t.children.clear();
    }
    for (node, key) in nodes.iter().zip(keys) {
        if let Some(parent) = node.parent {
            transforms.get_mut(&keys[parent]).unwrap().children.push(key.clone());
        }
    }
}

fn selected_triangles(submeshes: &[Vec<u32>], runs: &[[u32; 3]]) -> Vec<Vec<u32>> {
    let mut out = vec![Vec::new(); submeshes.len()];
    for &[submesh, first, count] in runs {
        let Some(indices) = submeshes.get(submesh as usize) else { continue };
        let start = (first as usize * 3).min(indices.len());
        let end = (start + count as usize * 3).min(indices.len());
        out[submesh as usize].extend_from_slice(&indices[start..end]);
    }
    out
}

pub fn build_glb_from_paths(paths: &[std::path::PathBuf], parts: &[bool], maps: bool) -> Result<Vec<u8>, String> {
    build_glb_from(open_managers(paths, parts), parts, maps, None)
}

fn pose_names(path: &std::path::Path) -> [String; 2] {
    [path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), path.to_string_lossy().replace('\\', "/")]
}

pub fn build_posed_glb(paths: &[std::path::PathBuf], maps: bool, pose: &UnityPose, clip: Option<&Clip>) -> Result<Vec<u8>, String> {
    let files = paths.iter().map(|p| pose_names(p)).collect();
    build_glb_from(open_managers(paths, &[]), &[], maps, Some(&Posed { pose, clip, files }))
}

fn open_managers(paths: &[std::path::PathBuf], parts: &[bool]) -> Vec<Option<AssetManager>> {
    super::sources::open_sources(
        paths,
        parts,
        |p| std::panic::catch_unwind(|| AssetManager::open_path(p).ok()).ok().flatten(),
        Option::as_ref,
        |p, targets| std::panic::catch_unwind(|| AssetManager::open_reachable(p, targets).ok()).ok().flatten(),
    )
}

struct Scene {
    index: Index,
    game_objects: HashMap<Key, UnityValue>,
    transforms: HashMap<Key, TransformInfo>,
    transform_by_go: HashMap<Key, Key>,
    root_source: Option<usize>,
    part_sources: HashSet<usize>,
}

impl Scene {
    fn open(managers: Vec<Option<AssetManager>>, parts: &[bool], posed: Option<&Posed>) -> Result<(Self, Vec<Key>, HashMap<Key, usize>), String> {
        let root_source = managers.first().is_some_and(Option::is_some).then_some(0);
        let mut part_sources = HashSet::new();
        let mut loaded = Vec::new();
        let mut source_by_file: HashMap<&str, usize> = HashMap::new();
        for (i, m) in managers.into_iter().enumerate() {
            let Some(m) = m else { continue };
            if parts.get(i).copied().unwrap_or(false) {
                part_sources.insert(loaded.len());
            }
            for file in posed.and_then(|p| p.files.get(i)).into_iter().flatten() {
                source_by_file.entry(file).or_insert(loaded.len());
            }
            loaded.push(m);
        }
        let index = Index::new(loaded);
        let game_objects = index.read_all(&[CLASS_GAME_OBJECT]);
        let mut transforms = read_transforms(&index);
        if let (Some(host), false) = (root_source, part_sources.is_empty()) {
            attach_parts(&index, &game_objects, &mut transforms, host, &part_sources);
        }
        let (node_keys, posed_parts) = match posed {
            Some(posed) => apply_pose(&index, &source_by_file, posed.pose, &mut transforms)?,
            None => Default::default(),
        };
        let transform_by_go: HashMap<Key, Key> = transforms.iter().filter_map(|(k, t)| Some((t.go.clone()?, k.clone()))).collect();
        Ok((Self { index, game_objects, transforms, transform_by_go, root_source, part_sources }, node_keys, posed_parts))
    }

    fn name_of_go(&self, go: &Key) -> String {
        self.game_objects.get(go).map(name_of).unwrap_or_default()
    }

    fn name_of_transform(&self, t: &TransformInfo) -> String {
        t.go.as_ref().map(|go| self.name_of_go(go)).unwrap_or_default()
    }

    fn go_active(&self, go: &Key) -> bool {
        let mut cur = Some(go.clone());
        while let Some(g) = cur {
            if !truthy(self.game_objects.get(&g).and_then(|v| v.get("m_IsActive")), true) {
                return false;
            }
            cur = self.transform_by_go.get(&g).and_then(|t| self.transforms[t].father.clone()).and_then(|f| self.transforms[&f].go.clone());
        }
        true
    }

    fn path_of(&self, bone: &Key) -> Vec<String> {
        let mut names = Vec::new();
        let mut seen = HashSet::new();
        let mut cur = Some(bone.clone());
        while let Some(k) = cur.filter(|k| seen.insert(k.clone())) {
            let Some(t) = self.transforms.get(&k) else { break };
            names.push(self.name_of_transform(t));
            cur = t.father.clone();
        }
        names.reverse();
        names
    }

    fn bones_in(&self, owner: &Key, bones: Option<&UnityValue>) -> Vec<Option<Key>> {
        array(bones).iter().map(|b| self.index.resolve(owner, Some(b)).filter(|b| self.transforms.contains_key(b))).collect()
    }

    fn materials_in(&self, owner: &Key, materials: Option<&UnityValue>) -> Vec<Option<Key>> {
        array(materials).iter().map(|m| self.index.resolve(owner, Some(m))).collect()
    }

    fn root_of_go(&self, go: &Key) -> Option<Key> {
        let mut cur = self.transform_by_go.get(go)?.clone();
        let mut seen = HashSet::new();
        while let Some(f) = self.transforms[&cur].father.clone() {
            if !seen.insert(cur.clone()) {
                break;
            }
            cur = f;
        }
        Some(cur)
    }

    fn root_of(&self, transform: &Key) -> Key {
        let mut cur = transform.clone();
        while let Some(f) = self.transforms[&cur].father.clone() {
            cur = f;
        }
        cur
    }
}

fn read_transforms(index: &Index) -> HashMap<Key, TransformInfo> {
    let transform_vals = index.read_all(&[CLASS_TRANSFORM, CLASS_RECT_TRANSFORM]);
    let mut transforms: HashMap<Key, TransformInfo> = transform_vals
        .iter()
        .map(|(k, v)| {
            let r = v.get("m_LocalRotation");
            let rot = r.map_or([0.0, 0.0, 0.0, 1.0], |r| [field(r, "x"), field(r, "y"), field(r, "z"), num(r.get("w")).unwrap_or(1.0)]);
            let info = TransformInfo {
                pos: vec3(v.get("m_LocalPosition"), [0.0; 3]),
                rot,
                scale: vec3(v.get("m_LocalScale"), [1.0; 3]),
                father: index.resolve(k, v.get("m_Father")),
                children: array(v.get("m_Children")).iter().filter_map(|c| index.resolve(k, Some(c))).collect(),
                go: index.resolve(k, v.get("m_GameObject")),
            };
            (k.clone(), info)
        })
        .collect();
    let missing: Vec<Key> = transforms.iter().filter(|(_, t)| t.father.as_ref().is_some_and(|f| !transform_vals.contains_key(f))).map(|(k, _)| k.clone()).collect();
    for k in missing {
        transforms.get_mut(&k).unwrap().father = None;
    }
    transforms
}

fn attach_parts(index: &Index, game_objects: &HashMap<Key, UnityValue>, transforms: &mut HashMap<Key, TransformInfo>, host: usize, part_sources: &HashSet<usize>) {
    let source_of = |k: &Key| index.assets.get(&k.0).map(|(si, _)| *si);
    let transform_name = |t: &TransformInfo| t.go.as_ref().and_then(|g| game_objects.get(g)).map(name_of).unwrap_or_default();
    let mut keys: Vec<&Key> = transforms.keys().collect();
    keys.sort();
    let mut host_bones: HashMap<String, Key> = HashMap::new();
    for k in keys {
        if source_of(k) == Some(host) {
            host_bones.entry(transform_name(&transforms[k])).or_insert_with(|| k.clone());
        }
    }
    let mut moves: Vec<(Key, Key, Key)> = transforms
        .iter()
        .filter(|(k, _)| source_of(k).is_some_and(|s| part_sources.contains(&s)))
        .filter_map(|(k, t)| {
            let father = t.father.clone()?;
            if transforms[&father].father.is_some() {
                return None;
            }
            let name = transform_name(t);
            let target = name.match_indices('_').rev().find_map(|(cut, _)| (cut > 0).then(|| host_bones.get(&name[..cut])).flatten())?;
            Some((k.clone(), father, target.clone()))
        })
        .collect();
    moves.sort_by(|a, b| a.0.cmp(&b.0));
    let attached: HashSet<usize> = moves.iter().filter_map(|(k, _, _)| source_of(k)).collect();
    let model_file_gos: HashSet<Key> = part_sources
        .iter()
        .chain([&host])
        .flat_map(|&si| model_file_game_objects(&index.sources[si]))
        .map(|(asset, id)| (base_name(&asset), id))
        .collect();
    let top_of = |k: &Key| -> Key {
        let mut cur = k;
        for _ in 0..256 {
            match transforms[cur].father.as_ref() {
                Some(f) if f != cur => cur = f,
                _ => break,
            }
        }
        cur.clone()
    };
    let in_model_file = |k: &Key| transforms[&top_of(k)].go.as_ref().is_some_and(|g| model_file_gos.contains(g));
    let mut sorted: Vec<&Key> = transforms.keys().filter(|k| source_of(k) == Some(host) && !in_model_file(k)).collect();
    sorted.sort();
    let mut rigs: BTreeMap<Key, HashMap<String, Key>> = BTreeMap::new();
    for k in sorted {
        rigs.entry(top_of(k)).or_default().entry(transform_name(&transforms[k])).or_insert_with(|| k.clone());
    }
    let mut rigs: Vec<(String, HashMap<String, Key>)> = rigs.into_iter().map(|(root, bones)| (transform_name(&transforms[&root]), bones)).collect();
    rigs.sort_by(|a, b| crate::catalog::natural_cmp(&a.0, &b.0));
    let prefix_of = |name: &str| name.rsplit_once('_').map(|(prefix, _)| prefix.to_lowercase());
    let merge_target = |k: &Key| -> Option<&Key> {
        let name = transform_name(&transforms[k]);
        if rigs.is_empty() {
            return host_bones.get(&name);
        }
        let prefix = prefix_of(&transform_name(&transforms[&top_of(k)]));
        let own = rigs.iter().filter(|(root, _)| prefix.is_some() && prefix_of(root) == prefix);
        own.chain(&rigs).find_map(|(_, bones)| bones.get(&name))
    };
    let mut merges: Vec<(Key, Key, Key, Trs)> = transforms
        .iter()
        .filter(|(k, _)| source_of(k).is_some_and(|s| part_sources.contains(&s) && !attached.contains(&s)) && !in_model_file(k))
        .filter_map(|(k, t)| {
            let father = t.father.clone()?;
            let target = merge_target(k)?;
            let (place, own) = (rest_world(transforms, target), rest_world(transforms, k));
            let mut local = relative_trs(&place, &own);
            if is_at_origin(own.0) && !is_at_origin(place.0) {
                local.0 = [0.0; 3];
            }
            Some((k.clone(), father, target.clone(), local))
        })
        .collect();
    merges.sort_by(|a, b| a.0.cmp(&b.0));
    for (k, father, target) in moves {
        transforms.get_mut(&father).unwrap().children.retain(|c| *c != k);
        transforms.get_mut(&target).unwrap().children.push(k.clone());
        transforms.get_mut(&k).unwrap().father = Some(target);
    }
    for (k, father, target, (pos, rot, scale)) in merges {
        transforms.get_mut(&father).unwrap().children.retain(|c| *c != k);
        transforms.get_mut(&target).unwrap().children.push(k.clone());
        let t = transforms.get_mut(&k).unwrap();
        t.father = Some(target);
        (t.pos, t.rot, t.scale) = (pos, rot, scale);
    }
}

fn apply_pose(index: &Index, source_by_file: &HashMap<&str, usize>, pose: &UnityPose, transforms: &mut HashMap<Key, TransformInfo>) -> Result<(Vec<Key>, HashMap<Key, usize>), String> {
    let pose_key = |file: &str, path_id: &str, classes: &[i32]| -> Result<Key, String> {
        let unknown = || format!("not in the model files: {} {}", file, path_id);
        let id = path_id.parse::<i64>().map_err(|_| unknown())?;
        let source = &index.sources[*source_by_file.get(file).ok_or_else(unknown)?];
        let mut keys = files_by_name(source).into_iter().map(|(name, _)| (base_name(name), id));
        keys.find(|k| index.classes.get(k).is_some_and(|c| classes.contains(c))).ok_or_else(unknown)
    };
    let mut node_keys: Vec<Key> = Vec::new();
    let mut posed_parts: HashMap<Key, usize> = HashMap::new();
    for n in &pose.nodes {
        node_keys.push(pose_key(&n.file, &n.path_id, &[CLASS_TRANSFORM, CLASS_RECT_TRANSFORM])?);
    }
    let broken_skin = |s: &PoseSkin| s.bind_poses.len() != s.nodes.len() * 16 || s.nodes.iter().any(|&n| n >= node_keys.len());
    if pose.nodes.iter().any(|n| n.parent.is_some_and(|p| p >= node_keys.len())) || pose.parts.iter().filter_map(|p| p.skin.as_ref()).any(broken_skin) {
        return Err("broken pose".into());
    }
    if node_keys.iter().any(|k| !transforms.contains_key(k)) || node_keys.iter().collect::<HashSet<_>>().len() != node_keys.len() {
        return Err("pose nodes do not match the model files".into());
    }
    for (i, p) in pose.parts.iter().enumerate() {
        posed_parts.insert(pose_key(&p.file, &p.path_id, &[CLASS_MESH_RENDERER, CLASS_SKINNED_MESH_RENDERER, 114])?, i);
    }
    apply_nodes(transforms, &pose.nodes, &node_keys);
    Ok((node_keys, posed_parts))
}

#[derive(Default)]
struct FoundRenderers {
    shown: Vec<(Renderer, bool)>,
    wanted: Vec<Renderer>,
    meshless: Vec<Key>,
    prefab_parts: Vec<(Key, Key, bool)>,
    unset_meshes: HashMap<Key, (Key, Vec<u32>)>,
    lod0: HashSet<Key>,
}

impl FoundRenderers {
    fn add(&mut self, renderer: Renderer, active: bool, hidden: bool, is_wanted: bool) {
        if is_wanted {
            self.wanted.push(renderer.clone());
        }
        if !hidden {
            self.shown.push((renderer, active));
        }
    }
}

fn read_lods(index: &Index) -> (HashSet<Key>, HashSet<Key>) {
    let mut lower_lods = HashSet::new();
    let mut lod0 = HashSet::new();
    for (k, v) in &index.read_all(&[CLASS_LOD_GROUP]) {
        for (level, lod) in array(v.get("m_LODs")).iter().enumerate() {
            for entry in array(lod.get("renderers")) {
                if let Some(r) = index.resolve(k, entry.get("renderer")) {
                    if level == 0 { lod0.insert(r) } else { lower_lods.insert(r) };
                }
            }
        }
    }
    (lod0, lower_lods)
}

fn default_parts(scene: &Scene, renderer_vals: &HashMap<Key, UnityValue>) -> HashSet<Key> {
    let mut siblings: BTreeMap<Key, BTreeSet<Key>> = BTreeMap::new();
    for (k, v) in renderer_vals {
        let Some(go) = scene.index.resolve(k, v.get("m_GameObject")).filter(|_| truthy(v.get("m_Enabled"), true)) else { continue };
        let Some(father) = scene.transform_by_go.get(&go).and_then(|t| scene.transforms[t].father.clone()) else { continue };
        if scene.transforms[&father].go.as_ref().is_some_and(|go| scene.go_active(go)) {
            siblings.entry(father).or_default().insert(go);
        }
    }
    let chosen = |group: BTreeSet<Key>| {
        let ids: Vec<Key> = group.into_iter().collect();
        let parts: Vec<(String, bool)> = ids.iter().map(|go| (scene.name_of_go(go), scene.go_active(go))).collect();
        hidden_default_parts(&parts).into_iter().map(|i| ids[i].clone()).collect::<Vec<_>>()
    };
    siblings.into_values().flat_map(chosen).collect()
}

fn find_renderers(scene: &Scene, posed_parts: &HashMap<Key, usize>) -> FoundRenderers {
    let index = &scene.index;
    let renderer_vals = index.read_all(&[CLASS_MESH_RENDERER, CLASS_SKINNED_MESH_RENDERER]);
    let mesh_of_go: HashMap<Key, Key> = index
        .read_all(&[CLASS_MESH_FILTER])
        .iter()
        .filter_map(|(k, v)| Some((index.resolve(k, v.get("m_GameObject"))?, index.resolve(k, v.get("m_Mesh"))?)))
        .collect();
    let (lod0, lower_lods) = read_lods(index);
    let default_parts = default_parts(scene, &renderer_vals);
    let unset_meshes = find_unset_meshes(index, &renderer_vals, &scene.game_objects, |k, v, hashes| bones_in_mesh_order(&scene.bones_in(k, v.get("m_Bones")), hashes, |b| scene.path_of(b)).is_some());
    let looks = if unset_meshes.is_empty() {
        HashMap::new()
    } else {
        mesh_looks(renderer_vals.iter().filter_map(|(k, v)| Some((index.resolve(k, v.get("m_Mesh"))?, scene.materials_in(k, v.get("m_Materials"))))))
    };
    let mut has_enabled: HashMap<&str, bool> = HashMap::new();
    for (k, v) in &renderer_vals {
        *has_enabled.entry(k.0.as_str()).or_default() |= truthy(v.get("m_Enabled"), true);
    }
    let mut found = FoundRenderers::default();
    for (k, v) in &renderer_vals {
        let enabled = truthy(v.get("m_Enabled"), true) || !has_enabled[k.0.as_str()];
        let hidden = !enabled || (lower_lods.contains(k) && !lod0.contains(k));
        let Some(go) = index.resolve(k, v.get("m_GameObject")) else { continue };
        if !scene.transform_by_go.contains_key(&go) {
            continue;
        }
        let skinned = index.classes.get(k) == Some(&CLASS_SKINNED_MESH_RENDERER);
        let mesh = if skinned { index.resolve(k, v.get("m_Mesh")).or_else(|| unset_meshes.get(k).map(|(mesh, _)| mesh.clone())) } else { mesh_of_go.get(&go).cloned() };
        let Some(mesh) = mesh.filter(|m| index.classes.get(m) == Some(&CLASS_MESH)) else {
            if !hidden {
                found.meshless.push(go);
            }
            continue;
        };
        found.prefab_parts.push((go.clone(), mesh.clone(), skinned));
        if hidden && !posed_parts.contains_key(k) {
            continue;
        }
        let mut materials = scene.materials_in(k, v.get("m_Materials"));
        if unset_meshes.contains_key(k)
            && materials.iter().all(Option::is_none)
            && let Some(Some(look)) = looks.get(&mesh)
        {
            materials.clone_from(look);
        }
        let mut bones = if skinned { scene.bones_in(k, v.get("m_Bones")) } else { Vec::new() };
        if let Some(ordered) = unset_meshes.get(k).and_then(|(_, hashes)| bones_in_mesh_order(&bones, hashes, |b| scene.path_of(b))) {
            bones = ordered;
        }
        let active = scene.go_active(&go) || default_parts.contains(&go);
        let renderer = Renderer { id: k.clone(), go, mesh, materials, bones, skinned, custom: None };
        found.add(renderer, active, hidden, posed_parts.contains_key(k));
    }
    find_custom_skins(scene, posed_parts, &mut found);
    FoundRenderers { unset_meshes, lod0, ..found }
}

fn find_custom_skins(scene: &Scene, posed_parts: &HashMap<Key, usize>, found: &mut FoundRenderers) {
    let index = &scene.index;
    for k in index.custom_skin_keys() {
        let Some(v) = index.read(&k) else { continue };
        let Some(skin) = custom_skin_component(&v) else { continue };
        let Some(go) = index.resolve(&k, v.get("m_GameObject")).filter(|g| scene.transform_by_go.contains_key(g)) else { continue };
        let Some(mesh) = index.resolve(&k, v.get("mesh")).filter(|m| index.classes.get(m) == Some(&CLASS_MESH)) else { continue };
        found.prefab_parts.push((go.clone(), mesh.clone(), true));
        let hidden = !truthy(v.get("m_Enabled"), true);
        if hidden && !posed_parts.contains_key(&k) {
            continue;
        }
        let materials = scene.materials_in(&k, v.get("sharedMaterials"));
        let bones = scene.bones_in(&k, v.get("bones"));
        let active = scene.go_active(&go);
        let renderer = Renderer { id: k.clone(), go, mesh, materials, bones, skinned: true, custom: Some(Box::new(skin)) };
        found.add(renderer, active, hidden, posed_parts.contains_key(&k));
    }
}

fn keep_finest_lods(scene: &Scene, lod0: &HashSet<Key>, renderers: &mut Vec<Renderer>) {
    let lod_rank = |r: &Renderer| -> Option<((Option<Key>, String), u32)> {
        if lod0.contains(&r.id) {
            return None;
        }
        let name = scene.game_objects.get(&r.go).map(name_of)?.to_lowercase();
        let pos = name.rfind("_lod")?;
        let rest = &name[pos + 4..];
        let (rest, ending) = rest.find('_').map_or((rest, ""), |at| rest.split_at(at));
        let (m, digits) = rest.strip_prefix('m').map_or((0, rest), |d| (1000, d));
        if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let father = scene.transforms[&scene.transform_by_go[&r.go]].father.clone();
        Some(((father, format!("{}/{ending}", &name[..pos])), m + digits.parse::<u32>().ok()?))
    };
    let mut best: HashMap<(Option<Key>, String), u32> = HashMap::new();
    let mut counts: HashMap<(Option<Key>, String), usize> = HashMap::new();
    for r in renderers.iter() {
        if let Some((group, rank)) = lod_rank(r) {
            let e = best.entry(group.clone()).or_insert(rank);
            *e = (*e).min(rank);
            *counts.entry(group).or_default() += 1;
        }
    }
    renderers.retain(|r| match lod_rank(r) {
        Some((group, rank)) => counts[&group] < 2 || best[&group] == rank,
        None => true,
    });
}

fn drop_other_prefabs(scene: &Scene, found: &FoundRenderers, root_source: usize, renderers: &mut Vec<Renderer>) {
    let Scene { index, part_sources, .. } = scene;
    let in_root = |k: &Key| index.assets.get(&k.0.to_lowercase()).is_some_and(|(si, _)| *si == root_source || part_sources.contains(si));
    let go_name = |go: &Key| scene.name_of_go(go).to_lowercase();
    let mut groups: HashMap<Key, Vec<usize>> = HashMap::new();
    for (i, r) in renderers.iter().enumerate() {
        if let Some(root) = scene.root_of_go(&r.go) {
            groups.entry(root).or_default().push(i);
        }
    }
    let meshless_names: HashSet<String> = found.meshless.iter().filter(|go| in_root(go)).map(go_name).collect();
    let root_names: HashSet<String> =
        groups.iter().filter(|(root, _)| in_root(root)).flat_map(|(_, rs)| rs.iter().map(|&i| go_name(&renderers[i].go))).collect();
    let root_meshes: HashSet<&Key> = groups.iter().filter(|(root, _)| in_root(root)).flat_map(|(_, rs)| rs.iter().map(|&i| &renderers[i].mesh)).collect();
    if root_names.is_empty() {
        return;
    }
    let main: HashSet<usize> = part_sources.iter().copied().chain([root_source]).collect();
    let referenced: Option<HashSet<Key>> = referenced_game_objects(&index.sources.iter().collect::<Vec<_>>(), &main)
        .map(|found| found.into_iter().filter_map(|o| scene.root_of_go(&(o.asset, o.path_id))).collect());
    let is_unrelated = |root: &Key, rs: &[usize]| {
        referenced.as_ref().is_some_and(|r| !r.contains(root)) && !rs.iter().any(|&i| meshless_names.contains(&go_name(&renderers[i].go)))
    };
    let model_files: HashSet<Key> = main
        .iter()
        .flat_map(|&si| model_file_game_objects(&index.sources[si]))
        .filter_map(|(asset, id)| scene.root_of_go(&(base_name(&asset), id)))
        .collect();
    let mut prefabs: BTreeMap<Key, Prefab<Key>> = BTreeMap::new();
    for (go, mesh, skinned) in &found.prefab_parts {
        let Some(root) = scene.root_of_go(go).filter(|root| in_root(root) && groups.contains_key(root)) else { continue };
        let prefab = prefabs.entry(root).or_insert_with_key(|root| Prefab {
            name: scene.transforms[root].go.as_ref().map(go_name).unwrap_or_default(),
            parts: Vec::new(),
            skinned: false,
            model_file: model_files.contains(root),
        });
        prefab.parts.push((go_name(go), mesh.clone()));
        prefab.skinned |= skinned;
    }
    let mut sources: Vec<usize> = main.iter().copied().collect();
    sources.sort_by_key(|&si| (si != root_source, si));
    let listed: Vec<Key> = sources
        .into_iter()
        .flat_map(|si| bundle_game_objects(&index.sources[si]))
        .filter_map(|(asset, id)| scene.root_of_go(&(base_name(&asset), id)))
        .collect();
    let mut prefabs: Vec<(Key, Prefab<Key>)> = prefabs.into_iter().collect();
    prefabs.sort_by_key(|(root, _)| listed.iter().position(|key| key == root).unwrap_or(usize::MAX));
    let (prefab_roots, prefabs): (Vec<Key>, Vec<Prefab<Key>>) = prefabs.into_iter().unzip();
    let mut overlapping: HashSet<&Key> = overlapping_prefabs(&prefabs).into_iter().map(|i| &prefab_roots[i]).collect();
    let mut shown: Vec<usize> = (0..prefabs.len()).filter(|&i| !overlapping.contains(&prefab_roots[i])).collect();
    shown.sort_by(|&a, &b| natural_cmp(&prefabs[a].name, &prefabs[b].name).then(a.cmp(&b)));
    let drawn = |i: usize| groups[&prefab_roots[i]].iter().map(|&r| &renderers[r]);
    let has_linked = shown.iter().any(|&i| drawn(i).any(|r| found.unset_meshes.contains_key(&r.id)));
    let mut seen_looks = HashSet::new();
    for i in shown {
        let is_loose = has_linked && drawn(i).any(|r| r.skinned) && drawn(i).filter(|r| r.skinned).all(has_no_own_bones);
        let mut look: Vec<_> = drawn(i).map(|r| (go_name(&r.go), &r.mesh, &r.materials)).collect();
        look.sort();
        if is_loose || (drawn(i).any(|r| r.skinned) && !seen_looks.insert(look)) {
            overlapping.insert(&prefab_roots[i]);
        }
    }
    let drop: HashSet<usize> = groups
        .iter()
        .filter(|(root, rs)| {
            overlapping.contains(root) || !in_root(root)
                && (rs.iter().all(|&i| root_names.contains(&go_name(&renderers[i].go)))
                    || is_unrelated(root, rs)
                    || (!part_sources.is_empty() && rs.iter().all(|&i| root_meshes.contains(&renderers[i].mesh))))
        })
        .flat_map(|(_, rs)| rs.iter().copied())
        .collect();
    let mut i = 0;
    renderers.retain(|_| {
        i += 1;
        !drop.contains(&(i - 1))
    });
}

fn pose_renderers(mut renderers: Vec<Renderer>, pose: &UnityPose, node_keys: &[Key], posed_parts: &HashMap<Key, usize>) -> Result<Vec<Renderer>, String> {
    if let Some(part) = pose.parts.iter().enumerate().find(|(i, _)| !renderers.iter().any(|r| posed_parts.get(&r.id) == Some(i))).map(|(_, p)| p) {
        return Err(format!("pose part has no mesh in the model files: {} {}", part.file, part.path_id));
    }
    for r in &mut renderers {
        if let Some(skin) = posed_parts.get(&r.id).and_then(|&i| pose.parts[i].skin.as_ref()) {
            r.bones = skin.nodes.iter().map(|&n| Some(node_keys[n].clone())).collect();
        }
    }
    Ok(renderers)
}

fn shown_renderers(scene: &Scene, mut found: FoundRenderers) -> Vec<Renderer> {
    let shown = std::mem::take(&mut found.shown);
    let any_active = shown.iter().any(|(_, a)| *a);
    let mut renderers: Vec<Renderer> = shown.into_iter().filter(|(_, a)| *a || !any_active).map(|(r, _)| r).collect();
    keep_finest_lods(scene, &found.lod0, &mut renderers);
    if let Some(root_source) = scene.root_source {
        drop_other_prefabs(scene, &found, root_source, &mut renderers);
    }
    renderers
}

type TextureKey = (Vec<Key>, TextureOp);

struct ModelAssets {
    meshes: HashMap<Key, MeshData>,
    materials: HashMap<Key, MaterialInfo>,
    textures: HashMap<TextureKey, TextureData>,
}

impl ModelAssets {
    fn read(index: &Index, renderers: &[Renderer], maps: bool) -> Self {
        let mesh_keys: Vec<Key> = renderers.iter().map(|r| r.mesh.clone()).collect::<HashSet<_>>().into_iter().collect();
        let mut meshes: HashMap<Key, MeshData> = mesh_keys.into_par_iter().filter_map(|k| Some((k.clone(), decode_mesh(&index.read_mesh(&k)?, index.version(&k)?)?))).collect();
        let custom_meshes: Vec<(Key, MeshData)> = renderers
            .iter()
            .filter_map(|r| Some((r.go.clone(), apply_custom_skin(meshes.get(&r.mesh)?, r.custom.as_deref()?))))
            .collect();
        meshes.extend(custom_meshes);
        let material_keys: HashSet<Key> = renderers.iter().flat_map(|r| r.materials.iter().flatten().cloned()).collect();
        let material_vals: HashMap<Key, UnityValue> = material_keys
            .into_iter()
            .filter(|k| index.classes.get(k) == Some(&CLASS_MATERIAL))
            .filter_map(|k| Some((k.clone(), index.read(&k)?)))
            .collect();
        let shader_of = |k: &Key, v: &UnityValue| index.resolve(k, v.get("m_Shader")).filter(|s| index.classes.get(s) == Some(&CLASS_SHADER));
        let shader_keys: HashSet<Key> = material_vals.iter().filter_map(|(k, v)| shader_of(k, v)).collect();
        let shader_json = |k: &Key| {
            let (manager, name) = index.manager(k)?;
            read_shader(manager, name, k.1).ok()
        };
        let shaders: HashMap<Key, Value> = shader_keys.into_par_iter().filter_map(|k| Some((k.clone(), shader_json(&k)?))).collect();
        let materials: HashMap<Key, MaterialInfo> = material_vals
            .iter()
            .map(|(k, v)| (k.clone(), material_info(index, k, v, shader_of(k, v).and_then(|s| shaders.get(&s)), maps)))
            .collect();
        let texture_keys: HashSet<TextureKey> = materials.values().flat_map(MaterialInfo::texture_keys).collect();
        let textures: HashMap<TextureKey, TextureData> =
            texture_keys.into_par_iter().filter_map(|k| Some((k.clone(), encode_texture(index, &k.0, k.1)?))).collect();
        Self { meshes, materials, textures }
    }
}

struct NodeTree {
    roots: Vec<Key>,
    index: HashMap<Key, usize>,
    unposed_roots: HashSet<Key>,
    nodes: Vec<Value>,
}

impl NodeTree {
    fn new(scene: &Scene, renderers: &[Renderer]) -> Self {
        let mut roots: Vec<Key> = renderers
            .iter()
            .flat_map(|r| std::iter::once(scene.transform_by_go[&r.go].clone()).chain(r.bones.iter().flatten().cloned()))
            .map(|k| scene.root_of(&k))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        roots.sort();
        let mut index: HashMap<Key, usize> = HashMap::new();
        let mut order: Vec<Key> = Vec::new();
        let mut stack: Vec<Key> = roots.iter().rev().cloned().collect();
        while let Some(k) = stack.pop() {
            if index.contains_key(&k) {
                continue;
            }
            index.insert(k.clone(), order.len());
            order.push(k.clone());
            for c in scene.transforms[&k].children.iter().rev() {
                if scene.transforms.contains_key(c) {
                    stack.push(c.clone());
                }
            }
        }
        let unposed_roots: HashSet<Key> = renderers
            .iter()
            .filter(|r| r.skinned)
            .filter_map(|r| r.bones.iter().flatten().next())
            .filter_map(|bone| {
                let mut cur = bone.clone();
                while let Some(f) = scene.transforms[&cur].father.clone() {
                    if scene.transforms[&f].father.is_none() {
                        return Some(f);
                    }
                    cur = f;
                }
                None
            })
            .collect();
        let nodes: Vec<Value> = order
            .iter()
            .map(|k| {
                let t = &scene.transforms[k];
                let name = scene.name_of_transform(t);
                let mut node = json!({ "name": name });
                let posed = !unposed_roots.contains(k);
                if posed && t.pos != [0.0; 3] {
                    node["translation"] = json!([-t.pos[0], t.pos[1], t.pos[2]]);
                }
                if posed && t.rot != [0.0, 0.0, 0.0, 1.0] {
                    let [x, y, z, w] = t.rot;
                    let len = (x * x + y * y + z * z + w * w).sqrt().max(1e-12);
                    node["rotation"] = json!([x / len, -y / len, -z / len, w / len]);
                }
                if posed && t.scale != [1.0; 3] {
                    node["scale"] = json!(t.scale);
                }
                let children: Vec<usize> = t.children.iter().filter_map(|c| index.get(c).copied()).collect();
                if !children.is_empty() {
                    node["children"] = json!(children);
                }
                node
            })
            .collect();
        Self { roots, index, unposed_roots, nodes }
    }

    fn add_child(&mut self, parent: usize, suffix: &str) -> usize {
        self.nodes.push(json!({ "name": format!("{}{}", self.nodes[parent]["name"].as_str().unwrap_or(""), suffix) }));
        let child = self.nodes.len() - 1;
        let mut children = self.nodes[parent].get("children").and_then(|c| c.as_array().cloned()).unwrap_or_default();
        children.push(json!(child));
        self.nodes[parent]["children"] = json!(children);
        child
    }

    fn mesh_node(&mut self, transform: &Key) -> usize {
        let node = self.index[transform];
        if self.nodes[node].get("mesh").is_some() { self.add_child(node, "_mesh") } else { node }
    }

    fn joints(&mut self, bones: &[Option<Key>], kept: &[usize]) -> Vec<usize> {
        let mut taken = HashSet::new();
        kept
            .iter()
            .map(|&i| match bones[i].as_ref().and_then(|k| self.index.get(k)) {
                Some(&i) if taken.insert(i) => i,
                Some(&i) => self.add_child(i, "_bind"),
                None => {
                    self.nodes.push(json!({ "name": "missing_bone", "extras": { "sceneRoot": true } }));
                    self.nodes.len() - 1
                }
            })
            .collect()
    }

    fn take_scene_nodes(&mut self) -> Vec<usize> {
        let mut scene_nodes: Vec<usize> = self.roots.iter().filter_map(|k| self.index.get(k).copied()).collect();
        scene_nodes.extend(self.nodes.iter().enumerate().filter(|(_, n)| n.get("extras").and_then(|e| e.get("sceneRoot")).is_some()).map(|(i, _)| i));
        for n in self.nodes.iter_mut() {
            if let Some(map) = n.as_object_mut() {
                map.remove("extras");
            }
        }
        scene_nodes
    }
}

#[derive(Default)]
pub struct Extensions {
    pub transform: bool,
    pub unlit: bool,
    pub emissive_strength: bool,
}

#[derive(Default)]
pub struct Gltf {
    pub buffer: Builder,
    pub nodes: Vec<Value>,
    pub scene_nodes: Vec<usize>,
    pub meshes: Vec<Value>,
    pub materials: Vec<Value>,
    pub skins: Vec<Value>,
    pub animation: Option<Value>,
    pub extensions: Extensions,
    images: Vec<Value>,
    textures: Vec<Value>,
}

impl Gltf {
    pub fn add_texture(&mut self, name: &str, png: &[u8]) -> usize {
        let view = self.buffer.view(png, None);
        self.images.push(json!({ "name": name, "mimeType": "image/png", "bufferView": view }));
        self.textures.push(json!({ "source": self.images.len() - 1, "sampler": 0 }));
        self.textures.len() - 1
    }

    pub fn add_skin(&mut self, joints: &[usize], inverse_bind_matrices: &[f32]) -> usize {
        let matrices = self.buffer.floats(inverse_bind_matrices, 16, "MAT4", false, None);
        self.skins.push(json!({ "joints": joints, "inverseBindMatrices": matrices }));
        self.skins.len() - 1
    }

    pub fn write(self) -> Vec<u8> {
        let Self { buffer: b, nodes, scene_nodes, meshes, materials, skins, animation, extensions, images, textures } = self;
        let mut gltf = json!({
            "asset": { "version": "2.0", "generator": "unspiv" },
            "scene": 0,
            "scenes": [{ "nodes": scene_nodes }],
            "nodes": nodes,
            "meshes": meshes,
            "materials": materials,
            "buffers": [{ "byteLength": b.bin.len() }],
            "bufferViews": b.views,
            "accessors": b.accessors,
        });
        let used: Vec<&str> = [(extensions.transform, "KHR_texture_transform"), (extensions.unlit, "KHR_materials_unlit"), (extensions.emissive_strength, "KHR_materials_emissive_strength")].into_iter().filter_map(|(on, n)| on.then_some(n)).collect();
        if !used.is_empty() {
            gltf["extensionsUsed"] = json!(used);
        }
        if let Some(animation) = animation {
            gltf["animations"] = json!([animation]);
        }
        if !skins.is_empty() {
            gltf["skins"] = json!(skins);
        }
        if !images.is_empty() {
            gltf["images"] = json!(images);
            gltf["textures"] = json!(textures);
            gltf["samplers"] = json!([{ "magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497 }]);
        }
        write_glb(&gltf, b.bin)
    }
}

fn material_json(m: &MaterialInfo, textures: &HashMap<TextureKey, TextureData>, texture_index: &HashMap<&TextureKey, usize>, used: &mut Extensions) -> Value {
    let tex = m.texture_key().and_then(|k| Some((texture_index.get(&k)?, textures.get(&k)?)));
    let color = if m.only_glows {
        [0.0, 0.0, 0.0, 1.0]
    } else if tex.is_some() { [1.0, 1.0, 1.0, 1.0] } else { [m.color[0], m.color[1], m.color[2], 1.0] };
    let color = if m.soft && !m.overlay.is_overlay() { [color[0], color[1], color[2], m.color[3]] } else { color };
    let mut pbr = json!({ "baseColorFactor": color, "metallicFactor": 0.0, "roughnessFactor": 1.0 });
    let mut alpha_mode = "OPAQUE";
    let mut texture_info = |index: usize| {
        let mut info = json!({ "index": index });
        if m.scale != [1.0, 1.0] || m.offset != [0.0, 0.0] {
            info["extensions"] = json!({ "KHR_texture_transform": {
                "scale": m.scale, "offset": [m.offset[0], 1.0 - m.scale[1] - m.offset[1]]
            }});
            used.transform = true;
        }
        info
    };
    let mut map_info = |map: &Option<MaterialMap>| {
        let map = map.as_ref()?;
        Some((texture_info(*texture_index.get(&map.texture_key())?), map.strength))
    };
    let [normal, occlusion, emission, metallic] = [&m.normal, &m.occlusion, &m.emission, &m.metallic].map(&mut map_info);
    if let Some((info, _)) = metallic {
        pbr["metallicRoughnessTexture"] = info;
        pbr["metallicFactor"] = json!(1.0);
    }
    if let Some((&ti, data)) = tex {
        pbr["baseColorTexture"] = texture_info(ti);
        if m.overlay.is_overlay() || (m.soft && (data.alpha || m.color[3] < 1.0)) || (m.decal && data.alpha) {
            alpha_mode = "BLEND";
        } else if data.alpha && m.transparent != Some(false) {
            alpha_mode = "MASK";
        }
    }
    let mut mat = json!({ "name": m.name, "pbrMetallicRoughness": pbr });
    if let Some((mut info, scale)) = normal {
        info["scale"] = json!(scale);
        mat["normalTexture"] = info;
    }
    if let Some((mut info, strength)) = occlusion {
        info["strength"] = json!(strength);
        mat["occlusionTexture"] = info;
    }
    if m.emissive_factor != [0.0; 3] && (m.emission.is_none() || emission.is_some()) {
        let peak = m.emissive_factor.iter().copied().fold(1.0, f32::max);
        mat["emissiveFactor"] = json!(m.emissive_factor.map(|c| c / peak));
        if let Some((info, _)) = emission {
            mat["emissiveTexture"] = info;
        }
        if peak > 1.0 {
            mat["extensions"] = json!({ "KHR_materials_emissive_strength": { "emissiveStrength": peak } });
            used.emissive_strength = true;
        }
    }
    if m.overlay.is_overlay() && tex.is_some() {
        mat["extensions"] = json!({ "KHR_materials_unlit": {} });
        used.unlit = true;
    }
    if alpha_mode != "OPAQUE" {
        mat["alphaMode"] = json!(alpha_mode);
    }
    if alpha_mode == "MASK" {
        mat["alphaCutoff"] = json!(0.4);
    }
    mat["doubleSided"] = json!(true);
    mat
}

fn write_materials(gltf: &mut Gltf, assets: &ModelAssets) -> HashMap<Key, usize> {
    let mut texture_keys: Vec<&TextureKey> = assets.textures.keys().collect();
    texture_keys.sort();
    let mut texture_index = HashMap::new();
    for k in texture_keys {
        let t = &assets.textures[k];
        texture_index.insert(k, gltf.add_texture(&t.name, &t.png));
    }
    let mut material_keys: Vec<&Key> = assets.materials.keys().collect();
    material_keys.sort();
    let mut material_index = HashMap::new();
    for k in material_keys {
        let material = material_json(&assets.materials[k], &assets.textures, &texture_index, &mut gltf.extensions);
        gltf.materials.push(material);
        material_index.insert(k.clone(), gltf.materials.len() - 1);
    }
    material_index
}

fn write_attributes(b: &mut Builder, data: &MeshData) -> Value {
    let count = data.positions.len() / 3;
    let mut a = json!({ "POSITION": b.floats(&data.positions, 3, "VEC3", true, Some(ARRAY_BUFFER)) });
    if let Some(n) = &data.normals {
        a["NORMAL"] = json!(b.floats(n, 3, "VEC3", false, Some(ARRAY_BUFFER)));
    }
    if let Some(uv) = &data.uv0 {
        a["TEXCOORD_0"] = json!(b.floats(uv, 2, "VEC2", false, Some(ARRAY_BUFFER)));
    }
    if let Some(uv) = &data.uv1 {
        a["TEXCOORD_1"] = json!(b.floats(uv, 2, "VEC2", false, Some(ARRAY_BUFFER)));
    }
    if let (Some(j), Some(w)) = (&data.joints, &data.weights) {
        let bytes: Vec<u8> = j.iter().flat_map(|v| v.to_le_bytes()).collect();
        let view = b.view(&bytes, Some(ARRAY_BUFFER));
        a["JOINTS_0"] = json!(b.accessor(view, UNSIGNED_SHORT, count, "VEC4", None));
        a["WEIGHTS_0"] = json!(b.floats(w, 4, "VEC4", false, Some(ARRAY_BUFFER)));
    }
    a
}

struct MeshUse<'a> {
    data: &'a MeshData,
    materials: Vec<Option<usize>>,
    overlays: Vec<Option<TextureOp>>,
    skinned: bool,
    slots: Option<Vec<u16>>,
    runs: Option<&'a [[u32; 3]]>,
    weights: Vec<f32>,
}

impl MeshUse<'_> {
    fn write(&self, b: &mut Builder, mut attrs: Value) -> Option<Value> {
        let data = self.data;
        let count = data.positions.len() / 3;
        if !self.skinned {
            if let Some(map) = attrs.as_object_mut() {
                map.remove("JOINTS_0");
                map.remove("WEIGHTS_0");
            }
        }
        if let (Some(slots), Some(joints)) = (&self.slots, &data.joints) {
            let bytes: Vec<u8> = joints.iter().flat_map(|&joint| slots[joint as usize].to_le_bytes()).collect();
            let view = b.view(&bytes, Some(ARRAY_BUFFER));
            attrs["JOINTS_0"] = json!(b.accessor(view, UNSIGNED_SHORT, count, "VEC4", None));
        }
        let targets: Vec<Value> = data
            .morphs
            .iter()
            .map(|t| {
                let mut v = json!({ "POSITION": b.sparse_vec3(count, &t.indices, &t.positions) });
                if let (Some(n), true) = (&t.normals, data.normals.is_some()) {
                    v["NORMAL"] = json!(b.sparse_vec3(count, &t.indices, n));
                }
                v
            })
            .collect();
        let partial = self.runs.map(|runs| selected_triangles(&data.submeshes, runs));
        let primitives: Vec<Value> = partial
            .as_ref()
            .unwrap_or(&data.submeshes)
            .iter()
            .enumerate()
            .filter(|(i, tris)| !tris.is_empty() && (self.materials.is_empty() || *i < self.materials.len()))
            .map(|(i, tris)| {
                let mut p = json!({ "attributes": attrs, "indices": b.indices(tris, count), "mode": 4 });
                let overlay = self.overlays.get(i).copied().flatten();
                if let (Some(TextureOp::Highlight(highlight)), Some(uv)) = (overlay, &data.uv0) {
                    if let Some(uv) = highlight.split_sides(uv, tris) {
                        p["attributes"]["TEXCOORD_0"] = json!(b.floats(&uv, 2, "VEC2", false, Some(ARRAY_BUFFER)));
                    }
                }
                if let Some(Some(m)) = self.materials.get(i) {
                    p["material"] = json!(m);
                }
                if !targets.is_empty() {
                    p["targets"] = json!(targets);
                }
                p
            })
            .collect();
        if primitives.is_empty() {
            return None;
        }
        let mut mesh = json!({ "name": data.name, "primitives": primitives });
        if !data.morphs.is_empty() {
            mesh["weights"] = json!(self.weights);
            mesh["extras"] = json!({ "targetNames": data.morphs.iter().map(|t| t.name.clone()).collect::<Vec<_>>() });
        }
        Some(mesh)
    }
}

type PartNodes = HashMap<usize, (usize, Vec<Option<usize>>)>;

fn write_meshes(gltf: &mut Gltf, tree: &mut NodeTree, scene: &Scene, renderers: &[Renderer], assets: &ModelAssets, pose: Option<&UnityPose>, posed_parts: &HashMap<Key, usize>) -> PartNodes {
    let material_index = write_materials(gltf, assets);
    let mut mesh_cache: HashMap<(Key, Vec<Option<usize>>, Option<&Key>, Option<Vec<u16>>), usize> = HashMap::new();
    let mut part_nodes = PartNodes::new();
    let mut attr_cache: HashMap<Key, Value> = HashMap::new();
    for r in renderers {
        let Some(data) = assets.meshes.get(r.mesh_key()) else { continue };
        let part_index = posed_parts.get(&r.id).copied();
        let part = part_index.and_then(|i| pose?.parts.get(i));
        let skin = part.and_then(|p| p.skin.as_ref());
        let bind_poses: Cow<[[f32; 16]]> = match skin {
            Some(skin) => skin.bind_poses.chunks_exact(16).map(convert_bind_pose).collect(),
            None => Cow::Borrowed(&data.bind_poses),
        };
        let skinned = r.skinned && !r.bones.is_empty() && data.joints.is_some() && bind_poses.len() == r.bones.len() && (part.is_none() || skin.is_some());
        let (kept, slots) = match (&data.joints, &data.weights) {
            (Some(joints), Some(weights)) if skinned => unique_joints(&r.bones, &bind_poses, joints, weights),
            _ => Default::default(),
        };
        let slots = (kept.len() < r.bones.len() && skinned).then_some(slots);
        let runs = part.and_then(|p| p.triangles.as_deref());
        let columns: Vec<Option<usize>> = data.morphs.iter().map(|t| part?.weights.iter().position(|(name, _)| *name == t.name)).collect();
        let weights: Vec<f32> = columns.iter().map(|c| c.zip(part).map_or(0.0, |(c, p)| p.weights[c].1)).collect();
        let own = runs.is_some() || weights.iter().any(|w| *w != 0.0);
        let materials: Vec<Option<usize>> = r.materials.iter().map(|m| m.as_ref().and_then(|m| material_index.get(m).copied())).collect();
        let cache_key = (r.mesh_key().clone(), materials.clone(), own.then_some(&r.id), slots.clone());
        let mesh_id = match mesh_cache.get(&cache_key) {
            Some(&id) => id,
            None => {
                let attrs = attr_cache.entry(r.mesh_key().clone()).or_insert_with(|| write_attributes(&mut gltf.buffer, data)).clone();
                let overlays = r.materials.iter().map(|m| assets.materials.get(m.as_ref()?).map(|m| m.overlay)).collect();
                let Some(mesh) = (MeshUse { data, materials, overlays, skinned, slots, runs, weights }).write(&mut gltf.buffer, attrs) else { continue };
                gltf.meshes.push(mesh);
                *mesh_cache.entry(cache_key).or_insert(gltf.meshes.len() - 1)
            }
        };
        let node = tree.mesh_node(&scene.transform_by_go[&r.go]);
        tree.nodes[node]["mesh"] = json!(mesh_id);
        if let Some(i) = part_index {
            part_nodes.insert(i, (node, columns));
        }
        if skinned {
            let joints = tree.joints(&r.bones, &kept);
            let inverse: Vec<f32> = kept.iter().flat_map(|&i| bind_poses[i]).collect();
            tree.nodes[node]["skin"] = json!(gltf.add_skin(&joints, &inverse));
        }
    }
    part_nodes
}

fn build_glb_from(managers: Vec<Option<AssetManager>>, parts: &[bool], maps: bool, posed: Option<&Posed>) -> Result<Vec<u8>, String> {
    let (scene, node_keys, posed_parts) = Scene::open(managers, parts, posed)?;
    let found = find_renderers(&scene, &posed_parts);
    let mut renderers = match posed {
        Some(Posed { pose, .. }) => pose_renderers(found.wanted, pose, &node_keys, &posed_parts)?,
        None => shown_renderers(&scene, found),
    };
    renderers.sort_by(|a, b| a.go.cmp(&b.go));
    if renderers.is_empty() {
        return Err("no renderers".into());
    }
    let assets = ModelAssets::read(&scene.index, &renderers, maps);
    let mut tree = NodeTree::new(&scene, &renderers);
    let mut gltf = Gltf::default();
    let part_nodes = write_meshes(&mut gltf, &mut tree, &scene, &renderers, &assets, posed.map(|p| p.pose), &posed_parts);
    if gltf.meshes.is_empty() {
        return Err("no meshes".into());
    }
    gltf.scene_nodes = tree.take_scene_nodes();
    let target_of = |track: &Track| {
        let unknown = || format!("unknown animation target: {:?} {:?}", track.part, track.node);
        match (track.channel, track.part, track.node) {
            (Channel::Weights, Some(part), None) => {
                let count = posed.and_then(|p| p.pose.parts.get(part)).ok_or_else(unknown)?.weights.len();
                if count != track.width {
                    return Err(unknown());
                }
                Ok(part_nodes.get(&part).map(|(node, columns)| Target { node: *node, columns: Some(columns.clone()) }))
            }
            (Channel::Weights, _, _) | (_, _, None) => Err(unknown()),
            (_, _, Some(node)) => {
                let key = node_keys.get(node).ok_or_else(unknown)?;
                Ok(tree.index.get(key).filter(|_| !tree.unposed_roots.contains(key)).map(|&n| Target::node(n)))
            }
        }
    };
    gltf.animation = posed.and_then(|p| p.clip).map(|c| write_clip(&mut gltf.buffer, c, target_of)).transpose()?.flatten();
    gltf.nodes = tree.nodes;
    Ok(gltf.write())
}

fn write_glb(gltf: &Value, mut bin: Vec<u8>) -> Vec<u8> {
    let mut json_bytes = serde_json::to_vec(gltf).unwrap_or_default();
    while json_bytes.len() % 4 != 0 {
        json_bytes.push(b' ');
    }
    while bin.len() % 4 != 0 {
        bin.push(0);
    }
    let total = 12 + 8 + json_bytes.len() + 8 + bin.len();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(total as u32).to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(b"JSON");
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
    out.extend_from_slice(b"BIN\0");
    out.extend_from_slice(&bin);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repeat(px: [u8; 4]) -> Vec<u8> {
        px.repeat(16)
    }

    #[test]
    fn a_blend_written_in_the_shader_beats_stale_material_values() {
        let pass = |src: f64, dst: f64| serde_json::json!({ "srcBlend": { "val": src, "name": "" }, "dstBlend": { "val": dst, "name": "" } });
        let stale = HashMap::from([("_SrcBlend", 1.0), ("_DstBlend", 10.0)]);
        let overlay = |passes: &[Value]| blend_overlay(Some(&serde_json::json!({ "passes": passes })), &stale);
        assert!(overlay(&[pass(1.0, 1.0), pass(1.0, 1.0)]) == Some(TextureOp::Add));
        assert!(overlay(&[pass(1.0, 0.0), pass(1.0, 1.0)]).is_none());
        assert!(overlay(&[]).is_none());
        assert!(blend_overlay(None, &HashMap::from([("_SrcBlend", 1.0), ("_DstBlend", 1.0)])) == Some(TextureOp::Add));
    }

    #[test]
    fn a_blended_surface_layer_is_a_decal() {
        let state = |val: f64, name: &str| serde_json::json!({ "val": val, "name": name });
        let shader = |queue: &str, z_write: Value| serde_json::json!({ "tags": { "queue": queue }, "passes": [{ "zWrite": z_write, "srcBlend": state(1.0, ""), "dstBlend": state(10.0, "") }] });
        let layer = shader("Geometry+4", state(0.0, ""));
        assert!(is_decal(Some(&layer), -1));
        assert!(!is_decal(Some(&layer), 3000));
        assert!(!is_decal(Some(&shader("Transparent", state(0.0, ""))), -1));
        assert!(!is_decal(Some(&shader("Geometry", state(1.0, ""))), -1));
        assert!(!is_decal(Some(&shader("Geometry", state(0.0, "_ZWrite"))), -1));
        assert!(!is_decal(None, -1));
    }

    #[test]
    fn added_colours_are_weighted_by_their_alpha() {
        let alphas = |rgba: &[u8]| {
            let png = finish_texture(String::new(), 2, 1, rgba.to_vec(), TextureOp::Add).unwrap().png;
            let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
            let mut out = vec![0; reader.output_buffer_size().unwrap()];
            reader.next_frame(&mut out).unwrap();
            [out[3], out[7]]
        };
        assert_eq!(alphas(&[255, 255, 255, 0, 200, 200, 200, 255]), [0, 200]);
        assert_eq!(alphas(&[255, 255, 255, 0, 200, 200, 200, 0]), [255, 200]);
    }

    fn highlight(shift: f32, turn: f32, flip: Flip) -> Highlight {
        let one = 1.0f32.to_bits();
        Highlight { base: [one; 3], tint: [one, 0, 0], shift: [shift.to_bits(), 0], center: [0.5f32.to_bits(); 2], turn: turn.to_bits(), flip }
    }

    #[test]
    fn the_mirrored_eye_gets_its_own_half_with_the_mark_turned_around() {
        let mirrored = highlight(0.0, 0.0, Flip::Mirrored);
        let (width, rgba) = mirrored.bake(2, 1, &[0, 0, 0, 255, 0, 0, 0, 0]);
        assert_eq!((width, rgba.iter().step_by(4).copied().collect::<Vec<u8>>()), (4, vec![255, 0, 0, 255]));
        let uv = [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0];
        let columns = |flip: Flip| highlight(0.0, 0.0, flip).split_sides(&uv, &[0, 1, 2, 3, 4, 5]).map(|uv| uv.iter().step_by(2).copied().collect::<Vec<f32>>());
        assert_eq!(columns(Flip::Mirrored), Some(vec![0.5, 1.0, 0.5, 0.0, 0.0, 0.5]));
        assert_eq!(columns(Flip::Plain), Some(vec![0.0, 0.5, 0.0, 0.5, 0.5, 1.0]));
        assert_eq!(columns(Flip::None), None);
    }

    #[test]
    fn a_black_texture_shines_where_its_alpha_marks_a_highlight() {
        let bake = |shift: f32, turn: f32| {
            let highlight = highlight(shift, turn, Flip::None);
            let (_, rgba) = highlight.bake(2, 2, &[[0, 0, 0, 255], [0; 4], [0; 4], [0; 4]].concat());
            [rgba[0], rgba[4], rgba[8], rgba[12]]
        };
        assert_eq!(bake(0.0, 0.0), [255, 0, 0, 0]);
        assert_eq!(bake(-0.5, 0.0), [255, 255, 0, 0]);
        assert_eq!(bake(0.0, std::f32::consts::FRAC_PI_2), [0, 255, 0, 0]);
    }

    #[test]
    fn posed_nodes_replace_the_hierarchy() {
        let key = |id: i64| ("a".to_string(), id);
        let info = |father: Option<i64>, children: &[i64]| TransformInfo { pos: [0.0; 3], rot: [0.0, 0.0, 0.0, 1.0], scale: [1.0; 3], father: father.map(key), children: children.iter().map(|&c| key(c)).collect(), go: Some(key(100)) };
        let mut transforms = HashMap::from([(key(1), info(None, &[2, 3])), (key(2), info(Some(1), &[])), (key(3), info(Some(1), &[])), (key(4), info(None, &[]))]);
        let node = |parent: Option<usize>, x: f32| PoseNode { file: "f".into(), path_id: "0".into(), parent, translation: [x, 0.0, 0.0], rotation: [0.0, 0.0, 0.0, 1.0], scale: [1.0; 3] };
        apply_nodes(&mut transforms, &[node(None, 1.0), node(Some(0), 2.0), node(Some(1), 3.0)], &[key(1), key(2), key(4)]);
        assert_eq!(transforms.len(), 3);
        assert_eq!(transforms[&key(1)].children, [key(2)]);
        assert_eq!((transforms[&key(4)].father.clone(), transforms[&key(4)].pos[0]), (Some(key(2)), 3.0));
        assert_eq!(transforms[&key(4)].go, Some(key(100)));
    }

    #[test]
    fn unset_meshes_are_found_by_name_and_bone_count() {
        let mesh = |id: i64, name: &str, bones: usize, vertices: usize| NamedMesh { key: ("a".to_string(), id), name: name.to_string(), bones: vec![0; bones], vertices };
        let find_with = |meshes: &[NamedMesh], holds: bool| same_named_mesh(meshes, "body", 2, |_| holds).map(|m| m.key.1);
        let find = |meshes: &[NamedMesh]| find_with(meshes, false);
        assert_eq!(find(&[mesh(1, "body", 3, 10), mesh(2, "hair", 2, 10), mesh(3, "body", 2, 10), mesh(4, "body", 2, 10)]), Some(3));
        assert_eq!(find(&[mesh(1, "body", 2, 10), mesh(2, "body", 2, 11)]), None);
        assert_eq!(find(&[mesh(1, "body", 3, 10)]), None);
        assert_eq!(find(&[mesh(1, "body", 1, 10)]), None);
        assert_eq!(find_with(&[mesh(1, "body", 1, 10)], true), Some(1));
        assert_eq!(find_with(&[mesh(1, "body", 3, 10)], true), None);
    }

    #[test]
    fn a_mesh_has_a_look_only_when_all_its_renderers_agree() {
        let key = |id: i64| ("a".to_string(), id);
        let looks = mesh_looks([(1, Some(10)), (1, None), (1, Some(10)), (2, Some(10)), (2, Some(11)), (3, None)].into_iter().map(|(mesh, material)| (key(mesh), vec![material.map(key)])));
        assert_eq!(looks.get(&key(1)), Some(&Some(vec![Some(key(10))])));
        assert_eq!(looks.get(&key(2)), Some(&None));
        assert_eq!(looks.get(&key(3)), None);
    }

    #[test]
    fn bones_follow_the_mesh_only_when_they_are_the_same_bones() {
        let key = |id: i64| ("a".to_string(), id);
        let path_of = |k: &Key| ["root", "neck", ["head", "eye_l", "eye_r"][k.1 as usize]].map(String::from).to_vec();
        let order = |paths: &[&str]| {
            let hashes: Vec<u32> = paths.iter().map(|p| crc32fast::hash(p.as_bytes())).collect();
            bones_in_mesh_order(&[1, 0, 2].map(|id| Some(key(id))), &hashes, path_of)
        };
        assert_eq!(order(&["neck/head", "neck/eye_l", "neck/eye_r"]), Some([0, 1, 2].map(|id| Some(key(id))).to_vec()));
        assert_eq!(order(&["neck/head", "neck/eye_l", "neck/jaw"]), None);
        assert_eq!(order(&["neck/head", "neck/head", "neck/eye_r"]), None);
        assert_eq!(order(&["neck/head", "neck/eye_l"]), Some([0, 1].map(|id| Some(key(id))).to_vec()));
    }

    #[test]
    fn the_first_of_hidden_numbered_sets_is_shown() {
        let chosen = |shown: &[&str], hidden: &[&str]| {
            let parts: Vec<(String, bool)> = shown.iter().map(|n| (n.to_string(), true)).chain(hidden.iter().map(|n| (n.to_string(), false))).collect();
            hidden_default_parts(&parts).into_iter().map(|i| parts[i].0.clone()).collect::<Vec<_>>()
        };
        let none: [&str; 0] = [];
        let body = ["x_body_lod0", "x_shoe_lod0_Field"];
        assert_eq!(chosen(&body, &["x_S2_top_lod0", "x_S1_top_lod0", "x_S1_leg1_lod0", "x_S10_top_lod0"]), ["x_S1_top_lod0", "x_S1_leg1_lod0"]);
        assert_eq!(chosen(&body, &["x_S1_leg_lod0", "x_S1_leg_lod0_Room", "x_S1_leg_lod0_Field", "x_S2_leg_lod0"]), ["x_S1_leg_lod0", "x_S1_leg_lod0_Field"]);
        assert_eq!(chosen(&["x_body_lod0", "x_S2_top_lod0"], &["x_S1_top_lod0", "x_S3_top_lod0"]), none);
        assert_eq!(chosen(&body, &["x_S1_top_lod0"]), none);
        assert_eq!(chosen(&body, &["x_S1_top_lod0", "x_S2_leg_lod0"]), none);
        assert_eq!(chosen(&body, &["drop_01_lod0", "drop_02_lod0"]), none);
        assert_eq!(chosen(&["x_body_far"], &["x_top_lod0_far", "x_top_lod1_far"]), none);
    }

    #[test]
    fn joints_are_listed_once_and_empty_ones_are_dropped() {
        let bone = |id: i64| Some(("a".to_string(), id));
        let pose = |v: f32| [v; 16];
        let bones = [bone(1), None, bone(1), bone(2), bone(3), bone(3), None, bone(2)];
        let poses = [pose(1.0), pose(0.0), pose(5.0), pose(2.0), pose(3.0), pose(3.0), pose(0.0), pose(9.0)];
        let (kept, slots) = unique_joints(&bones, &poses, &[0, 3, 5, 6, 7, 1], &[1.0, 1.0, 1.0, 1.0, 1.0, 0.0]);
        assert_eq!(kept, [0, 3, 5, 6, 7]);
        assert_eq!([0, 3, 5, 6, 7].map(|i: usize| slots[i]), [0, 1, 2, 3, 4]);
        assert_eq!(unique_joints(&bones[4..6], &poses[4..6], &[0, 1], &[1.0, 1.0]), (vec![0], vec![0, 0]));
        assert_eq!(unique_joints(&bones[3..5], &poses[3..5], &[0], &[1.0]), (vec![0, 1], vec![0, 1]));
    }

    #[test]
    fn bind_poses_are_mirrored() {
        let m: Vec<f32> = (0..16).map(|i| i as f32).collect();
        assert_eq!(convert_bind_pose(&m), [0.0, -1.0, -2.0, -3.0, -4.0, 5.0, 6.0, 7.0, -8.0, 9.0, 10.0, 11.0, -12.0, 13.0, 14.0, 15.0]);
    }

    #[test]
    fn selected_triangles_keep_their_submesh() {
        let submeshes = vec![(0..9).collect::<Vec<u32>>(), (10..16).collect()];
        assert_eq!(super::selected_triangles(&submeshes, &[[0, 0, 1], [0, 2, 1], [1, 1, 9], [5, 0, 1]]), [vec![0, 1, 2, 6, 7, 8], vec![13, 14, 15]]);
        assert_eq!(super::selected_triangles(&submeshes, &[]), [Vec::<u32>::new(), Vec::new()]);
    }

    #[test]
    fn opaque_shaders_cut_out_only_when_they_discard_and_the_material_blends() {
        let shader = |discards: bool| json!({ "tags": { "rendertype": "Opaque" }, "passes": [{}], "discards": discards });
        let blended = HashMap::from([("_DstBlend", 10.0), ("_ZWrite", 0.0)]);
        let solid = HashMap::from([("_DstBlend", 0.0), ("_ZWrite", 1.0)]);
        assert_eq!(shader_transparent(&shader(true), &blended, false), Some(true));
        assert_eq!(shader_transparent(&shader(true), &solid, false), Some(false));
        assert_eq!(shader_transparent(&shader(false), &blended, false), Some(false));
        let mut cutout = shader(true);
        cutout["cutsOut"] = json!(true);
        assert_eq!(shader_transparent(&cutout, &solid, false), Some(true));
        let blended_pass = |flat: bool| json!({ "tags": { "rendertype": "Opaque" }, "passes": [{ "dstBlend": { "val": 10.0, "name": "" } }], "flatAlpha": flat });
        assert_eq!(shader_transparent(&blended_pass(true), &solid, false), Some(false));
        assert_eq!(shader_transparent(&blended_pass(false), &solid, false), Some(true));
    }

    #[test]
    fn the_pass_whose_blend_the_material_chooses_beats_the_helper_passes() {
        let state = |val: f64, name: &str| json!({ "val": val, "name": name });
        let main = json!({ "srcBlend": state(0.0, "_SrcBlend"), "dstBlend": state(0.0, "_DstBlend") });
        let helper = json!({ "srcBlend": state(5.0, ""), "dstBlend": state(10.0, "") });
        let shader = json!({ "tags": { "rendertype": "Opaque" }, "passes": [main, helper] });
        let solid = HashMap::from([("_SrcBlend", 1.0), ("_DstBlend", 0.0)]);
        let blended = HashMap::from([("_SrcBlend", 5.0), ("_DstBlend", 10.0)]);
        assert_eq!(shader_transparent(&shader, &solid, true), Some(false));
        assert_eq!(shader_transparent(&shader, &solid, false), Some(true));
        assert_eq!(shader_transparent(&shader, &blended, true), Some(true));
        assert_eq!(shader_transparent(&shader, &HashMap::new(), true), Some(true));
        assert!(blends_softly(&shader, &blended));
        assert!(!blends_softly(&shader, &solid));
        assert!(!blends_softly(&shader, &HashMap::new()));
    }

    #[test]
    fn masked_glow_follows_the_green_channel_and_the_base_colour() {
        let mask = (2, 1, vec![255, 0, 255, 255, 0, 255, 0, 0]);
        let base = (1, 1, vec![255, 0, 0, 255]);
        let glow = |base, albedo| bake_glow(&mask, base, albedo, [1.0; 3], masked_glow(1.0));
        assert_eq!(glow(None, 1.0), [0, 0, 0, 255, 253, 253, 253, 255]);
        assert_eq!(glow(Some(&base), 1.0)[4..], [253, 0, 0, 255]);
        assert_eq!(glow(Some(&base), 0.0)[4..], [253, 253, 253, 255]);
    }

    #[test]
    fn painted_glow_follows_its_own_alpha_and_the_base_colour() {
        let paint = (2, 1, vec![255, 255, 255, 0, 255, 128, 0, 255]);
        let base = (1, 1, vec![0, 255, 0, 255]);
        let glow = |albedo| bake_glow(&paint, Some(&base), albedo, [1.0; 3], painted_glow);
        assert_eq!(glow(0.0), [0, 0, 0, 255, 255, 128, 0, 255]);
        assert_eq!(glow(1.0), [0, 0, 0, 255, 0, 128, 0, 255]);
    }

    #[test]
    fn lil_materials_glow_only_when_their_own_switch_is_on() {
        assert!(["lilToon", "Hidden/lilToonCutoutOutline", "_lil/[Optional] lilToonFakeShadow", "Custom/lilToonMultiOutline"].iter().all(|n| is_lil_shader(n)));
        assert!(!is_lil_shader("lilToon/Other"));
        let floats = |on: f32| HashMap::from([("_UseEmission", on), ("_EmissionBlend", 0.5), ("_EmissionMainStrength", 1.0)]);
        assert_eq!(lil_glow(&floats(1.0), None, false), Some(([0.5; 3], 1.0)));
        assert_eq!(lil_glow(&floats(1.0), None, true), None);
        assert_eq!(lil_glow(&floats(0.0), None, false), None);
    }

    #[test]
    fn tiling_comes_from_vectors_when_the_shader_reads_them() {
        let vector = |r: f32, g: f32| UnityValue::Map([("r", r), ("g", g)].into_iter().map(|(k, v)| (k.to_string(), UnityValue::Float(v))).collect());
        let (tiling, offset) = (vector(4.0, 2.0), vector(0.5, 0.0));
        let color = |name: &str| [("_Tiling", &tiling), ("_Offset", &offset)].into_iter().find(|(n, _)| *n == name).map(|(_, v)| v);
        let shader = json!({ "tiled": ["_BaseMap"] });
        assert_eq!(tiling_of(Some(&shader), "_BaseMap", color), Some(([4.0, 2.0], [0.5, 0.0])));
        assert_eq!(tiling_of(Some(&shader), "_MainTex", color), None);
        assert_eq!(tiling_of(Some(&shader), "_BaseMap", |_| None), None);
        assert_eq!(tiling_of(None, "_BaseMap", color), None);
    }

    #[test]
    fn the_shader_decides_which_colour_tints_a_material() {
        let all = |_: &str| true;
        let shader = json!({ "tints": [{ "name": "_Color", "hdr": true }] });
        assert_eq!(material_tint(Some(&shader), false, all), Some(("_Color".into(), true)));
        assert_eq!(material_tint(Some(&json!({ "tints": [] })), true, all), None);
        assert_eq!(material_tint(Some(&json!({ "tints": null })), false, all), Some(("_BaseColor".into(), false)));
        assert_eq!(material_tint(None, true, all), Some(("_Color".into(), false)));
        assert_eq!(material_tint(None, true, |n| n == "_BaseColor"), Some(("_BaseColor".into(), false)));
        assert_eq!(neutral_tint(Some(&shader), "_Color"), [1.0; 3]);
        assert_eq!(neutral_tint(Some(&json!({ "tints": [{ "name": "_Color", "hdr": false, "neutral": [0.5, 0.25, 1.0] }] })), "_Color"), [0.5, 0.25, 1.0]);
    }

    #[test]
    fn normal_maps_unpack_from_every_layout() {
        for layout in [[160, 100, 240, 255], [160, 100, 0, 255], [255, 100, 255, 160]] {
            let mut rgba = repeat(layout);
            unpack_normal_map(&mut rgba).unwrap();
            assert_eq!(rgba[..4], [160, 100, 248, 255], "{:?}", layout);
        }
    }

    #[test]
    fn textures_that_are_not_normal_maps_are_rejected() {
        assert!(unpack_normal_map(&mut repeat([10, 20, 30, 255])).is_none());
        assert!(unpack_normal_map(&mut repeat([255, 255, 255, 255])).is_none());
    }

    #[test]
    fn metallic_gloss_becomes_metallic_roughness() {
        let data = finish_texture("m".into(), 4, 4, repeat([200, 0, 0, 255]), TextureOp::MetallicRoughness { smoothness: 102 }).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(data.png)).read_info().unwrap();
        let mut out = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut out).unwrap();
        assert_eq!(out[..3], [0, 153, 200]);
        assert!(!data.alpha);
    }
}

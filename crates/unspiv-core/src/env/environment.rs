macro_rules! log_debug {
    ($($t:tt)*) => {
        if cfg!(debug_assertions) && std::env::var_os("UNSPIV_ENV_DEBUG").is_some() {
            eprintln!($($t)*);
        }
    };
}
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use rayon::prelude::*;
use unityfs::{SerializedFile, UnityValue};
pub use unityfs::export::unity_value_to_json;
use unityfs::assets::AssetManager;
use unityfs::classes::{texture2d::Texture2D, mesh::Mesh};
use unityfs::classes::TryFromUnityValue;
use unityfs::math::Vector3;
#[derive(Serialize)]
pub enum ClassType {
    GameObject(serde_json::Value),
    Transform(serde_json::Value),
    Material(serde_json::Value),
    Mesh(serde_json::Value),
    MeshFilter(serde_json::Value),
    MeshRenderer(serde_json::Value),
    SkinnedMeshRenderer(serde_json::Value),
    Texture2D(serde_json::Value),
    TextAsset(serde_json::Value),
    AnimationClip(serde_json::Value),
    Animator(serde_json::Value),
    Avatar(serde_json::Value),
    SpringBone(serde_json::Value),
    DynamicBone(serde_json::Value),
    DynamicBoneCollider(serde_json::Value),
    DynamicBonePlaneCollider(serde_json::Value),
    SwingBone(serde_json::Value),
    SwingCollider(serde_json::Value),
    SwingChains(serde_json::Value),
    SwingHelper(serde_json::Value),
    SpringManager(serde_json::Value),
    SpringSphereCollider(serde_json::Value),
    SpringCapsuleCollider(serde_json::Value),
    SpringPanelCollider(serde_json::Value),
    Cloth(serde_json::Value),
    SphereCollider(serde_json::Value),
    CapsuleCollider(serde_json::Value),
    MagicaCloth(serde_json::Value),
    MagicaCollider(serde_json::Value),
    PartTexture(serde_json::Value),
    ParentConstraint(serde_json::Value),
    PositionConstraint(serde_json::Value),
    RotationConstraint(serde_json::Value),
    ScaleConstraint(serde_json::Value),
    AimConstraint(serde_json::Value),
    LookAtConstraint(serde_json::Value),
    SpriteRenderer(serde_json::Value),
    Sprite(serde_json::Value),
    SpriteAtlas(serde_json::Value),
    Light(serde_json::Value),
    LightmapSettings(serde_json::Value),
    AssetBundle(serde_json::Value),
    LODGroup(serde_json::Value),
    Shader(serde_json::Value),
    Unknown {
        path_id: i64,
        class_id: i32,
    },
}
enum DynamicBoneKind {
    Bone,
    Collider,
    PlaneCollider,
    SwingBone,
    SwingCollider,
    SwingChains,
    SwingHelper,
    SpringBone,
    SpringManager,
    SpringSphereCollider,
    SpringCapsuleCollider,
    SpringPanelCollider,
    MagicaCloth,
    MagicaCollider,
    PartTexture,
}

const SCRIPT_BASE_FIELDS: [&str; 7] = ["m_GameObject", "m_Enabled", "m_Script", "m_Name", "m_EditorHideFlags", "m_EditorClassIdentifier", "m_ObjectHideFlags"];

fn dynamic_bone_kind(value: &UnityValue) -> Option<DynamicBoneKind> {
    let UnityValue::Map(map) = value else { return None };
    let has = |k: &str| value.get(k).is_some();
    if value.get("serializeData").is_some_and(|d| d.get("clothType").is_some() && d.get("rootBones").is_some() && d.get("angleRestorationConstraint").is_some()) {
        return Some(DynamicBoneKind::MagicaCloth);
    }
    let is_part = has("m_renderer") && has("m_part") && has("index");
    let is_part_owner = has("baseParts") && has("characterExpTexConfig");
    if is_part || is_part_owner || has("infoList") && has("assetPathFormatString") {
        return Some(DynamicBoneKind::PartTexture);
    }
    if has("center") && has("size") {
        const SYMMETRY: [&str; 2] = ["symmetryMode", "symmetryTarget"];
        let plain = map.keys().all(|k| matches!(k.as_str(), "center" | "size") || SCRIPT_BASE_FIELDS.contains(&k.as_str()) || SYMMETRY.contains(&k.as_str()));
        if plain || (has("direction") && has("radiusSeparation")) {
            return Some(DynamicBoneKind::MagicaCollider);
        }
    }
    if (has("m_Root") || has("m_Roots")) && has("m_Damping") && has("m_Elasticity") && has("m_Stiffness") && has("m_Colliders") {
        return Some(DynamicBoneKind::Bone);
    }
    if has("dynamicCollider") && has("damping") && has("stiffness") && has("pendulum") && has("limitInfo") {
        return Some(DynamicBoneKind::SwingBone);
    }
    if has("staticCollider") && value.get("staticCollider").and_then(|c| c.get("collisionMask")).is_some() {
        return Some(DynamicBoneKind::SwingCollider);
    }
    if has("rootBones") && value.get("chains").and_then(|c| c.get("layers")).is_some() {
        return Some(DynamicBoneKind::SwingChains);
    }
    if value.get("setting").and_then(|s| s.get("referenceBone")).is_some() {
        return Some(DynamicBoneKind::SwingHelper);
    }
    if has("stiffnessForce") && has("dragForce") && has("springForce") && has("angularStiffness") && has("pivotNode") {
        return Some(DynamicBoneKind::SpringBone);
    }
    if has("springBones") && has("simulationFrameRate") && has("dynamicRatio") {
        return Some(DynamicBoneKind::SpringManager);
    }
    if has("linkedRenderer") {
        match (has("radius"), has("width"), has("height")) {
            (true, false, true) => return Some(DynamicBoneKind::SpringCapsuleCollider),
            (true, false, false) => return Some(DynamicBoneKind::SpringSphereCollider),
            (false, true, true) => return Some(DynamicBoneKind::SpringPanelCollider),
            _ => {}
        }
    }
    if has("m_Direction") && has("m_Center") && has("m_Bound") {
        if has("m_Radius") && has("m_Height") {
            return Some(DynamicBoneKind::Collider);
        }
        let extra = map.iter().filter(|(k, _)| !SCRIPT_BASE_FIELDS.contains(&k.as_str())).count();
        if extra == 3 {
            return Some(DynamicBoneKind::PlaneCollider);
        }
    }
    None
}

const CLOTH: i32 = 183;
const SPHERE_COLLIDER: i32 = 135;
const CAPSULE_COLLIDER: i32 = 136;
const SPRITE_RENDERER: i32 = 212;
const SPRITE: i32 = 213;
const SPRITE_ATLAS: i32 = 687078895;
const RECT_TRANSFORM: i32 = 224;
const LIGHT: i32 = 108;
const LIGHTMAP_SETTINGS: i32 = 157;
const USED_CLASS_IDS: [i32; 28] = [CLOTH, SPHERE_COLLIDER, CAPSULE_COLLIDER, 1, 4, 21, 23, 28, 33, 43, 48, 74, 90, 95, LIGHT, LIGHTMAP_SETTINGS, 114, 137, 205, PARENT_CONSTRAINT, POSITION_CONSTRAINT, ROTATION_CONSTRAINT, SCALE_CONSTRAINT, AIM_CONSTRAINT, LOOK_AT_CONSTRAINT, SPRITE_RENDERER, SPRITE, SPRITE_ATLAS];
const PARENT_CONSTRAINT: i32 = 1773428102;
const POSITION_CONSTRAINT: i32 = 1818360608;
const ROTATION_CONSTRAINT: i32 = 1818360609;
const SCALE_CONSTRAINT: i32 = 1818360610;
const AIM_CONSTRAINT: i32 = 895512359;
const LOOK_AT_CONSTRAINT: i32 = 1183024399;

fn simplify_name_rust(name: &str) -> String {
    let name = name.replace('\\', "/");
    let basename = name.rsplit('/').next().unwrap_or(&name);
    basename.to_lowercase()
}

#[derive(Serialize)]
pub struct AssetInfo {
    pub assets: HashMap<String, Vec<String>>,
    pub object_assets: HashMap<String, String>,
}
type CachedMesh = Arc<(UnityValue, Option<Mesh>)>;
type MeshSlot = std::sync::OnceLock<Option<CachedMesh>>;

pub struct Environment {
    pub(crate) objects: Vec<ClassType>,
    pub(crate) object_hash: HashMap<String, String>,
    pub(crate) asset_manager: unityfs::assets::AssetManager,
    mesh_cache: Mutex<HashMap<(String, i64), Arc<MeshSlot>>>,
    mesh_ids: Vec<i64>,
    blobs: Vec<Vec<u8>>,
    material_refs: HashMap<i64, std::collections::HashSet<i64>>,
    renderer_materials: std::collections::HashSet<i64>,
    lazy_clips: Vec<LazyClip>,
}

#[derive(Debug, Clone)]
pub struct LazyClip {
    pub asset_name: String,
    pub path_id: i64,
    pub name: String,
}

const CLIP_BODY_FIELDS: [&str; 12] = [
    "m_MuscleClip",
    "m_ClipBindingConstant",
    "m_RotationCurves",
    "m_CompressedRotationCurves",
    "m_EulerCurves",
    "m_PositionCurves",
    "m_ScaleCurves",
    "m_FloatCurves",
    "m_PPtrCurves",
    "m_Events",
    "m_Bounds",
    "m_WrapMode",
];

fn clip_json(unity_value: &UnityValue, path_id: i64, blobs: &mut Vec<Vec<u8>>) -> serde_json::Value {
    let mut json = unity_value_to_json_blobs(unity_value, blobs);
    split_streamed_clip(&mut json, blobs);
    if let serde_json::Value::Object(ref mut map) = json {
        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
    }
    json
}

const BLOB_MIN_LEN: usize = 64;

fn number_column(values: &[&UnityValue], small: bool) -> Option<(&'static str, Vec<u8>)> {
    let kind = match values.first()? {
        UnityValue::Float(_) => "f32",
        UnityValue::UInt32(_) => "u32",
        UnityValue::Int32(_) => "i32",
        UnityValue::UInt8(_) | UnityValue::UInt16(_) if small => "u32",
        UnityValue::Int8(_) | UnityValue::Int16(_) if small => "i32",
        UnityValue::Boolean(_) if small => "b",
        _ => return None,
    };
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for v in values {
        let word = match (kind, v) {
            ("f32", UnityValue::Float(f)) => f.to_bits(),
            ("u32", UnityValue::UInt32(u)) => *u,
            ("i32", UnityValue::Int32(i)) => *i as u32,
            ("u32", UnityValue::UInt8(u)) if small => *u as u32,
            ("u32", UnityValue::UInt16(u)) if small => *u as u32,
            ("i32", UnityValue::Int8(i)) if small => *i as i32 as u32,
            ("i32", UnityValue::Int16(i)) if small => *i as i32 as u32,
            ("b", UnityValue::Boolean(b)) => *b as u32,
            _ => return None,
        };
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    Some((kind, bytes))
}

fn push_blob(blobs: &mut Vec<Vec<u8>>, kind: &str, bytes: Vec<u8>) -> serde_json::Value {
    blobs.push(bytes);
    serde_json::json!({ "$blob": blobs.len() - 1, "t": kind })
}

fn table_column(values: &[&UnityValue], blobs: &mut Vec<Vec<u8>>) -> serde_json::Value {
    if let Some((kind, bytes)) = number_column(values, true) {
        return push_blob(blobs, kind, bytes);
    }
    if values.iter().all(|v| matches!(v, UnityValue::PPtr { .. })) {
        let mut files = Vec::with_capacity(values.len() * 4);
        let mut paths = Vec::with_capacity(values.len());
        for v in values {
            if let UnityValue::PPtr { file_id, path_id } = v {
                files.extend_from_slice(&file_id.to_le_bytes());
                paths.push(serde_json::Value::String(path_id.to_string()));
            }
        }
        return serde_json::json!({ "t": "p", "f": push_blob(blobs, "i32", files), "p": paths });
    }
    let rows: Vec<serde_json::Value> = values.iter().map(|v| unity_value_to_json_blobs(v, blobs)).collect();
    serde_json::json!({ "t": "j", "v": rows })
}

fn unity_table(arr: &[UnityValue], blobs: &mut Vec<Vec<u8>>) -> Option<serde_json::Value> {
    let UnityValue::Map(first) = arr.first()? else { return None };
    let rows: Vec<&std::collections::BTreeMap<String, UnityValue>> = arr
        .iter()
        .map(|v| match v {
            UnityValue::Map(m) if m.len() == first.len() && m.keys().eq(first.keys()) => Some(m),
            _ => None,
        })
        .collect::<Option<_>>()?;
    let mut cols = serde_json::Map::new();
    for key in first.keys() {
        let values: Vec<&UnityValue> = rows.iter().map(|m| &m[key]).collect();
        let name = if key == "m_Name" { "name" } else { key.as_str() };
        cols.insert(name.to_string(), table_column(&values, blobs));
    }
    Some(serde_json::json!({ "$table": arr.len(), "cols": cols }))
}

pub fn unity_value_to_json_blobs(value: &UnityValue, blobs: &mut Vec<Vec<u8>>) -> serde_json::Value {
    match value {
        UnityValue::Array(arr) if arr.len() >= BLOB_MIN_LEN => {
            let values: Vec<&UnityValue> = arr.iter().collect();
            if let Some((kind, bytes)) = number_column(&values, false) {
                return push_blob(blobs, kind, bytes);
            }
            if let Some(table) = unity_table(arr, blobs) {
                return table;
            }
            serde_json::Value::Array(arr.iter().map(|v| unity_value_to_json_blobs(v, blobs)).collect())
        }
        UnityValue::Array(arr) => serde_json::Value::Array(arr.iter().map(|v| unity_value_to_json_blobs(v, blobs)).collect()),
        UnityValue::Map(map) => {
            let mut json_map = serde_json::Map::new();
            for (k, v) in map {
                let key = if k == "m_Name" { "name".to_string() } else { k.clone() };
                json_map.insert(key, unity_value_to_json_blobs(v, blobs));
            }
            serde_json::Value::Object(json_map)
        }
        other => unity_value_to_json(other),
    }
}

fn shift_blobs(value: &mut serde_json::Value, offset: usize) {
    match value {
        serde_json::Value::Array(arr) => arr.iter_mut().for_each(|v| shift_blobs(v, offset)),
        serde_json::Value::Object(map) => {
            if let Some(index) = map.get("$blob").and_then(|n| n.as_u64()) {
                map.insert("$blob".into(), serde_json::Value::from(index as usize + offset));
                return;
            }
            map.values_mut().for_each(|v| shift_blobs(v, offset));
        }
        _ => {}
    }
}

const STREAMED_MAX_CURVE: u32 = 1 << 24;

fn decode_streamed_curves(bytes: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let len = bytes.len() / 4;
    let w = |i: usize| u32::from_le_bytes([bytes[i * 4], bytes[i * 4 + 1], bytes[i * 4 + 2], bytes[i * 4 + 3]]);
    let mut frames: Vec<(usize, usize)> = Vec::new();
    let mut pos = 0;
    while pos + 2 <= len {
        let count = w(pos + 1) as i32;
        let start = pos;
        pos += 2;
        let valid = (0..100000).contains(&count);
        let keys = if valid { (count as usize).min((len - pos) / 5) } else { 0 };
        frames.push((start, keys));
        if valid && keys < count as usize {
            break;
        }
        pos += keys * 5;
    }
    let inner = if frames.len() > 2 { &frames[1..frames.len() - 1] } else { &[][..] };
    let mut counts: Vec<u32> = Vec::new();
    for &(start, keys) in inner {
        for k in 0..keys {
            let index = w(start + 2 + k * 5);
            if index >= STREAMED_MAX_CURVE {
                return None;
            }
            if index as usize >= counts.len() {
                counts.resize(index as usize + 1, 0);
            }
            counts[index as usize] += 1;
        }
    }
    let mut curves: Vec<u8> = Vec::new();
    let mut next: Vec<u32> = Vec::with_capacity(counts.len());
    let mut total = 0u32;
    for (index, &count) in counts.iter().enumerate() {
        next.push(total);
        if count > 0 {
            for v in [index as u32, total, count] {
                curves.extend_from_slice(&v.to_le_bytes());
            }
        }
        total += count;
    }
    let mut keys = vec![0u8; total as usize * 20];
    for &(start, n) in inner {
        let time = &bytes[start * 4..start * 4 + 4];
        for k in 0..n {
            let at = start + 2 + k * 5;
            let slot = &mut next[w(at) as usize];
            let out = &mut keys[*slot as usize * 20..*slot as usize * 20 + 20];
            out[..4].copy_from_slice(time);
            out[4..].copy_from_slice(&bytes[(at + 1) * 4..(at + 5) * 4]);
            *slot += 1;
        }
    }
    Some((keys, curves))
}

fn split_streamed_clip(json: &mut serde_json::Value, blobs: &mut Vec<Vec<u8>>) {
    let Some(clip) = json.pointer_mut("/m_MuscleClip/m_Clip") else { return };
    let streamed = if clip.get("m_StreamedClip").is_some() { clip.get_mut("m_StreamedClip") } else { clip.pointer_mut("/data/m_StreamedClip") };
    let Some(serde_json::Value::Object(streamed)) = streamed else { return };
    let Some(data) = streamed.get("data") else { return };
    let reuse = data.get("$blob").and_then(|b| b.as_u64()).map(|b| b as usize);
    let decoded = match reuse {
        Some(i) => blobs.get(i).and_then(|b| decode_streamed_curves(b)),
        None => data
            .as_array()
            .and_then(|a| a.iter().map(|v| v.as_u64().map(|n| (n as u32).to_le_bytes())).collect::<Option<Vec<_>>>())
            .and_then(|w| decode_streamed_curves(&w.concat())),
    };
    let Some((keys, curves)) = decoded else { return };
    let keys_index = match reuse {
        Some(i) => {
            blobs[i] = keys;
            i
        }
        None => {
            blobs.push(keys);
            blobs.len() - 1
        }
    };
    blobs.push(curves);
    streamed.remove("data");
    streamed.insert("keys".into(), serde_json::json!({ "$blob": keys_index, "t": "f32" }));
    streamed.insert("curves".into(), serde_json::json!({ "$blob": blobs.len() - 1, "t": "u32" }));
}

fn expanded_triangles(mesh: &Mesh) -> Option<Vec<Vec<[u32; 3]>>> {
    mesh.m_SubMeshes.iter().any(|sub| sub.topology() != 0).then(|| mesh.triangles().ok()).flatten()
}

fn process_mesh(mesh: &Mesh, raw: &UnityValue, path_id: i64) -> serde_json::Value {
    let mut json_map = serde_json::Map::new();
    json_map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
    json_map.insert("name".to_string(), serde_json::Value::String(mesh.m_Name.clone()));
    json_map.insert("m_VertexCount".to_string(), serde_json::Value::Number(mesh.get_vertex_count().into()));
    json_map.insert("m_Vertices".to_string(), serde_json::Value::Array(Vec::new()));
    json_map.insert("m_Normals".to_string(), serde_json::Value::Array(Vec::new()));
    json_map.insert("m_UV0".to_string(), serde_json::Value::Array(Vec::new()));
    json_map.insert("m_Indices".to_string(), serde_json::Value::Array(Vec::new()));
    json_map.insert("m_Skin".to_string(), serde_json::Value::Array(Vec::new()));
    let expanded = expanded_triangles(mesh);
    let mut next_index = 0u32;
    let submeshes = mesh.m_SubMeshes.iter().enumerate().map(|(i, sub)| {
        let (first_byte, index_count, topology, base_vertex) = match expanded.as_ref().and_then(|triangles| triangles.get(i)) {
            Some(triangles) => {
                let count = triangles.len() as u32 * 3;
                let first_byte = next_index * 4;
                next_index += count;
                (first_byte, count, 0, 0)
            }
            None => (sub.firstByte, sub.indexCount, sub.topology(), sub.baseVertex.unwrap_or(0)),
        };
        let mut sub_map = serde_json::Map::new();
        sub_map.insert("firstByte".to_string(), serde_json::Value::Number(first_byte.into()));
        sub_map.insert("indexCount".to_string(), serde_json::Value::Number(index_count.into()));
        sub_map.insert("topology".to_string(), serde_json::Value::Number(topology.into()));
        sub_map.insert("baseVertex".to_string(), serde_json::Value::Number(base_vertex.into()));
        sub_map.insert("firstVertex".to_string(), serde_json::Value::Number(sub.firstVertex.into()));
        sub_map.insert("vertexCount".to_string(), serde_json::Value::Number(sub.vertexCount.into()));
        serde_json::Value::Object(sub_map)
    }).collect();
    json_map.insert("m_SubMeshes".to_string(), serde_json::Value::Array(submeshes));
    let index_format = u32::from(expanded.is_some() || mesh.uses_32bit_indices());
    json_map.insert("m_IndexFormat".to_string(), serde_json::Value::Number(index_format.into()));
    if let Some(ref poses) = mesh.m_BindPose {
        let pose_values = poses.iter().map(|pose| {
            let float_values = pose.e.iter().map(|&val| serde_json::Value::Number(serde_json::Number::from_f64(val as f64).unwrap_or(serde_json::Number::from(0)))).collect();
            serde_json::Value::Array(float_values)
        }).collect();
        json_map.insert("m_BindPose".to_string(), serde_json::Value::Array(pose_values));
    }
    if let Some(ref hashes) = mesh.m_BoneNameHashes {
        let hash_values = hashes.iter().map(|&h| serde_json::Value::Number(h.into())).collect();
        json_map.insert("m_BoneNameHashes".to_string(), serde_json::Value::Array(hash_values));
    }
    if let Some(shapes) = process_blend_shapes(raw) {
        json_map.insert("m_Shapes".to_string(), shapes);
    }
    serde_json::Value::Object(json_map)
}

fn process_blend_shapes(raw: &UnityValue) -> Option<serde_json::Value> {
    let shapes = raw.get("m_Shapes")?;
    let channels = unity_value_to_json(shapes.get("channels")?);
    if channels.as_array()?.is_empty() {
        return None;
    }
    let field = |name: &str| shapes.get(name).map(unity_value_to_json).unwrap_or(serde_json::json!([]));
    Some(serde_json::json!({
        "shapes": field("shapes"),
        "channels": channels,
        "fullWeights": field("fullWeights"),
    }))
}

fn process_skinned_mesh_renderer(val: &UnityValue, path_id: i64) -> serde_json::Value {
    let mut json = unity_value_to_json(val);
    if let serde_json::Value::Object(ref mut map) = json {
        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
        if let Some(mesh_ptr) = val.get("m_Mesh") {
            if let UnityValue::PPtr { file_id: m_file_id, path_id: m_path_id } = mesh_ptr {
                map.insert("mesh_path_id".to_string(), serde_json::Value::String(m_path_id.to_string()));
                map.insert("mesh_file_id".to_string(), serde_json::Value::Number(serde_json::Number::from(*m_file_id)));
            }
        }
        if let Some(bones_val) = val.get("m_Bones") {
            if let UnityValue::Array(bones_arr) = bones_val {
                let bone_ids: Vec<serde_json::Value> = bones_arr.iter().filter_map(|b| {
                    if let UnityValue::PPtr { path_id: b_path_id, .. } = b {
                        Some(serde_json::Value::String(b_path_id.to_string()))
                    } else {
                        None
                    }
                }).collect();
                let bone_file_ids: Vec<serde_json::Value> = bones_arr.iter().filter_map(|b| {
                    if let UnityValue::PPtr { file_id: b_file_id, .. } = b {
                        Some(serde_json::Value::Number(serde_json::Number::from(*b_file_id)))
                    } else {
                        None
                    }
                }).collect();
                map.insert("bone_path_ids".to_string(), serde_json::Value::Array(bone_ids));
                map.insert("bone_file_ids".to_string(), serde_json::Value::Array(bone_file_ids));
            }
        }
    }
    json
}

#[derive(Clone)]
pub(crate) struct CustomSkin {
    pub bind_poses: Vec<[f32; 16]>,
    pub packed: Vec<u32>,
    pub shapes: Vec<(String, Vec<(u32, [f32; 3])>)>,
    pub weight_fields: Vec<u32>,
}

fn float_field_paths(value: &UnityValue, path: String, out: &mut Vec<String>) {
    match value {
        UnityValue::Float(_) | UnityValue::Double(_) => out.push(path),
        UnityValue::Map(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| crate::catalog::natural_cmp(a, b));
            for k in keys {
                float_field_paths(&map[k], format!("{}.{}", path, k), out);
            }
        }
        _ => {}
    }
}

impl CustomSkin {
    pub fn joints_weights(&self) -> (Vec<u32>, Vec<f32>) {
        let joints = self.packed.iter().map(|p| p & 0xffff).collect();
        let weights = self.packed.iter().map(|p| (p >> 16) as f32 / 65535.0).collect();
        (joints, weights)
    }
}

pub(crate) fn custom_skin_component(val: &UnityValue) -> Option<CustomSkin> {
    let Some(UnityValue::PPtr { path_id: mesh, .. }) = val.get("mesh") else { return None };
    let (Some(UnityValue::Array(bones)), Some(UnityValue::Array(poses)), Some(UnityValue::Array(packed))) =
        (val.get("bones"), val.get("bindposes"), val.get("boneWeightAndIndices"))
    else {
        return None;
    };
    if *mesh == 0 || bones.is_empty() || bones.len() != poses.len() || packed.is_empty() || packed.len() % 4 != 0 {
        return None;
    }
    let bind_poses = poses.iter().map(|p| unityfs::math::Matrix4x4::try_from_unity_value(p).ok().map(|m| m.e)).collect::<Option<Vec<_>>>()?;
    let packed = packed.iter().map(|v| v.as_i64().map(|n| n as u32)).collect::<Option<Vec<u32>>>()?;
    let coord = |v: Option<&UnityValue>, axis: &str| v.and_then(|p| p.get(axis)).map(Environment::val_to_f32).unwrap_or(0.0);
    let shapes = match val.get("blendShapes") {
        Some(UnityValue::Array(list)) => list
            .iter()
            .map(|s| {
                let name = s.get("blendShapeName").and_then(UnityValue::as_str).unwrap_or_default().to_string();
                let vertices = match s.get("blendShapeVertices") {
                    Some(UnityValue::Array(vs)) => vs
                        .iter()
                        .filter_map(|v| {
                            let index = v.get("vertIndex")?.as_i64()?;
                            let p = v.get("position");
                            Some((index as u32, [coord(p, "x"), coord(p, "y"), coord(p, "z")]))
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                (name, vertices)
            })
            .collect(),
        _ => Vec::new(),
    };
    let mut fields = Vec::new();
    if let Some(weights) = val.get("blendShapeWeights") {
        float_field_paths(weights, "blendShapeWeights".to_string(), &mut fields);
    }
    let weight_fields = if fields.len() >= shapes.len() { fields.iter().take(shapes.len()).map(|f| crc32fast::hash(f.as_bytes())).collect() } else { Vec::new() };
    Some(CustomSkin { bind_poses, packed, shapes, weight_fields })
}

fn custom_skinned_renderer(val: &UnityValue, path_id: i64, blobs: &mut Vec<Vec<u8>>) -> Option<serde_json::Value> {
    let skin = custom_skin_component(val)?;
    let mut fields = std::collections::BTreeMap::new();
    for (to, from) in [("m_GameObject", "m_GameObject"), ("m_Enabled", "m_Enabled"), ("m_Mesh", "mesh"), ("m_Materials", "sharedMaterials"), ("m_Bones", "bones"), ("m_RootBone", "rootBone")] {
        if let Some(v) = val.get(from) {
            fields.insert(to.to_string(), v.clone());
        }
    }
    let mut json = process_skinned_mesh_renderer(&UnityValue::Map(fields), path_id);
    let packed: Vec<u8> = skin.packed.iter().flat_map(|p| p.to_le_bytes()).collect();
    let mut vertices: Vec<u8> = Vec::new();
    for (_, list) in &skin.shapes {
        for (index, p) in list {
            for f in [*index as f32, p[0], p[1], p[2], 0.0, 0.0, 0.0] {
                vertices.extend_from_slice(&f.to_le_bytes());
            }
        }
    }
    let custom = serde_json::json!({
        "bindPoses": skin.bind_poses.iter().map(|m| m.to_vec()).collect::<Vec<_>>(),
        "skin": push_blob(blobs, "u32", packed),
        "shapeNames": skin.shapes.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>(),
        "shapeCounts": skin.shapes.iter().map(|(_, v)| v.len()).collect::<Vec<_>>(),
        "shapeVertices": push_blob(blobs, "f32", vertices),
        "weightFields": skin.weight_fields,
    });
    json.as_object_mut()?.insert("customSkin".to_string(), custom);
    Some(json)
}

fn shader_number(value: Option<&UnityValue>) -> Option<f64> {
    match value? {
        UnityValue::Float(v) => Some(*v as f64),
        UnityValue::Double(v) => Some(*v),
        other => other.as_i64().map(|v| v as f64),
    }
}

const SHADER_PROGRAM_FIELDS: [&str; 11] = [
    "progVertex",
    "progFragment",
    "progGeometry",
    "progHull",
    "progDomain",
    "progRayTracing",
    "compressedBlob",
    "offsets",
    "compressedLengths",
    "decompressedLengths",
    "m_SubProgramBlob",
];

pub(crate) fn property_name(v: &UnityValue) -> Option<&str> {
    v.as_str().or_else(|| v.get("name")?.as_str())
}

type ShaderTags = serde_json::Map<String, serde_json::Value>;

fn shader_tags(value: Option<&UnityValue>, out: &mut ShaderTags) {
    let Some(UnityValue::Array(pairs)) = value.and_then(|v| v.get("tags")) else { return };
    for pair in pairs {
        if let (Some(key), Some(val)) = (pair.get("first").and_then(|v| v.as_str()), pair.get("second").and_then(|v| v.as_str())) {
            out.insert(key.to_lowercase(), serde_json::Value::String(val.to_string()));
        }
    }
}

fn shader_pass(tags: ShaderTags, z_write: serde_json::Value, cull: serde_json::Value, [src_blend, dst_blend]: [serde_json::Value; 2]) -> serde_json::Value {
    serde_json::json!({ "tags": tags, "zWrite": z_write, "cull": cull, "srcBlend": src_blend, "dstBlend": dst_blend })
}

const DRAWS_HIDDEN_PARTS: [f64; 2] = [5.0, 7.0];
const DRAWS_SAME_DEPTH: f64 = 3.0;

fn visible_passes(passes: Vec<(bool, serde_json::Value)>) -> Vec<serde_json::Value> {
    let has_visible = passes.iter().any(|(is_hidden, _)| !is_hidden);
    passes.into_iter().filter(|(is_hidden, _)| !is_hidden || !has_visible).map(|(_, pass)| pass).collect()
}

fn with_render_type(mut tags: ShaderTags, passes: &[serde_json::Value]) -> ShaderTags {
    if let Some(render_type) = passes.first().map(|pass| &pass["tags"]["rendertype"]).filter(|t| t.is_string()) {
        tags.entry("rendertype").or_insert_with(|| render_type.clone());
    }
    tags
}

fn parsed_shader(parsed: &UnityValue) -> (String, ShaderTags, Vec<serde_json::Value>) {
    let name = parsed.get("m_Name").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let sub = match parsed.get("m_SubShaders") {
        Some(UnityValue::Array(subs)) => subs.first(),
        _ => None,
    };
    let mut tags = ShaderTags::new();
    shader_tags(sub.and_then(|s| s.get("m_Tags")), &mut tags);
    let mut has_solid = false;
    let passes = match sub.and_then(|s| s.get("m_Passes")) {
        Some(UnityValue::Array(passes)) => passes
            .iter()
            .filter(|pass| pass.get("m_Type").and_then(|v| v.as_i64()).unwrap_or(0) == 0)
            .filter_map(|pass| {
                let state = pass.get("m_State")?;
                let mut pass_tags = tags.clone();
                shader_tags(state.get("m_Tags"), &mut pass_tags);
                let blend = state.get("rtBlend0");
                let field = |v: Option<&UnityValue>, key: &str| {
                    let value = v.and_then(|b| b.get(key));
                    serde_json::json!({
                        "val": shader_number(value.and_then(|f| f.get("val"))),
                        "name": value.and_then(|f| f.get("name")).and_then(property_name).unwrap_or(""),
                    })
                };
                let fixed = |value: &serde_json::Value| value["val"].as_f64().filter(|_| matches!(value["name"].as_str(), Some("" | "<noninit>")));
                let z_test = fixed(&field(Some(state), "zTest"));
                let is_repaint = has_solid && z_test == Some(DRAWS_SAME_DEPTH);
                let is_hidden = is_repaint || z_test.is_some_and(|v| DRAWS_HIDDEN_PARTS.contains(&v));
                let (z_write, dst_blend) = (field(Some(state), "zWrite"), field(blend, "destBlend"));
                let has_color = fixed(&field(blend, "colMask")).is_some_and(|mask| mask != 0.0);
                has_solid |= !is_hidden && has_color && fixed(&z_write).is_some_and(|v| v != 0.0) && fixed(&dst_blend) == Some(0.0);
                Some((is_hidden, shader_pass(pass_tags, z_write, field(Some(state), "culling"), [field(blend, "srcBlend"), dst_blend])))
            })
            .collect(),
        _ => Vec::new(),
    };
    let passes = visible_passes(passes);
    (name, with_render_type(tags, &passes), passes)
}

fn script_shader(val: &UnityValue) -> (String, ShaderTags, Vec<serde_json::Value>) {
    let source = match val.get("m_Script") {
        Some(UnityValue::String(s)) => s.as_bytes().to_vec(),
        Some(UnityValue::Bytes(b)) => b.clone(),
        _ => Vec::new(),
    };
    let shader = super::shaderlab::parse(&source);
    let lower_tags = |tags: &[(String, String)], out: &mut ShaderTags| {
        for (k, v) in tags {
            out.insert(k.to_lowercase(), serde_json::Value::String(v.clone()));
        }
    };
    let mut tags = ShaderTags::new();
    lower_tags(&shader.tags, &mut tags);
    let field = |value: &Option<super::shaderlab::StateValue>, default: f64| match value {
        Some(v) => serde_json::json!({ "val": v.val, "name": v.name }),
        None => serde_json::json!({ "val": default, "name": "" }),
    };
    let passes = shader
        .passes
        .iter()
        .map(|pass| {
            let mut pass_tags = tags.clone();
            lower_tags(&pass.tags, &mut pass_tags);
            let is_hidden = pass.state.z_test.as_ref().and_then(|t| t.val).is_some_and(|v| DRAWS_HIDDEN_PARTS.contains(&v));
            (is_hidden, shader_pass(pass_tags, field(&pass.state.z_write, 1.0), field(&pass.state.cull, 2.0), [field(&pass.state.src_blend, 1.0), field(&pass.state.dst_blend, 0.0)]))
        })
        .collect();
    let passes = visible_passes(passes);
    let name = if shader.name.is_empty() { val.get("m_Name").and_then(|v| v.as_str()).unwrap_or("").to_string() } else { shader.name };
    (name, with_render_type(tags, &passes), passes)
}

pub(crate) const TINTS: [&str; 3] = ["_BaseColor", "_Color", "_MainColor"];

const LIGHT_INPUTS: [&str; 4] = ["_MainLightPosition", "_MainLightColor", "_WorldSpaceLightPos0", "_LightColor0"];

const ENGINE_LIGHT_COLORS: [&str; 3] = ["_MainLightColor", "_LightColor0", "_AdditionalLightsColor"];

const LAYERED_TOON: [&str; 4] = ["_DefMap", "_ShadeMap", "_RampMap", "_ShaderType"];
const SHADE_OFFSET: [&str; 2] = ["_DefMap", "_ShadeMap"];
const BAND_HIGHLIGHT: [&str; 2] = ["_DefMap", "_SpecularThreshold"];
const MASKED_GLOW: [&str; 4] = ["_DefMap", "_DefValue", "_EmissionColor", "_EmissionAlbedoScale"];

fn default_color(prop: &UnityValue) -> Option<[f64; 3]> {
    let number = |v: Option<&UnityValue>| match v {
        Some(UnityValue::Float(v)) => Some(f64::from(*v)),
        Some(UnityValue::Double(v)) => Some(*v),
        _ => None,
    };
    let at = |i: usize| match prop.get("m_DefValue") {
        Some(UnityValue::Array(items)) => number(items.get(i)),
        _ => number(prop.get(&format!("m_DefValue[{i}]"))),
    };
    Some([at(0)?, at(1)?, at(2)?])
}

struct ShaderInputs {
    used: std::collections::HashSet<String>,
    declared: Vec<(String, i64)>,
    defaults: std::collections::HashMap<String, [f64; 3]>,
}

impl ShaderInputs {
    const NO_SCALE_OFFSET: i64 = 4;
    const HDR: i64 = 16;

    fn read(parsed: &UnityValue) -> Option<Self> {
        let list = |value: Option<&UnityValue>| match value {
            Some(UnityValue::Array(items)) => items.clone(),
            _ => Vec::new(),
        };
        let passes = list(list(parsed.get("m_SubShaders")).first().and_then(|sub| sub.get("m_Passes")));
        let used: std::collections::HashSet<String> = passes
            .iter()
            .flat_map(|pass| list(pass.get("m_NameIndices")))
            .filter_map(|entry| Some(property_name(entry.get("first")?)?.to_string()))
            .collect();
        let props = list(parsed.get("m_PropInfo").and_then(|info| info.get("m_Props")));
        let defaults = props.iter().filter_map(|p| Some((property_name(p.get("m_Name")?)?.to_string(), default_color(p)?))).collect();
        let declared = props
            .iter()
            .filter_map(|p| Some((property_name(p.get("m_Name")?)?.to_string(), p.get("m_Flags").and_then(|f| f.as_i64()).unwrap_or(0))))
            .collect();
        (!used.is_empty()).then_some(Self { used, declared, defaults })
    }

    fn reads(&self, name: &str) -> bool {
        self.used.contains(name)
    }

    fn flags(&self, name: &str) -> Option<i64> {
        self.declared.iter().find(|(n, _)| n == name).map(|(_, flags)| *flags)
    }

    fn declares(&self, names: &[&str]) -> bool {
        names.iter().all(|name| self.flags(name).is_some())
    }

    fn tints(&self) -> Vec<serde_json::Value> {
        let is_listed = TINTS.iter().any(|name| self.reads(name));
        let is_read = |name: &str| if is_listed { self.reads(name) } else { self.flags(name).is_some() };
        let is_hdr = |name: &str| self.flags(name).unwrap_or(0) & Self::HDR != 0;
        let is_custom_lit = self.has_custom_light();
        let describe = |name: &&str| {
            let mut tint = serde_json::json!({ "name": name, "hdr": is_hdr(name) });
            let neutral = self.defaults.get(*name).filter(|rgb| is_custom_lit && rgb.iter().all(|&v| v > 0.0 && v <= 1.0) && rgb.iter().any(|&v| v < 1.0));
            if let Some(neutral) = neutral {
                tint["neutral"] = serde_json::json!(neutral);
            }
            tint
        };
        TINTS.iter().filter(|name| is_read(name)).map(describe).collect()
    }

    fn has_custom_light(&self) -> bool {
        let is_custom = |name: &String| name.ends_with("LightColor") && !name.starts_with("unity_") && self.flags(name).is_none();
        !ENGINE_LIGHT_COLORS.iter().any(|name| self.reads(name)) && self.used.iter().any(is_custom)
    }

    fn only_glows(&self) -> bool {
        self.reads("_EmissionColor") && self.flags("_EmissionMap").is_none() && self.tints().is_empty() && !LIGHT_INPUTS.iter().any(|name| self.reads(name))
    }

    fn tiled_textures(&self) -> Vec<&str> {
        if !self.reads("_Tiling") || !self.reads("_Offset") {
            return Vec::new();
        }
        self.declared.iter().filter(|(_, flags)| flags & Self::NO_SCALE_OFFSET != 0).map(|(name, _)| name.as_str()).collect()
    }
}

fn process_shader(val: &UnityValue, path_id: i64) -> serde_json::Value {
    let (name, tags, passes) = match val.get("m_ParsedForm") {
        Some(parsed) => parsed_shader(parsed),
        None => script_shader(val),
    };
    let inputs = val.get("m_ParsedForm").and_then(ShaderInputs::read);
    serde_json::json!({
        "path_id": path_id.to_string(),
        "name": name,
        "tags": tags,
        "passes": passes,
        "tints": inputs.as_ref().map(ShaderInputs::tints),
        "onlyGlows": inputs.as_ref().is_some_and(ShaderInputs::only_glows),
        "tiled": inputs.as_ref().map(ShaderInputs::tiled_textures).unwrap_or_default(),
        "layeredToon": inputs.as_ref().is_some_and(|inputs| inputs.declares(&LAYERED_TOON)),
        "shadeOffset": inputs.as_ref().is_some_and(|inputs| inputs.declares(&SHADE_OFFSET)),
        "bandHighlight": inputs.as_ref().is_some_and(|inputs| inputs.declares(&BAND_HIGHLIGHT)),
        "masksGlow": inputs.as_ref().is_some_and(|inputs| inputs.declares(&MASKED_GLOW)),
    })
}

const SHADER_STAGE_FIELDS: [&str; 7] = ["progVertex", "progFragment", "progGeometry", "progHull", "progDomain", "progRayTracing", "m_PropInfo"];

pub(crate) fn files_by_name(asset_manager: &AssetManager) -> Vec<(&String, &SerializedFile)> {
    let mut files: Vec<_> = asset_manager.files.iter().collect();
    files.sort_by_key(|(name, _)| *name);
    files
}

fn blends_by_alpha(pass: &serde_json::Value) -> bool {
    let fixed = |state: &serde_json::Value| state["val"].as_f64().filter(|_| matches!(state["name"].as_str(), Some("" | "<noninit>")));
    matches!(fixed(&pass["srcBlend"]), Some(1.0 | 5.0)) && fixed(&pass["dstBlend"]) == Some(10.0)
}

pub(crate) fn read_shader(asset_manager: &AssetManager, asset_name: &str, path_id: i64) -> Result<serde_json::Value, String> {
    let value = asset_manager.read_object_skipping(asset_name, 0, path_id, &SHADER_PROGRAM_FIELDS)?;
    let mut json = process_shader(&value, path_id);
    let is_opaque = json["tags"]["rendertype"].as_str().is_some_and(|t| t.eq_ignore_ascii_case("opaque"));
    if is_opaque {
        let is_blended = json["passes"].as_array().is_some_and(|passes| passes.iter().any(blends_by_alpha));
        let skipped: Vec<&str> = SHADER_STAGE_FIELDS.into_iter().filter(|name| !is_blended || *name != "progVertex").collect();
        let full = asset_manager.read_object_skipping(asset_name, 0, path_id, &skipped);
        json["flatAlpha"] = (is_blended && full.as_ref().is_ok_and(unityfs::shader::has_flat_alpha)).into();
        let discards = full.map(|value| unityfs::shader::source_discards(&value)).unwrap_or_default();
        json["discards"] = discards.any.into();
        json["cutsOut"] = discards.all.into();
        json["doublesBase"] = discards.doubles.into();
    }
    Ok(json)
}

fn collect_pptr_path_ids(value: &UnityValue, path_ids: &mut std::collections::HashSet<i64>) {
    match value {
        UnityValue::PPtr { path_id, .. } => {
            if *path_id != 0 {
                path_ids.insert(*path_id);
            }
        }
        UnityValue::Array(arr) => {
            for v in arr {
                collect_pptr_path_ids(v, path_ids);
            }
        }
        UnityValue::Map(map) => {
            for v in map.values() {
                collect_pptr_path_ids(v, path_ids);
            }
        }
        _ => {}
    }
}

fn process_texture2d(val: &UnityValue, path_id: i64, _asset_manager: &AssetManager, _referenced_textures: &std::collections::HashSet<i64>) -> serde_json::Value {
    let mut json = unity_value_to_json(val);
    if let serde_json::Value::Object(ref mut map) = json {
        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
        map.remove("image_data");
    }
    json
}

pub fn preprocess_avatar_json(json: &mut serde_json::Value) {
    let m_avatar = match json.get("m_Avatar") {
        Some(v) => v,
        None => return,
    };
    let skeleton_data = match m_avatar.get("m_AvatarSkeleton").and_then(|v| v.get("data")) {
        Some(v) => v,
        None => return,
    };
    let m_id = match skeleton_data.get("m_ID").and_then(|v| v.as_array()) {
        Some(v) => v,
        None => return,
    };
    let human_data = match m_avatar.get("m_Human").and_then(|v| v.get("data")) {
        Some(v) => v,
        None => return,
    };
    let m_human_bone_index = match human_data.get("m_HumanBoneIndex").and_then(|v| v.as_array()) {
        Some(v) => v,
        None => return,
    };
    let hsia = match m_avatar.get("m_HumanSkeletonIndexArray").and_then(|v| v.as_array()) {
        Some(v) => v,
        None => return,
    };
    let left_hand_bone_index = human_data.get("m_LeftHand")
        .and_then(|v| v.get("data"))
        .and_then(|v| v.get("m_HandBoneIndex"))
        .and_then(|v| v.as_array());
    let right_hand_bone_index = human_data.get("m_RightHand")
        .and_then(|v| v.get("data"))
        .and_then(|v| v.get("m_HandBoneIndex"))
        .and_then(|v| v.as_array());
    let axes_array = human_data.get("m_Skeleton")
        .and_then(|v| v.get("data"))
        .and_then(|v| v.get("m_AxesArray"))
        .and_then(|v| v.as_array());
    let human_skeleton_nodes = human_data.get("m_Skeleton")
        .and_then(|v| v.get("data"))
        .and_then(|v| v.get("m_Node"))
        .and_then(|v| v.as_array());
    let tos = match json.get("m_TOS").and_then(|v| v.as_array()) {
        Some(v) => v,
        None => return,
    };
    let mut tos_map = HashMap::new();
    for entry in tos {
        if let Some(arr) = entry.as_array() {
            if arr.len() == 2 {
                let key = match &arr[0] {
                    serde_json::Value::Number(n) => n.as_u64().unwrap_or(0).to_string(),
                    serde_json::Value::String(s) => s.clone(),
                    _ => continue,
                };
                let val = arr[1].as_str().unwrap_or("").to_string();
                tos_map.insert(key, val);
            }
        } else if let Some(obj) = entry.as_object() {
            let key = obj.get("first").or(obj.get("m_First"))
                .and_then(|v| match v {
                    serde_json::Value::Number(n) => Some(n.as_u64().unwrap_or(0).to_string()),
                    serde_json::Value::String(s) => Some(s.clone()),
                    _ => None,
                });
            let val = obj.get("second").or(obj.get("m_Second"))
                .and_then(|v| v.as_str())
                .unwrap_or("").to_string();
            if let Some(k) = key {
                tos_map.insert(k, val);
            }
        }
    }
    let mut humanoid_bones = serde_json::Map::new();
    let resolve_bone = |rig_node_idx: i64| -> Option<serde_json::Value> {
        if rig_node_idx < 0 { return None; }
        let skeleton_node_idx = if rig_node_idx < hsia.len() as i64 {
            hsia[rig_node_idx as usize].as_i64().unwrap_or(-1)
        } else {
            rig_node_idx
        };
        if skeleton_node_idx < 0 || skeleton_node_idx >= m_id.len() as i64 {
            return None;
        }
        let hash_str = m_id[skeleton_node_idx as usize].as_u64().unwrap_or(0).to_string();
        let path = tos_map.get(&hash_str)?.clone();
        let mut pre_q = serde_json::json!({ "w": 1.0, "x": 0.0, "y": 0.0, "z": 0.0 });
        let mut post_q = serde_json::json!({ "w": 1.0, "x": 0.0, "y": 0.0, "z": 0.0 });
        let mut limit_min = serde_json::json!({ "x": 0.0, "y": 0.0, "z": 0.0 });
        let mut limit_max = serde_json::json!({ "x": 0.0, "y": 0.0, "z": 0.0 });
        if let (Some(nodes), Some(axes)) = (human_skeleton_nodes, axes_array) {
            if rig_node_idx < nodes.len() as i64 {
                if let Some(axes_id_val) = nodes[rig_node_idx as usize].get("m_AxesId") {
                    let axes_id = axes_id_val.as_i64().unwrap_or(-1);
                    if axes_id >= 0 && axes_id < axes.len() as i64 {
                        let axis_data = &axes[axes_id as usize];
                        if let Some(pq) = axis_data.get("m_PreQ") { pre_q = pq.clone(); }
                        if let Some(poq) = axis_data.get("m_PostQ") { post_q = poq.clone(); }
                        if let Some(limit) = axis_data.get("m_Limit") {
                            if let Some(min) = limit.get("m_Min") { limit_min = min.clone(); }
                            if let Some(max) = limit.get("m_Max") { limit_max = max.clone(); }
                        }
                    }
                }
            }
        }
        Some(serde_json::json!({
            "bone_path": path,
            "preQ": pre_q,
            "postQ": post_q,
            "limitMin": limit_min,
            "limitMax": limit_max
        }))
    };
    for (i, val) in m_human_bone_index.iter().enumerate() {
        let rig_node_idx = val.as_i64().unwrap_or(-1);
        let standard_bone_idx = match i {
            0 => 0,  
            1 => 1,  
            2 => 2,  
            3 => 3,  
            4 => 4,  
            5 => 5,  
            6 => 6,  
            7 => 7,  
            8 => 8,  
            9 => 54, 
            10 => 9,  
            11 => 10, 
            12 => 11, 
            13 => 12, 
            14 => 13, 
            15 => 14, 
            16 => 15, 
            17 => 16, 
            18 => 17, 
            19 => 18, 
            20 => 19, 
            21 => 20, 
            22 => 21, 
            23 => 22, 
            24 => 23, 
            _ => continue,
        };
        if let Some(bone_info) = resolve_bone(rig_node_idx) {
            humanoid_bones.insert(standard_bone_idx.to_string(), bone_info);
        }
    }
    if let Some(left_hand_arr) = left_hand_bone_index {
        for (i, val) in left_hand_arr.iter().enumerate() {
            let rig_node_idx = val.as_i64().unwrap_or(-1);
            let standard_bone_idx = 24 + i;
            if let Some(bone_info) = resolve_bone(rig_node_idx) {
                humanoid_bones.insert(standard_bone_idx.to_string(), bone_info);
            }
        }
    }
    if let Some(right_hand_arr) = right_hand_bone_index {
        for (i, val) in right_hand_arr.iter().enumerate() {
            let rig_node_idx = val.as_i64().unwrap_or(-1);
            let standard_bone_idx = 39 + i;
            if let Some(bone_info) = resolve_bone(rig_node_idx) {
                humanoid_bones.insert(standard_bone_idx.to_string(), bone_info);
            }
        }
    }
    if let serde_json::Value::Object(map) = json {
        map.insert("humanoidBones".to_string(), serde_json::Value::Object(humanoid_bones));
    }
}

enum FirstPass {
    Json(serde_json::Value),
    Script(Option<String>),
    Material(std::collections::HashSet<i64>),
    Renderer { materials: std::collections::HashSet<i64>, mesh: Option<i64> },
}

fn first_pass(class_id: i32, unity_value: &UnityValue) -> FirstPass {
    let text = |key: &str| match unity_value.get(key) {
        Some(UnityValue::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    match class_id {
        1 | 4 | RECT_TRANSFORM => FirstPass::Json(unity_value_to_json(unity_value)),
        115 => FirstPass::Script(text("m_Name").or_else(|| text("m_ClassName"))),
        21 => {
            let mut refs = std::collections::HashSet::new();
            collect_pptr_path_ids(unity_value, &mut refs);
            FirstPass::Material(refs)
        }
        _ => {
            let mut materials = std::collections::HashSet::new();
            if class_id != 33 {
                if let Some(m) = unity_value.get("m_Materials") {
                    collect_pptr_path_ids(m, &mut materials);
                }
            }
            let mesh = match unity_value.get("m_Mesh") {
                Some(UnityValue::PPtr { path_id, .. }) if *path_id != 0 => Some(*path_id),
                _ => None,
            };
            FirstPass::Renderer { materials, mesh }
        }
    }
}

fn base_name(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)
}

pub(crate) fn load_asset_manager(data: Vec<u8>, name: Option<String>, raw_files: Vec<(String, Vec<u8>)>) -> Option<AssetManager> {
    let name = name.as_deref().map(base_name).filter(|n| !n.is_empty()).unwrap_or("serializedfile").to_string();
    let mut asset_manager = AssetManager::from_bytes(data, &name).ok()?;
    for (raw_name, raw_data) in raw_files {
        asset_manager.add_raw_file(base_name(&raw_name).to_string(), raw_data);
    }
    Some(asset_manager)
}

const CLIP_FILE_CLASSES: [i32; 4] = [1, 4, RECT_TRANSFORM, 74];

fn check_file(path: &std::path::Path) -> Result<(), String> {
    let prefab = unityfs::prefab::split_path(path);
    let file = prefab.as_ref().map_or(path, |(file, _)| file.as_path());
    std::fs::metadata(file).map(|_| ()).map_err(|e| e.to_string())
}

impl Environment {
    pub fn new(data: Vec<u8>, name: Option<String>, raw_files: Vec<(String, Vec<u8>)>) -> Self {
        Self::from_asset_manager(load_asset_manager(data, name, raw_files), false)
    }

    pub fn open_path(path: &std::path::Path) -> Result<Self, String> {
        check_file(path)?;
        Ok(Self::from_asset_manager(AssetManager::open_path(path).ok(), false))
    }

    pub fn open_path_lazy_clips(path: &std::path::Path) -> Result<Self, String> {
        check_file(path)?;
        Ok(Self::from_asset_manager(AssetManager::open_path(path).ok(), true))
    }

    pub fn open_reachable_lazy_clips(path: &std::path::Path, targets: std::collections::HashSet<(String, i64)>) -> Result<Self, String> {
        check_file(path)?;
        Ok(Self::from_asset_manager(AssetManager::open_reachable(path, targets).ok(), true))
    }

    pub fn open_clips(path: &std::path::Path) -> Result<Self, String> {
        check_file(path)?;
        Ok(Self::from_clip_file(AssetManager::open_numbered(path, &CLIP_FILE_CLASSES).ok(), false))
    }

    pub fn open_clips_lazy(path: &std::path::Path) -> Result<Self, String> {
        check_file(path)?;
        Ok(Self::from_clip_file(AssetManager::open_numbered(path, &CLIP_FILE_CLASSES).ok(), true))
    }

    fn from_clip_file(asset_manager: Option<AssetManager>, lazy: bool) -> Self {
        let mut env = Self::from_objects(asset_manager, lazy, |class_id| CLIP_FILE_CLASSES.contains(&class_id));
        env.objects.retain(|o| matches!(o, ClassType::AnimationClip(_)));
        env
    }

    fn from_asset_manager(asset_manager: Option<AssetManager>, lazy: bool) -> Self {
        Self::from_objects(asset_manager, lazy, |_| true)
    }

    fn from_objects(asset_manager: Option<AssetManager>, lazy: bool, reads: impl Fn(i32) -> bool) -> Self {
        let mut objects: Vec<ClassType> = Vec::new();
        let mut blobs: Vec<Vec<u8>> = Vec::new();
        let mut object_hash = HashMap::new();
        let (loaded, asset_manager) = match asset_manager {
            Some(am) => (true, am),
            None => (false, AssetManager::new()),
        };
        let mut referenced_textures = std::collections::HashSet::new();
        let mut mesh_ids: Vec<i64> = Vec::new();
        let mut material_refs: HashMap<i64, std::collections::HashSet<i64>> = HashMap::new();
        let mut renderer_materials = std::collections::HashSet::new();
        let mut lazy_clips = Vec::new();
        if loaded {
            let mut game_objects_map = HashMap::new();
            let mut transforms_map = HashMap::new();
            let mut mono_script_class_map = HashMap::new();
            let mut referenced_meshes = std::collections::HashSet::new();
            let items: Vec<_> = files_by_name(&asset_manager).into_iter().rev().flat_map(|(name, sf)| sf.objects.iter().map(move |o| (name, sf, o))).filter(|(_, _, o)| reads(o.class_id)).collect();
            let scanned: Vec<(i32, i64, FirstPass)> = items
                .par_iter()
                .filter(|(_, _, o)| matches!(o.class_id, 1 | 4 | RECT_TRANSFORM | 115 | 21 | 23 | 33 | 137))
                .filter_map(|&(asset_name, _, obj_info)| {
                    unityfs::pressure::check().ok()?;
                    let unity_value = asset_manager.read_object_value(asset_name, 0, obj_info.path_id).ok()?;
                    Some((obj_info.class_id, obj_info.path_id, first_pass(obj_info.class_id, &unity_value)))
                })
                .collect();
            for (class_id, path_id, pass) in scanned {
                match pass {
                    FirstPass::Json(json) if class_id == 1 => {
                        game_objects_map.insert(path_id, json);
                    }
                    FirstPass::Json(json) => {
                        transforms_map.insert(path_id, json);
                    }
                    FirstPass::Script(Some(name)) => {
                        mono_script_class_map.insert(path_id, name);
                    }
                    FirstPass::Script(None) => {}
                    FirstPass::Material(refs) => {
                        referenced_textures.extend(refs.iter().copied());
                        material_refs.entry(path_id).or_default().extend(refs);
                    }
                    FirstPass::Renderer { materials, mesh } => {
                        renderer_materials.extend(materials);
                        referenced_meshes.extend(mesh);
                    }
                }
            }
            if items.iter().any(|(_, _, o)| o.class_id == RECT_TRANSFORM) {
                let classes: HashMap<i64, i32> = items.iter().map(|(_, _, o)| (o.path_id, o.class_id)).collect();
                super::rects::settle(&mut transforms_map, &game_objects_map, &classes);
            }
            let has_cloth = items.iter().any(|(_, _, o)| o.class_id == CLOTH);
            let results: Vec<(Vec<ClassType>, Vec<Vec<u8>>, Option<LazyClip>)> = items
                .par_iter()
                .map(|&(asset_name, sf, obj_info)| {
                    let mut objects: Vec<ClassType> = Vec::new();
                    let mut blobs: Vec<Vec<u8>> = Vec::new();
                    let mut lazy_clip = None;
                    let mut run = || {
                    let class_id = obj_info.class_id;
                    let path_id = obj_info.path_id;
                    if unityfs::pressure::check().is_err() {
                        return;
                    }
                    if class_id == 1 {
                        if let Some(mut json) = game_objects_map.get(&path_id).cloned() {
                            if let serde_json::Value::Object(ref mut map) = json {
                                map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                            }
                            objects.push(ClassType::GameObject(json));
                            return;
                        }
                    } else if class_id == 4 || class_id == RECT_TRANSFORM {
                        if let Some(mut json) = transforms_map.get(&path_id).cloned() {
                            if let serde_json::Value::Object(ref mut map) = json {
                                map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                            }
                            objects.push(ClassType::Transform(json));
                            return;
                        }
                    }
                    if !USED_CLASS_IDS.contains(&class_id) || (!has_cloth && matches!(class_id, SPHERE_COLLIDER | CAPSULE_COLLIDER)) {
                        objects.push(ClassType::Unknown { path_id, class_id });
                        return;
                    }
                    if class_id == 48 {
                        objects.push(match read_shader(&asset_manager, asset_name, path_id) {
                            Ok(json) => ClassType::Shader(json),
                            Err(_) => ClassType::Unknown { path_id, class_id },
                        });
                        return;
                    }
                    let skip: &[&str] = match class_id {
                        74 if lazy => &CLIP_BODY_FIELDS,
                        _ => &[],
                    };
                    let packed: &[&str] = if class_id == 43 { &MESH_PACKED_FIELDS } else { &[] };
                    match asset_manager.read_object_with(asset_name, 0, path_id, skip, packed) {
                        Err(e) => {
                            log_debug!("Error reading object (class_id={}, path_id={}): {}", class_id, path_id, e);
                            objects.push(ClassType::Unknown { path_id, class_id });
                        }
                        Ok(unity_value) => {
                            match class_id {
                                1 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(ClassType::GameObject(json));
                                }
                                4 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(ClassType::Transform(json));
                                }
                                21 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(ClassType::Material(json));
                                }
                                43 => {
                                    let mut resolved_value = unity_value;
                                    attach_stream_data(&asset_manager, &mut resolved_value);
                                    if let Ok(mesh) = Mesh::read(&resolved_value, &sf.unity_version) {
                                        let json = process_mesh(&mesh, &resolved_value, path_id);
                                        objects.push(ClassType::Mesh(json));
                                        if !referenced_meshes.contains(&path_id) {
                                            log_debug!("Loaded unreferenced mesh as fallback in Environment: name='{}', path_id={}", mesh.m_Name, path_id);
                                        }
                                    }
                                }
                                33 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                        if let Some(mesh_ptr) = unity_value.get("m_Mesh") {
                                            if let UnityValue::PPtr { file_id: m_file_id, path_id: m_path_id } = mesh_ptr {
                                                map.insert("mesh_path_id".to_string(), serde_json::Value::String(m_path_id.to_string()));
                                                map.insert("mesh_file_id".to_string(), serde_json::Value::Number(serde_json::Number::from(*m_file_id)));
                                            }
                                        }
                                    }
                                    objects.push(ClassType::MeshFilter(json));
                                }
                                205 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(ClassType::LODGroup(json));
                                }
                                23 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(ClassType::MeshRenderer(json));
                                }
                                137 => {
                                    let json = process_skinned_mesh_renderer(&unity_value, path_id);
                                    objects.push(ClassType::SkinnedMeshRenderer(json));
                                }
                                28 => {
                                    let json = process_texture2d(&unity_value, path_id, &asset_manager, &referenced_textures);
                                    objects.push(ClassType::Texture2D(json));
                                }
                                74 if lazy => {
                                    let name = unity_value.get("m_Name").and_then(UnityValue::as_str).unwrap_or_default().to_string();
                                    lazy_clip = Some(LazyClip { asset_name: asset_name.clone(), path_id, name });
                                    objects.push(ClassType::Unknown { path_id, class_id });
                                }
                                74 => {
                                    objects.push(ClassType::AnimationClip(clip_json(&unity_value, path_id, &mut blobs)));
                                }
                                CLOTH | SPHERE_COLLIDER | CAPSULE_COLLIDER | PARENT_CONSTRAINT | POSITION_CONSTRAINT | ROTATION_CONSTRAINT | SCALE_CONSTRAINT | AIM_CONSTRAINT | LOOK_AT_CONSTRAINT | SPRITE_RENDERER | LIGHT | LIGHTMAP_SETTINGS => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(match class_id {
                                        CLOTH => ClassType::Cloth(json),
                                        SPHERE_COLLIDER => ClassType::SphereCollider(json),
                                        CAPSULE_COLLIDER => ClassType::CapsuleCollider(json),
                                        PARENT_CONSTRAINT => ClassType::ParentConstraint(json),
                                        POSITION_CONSTRAINT => ClassType::PositionConstraint(json),
                                        ROTATION_CONSTRAINT => ClassType::RotationConstraint(json),
                                        AIM_CONSTRAINT => ClassType::AimConstraint(json),
                                        LOOK_AT_CONSTRAINT => ClassType::LookAtConstraint(json),
                                        SPRITE_RENDERER => ClassType::SpriteRenderer(json),
                                        LIGHT => ClassType::Light(json),
                                        LIGHTMAP_SETTINGS => ClassType::LightmapSettings(json),
                                        _ => ClassType::ScaleConstraint(json),
                                    });
                                }
                                SPRITE => objects.push(match super::sprites::sprite_json(&unity_value, path_id, &sf.unity_version) {
                                    Some(json) => ClassType::Sprite(json),
                                    None => ClassType::Unknown { path_id, class_id },
                                }),
                                SPRITE_ATLAS => objects.push(match super::sprites::atlas_json(&unity_value, path_id) {
                                    Some(json) => ClassType::SpriteAtlas(json),
                                    None => ClassType::Unknown { path_id, class_id },
                                }),
                                95 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    objects.push(ClassType::Animator(json));
                                }
                                90 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    preprocess_avatar_json(&mut json);
                                    objects.push(ClassType::Avatar(json));
                                }
                                114 => {
                                    let mut json = unity_value_to_json(&unity_value);
                                    if let serde_json::Value::Object(ref mut map) = json {
                                        map.insert("path_id".to_string(), serde_json::Value::String(path_id.to_string()));
                                    }
                                    let mut handled = false;
                                    if let Some(script_ptr) = unity_value.get("m_Script") {
                                        if let UnityValue::PPtr { path_id: script_path_id, .. } = script_ptr {
                                            if let Some(script_name) = mono_script_class_map.get(script_path_id) {
                                                let script_name_lower = script_name.to_lowercase();
                                                if script_name_lower == "springbone" {
                                                    objects.push(ClassType::SpringBone(json.clone()));
                                                    handled = true;
                                                } else if script_name_lower == "dynamicbone" {
                                                    objects.push(ClassType::DynamicBone(json.clone()));
                                                    handled = true;
                                                } else if script_name_lower == "dynamicbonecollider" {
                                                    objects.push(ClassType::DynamicBoneCollider(json.clone()));
                                                    handled = true;
                                                } else if script_name_lower == "dynamicboneplanecollider" {
                                                    objects.push(ClassType::DynamicBonePlaneCollider(json.clone()));
                                                    handled = true;
                                                }
                                            }
                                        }
                                    }
                                    if !handled {
                                        if let Some(renderer) = custom_skinned_renderer(&unity_value, path_id, &mut blobs) {
                                            objects.push(ClassType::SkinnedMeshRenderer(renderer));
                                            return;
                                        }
                                        match dynamic_bone_kind(&unity_value) {
                                            Some(DynamicBoneKind::Bone) => objects.push(ClassType::DynamicBone(json)),
                                            Some(DynamicBoneKind::Collider) => objects.push(ClassType::DynamicBoneCollider(json)),
                                            Some(DynamicBoneKind::PlaneCollider) => objects.push(ClassType::DynamicBonePlaneCollider(json)),
                                            Some(DynamicBoneKind::SwingBone) => objects.push(ClassType::SwingBone(json)),
                                            Some(DynamicBoneKind::SwingCollider) => objects.push(ClassType::SwingCollider(json)),
                                            Some(DynamicBoneKind::SwingChains) => objects.push(ClassType::SwingChains(json)),
                                            Some(DynamicBoneKind::SwingHelper) => objects.push(ClassType::SwingHelper(json)),
                                            Some(DynamicBoneKind::SpringBone) => objects.push(ClassType::SpringBone(json)),
                                            Some(DynamicBoneKind::SpringManager) => objects.push(ClassType::SpringManager(json)),
                                            Some(DynamicBoneKind::SpringSphereCollider) => objects.push(ClassType::SpringSphereCollider(json)),
                                            Some(DynamicBoneKind::SpringCapsuleCollider) => objects.push(ClassType::SpringCapsuleCollider(json)),
                                            Some(DynamicBoneKind::SpringPanelCollider) => objects.push(ClassType::SpringPanelCollider(json)),
                                            Some(DynamicBoneKind::MagicaCloth) => objects.push(ClassType::MagicaCloth(json)),
                                            Some(DynamicBoneKind::PartTexture) => objects.push(ClassType::PartTexture(json)),
                                            Some(DynamicBoneKind::MagicaCollider) => {
                                                if let Some(UnityValue::PPtr { path_id: script, .. }) = unity_value.get("m_Script") {
                                                    json["script"] = serde_json::json!(mono_script_class_map.get(script));
                                                }
                                                objects.push(ClassType::MagicaCollider(json));
                                            }
                                            None => objects.push(ClassType::Unknown { path_id, class_id: 114 }),
                                        }
                                    }
                                }
                                _ => {
                                    objects.push(ClassType::Unknown { path_id, class_id: class_id });
                                }
                            }
                        }
                    }
                };
                    run();
                    (objects, blobs, lazy_clip)
                })
                .collect();
            for (mut found, local, lazy_clip) in results {
                lazy_clips.extend(lazy_clip);
                if !local.is_empty() {
                    let offset = blobs.len();
                    for obj in found.iter_mut() {
                        if let ClassType::AnimationClip(json) | ClassType::SkinnedMeshRenderer(json) = obj {
                            shift_blobs(json, offset);
                        }
                    }
                    blobs.extend(local);
                }
                objects.extend(found);
            }
            for o in &objects {
                if let ClassType::SkinnedMeshRenderer(json) = o {
                    if json.get("customSkin").is_some() {
                        renderer_materials.extend(json["m_Materials"].as_array().into_iter().flatten().filter_map(|m| m["path_id"].as_str()?.parse::<i64>().ok()));
                        if json["mesh_file_id"].as_i64() == Some(0) {
                            referenced_meshes.extend(json["mesh_path_id"].as_str().and_then(|p| p.parse::<i64>().ok()));
                        }
                    }
                }
            }
            fn get_transform_path(
                tr_id: i64,
                transforms: &HashMap<i64, serde_json::Value>,
                game_objects: &HashMap<i64, serde_json::Value>,
                memo: &mut HashMap<i64, String>,
                visiting: &mut std::collections::HashSet<i64>,
            ) -> String {
                if let Some(path) = memo.get(&tr_id) {
                    return path.clone();
                }
                if !visiting.insert(tr_id) {
                    return "".to_string();
                }
                let path = if let Some(tr) = transforms.get(&tr_id) {
                    let go_id = tr["m_GameObject"]["path_id"]
                        .as_str()
                        .and_then(|s| s.parse::<i64>().ok())
                        .unwrap_or(0);
                    let go_name = if let Some(go) = game_objects.get(&go_id) {
                        go["name"].as_str().unwrap_or("").to_string()
                    } else {
                        "".to_string()
                    };
                    let father_id = tr["m_Father"]["path_id"]
                        .as_str()
                        .and_then(|s| s.parse::<i64>().ok())
                        .unwrap_or(0);
                    if father_id != 0 {
                        let parent_path = get_transform_path(father_id, transforms, game_objects, memo, visiting);
                        if parent_path.is_empty() {
                            go_name
                        } else {
                            format!("{}/{}", parent_path, go_name)
                        }
                    } else {
                        go_name
                    }
                } else {
                    "".to_string()
                };
                visiting.remove(&tr_id);
                memo.insert(tr_id, path.clone());
                path
            }
            fn parse_path_id(val: &serde_json::Value) -> i64 {
                val["path_id"]
                    .as_str()
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0)
            }
            let mut memo = HashMap::new();
            let mut visiting = std::collections::HashSet::new();
            for obj in objects.iter() {
                if let ClassType::Transform(val) = obj {
                    let tr_id = parse_path_id(val);
                    let path = get_transform_path(tr_id, &transforms_map, &game_objects_map, &mut memo, &mut visiting);
                    if !path.is_empty() {
                        let hash = crc32fast::hash(path.as_bytes());
                        object_hash.insert(hash.to_string(), path.clone());
                        let mut current_suffix = &path[..];
                        while let Some(pos) = current_suffix.find('/') {
                            current_suffix = &current_suffix[pos + 1..];
                            if !current_suffix.is_empty() {
                                let suffix_hash = crc32fast::hash(current_suffix.as_bytes());
                                object_hash.insert(suffix_hash.to_string(), current_suffix.to_string());
                            }
                        }
                    }
                }
            }
            if !objects.iter().any(|o| matches!(o, ClassType::Animator(_))) {
                let mut next_id = i64::MIN / 2;
                for (avatar, animator) in super::humanoid::synthesize(&transforms_map, &game_objects_map, &mut next_id) {
                    objects.push(ClassType::Avatar(avatar));
                    objects.push(ClassType::Animator(animator));
                }
            }
            mesh_ids = referenced_meshes.into_iter().collect();
            std::thread::spawn(move || drop((game_objects_map, transforms_map, memo)));
        }
        Self {
            objects,
            object_hash,
            asset_manager,
            mesh_cache: Mutex::new(HashMap::new()),
            mesh_ids,
            blobs,
            material_refs,
            renderer_materials,
            lazy_clips,
        }
    }

    pub fn lazy_clips(&self) -> &[LazyClip] {
        &self.lazy_clips
    }

    pub fn clip_packet(&self, path_id: i64) -> Result<(String, Vec<Vec<u8>>), String> {
        let clip = self.lazy_clips.iter().find(|c| c.path_id == path_id).ok_or_else(|| format!("unknown clip: {}", path_id))?;
        let unity_value = self.asset_manager.read_object_value(&clip.asset_name, 0, path_id)?;
        let mut blobs = Vec::new();
        let json = clip_json(&unity_value, path_id, &mut blobs);
        let text = serde_json::to_string(&ClassType::AnimationClip(json)).map_err(|e| e.to_string())?;
        Ok((text, blobs))
    }

    pub fn path_hashes(&self) -> impl Iterator<Item = u32> + '_ {
        self.object_hash.keys().filter_map(|k| k.parse::<u32>().ok())
    }

    pub fn has_humanoid_avatar(&self) -> bool {
        self.objects.iter().any(|o| match o {
            ClassType::Avatar(json) => json.get("humanoidBones").and_then(|b| b.as_object()).is_some_and(|b| !b.is_empty()),
            _ => false,
        })
    }

    pub fn weight_fields(&self) -> impl Iterator<Item = u32> + '_ {
        self.objects.iter().filter_map(|o| match o {
            ClassType::SkinnedMeshRenderer(json) => json.pointer("/customSkin/weightFields")?.as_array(),
            _ => None,
        }).flatten().filter_map(|v| v.as_u64().map(|v| v as u32))
    }

    pub fn has_synthetic_avatar(&self) -> bool {
        self.objects.iter().any(|o| matches!(o, ClassType::Avatar(json) if json.get("synthetic").is_some()))
    }

    pub fn take_blobs(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.blobs)
    }

    pub fn material_refs(&self, material: i64) -> Option<&std::collections::HashSet<i64>> {
        self.material_refs.get(&material)
    }

    pub fn renderer_materials(&self) -> &std::collections::HashSet<i64> {
        &self.renderer_materials
    }

    pub fn texture_ids(&self) -> Vec<(i64, String)> {
        self.asset_manager
            .files
            .iter()
            .flat_map(|(asset_name, sf)| {
                sf.objects.iter().filter(|o| o.class_id == 28).map(move |o| (o.path_id, asset_name.clone()))
            })
            .collect()
    }

    pub fn asset_manager(&self) -> &AssetManager {
        &self.asset_manager
    }

    pub fn release_json(&mut self) {
        let released = (std::mem::take(&mut self.objects), std::mem::take(&mut self.object_hash));
        std::thread::spawn(move || drop(released));
    }

    pub fn getObjects(&self) -> String {
        serde_json::to_string(&self.objects).unwrap_or_else(|_| "[]".to_string())
    }

    pub fn getObjectHash(&self) -> String {
        serde_json::to_string(&self.object_hash).unwrap_or_else(|_| "{}".to_string())
    }

    pub fn getAssetInfo(&self) -> String {
        let mut assets: HashMap<String, Vec<String>> = HashMap::new();
        let mut object_assets: HashMap<String, String> = HashMap::new();
        for (asset_name, sf) in files_by_name(&self.asset_manager).into_iter().rev() {
            let externals: Vec<String> = sf
                .externals
                .iter()
                .map(|ext| {
                    let path = ext.path_name.replace('\\', "/");
                    path.rsplit('/').next().unwrap_or(&path).to_string()
                })
                .collect();
            assets.insert(asset_name.clone(), externals);
            for obj in sf.objects.iter() {
                object_assets.insert(obj.path_id.to_string(), asset_name.clone());
            }
        }
        let info = AssetInfo { assets, object_assets };
        serde_json::to_string(&info).unwrap_or_else(|_| "{}".to_string())
    }

    fn object_files(&self, path_id: i64, source_file: Option<&str>, expected_class_id: Option<i32>) -> Vec<&String> {
        let simplified_source = source_file.map(simplify_name_rust);
        let has_matching_object = |sf: &SerializedFile| {
            sf.objects.iter().any(|obj| {
                obj.path_id == path_id && expected_class_id.map_or(true, |expected| obj.class_id == expected)
            })
        };
        let matches_source = |asset_name: &str| {
            simplified_source.as_ref().is_some_and(|source_name| {
                let is_bundle = source_name.ends_with(".unity3d") || source_name.ends_with(".ab");
                let simplified_asset = simplify_name_rust(asset_name);
                simplified_asset.contains(source_name.as_str())
                    || source_name.contains(&simplified_asset)
                    || (is_bundle && simplified_asset.starts_with("cab-"))
            })
        };
        let (mut first, mut rest) = (Vec::new(), Vec::new());
        for (asset_name, sf) in files_by_name(&self.asset_manager) {
            if has_matching_object(sf) {
                if matches_source(asset_name) { first.push(asset_name) } else { rest.push(asset_name) }
            }
        }
        first.extend(rest);
        first
    }

    pub(crate) fn read_object(&self, path_id: i64, source_file: Option<String>, expected_class_id: Option<i32>) -> Option<UnityValue> {
        self.object_files(path_id, source_file.as_deref(), expected_class_id)
            .into_iter()
            .find_map(|asset_name| self.read_object_from_file(asset_name, path_id))
    }

    fn cached_mesh(&self, path_id: i64, source_file: Option<String>) -> Option<CachedMesh> {
        self.object_files(path_id, source_file.as_deref(), Some(43)).into_iter().find_map(|asset_name| {
            let slot = self.mesh_cache.lock().unwrap().entry((asset_name.clone(), path_id)).or_default().clone();
            slot.get_or_init(|| {
                let val = read_mesh_with_stream(&self.asset_manager, asset_name, path_id)?;
                let mesh = self.asset_manager.files.get(asset_name).and_then(|sf| Mesh::read(&val, &sf.unity_version).ok());
                Some(Arc::new((val, mesh)))
            })
            .clone()
        })
    }

    pub fn prefetch_meshes(&self) {
        use rayon::prelude::*;
        self.mesh_ids.par_iter().for_each(|&path_id| {
            let _ = self.cached_mesh(path_id, None);
        });
    }

    pub fn release_mesh(&self, path_id: i64, source_file: Option<String>) {
        if let Some(asset_name) = self.object_files(path_id, source_file.as_deref(), Some(43)).first() {
            let removed = self.mesh_cache.lock().unwrap().remove(&((*asset_name).clone(), path_id));
            if let Some(slot) = removed {
                std::thread::spawn(move || drop(slot));
            }
        }
    }

    fn read_object_from_file(&self, asset_name: &str, path_id: i64) -> Option<UnityValue> {
        read_with_stream(&self.asset_manager, asset_name, path_id)
    }

    pub fn getMeshVertices(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        let verts = mesh_vec3(mesh, 0)?;
        let mut flat = Vec::with_capacity(verts.len() * 3);
        for v in verts {
            flat.push(v.x);
            flat.push(v.y);
            flat.push(v.z);
        }
        Some(flat)
    }

    pub fn getMeshNormals(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        let norms = mesh_vec3(mesh, 1)?;
        let mut flat = Vec::with_capacity(norms.len() * 3);
        for n in norms {
            flat.push(n.x);
            flat.push(n.y);
            flat.push(n.z);
        }
        Some(flat)
    }

    pub fn getMeshUV0s(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        let uvs = mesh.extract_uvs().ok()?;
        let mut flat = Vec::with_capacity(uvs.len() * 2);
        for (u, v) in uvs {
            flat.push(u);
            flat.push(v);
        }
        Some(flat)
    }

    pub fn getMeshUV1s(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        let flat = extract_uv_channel(&mesh, 1)?;
        Some(flat)
    }

    pub fn getMeshTangents(&self, path_id: i64, source_file: Option<String>, matrix: Option<&[f32]>) -> Option<Vec<f32>> {
        let cached = self.cached_mesh(path_id, source_file)?;
        let mesh = cached.1.as_ref()?;
        let (dim, flat) = mesh.read_channel(2).ok()?;
        if dim < 3 || flat.is_empty() {
            return None;
        }
        let m: Option<[f32; 16]> = matrix.and_then(|m| m.try_into().ok());
        let mut out = Vec::with_capacity(flat.len() / dim * 3);
        for t in flat.chunks_exact(dim) {
            let (x, y, z) = match &m {
                Some(m) => transform_normal(m, t[0], t[1], t[2]),
                None => (t[0], t[1], t[2]),
            };
            out.extend_from_slice(&[x, y, z]);
        }
        Some(out)
    }

    pub fn getMeshColors(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let cached = self.cached_mesh(path_id, source_file)?;
        let mesh = cached.1.as_ref()?;
        let (dim, flat) = mesh.read_channel(3).ok()?;
        (dim == 4 && !flat.is_empty()).then_some(flat)
    }

    pub fn getMeshBlendShapeVertices(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let cached = self.cached_mesh(path_id, source_file)?;
        blend_shape_vertices(&cached.0)
    }

    pub fn getMeshIndices(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<u32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        if let Some(triangles) = expanded_triangles(mesh) {
            return Some(triangles.into_iter().flatten().flatten().collect());
        }
        let mut indices = mesh.get_indices().ok()?;
        let index_size = if mesh.uses_32bit_indices() { 4 } else { 2 };
        for sub in mesh.m_SubMeshes.iter() {
            let base_vertex = sub.baseVertex.unwrap_or(0);
            if base_vertex == 0 {
                continue;
            }
            let start = (sub.firstByte / index_size) as usize;
            let end = (start + sub.indexCount as usize).min(indices.len());
            if start >= end {
                continue;
            }
            for index in &mut indices[start..end] {
                *index += base_vertex;
            }
        }
        Some(indices)
    }

    fn val_to_f32(v: &UnityValue) -> f32 {
        match v {
            UnityValue::Float(f) => *f,
            UnityValue::Double(d) => *d as f32,
            UnityValue::Int8(i) => *i as f32,
            UnityValue::UInt8(u) => *u as f32,
            UnityValue::Int16(i) => *i as f32,
            UnityValue::UInt16(u) => *u as f32,
            UnityValue::Int32(i) => *i as f32,
            UnityValue::UInt32(u) => *u as f32,
            UnityValue::Int64(i) => *i as f32,
            UnityValue::UInt64(u) => *u as f32,
            _ => 0.0,
        }
    }

    fn val_to_u32(v: &UnityValue) -> u32 {
        match v {
            UnityValue::Int32(i) => *i as u32,
            UnityValue::UInt32(u) => *u,
            UnityValue::Int8(i) => *i as u32,
            UnityValue::UInt8(u) => *u as u32,
            UnityValue::Int16(i) => *i as u32,
            UnityValue::UInt16(u) => *u as u32,
            UnityValue::Int64(i) => *i as u32,
            UnityValue::UInt64(u) => *u as u32,
            UnityValue::Float(f) => *f as u32,
            _ => 0,
        }
    }

    pub(crate) fn extract_skin_from_value(val: &UnityValue) -> Option<(Vec<u32>, Vec<f32>)> {
        let m_skin = val.get("m_Skin")?;
        if let UnityValue::Array(arr) = m_skin {
            if arr.is_empty() {
                return None;
            }
            let mut indices = Vec::with_capacity(arr.len() * 4);
            let mut weights = Vec::with_capacity(arr.len() * 4);
            for item in arr {
                let mut b_idx = [0u32; 4];
                if let Some(bi_val) = item.get("boneIndex") {
                    if let UnityValue::Array(bi_arr) = bi_val {
                        for (i, v) in bi_arr.iter().enumerate().take(4) {
                            b_idx[i] = Self::val_to_u32(v);
                        }
                    }
                } else {
                    b_idx[0] = item.get("boneIndex0").map(Self::val_to_u32).unwrap_or(0);
                    b_idx[1] = item.get("boneIndex1").map(Self::val_to_u32).unwrap_or(0);
                    b_idx[2] = item.get("boneIndex2").map(Self::val_to_u32).unwrap_or(0);
                    b_idx[3] = item.get("boneIndex3").map(Self::val_to_u32).unwrap_or(0);
                }
                let mut w_val = [0.0f32; 4];
                if let Some(we_val) = item.get("weight") {
                    if let UnityValue::Array(we_arr) = we_val {
                        for (i, v) in we_arr.iter().enumerate().take(4) {
                            w_val[i] = Self::val_to_f32(v);
                        }
                    }
                } else {
                    w_val[0] = item.get("weight0").map(Self::val_to_f32).unwrap_or(0.0);
                    w_val[1] = item.get("weight1").map(Self::val_to_f32).unwrap_or(0.0);
                    w_val[2] = item.get("weight2").map(Self::val_to_f32).unwrap_or(0.0);
                    w_val[3] = item.get("weight3").map(Self::val_to_f32).unwrap_or(0.0);
                }
                indices.extend_from_slice(&b_idx);
                weights.extend_from_slice(&w_val);
            }
            Some((indices, weights))
        } else {
            None
        }
    }

    pub fn getMeshSkinIndices(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<u32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let val = &cached.0;
        if let Some((indices, _)) = Self::extract_skin_from_value(&val) {
            return Some(indices);
        }
        let mesh = cached.1.as_ref()?;
        let indices = mesh.extract_bone_indices().ok()?;
        let mut flat = Vec::with_capacity(indices.len() * 4);
        for idx in indices {
            flat.push(idx[0]);
            flat.push(idx[1]);
            flat.push(idx[2]);
            flat.push(idx[3]);
        }
        Some(flat)
    }

    pub fn getMeshSkinWeights(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let val = &cached.0;
        if let Some((_, weights)) = Self::extract_skin_from_value(&val) {
            return Some(weights);
        }
        let mesh = cached.1.as_ref()?;
        let weights = mesh.extract_bone_weights().ok()?;
        let mut flat = Vec::with_capacity(weights.len() * 4);
        for w in weights {
            flat.push(w.x);
            flat.push(w.y);
            flat.push(w.z);
            flat.push(w.w);
        }
        Some(flat)
    }

    pub fn getTextureData(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<u8>> {
        let val = self.read_object(path_id, source_file.clone(), Some(28))?;
        texture_rgba(&self.asset_manager, &val, path_id, source_file.as_deref()).map(|(_, _, rgba)| rgba)
    }

    pub fn getLightmap(&self, path_id: i64, source_file: Option<String>) -> Option<Vec<u8>> {
        let val = self.read_object(path_id, source_file.clone(), Some(28))?;
        let image = read_texture_image(&self.asset_manager, &val, path_id, source_file.as_deref())?;
        let linear = match unityfs::hdr::decode_hdr_texture(&val, &image.data, image.platform, false) {
            Some((_, _, pixels)) => pixels,
            None => {
                let rgba = unityfs::decompress_unity_texture(&val, &image.data, &image.version, image.platform, false)?;
                let field = |key: &str| val.get(key).and_then(UnityValue::as_i32).unwrap_or(0);
                decode_ldr_lightmap(&rgba, field("m_LightmapFormat"), field("m_ColorSpace") == SRGB_TEXTURE)
            }
        };
        Some(linear.iter().flat_map(|v| half::f16::from_f32(v.min(half::f16::MAX.to_f32())).to_le_bytes()).collect())
    }

    pub fn getTransformedMeshVertices(&self, path_id: i64, source_file: Option<String>, matrix: &[f32]) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        let verts = mesh_vec3(mesh, 0)?;
        let m: [f32; 16] = matrix.try_into().ok()?;
        let mut flat = Vec::with_capacity(verts.len() * 3);
        for v in verts {
            let (tx, ty, tz) = transform_coordinate(&m, v.x, v.y, v.z);
            flat.push(tx);
            flat.push(ty);
            flat.push(tz);
        }
        Some(flat)
    }

    pub fn getTransformedMeshNormals(&self, path_id: i64, source_file: Option<String>, matrix: &[f32]) -> Option<Vec<f32>> {
        let src_file = source_file;
        let cached = self.cached_mesh(path_id, src_file)?;
        let mesh = cached.1.as_ref()?;
        let norms = mesh_vec3(mesh, 1)?;
        let m: [f32; 16] = matrix.try_into().ok()?;
        let mut flat = Vec::with_capacity(norms.len() * 3);
        for n in norms {
            let (tx, ty, tz) = transform_normal(&m, n.x, n.y, n.z);
            flat.push(tx);
            flat.push(ty);
            flat.push(tz);
        }
        Some(flat)
    }
}

#[inline(always)]
fn transform_coordinate(m: &[f32; 16], x: f32, y: f32, z: f32) -> (f32, f32, f32) {
    #[cfg(target_arch = "wasm32")]
    {
        use std::arch::wasm32::*;
        unsafe {
            let vx = f32x4_splat(x);
            let vy = f32x4_splat(y);
            let vz = f32x4_splat(z);
            let vw = f32x4_splat(1.0);
            let col0 = v128_load(m.as_ptr() as *const v128);
            let col1 = v128_load(m.as_ptr().add(4) as *const v128);
            let col2 = v128_load(m.as_ptr().add(8) as *const v128);
            let col3 = v128_load(m.as_ptr().add(12) as *const v128);
            let res = f32x4_add(
                f32x4_add(f32x4_mul(col0, vx), f32x4_mul(col1, vy)),
                f32x4_add(f32x4_mul(col2, vz), f32x4_mul(col3, vw))
            );
            let mut out = [0.0f32; 4];
            v128_store(out.as_mut_ptr() as *mut v128, res);
            (out[0], out[1], out[2])
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let rx = x * m[0] + y * m[4] + z * m[8] + m[12];
        let ry = x * m[1] + y * m[5] + z * m[9] + m[13];
        let rz = x * m[2] + y * m[6] + z * m[10] + m[14];
        (rx, ry, rz)
    }
}

#[inline(always)]
fn transform_normal(m: &[f32; 16], x: f32, y: f32, z: f32) -> (f32, f32, f32) {
    #[cfg(target_arch = "wasm32")]
    {
        use std::arch::wasm32::*;
        unsafe {
            let vx = f32x4_splat(x);
            let vy = f32x4_splat(y);
            let vz = f32x4_splat(z);
            let col0 = v128_load(m.as_ptr() as *const v128);
            let col1 = v128_load(m.as_ptr().add(4) as *const v128);
            let col2 = v128_load(m.as_ptr().add(8) as *const v128);
            let res = f32x4_add(
                f32x4_mul(col0, vx),
                f32x4_add(f32x4_mul(col1, vy), f32x4_mul(col2, vz))
            );
            let mut out = [0.0f32; 4];
            v128_store(out.as_mut_ptr() as *mut v128, res);
            (out[0], out[1], out[2])
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let rx = x * m[0] + y * m[4] + z * m[8];
        let ry = x * m[1] + y * m[5] + z * m[9];
        let rz = x * m[2] + y * m[6] + z * m[10];
        (rx, ry, rz)
    }
}

const SRGB_TEXTURE: i32 = 1;
const DOUBLE_LDR: [i32; 2] = [1, 7];
const RGBM: [i32; 3] = [2, 5, 9];
const DOUBLE_LDR_SCALE: f32 = 4.594_794;
const RGBM_SCALE: f32 = 34.493_24;
const RGBM_POWER: f32 = 2.2;

pub fn decode_ldr_lightmap(rgba: &[u8], usage: i32, srgb: bool) -> Vec<f32> {
    let channel = |v: u8| {
        let v = f32::from(v) / 255.0;
        match srgb {
            true if v <= 0.04045 => v / 12.92,
            true => ((v + 0.055) / 1.055).powf(2.4),
            false => v,
        }
    };
    rgba.chunks_exact(4)
        .flat_map(|p| {
            let scale = match usage {
                u if DOUBLE_LDR.contains(&u) => DOUBLE_LDR_SCALE,
                u if RGBM.contains(&u) => RGBM_SCALE * (f32::from(p[3]) / 255.0).powf(RGBM_POWER),
                _ => 1.0,
            };
            [channel(p[0]) * scale, channel(p[1]) * scale, channel(p[2]) * scale, 1.0]
        })
        .collect()
}

struct TextureImage {
    width: usize,
    height: usize,
    data: Vec<u8>,
    version: unityfs::unity_version::UnityVersion,
    platform: i32,
}

pub fn texture_rgba(asset_manager: &AssetManager, val: &UnityValue, path_id: i64, src_file: Option<&str>) -> Option<(usize, usize, Vec<u8>)> {
    let image = read_texture_image(asset_manager, val, path_id, src_file)?;
    let rgba = unityfs::decompress_unity_texture(val, &image.data, &image.version, image.platform, false)?;
    Some((image.width, image.height, rgba))
}

fn read_texture_image(asset_manager: &AssetManager, val: &UnityValue, path_id: i64, src_file: Option<&str>) -> Option<TextureImage> {
        let tex = Texture2D::try_from_unity_value(val).ok()?;
        let mut payload: Option<Vec<u8>> = None;
        if let Some(data) = &tex.image_data {
            if data.0.len() > 1 {
                payload = Some(data.0.clone());
            }
        }
        if let (None, Some(stream)) = (&payload, tex.m_StreamData.as_ref().filter(|s| s.size > 0 && !s.path.is_empty())) {
            payload = Some(asset_manager.resource_slice(&stream.path, stream.offset as usize, stream.size as usize)?);
        }
        if payload.is_none() {
            let try_extract_from_sf = |sf: &SerializedFile| -> Option<Vec<u8>> {
                let obj = sf.object_map.get(&path_id).map(|&idx| &sf.objects[idx])?;
                let start_pos = obj.byte_start;
                let end_pos = obj.byte_start + obj.byte_size;
                let obj_data = sf.data.get(start_pos..end_pos.min(sf.data.len()))?;
                let width = tex.m_Width as usize;
                let height = tex.m_Height as usize;
                let format = tex.m_TextureFormat;
                let expected = tex.m_CompleteImageSize as usize;
                if matches!(format, 28 | 29 | 64 | 65) {
                    if let Some(payload) = find_crunch_payload(obj_data, width, height) {
                        return Some(payload.to_vec());
                    }
                }
                if expected > 0 && end_pos <= sf.data.len() && end_pos >= expected {
                    return Some(sf.data[end_pos - expected..end_pos].to_vec());
                } else if start_pos + expected <= sf.data.len() {
                    return Some(sf.data[start_pos..start_pos + expected].to_vec());
                }
                None
            };
            if let Some(file_name) = src_file {
                if let Some((_, sf)) = asset_manager.files.iter().find(|(k, _)| k.contains(file_name) || file_name.contains(k.as_str())) {
                    payload = try_extract_from_sf(sf);
                }
            }
            if payload.is_none() {
                for sf in asset_manager.files.values() {
                    if let Some(p) = try_extract_from_sf(sf) {
                        payload = Some(p);
                        break;
                    }
                }
            }
        }
        let data = payload?;
        let sf = src_file
            .and_then(|file_name| asset_manager.files.iter().find(|(k, _)| k.contains(file_name) || file_name.contains(k.as_str())))
            .or_else(|| asset_manager.files.iter().next())
            .map(|(_, sf)| sf);
        let version = sf.map(|sf| sf.unity_version).unwrap_or_default();
        let platform = sf.map_or(0, |sf| sf.target_platform);
        Some(TextureImage { width: tex.m_Width as usize, height: tex.m_Height as usize, data, version, platform })
    }

fn find_crunch_payload(data: &[u8], width: usize, height: usize) -> Option<&[u8]> {
    const MIN_HEADER_SIZE: usize = 74;
    let be16 = |at: usize| u16::from_be_bytes([data[at], data[at + 1]]) as usize;
    (0..data.len().saturating_sub(MIN_HEADER_SIZE)).find_map(|start| {
        if data[start] != b'H' || data[start + 1] != b'x' {
            return None;
        }
        let header_size = be16(start + 2);
        let data_size = u32::from_be_bytes([data[start + 6], data[start + 7], data[start + 8], data[start + 9]]) as usize;
        if header_size < MIN_HEADER_SIZE || data_size < header_size || start.checked_add(data_size).is_none_or(|e| e > data.len()) {
            return None;
        }
        if be16(start + 12) != width || be16(start + 14) != height {
            return None;
        }
        Some(&data[start..start + data_size])
    })
}

pub(crate) fn mesh_vec3(mesh: &Mesh, channel: usize) -> Option<Vec<Vector3>> {
    if channel == 0 { mesh.get_vertices() } else { mesh.get_normals() }.ok()
}

pub(crate) fn extract_uv_channel(mesh: &Mesh, uv_index: usize) -> Option<Vec<f32>> {
    let vertex_count = mesh.get_vertex_count();
    if let Some(compressed) = mesh.m_CompressedMesh.as_ref() {
        if let Some(uv_pb) = compressed.m_UV.as_ref().filter(|uv| uv.m_NumItems > 0) {
            let uv_info = compressed.m_UVInfo.unwrap_or(0);
            let mut offset = 0;
            for channel in 0..8 {
                let bits = (uv_info >> (channel * 4)) & 15;
                if bits & 4 == 0 {
                    continue;
                }
                let dim = 1 + (bits & 3) as usize;
                if channel == uv_index {
                    let floats = uv_pb.unpack_floats(offset, vertex_count * dim);
                    let mut flat = Vec::with_capacity(vertex_count * 2);
                    for i in 0..vertex_count {
                        flat.push(floats.get(i * dim).copied().unwrap_or(0.0));
                        flat.push(if dim >= 2 { floats.get(i * dim + 1).copied().unwrap_or(0.0) } else { 0.0 });
                    }
                    return Some(flat);
                }
                offset += dim * vertex_count;
            }
            return None;
        }
    }
    let (dim, values) = mesh.read_channel(4 + uv_index).ok()?;
    if dim < 2 {
        return None;
    }
    Some(values.chunks_exact(dim).flat_map(|v| [v[0], v[1]]).collect())
}

pub(crate) fn blend_shape_vertices(mesh: &UnityValue) -> Option<Vec<f32>> {
    let shape_vertices = mesh.get("m_Shapes")?.get("vertices")?;
    if let Some(UnityValue::Bytes(data)) = shape_vertices.get("$data") {
        return packed_blend_shape_vertices(shape_vertices, data);
    }
    let UnityValue::Array(vertices) = shape_vertices else {
        return None;
    };
    if vertices.is_empty() {
        return None;
    }
    let mut flat = Vec::with_capacity(vertices.len() * 7);
    for v in vertices {
        flat.push(v.get("index").map(Environment::val_to_f32).unwrap_or(-1.0));
        for field in ["vertex", "normal"] {
            let value = v.get(field);
            for axis in ["x", "y", "z"] {
                flat.push(value.and_then(|p| p.get(axis)).map(Environment::val_to_f32).unwrap_or(0.0));
            }
        }
    }
    Some(flat)
}

fn packed_blend_shape_vertices(vertices: &UnityValue, data: &[u8]) -> Option<Vec<f32>> {
    let Some(UnityValue::Array(fields)) = vertices.get("$fields") else { return None };
    let Some(UnityValue::String(kinds)) = vertices.get("$kinds") else { return None };
    let names: Vec<&str> = fields.iter().map(|f| if let UnityValue::String(s) = f { s.as_str() } else { "" }).collect();
    let kinds = kinds.as_bytes();
    let stride = names.len();
    if stride == 0 || kinds.len() != stride {
        return None;
    }
    let count = data.len() / (stride * 4);
    if count == 0 {
        return None;
    }
    let column = |name: &str| names.iter().position(|n| *n == name);
    let index = column("index");
    let columns = ["vertex.x", "vertex.y", "vertex.z", "normal.x", "normal.y", "normal.z"].map(column);
    let word = |row: usize, c: usize| -> f32 {
        let o = (row * stride + c) * 4;
        let bits = u32::from_le_bytes([data[o], data[o + 1], data[o + 2], data[o + 3]]);
        match kinds[c] {
            b'f' => f32::from_bits(bits),
            b'i' => bits as i32 as f32,
            _ => bits as f32,
        }
    };
    let mut flat = Vec::with_capacity(count * 7);
    for row in 0..count {
        flat.push(index.map_or(-1.0, |c| word(row, c)));
        for c in columns {
            flat.push(c.map_or(0.0, |c| word(row, c)));
        }
    }
    Some(flat)
}

pub(crate) fn read_with_stream(asset_manager: &AssetManager, asset_name: &str, path_id: i64) -> Option<UnityValue> {
    read_with_stream_packed(asset_manager, asset_name, path_id, &[])
}

pub(crate) fn read_mesh_with_stream(asset_manager: &AssetManager, asset_name: &str, path_id: i64) -> Option<UnityValue> {
    read_with_stream_packed(asset_manager, asset_name, path_id, &MESH_PACKED_FIELDS)
}

const MESH_PACKED_FIELDS: [&str; 1] = ["vertices"];

fn attach_stream_data(asset_manager: &AssetManager, unity_value: &mut UnityValue) {
    let mut stream_info: Option<(u64, u32, String)> = None;
    if let Some(UnityValue::Map(mesh_map)) = unity_value.get("m_StreamData") {
        let offset = mesh_map.get("offset").and_then(|v| match v {
            UnityValue::UInt64(o) => Some(*o),
            UnityValue::Int64(o) => Some(*o as u64),
            UnityValue::UInt32(o) => Some(*o as u64),
            UnityValue::Int32(o) => Some(*o as u64),
            _ => None,
        });
        let size = mesh_map.get("size").and_then(|v| match v {
            UnityValue::UInt32(s) => Some(*s),
            UnityValue::Int32(s) => Some(*s as u32),
            _ => None,
        });
        let path = mesh_map.get("path").and_then(|v| match v {
            UnityValue::String(s) => Some(s.clone()),
            _ => None,
        });
        if let (Some(o), Some(s), Some(p)) = (offset, size, path) {
            stream_info = Some((o, s, p));
        }
    }
    if let Some((offset, size, path)) = stream_info {
        if let Some(payload) = asset_manager.resource_slice(&path, offset as usize, size as usize) {
            if let UnityValue::Map(mesh_map) = unity_value {
                if let Some(UnityValue::Map(vdata_map)) = mesh_map.get_mut("m_VertexData") {
                    vdata_map.insert("m_DataSize".to_string(), UnityValue::Bytes(payload));
                }
            }
        }
    }
}

fn read_with_stream_packed(asset_manager: &AssetManager, asset_name: &str, path_id: i64, packed: &[&str]) -> Option<UnityValue> {
    match asset_manager.read_object_with(asset_name, 0, path_id, &[], packed) {
        Ok(mut unity_value) => {
            attach_stream_data(asset_manager, &mut unity_value);
            Some(unity_value)
        }
        Err(_) => {
            None
        }
    }
}

#[cfg(test)]
mod shader_tests {
    use super::*;

    fn map(fields: Vec<(&str, UnityValue)>) -> UnityValue {
        UnityValue::Map(fields.into_iter().map(|(k, v)| (k.into(), v)).collect())
    }

    fn shader(used: &[&str], declared: &[(&str, i32)]) -> UnityValue {
        let text = |s: &str| UnityValue::String(s.into());
        let names = used.iter().map(|n| map(vec![("first", text(n)), ("second", UnityValue::Int32(0))])).collect();
        let pass = map(vec![("m_NameIndices", UnityValue::Array(names))]);
        let props = declared.iter().map(|(n, flags)| map(vec![("m_Name", text(n)), ("m_Flags", UnityValue::Int32(*flags))])).collect();
        map(vec![
            ("m_PropInfo", map(vec![("m_Props", UnityValue::Array(props))])),
            ("m_SubShaders", UnityValue::Array(vec![map(vec![("m_Passes", UnityValue::Array(vec![pass]))])])),
        ])
    }

    #[test]
    fn unlit_shaders_without_a_base_colour_only_glow() {
        let glows = |used: &[&str], declared: &[(&str, i32)]| ShaderInputs::read(&shader(used, declared)).unwrap().only_glows();
        let emission = ("_EmissionColor", 16);
        assert!(glows(&["_EmissionColor"], &[emission]));
        assert!(!glows(&["_BaseMap"], &[emission]));
        assert!(!glows(&["_EmissionColor", "_MainLightColor"], &[emission]));
        assert!(!glows(&["_EmissionColor"], &[emission, ("_BaseColor", 0)]));
        assert!(!glows(&["_EmissionColor"], &[emission, ("_EmissionMap", 0)]));
    }

    #[test]
    fn declared_properties_decide_the_shading_model() {
        let traits = |names: &[&str]| {
            let declared: Vec<_> = names.iter().map(|name| (*name, 0)).collect();
            let inputs = ShaderInputs::read(&shader(&["_BaseMap"], &declared)).unwrap();
            (inputs.declares(&LAYERED_TOON), inputs.declares(&MASKED_GLOW))
        };
        assert_eq!(traits(&LAYERED_TOON), (true, false));
        assert_eq!(traits(&MASKED_GLOW), (false, true));
        assert_eq!(traits(&["_DefMap", "_DefValue", "_BaseMap"]), (false, false));
    }

    #[test]
    fn tiling_vectors_move_only_textures_without_their_own_transform() {
        let declared = [("_BaseMap", 4 | 128), ("_DetailMap", 0)];
        let tiled = |used: &[&str]| ShaderInputs::read(&shader(used, &declared)).unwrap().tiled_textures().join(",");
        assert_eq!(tiled(&["_Tiling", "_Offset"]), "_BaseMap");
        assert_eq!(tiled(&["_Tiling"]), "");
    }

    #[test]
    fn passes_that_only_draw_hidden_parts_do_not_count() {
        let base = r#"Pass { Tags { "RenderType" = "Opaque" } }"#;
        let through = "Pass { Blend SrcAlpha OneMinusSrcAlpha ZTest GEqual }";
        let blended = "Pass { Blend SrcAlpha OneMinusSrcAlpha ZTest LEqual }";
        let script = |passes: &[&str]| {
            let source = format!(r#"Shader "Test" {{ SubShader {{ Tags {{ "Queue" = "Geometry-1" }} {} }} }}"#, passes.join(" "));
            script_shader(&map(vec![("m_Script", UnityValue::String(source))]))
        };
        let blends = |passes: &[&str]| script(passes).2.iter().map(|p| p["dstBlend"]["val"].as_f64().unwrap()).collect::<Vec<_>>();
        assert_eq!(blends(&[base, through]), [0.0]);
        assert_eq!(blends(&[base, blended]), [0.0, 10.0]);
        assert_eq!(blends(&[through]), [10.0]);
        assert_eq!(script(&[base, through]).1["rendertype"], "Opaque");
        assert!(!script(&[blended]).1.contains_key("rendertype"));
    }

    #[test]
    fn compiled_passes_that_only_draw_hidden_parts_do_not_count() {
        let state = |val: f32, name: &str| map(vec![("val", UnityValue::Float(val)), ("name", UnityValue::String(name.into()))]);
        let pass = |z_test: UnityValue, dst: f32| {
            let blend = map(vec![("srcBlend", state(1.0, "<noninit>")), ("destBlend", state(dst, "<noninit>"))]);
            map(vec![("m_State", map(vec![("zTest", z_test), ("rtBlend0", blend)]))])
        };
        let blends = |passes: Vec<UnityValue>| {
            let sub = map(vec![("m_Passes", UnityValue::Array(passes))]);
            let (_, _, passes) = parsed_shader(&map(vec![("m_SubShaders", UnityValue::Array(vec![sub]))]));
            passes.iter().map(|p| p["dstBlend"]["val"].as_f64().unwrap()).collect::<Vec<_>>()
        };
        let base = || pass(state(4.0, "<noninit>"), 0.0);
        assert_eq!(blends(vec![base(), pass(state(7.0, "<noninit>"), 10.0)]), [0.0]);
        assert_eq!(blends(vec![base(), pass(state(5.0, ""), 10.0)]), [0.0]);
        assert_eq!(blends(vec![base(), pass(state(7.0, "_ZTest"), 10.0)]), [0.0, 10.0]);
        assert_eq!(blends(vec![pass(state(7.0, "<noninit>"), 10.0)]), [10.0]);
    }

    #[test]
    fn passes_that_repaint_a_solid_pass_do_not_count() {
        let state = |val: f32| map(vec![("val", UnityValue::Float(val)), ("name", UnityValue::String("<noninit>".into()))]);
        let pass = |z_test: f32, dst: f32, mask: f32| {
            let blend = map(vec![("srcBlend", state(1.0)), ("destBlend", state(dst)), ("colMask", state(mask))]);
            map(vec![("m_State", map(vec![("zTest", state(z_test)), ("zWrite", state(1.0)), ("rtBlend0", blend)]))])
        };
        let blends = |passes: Vec<UnityValue>| {
            let sub = map(vec![("m_Passes", UnityValue::Array(passes))]);
            let (_, _, passes) = parsed_shader(&map(vec![("m_SubShaders", UnityValue::Array(vec![sub]))]));
            passes.iter().map(|p| p["dstBlend"]["val"].as_f64().unwrap()).collect::<Vec<_>>()
        };
        assert_eq!(blends(vec![pass(4.0, 0.0, 15.0), pass(3.0, 10.0, 15.0)]), [0.0]);
        assert_eq!(blends(vec![pass(4.0, 0.0, 0.0), pass(3.0, 10.0, 15.0)]), [0.0, 10.0]);
        assert_eq!(blends(vec![pass(4.0, 0.0, 15.0), pass(4.0, 10.0, 15.0)]), [0.0, 10.0]);
        assert_eq!(blends(vec![pass(3.0, 10.0, 15.0)]), [10.0]);
    }

    #[test]
    fn only_tints_read_by_the_programs_count() {
        let shader_tints = |parsed: &UnityValue| ShaderInputs::read(parsed).map(|inputs| inputs.tints());
        let both = [("_Color", 16), ("_BaseColor", 0)];
        let color = serde_json::json!({ "name": "_Color", "hdr": true });
        assert_eq!(shader_tints(&shader(&["_MainTex", "_Color"], &both)), Some(vec![color.clone()]));
        assert_eq!(shader_tints(&shader(&["_MainTex"], &both[..1])), Some(vec![color]));
        assert_eq!(shader_tints(&shader(&["_MainTex"], &[("_EdgeColor", 0)])), Some(Vec::new()));
        assert_eq!(shader_tints(&shader(&[], &both)), None);
    }

    #[test]
    fn a_grey_default_is_neutral_only_under_the_games_own_light() {
        let with_default = |used: &[&str], rgb: [f32; 3]| {
            let keys = ["m_DefValue[0]", "m_DefValue[1]", "m_DefValue[2]"];
            let mut fields = vec![("m_Name", UnityValue::String("_Color".into())), ("m_Flags", UnityValue::Int32(0))];
            fields.extend(keys.into_iter().zip(rgb).map(|(k, v)| (k, UnityValue::Float(v))));
            let UnityValue::Map(mut parsed) = shader(used, &[]) else { unreachable!() };
            parsed.insert("m_PropInfo".into(), map(vec![("m_Props", UnityValue::Array(vec![map(fields)]))]));
            ShaderInputs::read(&UnityValue::Map(parsed)).unwrap().tints()[0].get("neutral").cloned()
        };
        let grey = [0.5, 0.5, 0.25];
        assert_eq!(with_default(&["_Color", "_heroLightColor"], grey), Some(serde_json::json!([0.5, 0.5, 0.25])));
        assert_eq!(with_default(&["_Color", "_heroLightColor", "_MainLightColor"], grey), None);
        assert_eq!(with_default(&["_Color"], grey), None);
        assert_eq!(with_default(&["_Color", "_heroLightColor"], [1.0; 3]), None);
        assert_eq!(with_default(&["_Color", "_heroLightColor"], [0.0, 0.5, 0.5]), None);
    }
}

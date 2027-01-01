use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use rayon::prelude::*;
use regex::Regex;
use serde_json::{Value, json};
use unspiv_core::env::pose::{Channel, Clip, Target, Track, conv_q, conv_t, write_clip};
use unspiv_core::env::glb::{ARRAY_BUFFER, Builder, Extensions, Gltf, UNSIGNED_SHORT, count_translucent, encode_png, unpack_normal_map};
use unrealfs::components::{Placement, Transform};
use unrealfs::material::MaterialInfo;
use unrealfs::skeletal_mesh::{Bone, MaterialSlot, MeshData, Socket};
use unrealfs::texture::DecodedTexture;

use crate::unreal_maps::{MapPickers, Maps, Surface};

type Mat4 = [f32; 16];
type Env = unrealfs::UeEnvironment;

#[derive(serde::Deserialize, Default)]
pub struct UnrealPose {
    pub parts: Vec<UnrealPart>,
}

#[derive(serde::Deserialize)]
pub struct UnrealPart {
    pub mesh: String,
    pub hidden: Vec<usize>,
    pub weights: Vec<f32>,
    pub pose: Vec<(usize, [f32; 4])>,
}

const IDENTITY: Mat4 = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0];

fn compose(t: [f32; 3], q: [f32; 4], s: [f32; 3]) -> Mat4 {
    let [x, y, z, w] = q;
    let r = [
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
        [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
        [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
    ];
    let mut m = IDENTITY;
    for c in 0..3 {
        for row in 0..3 {
            m[c * 4 + row] = r[row][c] * s[c];
        }
    }
    m[12] = t[0];
    m[13] = t[1];
    m[14] = t[2];
    m
}

fn mul(a: &Mat4, b: &Mat4) -> Mat4 {
    let mut out = [0.0; 16];
    for c in 0..4 {
        for r in 0..4 {
            out[c * 4 + r] = (0..4).map(|k| a[k * 4 + r] * b[c * 4 + k]).sum();
        }
    }
    out
}

fn invert(m: &Mat4) -> Mat4 {
    let a: Vec<f64> = m.iter().map(|&v| v as f64).collect();
    let mut inv = [0f64; 16];
    inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
    inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
    inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
    inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
    inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
    inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
    inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
    inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
    inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
    inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
    inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
    inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
    inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
    inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
    inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
    inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
    let det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
    if det.abs() < 1e-20 {
        return IDENTITY;
    }
    let mut out = [0f32; 16];
    for i in 0..16 {
        out[i] = (inv[i] / det) as f32;
    }
    out
}

fn conv_vec3s(v: &[f32]) -> Vec<f32> {
    v.chunks_exact(3).flat_map(|c| [-c[0], c[1], c[2]]).collect()
}

fn trs_node(name: &str, t: [f32; 3], q: [f32; 4], s: [f32; 3]) -> Value {
    let mut node = json!({ "name": name });
    let (t, q) = (conv_t(t), conv_q(q));
    if t != [0.0; 3] {
        node["translation"] = json!(t);
    }
    if q != [0.0, 0.0, 0.0, 1.0] && q != [-0.0, -0.0, -0.0, 1.0] {
        node["rotation"] = json!(q);
    }
    if s != [1.0; 3] {
        node["scale"] = json!(s);
    }
    node
}

fn posed_rotations(bones: &[Bone], pose: &[(usize, [f32; 4])]) -> Vec<[f32; 4]> {
    let mut rotations: Vec<[f32; 4]> = bones.iter().map(|b| b.rotation).collect();
    for &(bone, rotation) in pose {
        if let Some(r) = rotations.get_mut(bone) {
            *r = rotation;
        }
    }
    rotations
}

fn qmul(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

fn absolute_rotation(bones: &[Bone], index: usize) -> [f32; 4] {
    let mut q = [0.0, 0.0, 0.0, 1.0];
    let mut i = index as i32;
    while i >= 0 {
        let b = &bones[i as usize];
        q = qmul(b.rotation, q);
        i = b.parent;
    }
    q
}

fn global_positions(bones: &[Bone]) -> Vec<[f32; 3]> {
    let mut positions: Vec<[f32; 3]> = Vec::with_capacity(bones.len());
    let mut rotations: Vec<[f32; 4]> = Vec::with_capacity(bones.len());
    for b in bones {
        if b.parent < 0 || b.parent as usize >= positions.len() {
            positions.push(b.translation);
            rotations.push(b.rotation);
            continue;
        }
        let p = b.parent as usize;
        let r = qrotate(rotations[p], b.translation);
        positions.push([positions[p][0] + r[0], positions[p][1] + r[1], positions[p][2] + r[2]]);
        rotations.push(qmul(rotations[p], b.rotation));
    }
    positions
}

fn qrotate(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    let [x, y, z, w] = q;
    let t = [2.0 * (y * v[2] - z * v[1]), 2.0 * (z * v[0] - x * v[2]), 2.0 * (x * v[1] - y * v[0])];
    [v[0] + w * t[0] + (y * t[2] - z * t[1]), v[1] + w * t[1] + (z * t[0] - x * t[2]), v[2] + w * t[2] + (x * t[1] - y * t[0])]
}

fn side_of(side_token: &Regex, side_word: &Regex, name: &str) -> Option<(String, bool)> {
    if let Some(c) = side_token.captures(name) {
        let (all, sep, side) = (c.get(0)?, c.get(1)?, c.get(2)?);
        let key = format!("{}{}#{}", &name[..all.start()], sep.as_str(), &name[all.end()..]);
        return Some((key.to_lowercase(), side.as_str().to_lowercase().starts_with('l')));
    }
    let m = side_word.find(name)?;
    let key = format!("{}#{}", &name[..m.start()], &name[m.end()..]);
    Some((key.to_lowercase(), m.as_str().to_lowercase().starts_with('l')))
}

fn lateral_pairs(bones: &[Bone]) -> (usize, f32, f32) {
    let side_token = Regex::new(r"(?i)(^|[-_. :])(l|r|left|right)([-_. :]|$)").unwrap();
    let side_word = Regex::new(r"(?i)left|right").unwrap();
    let positions = global_positions(bones);
    let mut sides: HashMap<String, (Option<[f32; 3]>, Option<[f32; 3]>)> = HashMap::new();
    for (i, b) in bones.iter().enumerate() {
        if let Some((key, left)) = side_of(&side_token, &side_word, &b.name) {
            let entry = sides.entry(key).or_default();
            if left { entry.0 = Some(positions[i]) } else { entry.1 = Some(positions[i]) }
        }
    }
    sides.values().filter_map(|(l, r)| Some((l.as_ref()?, r.as_ref()?))).fold((0, 0.0, 0.0), |(n, x, z), (l, r)| (n + 1, x + l[0] - r[0], z + l[2] - r[2]))
}

fn facing_yaw((count, x, z): (usize, f32, f32)) -> f32 {
    if count == 0 || x.hypot(z) < 1e-6 {
        return 0.0;
    }
    let quarter = (z.atan2(-x) / std::f32::consts::FRAC_PI_2).round() as i32;
    quarter.rem_euclid(4) as f32 * std::f32::consts::FRAC_PI_2
}

fn scene_facing_yaw<'a>(skeletons: impl Iterator<Item = &'a [Bone]>) -> f32 {
    let mut votes = [0usize; 4];
    for bones in skeletons {
        let pairs = lateral_pairs(bones);
        if pairs.0 > 0 {
            votes[(facing_yaw(pairs) / std::f32::consts::FRAC_PI_2).round() as usize % 4] += pairs.0;
        }
    }
    let best = (0..4).fold(0, |best, q| if votes[q] > votes[best] { q } else { best });
    best as f32 * std::f32::consts::FRAC_PI_2
}

const UPRIGHT_MIN_W: f32 = 0.92;

fn upright_offset(bones: &[Bone], index: usize) -> [f32; 4] {
    let abs = absolute_rotation(bones, index);
    if abs[3].abs() >= UPRIGHT_MIN_W { [0.0, 0.0, 0.0, 1.0] } else { [-abs[0], -abs[1], -abs[2], abs[3]] }
}

struct Pickers {
    base_param: Regex,
    base_texture: Regex,
    non_color: Regex,
    normal_texture: Regex,
    flat_color: Regex,
    opacity: Regex,
    line_param: Regex,
    matcap: Regex,
    cutout_param: Regex,
    outline: Regex,
    head_bone: Regex,
    head_part: Regex,
    head_socket_bone: Regex,
}

impl Pickers {
    fn new() -> Self {
        Self {
            base_param: Regex::new(r"(?i)^(base_?colou?r(_?(map|tex(ture)?))?|diffuse(_?(colou?r|map|tex(ture)?))?|albedo(_?(map|tex(ture)?))?|texture_?base|base_?(map|tex(ture)?)|main_?tex(ture)?|colou?r_?(map|tex(ture)?)?|tex_?d)$").unwrap(),
            base_texture: Regex::new(r"(_d|_bc|_col|_colou?r|_basecolou?r|_diffuse|_albedo|C)$").unwrap(),
            non_color: Regex::new(r"(?i)normal|mask|rough|metal|spec|_?ao$|occlusion|shadow|line|id_?map|matcap|ramp|emiss|material_?map|height|depth|noise|flow|(^|[^a-z])(wet|rainy?|drips?)([^a-z]|$)").unwrap(),
            normal_texture: Regex::new(r"(?i)_n(rm)?$").unwrap(),
            flat_color: Regex::new(r"(?i)^base[_ ]?(map)?[_ ]?colou?r([_ ]?0*1)?$").unwrap(),
            opacity: Regex::new(r"(?i)^opacity").unwrap(),
            line_param: Regex::new(r"(?i)^(line_?colou?r|outline_?(colou?r|tex(ture)?)?)$").unwrap(),
            matcap: Regex::new(r"(?i)mat_?cap").unwrap(),
            cutout_param: Regex::new(r"(?i)^mask_texture$").unwrap(),
            outline: Regex::new(r"(?i)(^|_)OL(_|$)|outline|^MatLine").unwrap(),
            head_bone: Regex::new(r"(?i)(^|[-_ ])head$").unwrap(),
            head_part: Regex::new(r"(?i)face|head").unwrap(),
            head_socket_bone: Regex::new(r"(?i)^socket[-_ ]?(head|face)$").unwrap(),
        }
    }

    fn base_color(&self, info: &MaterialInfo) -> Option<String> {
        let tex_name = |p: &str| p.rsplit('/').next().unwrap_or(p).to_string();
        info.textures
            .iter()
            .find(|t| self.base_param.is_match(&t.name))
            .or_else(|| info.textures.iter().find(|t| self.base_texture.is_match(&tex_name(&t.texture)) && !self.is_data(t)))
            .or_else(|| info.textures.iter().find(|t| !self.is_data(t) && !self.non_color.is_match(&tex_name(&t.texture)) && !self.normal_texture.is_match(&t.texture)))
            .map(|t| t.texture.clone())
    }

    fn is_data(&self, t: &unrealfs::material::TextureParam) -> bool {
        self.non_color.is_match(&t.name) || crate::unreal_maps::is_packed(&t.name) || crate::unreal_maps::is_packed(t.texture.rsplit(['/', '_']).next().unwrap_or(&t.texture))
    }

    fn flat_color(&self, info: &MaterialInfo) -> Option<[f32; 4]> {
        let [r, g, b, _] = info.vectors.iter().find(|v| self.flat_color.is_match(&v.name))?.value;
        let sheer = info.blend_mode.as_deref() == Some("BLEND_Translucent");
        let opacity = info.scalars.iter().filter(|s| sheer && self.opacity.is_match(&s.name)).map(|s| s.value).fold(1.0, f32::min);
        Some([r, g, b, opacity].map(|v| v.clamp(0.0, 1.0)))
    }

    fn base_image(&self, info: &MaterialInfo) -> Option<ImageKey> {
        let path = self.base_color(info)?;
        Some(match Overlay::of(info) {
            Some(overlay) => ImageKey::Overlay(path, overlay),
            None => match self.cutout(info) {
                Some(mask) => ImageKey::Cutout(path, mask),
                None => ImageKey::Color(path),
            },
        })
    }

    fn cutout(&self, info: &MaterialInfo) -> Option<String> {
        let masked = info.blend_mode.as_deref() == Some("BLEND_Masked");
        info.textures.iter().find(|t| masked && self.cutout_param.is_match(&t.name)).map(|t| t.texture.clone())
    }

    fn is_lens(&self, info: &MaterialInfo) -> bool {
        info.blend_mode.as_deref() == Some("BLEND_Translucent") && info.textures.iter().any(|t| self.matcap.is_match(&t.name))
    }

    fn line_color(&self, info: &MaterialInfo) -> Option<String> {
        info.textures.iter().find(|t| self.line_param.is_match(&t.name)).map(|t| t.texture.clone())
    }
}

fn socket_key_matches(socket_name: &str, mesh_name: &str) -> bool {
    let lower = socket_name.to_lowercase();
    let key = lower.strip_prefix("socket").map(|k| k.strip_prefix('_').unwrap_or(k)).unwrap_or(&lower);
    !key.is_empty() && mesh_name.contains(key)
}

fn hsv_to_linear(h: f32, s: f32, v: f32) -> [f32; 3] {
    let c = v * s;
    let hp = (h / 60.0) % 6.0;
    let x = c * (1.0 - ((hp % 2.0) - 1.0).abs());
    let (r, g, b) = match hp as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = v - c;
    let lin = |u: f32| if u <= 0.04045 { u / 12.92 } else { ((u + 0.055) / 1.055).powf(2.4) };
    [lin(r + m), lin(g + m), lin(b + m)]
}

struct AlphaPlane {
    width: usize,
    height: usize,
    alpha: Vec<u8>,
}

impl AlphaPlane {
    fn at(&self, u: f32, v: f32) -> u8 {
        let x = (((u - u.floor()) * self.width as f32) as usize).min(self.width - 1);
        let y = (((v - v.floor()) * self.height as f32) as usize).min(self.height - 1);
        self.alpha[y * self.width + x]
    }
}

const TRANSLUCENT_ALPHA: u8 = 250;
const INVISIBLE_ALPHA: u8 = 8;
const HIGHLIGHT_MIN_RATIO: f32 = 0.9;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Lens {
    Highlight,
    Cover,
}

fn lens_parts(m: &MeshData, planes: &[Option<&AlphaPlane>]) -> Vec<Option<Lens>> {
    let part = |(i, plane): (usize, &Option<&AlphaPlane>)| {
        let plane = (*plane)?;
        if texel_ratio_below(m, i, plane, INVISIBLE_ALPHA) >= HIGHLIGHT_MIN_RATIO {
            Some(Lens::Highlight)
        } else {
            (texel_ratio_below(m, i, plane, TRANSLUCENT_ALPHA) == 0.0).then_some(Lens::Cover)
        }
    };
    let parts: Vec<Option<Lens>> = planes.iter().enumerate().map(part).collect();
    if parts.contains(&Some(Lens::Highlight)) { parts } else { vec![None; parts.len()] }
}

fn texel_ratio_below(m: &MeshData, material_index: usize, plane: &AlphaPlane, limit: u8) -> f32 {
    let uv = |i: u32| (m.uvs.get(i as usize * 2).copied().unwrap_or(0.0), m.uvs.get(i as usize * 2 + 1).copied().unwrap_or(0.0));
    let (mut low, mut all) = (0usize, 0usize);
    for s in m.sections.iter().filter(|s| s.material_index as usize == material_index) {
        let start = s.first_index as usize;
        let end = (start + s.index_count as usize).min(m.indices.len());
        for t in m.indices.get(start..end).unwrap_or_default().chunks_exact(3) {
            let p = [uv(t[0]), uv(t[1]), uv(t[2])];
            let c = ((p[0].0 + p[1].0 + p[2].0) / 3.0, (p[0].1 + p[1].1 + p[2].1) / 3.0);
            low += p.iter().chain([&c]).filter(|&&(u, v)| plane.at(u, v) < limit).count();
            all += 4;
        }
    }
    if all > 0 { low as f32 / all as f32 } else { 0.0 }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Overlay {
    Additive,
    Modulate,
}

impl Overlay {
    fn of(info: &MaterialInfo) -> Option<Self> {
        match info.blend_mode.as_deref()? {
            "BLEND_Additive" => Some(Self::Additive),
            "BLEND_Modulate" => Some(Self::Modulate),
            _ => None,
        }
    }

    fn bake(self, rgba: &[u8]) -> Vec<u8> {
        let texel = |px: &[u8]| {
            let alpha = px[3] as f32 / 255.0;
            let [r, g, b] = [px[0], px[1], px[2]].map(|c| c as f32);
            match self {
                Self::Additive => {
                    let peak = r.max(g).max(b);
                    let scale = if peak > 0.0 { 255.0 / peak } else { 0.0 };
                    [r * scale, g * scale, b * scale, peak * alpha].map(|c| c.round() as u8)
                }
                Self::Modulate => [0, 0, 0, ((255.0 - (0.299 * r + 0.587 * g + 0.114 * b)) * alpha).round() as u8],
            }
        };
        rgba.chunks_exact(4).flat_map(texel).collect()
    }
}

const CUTOUT_MIN_SHARE: f32 = 0.01;
const CUTOUT_MAX_GRAY: f32 = 0.25;

fn bake_cutout(base: &DecodedTexture, mask: &DecodedTexture) -> Option<(usize, usize, Vec<u8>)> {
    let share = |test: fn(u8) -> bool| mask.rgba.chunks_exact(4).filter(|px| test(px[0])).count() as f32 / (mask.rgba.len() / 4) as f32;
    let open = share(|v| v < 128);
    if share(|v| (32..224).contains(&v)) > CUTOUT_MAX_GRAY || !(CUTOUT_MIN_SHARE..=1.0 - CUTOUT_MIN_SHARE).contains(&open) || count_translucent(&base.rgba) > 0 {
        return None;
    }
    let (width, height) = (base.width.max(mask.width), base.height.max(mask.height));
    let at = |t: &DecodedTexture, x: usize, y: usize| (y * t.height / height * t.width + x * t.width / width) * 4;
    let mut out = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        for x in 0..width {
            let from = at(base, x, y);
            out.extend_from_slice(&base.rgba[from..from + 3]);
            out.push(mask.rgba[at(mask, x, y)]);
        }
    }
    Some((width, height, out))
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum ImageKey {
    Color(String),
    Cutout(String, String),
    Overlay(String, Overlay),
    Normal(String),
    Surface(Surface),
}

const IMAGE_BATCH: usize = 8;

struct EncodedImage {
    name: String,
    png: Vec<u8>,
    alpha: Option<AlphaPlane>,
}

impl ImageKey {
    fn sources(&self) -> Vec<&str> {
        match self {
            Self::Color(p) | Self::Normal(p) | Self::Overlay(p, _) => vec![p],
            Self::Cutout(p, mask) => vec![p, mask],
            Self::Surface(s) => s.channels().map(|c| c.texture.as_str()).collect(),
        }
    }

    fn encode(&self, decoded: &HashMap<String, DecodedTexture>) -> Option<EncodedImage> {
        let name = self.sources().first()?.rsplit('/').next()?.to_string();
        match self {
            Self::Color(p) => {
                let t = decoded.get(p)?;
                let alpha = count_translucent(&t.rgba) > 0;
                let png = encode_png(t.width, t.height, &t.rgba, false, alpha)?;
                let alpha = alpha.then(|| AlphaPlane { width: t.width, height: t.height, alpha: t.rgba.iter().skip(3).step_by(4).copied().collect() });
                Some(EncodedImage { name, png, alpha })
            }
            Self::Cutout(p, mask) => {
                let Some((width, height, rgba)) = decoded.get(mask).and_then(|mask| bake_cutout(decoded.get(p)?, mask)) else {
                    return Self::Color(p.clone()).encode(decoded);
                };
                let png = encode_png(width, height, &rgba, false, true)?;
                let alpha = Some(AlphaPlane { width, height, alpha: rgba.iter().skip(3).step_by(4).copied().collect() });
                Some(EncodedImage { name: format!("{name}_cut"), png, alpha })
            }
            Self::Overlay(p, overlay) => {
                let t = decoded.get(p)?;
                let png = encode_png(t.width, t.height, &overlay.bake(&t.rgba), false, true)?;
                Some(EncodedImage { name: format!("{name}_{}", if *overlay == Overlay::Additive { "add" } else { "mul" }), png, alpha: None })
            }
            Self::Normal(p) => {
                let t = decoded.get(p)?;
                let mut rgba = t.rgba.clone();
                unpack_normal_map(&mut rgba)?;
                rgba.chunks_exact_mut(4).for_each(|px| px[1] = 255 - px[1]);
                Some(EncodedImage { name: format!("{name}_gl"), png: encode_png(t.width, t.height, &rgba, false, false)?, alpha: None })
            }
            Self::Surface(s) => {
                let (w, h, rgba) = s.bake(decoded)?;
                Some(EncodedImage { name: format!("{name}_orm"), png: encode_png(w, h, &rgba, false, false)?, alpha: None })
            }
        }
    }
}

struct Loaded {
    path: String,
    is_static: bool,
    mesh: MeshData,
    placement: Option<Placement>,
    copies: Vec<Transform>,
}

struct Attachment {
    host: Option<(usize, usize)>,
    t: [f32; 3],
    q: [f32; 4],
    s: [f32; 3],
}

fn decode(env: &mut Env, path: &str) -> Option<DecodedTexture> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| env.texture(path))).ok()?.ok()
}

fn load_meshes(env: &mut Env, root: &str, level: Option<&HashSet<String>>) -> Vec<Loaded> {
    let mut loaded: Vec<Loaded> = Vec::new();
    let mut entries = env.meshes();
    entries.retain(|e| level.is_none_or(|used| used.contains(&e.path)));
    entries.retain(|e| env.load_mesh(&e.path).is_ok());
    env.follow_leaders(root);
    for e in entries {
        if let Some(mesh) = env.mesh(&e.path).cloned() {
            loaded.push(Loaded { path: e.path, is_static: e.is_static, mesh, placement: None, copies: Vec::new() });
        }
    }
    for e in env.load_landscapes(root) {
        let mesh = env.mesh(&e.path).unwrap().clone();
        loaded.push(Loaded { path: e.path, is_static: true, mesh, placement: None, copies: Vec::new() });
    }
    let instances = env.mesh_instances(root);
    if level.is_some() {
        loaded.retain(|l| instances.iter().any(|i| i.path == l.path));
    }
    let sources: HashMap<String, (usize, Vec<MaterialSlot>)> = loaded.iter().enumerate().map(|(i, l)| (l.path.clone(), (i, l.mesh.materials.clone()))).collect();
    for instance in instances {
        let Some((i, slots)) = sources.get(&instance.path) else { continue };
        let materials = instance.dress(slots);
        if instance.key == instance.path {
            loaded[*i].mesh.materials = materials;
            loaded[*i].placement = instance.placement;
            loaded[*i].copies = instance.copies;
        } else {
            let mesh = MeshData { materials, ..loaded[*i].mesh.clone() };
            loaded.push(Loaded { path: instance.key, is_static: loaded[*i].is_static, mesh, placement: instance.placement, copies: instance.copies });
        }
    }
    loaded.sort_by(|a, b| a.path.cmp(&b.path));
    loaded
}

#[derive(Default)]
struct Materials {
    infos: HashMap<String, Option<MaterialInfo>>,
    maps: HashMap<String, Maps>,
}

impl Materials {
    fn read(env: &mut Env, loaded: &[Loaded], pickers: &Pickers, with_maps: bool) -> Self {
        let mut infos: HashMap<String, Option<MaterialInfo>> = HashMap::new();
        for l in loaded {
            for slot in &l.mesh.materials {
                if let Some(p) = &slot.material {
                    if !infos.contains_key(p) {
                        let info = env.material_info(p);
                        infos.insert(p.clone(), info);
                    }
                }
            }
        }
        let maps = if with_maps { pick_maps(env, &infos, pickers) } else { HashMap::new() };
        Self { infos, maps }
    }

    fn info(&self, slot: &MaterialSlot) -> Option<&MaterialInfo> {
        self.infos.get(slot.material.as_ref()?)?.as_ref()
    }
}

fn pick_maps(env: &mut Env, infos: &HashMap<String, Option<MaterialInfo>>, pickers: &Pickers) -> HashMap<String, Maps> {
    let map_pickers = MapPickers::new();
    let mut material_maps: HashMap<String, Maps> = HashMap::new();
    let lens_masks: HashSet<String> = infos.values().flatten().filter(|i| pickers.is_lens(i)).filter_map(|i| map_pickers.pick(i, pickers.base_color(i).as_deref()).emission).collect();
    for (path, info) in infos.iter().filter_map(|(p, i)| Some((p, i.as_ref()?))) {
        if info.shading_model.as_deref() != Some("MSM_Unlit") && Overlay::of(info).is_none() {
            let mut picked = map_pickers.pick(info, pickers.base_color(info).as_deref());
            picked.emission = picked.emission.filter(|p| !lens_masks.contains(p));
            material_maps.insert(path.clone(), picked);
        }
    }
    let mut decodable: HashMap<String, bool> = HashMap::new();
    for maps in material_maps.values_mut() {
        for slot in [&mut maps.surface.occlusion, &mut maps.surface.roughness, &mut maps.surface.metallic] {
            let Some(channel) = slot else { continue };
            let ok = *decodable.entry(channel.texture.clone()).or_insert_with_key(|p| decode(env, p).is_some());
            if !ok {
                *slot = None;
            }
        }
    }
    material_maps
}

fn encode_images(env: &mut Env, materials: &Materials, pickers: &Pickers) -> BTreeMap<ImageKey, EncodedImage> {
    let colors = materials.infos.values().flatten().flat_map(|i| [pickers.base_image(i), pickers.line_color(i).map(ImageKey::Color)]);
    let mut wanted: HashSet<ImageKey> = colors.flatten().collect();
    for m in materials.maps.values() {
        wanted.extend(m.normal.clone().map(ImageKey::Normal));
        wanted.extend(m.emission.clone().map(ImageKey::Color));
        wanted.extend((!m.surface.is_empty()).then(|| ImageKey::Surface(m.surface.clone())));
    }
    let mut wanted: Vec<ImageKey> = wanted.into_iter().collect();
    wanted.sort();
    let mut textures: BTreeMap<ImageKey, EncodedImage> = BTreeMap::new();
    for batch in wanted.chunks(IMAGE_BATCH) {
        let mut decoded: HashMap<String, DecodedTexture> = HashMap::new();
        for p in batch.iter().flat_map(ImageKey::sources) {
            if !decoded.contains_key(p) {
                decoded.extend(decode(env, p).map(|t| (p.to_string(), t)));
            }
        }
        textures.par_extend(batch.par_iter().filter_map(|k| Some((k.clone(), k.encode(&decoded)?))));
    }
    textures
}

fn socket_attachment(loaded: &[Loaded], hosts: &[usize], loose_sockets: &[Socket], mesh_name: &str) -> Option<Attachment> {
    let bone_of = |h: usize, name: &str| loaded[h].mesh.bones.iter().position(|b| b.name == name);
    for &h in hosts {
        let socket: Option<&Socket> = loaded[h]
            .mesh
            .sockets
            .iter()
            .find(|s| socket_key_matches(&s.name, mesh_name))
            .or_else(|| loose_sockets.iter().find(|s| socket_key_matches(&s.name, mesh_name) && bone_of(h, &s.bone).is_some()));
        if let Some(s) = socket {
            if let Some(bone) = bone_of(h, &s.bone) {
                return Some(Attachment { host: Some((h, bone)), t: s.translation, q: s.rotation, s: s.scale });
            }
        }
    }
    None
}

fn head_socket_attachment(loaded: &[Loaded], hosts: &[usize], pickers: &Pickers, mesh_name: &str) -> Option<Attachment> {
    let is_head_socket = |name: &str| pickers.head_socket_bone.is_match(name) || (name.to_lowercase().starts_with("socket") && socket_key_matches(name, mesh_name));
    hosts.iter().find_map(|&h| {
        let bones = &loaded[h].mesh.bones;
        let bone = bones
            .iter()
            .enumerate()
            .filter(|(_, b)| is_head_socket(&b.name))
            .max_by_key(|(i, b)| (socket_key_matches(&b.name, mesh_name), std::cmp::Reverse(*i)))
            .map(|(i, _)| i)?;
        Some(Attachment { host: Some((h, bone)), t: [0.0; 3], q: upright_offset(bones, bone), s: [1.0; 3] })
    })
}

fn head_attachment(loaded: &[Loaded], hosts: &[usize], pickers: &Pickers) -> Option<Attachment> {
    for &h in hosts {
        if let Some(head) = loaded[h].mesh.bones.iter().position(|b| pickers.head_bone.is_match(&b.name)) {
            let q = absolute_rotation(&loaded[h].mesh.bones, head);
            return Some(Attachment { host: Some((h, head)), t: [0.0; 3], q: [-q[0], -q[1], -q[2], q[3]], s: [1.0; 3] });
        }
    }
    None
}

fn find_attachment(loaded: &[Loaded], mi: usize, loose_sockets: &[Socket], animated: &HashSet<String>, pickers: &Pickers) -> Option<Attachment> {
    let l = &loaded[mi];
    if let Some(p) = &l.placement {
        let host = p.host.as_ref().zip(p.bone.as_ref()).and_then(|(host, bone)| {
            let h = loaded.iter().position(|l| l.path == *host)?;
            Some((h, loaded[h].mesh.bones.iter().position(|b| b.name == *bone)?))
        });
        if host.is_some() || p.host.is_none() {
            return Some(Attachment { host, t: p.transform.translation, q: p.transform.rotation, s: p.transform.scale });
        }
    }
    let rank = |l: &Loaded| -> u32 { (if l.mesh.skeleton.as_ref().is_some_and(|s| animated.contains(s)) { 2 } else { 0 }) + 1 };
    let root_bone = l.mesh.bones.first().map(|b| b.name.as_str());
    let mesh_name = l.mesh.name.to_lowercase();
    let mut hosts: Vec<usize> = (0..loaded.len())
        .filter(|&h| h != mi && !loaded[h].is_static && !loaded[h].mesh.bones.is_empty() && !loaded[h].mesh.bones.iter().any(|b| Some(b.name.as_str()) == root_bone))
        .collect();
    hosts.sort_by_key(|&h| std::cmp::Reverse(rank(&loaded[h])));
    let on_head = || {
        let is_head_part = pickers.head_part.is_match(&mesh_name);
        is_head_part.then(|| head_socket_attachment(loaded, &hosts, pickers, &mesh_name).or_else(|| head_attachment(loaded, &hosts, pickers))).flatten()
    };
    socket_attachment(loaded, &hosts, loose_sockets, &mesh_name).or_else(on_head)
}

#[derive(Default)]
struct NodeTree {
    nodes: Vec<Value>,
    children: Vec<Vec<usize>>,
    scene_nodes: Vec<usize>,
    bone_nodes: Vec<Vec<usize>>,
    parents: Vec<Option<usize>>,
}

impl NodeTree {
    fn new(loaded: &[Loaded], attachments: &[Option<Attachment>], pose: &UnrealPose) -> Self {
        let mut tree = Self::default();
        for l in loaded {
            let part = pose.parts.iter().find(|p| p.mesh == l.path);
            let rotations = posed_rotations(&l.mesh.bones, part.map_or(&[], |p| &p.pose));
            let ids: Vec<usize> = l.mesh.bones.iter().zip(rotations).map(|(b, q)| tree.add(trs_node(&b.name, b.translation, q, b.scale))).collect();
            for (i, b) in l.mesh.bones.iter().enumerate() {
                if b.parent >= 0 && (b.parent as usize) < ids.len() {
                    tree.children[ids[b.parent as usize]].push(ids[i]);
                }
            }
            tree.bone_nodes.push(ids);
        }
        for (mi, a) in attachments.iter().enumerate() {
            let parent = a.as_ref().map(|a| {
                let id = tree.add(trs_node(&format!("{}_socket", loaded[mi].mesh.name), a.t, a.q, a.s));
                match a.host {
                    Some((host, bone)) => {
                        let bone = tree.bone_nodes[host][bone];
                        tree.children[bone].push(id);
                    }
                    None => tree.scene_nodes.push(id),
                }
                id
            });
            tree.parents.push(parent);
        }
        for (mi, l) in loaded.iter().enumerate() {
            for (i, b) in l.mesh.bones.iter().enumerate() {
                if b.parent < 0 || b.parent as usize >= l.mesh.bones.len() {
                    tree.attach(mi, tree.bone_nodes[mi][i]);
                }
            }
        }
        tree
    }

    fn add(&mut self, node: Value) -> usize {
        self.nodes.push(node);
        self.children.push(Vec::new());
        self.nodes.len() - 1
    }

    fn attach(&mut self, mesh: usize, node: usize) {
        match self.parents[mesh] {
            Some(p) => self.children[p].push(node),
            None => self.scene_nodes.push(node),
        }
    }

    fn turn(&mut self, yaw: f32) {
        let half = -yaw / 2.0;
        let root = self.add(trs_node("unspiv_facing", [0.0; 3], [0.0, half.sin(), 0.0, half.cos()], [1.0; 3]));
        self.children[root] = std::mem::replace(&mut self.scene_nodes, vec![root]);
    }

    fn into_nodes(mut self) -> Vec<Value> {
        for (i, c) in self.children.iter().enumerate() {
            if !c.is_empty() {
                self.nodes[i]["children"] = json!(c);
            }
        }
        self.nodes
    }
}

struct Surfaces<'a> {
    materials: &'a Materials,
    pickers: &'a Pickers,
    textures: HashMap<&'a ImageKey, (usize, Option<&'a AlphaPlane>)>,
}

impl<'a> Surfaces<'a> {
    fn new(gltf: &mut Gltf, materials: &'a Materials, pickers: &'a Pickers, images: &'a BTreeMap<ImageKey, EncodedImage>) -> Self {
        let textures = images.iter().map(|(key, image)| (key, (gltf.add_texture(&image.name, &image.png), image.alpha.as_ref()))).collect();
        Self { materials, pickers, textures }
    }

    fn color(&self, path: String) -> Option<(usize, Option<&'a AlphaPlane>)> {
        self.textures.get(&ImageKey::Color(path)).copied()
    }

    fn lens_plane(&self, slot: &MaterialSlot) -> Option<&'a AlphaPlane> {
        let info = self.materials.info(slot).filter(|i| self.pickers.is_lens(i))?;
        self.color(self.pickers.base_color(info)?)?.1
    }

    fn write_materials(&self, gltf: &mut Gltf, m: &MeshData) -> Vec<(usize, bool)> {
        let lenses = lens_parts(m, &m.materials.iter().map(|slot| self.lens_plane(slot)).collect::<Vec<_>>());
        let mut slot_materials = Vec::new();
        for (i, lens) in lenses.into_iter().enumerate() {
            let (material, outline) = self.material(m, i, lens, &mut gltf.extensions);
            gltf.materials.push(material);
            slot_materials.push((gltf.materials.len() - 1, outline));
        }
        slot_materials
    }

    fn material(&self, m: &MeshData, i: usize, lens: Option<Lens>, extensions: &mut Extensions) -> (Value, bool) {
        let slot = &m.materials[i];
        let name = slot.material.as_deref().and_then(|p| p.rsplit(['.', '/']).next()).filter(|n| !n.is_empty()).map(str::to_string).unwrap_or_else(|| {
            if slot.slot_name.is_empty() { format!("Material {}", i + 1) } else { slot.slot_name.clone() }
        });
        let info = self.materials.info(slot);
        let outline = self.pickers.outline.is_match(&name) || self.pickers.outline.is_match(&slot.slot_name);
        let mut pbr = json!({ "metallicFactor": 0.0, "roughnessFactor": 1.0 });
        let mut mat = json!({ "name": name });
        let lens = lens.filter(|_| !outline);
        let overlay = info.and_then(Overlay::of).filter(|_| !outline);
        if outline || lens.is_some() || overlay.is_some() || info.and_then(|i| i.shading_model.as_deref()) == Some("MSM_Unlit") {
            mat["extensions"] = json!({ "KHR_materials_unlit": {} });
            extensions.unlit = true;
        }
        if outline {
            match info.and_then(|i| self.pickers.line_color(i)).and_then(|p| self.color(p)) {
                Some((ti, _)) => pbr["baseColorTexture"] = json!({ "index": ti }),
                None => pbr["baseColorFactor"] = json!([0.0, 0.0, 0.0, 1.0]),
            }
        } else {
            match info.and_then(|i| self.pickers.base_image(i)).and_then(|k| self.textures.get(&k).copied()) {
                Some((ti, alpha)) => {
                    pbr["baseColorTexture"] = json!({ "index": ti });
                    let blend = info.and_then(|i| i.blend_mode.as_deref());
                    if overlay.is_some() {
                        mat["alphaMode"] = json!("BLEND");
                    } else if lens == Some(Lens::Cover) {
                        pbr["baseColorFactor"] = json!([1.0, 1.0, 1.0, 0.0]);
                        mat["alphaMode"] = json!("MASK");
                    } else if lens == Some(Lens::Highlight) {
                        mat["alphaMode"] = json!("OPAQUE");
                    } else if alpha.is_some() && blend == Some("BLEND_Masked") {
                        mat["alphaMode"] = json!("MASK");
                        mat["alphaCutoff"] = json!(info.and_then(|i| i.opacity_mask_clip_value).unwrap_or(0.3333));
                    } else if blend == Some("BLEND_Translucent") && alpha.is_some_and(|a| texel_ratio_below(m, i, a, TRANSLUCENT_ALPHA) > 0.0) {
                        mat["alphaMode"] = json!("BLEND");
                    }
                }
                None => {
                    let palette = || {
                        let hue = (i as f32 * 0.618_034) % 1.0;
                        let [r, g, bl] = hsv_to_linear(hue * 360.0, 0.15, 0.95);
                        [r, g, bl, 1.0]
                    };
                    let color = info.and_then(|i| self.pickers.flat_color(i)).unwrap_or_else(palette);
                    if color[3] < 1.0 {
                        mat["alphaMode"] = json!("BLEND");
                    }
                    pbr["baseColorFactor"] = json!(color);
                }
            }
            if info.and_then(|i| i.two_sided) == Some(true) {
                mat["doubleSided"] = json!(true);
            }
            if let Some(maps) = slot.material.as_ref().filter(|_| lens.is_none()).and_then(|p| self.materials.maps.get(p)) {
                extensions.emissive_strength |= apply_maps(&mut mat, &mut pbr, maps, |key| self.textures.get(key).map(|t| t.0));
            }
        }
        mat["pbrMetallicRoughness"] = pbr;
        (mat, outline)
    }
}

fn joint_weights(m: &MeshData, count: usize) -> (Vec<u16>, Vec<f32>) {
    let nb = m.bones.len() as u32;
    let mut joints: Vec<u16> = Vec::with_capacity(count * 4);
    let mut weights: Vec<f32> = Vec::with_capacity(count * 4);
    for v in 0..count {
        let ws = &m.skin_weights[v * 4..v * 4 + 4];
        let is = &m.skin_indices[v * 4..v * 4 + 4];
        let ok: Vec<f32> = (0..4).map(|k| if ws[k] > 0.0 && is[k] < nb { ws[k] } else { 0.0 }).collect();
        let total: f32 = ok.iter().sum();
        for k in 0..4 {
            let w = if total > 0.0 { ok[k] / total } else if k == 0 { 1.0 } else { 0.0 };
            joints.push(if w > 0.0 { is[k] as u16 } else { 0 });
            weights.push(w);
        }
    }
    (joints, weights)
}

fn write_attributes(b: &mut Builder, m: &MeshData, count: usize, skinned: bool) -> Value {
    let positions = conv_vec3s(&m.positions);
    let mut attrs = json!({ "POSITION": b.floats(&positions, 3, "VEC3", true, Some(ARRAY_BUFFER)) });
    let has_normals = m.normals.len() == count * 3;
    if has_normals {
        attrs["NORMAL"] = json!(b.floats(&conv_vec3s(&m.normals), 3, "VEC3", false, Some(ARRAY_BUFFER)));
    }
    if m.uvs.len() == count * 2 {
        attrs["TEXCOORD_0"] = json!(b.floats(&m.uvs, 2, "VEC2", false, Some(ARRAY_BUFFER)));
    }
    if skinned {
        let (joints, weights) = joint_weights(m, count);
        let bytes: Vec<u8> = joints.iter().flat_map(|j| j.to_le_bytes()).collect();
        let view = b.view(&bytes, Some(ARRAY_BUFFER));
        attrs["JOINTS_0"] = json!(b.accessor(view, UNSIGNED_SHORT, count, "VEC4", None));
        attrs["WEIGHTS_0"] = json!(b.floats(&weights, 4, "VEC4", false, Some(ARRAY_BUFFER)));
    }
    attrs
}

fn write_targets(b: &mut Builder, m: &MeshData, count: usize, has_normals: bool) -> Vec<Value> {
    m.morphs
        .iter()
        .map(|t| {
            let mut entries: BTreeMap<u32, ([f32; 3], [f32; 3])> = BTreeMap::new();
            for (i, &v) in t.vertices.iter().enumerate() {
                if (v as usize) < count && t.position_deltas.len() >= i * 3 + 3 {
                    let p = &t.position_deltas[i * 3..i * 3 + 3];
                    let n = t.normal_deltas.get(i * 3..i * 3 + 3).unwrap_or(&[0.0; 3]);
                    entries.insert(v, ([-p[0], p[1], p[2]], [-n[0], n[1], n[2]]));
                }
            }
            let idx: Vec<u32> = entries.keys().copied().collect();
            let pos: Vec<f32> = entries.values().flat_map(|e| e.0).collect();
            let mut target = json!({ "POSITION": b.sparse_vec3(count, &idx, &pos) });
            if has_normals {
                let nrm: Vec<f32> = entries.values().flat_map(|e| e.1).collect();
                target["NORMAL"] = json!(b.sparse_vec3(count, &idx, &nrm));
            }
            target
        })
        .collect()
}

fn write_primitives(b: &mut Builder, m: &MeshData, attrs: &Value, targets: &[Value], slot_materials: &[(usize, bool)], part: Option<&UnrealPart>) -> Vec<Value> {
    let count = m.positions.len() / 3;
    m.sections
        .iter()
        .enumerate()
        .filter(|(i, _)| part.is_none_or(|p| !p.hidden.contains(i)))
        .filter_map(|(_, s)| {
            let start = s.first_index as usize;
            let end = (start + s.index_count as usize).min(m.indices.len());
            let (mat, outline) = slot_materials.get(s.material_index as usize).copied().map_or((None, false), |(i, o)| (Some(i), o));
            let mut tris = Vec::with_capacity(end.saturating_sub(start));
            for t in m.indices.get(start..end)?.chunks_exact(3) {
                if t.iter().all(|&i| (i as usize) < count) {
                    if outline { tris.extend_from_slice(&[t[0], t[2], t[1]]) } else { tris.extend_from_slice(t) }
                }
            }
            if tris.is_empty() {
                return None;
            }
            let mut p = json!({ "attributes": attrs, "indices": b.indices(&tris, count), "mode": 4 });
            if let Some(mat) = mat {
                p["material"] = json!(mat);
            }
            if !targets.is_empty() {
                p["targets"] = json!(targets);
            }
            Some(p)
        })
        .collect()
}

fn write_mesh(gltf: &mut Gltf, m: &MeshData, skinned: bool, slot_materials: &[(usize, bool)], part: Option<&UnrealPart>) -> Option<usize> {
    let count = m.positions.len() / 3;
    let attrs = write_attributes(&mut gltf.buffer, m, count, skinned);
    let targets = write_targets(&mut gltf.buffer, m, count, attrs.get("NORMAL").is_some());
    let primitives = write_primitives(&mut gltf.buffer, m, &attrs, &targets, slot_materials, part);
    if primitives.is_empty() {
        return None;
    }
    let mut mesh = json!({ "name": m.name, "primitives": primitives });
    if !m.morphs.is_empty() {
        let weights = part.map(|p| p.weights.clone()).filter(|w| w.len() == m.morphs.len());
        mesh["weights"] = json!(weights.unwrap_or_else(|| vec![0.0; m.morphs.len()]));
        mesh["extras"] = json!({ "targetNames": m.morphs.iter().map(|t| t.name.clone()).collect::<Vec<_>>() });
    }
    gltf.meshes.push(mesh);
    Some(gltf.meshes.len() - 1)
}

fn inverse_bind_matrices(m: &MeshData) -> Vec<f32> {
    let mut world: Vec<Mat4> = Vec::with_capacity(m.bones.len());
    for bone in &m.bones {
        let local = compose(conv_t(bone.translation), conv_q(bone.rotation), bone.scale);
        let w = if bone.parent >= 0 && (bone.parent as usize) < world.len() { mul(&world[bone.parent as usize], &local) } else { local };
        world.push(w);
    }
    world.iter().flat_map(invert).collect()
}

fn write_meshes(gltf: &mut Gltf, tree: &mut NodeTree, loaded: &[Loaded], surfaces: &Surfaces, pose: &UnrealPose) -> Vec<Option<usize>> {
    let mut mesh_nodes: Vec<Option<usize>> = vec![None; loaded.len()];
    for (mi, l) in loaded.iter().enumerate() {
        let m = &l.mesh;
        let count = m.positions.len() / 3;
        let part = pose.parts.iter().find(|p| p.mesh == l.path);
        if count == 0 || part.is_some_and(|p| (0..m.sections.len()).all(|s| p.hidden.contains(&s))) {
            continue;
        }
        let slot_materials = surfaces.write_materials(gltf, m);
        let skinned = !l.is_static && !m.bones.is_empty() && m.skin_indices.len() == count * 4 && m.skin_weights.len() == count * 4;
        let Some(mesh) = write_mesh(gltf, m, skinned, &slot_materials, part) else { continue };
        if !l.copies.is_empty() {
            for t in &l.copies {
                let mut node = trs_node(&m.name, t.translation, t.rotation, t.scale);
                node["mesh"] = json!(mesh);
                let node = tree.add(node);
                tree.scene_nodes.push(node);
            }
            continue;
        }
        let mesh_node = tree.add(json!({ "name": m.name, "mesh": mesh }));
        mesh_nodes[mi] = Some(mesh_node);
        if skinned {
            tree.nodes[mesh_node]["skin"] = json!(gltf.add_skin(&tree.bone_nodes[mi], &inverse_bind_matrices(m)));
            tree.scene_nodes.push(mesh_node);
        } else {
            tree.attach(mi, mesh_node);
        }
    }
    mesh_nodes
}

pub fn build_unreal_glb(files: &[(String, PathBuf)], mappings: Option<&Path>, maps: bool, pose: &UnrealPose, clip: Option<&Clip>) -> Result<Vec<u8>, String> {
    let mut env = crate::catalog::load_unreal_env(files, mappings, &|| {});
    let root = files.first().map_or("", |(rel, _)| rel);
    let level = env.level_meshes(root);
    let loaded = load_meshes(&mut env, root, level.as_ref());
    if loaded.is_empty() {
        return Err("no meshes".into());
    }
    let loose_sockets = env.sockets();
    let animated: HashSet<String> = env.animation_list().into_iter().filter_map(|a| a.info.skeleton).collect();
    let pickers = Pickers::new();
    let materials = Materials::read(&mut env, &loaded, &pickers, maps);
    let images = encode_images(&mut env, &materials, &pickers);
    let attachments: Vec<Option<Attachment>> = (0..loaded.len()).map(|mi| find_attachment(&loaded, mi, &loose_sockets, &animated, &pickers)).collect();
    if let Some(p) = pose.parts.iter().find(|p| !loaded.iter().any(|l| l.path == p.mesh)) {
        return Err(format!("unknown mesh in pose: {}", p.mesh));
    }
    let mut tree = NodeTree::new(&loaded, &attachments, pose);
    let mut gltf = Gltf::default();
    let surfaces = Surfaces::new(&mut gltf, &materials, &pickers, &images);
    let mesh_nodes = write_meshes(&mut gltf, &mut tree, &loaded, &surfaces, pose);
    if gltf.meshes.is_empty() {
        return Err("no meshes".into());
    }
    let yaw = if level.is_some() { 0.0 } else { scene_facing_yaw(loaded.iter().filter(|l| !l.is_static).map(|l| l.mesh.bones.as_slice())) };
    if yaw != 0.0 {
        tree.turn(yaw);
    }
    let target_of = |track: &Track| {
        let unknown = || format!("unknown animation target: {:?} {:?}", track.part, track.node);
        let part = track.part.and_then(|p| pose.parts.get(p)).ok_or_else(unknown)?;
        let mi = loaded.iter().position(|l| l.path == part.mesh).ok_or_else(unknown)?;
        match (track.channel, track.node) {
            (Channel::Weights, None) if track.width == loaded[mi].mesh.morphs.len() => Ok(mesh_nodes[mi].map(Target::node)),
            (Channel::Weights, _) | (_, None) => Err(unknown()),
            (_, Some(bone)) => tree.bone_nodes[mi].get(bone).map(|&n| Some(Target::node(n))).ok_or_else(unknown),
        }
    };
    gltf.animation = clip.map(|c| write_clip(&mut gltf.buffer, c, target_of)).transpose()?.flatten();
    gltf.scene_nodes = std::mem::take(&mut tree.scene_nodes);
    gltf.nodes = tree.into_nodes();
    Ok(gltf.write())
}

fn apply_maps(mat: &mut Value, pbr: &mut Value, maps: &Maps, index_of: impl Fn(&ImageKey) -> Option<usize>) -> bool {
    if let Some(i) = maps.normal.clone().and_then(|p| index_of(&ImageKey::Normal(p))) {
        mat["normalTexture"] = json!({ "index": i });
    }
    if let Some(i) = index_of(&ImageKey::Surface(maps.surface.clone())) {
        if maps.surface.occlusion.is_some() {
            mat["occlusionTexture"] = json!({ "index": i });
        }
        if maps.surface.roughness.is_some() || maps.surface.metallic.is_some() {
            pbr["metallicRoughnessTexture"] = json!({ "index": i });
            pbr["metallicFactor"] = json!(if maps.surface.metallic.is_some() { 1.0 } else { 0.0 });
        }
    }
    let Some(i) = maps.emission.clone().and_then(|p| index_of(&ImageKey::Color(p))) else { return false };
    let peak = maps.emissive.iter().copied().fold(1.0, f32::max);
    mat["emissiveTexture"] = json!({ "index": i });
    mat["emissiveFactor"] = json!(maps.emissive.map(|c| c / peak));
    if peak > 1.0 {
        mat["extensions"] = json!({ "KHR_materials_emissive_strength": { "emissiveStrength": peak } });
    }
    peak > 1.0
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use serde_json::json;
    use unrealfs::skeletal_mesh::{Bone, MeshData, Section};
    use unrealfs::texture::DecodedTexture;
    use super::{AlphaPlane, ImageKey, bake_cutout, Lens, Overlay, lens_parts};
    use crate::unreal_maps::{Channel, Maps, Surface};
    use super::UnrealPose;
    fn bone(name: &str, parent: i32, translation: [f32; 3]) -> Bone {
        Bone { name: name.into(), parent, rotation: [0.0, 0.0, 0.0, 1.0], translation, scale: [1.0; 3] }
    }
    fn yaw(names: [&str; 2], left: [f32; 3], right: [f32; 3]) -> f32 {
        super::facing_yaw(super::lateral_pairs(&[bone("Root", -1, [0.0; 3]), bone(names[0], 0, left), bone(names[1], 0, right)]))
    }
    #[test]
    fn facing_from_side_bones() {
        let q = std::f32::consts::FRAC_PI_2;
        assert_eq!(yaw(["Bip001-L-Hand", "Bip001-R-Hand"], [-0.4, 1.0, 0.0], [0.4, 1.0, 0.0]), 0.0);
        assert_eq!(yaw(["Bip001-L-Hand", "Bip001-R-Hand"], [0.0, 1.0, 0.4], [0.0, 1.0, -0.4]), q);
        assert_eq!(yaw(["hand_l", "hand_r"], [0.4, 1.0, 0.0], [-0.4, 1.0, 0.0]), 2.0 * q);
        assert_eq!(yaw(["LeftHand", "RightHand"], [0.0, 1.0, -0.4], [0.0, 1.0, 0.4]), 3.0 * q);
        assert_eq!(yaw(["HairA", "HairB"], [0.0, 1.0, 0.4], [0.0, 1.0, -0.4]), 0.0);
        let body = [bone("Root", -1, [0.0; 3]), bone("hand_l", 0, [-0.4, 1.0, 0.0]), bone("hand_r", 0, [0.4, 1.0, 0.0])];
        let part = [bone("Root", -1, [0.0; 3]), bone("hand_l", 0, [0.0, 1.0, 0.4]), bone("hand_r", 0, [0.0, 1.0, -0.4])];
        assert_eq!(super::scene_facing_yaw([&part[..], &body[..]].into_iter()), 0.0);
        assert_eq!(super::scene_facing_yaw([&part[..], &part[..], &body[..]].into_iter()), q);
    }
    #[test]
    fn a_still_pose_turns_only_the_listed_bones() {
        let bones = [bone("Root", -1, [0.0; 3]), bone("Hair", 0, [0.0, 1.0, 0.0])];
        let turned = [0.0, 0.0, 1.0, 0.0];
        assert_eq!(super::posed_rotations(&bones, &[(1, turned), (9, turned)]), [[0.0, 0.0, 0.0, 1.0], turned]);
    }
    #[test]
    fn normal_maps_flip_green_for_gltf() {
        let rgba = [200u8, 60, 0, 255].repeat(16).into_iter().chain([55u8, 195, 0, 255].repeat(16)).collect();
        let decoded = HashMap::from([("/g/a_n".to_string(), DecodedTexture { width: 8, height: 4, format: String::new(), rgba })]);
        let image = ImageKey::Normal("/g/a_n".into()).encode(&decoded).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(image.png)).read_info().unwrap();
        let mut out = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut out).unwrap();
        assert_eq!(out[..2], [200, 195]);
        assert!(out[2] > 127);
    }
    #[test]
    fn maps_are_attached_to_the_material() {
        let channel = |index| Some(Channel { texture: "/g/a_r".into(), index });
        let surface = Surface { occlusion: channel(0), roughness: channel(1), metallic: None };
        let maps = Maps { normal: Some("/g/a_n".into()), surface, emission: Some("/g/a_e".into()), emissive: [4.0, 2.0, 0.0] };
        let (mut mat, mut pbr) = (json!({}), json!({ "metallicFactor": 0.0, "roughnessFactor": 1.0 }));
        let strong = super::apply_maps(&mut mat, &mut pbr, &maps, |k| match k {
            ImageKey::Color(_) | ImageKey::Cutout(..) | ImageKey::Overlay(..) => Some(0),
            ImageKey::Normal(_) => Some(1),
            ImageKey::Surface(_) => Some(2),
        });
        assert!(strong);
        assert_eq!(mat["normalTexture"]["index"], 1);
        assert_eq!(mat["occlusionTexture"]["index"], 2);
        assert_eq!(pbr, json!({ "metallicFactor": 0.0, "roughnessFactor": 1.0, "metallicRoughnessTexture": { "index": 2 } }));
        assert_eq!(mat["emissiveFactor"], json!([1.0, 0.5, 0.0]));
        assert_eq!(mat["extensions"]["KHR_materials_emissive_strength"]["emissiveStrength"], 4.0);
    }
    #[test]
    fn a_mask_texture_cuts_out_an_opaque_base() {
        let texture = |width: usize, rgba: Vec<u8>| DecodedTexture { width, height: 1, rgba, format: String::new() };
        let base = texture(1, vec![1, 2, 3, 255]);
        let mask = texture(2, vec![0, 9, 9, 255, 240, 9, 9, 255]);
        let gray = texture(2, vec![90, 9, 9, 255, 200, 9, 9, 255]);
        assert_eq!(bake_cutout(&base, &mask), Some((2, 1, vec![1, 2, 3, 0, 1, 2, 3, 240])));
        assert_eq!(bake_cutout(&base, &gray), None);
        assert_eq!(bake_cutout(&base, &texture(1, vec![255; 4])), None);
        assert_eq!(bake_cutout(&texture(1, vec![1, 2, 3, 0]), &mask), None);
    }

    #[test]
    fn overlays_are_baked_to_plain_alpha_blending() {
        let pixels = [100, 50, 200, 0, 100, 50, 200, 255, 255, 255, 255, 255, 0, 0, 0, 255];
        assert_eq!(Overlay::Additive.bake(&pixels), [128, 64, 255, 0, 128, 64, 255, 200, 255, 255, 255, 255, 0, 0, 0, 0]);
        assert_eq!(Overlay::Modulate.bake(&pixels), [0, 0, 0, 0, 0, 0, 0, 173, 0, 0, 0, 0, 0, 0, 0, 255]);
    }
    #[test]
    fn invisible_lens_parts_are_highlights_and_the_rest_is_a_cover() {
        let section = |material_index: u32| Section { material_index, first_index: material_index * 3, index_count: 3 };
        let mesh = MeshData {
            name: String::new(),
            version: String::new(),
            profile: None,
            bones: vec![],
            materials: vec![],
            sections: vec![section(0), section(1)],
            skeleton: None,
            physics_asset: None,
            physics_bones: vec![],
            sockets: vec![],
            lod_index: 0,
            morphs: vec![],
            positions: vec![],
            normals: vec![],
            uvs2: vec![],
            uvs: [[0.2, 0.5]; 3].into_iter().chain([[0.8, 0.5]; 3]).flatten().collect(),
            indices: (0..6).collect(),
            skin_indices: vec![],
            skin_weights: vec![],
        };
        let plane = |alpha: [u8; 2]| AlphaPlane { width: 2, height: 1, alpha: alpha.to_vec() };
        let (lens, half) = (plane([0, 255]), plane([128, 255]));
        assert_eq!(lens_parts(&mesh, &[Some(&lens), Some(&lens)]), [Some(Lens::Highlight), Some(Lens::Cover)]);
        assert_eq!(lens_parts(&mesh, &[None, Some(&lens)]), [None, None]);
        assert_eq!(lens_parts(&mesh, &[Some(&half), Some(&half)]), [None, None]);
    }
    #[test]
    #[ignore]
    fn export_dir() {
        let root = std::path::PathBuf::from(std::env::var("UE_GLB_ROOT").unwrap());
        let mut files = Vec::new();
        for dir in std::env::var("UE_GLB_DIRS").unwrap().split(',') {
            for e in std::fs::read_dir(root.join(dir)).unwrap().flatten() {
                let p = e.path();
                if p.extension().is_some_and(|x| x == "uasset") {
                    files.push((format!("{}/{}", dir, p.file_name().unwrap().to_string_lossy()), p));
                }
            }
        }
        let t = std::time::Instant::now();
        let bytes = super::build_unreal_glb(&files, unrealfs::find_mappings(&root, 3).as_deref(), std::env::var("UE_GLB_BASE_ONLY").is_err(), &UnrealPose::default(), None).unwrap();
        eprintln!("{} files -> {} KB in {} ms", files.len(), bytes.len() / 1024, t.elapsed().as_millis());
        std::fs::write(std::env::var("UE_GLB_OUT").unwrap(), bytes).unwrap();
    }
}

use std::collections::HashMap;

use serde_json::{Value, json};

type V3 = [f64; 3];
type Q = [f64; 4];

const IDENTITY: Q = [0.0, 0.0, 0.0, 1.0];

#[derive(Clone, Copy, PartialEq)]
enum Side {
    None,
    Left,
    Right,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    UpperLeg,
    LowerLeg,
    Foot,
    Toes,
    Shoulder,
    UpperArm,
    LowerArm,
    Hand,
    Neck,
    Head,
    Eye,
    Jaw,
}

const KIND_NAMES: [(Kind, &[&str]); 12] = [
    (Kind::UpperLeg, &["upleg", "upperleg", "thigh", "legupper", "uppleg"]),
    (Kind::LowerLeg, &["leg", "lowerleg", "calf", "knee", "shin", "leglower", "lowleg"]),
    (Kind::Foot, &["foot", "ankle"]),
    (Kind::Toes, &["toe", "toes", "toebase"]),
    (Kind::Shoulder, &["shoulder", "clavicle", "collar", "collarbone"]),
    (Kind::UpperArm, &["arm", "upperarm", "uparm", "armupper"]),
    (Kind::LowerArm, &["forearm", "lowerarm", "elbow", "armlower", "lowarm"]),
    (Kind::Hand, &["hand", "wrist"]),
    (Kind::Neck, &["neck"]),
    (Kind::Head, &["head"]),
    (Kind::Eye, &["eye"]),
    (Kind::Jaw, &["jaw"]),
];

const PREFIX_TOKENS: [&str; 6] = ["bip", "mixamorig", "j", "def", "jnt", "bone"];

fn tokens(name: &str) -> Vec<String> {
    let name = name.rsplit(':').next().unwrap_or(name);
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut prev: Option<char> = None;
    for c in name.chars() {
        if !c.is_ascii_alphanumeric() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            prev = None;
            continue;
        }
        if let Some(p) = prev {
            let split = (p.is_ascii_lowercase() && c.is_ascii_uppercase()) || (p.is_ascii_digit() != c.is_ascii_digit());
            if split && !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        }
        cur.push(c.to_ascii_lowercase());
        prev = Some(c);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

const FINGER_NAMES: [&[&str]; 5] = [&["thumb"], &["index"], &["middle"], &["ring"], &["little", "pinky"]];

fn core_name(name: &str) -> (Side, String) {
    let mut side = Side::None;
    let mut core = String::new();
    for t in tokens(name) {
        match t.as_str() {
            "left" | "l" => side = Side::Left,
            "right" | "r" => side = Side::Right,
            _ if t.chars().all(|c| c.is_ascii_digit()) || PREFIX_TOKENS.contains(&t.as_str()) => {}
            _ => core.push_str(&t),
        }
    }
    (side, core)
}

fn finger_of(name: &str) -> Option<usize> {
    let (_, core) = core_name(name);
    FINGER_NAMES.iter().position(|words| words.iter().any(|w| core.contains(w)))
}

fn classify(name: &str) -> Option<(Side, Kind)> {
    let (side, core) = core_name(name);
    let kind = KIND_NAMES.iter().find(|(_, names)| names.contains(&core.as_str()))?.0;
    let sided = !matches!(kind, Kind::Neck | Kind::Head | Kind::Jaw);
    (sided == (side != Side::None)).then_some((side, kind))
}

fn add(a: V3, b: V3) -> V3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn scale(a: V3, s: f64) -> V3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn normalize(a: V3) -> Option<V3> {
    let l = dot(a, a).sqrt();
    (l > 1e-6).then(|| scale(a, 1.0 / l))
}

fn qmul(a: Q, b: Q) -> Q {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

fn qinv(q: Q) -> Q {
    [-q[0], -q[1], -q[2], q[3]]
}

fn qnorm(q: Q) -> Q {
    let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if l < 1e-9 { IDENTITY } else { [q[0] / l, q[1] / l, q[2] / l, q[3] / l] }
}

fn qrot(q: Q, v: V3) -> V3 {
    let p = qmul(qmul(q, [v[0], v[1], v[2], 0.0]), qinv(q));
    [p[0], p[1], p[2]]
}

fn axis_angle(axis: V3, angle: f64) -> Q {
    let s = (angle / 2.0).sin();
    [axis[0] * s, axis[1] * s, axis[2] * s, (angle / 2.0).cos()]
}

fn from_basis(x: V3, y: V3, z: V3) -> Q {
    let (m00, m01, m02, m10, m11, m12, m20, m21, m22) = (x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]);
    let trace = m00 + m11 + m22;
    let q = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]
    } else if m00 > m11 && m00 > m22 {
        let s = (1.0 + m00 - m11 - m22).sqrt() * 2.0;
        [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]
    } else if m11 > m22 {
        let s = (1.0 + m11 - m00 - m22).sqrt() * 2.0;
        [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]
    } else {
        let s = (1.0 + m22 - m00 - m11).sqrt() * 2.0;
        [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]
    };
    qnorm(q)
}

fn muscle_rotation(angles: V3) -> Q {
    let swing = (angles[1] * angles[1] + angles[2] * angles[2]).sqrt();
    let q = if swing > 1e-8 { axis_angle([0.0, angles[1] / swing, angles[2] / swing], swing) } else { IDENTITY };
    if angles[0] != 0.0 { qmul(q, axis_angle([1.0, 0.0, 0.0], angles[0])) } else { q }
}

fn v3(v: &Value) -> V3 {
    let f = |k: &str| v[k].as_f64().unwrap_or(0.0);
    [f("x"), f("y"), f("z")]
}

fn quat(v: &Value) -> Q {
    let f = |k: &str, d: f64| v[k].as_f64().unwrap_or(d);
    qnorm([f("x", 0.0), f("y", 0.0), f("z", 0.0), f("w", 1.0)])
}

fn ptr_id(v: &Value) -> i64 {
    v["path_id"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0)
}

fn ptr(id: i64) -> Value {
    json!({ "file_id": 0, "m_FileID": 0, "m_PathID": id.to_string(), "path_id": id.to_string() })
}

fn xyz(v: V3) -> Value {
    json!({ "x": v[0], "y": v[1], "z": v[2] })
}

fn xyzw(q: Q) -> Value {
    json!({ "x": q[0], "y": q[1], "z": q[2], "w": q[3] })
}

struct Rig<'a> {
    transforms: &'a HashMap<i64, Value>,
    names: HashMap<i64, String>,
    father: HashMap<i64, i64>,
    children: HashMap<i64, Vec<i64>>,
    descendants: HashMap<i64, usize>,
}

impl<'a> Rig<'a> {
    fn new(transforms: &'a HashMap<i64, Value>, game_objects: &HashMap<i64, Value>) -> Self {
        let mut names = HashMap::new();
        let mut father = HashMap::new();
        let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
        for (&id, t) in transforms {
            let go = ptr_id(&t["m_GameObject"]);
            names.insert(id, game_objects.get(&go).and_then(|g| g["name"].as_str()).unwrap_or("").to_string());
            let f = ptr_id(&t["m_Father"]);
            father.insert(id, f);
            if f != 0 {
                children.entry(f).or_default().push(id);
            }
        }
        children.values_mut().for_each(|c| c.sort_unstable());
        let mut rig = Rig { transforms, names, father, children, descendants: HashMap::new() };
        for r in rig.roots() {
            rig.count(r);
        }
        rig
    }

    fn roots(&self) -> Vec<i64> {
        let mut roots: Vec<i64> = self.father.iter().filter(|&(_, f)| *f == 0 || !self.transforms.contains_key(f)).map(|(&id, _)| id).collect();
        roots.sort_unstable_by_key(|r| (std::cmp::Reverse(self.descendants.get(r).copied().unwrap_or(0)), *r));
        roots
    }

    fn count(&mut self, id: i64) -> usize {
        let kids = self.children.get(&id).cloned().unwrap_or_default();
        let n = kids.iter().map(|&c| 1 + self.count(c)).sum();
        self.descendants.insert(id, n);
        n
    }

    fn parent(&self, id: i64) -> Option<i64> {
        self.father.get(&id).copied().filter(|f| *f != 0 && self.transforms.contains_key(f))
    }

    fn ancestors(&self, id: i64) -> Vec<i64> {
        let mut out = vec![id];
        let mut cur = id;
        while let Some(p) = self.parent(cur) {
            out.push(p);
            cur = p;
        }
        out
    }

    fn is_under(&self, id: i64, ancestor: i64) -> bool {
        id != ancestor && self.ancestors(id).contains(&ancestor)
    }

    fn best(&self, found: &[(i64, Side, Kind)], side: Side, kind: Kind, under: Option<i64>) -> Option<i64> {
        found
            .iter()
            .filter(|&&(id, s, k)| s == side && k == kind && under.is_none_or(|u| self.is_under(id, u)))
            .map(|&(id, _, _)| id)
            .max_by(|&a, &b| self.descendants[&a].cmp(&self.descendants[&b]).then_with(|| self.names[&b].len().cmp(&self.names[&a].len())).then_with(|| b.cmp(&a)))
    }

    fn subtree(&self, id: i64) -> Vec<i64> {
        let mut out = Vec::new();
        let mut stack = self.children.get(&id).cloned().unwrap_or_default();
        while let Some(c) = stack.pop() {
            out.push(c);
            stack.extend(self.children.get(&c).into_iter().flatten());
        }
        out
    }

    fn finger_chain(&self, hand: i64, finger: usize) -> [Option<i64>; 3] {
        let is = |id: i64| finger_of(&self.names[&id]) == Some(finger);
        let pick = |ids: Vec<i64>| ids.into_iter().filter(|&c| is(c)).max_by_key(|c| self.descendants[c]);
        let proximal = pick(self.subtree(hand).into_iter().filter(|&c| !self.parent(c).is_some_and(is)).collect());
        let intermediate = proximal.and_then(|p| pick(self.children.get(&p).cloned().unwrap_or_default()));
        let distal = intermediate.and_then(|p| pick(self.children.get(&p).cloned().unwrap_or_default()));
        [proximal, intermediate, distal]
    }

    fn rel_path(&self, id: i64, root: i64) -> String {
        let mut parts: Vec<&str> = self.ancestors(id).into_iter().take_while(|&a| a != root).map(|a| self.names[&a].as_str()).collect();
        parts.reverse();
        parts.join("/")
    }

    fn world(&self, id: i64, root: i64) -> (V3, Q) {
        let chain: Vec<i64> = self.ancestors(id).into_iter().take_while(|&a| a != root).collect();
        let (mut p, mut q) = ([0.0; 3], IDENTITY);
        for &a in chain.iter().rev() {
            let t = &self.transforms[&a];
            p = add(p, qrot(q, v3(&t["m_LocalPosition"])));
            q = qnorm(qmul(q, quat(&t["m_LocalRotation"])));
        }
        (p, q)
    }
}

struct Axes {
    x: V3,
    w_z: V3,
    w_y: Option<V3>,
    twist: Option<(V3, V3)>,
    min: V3,
    max: V3,
    neutral: V3,
}

fn axes_json(axes: &Axes, parent_rot: Q, bone_rot: Q) -> Value {
    let x = axes.x;
    let y = normalize(sub(axes.w_z, scale(x, dot(axes.w_z, x)))).unwrap_or_else(|| {
        let alt = if x[1].abs() < 0.9 { [0.0, 1.0, 0.0] } else { [0.0, 0.0, 1.0] };
        normalize(cross(alt, x)).unwrap_or([0.0, 1.0, 0.0])
    });
    let z = cross(x, y);
    let frame = from_basis(x, y, z);
    let sign = |v: f64| if v < 0.0 { -1.0 } else { 1.0 };
    let sgn_y = axes.w_y.map_or(1.0, |w| sign(dot(cross(y, x), w)));
    let sgn_x = axes.twist.map_or(1.0, |(a, b)| sign(dot(cross(x, a), b)));
    let sgn = [sgn_x, sgn_y, 1.0];
    let rad = |v: V3| scale(v, std::f64::consts::PI / 180.0);
    let neutral = rad(axes.neutral);
    let offset = muscle_rotation([neutral[0] * sgn[0], neutral[1] * sgn[1], neutral[2] * sgn[2]]);
    let pre = qnorm(qmul(qmul(qinv(parent_rot), frame), offset));
    let post = qnorm(qmul(qinv(bone_rot), frame));
    json!({
        "m_PreQ": xyzw(pre),
        "m_PostQ": xyzw(post),
        "m_Sgn": { "x": sgn[0], "y": sgn[1], "z": sgn[2], "w": 1.0 },
        "m_Limit": { "m_Min": xyz(rad(axes.min)), "m_Max": xyz(rad(axes.max)) },
        "m_Length": 1.0,
        "m_Type": 1
    })
}

#[derive(Default)]
struct Sink {
    ids: Vec<u32>,
    nodes: Vec<Value>,
    axes_array: Vec<Value>,
    tos: Vec<Value>,
    humanoid_bones: serde_json::Map<String, Value>,
}

impl Sink {
    fn push(&mut self, rig: &Rig, root: i64, b: i64, axes: Option<Axes>, public: usize) -> i64 {
        let path = rig.rel_path(b, root);
        let hash = crc32fast::hash(path.as_bytes());
        let parent_rot = rig.parent(b).map_or(IDENTITY, |p| rig.world(p, root).1);
        let bone_rot = rig.world(b, root).1;
        let axes = match axes {
            Some(a) => axes_json(&a, parent_rot, bone_rot),
            None => json!({ "m_PreQ": xyzw(qinv(parent_rot)), "m_PostQ": xyzw(qinv(bone_rot)), "m_Sgn": { "x": 1.0, "y": 1.0, "z": 1.0, "w": 1.0 }, "m_Limit": { "m_Min": xyz([0.0; 3]), "m_Max": xyz([0.0; 3]) }, "m_Length": 1.0, "m_Type": 1 }),
        };
        let node = self.nodes.len() as i64;
        self.humanoid_bones.insert(public.to_string(), json!({ "bone_path": path }));
        self.nodes.push(json!({ "m_ParentId": -1, "m_AxesId": self.axes_array.len() }));
        self.ids.push(hash);
        self.axes_array.push(axes);
        self.tos.push(json!({ "first": hash, "second": path }));
        node
    }
}

pub(crate) fn synthesize(transforms: &HashMap<i64, Value>, game_objects: &HashMap<i64, Value>, next_id: &mut i64) -> Vec<(Value, Value)> {
    let rig = Rig::new(transforms, game_objects);
    rig.roots().into_iter().filter_map(|root| synthesize_root(&rig, root, next_id)).collect()
}

fn synthesize_root(rig: &Rig, root: i64, next_id: &mut i64) -> Option<(Value, Value)> {
    let found: Vec<(i64, Side, Kind)> = rig.subtree(root).into_iter().chain([root]).filter_map(|id| classify(&rig.names[&id]).map(|(s, k)| (id, s, k))).collect();
    if found.is_empty() {
        return None;
    }
    let limb = |side: Side, kinds: [Kind; 3]| -> Option<[i64; 3]> {
        let a = rig.best(&found, side, kinds[0], None)?;
        let b = rig.best(&found, side, kinds[1], Some(a))?;
        let c = rig.best(&found, side, kinds[2], Some(b))?;
        Some([a, b, c])
    };
    let legs = [Kind::UpperLeg, Kind::LowerLeg, Kind::Foot];
    let arms = [Kind::UpperArm, Kind::LowerArm, Kind::Hand];
    let (Some(ll), Some(rl), Some(la), Some(ra)) = (limb(Side::Left, legs), limb(Side::Right, legs), limb(Side::Left, arms), limb(Side::Right, arms))
    else {
        return None;
    };
    let neck = rig.best(&found, Side::None, Kind::Neck, None);
    let Some(head) = rig.best(&found, Side::None, Kind::Head, neck) else { return None };
    let top = neck.unwrap_or(head);
    let head_chain = rig.ancestors(top);
    let lca = |id: i64| rig.ancestors(id).into_iter().find(|a| head_chain.contains(a));
    let (Some(h1), Some(h2)) = (lca(ll[0]), lca(rl[0])) else { return None };
    let hips = if rig.is_under(h1, h2) { h2 } else { h1 };
    if hips == top || [ll[0], rl[0], la[0], ra[0]].iter().any(|&b| !rig.is_under(b, hips)) {
        return None;
    }
    let mut spine: Vec<i64> = head_chain.iter().copied().skip(1).take_while(|&a| a != hips).collect();
    spine.reverse();
    if spine.is_empty() {
        return None;
    }
    let mut bones: [Option<i64>; 25] = [None; 25];
    bones[0] = Some(hips);
    bones[1] = Some(ll[0]);
    bones[2] = Some(rl[0]);
    bones[3] = Some(ll[1]);
    bones[4] = Some(rl[1]);
    bones[5] = Some(ll[2]);
    bones[6] = Some(rl[2]);
    bones[7] = Some(spine[0]);
    bones[8] = spine.get(1).copied();
    bones[9] = (spine.len() > 2).then(|| *spine.last().unwrap());
    bones[10] = neck;
    bones[11] = Some(head);
    bones[12] = rig.best(&found, Side::Left, Kind::Shoulder, None).filter(|&s| rig.is_under(la[0], s));
    bones[13] = rig.best(&found, Side::Right, Kind::Shoulder, None).filter(|&s| rig.is_under(ra[0], s));
    bones[14] = Some(la[0]);
    bones[15] = Some(ra[0]);
    bones[16] = Some(la[1]);
    bones[17] = Some(ra[1]);
    bones[18] = Some(la[2]);
    bones[19] = Some(ra[2]);
    bones[20] = rig.best(&found, Side::Left, Kind::Toes, Some(ll[2]));
    bones[21] = rig.best(&found, Side::Right, Kind::Toes, Some(rl[2]));
    bones[22] = rig.best(&found, Side::Left, Kind::Eye, Some(head));
    bones[23] = rig.best(&found, Side::Right, Kind::Eye, Some(head));
    bones[24] = rig.best(&found, Side::None, Kind::Jaw, Some(head));
    let pos = |id: i64| rig.world(id, root).0;
    let right = normalize(sub(pos(rl[0]), pos(ll[0]))).or_else(|| normalize(sub(pos(ra[0]), pos(la[0])))).unwrap_or([1.0, 0.0, 0.0]);
    let up0 = sub(pos(head), pos(hips));
    let up = normalize(sub(up0, scale(right, dot(up0, right)))).unwrap_or([0.0, 1.0, 0.0]);
    let fwd = cross(right, up);
    let head_up = {
        let k = (0..3).max_by(|&a, &b| up[a].abs().total_cmp(&up[b].abs())).unwrap_or(1);
        let mut axis = [0.0; 3];
        axis[k] = up[k].signum();
        if dot(axis, up) > 0.87 { axis } else { up }
    };
    let jaw_x = normalize(sub(fwd, scale(head_up, dot(fwd, head_up)))).unwrap_or(fwd);
    let neg = |v: V3| scale(v, -1.0);
    let out = |i: usize| if i % 2 == 1 { neg(right) } else { right };
    let dir = |a: i64, b: Option<i64>, fallback: V3| b.and_then(|b| normalize(sub(pos(b), pos(a)))).unwrap_or(fallback);
    let toward = |v: V3, r: V3| if dot(v, r) >= 0.0 { v } else { neg(v) };
    let elbow = |arm: [i64; 3]| -> V3 {
        normalize(cross(sub(pos(arm[1]), pos(arm[0])), sub(pos(arm[2]), pos(arm[1]))))
            .map(|n| toward(n, up))
            .filter(|&n| dot(n, up) > 0.7)
            .unwrap_or(up)
    };
    let elbows = [elbow(la), elbow(ra)];
    let spine_next = |i: usize| -> Option<i64> {
        let chain: Vec<i64> = [bones[7], bones[8], bones[9], bones[10], bones[11]].into_iter().flatten().collect();
        let me = bones[i]?;
        chain.iter().position(|&b| b == me).and_then(|p| chain.get(p + 1).copied())
    };
    let deg = |x: f64, y: f64, z: f64| [x, y, z];
    let spec = |i: usize| -> Option<Axes> {
        let b = bones[i]?;
        Some(match i {
            1 | 2 => Axes { x: dir(b, bones[i + 2], neg(up)), w_z: neg(fwd), w_y: Some(out(i)), twist: Some((fwd, out(i))), min: deg(-60.0, -60.0, -90.0), max: deg(60.0, 60.0, 50.0), neutral: deg(0.0, 0.0, -30.0) },
            3 | 4 => Axes { x: dir(b, bones[i + 2], neg(up)), w_z: fwd, w_y: None, twist: Some((fwd, out(i))), min: deg(-90.0, 0.0, -80.0), max: deg(90.0, 0.0, 80.0), neutral: deg(0.0, 0.0, -80.0) },
            5 | 6 => Axes { x: neg(dir(b, bones[i - 2], up)), w_z: neg(fwd), w_y: Some(out(i)), twist: None, min: deg(0.0, -30.0, -50.0), max: deg(0.0, 30.0, 50.0), neutral: [0.0; 3] },
            7..=11 => {
                let lim = if i == 9 { 20.0 } else { 40.0 };
                Axes { x: if i == 11 { head_up } else { dir(b, spine_next(i), up) }, w_z: neg(fwd), w_y: Some(right), twist: Some((fwd, right)), min: deg(-lim, -lim, -lim), max: deg(lim, lim, lim), neutral: [0.0; 3] }
            }
            12 | 13 => Axes { x: dir(b, bones[i + 2], out(i - 11)), w_z: up, w_y: Some(neg(fwd)), twist: None, min: deg(0.0, -15.0, -15.0), max: deg(0.0, 15.0, 30.0), neutral: [0.0; 3] },
            14 | 15 => Axes { x: dir(b, bones[i + 2], out(i - 13)), w_z: elbows[i - 14], w_y: Some(neg(fwd)), twist: Some((fwd, up)), min: deg(-90.0, -100.0, -60.0), max: deg(90.0, 100.0, 100.0), neutral: deg(0.0, -30.0, -40.0) },
            16 | 17 => {
                let x = dir(b, bones[i + 2], out(i - 15));
                let w_z = normalize(cross(elbows[i - 16], x)).map_or(neg(fwd), |c| toward(c, neg(fwd)));
                Axes { x, w_z, w_y: None, twist: Some((fwd, up)), min: deg(-90.0, 0.0, -80.0), max: deg(90.0, 0.0, 80.0), neutral: deg(0.0, 0.0, -80.0) }
            }
            18 | 19 => Axes { x: neg(dir(b, bones[i - 2], neg(out(i - 17)))), w_z: elbows[i - 18], w_y: Some(neg(fwd)), twist: None, min: deg(0.0, -40.0, -80.0), max: deg(0.0, 40.0, 80.0), neutral: [0.0; 3] },
            20 | 21 => Axes { x: fwd, w_z: neg(up), w_y: None, twist: None, min: deg(0.0, 0.0, -50.0), max: deg(0.0, 0.0, 50.0), neutral: [0.0; 3] },
            22 | 23 => Axes { x: fwd, w_z: up, w_y: Some(out(i - 21)), twist: None, min: deg(0.0, -20.0, -10.0), max: deg(0.0, 20.0, 15.0), neutral: [0.0; 3] },
            24 => Axes { x: jaw_x, w_z: head_up, w_y: Some(neg(right)), twist: None, min: deg(0.0, -10.0, -10.0), max: deg(0.0, 10.0, 10.0), neutral: deg(0.0, 0.0, -10.3) },
            _ => return None,
        })
    };
    let mut sink = Sink::default();
    const PUBLIC_INDEX: [usize; 25] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 54, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23];
    let human_bone_index: Vec<i64> = bones.iter().enumerate().map(|(i, bone)| bone.map_or(-1, |b| sink.push(rig, root, b, spec(i), PUBLIC_INDEX[i]))).collect();
    let mut hands = Vec::new();
    for (side, hand) in [(0usize, la[2]), (1, ra[2])] {
        let chains: Vec<[Option<i64>; 3]> = (0..5).map(|f| rig.finger_chain(hand, f)).collect();
        let base = |f: usize| chains[f][0].map(pos);
        let hp = pos(hand);
        let flip = if side == 0 { 1.0 } else { -1.0 };
        let palm = match (base(1), base(4).or(base(3))) {
            (Some(i), Some(l)) => normalize(cross(sub(i, hp), sub(l, hp))).map(|p| scale(p, flip)),
            _ => None,
        }
        .unwrap_or(neg(up));
        let away = |a: Option<V3>, b: Option<V3>| a.zip(b).and_then(|(a, b)| normalize(sub(a, b)));
        let mut index = Vec::new();
        for (f, chain) in chains.iter().enumerate() {
            let spread = match f {
                0 => away(base(0), base(1)),
                1 | 2 => away(base(1), base(2)),
                3 => away(base(3), base(2)),
                _ => away(base(4), base(3).or(base(2))),
            };
            for (k, bone) in chain.iter().enumerate() {
                let Some(b) = *bone else {
                    index.push(-1);
                    continue;
                };
                let x = match chain.get(k + 1).copied().flatten() {
                    Some(next) => dir(b, Some(next), out(side + 1)),
                    None => k.checked_sub(1).and_then(|p| chain[p]).map_or(out(side + 1), |p| dir(p, Some(b), out(side + 1))),
                };
                let (spread_lim, curl_min, curl_max, neutral) = match (f, k) {
                    (0, 0) => (25.0, -20.0, 20.0, deg(0.0, -11.6, 13.5)),
                    (0, _) => (0.0, -40.0, 35.0, deg(0.0, 0.0, -22.6)),
                    (2 | 3, 0) => (7.5, -50.0, 50.0, deg(0.0, 0.0, -33.4)),
                    (_, 0) => (20.0, -50.0, 50.0, deg(0.0, 0.0, -33.4)),
                    _ => (0.0, -45.0, 45.0, deg(0.0, 0.0, -36.5)),
                };
                let (w_z, w_y) = if f == 0 {
                    let c = cross(palm, x);
                    let outward = spread.map_or(side == 1, |s| dot(c, s) >= 0.0);
                    (if outward { c } else { neg(c) }, (k == 0).then(|| neg(palm)))
                } else {
                    (neg(palm), if k == 0 { spread } else { None })
                };
                let axes = Axes { x, w_z, w_y, twist: None, min: [0.0, -spread_lim, curl_min], max: [0.0, spread_lim, curl_max], neutral };
                index.push(sink.push(rig, root, b, Some(axes), 24 + side * 15 + f * 3 + k));
            }
        }
        hands.push(index);
    }
    let Sink { ids, nodes, axes_array, tos, humanoid_bones } = sink;
    let hips_pos = pos(hips);
    let human_scale = if hips_pos[1] > 0.01 { hips_pos[1] } else { 1.0 };
    let avatar_id = *next_id;
    let animator_id = *next_id - 1;
    *next_id -= 2;
    let root_go = ptr_id(&rig.transforms[&root]["m_GameObject"]);
    let avatar = json!({
        "name": format!("{} (synthesized)", rig.names[&root]),
        "path_id": avatar_id.to_string(),
        "synthetic": true,
        "m_Avatar": {
            "m_AvatarSkeleton": { "m_ID": ids, "m_Node": nodes, "m_AxesArray": axes_array },
            "m_Human": {
                "m_HumanBoneIndex": human_bone_index,
                "m_LeftHand": { "m_HandBoneIndex": hands[0] },
                "m_RightHand": { "m_HandBoneIndex": hands[1] },
                "m_Scale": human_scale,
                "m_RootX": { "t": xyz(hips_pos), "q": xyzw(IDENTITY), "s": xyz([1.0; 3]) }
            }
        },
        "m_TOS": tos,
        "humanoidBones": humanoid_bones
    });
    let animator = json!({
        "path_id": animator_id.to_string(),
        "m_GameObject": ptr(root_go),
        "m_Avatar": ptr(avatar_id),
        "m_Controller": ptr(0),
        "m_Enabled": 1,
        "m_HasTransformHierarchy": true,
        "m_ApplyRootMotion": false
    });
    Some((avatar, animator))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_common_bone_names() {
        assert!(matches!(classify("LeftUpLeg"), Some((Side::Left, Kind::UpperLeg))));
        assert!(matches!(classify("mixamorig:RightForeArm"), Some((Side::Right, Kind::LowerArm))));
        assert!(matches!(classify("Bip01 L Thigh"), Some((Side::Left, Kind::UpperLeg))));
        assert!(matches!(classify("J_Bip_R_UpperArm"), Some((Side::Right, Kind::UpperArm))));
        assert!(matches!(classify("Head"), Some((Side::None, Kind::Head))));
        assert!(classify("LeftUpLeg_H").is_none());
        assert!(classify("LeftHandThumb1").is_none());
        assert!(classify("Leg").is_none());
    }

    #[test]
    fn rest_pose_has_zero_muscles_except_neutral_offsets() {
        let x = [1.0, 0.0, 0.0];
        let axes = Axes { x, w_z: [0.0, 1.0, 0.0], w_y: Some([0.0, 0.0, -1.0]), twist: Some(([0.0, 0.0, 1.0], [0.0, 1.0, 0.0])), min: [-90.0; 3], max: [90.0; 3], neutral: [0.0; 3] };
        let j = axes_json(&axes, IDENTITY, IDENTITY);
        let pre = quat(&j["m_PreQ"]);
        let post = quat(&j["m_PostQ"]);
        let local = qmul(pre, qinv(post));
        assert!((local[3].abs() - 1.0).abs() < 1e-9);
        let up = muscle_rotation([0.0, 0.0, 0.5 * j["m_Sgn"]["z"].as_f64().unwrap()]);
        let moved = qrot(qmul(qmul(pre, up), qinv(post)), x);
        assert!(moved[1] > 0.4);
    }

    fn rig_bones(tag: &str) -> Vec<(String, Option<usize>, V3)> {
        let mut bones: Vec<(String, Option<usize>, V3)> = vec![(tag.into(), None, [0.0; 3]), ("Hips".into(), Some(0), [0.0, 1.0, 0.0]), ("Spine".into(), Some(1), [0.0, 0.2, 0.0]), ("Neck".into(), Some(2), [0.0, 0.3, 0.0]), ("Head".into(), Some(3), [0.0, 0.1, 0.0])];
        for (side, sign) in [("Left", -1.0), ("Right", 1.0)] {
            for (parent, names, step) in [(1, ["UpLeg", "Leg", "Foot"], [0.0, -0.4, 0.0]), (2, ["Arm", "ForeArm", "Hand"], [sign * 0.3, 0.0, 0.0])] {
                let mut parent = parent;
                for (i, name) in names.iter().enumerate() {
                    bones.push((format!("{side}{name}"), Some(parent), if i == 0 { [sign * 0.1, 0.0, 0.0] } else { step }));
                    parent = bones.len() - 1;
                }
            }
        }
        bones
    }

    fn synthesize_rigs(rigs: &[Vec<(String, Option<usize>, V3)>]) -> Vec<(Value, Value)> {
        let (mut transforms, mut game_objects) = (HashMap::new(), HashMap::new());
        for (r, bones) in rigs.iter().enumerate() {
            let id = |i: usize| (r * 1000 + i + 1) as i64;
            for (i, (name, parent, position)) in bones.iter().enumerate() {
                transforms.insert(id(i), json!({ "m_GameObject": ptr(id(i)), "m_Father": ptr(parent.map_or(0, id)), "m_LocalPosition": xyz(*position), "m_LocalRotation": xyzw(IDENTITY) }));
                game_objects.insert(id(i), json!({ "name": name }));
            }
        }
        synthesize(&transforms, &game_objects, &mut -1)
    }

    #[test]
    fn every_complete_hierarchy_gets_its_own_avatar() {
        let part = vec![("Part".to_string(), None, [0.0; 3]), ("Neck".to_string(), Some(0), [0.0, 1.0, 0.0]), ("Head".to_string(), Some(1), [0.0, 0.1, 0.0])];
        let rigs = [rig_bones("A"), part, rig_bones("B")];
        let first = synthesize_rigs(&rigs);
        let owners: Vec<i64> = first.iter().map(|(_, animator)| ptr_id(&animator["m_GameObject"])).collect();
        assert_eq!(owners, [1, 2001]);
        assert_ne!(first[0].0["path_id"], first[1].0["path_id"]);
        assert_eq!(first[0].0["humanoidBones"], first[1].0["humanoidBones"]);
        for _ in 0..20 {
            assert_eq!(synthesize_rigs(&rigs), first);
        }
    }
}

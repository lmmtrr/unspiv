use std::collections::HashMap;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::glb::Builder;

pub fn conv_t(t: [f32; 3]) -> [f32; 3] {
    [-t[0], t[1], t[2]]
}

pub fn conv_q(q: [f32; 4]) -> [f32; 4] {
    let len = q.iter().map(|c| c * c).sum::<f32>().sqrt().max(1e-12);
    [q[0] / len, -q[1] / len, -q[2] / len, q[3] / len]
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityPose {
    pub nodes: Vec<PoseNode>,
    pub parts: Vec<PosePart>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseNode {
    pub file: String,
    pub path_id: String,
    pub parent: Option<usize>,
    pub translation: [f32; 3],
    pub rotation: [f32; 4],
    pub scale: [f32; 3],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PosePart {
    pub file: String,
    pub path_id: String,
    pub triangles: Option<Vec<[u32; 3]>>,
    pub skin: Option<PoseSkin>,
    pub weights: Vec<(String, f32)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoseSkin {
    pub nodes: Vec<usize>,
    pub bind_poses: Vec<f32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub name: String,
    pub frame_rate: f32,
    pub frames: usize,
    pub tracks: Vec<Track>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Channel {
    Translation,
    Rotation,
    Scale,
    Weights,
}

#[derive(Deserialize)]
pub struct Track {
    pub part: Option<usize>,
    pub node: Option<usize>,
    pub channel: Channel,
    pub width: usize,
    pub keys: usize,
    #[serde(skip)]
    pub values: Vec<f32>,
}

#[derive(Deserialize)]
pub struct PoseRequest<P> {
    pub id: String,
    pub name: String,
    pub dest: String,
    pub pose: P,
    pub clip: Option<Clip>,
}

impl<P: DeserializeOwned> PoseRequest<P> {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let broken = || "broken export request".to_string();
        let (len, rest) = bytes.split_first_chunk::<4>().ok_or_else(broken)?;
        let (head, body) = rest.split_at_checked(u32::from_le_bytes(*len) as usize).ok_or_else(broken)?;
        let mut request: Self = serde_json::from_slice(head).map_err(|e| e.to_string())?;
        if body.len() % 4 != 0 {
            return Err(broken());
        }
        let mut floats = body.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
        if let Some(clip) = &mut request.clip {
            if clip.frames == 0 || !clip.frame_rate.is_finite() || clip.frame_rate <= 0.0 {
                return Err(broken());
            }
            for t in &mut clip.tracks {
                let width = match t.channel {
                    Channel::Rotation => 4,
                    Channel::Weights => t.width,
                    _ => 3,
                };
                if t.width != width || width == 0 || (t.keys != 1 && t.keys != clip.frames) {
                    return Err(broken());
                }
                let count = t.keys.checked_mul(width).ok_or_else(broken)?;
                t.values = floats.by_ref().take(count).collect();
                if t.values.len() != count || t.values.iter().any(|v| !v.is_finite()) {
                    return Err(broken());
                }
            }
        }
        if floats.next().is_some() { Err(broken()) } else { Ok(request) }
    }
}

pub struct Target {
    pub node: usize,
    pub columns: Option<Vec<Option<usize>>>,
}

impl Target {
    pub fn node(node: usize) -> Self {
        Self { node, columns: None }
    }
}

fn converted(track: &Track, columns: Option<&[Option<usize>]>) -> Vec<f32> {
    match track.channel {
        Channel::Translation => track.values.chunks_exact(3).flat_map(|v| conv_t([v[0], v[1], v[2]])).collect(),
        Channel::Rotation => {
            let mut last = [0.0; 4];
            track
                .values
                .chunks_exact(4)
                .flat_map(|v| {
                    let q = conv_q([v[0], v[1], v[2], v[3]]);
                    let dot: f32 = q.iter().zip(last).map(|(a, b)| a * b).sum();
                    last = if dot < 0.0 { q.map(|c| -c) } else { q };
                    last
                })
                .collect()
        }
        Channel::Weights => match columns {
            Some(columns) => track.values.chunks_exact(track.width).flat_map(|v| columns.iter().map(|c| c.and_then(|c| v.get(c)).copied().unwrap_or(0.0))).collect(),
            None => track.values.clone(),
        },
        Channel::Scale => track.values.clone(),
    }
}

pub fn write_clip(b: &mut Builder, clip: &Clip, target_of: impl Fn(&Track) -> Result<Option<Target>, String>) -> Result<Option<Value>, String> {
    let mut times: HashMap<usize, usize> = HashMap::new();
    let mut samplers: Vec<Value> = Vec::new();
    let mut channels: Vec<Value> = Vec::new();
    let end = (clip.frames - 1) as f32 / clip.frame_rate;
    for track in &clip.tracks {
        let Some(target) = target_of(track)? else { continue };
        let mut values = converted(track, target.columns.as_deref());
        if values.is_empty() {
            continue;
        }
        let keys = if track.keys == 1 && clip.frames > 1 {
            values.extend_from_within(..);
            2
        } else {
            track.keys
        };
        let input = *times.entry(keys).or_insert_with(|| {
            let step = if keys > 1 { end / (keys - 1) as f32 } else { 0.0 };
            b.floats(&(0..keys).map(|k| k as f32 * step).collect::<Vec<_>>(), 1, "SCALAR", true, None)
        });
        let (path, width, kind) = match track.channel {
            Channel::Translation => ("translation", 3, "VEC3"),
            Channel::Rotation => ("rotation", 4, "VEC4"),
            Channel::Scale => ("scale", 3, "VEC3"),
            Channel::Weights => ("weights", 1, "SCALAR"),
        };
        let output = b.floats(&values, width, kind, false, None);
        samplers.push(json!({ "input": input, "output": output, "interpolation": "LINEAR" }));
        channels.push(json!({ "sampler": samplers.len() - 1, "target": { "node": target.node, "path": path } }));
    }
    Ok((!channels.is_empty()).then(|| json!({ "name": clip.name, "samplers": samplers, "channels": channels })))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use super::super::glb::Builder;
    use super::{PoseRequest, Target, write_clip};
    type Request = PoseRequest<serde_json::Value>;
    fn request(tracks: serde_json::Value, values: &[f32]) -> Vec<u8> {
        let head = json!({ "id": "a", "name": "n", "dest": "d", "pose": {}, "clip": { "name": "c", "frameRate": 10.0, "frames": 3, "tracks": tracks } }).to_string();
        let mut out = (head.len() as u32).to_le_bytes().to_vec();
        out.extend_from_slice(head.as_bytes());
        out.extend(values.iter().flat_map(|v| v.to_le_bytes()));
        out
    }
    fn floats(b: &Builder, accessor: usize) -> Vec<f32> {
        let view = &b.views[b.accessors[accessor]["bufferView"].as_u64().unwrap() as usize];
        let start = view["byteOffset"].as_u64().unwrap() as usize;
        let len = view["byteLength"].as_u64().unwrap() as usize;
        b.bin[start..start + len].chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
    }
    #[test]
    fn tracks_become_gltf_channels() {
        let tracks = json!([
            { "node": 2, "channel": "translation", "width": 3, "keys": 1 },
            { "node": 2, "channel": "rotation", "width": 4, "keys": 3 },
            { "part": 0, "channel": "weights", "width": 2, "keys": 3 },
        ]);
        let mut values = vec![1.0, 2.0, 3.0];
        values.extend([0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, -1.0, 0.0, 2.0, 0.0, 0.0]);
        values.extend([0.0, 1.0, 0.5, 0.5, 1.0, 0.0]);
        let request = Request::parse(&request(tracks, &values)).unwrap();
        let mut b = Builder::default();
        let out = write_clip(&mut b, request.clip.as_ref().unwrap(), |t| Ok(Some(Target { node: t.node.unwrap_or(9), columns: t.part.map(|_| vec![Some(1), None, Some(0)]) }))).unwrap().unwrap();
        let read = |i: usize, key: &str| floats(&b, out["samplers"][i][key].as_u64().unwrap() as usize);
        assert_eq!(read(0, "input"), [0.0, 0.2]);
        assert_eq!(read(0, "output"), [-1.0, 2.0, 3.0, -1.0, 2.0, 3.0]);
        assert_eq!(read(1, "input"), [0.0, 0.1, 0.2]);
        assert_eq!(read(1, "output")[..8], [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]);
        assert_eq!(read(1, "output")[9].abs(), 1.0);
        assert_eq!(read(2, "output"), [1.0, 0.0, 0.0, 0.5, 0.0, 0.5, 0.0, 0.0, 1.0]);
        assert_eq!(out["channels"][2]["target"], json!({ "node": 9, "path": "weights" }));
    }
    #[test]
    fn broken_requests_are_refused() {
        let track = |keys: usize| json!([{ "node": 0, "channel": "scale", "width": 3, "keys": keys }]);
        assert!(Request::parse(&request(track(1), &[1.0; 3])).is_ok());
        assert!(Request::parse(&request(track(1), &[1.0; 2])).is_err());
        assert!(Request::parse(&request(track(1), &[1.0; 4])).is_err());
        assert!(Request::parse(&request(track(2), &[1.0; 6])).is_err());
        assert!(Request::parse(&[1, 0]).is_err());
    }
}

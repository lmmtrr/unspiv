use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use unityfs::anim::PositionRange;

use super::ClipBindings;
use super::clip_fit::Positions;
use crate::index::{Reader, Writer};

const CLIPS_FORMAT: u64 = 2;
const WITHOUT_POSITIONS: u64 = 1;
const MAGIC: &[u8; 8] = b"UNSPVCLP";

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ClipFile {
    pub path: String,
    pub size: u64,
    pub mtime: i64,
}

pub type SavedClips<'a> = (&'a ClipFile, &'a ClipBindings, Option<&'a Positions>);
pub type LoadedClips = HashMap<ClipFile, (ClipBindings, Option<Positions>)>;

pub fn clip_cache_file(index_file: &Path) -> PathBuf {
    index_file.with_extension("clips")
}

pub fn save_clips(cache_file: &Path, files: &[SavedClips]) -> std::io::Result<()> {
    if let Some(dir) = cache_file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = cache_file.with_extension("clips-tmp");
    std::fs::write(&tmp, encode(files))?;
    std::fs::rename(tmp, cache_file)
}

pub fn load_clips(cache_file: &Path) -> Option<LoadedClips> {
    decode(&std::fs::read(cache_file).ok()?)
}

fn encode(files: &[SavedClips]) -> Vec<u8> {
    let mut sets: Vec<Vec<u32>> = Vec::new();
    let mut ids: HashMap<Vec<u32>, u64> = HashMap::new();
    let mut id_of = |set: &HashSet<u32>| {
        let mut sorted: Vec<u32> = set.iter().copied().collect();
        sorted.sort_unstable();
        *ids.entry(sorted).or_insert_with_key(|sorted| {
            sets.push(sorted.clone());
            sets.len() as u64 - 1
        })
    };
    let mut body = Writer(Vec::new());
    body.uint(files.len() as u64);
    for (file, bindings, positions) in files {
        body.str(&file.path);
        body.uint(file.size);
        body.int(file.mtime);
        body.uint(bindings.clips.len() as u64);
        for clip in &bindings.clips {
            body.int(clip.path_id);
            body.0.push(u8::from(clip.humanoid) | u8::from(clip.moves) << 1 | u8::from(clip.muscles) << 2);
            body.strs(&clip.names);
            body.uint(id_of(&clip.paths));
            body.uint(id_of(&clip.fields));
        }
        body.0.push(u8::from(positions.is_some()));
        if let Some(positions) = positions {
            body.uint(positions.len() as u64);
            for (path_id, bones) in *positions {
                body.int(*path_id);
                body.uint(bones.len() as u64);
                bones.iter().for_each(|bone| write_bone(&mut body, bone));
            }
        }
    }
    let mut w = Writer(MAGIC.to_vec());
    w.uint(CLIPS_FORMAT);
    w.uint(sets.len() as u64);
    for set in &sets {
        w.uint(set.len() as u64);
        for v in set {
            w.0.extend_from_slice(&v.to_le_bytes());
        }
    }
    w.0.extend_from_slice(&body.0);
    w.0
}

fn write_bone(w: &mut Writer, bone: &PositionRange) {
    w.0.extend_from_slice(&bone.path.to_le_bytes());
    w.0.push(u8::from(bone.low != bone.high));
    let ends: &[[f32; 3]] = if bone.low == bone.high { &[bone.low] } else { &[bone.low, bone.high] };
    ends.iter().flatten().for_each(|v| w.0.extend_from_slice(&v.to_le_bytes()));
}

fn read_bone(r: &mut Reader) -> Option<PositionRange> {
    let path = u32::from_le_bytes(four(r)?);
    let moves = r.byte()? != 0;
    let low = point(r)?;
    Some(PositionRange { path, low, high: if moves { point(r)? } else { low } })
}

fn point(r: &mut Reader) -> Option<[f32; 3]> {
    Some([f32::from_le_bytes(four(r)?), f32::from_le_bytes(four(r)?), f32::from_le_bytes(four(r)?)])
}

fn four(r: &mut Reader) -> Option<[u8; 4]> {
    Some([r.byte()?, r.byte()?, r.byte()?, r.byte()?])
}

fn decode(bytes: &[u8]) -> Option<LoadedClips> {
    let mut r = Reader { bytes: bytes.strip_prefix(MAGIC)?, pos: 0 };
    let format = r.uint()?;
    if format != CLIPS_FORMAT && format != WITHOUT_POSITIONS {
        return None;
    }
    let sets: Vec<HashSet<u32>> = r.list(|r| r.list(|r| Some(u32::from_le_bytes(four(r)?))).map(|v| v.into_iter().collect()))?;
    let files = r.list(|r| {
        let file = ClipFile { path: r.str()?, size: r.uint()?, mtime: r.int()? };
        let clips = r.list(|r| {
            let path_id = r.int()?;
            let flags = r.byte()?;
            let names = r.strs()?;
            let mut set = || sets.get(usize::try_from(r.uint()?).ok()?).cloned();
            Some(ClipBindings { path_id, humanoid: flags & 1 != 0, moves: flags & 2 != 0, muscles: flags & 4 != 0, names, paths: set()?, fields: set()?, clips: Vec::new() })
        })?;
        let mut bindings = ClipBindings::default();
        clips.into_iter().for_each(|clip| bindings.add(clip));
        let has_positions = format != WITHOUT_POSITIONS && r.byte()? != 0;
        let positions = if has_positions { Some(r.list(|r| Some((r.int()?, r.list(read_bone)?)))?.into_iter().collect()) } else { None };
        Some((file, (bindings, positions)))
    })?;
    let is_known = |bindings: &ClipBindings| format != WITHOUT_POSITIONS || !bindings.humanoid;
    (r.pos == r.bytes.len()).then(|| files.into_iter().filter(|(_, (bindings, _))| is_known(bindings)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> (ClipFile, ClipBindings) {
        let mut bindings = ClipBindings::default();
        for (name, path_id, humanoid) in [("歩く", i64::MIN, false), ("idle", 7, true)] {
            bindings.add(ClipBindings {
                names: vec![name.to_string()],
                path_id,
                humanoid,
                moves: true,
                muscles: humanoid,
                paths: HashSet::from([1, u32::MAX]),
                fields: HashSet::from([3]),
                clips: Vec::new(),
            });
        }
        (ClipFile { path: "a/b.bundle".to_string(), size: u64::MAX, mtime: -5 }, bindings)
    }

    #[test]
    fn clips_round_trip() {
        let (file, bindings) = sample();
        let positions = Positions::from([(7, vec![PositionRange { path: 9, low: [1.0; 3], high: [1.0; 3] }, PositionRange { path: 8, low: [0.0; 3], high: [2.0; 3] }])]);
        let loaded = decode(&encode(&[(&file, &bindings, Some(&positions))])).unwrap();
        let (bindings_read, positions_read) = &loaded[&file];
        assert_eq!(format!("{positions_read:?}"), format!("{:?}", Some(&positions)));
        assert_eq!(format!("{:?}", bindings_read.names), format!("{:?}", bindings.names));
        assert_eq!((&bindings_read.paths, &bindings_read.fields), (&bindings.paths, &bindings.fields));
        assert_eq!((bindings_read.humanoid, bindings_read.moves), (true, true));
        for (a, b) in bindings_read.clips.iter().zip(&bindings.clips) {
            assert_eq!((&a.names, a.path_id, a.humanoid, a.moves, a.muscles, &a.paths, &a.fields), (&b.names, b.path_id, b.humanoid, b.moves, b.muscles, &b.paths, &b.fields));
        }
        assert_eq!(bindings_read.clips.len(), 2);
    }

    #[test]
    fn damaged_clips_are_ignored() {
        let (file, bindings) = sample();
        let positions = Positions::from([(7, vec![PositionRange { path: 9, low: [1.0; 3], high: [2.0; 3] }])]);
        let bytes = encode(&[(&file, &bindings, Some(&positions))]);
        for cut in 0..bytes.len() {
            assert!(decode(&bytes[..cut]).is_none(), "truncated at {cut}");
        }
        assert!(decode(&[&bytes[..], &[0]].concat()).is_none());
    }
}

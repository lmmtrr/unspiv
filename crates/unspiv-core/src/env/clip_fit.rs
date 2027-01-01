use std::collections::{HashMap, HashSet};
use std::path::Path;

use unityfs::UnityValue;
use unityfs::anim::{PositionRange, position_ranges};
use unityfs::metadata::{Metadata, MetadataFile};

use super::ClipBindings;

const MIN_BONES: usize = 5;
const MIN_SCORE: f32 = 0.5;
const LENGTH_TOLERANCE: f32 = 0.02;
const POSITION_TOLERANCE: f32 = 1e-4;
const CLIP: i32 = 74;

type Skeleton = HashMap<u32, [f32; 3]>;
pub type Positions = HashMap<i64, Vec<PositionRange>>;

#[derive(Default)]
pub struct RestPose(Vec<Skeleton>);

struct Bone {
    object: i64,
    father: i64,
    position: [f32; 3],
}

impl RestPose {
    pub fn read<'a>(paths: impl IntoIterator<Item = &'a Path>) -> Self {
        let of_file = |path: &Path| {
            let Ok(meta) = Metadata::open(path) else { return Vec::new() };
            meta.files.iter().flat_map(|file| skeletons_of(&meta, file)).collect()
        };
        Self(paths.into_iter().flat_map(|path| std::panic::catch_unwind(|| of_file(path)).unwrap_or_default()).collect())
    }

    fn score(&self, bones: &[PositionRange]) -> f32 {
        let of = |skeleton: &Skeleton| bones.iter().filter(|bone| skeleton.get(&bone.path).is_some_and(|rest| passes(bone, rest))).count();
        self.0.iter().map(of).max().unwrap_or(0) as f32 / bones.len().max(1) as f32
    }

    fn has_most_of(&self, paths: &HashSet<u32>) -> bool {
        self.0.iter().any(|skeleton| paths.iter().filter(|p| skeleton.contains_key(p)).count() * 2 >= paths.len())
    }

    fn judge<'a>(&self, clip: &ClipBindings, bones: impl FnOnce() -> Option<&'a Vec<PositionRange>>) -> Option<bool> {
        if clip.muscles || clip.paths.len() < MIN_BONES {
            return None;
        }
        let has_most = self.has_most_of(&clip.paths);
        if !clip.humanoid && !has_most {
            return Some(false);
        }
        let bones = bones()?;
        if !has_most {
            return Some(false);
        }
        (bones.len() >= MIN_BONES).then(|| self.score(bones) >= MIN_SCORE)
    }

    pub fn fits_any<'a>(&self, clips: &ClipBindings, positions: impl Fn() -> &'a Positions) -> bool {
        clips.clips.iter().any(|clip| self.judge(clip, || positions().get(&clip.path_id)) == Some(true))
    }

    pub fn own_clips<'a>(&self, clips: &ClipBindings, positions: impl Fn() -> &'a Positions) -> Option<ClipBindings> {
        let judged: Vec<Option<bool>> = clips.clips.iter().map(|clip| self.judge(clip, || positions().get(&clip.path_id))).collect();
        own_of(clips, &judged)
    }

    pub fn proven_clips<'a>(&self, humanoid: bool, clips: &ClipBindings, positions: impl Fn() -> &'a Positions) -> Option<ClipBindings> {
        let judge = |clip: &ClipBindings| match clip {
            clip if humanoid && clip.muscles => Some(true),
            clip if !clip.moves => None,
            clip => self.judge(clip, || positions().get(&clip.path_id)),
        };
        let judged: Vec<Option<bool>> = clips.clips.iter().map(judge).collect();
        judged.contains(&Some(true)).then(|| own_of(clips, &judged).unwrap_or_else(|| clips.clone()))
    }
}

pub fn read_positions(path: &Path, clips: &ClipBindings) -> Positions {
    let read = || {
        let Ok(meta) = Metadata::open(path).map(Metadata::numbered) else { return Positions::new() };
        let wanted: HashSet<i64> = clips.clips.iter().filter(|clip| !clip.muscles && clip.paths.len() >= MIN_BONES).map(|clip| clip.path_id).collect();
        let objects = meta.files.iter().flat_map(|file| file.file.objects.iter().filter(|o| o.class_id == CLIP && wanted.contains(&o.path_id)).map(move |o| (file, o)));
        objects.filter_map(|(file, o)| Some((o.path_id, position_ranges(&meta.read_value(file, o)?)))).collect()
    };
    std::panic::catch_unwind(read).unwrap_or_default()
}

fn own_of(clips: &ClipBindings, judged: &[Option<bool>]) -> Option<ClipBindings> {
    if !judged.contains(&Some(false)) {
        return None;
    }
    let has_own = judged.contains(&Some(true));
    let mut out = ClipBindings::default();
    clips.clips.iter().zip(judged).filter(|(clip, fits)| fits.unwrap_or(has_own && binds_something(clip))).for_each(|(clip, _)| out.add(clip.clone()));
    Some(out)
}

fn binds_something(clip: &ClipBindings) -> bool {
    clip.humanoid || !clip.paths.is_empty() || !clip.fields.is_empty()
}

fn passes(bone: &PositionRange, rest: &[f32; 3]) -> bool {
    let length = rest.iter().map(|v| v * v).sum::<f32>().sqrt();
    let off = (0..3).map(|i| (bone.low[i] - rest[i]).max(rest[i] - bone.high[i]).max(0.0).powi(2)).sum::<f32>().sqrt();
    off <= LENGTH_TOLERANCE * length + POSITION_TOLERANCE
}

fn pointer(value: &UnityValue, field: &str) -> i64 {
    match value.get(field) {
        Some(UnityValue::PPtr { file_id: 0, path_id }) => *path_id,
        _ => 0,
    }
}

fn skeletons_of(meta: &Metadata, file: &MetadataFile) -> Vec<Skeleton> {
    let mut names: HashMap<i64, String> = HashMap::new();
    let mut animated: HashSet<i64> = HashSet::new();
    let mut bones: HashMap<i64, Bone> = HashMap::new();
    for obj in file.file.objects.iter().filter(|o| matches!(o.class_id, 1 | 4 | 95 | 224)) {
        if obj.class_id == 1 {
            names.insert(obj.path_id, meta.object_name(file, obj).unwrap_or_default());
            continue;
        }
        let Some(value) = meta.read_value(file, obj) else { continue };
        if obj.class_id == 95 {
            animated.insert(pointer(&value, "m_GameObject"));
            continue;
        }
        let position = ["x", "y", "z"].map(|c| match value.get("m_LocalPosition").and_then(|p| p.get(c)) {
            Some(UnityValue::Float(f)) => *f,
            _ => 0.0,
        });
        bones.insert(obj.path_id, Bone { object: pointer(&value, "m_GameObject"), father: pointer(&value, "m_Father"), position });
    }
    skeletons(&names, &animated, &bones)
}

fn skeletons(names: &HashMap<i64, String>, animated: &HashSet<i64>, bones: &HashMap<i64, Bone>) -> Vec<Skeleton> {
    let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
    for (id, bone) in bones {
        children.entry(bone.father).or_default().push(*id);
    }
    let roots = bones.iter().filter(|(_, b)| !bones.contains_key(&b.father) || animated.contains(&b.object)).map(|(id, _)| *id);
    let below = |root: i64| {
        let mut skeleton = Skeleton::new();
        let mut stack = vec![(root, String::new())];
        while let Some((id, path)) = stack.pop() {
            for child in children.get(&id).into_iter().flatten() {
                let bone = &bones[child];
                let name = names.get(&bone.object).map_or("", String::as_str);
                let path = if path.is_empty() { name.to_string() } else { format!("{path}/{name}") };
                skeleton.insert(crc32fast::hash(path.as_bytes()), bone.position);
                stack.push((*child, path));
            }
        }
        skeleton
    };
    roots.map(below).filter(|skeleton| skeleton.len() >= MIN_BONES).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pose(scale: f32) -> RestPose {
        RestPose(vec![(1..=20).map(|i| (i, [0.0, i as f32 * scale, 0.0])).collect()])
    }

    fn bones(scale: f32) -> Vec<PositionRange> {
        pose(scale).0.remove(0).into_iter().map(|(path, p)| PositionRange { path, low: p, high: p }).collect()
    }

    fn clip(path_id: i64, paths: std::ops::RangeInclusive<u32>, humanoid: bool) -> ClipBindings {
        ClipBindings { path_id, paths: paths.collect(), humanoid, ..Default::default() }
    }

    #[test]
    fn the_same_bone_names_at_other_positions_are_another_character() {
        let body = clip(1, 1..=20, false);
        let (same, larger) = (bones(1.0), bones(1.3));
        assert_eq!(pose(1.0).judge(&body, || Some(&same)), Some(true));
        assert_eq!(pose(1.0).judge(&body, || Some(&larger)), Some(false));
        assert_eq!(pose(1.0).judge(&clip(1, 1..=20, true), || Some(&larger)), Some(false));
        assert_eq!(pose(1.0).judge(&clip(1, 30..=50, false), || unreachable!()), Some(false));
    }

    #[test]
    fn a_moving_bone_fits_when_it_passes_the_rest_position() {
        let moving: Vec<PositionRange> = bones(1.0).into_iter().map(|b| PositionRange { low: [-1.0; 3], high: [100.0; 3], ..b }).collect();
        assert_eq!(pose(1.0).score(&moving), 1.0);
    }

    #[test]
    fn clips_without_bone_positions_are_not_judged() {
        assert_eq!(pose(1.0).judge(&clip(1, 1..=20, true), || None), None);
        assert_eq!(pose(1.0).judge(&clip(1, 1..=2, false), || unreachable!()), None);
        assert_eq!(pose(1.0).judge(&clip(1, 1..=20, false), || Some(const { &Vec::new() })), None);
    }

    #[test]
    fn only_a_file_with_a_fitting_clip_is_proven() {
        let file = |clips: Vec<ClipBindings>| {
            let mut file = ClipBindings::default();
            clips.into_iter().for_each(|clip| file.add(clip));
            file
        };
        let body = || ClipBindings { moves: true, ..clip(1, 1..=20, false) };
        let positions = |scale: f32| Positions::from([(1, bones(scale))]);
        let proven = |clips: Vec<ClipBindings>, positions: Positions| pose(1.0).proven_clips(true, &file(clips), || &positions).map(|own| own.clips.len());
        assert_eq!(proven(vec![body(), clip(2, 1..=2, false)], positions(1.0)), Some(2));
        assert_eq!(proven(vec![body()], positions(1.3)), None);
        assert_eq!(proven(vec![clip(2, 1..=2, false)], positions(1.0)), None);
        assert_eq!(proven(vec![clip(1, 1..=20, true)], Positions::new()), None);
        let muscles = || ClipBindings { muscles: true, moves: true, ..clip(1, 30..=50, true) };
        let face = clip(2, 60..=65, false);
        let prop = ClipBindings { moves: true, ..clip(3, 70..=80, false) };
        assert_eq!(proven(vec![face.clone(), muscles()], Positions::new()), Some(2));
        assert_eq!(proven(vec![muscles(), prop], Positions::new()), Some(1));
        assert_eq!(proven(vec![face], Positions::new()), None);
        assert_eq!(proven(vec![muscles()], Positions::new()), Some(1));
        assert!(pose(1.0).proven_clips(false, &file(vec![muscles()]), || unreachable!()).is_none());
    }

    #[test]
    fn unjudged_clips_follow_the_rest_of_their_file() {
        let mut file = ClipBindings::default();
        (1..=3).for_each(|id| file.add(clip(id, 1..=20, false)));
        let own = |judged: [Option<bool>; 3]| own_of(&file, &judged).map(|own| own.clips.iter().map(|c| c.path_id).collect::<Vec<_>>());
        assert_eq!(own([Some(true), Some(false), None]), Some(vec![1, 3]));
        assert_eq!(own([Some(false), Some(false), None]), Some(vec![]));
        assert_eq!(own([Some(true), None, None]), None);
        assert_eq!(own([None; 3]), None);
        file.add(ClipBindings { path_id: 4, ..Default::default() });
        let own = own_of(&file, &[Some(true), Some(false), None, None]).unwrap();
        assert_eq!(own.clips.iter().map(|c| c.path_id).collect::<Vec<_>>(), [1, 3]);
    }

    #[test]
    fn a_nested_animator_has_its_own_paths() {
        let names: HashMap<i64, String> = (0..10).map(|i| (i, format!("b{i}"))).collect();
        let bones: HashMap<i64, Bone> = (0..10).map(|i| (100 + i, Bone { object: i, father: if i == 0 { 0 } else { 99 + i }, position: [i as f32, 0.0, 0.0] })).collect();
        let mut found = skeletons(&names, &HashSet::from([1]), &bones);
        found.sort_by_key(|s| s.len());
        assert_eq!(found.iter().map(|s| s.len()).collect::<Vec<_>>(), [8, 9]);
        assert_eq!(found[0][&crc32fast::hash(b"b2")], [2.0, 0.0, 0.0]);
        assert_eq!(found[1][&crc32fast::hash(b"b1/b2")], [2.0, 0.0, 0.0]);
    }
}

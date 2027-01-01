use std::collections::{HashMap, HashSet};

use rayon::prelude::*;
use serde::Serialize;
use unityfs::UnityValue;
use unityfs::assets::AssetManager;

const GAME_OBJECT: i32 = 1;
const MONO_BEHAVIOUR: i32 = 114;
const PLAYABLE_DIRECTOR: i32 = 320;
const FIXED_LENGTH: i32 = 1;
const MANUAL_CURVE: i32 = 1;
const LOOPING: i32 = 1;
const SIMPLE_FOLLOW: i32 = 5;
const TRACKING_FIELDS: [&str; 7] = ["m_XDamping", "m_YawDamping", "m_HorizontalDamping", "m_FollowOffset", "m_PathPosition", "m_Damping", "m_CameraDistance"];
const TRACK_DEPTH: usize = 16;
const NESTING: usize = 8;

#[derive(Debug, Serialize)]
pub struct TimelineSet {
    #[serde(skip)]
    pub source: usize,
    pub name: String,
    pub parts: Vec<Timeline>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timeline {
    #[serde(skip)]
    pub name: String,
    pub director: String,
    pub frame_rate: f64,
    pub duration: f64,
    pub is_fixed: bool,
    pub tracks: Vec<TimelineTrack>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<ChildTimeline>,
}

#[derive(Debug, Serialize)]
pub struct ChildTimeline {
    pub slot: ControlSlot,
    pub loops: bool,
    pub timeline: Timeline,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlSlot {
    pub start: f64,
    pub duration: f64,
    pub clip_in: f64,
    pub time_scale: f64,
    pub switches: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum TimelineTrack {
    #[serde(rename_all = "camelCase")]
    Animation { target: String, layer: usize, offset: Offset, keeps_scene_offset: bool, clips: Vec<AnimationSlot> },
    #[serde(rename_all = "camelCase")]
    Activation { target: String, spans: Vec<[f64; 2]>, after: i32 },
    #[serde(rename_all = "camelCase")]
    Control { target: String, slots: Vec<ControlSlot>, after: i32 },
    #[serde(rename_all = "camelCase")]
    Camera { shots: Vec<CameraShot> },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraShot {
    pub camera: String,
    pub start: f64,
    pub duration: f64,
    pub mix_in: Mix,
    pub fov: f64,
    pub roll: f64,
    pub near: f64,
    pub far: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow: Option<Follow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aim: Option<Aim>,
}

#[derive(Debug, Serialize)]
pub struct Follow {
    pub target: String,
    pub offset: [f64; 3],
    pub binding: i32,
}

#[derive(Debug, Serialize)]
pub struct Aim {
    pub target: String,
    pub offset: [f64; 3],
    pub screen: [f64; 2],
}

#[derive(Debug, Default, Clone, PartialEq, Serialize)]
pub struct Offset {
    pub position: [f64; 3],
    pub euler: [f64; 3],
}

#[derive(Debug, Serialize)]
pub struct Mix {
    pub duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub curve: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimationSlot {
    pub cab: String,
    pub path_id: String,
    pub start: f64,
    pub duration: Option<f64>,
    pub clip_in: f64,
    pub time_scale: f64,
    pub mix_in: Mix,
    pub mix_out: Mix,
    pub before: i32,
    pub after: i32,
    pub looping: i32,
    pub removes_start: bool,
    pub offset: Offset,
}

#[derive(Default)]
struct Spot {
    name: String,
    parent: i64,
    parent_name: String,
    above: i64,
}

pub(super) struct Library<'a> {
    sources: &'a [&'a AssetManager],
    by_name: HashMap<String, (usize, &'a str)>,
}

#[derive(Clone, Copy)]
pub(super) struct Place<'a> {
    pub(super) source: usize,
    pub(super) file: &'a str,
    pub(super) path_id: i64,
}

fn base_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_lowercase()
}

pub(super) fn number(value: &UnityValue, key: &str) -> f64 {
    match value.get(key) {
        Some(UnityValue::Double(v)) => *v,
        Some(UnityValue::Float(v)) => f64::from(*v),
        Some(v) => v.as_i64().map_or(0.0, |v| v as f64),
        None => 0.0,
    }
}

pub(super) fn integer(value: &UnityValue, key: &str) -> i32 {
    number(value, key) as i32
}

pub(super) fn is_on(value: &UnityValue, key: &str) -> bool {
    matches!(value.get(key), Some(UnityValue::Boolean(true))) || integer(value, key) != 0
}

fn vector(value: &UnityValue, key: &str) -> [f64; 3] {
    value.get(key).map_or([0.0; 3], |v| ["x", "y", "z"].map(|axis| number(v, axis)))
}

pub(super) fn items<'v>(value: &'v UnityValue, key: &str) -> &'v [UnityValue] {
    match value.get(key) {
        Some(UnityValue::Array(items)) => items,
        _ => &[],
    }
}

pub(super) fn text(value: Option<&UnityValue>) -> Option<String> {
    let value = value?;
    value.as_str().map(str::to_string).or_else(|| value.as_i64().map(|v| v.to_string()))
}

pub(super) fn pointer(value: &UnityValue, key: &str) -> Option<(i32, i64)> {
    match value.get(key) {
        Some(UnityValue::PPtr { file_id, path_id }) if *path_id != 0 => Some((*file_id, *path_id)),
        _ => None,
    }
}

fn mix(clip: &UnityValue, side: &str) -> Mix {
    let blend = number(clip, &format!("m_Blend{side}Duration"));
    let duration = if blend > 0.0 { blend } else { number(clip, &format!("m_Ease{side}Duration")).max(0.0) };
    let is_manual = duration > 0.0 && integer(clip, &format!("m_Blend{side}CurveMode")) == MANUAL_CURVE;
    let curve = is_manual.then(|| clip.get(&format!("m_Mix{side}Curve")).map(super::unity_value_to_json)).flatten();
    Mix { duration, curve }
}

impl<'a> Library<'a> {
    pub(super) fn new(sources: &'a [&'a AssetManager]) -> Self {
        let mut by_name = HashMap::new();
        for (source, assets) in sources.iter().enumerate() {
            for name in assets.files.keys() {
                by_name.entry(base_name(name)).or_insert((source, name.as_str()));
            }
        }
        Self { sources, by_name }
    }

    pub(super) fn read(&self, at: Place) -> Option<UnityValue> {
        self.sources[at.source].read_object_value(at.file, 0, at.path_id).ok()
    }

    pub(super) fn class_of(&self, at: Place) -> Option<i32> {
        self.sources[at.source].get_object(at.file, at.path_id).map(|o| o.class_id)
    }

    pub(super) fn cab(&self, from: Place, file_id: i32) -> Option<String> {
        if file_id == 0 {
            return Some(base_name(from.file));
        }
        let external = self.sources[from.source].files.get(from.file)?.externals.get(usize::try_from(file_id - 1).ok()?)?;
        Some(base_name(&external.path_name))
    }

    pub(super) fn follow(&self, from: Place<'a>, (file_id, path_id): (i32, i64)) -> Option<Place<'a>> {
        if file_id == 0 {
            return Some(Place { path_id, ..from });
        }
        let &(source, file) = self.by_name.get(&self.cab(from, file_id)?)?;
        Some(Place { source, file, path_id })
    }

    fn game_object(&self, director: Place<'a>, target: (i32, i64)) -> Option<i64> {
        let place = self.follow(director, target).filter(|p| p.source == director.source && p.file == director.file)?;
        let object = self.sources[place.source].get_object(place.file, place.path_id)?;
        if object.class_id == GAME_OBJECT {
            return Some(place.path_id);
        }
        pointer(&self.read(place)?, "m_GameObject").map(|(_, id)| id)
    }

    fn components(&self, director: Place<'a>, game_object: i64, class_id: i32) -> Vec<Place<'a>> {
        let Some(object) = self.read(Place { path_id: game_object, ..director }) else { return Vec::new() };
        let is_wanted = |at: &Place| self.sources[at.source].get_object(at.file, at.path_id).is_some_and(|o| o.class_id == class_id);
        items(&object, "m_Component").iter().filter_map(|c| self.follow(director, pointer(c, "component")?)).filter(is_wanted).collect()
    }

    fn parent(&self, director: Place<'a>, game_object: &UnityValue) -> Option<(i64, UnityValue)> {
        let transform = items(game_object, "m_Component").iter().find_map(|c| {
            let at = self.follow(director, pointer(c, "component")?)?;
            self.read(at).filter(|v| v.get("m_Father").is_some())
        })?;
        let at = self.follow(director, pointer(&transform, "m_Father")?)?;
        Some((at.path_id, self.read(at)?))
    }

    fn spot(&self, director: Place<'a>, game_object: i64) -> Option<Spot> {
        let object = self.read(Place { path_id: game_object, ..director })?;
        let (parent, transform) = self.parent(director, &object)?;
        let holder = self.read(self.follow(director, pointer(&transform, "m_GameObject")?)?)?;
        let above = pointer(&transform, "m_Father").map_or(0, |(_, id)| id);
        Some(Spot { name: label(&object).unwrap_or_default(), parent, parent_name: label(&holder).unwrap_or_default(), above })
    }

    fn slot(&self, track: Place<'a>, clip: &UnityValue) -> Option<AnimationSlot> {
        let at = self.follow(track, pointer(clip, "m_Asset")?)?;
        let asset = self.read(at)?;
        let (file_id, path_id) = pointer(&asset, "m_Clip")?;
        Some(AnimationSlot {
            cab: self.cab(at, file_id)?,
            path_id: path_id.to_string(),
            start: number(clip, "m_Start"),
            duration: Some(number(clip, "m_Duration")),
            clip_in: number(clip, "m_ClipIn"),
            time_scale: number(clip, "m_TimeScale"),
            mix_in: mix(clip, "In"),
            mix_out: mix(clip, "Out"),
            before: integer(clip, "m_PreExtrapolationMode"),
            after: integer(clip, "m_PostExtrapolationMode"),
            looping: integer(&asset, "m_Loop"),
            removes_start: is_on(&asset, "m_RemoveStartOffset"),
            offset: Offset { position: vector(&asset, "m_Position"), euler: vector(&asset, "m_EulerAngles") },
        })
    }

    fn endless_slot(&self, at: Place<'a>, track: &UnityValue) -> Option<AnimationSlot> {
        let (file_id, path_id) = pointer(track, "m_InfiniteClip").or_else(|| pointer(track, "m_AnimClip"))?;
        Some(AnimationSlot {
            cab: self.cab(at, file_id)?,
            path_id: path_id.to_string(),
            start: 0.0,
            duration: None,
            clip_in: number(track, "m_InfiniteClipTimeOffset"),
            time_scale: 1.0,
            mix_in: Mix { duration: 0.0, curve: None },
            mix_out: Mix { duration: 0.0, curve: None },
            before: integer(track, "m_InfiniteClipPreExtrapolation"),
            after: integer(track, "m_InfiniteClipPostExtrapolation"),
            looping: integer(track, "mInfiniteClipLoop"),
            removes_start: is_on(track, "m_InfiniteClipRemoveOffset"),
            offset: Offset { position: vector(track, "m_InfiniteClipOffsetPosition"), euler: vector(track, "m_InfiniteClipOffsetEulerAngles") },
        })
    }
}

pub(super) fn label(value: &UnityValue) -> Option<String> {
    value.get("m_Name").and_then(UnityValue::as_str).filter(|n| !n.is_empty()).map(str::to_string)
}

struct Control {
    target: i64,
    slots: Vec<ControlSlot>,
    after: i32,
}

struct Walk<'a, 'l> {
    library: &'l Library<'a>,
    director: Place<'a>,
    bindings: HashMap<(String, i64), (i32, i64)>,
    exposed: HashMap<String, (i32, i64)>,
    running: &'l [i64],
    tracks: Vec<TimelineTrack>,
    controls: Vec<Control>,
    children: Vec<ChildTimeline>,
    end: f64,
}

impl<'a> Walk<'a, '_> {
    fn visit(&mut self, at: Place<'a>, parent: Option<(i64, usize)>, depth: usize) {
        let Some(track) = self.library.read(at).filter(|t| depth < TRACK_DEPTH && !is_on(t, "m_Muted")) else { return };
        let clips = items(&track, "m_Clips");
        self.end = clips.iter().map(|c| number(c, "m_Start") + number(c, "m_Duration")).fold(self.end, f64::max);
        let is_animation = track.get("m_ApplyAvatarMask").is_some();
        let own = self.bindings.get(&(base_name(at.file), at.path_id)).copied().and_then(|t| self.library.game_object(self.director, t));
        let target = own.map(|id| (id, 0)).or(parent.filter(|_| is_animation).map(|(id, layer)| (id, layer + 1)));
        if let Some((id, layer)) = target {
            if is_animation {
                self.add_animation(at, &track, clips, id, layer);
            } else if track.get("m_PostPlaybackState").is_some() {
                let spans = clips.iter().map(|c| [number(c, "m_Start"), number(c, "m_Start") + number(c, "m_Duration")]).collect();
                self.tracks.push(TimelineTrack::Activation { target: id.to_string(), spans, after: integer(&track, "m_PostPlaybackState") });
            }
        }
        if !is_animation {
            clips.iter().for_each(|clip| self.add_control(at, clip));
            let mut shots: Vec<CameraShot> = clips.iter().filter_map(|clip| self.shot(at, clip)).collect();
            if !shots.is_empty() {
                shots.sort_by(|a, b| a.start.total_cmp(&b.start));
                self.tracks.push(TimelineTrack::Camera { shots });
            }
        }
        let inherited = target.filter(|_| is_animation);
        self.visit_all(at, items(&track, "m_Children"), inherited, depth + 1);
    }

    fn visit_all(&mut self, from: Place<'a>, tracks: &[UnityValue], parent: Option<(i64, usize)>, depth: usize) {
        for track in tracks {
            let UnityValue::PPtr { file_id, path_id } = track else { continue };
            if let Some(at) = self.library.follow(from, (*file_id, *path_id)) {
                self.visit(at, parent, depth);
            }
        }
    }

    fn exposed(&self, asset: &UnityValue, field: &str) -> Option<(i32, i64)> {
        text(asset.get(field)?.get("exposedName")).and_then(|name| self.exposed.get(&name).copied())
    }

    fn controlled(&self, asset: &UnityValue) -> Option<i64> {
        self.library.game_object(self.director, self.exposed(asset, "sourceGameObject")?)
    }

    fn shot(&self, track: Place<'a>, clip: &UnityValue) -> Option<CameraShot> {
        let asset = self.library.read(self.library.follow(track, pointer(clip, "m_Asset")?)?)?;
        let target = self.exposed(&asset, "VirtualCamera")?;
        let camera = self.library.read(self.library.follow(self.director, target)?)?;
        let lens = camera.get("m_Lens")?;
        let (follow, aim) = self.rig(&camera)?;
        Some(CameraShot {
            camera: self.library.game_object(self.director, target)?.to_string(),
            start: number(clip, "m_Start"),
            duration: number(clip, "m_Duration"),
            mix_in: mix(clip, "In"),
            fov: number(lens, "FieldOfView"),
            roll: number(lens, "Dutch"),
            near: number(lens, "NearClipPlane"),
            far: number(lens, "FarClipPlane"),
            follow,
            aim,
        })
    }

    fn rig(&self, camera: &UnityValue) -> Option<(Option<Follow>, Option<Aim>)> {
        let target = |field: &str| pointer(camera, field).and_then(|p| self.library.game_object(self.director, p)).map(|id| id.to_string());
        let (followed, watched) = (target("m_Follow"), target("m_LookAt"));
        let (mut follow, mut aim) = (None, None);
        if followed.is_none() && watched.is_none() {
            return Some((follow, aim));
        }
        let owner = pointer(camera, "m_ComponentOwner").and_then(|p| self.library.game_object(self.director, p));
        let parts = owner.map_or_else(Vec::new, |id| self.library.components(self.director, id, MONO_BEHAVIOUR));
        for part in parts.into_iter().filter_map(|at| self.library.read(at)).filter(|part| part.get("m_Enabled").is_none() || is_on(part, "m_Enabled")) {
            let has = |field: &str| part.get(field).is_some();
            if has("m_FollowOffset") && has("m_BindingMode") {
                let binding = integer(&part, "m_BindingMode");
                if binding == SIMPLE_FOLLOW && followed.is_some() {
                    return None;
                }
                follow = followed.clone().map(|target| Follow { target, offset: vector(&part, "m_FollowOffset"), binding });
            } else if has("m_TrackedObjectOffset") && has("m_ScreenX") && has("m_HorizontalDamping") && !has("m_CameraDistance") && !has("m_GroupFramingSize") {
                aim = watched.clone().map(|target| Aim { target, offset: vector(&part, "m_TrackedObjectOffset"), screen: [number(&part, "m_ScreenX"), number(&part, "m_ScreenY")] });
            } else if TRACKING_FIELDS.iter().any(|field| has(field)) {
                return None;
            }
        }
        Some((follow, aim))
    }

    fn referenced_directors(&self, asset: &UnityValue) -> Vec<Place<'a>> {
        let UnityValue::Map(fields) = asset else { return Vec::new() };
        let is_director = |at: &Place| at.source == self.director.source && at.file == self.director.file && self.library.sources[at.source].get_object(at.file, at.path_id).is_some_and(|o| o.class_id == PLAYABLE_DIRECTOR);
        fields
            .iter()
            .filter_map(|(_, field)| text(field.get("exposedName")).and_then(|name| self.exposed.get(&name).copied()))
            .filter_map(|target| self.library.follow(self.director, target))
            .filter(is_director)
            .collect()
    }

    fn add_child(&mut self, at: Place<'a>, slot: &ControlSlot) {
        if self.running.len() >= NESTING || self.running.contains(&at.path_id) {
            return;
        }
        let Some(timeline) = read_timeline(self.library, at, self.running) else { return };
        let loops = self.library.read(at).is_some_and(|d| integer(&d, "m_WrapMode") == LOOPING);
        self.children.push(ChildTimeline { slot: slot.clone(), loops, timeline });
    }

    fn add_control(&mut self, track: Place<'a>, clip: &UnityValue) {
        let asset = pointer(clip, "m_Asset").and_then(|p| self.library.follow(track, p)).and_then(|at| self.library.read(at));
        let Some(asset) = asset else { return };
        let slot = ControlSlot {
            start: number(clip, "m_Start"),
            duration: number(clip, "m_Duration"),
            clip_in: number(clip, "m_ClipIn"),
            time_scale: number(clip, "m_TimeScale"),
            switches: is_on(&asset, "active"),
        };
        if asset.get("updateDirector").is_none() {
            self.referenced_directors(&asset).into_iter().for_each(|at| self.add_child(at, &slot));
            return;
        }
        let Some(target) = self.controlled(&asset) else { return };
        if is_on(&asset, "updateDirector") {
            self.library.components(self.director, target, PLAYABLE_DIRECTOR).into_iter().for_each(|at| self.add_child(at, &slot));
        }
        let after = integer(&asset, "postPlayback");
        match self.controls.iter_mut().find(|c| c.target == target) {
            Some(control) => {
                if control.slots.iter().all(|s| s.start <= slot.start) {
                    control.after = after;
                }
                control.slots.push(slot);
            }
            None => self.controls.push(Control { target, slots: vec![slot], after }),
        }
    }

    fn add_animation(&mut self, at: Place<'a>, track: &UnityValue, clips: &[UnityValue], target: i64, layer: usize) {
        const SCENE_OFFSETS: i32 = 1;
        let mut slots: Vec<AnimationSlot> = clips.iter().filter_map(|c| self.library.slot(at, c)).collect();
        if clips.is_empty() {
            slots.extend(self.library.endless_slot(at, track));
        }
        if slots.is_empty() {
            return;
        }
        slots.sort_by(|a, b| a.start.total_cmp(&b.start));
        self.tracks.push(TimelineTrack::Animation {
            target: target.to_string(),
            layer,
            offset: Offset { position: vector(track, "m_Position"), euler: vector(track, "m_EulerAngles") },
            keeps_scene_offset: integer(track, "m_TrackOffset") == SCENE_OFFSETS,
            clips: slots,
        });
    }
}

fn read_timeline(library: &Library, at: Place, above: &[i64]) -> Option<Timeline> {
    let director = library.read(at)?;
    let asset_at = library.follow(at, pointer(&director, "m_PlayableAsset")?)?;
    let asset = library.read(asset_at).filter(|a| a.get("m_Tracks").is_some() && a.get("m_DurationMode").is_some())?;
    let game_object = pointer(&director, "m_GameObject")?.1;
    let bindings = items(&director, "m_SceneBindings")
        .iter()
        .filter_map(|b| {
            let (file_id, path_id) = pointer(b, "key")?;
            Some(((library.cab(at, file_id)?, path_id), pointer(b, "value")?))
        })
        .collect();
    let exposed = director
        .get("m_ExposedReferences")
        .map_or(&[][..], |table| items(table, "m_References"))
        .iter()
        .filter_map(|pair| Some((text(pair.get("first"))?, pointer(pair, "second")?)))
        .collect();
    let running = [above, &[at.path_id]].concat();
    let mut walk = Walk { library, director: at, bindings, exposed, running: &running, tracks: Vec::new(), controls: Vec::new(), children: Vec::new(), end: 0.0 };
    walk.visit_all(asset_at, items(&asset, "m_Tracks"), None, 0);
    let Walk { mut tracks, controls, mut children, end, .. } = walk;
    tracks.extend(controls.into_iter().map(|Control { target, mut slots, after }| {
        slots.sort_by(|a, b| a.start.total_cmp(&b.start));
        TimelineTrack::Control { target: target.to_string(), slots, after }
    }));
    children.sort_by(|a, b| a.slot.start.total_cmp(&b.slot.start));
    let is_empty = if above.is_empty() { tracks.iter().all(|track| matches!(track, TimelineTrack::Camera { .. })) } else { tracks.is_empty() };
    if is_empty && children.is_empty() {
        return None;
    }
    let is_fixed = integer(&asset, "m_DurationMode") == FIXED_LENGTH;
    let settings = asset.get("m_EditorSettings");
    Some(Timeline {
        name: label(&asset).or_else(|| label(&library.read(Place { path_id: game_object, ..at })?)).unwrap_or_else(|| "Timeline".to_string()),
        director: game_object.to_string(),
        frame_rate: settings.map_or(0.0, |s| number(s, "m_Framerate").max(number(s, "m_Fps"))),
        duration: if is_fixed { number(&asset, "m_FixedDuration") } else { end },
        is_fixed,
        tracks,
        children,
    })
}

fn targets(timeline: &Timeline) -> HashSet<&str> {
    let of = |track| match track {
        &TimelineTrack::Animation { ref target, .. } | &TimelineTrack::Activation { ref target, .. } => Some(target.as_str()),
        &TimelineTrack::Control { .. } | &TimelineTrack::Camera { .. } => None,
    };
    timeline.tracks.iter().filter_map(of).collect()
}

fn runs(timeline: &Timeline, director: &str) -> bool {
    timeline.children.iter().any(|child| child.timeline.director == director || runs(&child.timeline, director))
}

fn without_started(members: Vec<(Spot, Timeline)>) -> Vec<(Spot, Timeline)> {
    let is_started = |inner: &Timeline| members.iter().any(|(_, outer)| runs(outer, &inner.director) && !runs(inner, &outer.director));
    let started: Vec<bool> = members.iter().map(|(_, timeline)| is_started(timeline)).collect();
    members.into_iter().zip(started).filter(|(_, is_started)| !is_started).map(|(member, _)| member).collect()
}

fn plays_together(members: &[(Spot, Timeline)]) -> bool {
    let is_apart = |i: usize| members[..i].iter().all(|(spot, timeline)| spot.parent != members[i].0.parent && targets(timeline) != targets(&members[i].1));
    let is_linked = members.iter().any(|(_, outer)| members.iter().any(|(_, inner)| runs(outer, &inner.director)));
    !is_linked && (1..members.len()).all(is_apart)
}

pub fn timelines(sources: &[&AssetManager], main: &HashSet<usize>) -> Vec<TimelineSet> {
    let library = Library::new(sources);
    let mut directors: Vec<Place> = Vec::new();
    for (source, assets) in sources.iter().enumerate().filter(|(i, _)| main.contains(i)) {
        for (file, sf) in &assets.files {
            directors.extend(sf.objects.iter().filter(|o| o.class_id == PLAYABLE_DIRECTOR).map(|o| Place { source, file, path_id: o.path_id }));
        }
    }
    let read: Vec<(Place, Spot, Timeline)> = directors
        .par_iter()
        .filter_map(|at| {
            let timeline = read_timeline(&library, *at, &[])?;
            let spot = library.spot(*at, timeline.director.parse().ok()?).unwrap_or_default();
            Some((*at, spot, timeline))
        })
        .collect();
    let mut groups: HashMap<(usize, &str, i64, String), Vec<(Spot, Timeline)>> = HashMap::new();
    for (at, spot, timeline) in read {
        let (above, name) = if spot.above == 0 { (at.path_id, String::new()) } else { (spot.above, spot.name.clone()) };
        groups.entry((at.source, at.file, above, name)).or_default().push((spot, timeline));
    }
    let mut found: Vec<(String, TimelineSet)> = Vec::new();
    for ((source, ..), members) in groups {
        let mut members = without_started(members);
        members.sort_by(|(a, x), (b, y)| crate::catalog::natural_cmp(&a.parent_name, &b.parent_name).then_with(|| x.director.cmp(&y.director)));
        let sets = if plays_together(&members) { vec![members] } else { members.into_iter().map(|member| vec![member]).collect() };
        for set in sets {
            let (parent, name) = (set[0].0.parent_name.clone(), set[0].1.name.clone());
            found.push((parent, TimelineSet { source, name, parts: set.into_iter().map(|(_, timeline)| timeline).collect() }));
        }
    }
    let mut uses: HashMap<String, usize> = HashMap::new();
    for (_, set) in &found {
        *uses.entry(set.name.clone()).or_default() += 1;
    }
    let mut sets: Vec<TimelineSet> = found
        .into_iter()
        .map(|(parent, mut set)| {
            if uses[&set.name] > 1 && !parent.is_empty() {
                set.name = format!("{} - {parent}", set.name);
            }
            set
        })
        .collect();
    sets.sort_by(|a, b| crate::catalog::natural_cmp(&a.name, &b.name).then_with(|| a.parts[0].director.cmp(&b.parts[0].director)));
    sets
}

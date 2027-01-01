use std::collections::{BTreeMap, HashMap, HashSet};

use rayon::prelude::*;
use serde::Serialize;
use unityfs::UnityValue;
use unityfs::assets::AssetManager;

use super::timeline::{Library, Place, integer, is_on, items, label, number, pointer, text};

const ANIMATOR: i32 = 95;
const OVERRIDE_CONTROLLER: i32 = 221;
const ADDITIVE: i32 = 1;
const EXIT_TIME: i32 = 5;
const NOTHING: i64 = u32::MAX as i64;
const FLOAT: i32 = 1;
const INT: i32 = 3;
const DIRECT: i32 = 4;

#[derive(Debug, Serialize)]
pub struct Machine {
    #[serde(skip)]
    pub source: usize,
    pub targets: Vec<String>,
    pub name: String,
    pub parameters: Vec<Parameter>,
    pub layers: Vec<Layer>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Parameter {
    pub name: String,
    pub value: f64,
    pub kind: &'static str,
}

#[derive(Debug, Serialize)]
pub struct Layer {
    pub name: String,
    pub states: Vec<State>,
    pub selectors: Vec<Vec<Branch>>,
}

#[derive(Debug, Serialize)]
pub struct State {
    pub name: String,
    pub speed: f64,
    pub loops: bool,
    pub nodes: Vec<Node>,
    pub exits: Vec<Exit>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub kind: i32,
    pub parameters: Vec<Option<usize>>,
    pub children: Vec<i64>,
    pub places: Vec<[f64; 2]>,
    pub is_normalized: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<ClipRef>,
    pub scale: f64,
    pub offset: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipRef {
    pub cab: String,
    pub path_id: String,
}

#[derive(Debug, Serialize)]
pub struct Exit {
    pub at: f64,
    pub duration: f64,
    pub fixed: bool,
    pub offset: f64,
    #[serde(flatten)]
    pub branch: Branch,
}

#[derive(Debug, Serialize)]
pub struct Branch {
    pub to: i64,
    pub conditions: Vec<Condition>,
}

#[derive(Debug, Serialize)]
pub struct Condition {
    pub mode: i32,
    pub parameter: Option<usize>,
    pub threshold: f64,
}

fn data<'v>(value: &'v UnityValue) -> &'v UnityValue {
    value.get("data").unwrap_or(value)
}

fn each<'v>(value: &'v UnityValue, key: &str) -> impl Iterator<Item = &'v UnityValue> {
    items(value, key).iter().map(data)
}

fn id(value: &UnityValue, key: &str) -> i64 {
    value.get(key).and_then(UnityValue::as_i64).unwrap_or(NOTHING) & NOTHING
}

fn float(value: &UnityValue) -> f64 {
    match value {
        UnityValue::Float(v) => f64::from(*v),
        UnityValue::Double(v) => *v,
        UnityValue::Boolean(v) => f64::from(*v),
        other => other.as_i64().map_or(0.0, |v| v as f64),
    }
}

fn exit_time(transition: &UnityValue) -> Option<f64> {
    if transition.get("m_HasExitTime").is_some() {
        return is_on(transition, "m_HasExitTime").then(|| number(transition, "m_ExitTime"));
    }
    each(transition, "m_ConditionConstantArray").find(|c| integer(c, "m_ConditionMode") == EXIT_TIME).map(|c| number(c, "m_ExitTime"))
}

type Controller = (usize, String, i64);

struct Names<'v> {
    texts: HashMap<i64, String>,
    parameters: HashMap<i64, usize>,
    controller: &'v UnityValue,
}

impl<'v> Names<'v> {
    fn new(asset: &UnityValue, controller: &'v UnityValue) -> Self {
        let texts = items(asset, "m_TOS").iter().filter_map(|pair| Some((pair.get("first")?.as_i64()? & NOTHING, text(pair.get("second"))?))).collect();
        let values = controller.get("m_Values").map(data);
        let parameters = values.into_iter().flat_map(|v| each(v, "m_ValueArray")).enumerate().map(|(i, v)| (id(v, "m_ID"), i)).collect();
        Self { texts, parameters, controller }
    }

    fn text(&self, id: i64) -> String {
        self.texts.get(&id).cloned().unwrap_or_else(|| id.to_string())
    }

    fn parameter(&self, value: &UnityValue, key: &str) -> Option<usize> {
        self.parameters.get(&id(value, key)).copied()
    }

    fn parameters(&self) -> Vec<Parameter> {
        let Some(values) = self.controller.get("m_Values").map(data) else { return Vec::new() };
        let defaults = self.controller.get("m_DefaultValues").map(data);
        each(values, "m_ValueArray")
            .map(|v| {
                let (list, kind) = match integer(v, "m_Type") {
                    FLOAT => ("m_FloatValues", "float"),
                    INT => ("m_IntValues", "int"),
                    _ => ("m_BoolValues", "bool"),
                };
                let value = defaults.and_then(|d| items(d, list).get(integer(v, "m_Index") as usize)).map_or(0.0, float);
                Parameter { name: self.text(id(v, "m_ID")), value, kind }
            })
            .collect()
    }

    fn conditions(&self, value: &UnityValue) -> Vec<Condition> {
        each(value, "m_ConditionConstantArray")
            .map(|c| Condition { mode: integer(c, "m_ConditionMode"), parameter: self.parameter(c, "m_EventID"), threshold: number(c, "m_EventThreshold") })
            .filter(|c| c.mode != EXIT_TIME)
            .collect()
    }

    fn node(&self, value: &UnityValue, clips: &[Option<ClipRef>]) -> Node {
        let kind = integer(value, "m_BlendType");
        let children = items(value, "m_ChildIndices").iter().filter_map(UnityValue::as_i64).collect();
        let inner = |key: &str| value.get(key).map(data);
        let direct = inner("m_BlendDirectData").filter(|_| kind == DIRECT);
        let places = match kind {
            0 => inner("m_Blend1dData").map_or(Vec::new(), |d| items(d, "m_ChildThresholdArray").iter().map(|t| [float(t), 0.0]).collect()),
            _ => inner("m_Blend2dData").map_or(Vec::new(), |d| items(d, "m_ChildPositionArray").iter().map(|p| [number(p, "x"), number(p, "y")]).collect()),
        };
        let parameters = match direct {
            Some(d) => items(d, "m_ChildBlendEventIDArray").iter().map(|v| self.parameters.get(&(v.as_i64()? & NOTHING)).copied()).collect(),
            None if kind == 0 => vec![self.parameter(value, "m_BlendEventID")],
            None => vec![self.parameter(value, "m_BlendEventID"), self.parameter(value, "m_BlendEventYID")],
        };
        Node {
            kind,
            parameters,
            children,
            places,
            is_normalized: direct.is_some_and(|d| is_on(d, "m_NormalizedBlendValues")),
            clip: usize::try_from(id(value, "m_ClipID")).ok().and_then(|i| clips.get(i)?.clone()),
            scale: number(value, "m_Duration"),
            offset: number(value, "m_CycleOffset"),
        }
    }

    fn state(&self, value: &UnityValue, motions: usize, clips: &[Option<ClipRef>]) -> State {
        let tree = items(value, "m_BlendTreeConstantIndexArray").get(motions).and_then(UnityValue::as_i64).and_then(|i| usize::try_from(i).ok());
        let nodes = tree.and_then(|i| items(value, "m_BlendTreeConstantArray").get(i)).map(data).into_iter().flat_map(|t| each(t, "m_NodeArray"));
        let exits = each(value, "m_TransitionConstantArray").filter_map(|t| {
            Some(Exit {
                at: exit_time(t)?,
                duration: number(t, "m_TransitionDuration"),
                fixed: is_on(t, "m_HasFixedDuration"),
                offset: number(t, "m_TransitionOffset"),
                branch: Branch { to: id(t, "m_DestinationState"), conditions: self.conditions(t) },
            })
        });
        State {
            name: self.text(id(value, "m_NameID")),
            speed: number(value, "m_Speed"),
            loops: is_on(value, "m_Loop"),
            nodes: nodes.map(|n| self.node(n, clips)).collect(),
            exits: exits.collect(),
        }
    }

    fn layer(&self, value: &UnityValue, clips: &[Option<ClipRef>]) -> Option<Layer> {
        if integer(value, "m_LayerBlendingMode") == ADDITIVE || integer(value, "(int&)m_LayerBlendingMode") == ADDITIVE {
            return None;
        }
        let machine = data(items(self.controller, "m_StateMachineArray").get(usize::try_from(id(value, "m_StateMachineIndex")).ok()?)?);
        let motions = value.get("m_StateMachineSynchronizedLayerIndex").or_else(|| value.get("m_StateMachineMotionSetIndex")).and_then(UnityValue::as_i64);
        let states = each(machine, "m_StateConstantArray").map(|s| self.state(s, motions.unwrap_or(0) as usize, clips)).collect();
        let branch = |t: &UnityValue| Branch { to: id(t, "m_Destination"), conditions: self.conditions(t) };
        let selectors = each(machine, "m_SelectorStateConstantArray").map(|s| each(s, "m_TransitionConstantArray").map(branch).collect()).collect();
        Some(Layer { name: self.text(id(value, "m_Binding")), states, selectors })
    }
}

fn clip_ref(library: &Library, from: Place, (file_id, path_id): (i32, i64)) -> Option<ClipRef> {
    Some(ClipRef { cab: library.cab(from, file_id)?, path_id: path_id.to_string() })
}

fn read_machine<'a>(library: &Library<'a>, animator: Place<'a>) -> Option<(Controller, Machine)> {
    let component = library.read(animator)?;
    let (_, target) = pointer(&component, "m_GameObject")?;
    let mut at = library.follow(animator, pointer(&component, "m_Controller")?)?;
    let origin = (at.source, at.file.to_string(), at.path_id);
    let mut asset = library.read(at)?;
    let name = label(&asset).unwrap_or_default();
    let mut replaced: Vec<(ClipRef, ClipRef)> = Vec::new();
    for _ in 0..4 {
        if library.class_of(at) != Some(OVERRIDE_CONTROLLER) {
            break;
        }
        let pairs = items(&asset, "m_Clips").iter().filter_map(|c| Some((clip_ref(library, at, pointer(c, "m_OriginalClip")?)?, clip_ref(library, at, pointer(c, "m_OverrideClip")?)?)));
        replaced.extend(pairs);
        at = library.follow(at, pointer(&asset, "m_Controller")?)?;
        asset = library.read(at)?;
    }
    let clips: Vec<Option<ClipRef>> = items(&asset, "m_AnimationClips")
        .iter()
        .map(|c| match c {
            UnityValue::PPtr { path_id: 0, .. } => None,
            UnityValue::PPtr { file_id, path_id } => {
                let own = clip_ref(library, at, (*file_id, *path_id))?;
                Some(replaced.iter().rev().fold(own, |clip, (from, to)| if clip == *from { to.clone() } else { clip }))
            }
            _ => None,
        })
        .collect();
    let controller = asset.get("m_Controller").map(data)?;
    let names = Names::new(&asset, controller);
    let layers: Vec<Layer> = each(controller, "m_LayerArray").filter_map(|l| names.layer(l, &clips)).filter(|l| l.states.iter().any(is_composed)).collect();
    (!layers.is_empty()).then(|| (origin, Machine { source: animator.source, targets: vec![target.to_string()], name, parameters: names.parameters(), layers }))
}

fn is_composed(state: &State) -> bool {
    state.nodes.iter().filter(|n| n.clip.is_some()).count() > 1 || (!state.exits.is_empty() && state.nodes.iter().any(|n| n.clip.is_some()))
}

pub fn machines(sources: &[&AssetManager], main: &HashSet<usize>) -> Vec<Machine> {
    let library = Library::new(sources);
    let mut animators: BTreeMap<(usize, &str, i64), Place> = BTreeMap::new();
    for (source, assets) in sources.iter().enumerate().filter(|(i, _)| main.contains(i)) {
        for (file, sf) in &assets.files {
            animators.extend(sf.objects.iter().filter(|o| o.class_id == ANIMATOR).map(|o| ((source, file.as_str(), o.path_id), Place { source, file, path_id: o.path_id })));
        }
    }
    let places: Vec<Place> = animators.into_values().collect();
    let read: Vec<(Controller, Machine)> = places.par_iter().filter_map(|at| read_machine(&library, *at)).collect();
    let mut found: Vec<(Controller, Machine)> = Vec::new();
    for (controller, machine) in read {
        match found.iter_mut().find(|(known, m)| *known == controller && m.source == machine.source) {
            Some((_, known)) => known.targets.extend(machine.targets),
            None => found.push((controller, machine)),
        }
    }
    found.sort_by(|(_, a), (_, b)| crate::catalog::natural_cmp(&a.name, &b.name));
    found.into_iter().map(|(_, machine)| machine).collect()
}

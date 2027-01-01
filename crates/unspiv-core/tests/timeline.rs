use std::collections::HashMap;

use serde_json::{Value, json};
use unityfs::assets::AssetManager;
use unityfs::objectreader::ObjectReader;
use unityfs::reader::Endian;
use unityfs::serializedfile::{FileIdentifier, SerializedFile, SerializedType, TypeTreeNode};
use unityfs::version_detect::VersionOrigin;
use unspiv_core::env::state_machine::{ClipRef, machines};
use unspiv_core::env::timeline::timelines;

struct Writer {
    nodes: Vec<TypeTreeNode>,
    data: Vec<u8>,
}

impl Writer {
    fn node(&mut self, level: i8, kind: &str, name: &str) {
        self.nodes.push(TypeTreeNode {
            m_Version: 1,
            m_Level: level,
            m_IsArray: kind == "Array",
            m_TypeStrOffset: 0,
            m_NameStrOffset: 0,
            m_ByteSize: -1,
            m_Index: 0,
            m_MetaFlag: 0,
            m_RefTypeHash: 0,
            m_Type: kind.to_string(),
            m_Name: name.to_string(),
        });
    }

    fn add(&mut self, level: i8, name: &str, value: &Value) {
        match value {
            Value::Number(n) if n.is_f64() => {
                self.node(level, "double", name);
                self.data.extend(n.as_f64().unwrap().to_le_bytes());
            }
            Value::Number(n) => {
                self.node(level, "int", name);
                self.data.extend((n.as_i64().unwrap() as i32).to_le_bytes());
            }
            Value::String(text) => {
                self.node(level, "string", name);
                self.data.extend((text.len() as i32).to_le_bytes());
                self.data.extend(text.as_bytes());
                self.data.resize(self.data.len().next_multiple_of(4), 0);
            }
            Value::Array(items) => {
                self.node(level, "vector", name);
                self.node(level + 1, "Array", "Array");
                self.node(level + 2, "int", "size");
                self.data.extend((items.len() as i32).to_le_bytes());
                for (i, item) in items.iter().enumerate() {
                    let known = self.nodes.len();
                    self.add(level + 2, "data", item);
                    if i > 0 {
                        self.nodes.truncate(known);
                    }
                }
            }
            Value::Object(fields) if fields.contains_key("$file") => {
                self.node(level, "PPtr<Object>", name);
                self.node(level + 1, "int", "m_FileID");
                self.node(level + 1, "SInt64", "m_PathID");
                self.data.extend((fields["$file"].as_i64().unwrap() as i32).to_le_bytes());
                self.data.extend(fields["$id"].as_i64().unwrap().to_le_bytes());
            }
            Value::Object(fields) => {
                self.node(level, "Thing", name);
                for (key, field) in fields {
                    self.add(level + 1, key, field);
                }
            }
            _ => unreachable!(),
        }
    }
}

fn to(file: i32, id: i64) -> Value {
    json!({"$file": file, "$id": id})
}

fn assets(cab: &str, externals: &[&str], objects: &[(i64, i32, Value)]) -> AssetManager {
    let mut data = Vec::new();
    let mut readers = Vec::new();
    for (path_id, class_id, value) in objects {
        let mut writer = Writer { nodes: Vec::new(), data: Vec::new() };
        writer.add(0, "Base", value);
        let kind = SerializedType { class_id: *class_id, hash: [0; 16], nodes: writer.nodes.into() };
        readers.push(ObjectReader::new(*path_id, *class_id, data.len(), writer.data.len(), Some(kind), 22));
        data.extend(writer.data);
    }
    let object_map: HashMap<i64, usize> = objects.iter().enumerate().map(|(i, o)| (o.0, i)).collect();
    let file = SerializedFile {
        data: unityfs::reader::ByteSource::Heap(data.into()),
        version: 22,
        endian: Endian::Little,
        unity_version: Default::default(),
        version_origin: VersionOrigin::File,
        target_platform: 19,
        enable_type_tree: true,
        types: Vec::new(),
        objects: readers,
        table: None,
        externals: externals.iter().map(|name| FileIdentifier { guid: [0; 16], type_: 0, path_name: format!("archive:/{name}/{name}") }).collect(),
        object_map,
        ref_types: Vec::new(),
        numbering: None,
    };
    let mut manager = AssetManager::new();
    manager.add_file(cab.to_string(), file);
    manager
}

fn clip(start: f64, duration: f64, asset: i64) -> Value {
    json!({"m_Start": start, "m_Duration": duration, "m_ClipIn": 0.5, "m_TimeScale": 2.0, "m_Asset": to(0, asset), "m_BlendInDuration": -1.0, "m_EaseInDuration": 0.25, "m_BlendOutDuration": 0.5, "m_EaseOutDuration": 0.1, "m_PostExtrapolationMode": 1})
}

fn scene(directors: &[(i64, i64, &str)]) -> AssetManager {
    let mut objects = vec![(1, 1, json!({"m_Name": "figure"})), (2, 95, json!({"m_GameObject": to(0, 1)})), (3, 1, json!({"m_Name": "prop"}))];
    for (id, parent, parent_name) in directors {
        objects.push((
            *id,
            320,
            json!({
                "m_GameObject": to(0, id + 1),
                "m_PlayableAsset": to(1, 10),
                "m_SceneBindings": [{"key": to(1, 11), "value": to(0, 2)}, {"key": to(1, 12), "value": to(0, 3)}, {"key": to(1, 13), "value": to(0, 3)}],
            }),
        ));
        objects.push((id + 1, 1, json!({"m_Name": "player", "m_Component": [{"component": to(0, id + 2)}]})));
        objects.push((id + 2, 4, json!({"m_GameObject": to(0, id + 1), "m_Father": to(0, *parent)})));
        objects.push((*parent, 4, json!({"m_GameObject": to(0, parent + 1), "m_Father": to(0, 0)})));
        objects.push((parent + 1, 1, json!({"m_Name": parent_name})));
    }
    assets("cab-scene", &["cab-timeline"], &objects)
}

fn sequence() -> AssetManager {
    let point = json!({"x": 1.0, "y": 2.0, "z": 3.0});
    assets(
        "cab-timeline",
        &["CAB-Clips"],
        &[
            (10, 114, json!({"m_Name": "attack", "m_Tracks": [to(0, 11), to(0, 12), to(0, 13)], "m_DurationMode": 0, "m_FixedDuration": 9.0, "m_EditorSettings": {"m_Framerate": 60.0}})),
            (11, 114, json!({"m_Muted": 0, "m_ApplyAvatarMask": 1, "m_TrackOffset": 0, "m_Clips": [clip(2.0, 1.0, 21), clip(0.0, 2.0, 20)], "m_Children": [to(0, 14)]})),
            (12, 114, json!({"m_Muted": 0, "m_PostPlaybackState": 3, "m_Clips": [clip(1.0, 3.0, 20)]})),
            (13, 114, json!({"m_Muted": 1, "m_PostPlaybackState": 3, "m_Clips": [clip(0.0, 30.0, 20)]})),
            (14, 114, json!({"m_Muted": 0, "m_ApplyAvatarMask": 1, "m_InfiniteClip": to(1, 32), "m_InfiniteClipOffsetPosition": point})),
            (20, 114, json!({"m_Clip": to(1, 30), "m_RemoveStartOffset": 1, "m_Loop": 0})),
            (21, 114, json!({"m_Clip": to(1, 31), "m_RemoveStartOffset": 0, "m_Loop": 2, "m_Position": point})),
        ],
    )
}

#[test]
fn tracks_are_resolved_across_files() {
    let (scene, sequence) = (scene(&[(100, 200, "body")]), sequence());
    let found = timelines(&[&scene, &sequence], &[0].into());
    let found = serde_json::to_value(&found).unwrap();
    assert_eq!(found.as_array().unwrap().len(), 1);
    assert_eq!(found[0]["name"], "attack");
    let timeline = &found[0]["parts"][0];
    assert_eq!((&timeline["director"], &timeline["frameRate"], &timeline["duration"]), (&json!("101"), &json!(60.0), &json!(4.0)));
    let tracks = timeline["tracks"].as_array().unwrap();
    assert_eq!(tracks.len(), 3);
    let main = &tracks[0];
    assert_eq!((&main["kind"], &main["target"], &main["layer"]), (&json!("animation"), &json!("1"), &json!(0)));
    let first = &main["clips"][0];
    assert_eq!((&first["cab"], &first["pathId"], &first["start"], &first["duration"]), (&json!("cab-clips"), &json!("30"), &json!(0.0), &json!(2.0)));
    assert_eq!((&first["clipIn"], &first["timeScale"], &first["after"], &first["removesStart"]), (&json!(0.5), &json!(2.0), &json!(1), &json!(true)));
    assert_eq!((&first["mixIn"]["duration"], &first["mixOut"]["duration"]), (&json!(0.25), &json!(0.5)));
    assert_eq!((&main["clips"][1]["looping"], &main["clips"][1]["offset"]["position"]), (&json!(2), &json!([1.0, 2.0, 3.0])));
    let child = &tracks[1];
    assert_eq!((&child["target"], &child["layer"], &child["clips"][0]["pathId"], &child["clips"][0]["duration"]), (&json!("1"), &json!(1), &json!("32"), &Value::Null));
    assert_eq!(tracks[2], json!({"kind": "activation", "target": "3", "spans": [[1.0, 4.0]], "after": 3}));
}

fn control(start: f64, duration: f64, asset: i64) -> Value {
    json!({"m_Start": start, "m_Duration": duration, "m_ClipIn": 0.5, "m_TimeScale": 2.0, "m_Asset": to(0, asset)})
}

fn controlling(name: &str, post: i32) -> Value {
    json!({"sourceGameObject": {"exposedName": name, "defaultValue": to(0, 0)}, "updateParticle": 1, "updateDirector": 1, "searchHierarchy": 0, "active": 1, "postPlayback": post})
}

fn director(object: i64, sequence: i64, exposed: &[(&str, i64)]) -> Value {
    let pairs: Vec<Value> = exposed.iter().map(|(name, id)| json!({"first": name, "second": to(0, *id)})).collect();
    json!({"m_GameObject": to(0, object), "m_PlayableAsset": to(1, sequence), "m_WrapMode": 1, "m_SceneBindings": [{"key": to(1, 12), "value": to(0, 5)}], "m_ExposedReferences": {"m_References": pairs}})
}

fn controlled(inner_name: &str, calls_back: bool) -> Value {
    let back = [(if calls_back { "a" } else { "unused" }, 1)];
    let holder = |id: i64, name: &str, component: i64| (id, 1, json!({"m_Name": name, "m_Component": [{"component": to(0, component)}, {"component": to(0, id + 100)}]}));
    let place = |id: i64, father: i64| (id + 100, 4, json!({"m_GameObject": to(0, id), "m_Father": to(0, father)}));
    let scene = assets(
        "cab-scene",
        &["cab-timeline"],
        &[
            holder(1, "act", 2),
            place(1, 107),
            (2, 320, director(1, 10, &[("a", 3), ("b", 6)])),
            holder(3, inner_name, 4),
            place(3, 108),
            (4, 320, director(3, 20, &back)),
            (5, 1, json!({"m_Name": "prop"})),
            holder(6, "spark", 16),
            (16, 198, json!({"m_GameObject": to(0, 6)})),
            holder(7, "body", 107),
            place(7, 109),
            holder(8, "tool", 108),
            place(8, 109),
            (109, 4, json!({"m_GameObject": to(0, 5), "m_Father": to(0, 0)})),
        ],
    );
    let sequence = assets(
        "cab-timeline",
        &[],
        &[
            (10, 114, json!({"m_Name": "outer", "m_Tracks": [to(0, 11), to(0, 14)], "m_DurationMode": 0})),
            (11, 114, json!({"m_Muted": 0, "m_Clips": [control(3.0, 1.0, 31), control(1.0, 1.0, 31), control(2.0, 1.0, 30), control(0.0, 1.0, 32)]})),
            (14, 114, json!({"m_Muted": 1, "m_Clips": [control(0.0, 9.0, 31)]})),
            (20, 114, json!({"m_Name": "inner", "m_Tracks": [to(0, 12), to(0, 13)], "m_DurationMode": 0})),
            (12, 114, json!({"m_Muted": 0, "m_PostPlaybackState": 1, "m_Clips": [clip(0.0, 2.0, 30)]})),
            (13, 114, json!({"m_Muted": 0, "m_Clips": [control(0.0, 1.0, 30)]})),
            (30, 114, controlling("a", 1)),
            (31, 114, controlling("b", 2)),
            (32, 114, controlling("unknown", 2)),
        ],
    );
    serde_json::to_value(timelines(&[&scene, &sequence], &[0].into())).unwrap()
}

#[test]
fn control_clips_start_other_timelines() {
    let found = controlled("other", true);
    assert_eq!(found.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect::<Vec<_>>(), ["inner", "outer"]);
    let outer = &found[1]["parts"][0];
    assert_eq!(outer["duration"], 4.0);
    let slot = |start: f64| json!({"start": start, "duration": 1.0, "clipIn": 0.5, "timeScale": 2.0, "switches": true});
    assert_eq!(outer["tracks"], json!([
        {"kind": "control", "target": "6", "slots": [slot(1.0), slot(3.0)], "after": 2},
        {"kind": "control", "target": "3", "slots": [slot(2.0)], "after": 1},
    ]));
    let children = outer["children"].as_array().unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!((&children[0]["slot"], &children[0]["loops"]), (&slot(2.0), &json!(true)));
    let inner = &children[0]["timeline"];
    assert_eq!((&inner["director"], &inner["duration"]), (&json!("3"), &json!(2.0)));
    assert_eq!(inner["tracks"][0], json!({"kind": "activation", "target": "5", "spans": [[0.0, 2.0]], "after": 1}));
    assert_eq!(inner.get("children"), None);
}

#[test]
fn a_timeline_started_by_its_neighbour_is_only_listed_as_its_child() {
    assert_eq!(controlled("act", true).as_array().unwrap().len(), 2);
    let found = controlled("act", false);
    assert_eq!((found.as_array().unwrap().len(), &found[0]["name"]), (1, &json!("outer")));
    let parts = found[0]["parts"].as_array().unwrap();
    assert_eq!((parts.len(), &parts[0]["children"][0]["timeline"]["director"]), (1, &json!("3")));
}

#[test]
fn only_directors_of_the_opened_files_are_listed() {
    let (scene, sequence) = (scene(&[(100, 200, "body")]), sequence());
    assert!(timelines(&[&sequence, &scene], &[0].into()).is_empty());
}

#[test]
fn equal_names_are_told_apart_by_the_parent_object() {
    let (scene, sequence) = (scene(&[(100, 200, "body"), (300, 400, "tool")]), sequence());
    let names: Vec<String> = timelines(&[&scene, &sequence], &[0].into()).into_iter().map(|t| t.name).collect();
    assert_eq!(names, ["attack - body", "attack - tool"]);
}

fn staged(holders: &[(&str, &str, i64)]) -> Vec<(String, Vec<String>)> {
    let mut objects = vec![(1, 1, json!({"m_Name": "figure"})), (3, 1, json!({"m_Name": "prop"})), (5, 4, json!({"m_GameObject": to(0, 1), "m_Father": to(0, 0)}))];
    for (i, (holder, player, target)) in holders.iter().enumerate() {
        let id = 100 * (i as i64 + 1);
        objects.push((id, 320, json!({"m_GameObject": to(0, id + 1), "m_PlayableAsset": to(1, 10), "m_SceneBindings": [{"key": to(1, 12), "value": to(0, *target)}]})));
        objects.push((id + 1, 1, json!({"m_Name": player, "m_Component": [{"component": to(0, id + 2)}]})));
        objects.push((id + 2, 4, json!({"m_GameObject": to(0, id + 1), "m_Father": to(0, id + 3)})));
        objects.push((id + 3, 4, json!({"m_GameObject": to(0, id + 4), "m_Father": to(0, 5)})));
        objects.push((id + 4, 1, json!({"m_Name": holder})));
    }
    let (scene, sequence) = (assets("cab-scene", &["cab-timeline"], &objects), sequence());
    timelines(&[&scene, &sequence], &[0].into()).into_iter().map(|t| (t.name, t.parts.into_iter().map(|p| p.director).collect())).collect()
}

#[test]
fn players_of_one_name_in_neighbouring_holders_form_one_set() {
    let set = |name: &str, parts: &[&str]| (name.to_string(), parts.iter().map(|p| p.to_string()).collect::<Vec<_>>());
    assert_eq!(staged(&[("tool", "hit", 3), ("body", "hit", 1)]), [set("attack", &["201", "101"])]);
    assert_eq!(staged(&[("body", "hit", 1), ("tool", "walk", 3)]), [set("attack - body", &["101"]), set("attack - tool", &["201"])]);
    assert_eq!(staged(&[("body", "hit", 1), ("tool", "hit", 1)]), [set("attack - body", &["101"]), set("attack - tool", &["201"])]);
}

#[test]
fn camera_clips_carry_the_lens_and_the_object_of_their_camera() {
    let camera = |follow: i64| json!({"m_GameObject": to(0, 5), "m_Follow": to(0, follow), "m_LookAt": to(0, follow), "m_ComponentOwner": to(0, 9), "m_Lens": {"FieldOfView": 30.0, "Dutch": 5.0, "NearClipPlane": 0.5, "FarClipPlane": 100.0}});
    let scene = |dolly: Value| assets(
        "cab-scene",
        &["cab-timeline"],
        &[
            (1, 1, json!({"m_Name": "act"})),
            (2, 320, json!({"m_GameObject": to(0, 1), "m_PlayableAsset": to(1, 10), "m_SceneBindings": [{"key": to(1, 12), "value": to(0, 1)}], "m_ExposedReferences": {"m_References": [{"first": "a", "second": to(0, 6)}, {"first": "b", "second": to(0, 7)}]}})),
            (5, 1, json!({"m_Name": "view"})),
            (6, 114, camera(0)),
            (7, 114, camera(1)),
            (8, 1, json!({"m_Name": "cm", "m_Component": [{"component": to(0, 9)}, {"component": to(0, 20)}, {"component": to(0, 21)}, {"component": to(0, 22)}]})),
            (9, 4, json!({"m_GameObject": to(0, 8)})),
            (20, 114, json!({"m_FollowOffset": {"x": 1.0, "y": 2.0, "z": 3.0}, "m_BindingMode": 2, "m_XDamping": 0.2})),
            (21, 114, json!({"m_TrackedObjectOffset": {"x": 0.0, "y": 1.5, "z": 0.0}, "m_ScreenX": 0.5, "m_ScreenY": 0.25, "m_HorizontalDamping": 0.2})),
            (22, 114, dolly),
        ],
    );
    let shot = |name: &str| json!({"VirtualCamera": {"exposedName": name}});
    let sequence = |tracks: Vec<Value>| {
        assets(
            "cab-timeline",
            &[],
            &[
                (10, 114, json!({"m_Name": "cut", "m_Tracks": tracks, "m_DurationMode": 0})),
                (11, 114, json!({"m_Muted": 0, "m_Clips": [clip(1.0, 2.0, 31), clip(0.0, 1.5, 30)]})),
                (12, 114, json!({"m_Muted": 0, "m_PostPlaybackState": 0, "m_Clips": [clip(0.0, 1.0, 99)]})),
                (30, 114, shot("a")),
                (31, 114, shot("b")),
            ],
        )
    };
    let still = scene(json!({"m_NoiseProfile": 1}));
    let found = serde_json::to_value(timelines(&[&still, &sequence(vec![to(0, 12), to(0, 11)])], &[0].into())).unwrap();
    let track = &found[0]["parts"][0]["tracks"][1];
    assert_eq!(track["kind"], "camera");
    let expected = json!({"camera": "5", "start": 0.0, "duration": 1.5, "mixIn": {"duration": 0.25}, "fov": 30.0, "roll": 5.0, "near": 0.5, "far": 100.0});
    assert_eq!(track["shots"][0], expected);
    assert_eq!(track["shots"][1]["follow"], json!({"target": "1", "offset": [1.0, 2.0, 3.0], "binding": 2}));
    assert_eq!(track["shots"][1]["aim"], json!({"target": "1", "offset": [0.0, 1.5, 0.0], "screen": [0.5, 0.25]}));
    let rail = scene(json!({"m_PathPosition": 1.0}));
    let found = serde_json::to_value(timelines(&[&rail, &sequence(vec![to(0, 12), to(0, 11)])], &[0].into())).unwrap();
    assert_eq!(found[0]["parts"][0]["tracks"][1]["shots"], json!([expected]));
    assert!(timelines(&[&still, &sequence(vec![to(0, 11)])], &[0].into()).is_empty());
}

#[test]
fn clips_that_name_another_director_start_it() {
    let scene = assets(
        "cab-scene",
        &["cab-timeline"],
        &[
            (1, 1, json!({"m_Name": "act"})),
            (2, 320, director(1, 10, &[("a", 4), ("b", 5), ("self", 2)])),
            (3, 1, json!({"m_Name": "views"})),
            (4, 320, json!({"m_GameObject": to(0, 3), "m_PlayableAsset": to(1, 20), "m_WrapMode": 0, "m_SceneBindings": [], "m_ExposedReferences": {"m_References": [{"first": "view", "second": to(0, 6)}]}})),
            (5, 1, json!({"m_Name": "prop"})),
            (6, 114, json!({"m_GameObject": to(0, 5), "m_Lens": {"FieldOfView": 30.0, "Dutch": 0.0, "NearClipPlane": 0.5, "FarClipPlane": 100.0}})),
        ],
    );
    let sequence = assets(
        "cab-timeline",
        &[],
        &[
            (10, 114, json!({"m_Name": "outer", "m_Tracks": [to(0, 11)], "m_DurationMode": 0})),
            (11, 114, json!({"m_Muted": 0, "m_Clips": [control(1.0, 5.0, 30), control(0.0, 1.0, 31), control(0.0, 1.0, 32)]})),
            (20, 114, json!({"m_Name": "views", "m_Tracks": [to(0, 21)], "m_DurationMode": 0})),
            (21, 114, json!({"m_Muted": 0, "m_Clips": [clip(0.0, 2.0, 40)]})),
            (30, 114, json!({"player": {"exposedName": "a"}})),
            (31, 114, json!({"player": {"exposedName": "b"}})),
            (32, 114, json!({"player": {"exposedName": "self"}})),
            (40, 114, json!({"VirtualCamera": {"exposedName": "view"}})),
        ],
    );
    let found = serde_json::to_value(timelines(&[&scene, &sequence], &[0].into())).unwrap();
    assert_eq!((found.as_array().unwrap().len(), &found[0]["name"]), (1, &json!("outer")));
    let outer = &found[0]["parts"][0];
    assert_eq!((&outer["tracks"], &outer["duration"]), (&json!([]), &json!(6.0)));
    let children = outer["children"].as_array().unwrap();
    assert_eq!((children.len(), &children[0]["slot"]["start"], &children[0]["loops"]), (1, &json!(1.0), &json!(false)));
    assert_eq!(children[0]["timeline"]["tracks"][0]["shots"][0]["camera"], "5");
}

fn blend_node(parameter: i64, children: &[i64], places: &[f64], clip: i64) -> Value {
    let thresholds: Vec<f64> = if places.is_empty() { vec![0.0] } else { places.to_vec() };
    let children: Vec<i64> = if children.is_empty() { vec![-1] } else { children.to_vec() };
    json!({"data": {"m_BlendType": 0, "m_BlendEventID": parameter, "m_ChildIndices": children, "m_Blend1dData": {"data": {"m_ChildThresholdArray": thresholds}}, "m_ClipID": clip, "m_Duration": 1.0}})
}

fn machine_state(name: i64, nodes: &[Value], has_exit: i64, to: i64) -> Value {
    json!({"data": {
        "m_NameID": name, "m_Speed": 1.5, "m_Loop": 1, "m_BlendTreeConstantIndexArray": [0],
        "m_BlendTreeConstantArray": [{"data": {"m_NodeArray": nodes}}],
        "m_TransitionConstantArray": [{"data": {"m_DestinationState": to, "m_HasExitTime": has_exit, "m_ExitTime": 0.75, "m_TransitionDuration": 0.25, "m_HasFixedDuration": 1,
            "m_ConditionConstantArray": [{"data": {"m_ConditionMode": 3, "m_EventID": 20, "m_EventThreshold": 0.5}}]}}],
    }})
}

#[test]
fn animators_list_the_states_of_their_controller() {
    let controller = json!({
        "m_LayerArray": [{"data": {"m_StateMachineIndex": 0, "m_Binding": 10, "m_LayerBlendingMode": 0}}],
        "m_StateMachineArray": [{"data": {
            "m_StateConstantArray": [
                machine_state(11, &[blend_node(20, &[1, 2], &[0.0, 2.0], -1), blend_node(-1, &[], &[], 0), blend_node(-1, &[], &[], 1)], 1, 30000),
                machine_state(12, &[blend_node(-1, &[], &[], 1)], 0, 0),
            ],
            "m_SelectorStateConstantArray": [{"data": {"m_TransitionConstantArray": [{"data": {"m_Destination": 1, "m_ConditionConstantArray": [{"data": {"m_ConditionMode": 1, "m_EventID": 21, "m_EventThreshold": 0.0}}]}}]}}],
        }}],
        "m_Values": {"data": {"m_ValueArray": [{"m_ID": 20, "m_Type": 1, "m_Index": 0}, {"m_ID": 21, "m_Type": 4, "m_Index": 0}]}},
        "m_DefaultValues": {"data": {"m_FloatValues": [0.5], "m_BoolValues": [1]}},
    });
    let names = [(10, "Base"), (11, "Walk"), (12, "Rest"), (20, "speed"), (21, "ready")].map(|(id, name)| json!({"first": id, "second": name}));
    let model = assets("CAB-A", &["CAB-B"], &[
        (1, 1, json!({"m_Name": "figure"})),
        (2, 95, json!({"m_GameObject": to(0, 1), "m_Controller": to(1, 50)})),
        (3, 95, json!({"m_GameObject": to(0, 7), "m_Controller": to(1, 50)})),
    ]);
    let library = assets("CAB-B", &["CAB-C"], &[
        (50, 221, json!({"m_Name": "Variant", "m_Controller": to(0, 51), "m_Clips": [{"m_OriginalClip": to(0, 61), "m_OverrideClip": to(1, 71)}]})),
        (51, 91, json!({"m_Name": "Common", "m_Controller": controller, "m_TOS": names, "m_AnimationClips": [to(0, 60), to(0, 61)]})),
    ]);
    let found = machines(&[&model, &library], &[0].into());
    assert_eq!(found.len(), 1);
    let machine = &found[0];
    assert_eq!((machine.name.as_str(), machine.source, machine.targets.clone()), ("Variant", 0, vec!["1".to_string(), "7".to_string()]));
    assert_eq!(machine.parameters.iter().map(|p| (p.name.as_str(), p.value, p.kind)).collect::<Vec<_>>(), [("speed", 0.5, "float"), ("ready", 1.0, "bool")]);
    let layer = &machine.layers[0];
    let [walk, rest] = &layer.states[..] else { panic!() };
    assert_eq!((walk.name.as_str(), walk.speed, walk.loops, rest.name.as_str()), ("Walk", 1.5, true, "Rest"));
    assert_eq!((&walk.nodes[0].parameters, &walk.nodes[0].children, &walk.nodes[0].places), (&vec![Some(0)], &vec![1, 2], &vec![[0.0, 0.0], [2.0, 0.0]]));
    let clip = |cab: &str, id: &str| Some(ClipRef { cab: cab.into(), path_id: id.into() });
    assert_eq!([&walk.nodes[0].clip, &walk.nodes[1].clip, &walk.nodes[2].clip], [&None, &clip("cab-b", "60"), &clip("cab-c", "71")]);
    assert_eq!((walk.exits.len(), walk.exits[0].branch.to, walk.exits[0].at, rest.exits.len()), (1, 30000, 0.75, 0));
    assert_eq!((layer.selectors[0][0].to, layer.selectors[0][0].conditions[0].parameter), (1, Some(1)));
}

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

const TRANSFORM: i32 = 4;
const RECT_TRANSFORM: i32 = 224;
const CANVAS: i32 = 223;
const RENDERED: &[i32] = &[23, 33, 96, 120, 137, 198, 199, 212];
const MAX_DEPTH: usize = 256;

type Xy = [f64; 2];

fn id_of(pointer: &Value) -> i64 {
    pointer["path_id"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0)
}

fn xy(rect: &Value, name: &str, fallback: f64) -> Xy {
    ["x", "y"].map(|axis| rect[name][axis].as_f64().unwrap_or(fallback))
}

fn component_ids(value: &Value, out: &mut Vec<i64>) {
    match value {
        Value::Object(map) if map.contains_key("path_id") => out.push(id_of(value)),
        Value::Object(map) => map.values().for_each(|v| component_ids(v, out)),
        Value::Array(list) => list.iter().for_each(|v| component_ids(v, out)),
        _ => {}
    }
}

fn size_of(id: i64, transforms: &HashMap<i64, Value>, rects: &HashSet<i64>, depth: usize) -> Xy {
    if depth > MAX_DEPTH || !rects.contains(&id) {
        return [0.0; 2];
    }
    let rect = &transforms[&id];
    let parent = size_of(id_of(&rect["m_Father"]), transforms, rects, depth + 1);
    let (min, max, delta) = (xy(rect, "m_AnchorMin", 0.5), xy(rect, "m_AnchorMax", 0.5), xy(rect, "m_SizeDelta", 0.0));
    std::array::from_fn(|i| parent[i] * (max[i] - min[i]) + delta[i])
}

fn position_of(id: i64, transforms: &HashMap<i64, Value>, rects: &HashSet<i64>) -> Xy {
    let rect = &transforms[&id];
    let father = id_of(&rect["m_Father"]);
    let size = size_of(father, transforms, rects, 0);
    let origin = if rects.contains(&father) { xy(&transforms[&father], "m_Pivot", 0.5) } else { [0.0; 2] };
    let (min, max, pivot, shift) = (xy(rect, "m_AnchorMin", 0.5), xy(rect, "m_AnchorMax", 0.5), xy(rect, "m_Pivot", 0.5), xy(rect, "m_AnchoredPosition", 0.0));
    std::array::from_fn(|i| size[i] * (min[i] + (max[i] - min[i]) * pivot[i] - origin[i]) + shift[i])
}

pub fn settle(transforms: &mut HashMap<i64, Value>, game_objects: &HashMap<i64, Value>, classes: &HashMap<i64, i32>) {
    let rects: HashSet<i64> = transforms.keys().copied().filter(|id| classes.get(id) == Some(&RECT_TRANSFORM)).collect();
    if rects.is_empty() {
        return;
    }
    let has_component = |id: i64, wanted: &[i32]| {
        let mut ids = Vec::new();
        if let Some(go) = game_objects.get(&id_of(&transforms[&id]["m_GameObject"])) {
            component_ids(&go["m_Component"], &mut ids);
        }
        ids.iter().any(|c| classes.get(c).is_some_and(|class| wanted.contains(class)))
    };
    let mut kept: HashSet<i64> = HashSet::new();
    for &id in transforms.keys() {
        if classes.get(&id) != Some(&TRANSFORM) && !has_component(id, RENDERED) {
            continue;
        }
        let mut at = id;
        while transforms.contains_key(&at) {
            if rects.contains(&at) && !kept.insert(at) {
                break;
            }
            let father = id_of(&transforms[&at]["m_Father"]);
            if !rects.contains(&father) {
                break;
            }
            at = father;
        }
    }
    let settled: Vec<(i64, Xy, bool)> = kept.iter().map(|&id| (id, position_of(id, transforms, &rects), has_component(id, &[CANVAS]))).collect();
    for (id, [x, y], is_canvas) in settled {
        let rect = transforms.get_mut(&id).unwrap();
        let z = rect["m_LocalPosition"]["z"].as_f64().unwrap_or(0.0);
        rect["m_LocalPosition"] = json!({"x": x, "y": y, "z": z});
        let is_flat = ["x", "y", "z"].iter().all(|axis| rect["m_LocalScale"][axis].as_f64() == Some(0.0));
        if is_canvas && is_flat {
            rect["m_LocalScale"] = json!({"x": 1.0, "y": 1.0, "z": 1.0});
        }
    }
    transforms.retain(|id, _| !rects.contains(id) || kept.contains(id));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to(id: i64) -> Value {
        json!({"file_id": 0, "path_id": id.to_string()})
    }

    fn rect(go: i64, father: i64, anchors: [f64; 2], shift: [f64; 2], size: [f64; 2]) -> Value {
        let both = |v: f64| json!({"x": v, "y": v});
        json!({
            "m_GameObject": to(go), "m_Father": to(father), "m_LocalPosition": {"x": 0.0, "y": 0.0, "z": 3.0}, "m_LocalScale": {"x": 0.0, "y": 0.0, "z": 0.0},
            "m_AnchorMin": both(anchors[0]), "m_AnchorMax": both(anchors[1]), "m_Pivot": both(0.5),
            "m_AnchoredPosition": {"x": shift[0], "y": shift[1]}, "m_SizeDelta": {"x": size[0], "y": size[1]},
        })
    }

    fn object(components: &[i64]) -> Value {
        json!({"m_Component": components.iter().map(|&c| json!({"component": to(c)})).collect::<Vec<_>>()})
    }

    #[test]
    fn anchors_become_local_positions_and_unused_rects_go_away() {
        let mut transforms = HashMap::from([
            (11, rect(1, 0, [0.5, 0.5], [0.0, 0.0], [200.0, 100.0])),
            (12, rect(2, 11, [0.0, 0.0], [10.0, 20.0], [50.0, 50.0])),
            (13, rect(3, 11, [0.0, 1.0], [5.0, 5.0], [0.0, 0.0])),
            (14, json!({"m_GameObject": to(4), "m_Father": to(12)})),
        ]);
        let objects = HashMap::from([(1, object(&[11, 21])), (2, object(&[12])), (3, object(&[13])), (4, object(&[14]))]);
        let classes = HashMap::from([(11, 224), (12, 224), (13, 224), (14, 4), (21, 223)]);
        settle(&mut transforms, &objects, &classes);
        assert_eq!(transforms[&12]["m_LocalPosition"], json!({"x": -90.0, "y": -30.0, "z": 3.0}));
        assert_eq!(transforms[&11]["m_LocalScale"]["x"], 1.0);
        assert_eq!(transforms[&12]["m_LocalScale"]["x"], 0.0);
        assert!(!transforms.contains_key(&13) && transforms.contains_key(&14));
    }

    #[test]
    fn a_stretched_rect_with_a_sprite_stays() {
        let mut transforms = HashMap::from([(11, rect(1, 0, [0.5, 0.5], [0.0, 0.0], [200.0, 100.0])), (13, rect(3, 11, [0.0, 1.0], [5.0, 6.0], [0.0, 0.0]))]);
        let objects = HashMap::from([(1, object(&[11])), (3, object(&[13, 33]))]);
        settle(&mut transforms, &objects, &HashMap::from([(11, 224), (13, 224), (33, 212)]));
        assert_eq!(transforms[&13]["m_LocalPosition"], json!({"x": 5.0, "y": 6.0, "z": 3.0}));
    }
}

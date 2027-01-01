use serde_json::{Value, json};
use unityfs::classes::sprite::{SpriteShape, render_data_key};
use unityfs::{UnityValue, UnityVersion};

use super::environment::unity_value_to_json;

const PACKED: i64 = 1;

fn number(value: Option<&UnityValue>, key: &str) -> f64 {
    match value.and_then(|v| v.get(key)) {
        Some(UnityValue::Float(f)) => *f as f64,
        Some(UnityValue::Double(d)) => *d,
        _ => 0.0,
    }
}

fn numbers(value: Option<&UnityValue>, keys: &[&str]) -> Vec<f64> {
    keys.iter().map(|key| number(value, key)).collect()
}

fn key_text(key: &UnityValue) -> Option<String> {
    let ([a, b, c, d], id) = render_data_key(key)?;
    Some(format!("{a:08x}{b:08x}{c:08x}{d:08x}:{id}"))
}

fn source_json(data: &UnityValue) -> Value {
    let settings = data.get("settingsRaw").and_then(|v| v.as_i64()).unwrap_or(0);
    json!({
        "texture": data.get("texture").map(unity_value_to_json),
        "rect": numbers(data.get("textureRect"), &["x", "y", "width", "height"]),
        "shift": numbers(data.get("textureRectOffset"), &["x", "y"]),
        "rotation": if settings & PACKED != 0 { (settings >> 2) & 0xF } else { 0 },
    })
}

pub fn sprite_json(sprite: &UnityValue, path_id: i64, version: &UnityVersion) -> Option<Value> {
    let data = sprite.get("m_RD")?;
    let shape = SpriteShape::read(data, version)?;
    Some(json!({
        "path_id": path_id.to_string(),
        "name": sprite.get("m_Name").and_then(|n| n.as_str()).unwrap_or_default(),
        "unit": number(Some(sprite), "m_PixelsToUnits"),
        "size": numbers(sprite.get("m_Rect"), &["width", "height"]),
        "offset": numbers(sprite.get("m_Offset"), &["x", "y"]),
        "border": numbers(sprite.get("m_Border"), &["x", "y", "z", "w"]),
        "positions": shape.positions,
        "uvs": shape.uvs,
        "indices": shape.indices,
        "source": source_json(data),
        "key": sprite.get("m_RenderDataKey").and_then(key_text),
        "atlas": sprite.get("m_SpriteAtlas").map(unity_value_to_json),
        "tag": match sprite.get("m_AtlasTags") {
            Some(UnityValue::Array(tags)) => tags.first().and_then(|t| t.as_str()),
            _ => None,
        },
    }))
}

pub fn atlas_json(atlas: &UnityValue, path_id: i64) -> Option<Value> {
    let Some(UnityValue::Array(entries)) = atlas.get("m_RenderDataMap") else { return None };
    let entries: serde_json::Map<String, Value> = entries.iter().filter_map(|e| Some((key_text(e.get("first")?)?, source_json(e.get("second")?)))).collect();
    Some(json!({"path_id": path_id.to_string(), "name": atlas.get("m_Name").and_then(|n| n.as_str()).unwrap_or_default(), "entries": entries}))
}

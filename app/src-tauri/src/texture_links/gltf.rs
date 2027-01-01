use serde::Deserialize;
use serde::de::IgnoredAny;

use super::{ModelInfo, TextureRef};

#[derive(Deserialize)]
struct Document {
    #[serde(default)]
    images: Vec<Image>,
    #[serde(default)]
    skins: Vec<IgnoredAny>,
}

#[derive(Deserialize)]
struct Image {
    uri: Option<String>,
}

fn json_chunk(data: &[u8]) -> Option<&[u8]> {
    if !data.starts_with(b"glTF") {
        return Some(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(data));
    }
    let len = u32::from_le_bytes(data.get(12..16)?.try_into().ok()?) as usize;
    data.get(20..len.checked_add(20)?)
}

fn percent_decode(uri: &str) -> String {
    let bytes = uri.as_bytes();
    let hex = |i: usize| bytes.get(i).and_then(|b| (*b as char).to_digit(16));
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match (bytes[at], hex(at + 1), hex(at + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                at += 3;
            }
            (byte, ..) => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| uri.to_string())
}

pub(super) fn read(data: &[u8]) -> ModelInfo {
    let Some(document) = json_chunk(data).and_then(|json| serde_json::from_slice::<Document>(json).ok()) else { return ModelInfo::default() };
    let skinned = !document.skins.is_empty();
    let textures = document
        .images
        .into_iter()
        .filter_map(|image| image.uri)
        .filter(|uri| !uri.starts_with("data:") && !uri.contains("://"))
        .map(|uri| TextureRef::plain(percent_decode(&uri)))
        .collect();
    ModelInfo { textures, skinned }
}

#[cfg(test)]
pub(super) mod tests {
    use super::read;

    pub(crate) fn glb(json: &str) -> Vec<u8> {
        let mut out = b"glTF\x02\0\0\0".to_vec();
        out.extend((json.len() as u32 + 20).to_le_bytes());
        out.extend((json.len() as u32).to_le_bytes());
        out.extend(b"JSON");
        out.extend(json.as_bytes());
        out
    }

    #[test]
    fn skips_embedded_and_remote_images() {
        let found = read(&glb(r#"{"images":[{"bufferView":1},{"uri":"data:x"},{"uri":"https://x/a.png"},{"uri":"%E9%AB%AA.png"}]}"#)).textures;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].requests, ["髪.png"]);
    }

    #[test]
    fn needs_a_skin_to_count_as_skinned() {
        assert!(read(br#"{"skins":[{"joints":[0]}]}"#).skinned);
        assert!(!read(br#"{"skins":[]}"#).skinned);
        assert!(!read(b"{}").skinned);
    }

    #[test]
    fn truncated_files_do_not_panic() {
        let glb = glb(r#"{"images":[{"uri":"a.png"}]}"#);
        (0..glb.len()).for_each(|len| drop(read(&glb[..len])));
    }
}

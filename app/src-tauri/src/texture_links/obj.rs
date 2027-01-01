use std::sync::LazyLock;

use encoding_rs::{GB18030, SHIFT_JIS};
use regex::bytes::Regex;

use super::TextureRef;

const MAP_KEYS: [&str; 5] = ["bump", "disp", "decal", "refl", "norm"];
const SINGLE_OPTIONS: [&str; 9] = ["-blendu", "-blendv", "-bm", "-boost", "-cc", "-clamp", "-imfchan", "-texres", "-type"];
const VECTOR_OPTIONS: [&str; 3] = ["-o", "-s", "-t"];

static LIBRARY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^[ \t]*mtllib[ \t]+((?-u:[^\r\n#])+)").unwrap());

fn decodings(bytes: &[u8], is_utf8: bool) -> Vec<String> {
    if is_utf8 {
        return vec![String::from_utf8_lossy(bytes).trim().to_string()];
    }
    [GB18030, SHIFT_JIS].map(|e| e.decode_without_bom_handling(bytes).0.trim().to_string()).to_vec()
}

fn split_token(text: &str) -> (&str, &str) {
    let text = text.trim_start();
    let (token, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
    (token, rest.trim_start())
}

fn without_options(value: &str) -> &str {
    let mut rest = value.trim();
    loop {
        let (option, after) = split_token(rest);
        let option = option.to_lowercase();
        let (limit, numeric) = if SINGLE_OPTIONS.contains(&option.as_str()) {
            (1, false)
        } else if option == "-mm" {
            (2, true)
        } else if VECTOR_OPTIONS.contains(&option.as_str()) {
            (3, true)
        } else {
            return rest;
        };
        rest = after;
        for _ in 0..limit {
            let (arg, after) = split_token(rest);
            if after.is_empty() || (numeric && arg.parse::<f32>().is_err()) {
                break;
            }
            rest = after;
        }
    }
}

fn without_bump_multiplier(value: &str) -> String {
    let mut words: Vec<&str> = value.split_whitespace().collect();
    if let Some(at) = words.iter().position(|w| *w == "-bm") {
        words.drain(at..(at + 2).min(words.len()));
    }
    words.join(" ")
}

pub(super) fn library_refs(data: &[u8]) -> Vec<TextureRef> {
    LIBRARY
        .captures_iter(data)
        .map(|found| {
            let name = &found[1];
            let lookups = decodings(name, std::str::from_utf8(name).is_ok());
            TextureRef { requests: lookups[..1].to_vec(), lookups, retries_exts: false }
        })
        .collect()
}

pub(super) fn material_refs(data: &[u8]) -> Vec<TextureRef> {
    let is_utf8 = std::str::from_utf8(data).is_ok();
    let mut refs = Vec::new();
    for line in data.split(|b| *b == b'\n').map(<[u8]>::trim_ascii) {
        let Some(space) = line.iter().position(u8::is_ascii_whitespace) else { continue };
        let key = String::from_utf8_lossy(&line[..space]).to_lowercase();
        if !key.starts_with("map_") && !MAP_KEYS.contains(&key.as_str()) {
            continue;
        }
        let values = decodings(&line[space..], is_utf8);
        let request = if key == "map_bump" { without_bump_multiplier(&values[0]) } else { values[0].clone() };
        let lookups = values.iter().map(|value| without_options(value).to_string()).collect();
        refs.push(TextureRef { requests: vec![request], lookups, retries_exts: false });
    }
    refs
}

#[cfg(test)]
mod tests {
    use super::{library_refs, material_refs, without_options};
    use encoding_rs::SHIFT_JIS;

    #[test]
    fn strips_map_options() {
        assert_eq!(without_options("-o 1 2 -clamp on my tex.png"), "my tex.png");
        assert_eq!(without_options("-s 1 1 1 2.png"), "2.png");
        assert_eq!(without_options("-unknown.png"), "-unknown.png");
        assert_eq!(without_options("-bm"), "");
    }

    #[test]
    fn looks_up_shift_jis_names() {
        let (map, ..) = SHIFT_JIS.encode("map_Kd 髪.png");
        let (library, ..) = SHIFT_JIS.encode("v 0 0 0\r\nmtllib 髪.mtl\r\n");
        assert_eq!(material_refs(&map)[0].lookups[1], "髪.png");
        assert_eq!(library_refs(&library)[0].lookups[1], "髪.mtl");
    }
}

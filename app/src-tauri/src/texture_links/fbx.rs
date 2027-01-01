use super::{ModelInfo, TextureRef, file_name, is_absolute};

const MAGIC: &[u8] = b"Kaydara FBX Binary  \0";
const HEADER_LEN: usize = 27;
const WIDE_VERSION: u32 = 7500;
const SKIN_PROP: &[u8] = b"S\x04\0\0\0Skin";

#[derive(Default)]
struct Names {
    relative: Option<String>,
    absolute: Option<String>,
}

impl Names {
    fn set(&mut self, key: &[u8], value: String) {
        let slot = match key {
            b"RelativeFilename" => &mut self.relative,
            b"FileName" | b"Filename" => &mut self.absolute,
            _ => return,
        };
        if !value.is_empty() {
            slot.get_or_insert(value);
        }
    }

    fn into_ref(self) -> TextureRef {
        let lookups: Vec<String> = [self.relative, self.absolute].into_iter().flatten().map(|n| n.replace('\\', "/")).collect();
        let mut requests = Vec::new();
        for name in &lookups {
            if !is_absolute(name) && !name.split('/').any(|p| p == "..") {
                requests.push(name.clone());
            }
            requests.push(file_name(name).to_string());
        }
        TextureRef { requests, lookups, retries_exts: true }
    }
}

struct Node<'a> {
    name: &'a [u8],
    props: &'a [u8],
    children: (usize, usize),
    end: usize,
}

fn read_node(data: &[u8], at: usize, wide: bool) -> Option<Node<'_>> {
    let size = if wide { 8 } else { 4 };
    let field = |i: usize| -> Option<usize> {
        let bytes = data.get(at + i * size..at + (i + 1) * size)?;
        let value = if wide { u64::from_le_bytes(bytes.try_into().ok()?) } else { u32::from_le_bytes(bytes.try_into().ok()?) as u64 };
        usize::try_from(value).ok()
    };
    let (end, props_len) = (field(0)?, field(2)?);
    let name_at = at + size * 3 + 1;
    let props_at = name_at + *data.get(name_at - 1)? as usize;
    let children_at = props_at.checked_add(props_len)?;
    if end > data.len() || children_at > end {
        return None;
    }
    Some(Node { name: &data[name_at..props_at], props: &data[props_at..children_at], children: (children_at, end), end })
}

fn each_node<'a>(data: &'a [u8], (mut at, end): (usize, usize), wide: bool, mut visit: impl FnMut(Node<'a>)) {
    while at < end {
        let Some(node) = read_node(data, at, wide) else { return };
        at = node.end;
        visit(node);
    }
}

fn string_prop(props: &[u8]) -> Option<String> {
    let rest = props.strip_prefix(b"S")?;
    let len = u32::from_le_bytes(rest.get(..4)?.try_into().ok()?) as usize;
    Some(String::from_utf8_lossy(rest.get(4..len.checked_add(4)?)?).into_owned())
}

fn read_binary(data: &[u8]) -> (Vec<Names>, bool) {
    let mut refs = Vec::new();
    let mut skinned = false;
    let Some(version) = data.get(23..HEADER_LEN).and_then(|b| b.try_into().ok()).map(u32::from_le_bytes) else { return (refs, skinned) };
    let wide = version >= WIDE_VERSION;
    each_node(data, (HEADER_LEN, data.len()), wide, |top| {
        if top.name != b"Objects" {
            return;
        }
        each_node(data, top.children, wide, |object| {
            skinned |= object.name == b"Deformer" && object.props.ends_with(SKIN_PROP);
            if object.name != b"Texture" && object.name != b"Video" {
                return;
            }
            let mut found = Names::default();
            each_node(data, object.children, wide, |child| {
                if let Some(value) = string_prop(child.props) {
                    found.set(child.name, value);
                }
            });
            refs.push(found);
        });
    });
    (refs, skinned)
}

fn read_ascii(data: &[u8]) -> (Vec<Names>, bool) {
    let mut refs = Vec::new();
    let mut skinned = false;
    for line in data.split(|b| *b == b'\n').map(<[u8]>::trim_ascii) {
        skinned |= line.starts_with(b"Deformer:") && line.ends_with(b"\"Skin\" {");
        if (line.starts_with(b"Texture:") || line.starts_with(b"Video:")) && line.ends_with(b"{") {
            refs.push(Names::default());
            continue;
        }
        let Some(colon) = line.iter().position(|b| *b == b':') else { continue };
        let Some(current) = refs.last_mut() else { continue };
        if let Some(value) = line[colon + 1..].split(|b| *b == b'"').nth(1) {
            current.set(&line[..colon], String::from_utf8_lossy(value).into_owned());
        }
    }
    (refs, skinned)
}

pub(super) fn read(data: &[u8]) -> ModelInfo {
    let (names, skinned) = if data.starts_with(MAGIC) { read_binary(data) } else { read_ascii(data) };
    ModelInfo { textures: names.into_iter().map(Names::into_ref).collect(), skinned }
}

#[cfg(test)]
pub(super) mod tests {
    use super::read;
    use crate::texture_links::TextureRef;

    fn refs(data: &[u8]) -> Vec<TextureRef> {
        read(data).textures
    }

    fn node(out: &mut Vec<u8>, wide: bool, name: &str, value: Option<&str>, children: &dyn Fn(&mut Vec<u8>)) {
        let start = out.len();
        let size = if wide { 8 } else { 4 };
        out.resize(start + size * 3, 0);
        out.push(name.len() as u8);
        out.extend(name.as_bytes());
        let props = out.len();
        if let Some(v) = value {
            out.push(b'S');
            out.extend((v.len() as u32).to_le_bytes());
            out.extend(v.as_bytes());
        }
        let props_len = out.len() - props;
        children(out);
        let end = out.len();
        for (i, v) in [end, value.is_some() as usize, props_len].into_iter().enumerate() {
            out[start + i * size..start + (i + 1) * size].copy_from_slice(&(v as u64).to_le_bytes()[..size]);
        }
    }

    pub(crate) fn binary(version: u32, textures: &[&str]) -> Vec<u8> {
        let wide = version >= 7500;
        let mut out = b"Kaydara FBX Binary  \0\x1a\0".to_vec();
        out.extend(version.to_le_bytes());
        node(&mut out, wide, "Creator", Some("test"), &|_| {});
        node(&mut out, wide, "Objects", None, &|out| {
            for texture in textures {
                node(out, wide, "Texture", Some("t"), &|out| {
                    node(out, wide, "FileName", Some(texture), &|_| {});
                    node(out, wide, "RelativeFilename", Some(texture), &|_| {});
                    out.extend(vec![0; if wide { 25 } else { 13 }]);
                });
            }
        });
        out.extend([0; 40]);
        out
    }

    #[test]
    fn only_skin_deformers_count_as_skinned() {
        for (kind, skinned) in [("Skin", true), ("Cluster", false), ("BlendShape", false)] {
            let mut fbx = b"Kaydara FBX Binary  \0\x1a\0".to_vec();
            fbx.extend(7400u32.to_le_bytes());
            node(&mut fbx, false, "Objects", None, &|out| node(out, false, "Deformer", Some(kind), &|_| {}));
            assert_eq!(read(&fbx).skinned, skinned);
            let ascii = format!("Objects:  {{\n\tDeformer: 1, \"Deformer::\", \"{kind}\" {{\n\t}}\n}}\n");
            assert_eq!(read(ascii.as_bytes()).skinned, skinned);
        }
    }

    #[test]
    fn reads_both_header_widths() {
        for version in [7400, 7500] {
            let found = refs(&binary(version, &["tex\\a.png", "D:\\b.png"]));
            assert_eq!(found.len(), 2);
            assert_eq!(found[0].requests, ["tex/a.png", "a.png", "tex/a.png", "a.png"]);
            assert_eq!(found[1].requests, ["b.png", "b.png"]);
        }
    }

    #[test]
    fn reads_ascii_files() {
        let found = refs(b"; FBX\nObjects:  {\n\tTexture: 1, \"Texture::t\", \"\" {\n\t\tFileName: \"C:\\x\\a.png\"\n\t\tRelativeFilename: \"..\\x\\a.png\"\n\t}\n}\n");
        assert_eq!(found[0].lookups, ["../x/a.png", "C:/x/a.png"]);
        assert_eq!(found[0].requests, ["a.png", "a.png"]);
    }

    #[test]
    fn truncated_files_do_not_panic() {
        let fbx = binary(7500, &["a.png"]);
        (0..fbx.len()).for_each(|len| drop(refs(&fbx[..len])));
    }
}

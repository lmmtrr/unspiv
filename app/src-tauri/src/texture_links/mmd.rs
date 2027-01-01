use encoding_rs::{SHIFT_JIS, UTF_8, UTF_16LE};

use super::{ModelInfo, TextureRef};

#[derive(Default)]
struct UsedBones {
    first: Option<usize>,
    several: bool,
}

impl UsedBones {
    fn add(&mut self, bone: usize, weight: f32) {
        if weight > 0.0 {
            self.several |= *self.first.get_or_insert(bone) != bone;
        }
    }
}

struct Cursor<'a> {
    rest: &'a [u8],
}

impl<'a> Cursor<'a> {
    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.rest.split_at_checked(len)?;
        self.rest = rest;
        Some(taken)
    }

    fn skip(&mut self, count: usize, size: usize) -> Option<()> {
        self.take(count.checked_mul(size)?).map(drop)
    }

    fn byte(&mut self) -> Option<usize> {
        self.take(1).map(|b| b[0] as usize)
    }

    fn short(&mut self) -> Option<usize> {
        self.take(2).map(|b| u16::from_le_bytes([b[0], b[1]]) as usize)
    }

    fn int(&mut self) -> Option<usize> {
        self.take(4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
    }

    fn float(&mut self) -> Option<f32> {
        self.take(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn index(&mut self, size: usize) -> Option<usize> {
        self.take(size).map(|b| b.iter().rev().fold(0, |value, byte| value << 8 | *byte as usize))
    }

    fn text(&mut self) -> Option<&'a [u8]> {
        let len = self.int()?;
        self.take(len)
    }
}

fn texture(path: String) -> Option<TextureRef> {
    (!path.is_empty()).then(|| TextureRef::plain(path))
}

fn parse_pmx(data: &[u8]) -> Option<ModelInfo> {
    let mut cursor = Cursor { rest: data.strip_prefix(b"PMX")? };
    cursor.skip(1, 5)?;
    let globals_len = cursor.byte()?;
    let globals = cursor.take(globals_len)?;
    let encoding = if *globals.first()? == 1 { UTF_8 } else { UTF_16LE };
    let (extra_uvs, vertex_index, bone_index) = (*globals.get(1)? as usize, *globals.get(2)? as usize, *globals.get(5)? as usize);
    for _ in 0..4 {
        cursor.text()?;
    }
    let mut used = UsedBones::default();
    for _ in 0..cursor.int()? {
        cursor.skip(1, 32 + extra_uvs * 16)?;
        let kind = cursor.byte()?;
        let mut bones = [0; 4];
        let count = match kind {
            0 => 1,
            1 | 3 => 2,
            2 | 4 => 4,
            _ => return None,
        };
        for bone in &mut bones[..count] {
            *bone = cursor.index(bone_index)?;
        }
        match count {
            1 => used.add(bones[0], 1.0),
            2 => {
                let weight = cursor.float()?;
                used.add(bones[0], weight);
                used.add(bones[1], 1.0 - weight);
            }
            _ => {
                for bone in bones {
                    used.add(bone, cursor.float()?);
                }
            }
        }
        cursor.skip(1, if kind == 3 { 40 } else { 4 })?;
    }
    let indices = cursor.int()?;
    cursor.skip(indices, vertex_index)?;
    let mut refs = Vec::new();
    for _ in 0..cursor.int()? {
        let Some(name) = cursor.text() else { break };
        refs.extend(texture(encoding.decode_without_bom_handling(name).0.into_owned()));
    }
    Some(ModelInfo { textures: refs, skinned: used.several })
}

fn fixed_text(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
    SHIFT_JIS.decode_without_bom_handling(&bytes[..end]).0.into_owned()
}

fn read_pmd_toons(cursor: &mut Cursor) -> Option<Vec<TextureRef>> {
    let bones = cursor.short()?;
    cursor.skip(bones, 39)?;
    for _ in 0..cursor.short()? {
        cursor.skip(1, 4)?;
        let links = cursor.byte()?;
        cursor.skip(1, 6 + links * 2)?;
    }
    let morphs = cursor.short()?;
    for _ in 0..morphs {
        cursor.skip(1, 20)?;
        let offsets = cursor.int()?;
        cursor.skip(1, 1)?;
        cursor.skip(offsets, 16)?;
    }
    let morph_frames = cursor.byte()?;
    cursor.skip(morph_frames, 2)?;
    let bone_frames = cursor.byte()?;
    cursor.skip(bone_frames, 50)?;
    let frame_bones = cursor.int()?;
    cursor.skip(frame_bones, 3)?;
    if cursor.byte()? != 0 {
        cursor.skip(1, 276)?;
        cursor.skip(bones + morphs.saturating_sub(1), 20)?;
        cursor.skip(bone_frames, 50)?;
    }
    Some(cursor.take(1000)?.chunks(100).filter_map(|name| texture(fixed_text(name))).collect())
}

fn parse_pmd(data: &[u8]) -> Option<ModelInfo> {
    let mut cursor = Cursor { rest: data.strip_prefix(b"Pmd")? };
    cursor.skip(1, 280)?;
    let vertices = cursor.int()?;
    let mut used = UsedBones::default();
    for vertex in cursor.take(vertices.checked_mul(38)?)?.chunks_exact(38) {
        let weight = vertex[36] as f32 / 100.0;
        used.add(u16::from_le_bytes([vertex[32], vertex[33]]) as usize, weight);
        used.add(u16::from_le_bytes([vertex[34], vertex[35]]) as usize, 1.0 - weight);
    }
    let indices = cursor.int()?;
    cursor.skip(indices, 2)?;
    let mut refs = Vec::new();
    for _ in 0..cursor.int()? {
        let names = fixed_text(&cursor.take(70)?[50..]);
        refs.extend(names.split('*').filter_map(|name| texture(name.to_string())));
    }
    refs.extend(read_pmd_toons(&mut cursor).unwrap_or_default());
    Some(ModelInfo { textures: refs, skinned: used.several })
}

pub(super) fn read_pmx(data: &[u8]) -> ModelInfo {
    parse_pmx(data).unwrap_or_default()
}

pub(super) fn read_pmd(data: &[u8]) -> ModelInfo {
    parse_pmd(data).unwrap_or_default()
}

#[cfg(test)]
pub(super) mod tests {
    use super::{ModelInfo, read_pmd, read_pmx};
    use encoding_rs::SHIFT_JIS;

    fn text(out: &mut Vec<u8>, value: &str) {
        let bytes: Vec<u8> = value.encode_utf16().flat_map(u16::to_le_bytes).collect();
        out.extend((bytes.len() as u32).to_le_bytes());
        out.extend(bytes);
    }

    pub(crate) fn pmx(textures: &[&str]) -> Vec<u8> {
        pmx_on_bone(textures, 0)
    }

    fn pmx_on_bone(textures: &[&str], bone: u8) -> Vec<u8> {
        let mut out = b"PMX \0\0\0\x40\x08".to_vec();
        out.extend([0, 1, 2, 1, 1, 2, 1, 1]);
        ["名前", "name", "", ""].iter().for_each(|t| text(&mut out, t));
        out.extend(5u32.to_le_bytes());
        for (kind, weights) in [(0u8, 1), (1, 7), (2, 23), (3, 43), (4, 23)] {
            out.extend([0; 48]);
            out.extend([kind, if kind == 0 { bone } else { 0 }]);
            out.extend(vec![0; weights + 4]);
        }
        out.extend(3u32.to_le_bytes());
        out.extend([0; 6]);
        out.extend((textures.len() as u32).to_le_bytes());
        textures.iter().for_each(|t| text(&mut out, t));
        out
    }

    fn fixed(out: &mut Vec<u8>, value: &str, len: usize) {
        let start = out.len();
        out.extend(SHIFT_JIS.encode(value).0.iter());
        out.resize(start + len, 0);
    }

    pub(crate) fn pmd(material: &str, toon: &str) -> Vec<u8> {
        pmd_on_bone(material, toon, 0)
    }

    fn pmd_on_bone(material: &str, toon: &str, bone: u8) -> Vec<u8> {
        let mut out = b"Pmd".to_vec();
        out.extend([0; 280]);
        out.extend(2u32.to_le_bytes());
        out.extend([0; 72]);
        out.extend([bone, 0, 0, 0]);
        out.extend(3u32.to_le_bytes());
        out.extend([0; 6]);
        out.extend(1u32.to_le_bytes());
        out.extend([0; 50]);
        fixed(&mut out, material, 20);
        out.extend(1u16.to_le_bytes());
        out.extend([0; 39]);
        out.extend(1u16.to_le_bytes());
        out.extend([0, 0, 0, 0, 2]);
        out.extend([0; 10]);
        out.extend(2u16.to_le_bytes());
        for _ in 0..2 {
            out.extend([0; 20]);
            out.extend(1u32.to_le_bytes());
            out.extend([0; 17]);
        }
        out.extend([1, 0, 0, 1]);
        out.extend([0; 50]);
        out.extend(1u32.to_le_bytes());
        out.extend([0; 3]);
        out.push(1);
        out.extend([0; 276 + 20 + 20 + 50]);
        (0..10).for_each(|i| fixed(&mut out, if i == 3 { toon } else { "" }, 100));
        out
    }

    fn names(info: ModelInfo) -> Vec<String> {
        info.textures.into_iter().flat_map(|r| r.requests).collect()
    }

    #[test]
    fn reads_textures_after_the_geometry() {
        assert_eq!(names(read_pmx(&pmx(&["tex\\髪.png", "s.sph"]))), ["tex\\髪.png", "s.sph"]);
        assert_eq!(names(read_pmd(&pmd("髪.bmp*s.sph", "my.bmp"))), ["髪.bmp", "s.sph", "my.bmp"]);
    }

    #[test]
    fn models_on_a_single_bone_are_not_skinned() {
        for (bone, skinned) in [(0, false), (1, true)] {
            assert_eq!(read_pmx(&pmx_on_bone(&[], bone)).skinned, skinned);
            assert_eq!(read_pmd(&pmd_on_bone("", "", bone)).skinned, skinned);
        }
    }

    #[test]
    fn truncated_files_do_not_panic() {
        let (pmx, pmd) = (pmx(&["a.png"]), pmd("a.bmp", "b.bmp"));
        (0..pmx.len()).for_each(|len| drop(read_pmx(&pmx[..len])));
        (0..pmd.len()).for_each(|len| drop(read_pmd(&pmd[..len])));
    }
}

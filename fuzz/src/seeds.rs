use std::io::Write;

type Seed = (&'static str, &'static str, Vec<u8>);

pub fn all() -> Vec<Seed> {
    let serialized = serialized_file(17, false);
    vec![
        ("unity_bundle", "stored", bundle(&serialized, 0, false)),
        ("unity_bundle", "lz4", bundle(&serialized, 3, false)),
        ("unity_bundle", "lz4_info_at_end", bundle(&serialized, 3, true)),
        ("unity_bundle", "web_raw", web_raw(&serialized)),
        ("unity_serialized", "v17", serialized),
        ("unity_serialized", "v17_big_endian", serialized_file(17, true)),
        ("unity_serialized", "v22", serialized_file(22, false)),
        ("unreal_pak", "v3", pak_v3()),
        ("unreal_pak", "v8_zlib", pak_v8()),
        ("unreal_pak", "v11", pak_v11()),
        ("unreal_iostore", "stored", utoc()),
        ("unreal_usmap", "v0", usmap(0)),
        ("unreal_usmap", "v4", usmap(4)),
        ("unreal_usmap", "v5", usmap(5)),
    ]
}

fn bundle(node: &[u8], compression: u32, info_at_end: bool) -> Vec<u8> {
    let pack = |data: &[u8]| if compression == 0 { data.to_vec() } else { lz4_flex::block::compress(data) };
    let body = pack(node);
    let mut info = vec![0; 16];
    info.extend(1i32.to_be_bytes());
    info.extend((node.len() as u32).to_be_bytes());
    info.extend((body.len() as u32).to_be_bytes());
    info.extend((compression as u16).to_be_bytes());
    info.extend(1i32.to_be_bytes());
    info.extend(0i64.to_be_bytes());
    info.extend((node.len() as i64).to_be_bytes());
    info.extend(4u32.to_be_bytes());
    info.extend(b"CAB-a\0");
    let packed_info = pack(&info);
    let mut out = b"UnityFS\0".to_vec();
    out.extend(6u32.to_be_bytes());
    out.extend(b"5.x.x\x002019.4.0f1\0");
    let total = out.len() + 20 + packed_info.len() + body.len();
    out.extend((total as i64).to_be_bytes());
    out.extend((packed_info.len() as u32).to_be_bytes());
    out.extend((info.len() as u32).to_be_bytes());
    out.extend((compression | if info_at_end { 0x80 } else { 0 }).to_be_bytes());
    if info_at_end {
        out.extend(body);
        out.extend(packed_info);
    } else {
        out.extend(packed_info);
        out.extend(body);
    }
    out
}

fn web_raw(node: &[u8]) -> Vec<u8> {
    let mut data = 1i32.to_be_bytes().to_vec();
    data.extend(b"CAB-a\0");
    let offset = data.len() + 8;
    data.extend((offset as u32).to_be_bytes());
    data.extend((node.len() as u32).to_be_bytes());
    data.extend(node);
    let mut out = b"UnityRaw\0".to_vec();
    out.extend(3u32.to_be_bytes());
    out.extend(b"3.x.x\x004.7.0f1\0");
    let header = out.len() + 24;
    let size = data.len() as u32;
    for value in [(header + data.len()) as u32, header as u32, 1, 1, size, size] {
        out.extend(value.to_be_bytes());
    }
    out.extend(data);
    out
}

fn serialized_file(version: u32, big_endian: bool) -> Vec<u8> {
    let int = |v: u32| if big_endian { v.to_be_bytes() } else { v.to_le_bytes() };
    let short = |v: u16| if big_endian { v.to_be_bytes() } else { v.to_le_bytes() };
    let long = |v: u64| if big_endian { v.to_be_bytes() } else { v.to_le_bytes() };
    let fields = [
        (0u8, 0u8, "TextAsset", "Base", u32::MAX, 0u32),
        (1, 0, "string", "m_Name", u32::MAX, 0x8000),
        (2, 1, "Array", "Array", u32::MAX, 0x4001),
        (3, 0, "int", "size", 4, 1),
        (3, 0, "char", "data", 1, 1),
        (1, 0, "vector", "m_Values", u32::MAX, 0),
        (2, 1, "Array", "Array", u32::MAX, 0),
        (3, 0, "int", "size", 4, 0),
        (3, 0, "float", "data", 4, 0),
        (1, 0, "PPtr<Object>", "m_Target", 12, 0),
        (2, 0, "int", "m_FileID", 4, 0),
        (2, 0, "SInt64", "m_PathID", 8, 0),
    ];
    let mut strings = Vec::new();
    let mut nodes = Vec::new();
    for (index, (level, is_array, kind, name, size, flag)) in fields.into_iter().enumerate() {
        nodes.extend(short(1));
        nodes.extend([level, is_array]);
        for text in [kind, name] {
            nodes.extend(int(strings.len() as u32));
            strings.extend(text.as_bytes());
            strings.push(0);
        }
        nodes.extend(int(size));
        nodes.extend(int(index as u32));
        nodes.extend(int(flag));
        if version >= 19 {
            nodes.extend(long(0));
        }
    }
    let mut object = int(4).to_vec();
    object.extend(b"name");
    object.extend(int(3));
    for value in [1.0f32, 2.0, 3.0] {
        object.extend(int(value.to_bits()));
    }
    object.extend(int(0));
    object.extend(long(1));
    let mut meta = b"2019.4.0f1\0".to_vec();
    meta.extend(int(19));
    meta.push(1);
    meta.extend(int(1));
    meta.extend(int(49));
    meta.push(0);
    meta.extend(short(u16::MAX));
    meta.extend([7; 16]);
    meta.extend(int(fields.len() as u32));
    meta.extend(int(strings.len() as u32));
    meta.extend(nodes);
    meta.extend(strings);
    if version >= 21 {
        meta.extend(int(0));
    }
    let header = if version >= 22 { 48 } else { 20 };
    meta.extend(int(1));
    while (header + meta.len()) % 4 != 0 {
        meta.push(0);
    }
    meta.extend(long(1));
    if version >= 22 {
        meta.extend(long(0));
    } else {
        meta.extend(int(0));
    }
    meta.extend(int(object.len() as u32));
    meta.extend(int(0));
    meta.extend(int(0));
    meta.extend(int(1));
    meta.push(0);
    meta.extend([0; 16]);
    meta.extend(int(0));
    meta.extend(b"other.assets\0");
    if version >= 20 {
        meta.extend(int(0));
    }
    meta.push(0);
    let data_offset = (header + meta.len()).next_multiple_of(16);
    let total = data_offset + object.len();
    let mut out = Vec::new();
    for value in [meta.len() as u32, total as u32, version, data_offset as u32] {
        out.extend(value.to_be_bytes());
    }
    out.extend([u8::from(big_endian), 0, 0, 0]);
    if version >= 22 {
        out.extend((meta.len() as u32).to_be_bytes());
        out.extend((total as u64).to_be_bytes());
        out.extend((data_offset as u64).to_be_bytes());
        out.extend([0; 8]);
    }
    out.extend(meta);
    out.resize(data_offset, 0);
    out.extend(object);
    out
}

fn fstring(text: &str) -> Vec<u8> {
    let mut out = (text.len() as i32 + 1).to_le_bytes().to_vec();
    out.extend(text.as_bytes());
    out.push(0);
    out
}

fn u64s(values: &[u64]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_le_bytes()).collect()
}

fn u32s(values: &[u32]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_le_bytes()).collect()
}

fn pak_footer(version: u32, offset: usize, size: usize) -> Vec<u8> {
    let mut out = if version >= 7 { vec![0; 17] } else { Vec::new() };
    out.extend(u32s(&[0x5A6F_12E1, version]));
    out.extend(u64s(&[offset as u64, size as u64]));
    out.extend([0; 20]);
    if version >= 8 {
        let mut names = b"Zlib".to_vec();
        names.resize(32 * 5, 0);
        out.extend(names);
    }
    out
}

fn pak_record(compressed: usize, uncompressed: usize, blocks: Option<&[u64]>) -> Vec<u8> {
    let mut out = u64s(&[0, compressed as u64, uncompressed as u64]);
    out.extend(u32::from(blocks.is_some()).to_le_bytes());
    out.extend([0; 20]);
    if let Some(blocks) = blocks {
        out.extend((blocks.len() as u32 / 2).to_le_bytes());
        out.extend(u64s(blocks));
    }
    out.push(0);
    out.extend(65536u32.to_le_bytes());
    out
}

fn pak_with_index(version: u32, record: Vec<u8>, body: &[u8]) -> Vec<u8> {
    let mut out = record.clone();
    out.extend(body);
    let offset = out.len();
    out.extend(fstring("../../../Game/"));
    out.extend(1i32.to_le_bytes());
    out.extend(fstring("A/a.uasset"));
    out.extend(record);
    let size = out.len() - offset;
    out.extend(pak_footer(version, offset, size));
    out
}

fn pak_v3() -> Vec<u8> {
    let body = b"hello pak";
    pak_with_index(3, pak_record(body.len(), body.len(), None), body)
}

fn pak_v8() -> Vec<u8> {
    let body = [7; 300];
    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(&body).unwrap();
    let packed = encoder.finish().unwrap();
    let start = pak_record(0, 0, Some(&[0, 0])).len() as u64;
    let record = pak_record(packed.len(), body.len(), Some(&[start, start + packed.len() as u64]));
    pak_with_index(8, record, &packed)
}

fn pak_v11() -> Vec<u8> {
    let body = b"hello pak";
    let mut out = pak_record(body.len(), body.len(), None);
    out.extend(body);
    let encoded = u32s(&[(1 << 31) | (1 << 30) | (1 << 29), 0, body.len() as u32]);
    let mut directory = 1i32.to_le_bytes().to_vec();
    directory.extend(fstring("/Dir/"));
    directory.extend(1i32.to_le_bytes());
    directory.extend(fstring("e.ubulk"));
    directory.extend(0i32.to_le_bytes());
    let directory_offset = out.len();
    out.extend(&directory);
    let offset = out.len();
    out.extend(fstring("../../../Game/"));
    out.extend(1i32.to_le_bytes());
    out.extend(u64s(&[0]));
    out.extend(u32s(&[0, 1]));
    out.extend(u64s(&[directory_offset as u64, directory.len() as u64]));
    out.extend([0; 20]);
    out.extend((encoded.len() as i32).to_le_bytes());
    out.extend(encoded);
    out.extend(0i32.to_le_bytes());
    let size = out.len() - offset;
    out.extend(pak_footer(11, offset, size));
    out
}

fn utoc() -> Vec<u8> {
    let none = u32::MAX;
    let mut index = fstring("../../../");
    index.extend(2i32.to_le_bytes());
    index.extend(u32s(&[none, 1, none, none, 0, none, none, 0]));
    index.extend(1i32.to_le_bytes());
    index.extend(u32s(&[1, none, 0]));
    index.extend(2i32.to_le_bytes());
    index.extend(fstring("Game"));
    index.extend(fstring("a.ubulk"));
    let mut out = b"-==--==--==--==-".to_vec();
    out.extend([5, 0, 0, 0]);
    out.extend(u32s(&[144, 1, 1, 12, 0, 32, 65536, index.len() as u32, 1]));
    out.extend(u64s(&[7]));
    out.extend([0; 16]);
    out.extend([1 << 3, 0, 0, 0]);
    out.extend(0u32.to_le_bytes());
    out.extend(u64s(&[u64::MAX]));
    out.extend([0; 48]);
    out.extend(u64s(&[42]));
    out.extend([0, 0, 0, 2]);
    out.extend([0, 0, 0, 0, 0, 0, 0, 0, 0, 5]);
    out.extend(u64s(&[5 << 40]));
    out.extend(5u32.to_le_bytes());
    out.extend(index);
    out
}

fn usmap(version: u8) -> Vec<u8> {
    let mut body = 4u32.to_le_bytes().to_vec();
    for name in ["S", "A", "B", "E"] {
        if version >= 2 {
            body.extend((name.len() as u16).to_le_bytes());
        } else {
            body.push(name.len() as u8);
        }
        body.extend(name.as_bytes());
    }
    body.extend(u32s(&[0, 1, 0, u32::MAX]));
    body.extend(3u16.to_le_bytes());
    body.extend(3u16.to_le_bytes());
    for (index, name, kind) in [(0u16, 1i32, 2u8), (1, 2, 10), (2, 3, 0)] {
        body.extend(index.to_le_bytes());
        body.push(1);
        body.extend(name.to_le_bytes());
        body.push(kind);
    }
    let mut out = 0x30C4u16.to_le_bytes().to_vec();
    out.push(version);
    if version >= 1 {
        out.extend(1u32.to_le_bytes());
        if version >= 5 {
            out.extend([5, 0, 4, 0, 2, 0]);
            out.extend(456u32.to_le_bytes());
            out.extend(fstring("++UE5+Release"));
        }
        out.extend(u32s(&[522, 1009, 1]));
        out.extend([9; 16]);
        out.extend(u32s(&[3, 123]));
    }
    out.push(0);
    out.extend(u32s(&[body.len() as u32, body.len() as u32]));
    out.extend(body);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeds_are_valid() {
        for (target, name, data) in all() {
            let valid = match target {
                "unity_bundle" => unityfs::BundleFile::open(data.into()).and_then(|b| b.read_node(0)).is_ok_and(|node| node == serialized_file(17, false)),
                "unity_serialized" => {
                    let file = unityfs::SerializedFile::read(&mut unityfs::Reader::new(data, unityfs::UnityVersion::default()));
                    let mut reader = unityfs::Reader { data: file.data.clone(), pos: 0, endian: file.endian, unity_version: file.unity_version.clone() };
                    let value = file.objects[0].read_typetree(&mut reader, &file.ref_types).unwrap();
                    file.externals.len() == 1 && value.get("m_Name").and_then(|v| v.as_str()) == Some("name")
                }
                "unreal_pak" => unrealfs::pak::PakFile::parse(data, None).and_then(|p| p.read(&p.entries[0])).is_ok_and(|body| !body.is_empty()),
                "unreal_iostore" => {
                    let dir = tempfile::tempdir().unwrap();
                    let path = dir.path().join("a.utoc");
                    std::fs::write(&path, &data).unwrap();
                    std::fs::write(dir.path().join("a.ucas"), &data).unwrap();
                    unrealfs::iostore::IoStore::open(&path).and_then(|s| s.read(s.files[0].chunk)).is_ok_and(|body| body.len() == 5)
                }
                _ => unrealfs::usmap::Mappings::parse(&data).is_ok_and(|m| m.find("S").is_some_and(|s| s.props.len() == 3)),
            };
            assert!(valid, "{target}/{name}");
        }
    }
}

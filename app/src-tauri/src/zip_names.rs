use std::fs::{self, File};
use std::io::{self, Cursor, Read, Seek};
use std::path::Path;
use std::sync::atomic::AtomicBool;

use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{Encoding, UTF_8};
use memmap2::Mmap;
use rayon::prelude::*;
use zip::ZipArchive;
use zip::result::ZipResult;

use crate::seven_zip::entry_path;
use crate::stoppable::Stoppable;

const REGION_HINT_MAX_BYTES: usize = 8;

enum RawName {
    Unicode(String),
    Legacy(Vec<u8>),
}

fn raw_names<R: Read + Seek>(archive: &mut ZipArchive<R>) -> ZipResult<Vec<RawName>> {
    (0..archive.len())
        .map(|i| {
            let entry = archive.by_index_raw(i)?;
            let raw = entry.name_raw();
            let declared = std::str::from_utf8(raw).ok().filter(|text| entry.name().is_ok_and(|name| name == *text));
            Ok(declared.map_or_else(|| RawName::Legacy(raw.to_vec()), |text| RawName::Unicode(text.to_string())))
        })
        .collect()
}

#[cfg(target_os = "windows")]
fn region_hint() -> Option<&'static [u8]> {
    unsafe extern "system" {
        fn GetACP() -> u32;
    }
    match unsafe { GetACP() } {
        932 => Some(b"jp"),
        936 => Some(b"cn"),
        949 => Some(b"kr"),
        950 => Some(b"tw"),
        _ => None,
    }
}

#[cfg(not(target_os = "windows"))]
fn region_hint() -> Option<&'static [u8]> {
    None
}

fn detect(names: &[RawName], region: Option<&[u8]>) -> &'static Encoding {
    let legacy = || names.iter().filter_map(|name| if let RawName::Legacy(raw) = name { Some(raw.as_slice()) } else { None });
    if legacy().all(|raw| std::str::from_utf8(raw).is_ok()) {
        return UTF_8;
    }
    let mut detector = EncodingDetector::new(Iso2022JpDetection::Deny);
    legacy().for_each(|raw| {
        detector.feed(raw, false);
        detector.feed(b"\n", false);
    });
    detector.feed(b"", true);
    let evidence = legacy().flatten().filter(|byte| !byte.is_ascii()).count();
    detector.guess(region.filter(|_| evidence <= REGION_HINT_MAX_BYTES), Utf8Detection::Deny)
}

fn decode(names: Vec<RawName>, region: Option<&[u8]>) -> Vec<String> {
    let encoding = detect(&names, region);
    names
        .into_iter()
        .map(|name| match name {
            RawName::Unicode(text) => text,
            RawName::Legacy(raw) => encoding.decode_without_bom_handling(&raw).0.into_owned(),
        })
        .collect()
}

pub(crate) fn extract_non_ascii(path: &Path, dest: &Path, cancel: &AtomicBool) -> Result<bool, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let data = unsafe { Mmap::map(&file) }.map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(Cursor::new(&data[..])).map_err(|e| e.to_string())?;
    let names = raw_names(&mut archive).map_err(|e| e.to_string())?;
    if names.iter().all(|name| matches!(name, RawName::Unicode(text) if text.is_ascii())) {
        return Ok(false);
    }
    let names = decode(names, region_hint());
    let mut targets = Vec::with_capacity(names.len());
    let mut seen = std::collections::HashSet::with_capacity(names.len());
    let mut has_collision = false;
    for name in &names {
        let target = entry_path(dest, name).map_err(|e| e.to_string())?;
        let key = if cfg!(target_os = "windows") {
            target.to_string_lossy().to_lowercase()
        } else {
            target.to_string_lossy().into_owned()
        };
        if !seen.insert(key) {
            has_collision = true;
        }
        targets.push(target);
    }
    let extract_one = |archive: &mut ZipArchive<Cursor<&[u8]>>, i: usize, name: &str, target: &Path| -> io::Result<()> {
        let entry = archive.by_index(i)?;
        if name.ends_with(['/', '\\']) {
            return fs::create_dir_all(target);
        }
        if entry.is_symlink() {
            return Ok(());
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        io::copy(&mut Stoppable { inner: entry, cancel }, &mut File::create(target)?).map(drop)
    };
    if has_collision {
        for (i, (name, target)) in names.iter().zip(&targets).enumerate() {
            extract_one(&mut archive, i, name, target).map_err(|e| e.to_string())?;
        }
    } else {
        names
            .par_iter()
            .zip(&targets)
            .enumerate()
            .try_for_each_init(
                || archive.clone(),
                |archive, (i, (name, target))| extract_one(archive, i, name, target),
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{RawName, decode, extract_non_ascii};
    use encoding_rs::{EUC_KR, Encoding, GBK, SHIFT_JIS};
    use std::path::Path;

    fn stored_zip(entries: &[(&[u8], &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data) in entries {
            let offset = out.len() as u32;
            let mut fields = vec![20, 0, 0, 0, 0, 0, 0, 0, 0x21, 0];
            fields.extend(crc32fast::hash(data).to_le_bytes());
            fields.extend((data.len() as u32).to_le_bytes());
            fields.extend((data.len() as u32).to_le_bytes());
            fields.extend((name.len() as u16).to_le_bytes());
            fields.extend([0, 0]);
            out.extend(b"PK\x03\x04");
            out.extend(&fields);
            out.extend(*name);
            out.extend(*data);
            central.extend(b"PK\x01\x02\x14\0");
            central.extend(&fields);
            central.extend([0; 10]);
            central.extend(offset.to_le_bytes());
            central.extend(*name);
        }
        let start = out.len() as u32;
        out.extend(&central);
        out.extend(b"PK\x05\x06\0\0\0\0");
        out.extend([(entries.len() as u16).to_le_bytes(); 2].concat());
        out.extend((central.len() as u32).to_le_bytes());
        out.extend(start.to_le_bytes());
        out.extend([0, 0]);
        out
    }

    fn extract(entries: &[(&[u8], &[u8])]) -> (tempfile::TempDir, Result<bool, String>) {
        let dir = tempfile::tempdir().unwrap();
        let zip = dir.path().join("a.zip");
        std::fs::write(&zip, stored_zip(entries)).unwrap();
        let result = extract_non_ascii(&zip, &dir.path().join("out"), &std::sync::atomic::AtomicBool::new(false));
        (dir, result)
    }

    fn round_trip(encoding: &'static Encoding, region: Option<&[u8]>, names: &[&str]) {
        let raw = names.iter().map(|name| RawName::Legacy(encoding.encode(name).0.into_owned())).collect();
        assert_eq!(decode(raw, region), names, "{}", encoding.name());
    }

    #[test]
    fn guesses_the_encoding_from_all_names() {
        round_trip(SHIFT_JIS, Some(b"jp"), &["髪.png", "顔.png"]);
        for region in [None, Some(&b"jp"[..])] {
            round_trip(SHIFT_JIS, region, &["モデル/テクスチャ/髪.png", "モデル/顔.png", "モデル/表情.png", "readme.txt"]);
            round_trip(GBK, region, &["模型/贴图/头发.png", "模型/颜.png", "模型/体.png", "使用说明.txt"]);
            round_trip(EUC_KR, region, &["모델/텍스처/머리.png", "모델/얼굴.png", "모델/몸.png"]);
        }
    }

    #[test]
    fn extracts_names_in_utf8_without_the_flag() {
        let (dir, result) = extract(&[("tex/髪.png".as_bytes(), b"hair"), (b"a.txt", b"x")]);
        assert_eq!(result, Ok(true));
        assert_eq!(std::fs::read(dir.path().join("out/tex/髪.png")).unwrap(), b"hair");
        assert!(dir.path().join("out/a.txt").is_file());
    }

    #[test]
    fn leaves_ascii_archives_to_the_default_extractor() {
        let (dir, result) = extract(&[(b"a.txt", b"x")]);
        assert_eq!(result, Ok(false));
        assert!(!dir.path().join("out").exists());
    }

    #[test]
    fn refuses_to_leave_the_destination() {
        let (dir, result) = extract(&[("../髪.txt".as_bytes(), b"x")]);
        assert!(result.is_err());
        assert!(!Path::new(&dir.path().join("髪.txt")).exists());
    }
}

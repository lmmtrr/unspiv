use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::AtomicBool;

use flate2::read::MultiGzDecoder;
use tar::Archive;

use crate::seven_zip::entry_path;
use crate::stoppable::Stoppable;

const MAX_PATHNAME_BYTES: u64 = 1 << 16;

fn for_each_file(path: &Path, cancel: &AtomicBool, mut visit: impl FnMut(OsString, &str, &mut dyn Read) -> io::Result<()>) -> io::Result<()> {
    let mut archive = Archive::new(MultiGzDecoder::new(BufReader::new(Stoppable { inner: File::open(path)?, cancel })));
    for entry in archive.entries()? {
        let mut entry = entry?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let name = entry.path()?.into_owned();
        let parts: Vec<Component> = name.components().filter(|c| *c != Component::CurDir).collect();
        if let [Component::Normal(guid), Component::Normal(kind)] = parts[..] {
            visit(guid.to_owned(), &kind.to_string_lossy(), &mut entry)?;
        }
    }
    Ok(())
}

fn read_pathname(reader: &mut dyn Read) -> io::Result<String> {
    let mut raw = Vec::new();
    reader.take(MAX_PATHNAME_BYTES).read_to_end(&mut raw)?;
    let text = String::from_utf8_lossy(&raw);
    let line = text.lines().next().unwrap_or_default();
    Ok(line.chars().map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c }).collect())
}

pub(crate) fn names(path: &Path, cancel: &AtomicBool) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    for_each_file(path, cancel, |_, kind, reader| {
        if kind == "pathname" {
            names.push(read_pathname(reader)?);
        }
        Ok(())
    })?;
    Ok(names)
}

pub(crate) fn unpacked_size(path: &Path) -> io::Result<u64> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::End(-4))?;
    let mut size = [0; 4];
    file.read_exact(&mut size)?;
    Ok(u32::from_le_bytes(size).into())
}

pub(crate) fn extract(path: &Path, dest: &Path, cancel: &AtomicBool) -> io::Result<()> {
    let staging = tempfile::tempdir_in(dest)?;
    let mut assets: Vec<(OsString, PathBuf, &str)> = Vec::new();
    let mut names: HashMap<OsString, String> = HashMap::new();
    for_each_file(path, cancel, |guid, kind, reader| {
        match kind {
            "asset" | "asset.meta" => {
                let staged = staging.path().join(assets.len().to_string());
                io::copy(reader, &mut File::create(&staged)?)?;
                assets.push((guid, staged, if kind == "asset" { "" } else { ".meta" }));
            }
            "pathname" => {
                names.insert(guid, read_pathname(reader)?);
            }
            _ => {}
        }
        Ok(())
    })?;
    if assets.iter().all(|(_, _, suffix)| !suffix.is_empty()) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "no assets in the package"));
    }
    for (guid, staged, suffix) in assets {
        let Some(name) = names.get(&guid).filter(|name| !name.is_empty()) else { continue };
        let target = entry_path(dest, &format!("{name}{suffix}")).map_err(io::Error::other)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(staged, target)?;
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{extract, names, unpacked_size};
    use flate2::{Compression, write::GzEncoder};
    use std::path::Path;
    use std::sync::atomic::AtomicBool;

    pub(crate) fn package(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        for (name, data) in files {
            let mut header = tar::Header::new_ustar();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            tar.append_data(&mut header, name, *data).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    fn unpack(files: &[(&str, &[u8])]) -> (tempfile::TempDir, std::io::Result<()>) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.unitypackage"), package(files)).unwrap();
        std::fs::create_dir(dir.path().join("out")).unwrap();
        let result = extract(&dir.path().join("a.unitypackage"), &dir.path().join("out"), &AtomicBool::new(false));
        (dir, result)
    }

    fn listing(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    #[test]
    fn restores_assets_under_their_project_paths() {
        let (dir, result) = unpack(&[
            ("01/asset", b"hair"),
            ("01/asset.meta", b"guid: 01"),
            ("01/pathname", "Assets/tex/髪.png\n00".as_bytes()),
            ("01/preview.png", b"preview"),
            ("02/asset.meta", b"folderAsset: yes"),
            ("02/pathname", b"Assets/tex"),
            ("./03/pathname", b"Assets/a:b?.txt"),
            ("./03/asset", b"text"),
            ("04/asset", b"no name"),
        ]);
        result.unwrap();
        let out = dir.path().join("out");
        assert_eq!(listing(&out), ["Assets"]);
        assert_eq!(listing(&out.join("Assets")), ["a_b_.txt", "tex", "tex.meta"]);
        assert_eq!(listing(&out.join("Assets/tex")), ["髪.png", "髪.png.meta"]);
        assert_eq!(std::fs::read(out.join("Assets/tex/髪.png")).unwrap(), b"hair");
        assert_eq!(std::fs::read(out.join("Assets/a_b_.txt")).unwrap(), b"text");
        let path = dir.path().join("a.unitypackage");
        assert_eq!(names(&path, &AtomicBool::new(false)).unwrap(), ["Assets/tex/髪.png", "Assets/tex", "Assets/a_b_.txt"]);
        assert!(unpacked_size(&path).unwrap() > 0);
    }

    #[test]
    fn refuses_to_leave_the_destination() {
        for name in ["../x.txt", "/x.txt", "Assets\\..\\..\\x.txt"] {
            let (dir, result) = unpack(&[("01/asset", b"x"), ("01/pathname", name.as_bytes())]);
            assert!(result.is_err(), "{name}");
            assert_eq!(listing(dir.path()), ["a.unitypackage", "out"]);
            assert!(listing(&dir.path().join("out")).is_empty());
        }
    }

    #[test]
    fn broken_packages_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.unitypackage");
        let data = package(&[("01/asset", &[7; 4096]), ("01/pathname", b"a.bin")]);
        for broken in [&b""[..], b"not a package", &data[..data.len() / 2]] {
            std::fs::write(&path, broken).unwrap();
            assert!(extract(&path, dir.path(), &AtomicBool::new(false)).is_err());
            assert_eq!(listing(dir.path()), ["a.unitypackage"]);
        }
    }
}

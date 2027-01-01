mod fbx;
mod gltf;
mod mmd;
mod obj;
mod strict;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use memmap2::Mmap;
use rayon::prelude::*;
use unspiv_core::scan::ListedFile;

use crate::binary::media_kind;
use crate::migoto;

const SIDECAR_EXTS: [&str; 3] = ["mtl", "sph", "spa"];
const SWAP_EXTS: [&str; 6] = ["png", "jpg", "jpeg", "webp", "bmp", "tga"];
const OWN_DECODER_EXTS: [&str; 9] = ["tga", "dds", "bmp", "ktx", "ktx2", "basis", "hdr", "sph", "spa"];

pub(crate) struct TextureRef {
    requests: Vec<String>,
    lookups: Vec<String>,
    retries_exts: bool,
}

#[derive(Default)]
struct ModelInfo {
    textures: Vec<TextureRef>,
    skinned: bool,
}

#[derive(Default)]
struct ModelLinks {
    textures: HashMap<String, String>,
    skinned: bool,
}

impl TextureRef {
    fn plain(path: String) -> Self {
        Self { requests: vec![path.clone()], lookups: vec![path], retries_exts: false }
    }
}

fn ext_of(path: &str) -> String {
    Path::new(path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or_default()
}

fn is_absolute(path: &str) -> bool {
    path.starts_with(['/', '\\']) || path.as_bytes().get(1) == Some(&b':')
}

fn with_ext(path: &str, ext: &str) -> String {
    let name_at = path.len() - file_name(path).len();
    let end = path[name_at..].rfind('.').map_or(path.len(), |dot| name_at + dot);
    format!("{}.{ext}", &path[..end])
}

pub(crate) fn normalize(path: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for part in path.replace('\\', "/").to_lowercase().split('/') {
        match part {
            "" | "." if !parts.is_empty() => {}
            ".." if parts.len() > 1 => {
                parts.pop();
            }
            _ => parts.push(part.to_string()),
        }
    }
    parts.join("/")
}

fn map_file(path: &Path) -> Option<Mmap> {
    let file = std::fs::File::open(path).ok()?;
    unsafe { Mmap::map(&file) }.ok()
}

struct FileIndex {
    by_name: HashMap<String, Vec<(String, String)>>,
}

impl FileIndex {
    fn new(files: &[ListedFile]) -> Self {
        let mut by_name: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for file in files {
            let path = file.path.to_string_lossy();
            let is_image = media_kind(&file.path).is_some_and(|k| k.0 == "image" && k.1 != Some("psd"));
            if is_image || SIDECAR_EXTS.contains(&ext_of(&path).as_str()) {
                let key = normalize(&path);
                by_name.entry(file_name(&key).to_string()).or_default().push((key, path.into_owned()));
            }
        }
        Self { by_name }
    }

    fn exact(&self, wanted: &str) -> Option<&str> {
        let wanted = normalize(wanted);
        self.by_name.get(file_name(&wanted))?.iter().find(|(key, _)| *key == wanted).map(|(_, path)| path.as_str())
    }

    fn nearest(&self, wanted: &str) -> Option<&str> {
        let wanted = normalize(wanted);
        let rank = |key: &str| {
            let shared = wanted.split('/').zip(key.split('/')).take_while(|(a, b)| a == b).count();
            (std::cmp::Reverse(shared), key.split('/').count())
        };
        self.by_name.get(file_name(&wanted))?.iter().min_by_key(|(key, _)| rank(key)).map(|(_, path)| path.as_str())
    }

    fn resolve(&self, dir: &str, lookups: &[String]) -> Option<&str> {
        let full = |path: &String| if is_absolute(path) { path.clone() } else { format!("{dir}/{path}") };
        let beside = |path: &String| if is_absolute(path) { format!("{dir}/{}", file_name(path)) } else { format!("{dir}/{path}") };
        let named = || lookups.iter().filter(|path| !file_name(path).is_empty());
        named().find_map(|path| self.exact(&full(path))).or_else(|| named().find_map(|path| self.nearest(&beside(path))))
    }

    fn link(&self, dir: &str, texture: &TextureRef, links: &mut HashMap<String, String>) {
        let mut add = |request: &str, path: &str| {
            links.entry(normalize(&format!("{dir}/{request}"))).or_insert_with(|| path.to_string());
        };
        if let Some(path) = self.resolve(dir, &texture.lookups) {
            texture.requests.iter().for_each(|request| add(request, path));
            return;
        }
        for ext in SWAP_EXTS {
            let lookups: Vec<String> = texture.lookups.iter().map(|path| with_ext(path, ext)).collect();
            let Some(path) = self.resolve(dir, &lookups) else { continue };
            let readable = |request: &str| ext != "tga" && !OWN_DECODER_EXTS.contains(&ext_of(request).as_str());
            let direct: Vec<&String> = texture.requests.iter().filter(|r| readable(r)).collect();
            if direct.is_empty() && !texture.retries_exts {
                continue;
            }
            direct.into_iter().for_each(|request| add(request, path));
            if let Some(first) = texture.requests.first().filter(|_| texture.retries_exts) {
                add(&with_ext(first, ext), path);
            }
            return;
        }
    }
}

fn model_links(path: &Path, index: &FileIndex) -> Option<ModelLinks> {
    let dir = path.parent()?.to_string_lossy();
    let mut links = HashMap::new();
    let info = match ext_of(&path.to_string_lossy()).as_str() {
        "fbx" => fbx::read(&map_file(path)?),
        "gltf" | "glb" | "vrm" => gltf::read(&map_file(path)?),
        "pmx" => mmd::read_pmx(&map_file(path)?),
        "pmd" => mmd::read_pmd(&map_file(path)?),
        "obj" => {
            let libraries = obj::library_refs(&map_file(path)?);
            libraries.iter().for_each(|library| index.link(&dir, library, &mut links));
            let found: HashSet<String> = links.values().cloned().collect();
            let textures = found.iter().filter_map(|library| map_file(Path::new(library))).flat_map(|data| obj::material_refs(&data)).collect();
            ModelInfo { textures, skinned: false }
        }
        _ => return None,
    };
    info.textures.iter().for_each(|texture| index.link(&dir, texture, &mut links));
    Some(ModelLinks { textures: links, skinned: info.skinned })
}

pub(crate) struct TextureLinks {
    by_model: HashMap<PathBuf, ModelLinks>,
    mods: HashSet<PathBuf>,
    used: HashSet<String>,
}

impl TextureLinks {
    pub(crate) fn new(files: &[ListedFile], has_models: bool) -> Self {
        let models: Vec<&ListedFile> = files.iter().filter(|f| media_kind(&f.path).is_some_and(|k| k.0 == "model")).collect();
        let by_model: HashMap<PathBuf, ModelLinks> = if models.is_empty() {
            HashMap::new()
        } else {
            let index = FileIndex::new(files);
            models.par_iter().filter_map(|f| Some((f.path.clone(), model_links(&f.path, &index)?))).collect()
        };
        let mut used = if has_models { strict::used_textures(files) } else { HashSet::new() };
        used.extend(by_model.values().flat_map(|model| model.textures.values()).map(|path| normalize(path)));
        let mod_files: Vec<(PathBuf, HashSet<PathBuf>)> = files.par_iter().filter(|f| ext_of(&f.path.to_string_lossy()) == "ini").filter_map(|f| Some((f.path.clone(), migoto::model_files(&f.path)?))).collect();
        used.extend(mod_files.iter().flat_map(|(_, files)| files).map(|path| normalize(&path.to_string_lossy())));
        let mods = mod_files.into_iter().map(|(path, _)| path).collect();
        Self { by_model, mods, used }
    }

    pub(crate) fn is_mod(&self, path: &Path) -> bool {
        self.mods.contains(path)
    }

    pub(crate) fn is_used(&self, path: &Path) -> bool {
        !self.used.is_empty() && self.used.contains(&normalize(&path.to_string_lossy()))
    }

    pub(crate) fn of_model(&self, path: &Path) -> HashMap<String, String> {
        self.by_model.get(path).map(|model| model.textures.clone()).unwrap_or_default()
    }

    pub(crate) fn is_skinned(&self, path: &Path) -> bool {
        self.by_model.get(path).is_some_and(|model| model.skinned)
    }
}

#[cfg(test)]
mod tests {
    use super::{TextureLinks, fbx, gltf, mmd};
    use std::path::Path;
    use unspiv_core::scan::list_file_entries;

    fn links(model: &str, files: &[(&str, &[u8])]) -> Vec<(String, String)> {
        let dir = tempfile::tempdir().unwrap();
        for (name, data) in files {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, data).unwrap();
        }
        let listed = list_file_entries(dir.path());
        let texture_links = TextureLinks::new(&listed, false);
        let path = &listed.iter().find(|f| f.path.ends_with(Path::new(model))).unwrap().path;
        let root = super::normalize(&dir.path().to_string_lossy());
        let short = |p: &str| super::normalize(p).strip_prefix(&root).unwrap().trim_start_matches('/').to_string();
        let mut out: Vec<(String, String)> = texture_links.of_model(path).iter().map(|(k, v)| (short(k), short(v))).collect();
        out.sort();
        out
    }

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn every_format_finds_images_in_a_sibling_folder() {
        let glb = gltf::tests::glb(r#"{"images":[{"uri":"Body%201.png"}]}"#);
        let pmx = mmd::tests::pmx(&["Body 1.png"]);
        let pmd = mmd::tests::pmd("Body 1.png", "");
        let fbx = fbx::tests::binary(7400, &["C:\\Users\\x\\PNG\\Body 1.png"]);
        let cases: [(&str, &[u8]); 6] = [
            ("m/a.fbx", &fbx),
            ("m/a.gltf", br#"{"images":[{"uri":"Body%201.png"},{"uri":"data:image/png;base64,AA"}]}"#),
            ("m/a.glb", &glb),
            ("m/a.vrm", &glb),
            ("m/a.pmx", &pmx),
            ("m/a.pmd", &pmd),
        ];
        for (name, data) in cases {
            let found = links(name, &[(name, data), ("png/body 1.png", b"x"), ("png/other.png", b"x")]);
            assert_eq!(found, pairs(&[("m/body 1.png", "png/body 1.png")]), "{name}");
        }
    }

    #[test]
    fn obj_follows_its_material_library() {
        let found = links(
            "m/a.obj",
            &[
                ("m/a.obj", b"# x\nmtllib C:\\work\\a.mtl\nv 0 0 0\n"),
                ("lib/a.mtl", b"newmtl m\nmap_Kd -s 1 1 1 tex\\my body.png\r\nmap_Bump -bm 0.5 n.png\n"),
                ("tex/my body.png", b"x"),
                ("tex/n.png", b"x"),
                ("tex/other.png", b"x"),
            ],
        );
        assert_eq!(
            found,
            pairs(&[("m/-s 1 1 1 tex/my body.png", "tex/my body.png"), ("m/c:/work/a.mtl", "lib/a.mtl"), ("m/n.png", "tex/n.png")])
        );
    }

    #[test]
    fn prefers_the_written_path_then_the_nearest_image() {
        let fbx = fbx::tests::binary(7400, &["..\\tex\\a.png", "C:\\b.png"]);
        let images = ["tex/a.png", "m/a.png", "m/sub/a.png", "far/b.png", "m/sub/b.png"].map(|n| (n, &b"x"[..]));
        let files: Vec<(&str, &[u8])> = std::iter::once(("m/a.fbx", &fbx[..])).chain(images).collect();
        assert_eq!(links("m/a.fbx", &files), pairs(&[("m/a.png", "tex/a.png"), ("m/b.png", "m/sub/b.png")]));
    }

    #[test]
    fn other_extensions_are_used_only_when_the_loader_can_read_them() {
        let psd = mmd::tests::pmx(&["a.psd"]);
        let tga = mmd::tests::pmx(&["a.tga"]);
        let fbx = fbx::tests::binary(7400, &["a.tga"]);
        let png: (&str, &[u8]) = ("a.png", b"x");
        assert_eq!(links("m.pmx", &[("m.pmx", &psd), png]), pairs(&[("a.psd", "a.png")]));
        assert_eq!(links("m.pmx", &[("m.pmx", &psd), ("a.psd", b"x"), png]), pairs(&[("a.psd", "a.png")]));
        assert_eq!(links("m.pmx", &[("m.pmx", &tga), png]), pairs(&[]));
        assert_eq!(links("m.fbx", &[("m.fbx", &fbx), png]), pairs(&[("a.png", "a.png")]));
    }
}

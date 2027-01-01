use unspiv_core::Listing;
use unspiv_core::scan::ListedFile;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::ipc::Response;
use tauri::AppHandle;

use crate::error::CommandError;
use crate::run_blocking;
use crate::storage::{ensure_readable, is_readable};
use crate::texture_links::TextureLinks;

const READ_MAX: u64 = 1 << 20;

#[derive(serde::Serialize)]
pub(crate) struct PackageEntry {
    path: String,
    name: String,
}

#[derive(serde::Serialize)]
pub(crate) struct BinaryFile {
    path: String,
    size: u64,
    pub(crate) media: Option<&'static str>,
    container: Option<&'static str>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    textures: HashMap<String, String>,
    skinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    package: Option<PackageEntry>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    packed: bool,
}

impl BinaryFile {
    pub(crate) fn packed(self) -> Self {
        BinaryFile { packed: true, ..self }
    }
}

pub(crate) fn media_kind(path: &Path) -> Option<(&'static str, Option<&'static str>)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" | "apng" | "jpg" | "jpeg" | "jfif" | "webp" | "gif" | "bmp" | "avif" | "ico" | "svg" => Some(("image", None)),
        "dds" => Some(("image", Some("dds"))),
        "tga" => Some(("image", Some("tga"))),
        "tif" | "tiff" => Some(("image", Some("tiff"))),
        "psd" | "psb" => Some(("image", Some("psd"))),
        "ttf" | "otf" | "woff" | "woff2" | "ttc" => Some(("font", None)),
        "mp4" | "m4v" | "webm" | "mov" | "mkv" | "ogv" => Some(("video", None)),
        "mp3" | "wav" | "ogg" | "oga" | "opus" | "m4a" | "aac" | "flac" => Some(("audio", None)),
        "txt" | "log" | "md" | "csv" | "tsv" | "ini" | "json" | "xml" | "yaml" | "yml" | "toml" | "html" | "htm" => Some(("text", None)),
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "inl" | "cs" | "java" | "kt" | "kts" | "swift" | "go" | "rs" | "py" | "pyw" | "rb" | "php" | "pl" | "lua" | "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "vue" | "svelte" | "css" | "scss" | "sass" | "less" | "sh" | "bash" | "zsh" | "ps1" | "psm1" | "bat" | "cmd" | "sql" | "dart" | "scala" | "groovy" | "gradle" | "m" | "mm" | "glsl" | "vert" | "frag" | "hlsl" | "fx" | "shader" | "cginc" | "compute" | "usf" | "ush" | "gd" | "cfg" | "conf" | "properties" | "plist" | "csproj" | "vcxproj" | "props" | "targets" | "sln" | "diff" | "patch" | "rst" | "tex" => Some(("text", None)),
        "glb" | "gltf" | "vrm" | "obj" | "stl" | "fbx" | "pmx" | "pmd" => Some(("model", None)),
        "acb" | "awb" => Some(("audio", Some("acb"))),
        "adx" => Some(("audio", Some("adx"))),
        "hca" => Some(("audio", Some("hca"))),
        "wem" => Some(("audio", Some("wem"))),
        "usm" => Some(("video", Some("usm"))),
        "bk2" => Some(("video", Some("bk2"))),
        _ => None,
    }
}

pub(crate) fn dropped_files(app: &AppHandle, paths: &[String]) -> Vec<ListedFile> {
    paths
        .iter()
        .filter(|path| is_readable(app, path))
        .filter_map(|path| {
            let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
            Some(ListedFile { path: path.into(), size: meta.len(), mtime: 0 })
        })
        .collect()
}

fn file_kind(f: &ListedFile, links: &TextureLinks) -> Option<(&'static str, Option<&'static str>)> {
    if links.is_mod(&f.path) { Some(("model", None)) } else { media_kind(&f.path) }
}

pub(crate) fn binary_file(f: &ListedFile, links: &TextureLinks) -> BinaryFile {
    let kind = file_kind(f, links);
    BinaryFile { path: f.path.to_string_lossy().into_owned(), size: f.size, media: kind.map(|k| k.0), container: kind.and_then(|k| k.1), textures: links.of_model(&f.path), skinned: links.is_skinned(&f.path), package: None, packed: false }
}

pub(crate) fn cri_file(f: &ListedFile, ext: &str) -> Option<BinaryFile> {
    let (media, container) = media_kind(&Path::new("cri").with_extension(ext))?;
    Some(BinaryFile { path: f.path.to_string_lossy().into_owned(), size: f.size, media: Some(media), container, textures: HashMap::new(), skinned: false, package: None, packed: false })
}

pub(crate) fn packaged_file(package: &Path, name: String) -> BinaryFile {
    let path = package.join(&name);
    let kind = media_kind(&path);
    BinaryFile {
        path: path.to_string_lossy().into_owned(),
        size: 0,
        media: kind.map(|k| k.0),
        container: kind.and_then(|k| k.1),
        textures: HashMap::new(),
        skinned: false,
        package: Some(PackageEntry { path: package.to_string_lossy().into_owned(), name }),
        packed: false,
    }
}

pub(crate) fn is_media(path: &Path) -> bool {
    media_kind(path).is_some()
}

pub(crate) fn list_dirs(app: &AppHandle, paths: &[String], listing: &Listing) -> Vec<ListedFile> {
    paths.iter().map(Path::new).filter(|p| p.is_dir() && is_readable(app, p)).flat_map(|p| listing.files(p)).collect()
}

fn has_ext(path: &Path, ext: &str) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case(ext))
}

pub(crate) fn media_files(files: &[ListedFile], links: &TextureLinks, skip_text: bool) -> Vec<BinaryFile> {
    let cue_sheets: HashSet<PathBuf> = files.iter().filter(|f| has_ext(&f.path, "acb")).map(|f| f.path.with_extension("")).collect();
    files
        .iter()
        .filter(|f| file_kind(f, links).is_some_and(|(media, container)| !(skip_text && media == "text" && container.is_none())))
        .filter(|f| !links.is_used(&f.path))
        .filter(|f| !(has_ext(&f.path, "awb") && cue_sheets.contains(&f.path.with_extension(""))))
        .map(|f| binary_file(f, links))
        .collect()
}

#[tauri::command]
pub async fn prepare_packed_file(app: AppHandle, path: String) -> Result<(), CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        Ok(unrealfs::lazy::ensure(Path::new(&path))?)
    })
    .await
}

#[tauri::command]
pub async fn export_source_file(app: AppHandle, path: String, dir: String) -> Result<String, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        Ok(copy_unique(Path::new(&path), Path::new(&dir))?)
    })
    .await
}

fn copy_unique(source: &Path, dir: &Path) -> Result<String, String> {
    unrealfs::lazy::ensure(source)?;
    let name = source.file_name().ok_or("the file has no name")?.to_string_lossy();
    let target = unityfs::export::reserve_unique_file(dir, &name).map_err(|e| e.to_string())?;
    if let Err(e) = std::fs::copy(source, &target) {
        let _ = std::fs::remove_file(&target);
        return Err(format!("{}: {e}", source.display()));
    }
    Ok(target.file_name().unwrap_or_default().to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn binary_read(app: AppHandle, path: String, offset: u64, len: u64) -> Result<Response, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        let mut file = std::fs::File::open(Path::new(&path)).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        file.take(len.min(READ_MAX)).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        Ok(Response::new(buf))
    })
    .await
}

#[tauri::command]
pub async fn motion_files(app: AppHandle, path: String) -> Result<Vec<String>, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        let model = Path::new(&path);
        let model_ext = model.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).unwrap_or_default();
        let wanted = match model_ext.as_str() {
            "pmx" | "pmd" => "vmd",
            "vrm" => "vrma",
            _ => return Ok(Vec::new()),
        };
        let Some(dir) = model.parent() else { return Ok(Vec::new()) };
        let mut files: Vec<String> = std::fs::read_dir(dir)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case(wanted)))
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        files.sort();
        Ok(files)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::texture_links::TextureLinks;
    use unspiv_core::scan::list_file_entries;

    #[test]
    fn a_copied_source_never_replaces_an_existing_file() {
        let root = std::env::temp_dir().join(format!("unspiv-copy-unique-{}", std::process::id()));
        let out = root.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let source = root.join("movie.bk2");
        std::fs::write(&source, b"first").unwrap();
        let first = copy_unique(&source, &out).unwrap();
        std::fs::write(&source, b"second").unwrap();
        let second = copy_unique(&source, &out).unwrap();
        assert_eq!(first, "movie.bk2");
        assert_ne!(first, second);
        assert_eq!(std::fs::read(out.join(first)).unwrap(), b"first");
        assert_eq!(std::fs::read(out.join(second)).unwrap(), b"second");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn mask_images_of_atlas_pages_count_as_used() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        std::fs::write(d.join("hero.atlas"), "page.png\nsize: 64,64\nregion\n  xy: 0, 0\n\npage2.png\nsize: 64,64\n").unwrap();
        for name in ["page.png", "page2.png", "Page_alpha.png", "page2_alpha.png", "hero-mask.webp", "other_alpha.png", "page_alphabet.png"] {
            std::fs::write(d.join(name), b"x").unwrap();
        }
        let files = list_file_entries(d);
        let mut left: Vec<String> = media_files(&files, &TextureLinks::new(&files, true), true)
            .into_iter()
            .map(|f| std::path::Path::new(&f.path).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["other_alpha.png", "page_alphabet.png"]);
    }

    #[test]
    fn awb_is_listed_only_without_its_acb() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["voice.acb", "voice.awb", "music.awb"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        let files = list_file_entries(dir.path());
        let mut names: Vec<String> = media_files(&files, &TextureLinks::new(&files, true), true)
            .into_iter()
            .map(|f| std::path::Path::new(&f.path).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["music.awb", "voice.acb"]);
    }

    #[test]
    fn media_besides_models_skips_textures_and_plain_text() {
        let dir = std::env::temp_dir().join(format!("unspiv-media-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("live2d/tex")).unwrap();
        std::fs::write(dir.join("char.atlas"), "char.png\nsize: 64,64\nregion\n  xy: 0, 0\n").unwrap();
        std::fs::write(dir.join("live2d/a.model3.json"), r#"{"FileReferences":{"Textures":["tex/../tex/T.png"]}}"#).unwrap();
        std::fs::write(dir.join("ui.atlas.txt"), "ui.png\nsize:64,64\n").unwrap();
        for name in ["char.png", "live2d/tex/t.png", "bg.png", "voice.wav", "notes.txt", "clip.usm", "movie.bk2", "ui.png"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let files = list_file_entries(&dir);
        let names = |besides: bool| {
            let mut v: Vec<String> = media_files(&files, &TextureLinks::new(&files, besides), besides)
                .into_iter()
                .map(|f| std::path::Path::new(&f.path).strip_prefix(&dir).unwrap().to_string_lossy().replace('\\', "/"))
                .collect();
            v.sort();
            v
        };
        let (besides, all) = (names(true), names(false));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(besides, ["bg.png", "clip.usm", "movie.bk2", "voice.wav"]);
        assert_eq!(all, ["bg.png", "char.png", "clip.usm", "live2d/a.model3.json", "live2d/tex/t.png", "movie.bk2", "notes.txt", "ui.atlas.txt", "ui.png", "voice.wav"]);
    }
}

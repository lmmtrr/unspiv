use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::SystemTime;

use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager};
use unspiv_core::catalog::natural_cmp;
use unspiv_core::scan::list_file_entries;

use crate::binary::media_kind;
use crate::error::CommandError;
use crate::run_blocking;
use crate::storage::{allow_asset_paths, ensure_readable, is_readable};
use crate::texture_links::TextureLinks;
use crate::unitypackage;
use crate::unity_yaml::{ANIMATION_CLIP, GAME_OBJECT, MATERIAL, MESH_FILTER, MESH_RENDERER, Node, Object, RECT_TRANSFORM, SKINNED_MESH_RENDERER, TRANSFORM, objects, parse};

const MAX_TEXT_BYTES: u64 = 64 << 20;
const PROJECT_ROOTS: [&str; 2] = ["assets", "packages"];
const DEFAULT_TEXTURE_SIZE: u32 = 2048;
const PACKAGE_SEARCH_LEVELS: usize = 3;
const BLEND_SHAPE: &str = "blendShape.";
const ACTIVE: &str = "m_IsActive";

#[derive(Serialize, Debug)]
struct TextureRef {
    path: String,
    scale: [f32; 2],
    offset: [f32; 2],
    srgb: bool,
    max_size: u32,
    size: Option<u32>,
}

#[derive(Serialize, Debug)]
struct Material {
    name: String,
    shader: String,
    render_queue: i32,
    keywords: Vec<String>,
    floats: HashMap<String, f32>,
    colors: HashMap<String, [f32; 4]>,
    textures: HashMap<String, TextureRef>,
}

#[derive(Serialize, Debug)]
struct Renderer {
    path: String,
    active: bool,
    weights: Vec<f32>,
    materials: Vec<Option<usize>>,
}

#[derive(Serialize, Debug, PartialEq, Eq, Hash)]
struct ClipTarget {
    kind: CurveKind,
    path: String,
    name: String,
}

#[derive(Serialize, Debug)]
struct ClipRef {
    name: String,
    path: String,
    targets: Vec<ClipTarget>,
}

#[derive(Serialize, Debug)]
pub struct UnityModel {
    materials: Vec<Material>,
    renderers: Vec<Renderer>,
    clips: Vec<ClipRef>,
}

#[derive(Serialize, Debug)]
pub struct NamedMaterials {
    materials: Vec<Material>,
    named: HashMap<String, usize>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Key {
    time: f32,
    value: Vec<f32>,
    incoming: Vec<Option<f32>>,
    outgoing: Vec<Option<f32>>,
}

#[derive(Serialize, Debug, PartialEq, Eq, Hash, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum CurveKind {
    Morph,
    Active,
    Rotation,
    Euler,
    Position,
}

#[derive(Serialize, Debug, PartialEq)]
struct Curve {
    kind: CurveKind,
    path: String,
    name: String,
    order: i32,
    keys: Vec<Key>,
}

#[derive(Serialize, Debug)]
pub struct UnityClip {
    curves: Vec<Curve>,
}

fn with_meta(path: &Path) -> PathBuf {
    let mut name = OsString::from(path);
    name.push(".meta");
    name.into()
}

fn read_text(path: &Path) -> Option<String> {
    if fs::metadata(path).ok()?.len() > MAX_TEXT_BYTES {
        return None;
    }
    fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).replace("\r\n", "\n"))
}

fn guid_of(meta: &str) -> Option<String> {
    meta.lines().find_map(|line| line.strip_prefix("guid:")).map(|guid| guid.trim().to_string())
}

fn ext_of(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn stem_of(path: &Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

fn project_root(model: &Path, allowed: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    let readable: Vec<&Path> = model.ancestors().skip(1).take_while(|dir| allowed(dir)).collect();
    let is_root = |dir: &&&Path| dir.file_name().is_some_and(|name| PROJECT_ROOTS.contains(&name.to_string_lossy().to_lowercase().as_str()));
    if let Some(root) = readable.iter().find(is_root) {
        return Some(root.to_path_buf());
    }
    let linked = readable.iter().take_while(|dir| with_meta(dir).is_file()).count();
    readable.get(linked.min(readable.len().checked_sub(1)?)).map(|dir| dir.to_path_buf())
}

fn packages_in(dir: &Path, depth: usize) -> Vec<PathBuf> {
    let entries: Vec<PathBuf> = fs::read_dir(dir).into_iter().flatten().filter_map(Result::ok).map(|entry| entry.path()).collect();
    let (dirs, files): (Vec<PathBuf>, Vec<PathBuf>) = entries.into_iter().partition(|path| path.is_dir());
    let mut found: Vec<PathBuf> = files.into_iter().filter(|path| ext_of(path) == "unitypackage").collect();
    found.sort_by(|a, b| natural_cmp(&b.to_string_lossy(), &a.to_string_lossy()));
    if depth > 0 {
        found.extend(dirs.iter().flat_map(|dir| packages_in(dir, depth - 1)));
    }
    found
}

fn nearby_packages(model: &Path, allowed: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let dirs = model.ancestors().skip(1).take(PACKAGE_SEARCH_LEVELS).take_while(|dir| allowed(dir));
    dirs.flat_map(|dir| packages_in(dir, 1)).filter(|path| seen.insert(path.clone())).collect()
}

type PackageKey = (PathBuf, Option<SystemTime>);

struct Package {
    names: Vec<String>,
    extracted: Option<PathBuf>,
}

impl Package {
    fn read(path: &Path, cancel: &AtomicBool) -> Self {
        Self { names: unitypackage::names(path, cancel).unwrap_or_default(), extracted: None }
    }

    fn open(&mut self, path: &Path, base: &Path) -> Result<PathBuf, String> {
        if let Some(dir) = self.extracted.clone().filter(|dir| dir.is_dir()) {
            return Ok(dir);
        }
        fs::create_dir_all(base).map_err(|e| e.to_string())?;
        let staging = tempfile::tempdir_in(base).map_err(|e| e.to_string())?;
        unitypackage::extract(path, staging.path(), &AtomicBool::new(false)).map_err(|e| e.to_string())?;
        Ok(self.extracted.insert(staging.keep()).clone())
    }
}

fn package_key(path: &Path) -> PackageKey {
    (path.to_path_buf(), fs::metadata(path).and_then(|meta| meta.modified()).ok())
}

fn is_packaged_model(name: &str) -> bool {
    let path = Path::new(name);
    path.components().all(|part| matches!(part, Component::Normal(_))) && media_kind(path).is_some_and(|(media, _)| media == "model")
}

#[derive(Default)]
pub struct PackageCache(Mutex<HashMap<PackageKey, Package>>);

impl PackageCache {
    fn packages(&self) -> MutexGuard<'_, HashMap<PackageKey, Package>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn models(&self, paths: &[PathBuf], cancel: &AtomicBool) -> Vec<(PathBuf, String)> {
        let keys: Vec<PackageKey> = paths.iter().map(|path| package_key(path)).collect();
        let unread: Vec<PackageKey> = {
            let cache = self.packages();
            keys.iter().filter(|key| !cache.contains_key(key)).cloned().collect()
        };
        let read: Vec<(PackageKey, Package)> = unread.into_par_iter().map(|key| (key.clone(), Package::read(&key.0, cancel))).collect();
        if cancel.load(Ordering::Relaxed) {
            return Vec::new();
        }
        let mut cache = self.packages();
        for (key, package) in read {
            cache.entry(key).or_insert(package);
        }
        let names = |key: &PackageKey| cache.get(key).map(|package| package.names.clone()).unwrap_or_default();
        keys.iter().flat_map(|key| names(key).into_iter().filter(|name| is_packaged_model(name)).map(|name| (key.0.clone(), name))).collect()
    }

    fn open_model(&self, path: &Path, name: &str, base: &Path) -> Result<(PathBuf, PathBuf), String> {
        let mut cache = self.packages();
        let package = cache.entry(package_key(path)).or_insert_with(|| Package::read(path, &AtomicBool::new(false)));
        if !is_packaged_model(name) || !package.names.iter().any(|known| known == name) {
            return Err(format!("{name} is not in {}", path.display()));
        }
        let dir = package.open(path, base)?;
        Ok((dir.join(name), dir))
    }

    fn locate(&self, model: &Path, packages: Vec<PathBuf>, base: &Path) -> Result<Option<(PathBuf, PathBuf)>, String> {
        let Some(wanted) = model.file_name().map(|name| name.to_string_lossy().to_lowercase()) else { return Ok(None) };
        let mut cache = self.packages();
        for path in packages {
            let package = cache.entry(package_key(&path)).or_insert_with(|| Package::read(&path, &AtomicBool::new(false)));
            let same_name = package.names.iter().filter(|name| name.rsplit('/').next().is_some_and(|file| file.to_lowercase() == wanted));
            let Some(inner) = same_name.min_by_key(|name| name.len()).cloned() else { continue };
            let dir = package.open(&path, base)?;
            let found = dir.join(inner);
            if with_meta(&found).is_file() {
                return Ok(Some((found, dir)));
            }
        }
        Ok(None)
    }
}

struct Project {
    files: Vec<PathBuf>,
    by_guid: HashMap<String, PathBuf>,
}

impl Project {
    fn open(root: &Path) -> Self {
        let files: Vec<PathBuf> = list_file_entries(root).into_iter().map(|f| f.path).collect();
        let by_guid = files
            .par_iter()
            .filter(|path| ext_of(path) == "meta")
            .filter_map(|meta| Some((guid_of(&read_text(meta)?)?, meta.with_extension(""))))
            .collect();
        Self { files, by_guid }
    }

    fn with_ext(&self, ext: &str) -> Vec<&PathBuf> {
        self.files.iter().filter(|path| ext_of(path) == ext).collect()
    }

    fn find(&self, reference: &Node) -> Option<&PathBuf> {
        self.by_guid.get(reference.get("guid").text())
    }
}

fn texture_import(texture: &Path) -> (bool, u32) {
    let meta = read_text(&with_meta(texture)).and_then(|text| parse(&text)).unwrap_or(Node::Text(String::new()));
    let importer = meta.get("TextureImporter");
    let platforms = importer.get("platformSettings").list();
    let named = |name: &str| platforms.iter().find(|platform| platform.get("buildTarget").text() == name);
    let platform = named("Standalone").filter(|platform| platform.get("overridden").text() == "1").or_else(|| named("DefaultTexturePlatform")).unwrap_or(importer);
    let max_size = platform.get("maxTextureSize").number().filter(|size| *size >= 1.0).map_or(DEFAULT_TEXTURE_SIZE, |size| size as u32);
    (importer.at(&["mipmaps", "sRGBTexture"]).text() != "0", max_size)
}

fn read_material(path: &Path, project: &Project) -> Option<Material> {
    let found = objects(&read_text(path)?, &[MATERIAL]);
    let body = &found.first()?.body;
    let saved = body.get("m_SavedProperties");
    let shader = body.get("m_Shader");
    let textures = saved
        .get("m_TexEnvs")
        .entries()
        .into_iter()
        .filter_map(|(name, env)| {
            let path = project.find(env.get("m_Texture")).filter(|path| path.is_file())?;
            let (srgb, max_size) = texture_import(path);
            let texture = TextureRef {
                path: path.to_string_lossy().into_owned(),
                scale: env.get("m_Scale").numbers(["x", "y"], 1.0),
                offset: env.get("m_Offset").numbers(["x", "y"], 0.0),
                srgb,
                max_size,
                size: image::image_dimensions(path).ok().map(|(width, height)| width.max(height)),
            };
            Some((name.to_string(), texture))
        })
        .collect();
    let mut keywords: Vec<String> = body.get("m_ShaderKeywords").text().split_whitespace().map(String::from).collect();
    keywords.extend(body.get("m_ValidKeywords").list().iter().map(|keyword| keyword.text().to_string()));
    let numbers = ["m_Floats", "m_Ints"].into_iter().flat_map(|key| saved.get(key).entries());
    Some(Material {
        name: stem_of(path),
        shader: project.find(shader).map_or_else(|| shader.get("guid").text().to_string(), |path| stem_of(path)),
        render_queue: body.get("m_CustomRenderQueue").number().map_or(-1, |queue| queue as i32),
        keywords,
        floats: numbers.filter_map(|(name, value)| Some((name.to_string(), value.number()?))).collect(),
        colors: saved.get("m_Colors").entries().into_iter().map(|(name, value)| (name.to_string(), value.numbers(["r", "g", "b", "a"], 0.0))).collect(),
        textures,
    })
}

struct PrefabRenderer {
    path: String,
    active: bool,
    weights: Vec<f32>,
    materials: Vec<String>,
}

fn prefab_renderers(text: &str, model_guid: &str) -> Vec<PrefabRenderer> {
    let found = objects(text, &[GAME_OBJECT, TRANSFORM, RECT_TRANSFORM, MESH_RENDERER, MESH_FILTER, SKINNED_MESH_RENDERER]);
    let by_id: HashMap<&str, &Object> = found.iter().map(|object| (object.id.as_str(), object)).collect();
    let owner = |object: &Object| object.body.at(&["m_GameObject", "fileID"]).text().to_string();
    let of_class = |classes: &'static [u32]| found.iter().filter(move |object| classes.contains(&object.class));
    let transforms: HashMap<String, &Object> = of_class(&[TRANSFORM, RECT_TRANSFORM]).map(|object| (owner(object), object)).collect();
    let meshes: HashMap<String, &Node> = of_class(&[MESH_FILTER]).map(|object| (owner(object), object.body.get("m_Mesh"))).collect();
    let place = |game_object: &str| {
        let mut names = Vec::new();
        let mut active = true;
        let mut visited = HashSet::new();
        let mut next = transforms.get(game_object).copied();
        while let Some(transform) = next.filter(|transform| visited.insert(transform.id.as_str())) {
            if let Some(object) = by_id.get(transform.body.at(&["m_GameObject", "fileID"]).text()) {
                names.push(object.body.get("m_Name").text());
                active &= object.body.get(ACTIVE).text() != "0";
            }
            next = by_id.get(transform.body.at(&["m_Father", "fileID"]).text()).copied();
        }
        names.pop();
        names.reverse();
        (names.join("/"), active)
    };
    of_class(&[MESH_RENDERER, SKINNED_MESH_RENDERER])
        .filter_map(|renderer| {
            let game_object = owner(renderer);
            let mesh = if renderer.class == SKINNED_MESH_RENDERER { renderer.body.get("m_Mesh") } else { meshes.get(&game_object).copied()? };
            if mesh.get("guid").text() != model_guid {
                return None;
            }
            let (path, active) = place(&game_object);
            Some(PrefabRenderer {
                path,
                active: active && renderer.body.get("m_Enabled").text() != "0",
                weights: renderer.body.get("m_BlendShapeWeights").list().iter().map(|weight| weight.number().unwrap_or(0.0)).collect(),
                materials: renderer.body.get("m_Materials").list().iter().map(|material| material.get("guid").text().to_string()).collect(),
            })
        })
        .collect()
}

fn best_prefab(project: &Project, model: &Path, guid: &str) -> Vec<PrefabRenderer> {
    let stem = stem_of(model).to_lowercase();
    project
        .with_ext("prefab")
        .into_par_iter()
        .filter_map(|path| {
            let text = read_text(path).filter(|text| text.contains(guid))?;
            let renderers = prefab_renderers(&text, guid);
            let name = stem_of(path).to_lowercase();
            (!renderers.is_empty()).then(|| ((std::cmp::Reverse(renderers.len()), name != stem, name.len(), path), renderers))
        })
        .min_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, renderers)| renderers)
        .unwrap_or_default()
}

fn read_keys(curve: &Node, axes: &[&str]) -> Vec<Key> {
    let values = |node: &Node| -> Vec<f32> {
        let number = |node: &Node| node.number().unwrap_or(0.0);
        if axes.is_empty() { vec![number(node)] } else { axes.iter().map(|axis| number(node.get(axis))).collect() }
    };
    let slopes = |node: &Node| values(node).into_iter().map(|slope| Some(slope).filter(|slope| slope.is_finite())).collect();
    let mut keys: Vec<Key> = curve
        .at(&["curve", "m_Curve"])
        .list()
        .iter()
        .map(|key| Key {
            time: key.get("time").number().unwrap_or(0.0),
            value: values(key.get("value")),
            incoming: slopes(key.get("inSlope")),
            outgoing: slopes(key.get("outSlope")),
        })
        .collect();
    keys.sort_by(|a, b| a.time.total_cmp(&b.time));
    keys
}

fn read_clip(text: &str) -> Option<UnityClip> {
    const HINTS: [&str; 5] = [BLEND_SHAPE, ACTIVE, "m_RotationCurves:\n", "m_EulerCurves:\n", "m_PositionCurves:\n"];
    const TRANSFORMS: [(&str, CurveKind, &[&str]); 3] = [
        ("m_RotationCurves", CurveKind::Rotation, &["x", "y", "z", "w"]),
        ("m_EulerCurves", CurveKind::Euler, &["x", "y", "z"]),
        ("m_PositionCurves", CurveKind::Position, &["x", "y", "z"]),
    ];
    if !HINTS.iter().any(|hint| text.contains(hint)) {
        return None;
    }
    let found = objects(text, &[ANIMATION_CLIP]);
    let body = &found.first()?.body;
    let build = |curve: &Node, kind: CurveKind, name: &str, axes: &[&str]| Curve {
        kind,
        path: curve.get("path").text().to_string(),
        name: name.to_string(),
        order: curve.get("curve").get("m_RotationOrder").text().parse().unwrap_or(4),
        keys: read_keys(curve, axes),
    };
    let scalars = body.get("m_FloatCurves").list().iter().filter_map(|curve| {
        let attribute = curve.get("attribute").text();
        match attribute.strip_prefix(BLEND_SHAPE) {
            Some(name) => Some(build(curve, CurveKind::Morph, name, &[])),
            None => (attribute == ACTIVE).then(|| build(curve, CurveKind::Active, "", &[])),
        }
    });
    let transforms = TRANSFORMS.iter().flat_map(|(key, kind, axes)| body.get(key).list().iter().map(|curve| build(curve, *kind, "", axes)));
    let curves: Vec<Curve> = scalars.chain(transforms).filter(|curve| !curve.keys.is_empty()).collect();
    (!curves.is_empty()).then_some(UnityClip { curves })
}

fn model_clips(project: &Project) -> Vec<ClipRef> {
    let read = |path: &PathBuf| {
        let clip = read_text(path).and_then(|text| read_clip(&text))?;
        let targets: HashSet<ClipTarget> = clip.curves.into_iter().map(|Curve { kind, path, name, .. }| ClipTarget { kind, path, name }).collect();
        Some(ClipRef { name: stem_of(path), path: path.to_string_lossy().into_owned(), targets: targets.into_iter().collect() })
    };
    let mut clips: Vec<ClipRef> = project.with_ext("anim").into_par_iter().filter_map(read).collect();
    clips.sort_by(|a, b| natural_cmp(&a.path, &b.path));
    clips
}

fn read_materials<'a>(mut paths: Vec<&'a PathBuf>, project: &Project) -> (Vec<Material>, HashMap<&'a PathBuf, usize>) {
    paths.sort();
    paths.dedup();
    let (loaded, materials): (Vec<&PathBuf>, Vec<Material>) = paths.into_par_iter().filter_map(|path| Some((path, read_material(path, project)?))).unzip();
    (materials, loaded.into_iter().enumerate().map(|(i, path)| (path, i)).collect())
}

fn read_model(model: &Path, root: &Path) -> Option<UnityModel> {
    let guid = guid_of(&read_text(&with_meta(model))?)?;
    let project = Project::open(root);
    let (prefab, clips) = rayon::join(|| best_prefab(&project, model, &guid), || model_clips(&project));
    let used = prefab.iter().flat_map(|renderer| &renderer.materials).filter_map(|guid| project.by_guid.get(guid));
    let (materials, index) = read_materials(used.collect(), &project);
    let material_of = |guid: &String| index.get(project.by_guid.get(guid)?).copied();
    let renderers = prefab
        .into_iter()
        .map(|renderer| Renderer {
            materials: renderer.materials.iter().map(material_of).collect(),
            path: renderer.path,
            active: renderer.active,
            weights: renderer.weights,
        })
        .collect();
    Some(UnityModel { materials, renderers, clips })
}

fn read_named_materials(model: &Path, root: &Path, names: &[String]) -> Option<NamedMaterials> {
    let importer = parse(&read_text(&with_meta(model))?)?;
    let project = Project::open(root);
    let external: HashMap<&str, &PathBuf> = importer
        .at(&["ModelImporter", "externalObjects"])
        .list()
        .iter()
        .filter_map(|item| Some((item.at(&["first", "name"]).text(), project.find(item.get("second"))?)))
        .collect();
    let material_files = project.with_ext("mat");
    let by_name = |name: &String| {
        let shared = |path: &Path| path.components().zip(model.components()).take_while(|(a, b)| a == b).count();
        let same = material_files.iter().filter(|path| stem_of(path).eq_ignore_ascii_case(name));
        external.get(name.as_str()).copied().or_else(|| same.min_by_key(|path| std::cmp::Reverse(shared(path))).copied())
    };
    let found: Vec<(&String, &PathBuf)> = names.iter().filter_map(|name| Some((name, by_name(name)?))).collect();
    let (materials, index) = read_materials(found.iter().map(|(_, path)| *path).collect(), &project);
    let named = found.iter().filter_map(|(name, path)| Some((name.to_string(), *index.get(path)?))).collect();
    Some(NamedMaterials { materials, named })
}

fn package_base(app: &AppHandle) -> PathBuf {
    app.state::<crate::temp::AppState>().instance_dir.join("unitypackage")
}

fn locate(app: &AppHandle, path: &str) -> Result<Option<(PathBuf, PathBuf)>, CommandError> {
    ensure_readable(app, path)?;
    let model = Path::new(path);
    if with_meta(model).is_file() {
        return Ok(project_root(model, |dir| is_readable(app, dir)).map(|root| (model.to_path_buf(), root)));
    }
    let packages = nearby_packages(model, |dir| is_readable(app, dir));
    let Some((model, dir)) = app.state::<PackageCache>().locate(model, packages, &package_base(app))? else { return Ok(None) };
    allow_asset_paths(app, std::slice::from_ref(&dir));
    let root = project_root(&model, |parent| parent.starts_with(&dir));
    Ok(root.map(|root| (model, root)))
}

#[derive(Serialize)]
pub struct PackagedModel {
    path: String,
    textures: HashMap<String, String>,
}

#[tauri::command]
pub async fn open_packaged_model(app: AppHandle, package: String, name: String) -> Result<PackagedModel, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &package)?;
        let (model, dir) = app.state::<PackageCache>().open_model(Path::new(&package), &name, &package_base(&app))?;
        allow_asset_paths(&app, std::slice::from_ref(&dir));
        let textures = TextureLinks::new(&list_file_entries(&dir), false).of_model(&model);
        Ok(PackagedModel { path: model.to_string_lossy().into_owned(), textures })
    })
    .await
}

#[tauri::command]
pub async fn unity_model(app: AppHandle, path: String) -> Result<Option<UnityModel>, CommandError> {
    run_blocking(move || Ok(locate(&app, &path)?.and_then(|(model, root)| read_model(&model, &root)))).await
}

#[tauri::command]
pub async fn unity_materials(app: AppHandle, path: String, names: Vec<String>) -> Result<Option<NamedMaterials>, CommandError> {
    run_blocking(move || Ok(locate(&app, &path)?.and_then(|(model, root)| read_named_materials(&model, &root, &names)))).await
}

#[tauri::command]
pub async fn unity_clip(app: AppHandle, path: String) -> Result<Option<UnityClip>, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        Ok(read_text(Path::new(&path)).and_then(|text| read_clip(&text)))
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;
    use super::{Curve, CurveKind, Key, NamedMaterials, PackageCache, Project, best_prefab, nearby_packages, project_root, read_clip, read_model, read_named_materials};
    use crate::unitypackage::tests::package;
    use std::path::Path;

    const PREFAB: &str = "%YAML 1.1
--- !u!1 &1
GameObject:
  m_Name: root
  m_IsActive: 1
--- !u!4 &2
Transform:
  m_GameObject: {fileID: 1}
  m_Father: {fileID: 0}
--- !u!1 &3
GameObject:
  m_Name: wear
  m_IsActive: 0
--- !u!4 &4
Transform:
  m_GameObject: {fileID: 3}
  m_Father: {fileID: 2}
--- !u!1 &5
GameObject:
  m_Name: hat
  m_IsActive: 1
--- !u!4 &6
Transform:
  m_GameObject: {fileID: 5}
  m_Father: {fileID: 4}
--- !u!137 &7
SkinnedMeshRenderer:
  m_GameObject: {fileID: 5}
  m_Enabled: 1
  m_Materials:
  - {fileID: 2100000, guid: aa02, type: 2}
  - {fileID: 2100000, guid: missing, type: 2}
  m_Mesh: {fileID: 9, guid: aa01, type: 3}
  m_BlendShapeWeights:
  - 0
  - 100
--- !u!23 &8
MeshRenderer:
  m_GameObject: {fileID: 1}
  m_Materials: []
--- !u!33 &9
MeshFilter:
  m_GameObject: {fileID: 1}
  m_Mesh: {fileID: 9, guid: other, type: 3}
";

    const MATERIAL: &str = "--- !u!21 &2100000
Material:
  m_Shader: {fileID: 4800000, guid: ffff, type: 3}
  m_ShaderKeywords: _A _B
  m_CustomRenderQueue: 2460
  m_SavedProperties:
    m_TexEnvs:
    - _MainTex:
        m_Texture: {fileID: 2800000, guid: aa03, type: 3}
        m_Scale: {x: 2, y: 1}
        m_Offset: {x: 0, y: 0.5}
    - _BumpMap:
        m_Texture: {fileID: 0}
    m_Floats:
    - _Cutoff: 0.5
    m_Colors:
    - _Color: {r: 1, g: 0.5, b: 0, a: 1}
";

    const CLIP: &str = r#"--- !u!74 &7400000
AnimationClip:
  m_RotationCurves: []
  m_EulerCurves:
  - curve:
      m_Curve:
      - time: 0
        value: {x: 1, y: 2, z: 3}
        inSlope: {x: 0, y: Infinity, z: 0}
        outSlope: {x: 0, y: 0, z: 0}
      m_RotationOrder: 0
    path: root/tail
  m_PositionCurves: []
  m_FloatCurves:
  - curve:
      m_Curve:
      - time: 0.5
        value: 100
        inSlope: -Infinity
        outSlope: 2
      - time: 0
        value: 0
        inSlope: 0
        outSlope: 0
    attribute: "blendShape.\u7B11"
    path: face
    classID: 137
  - curve:
      m_Curve: []
    attribute: LeftHand.Index.Spread
    path: 
    classID: 95
"#;

    fn write(root: &Path, files: &[(&str, &str, &str)]) {
        for (name, guid, importer) in files {
            let path = root.join(name);
            let body = match super::ext_of(&path).as_str() {
                "prefab" => PREFAB,
                "mat" => MATERIAL,
                "anim" => CLIP,
                _ => "x",
            };
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(super::with_meta(&path), format!("fileFormatVersion: 2\nguid: {guid}\n{importer}")).unwrap();
            std::fs::write(&path, body).unwrap();
        }
    }

    #[test]
    fn links_prefab_materials_textures_and_clips() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Assets");
        let importer = "ModelImporter:\n  externalObjects:\n  - first:\n      name: cloth\n    second: {fileID: 2100000, guid: aa04, type: 2}\n";
        write(
            &root,
            &[
                ("m/a.fbx", "aa01", importer),
                ("mat/skin.mat", "aa02", ""),
                ("mat/other.mat", "aa04", ""),
                ("tex/skin.png", "aa03", "TextureImporter:\n  mipmaps:\n    sRGBTexture: 0\n  platformSettings:\n  - buildTarget: DefaultTexturePlatform\n    maxTextureSize: 512\n  - buildTarget: Standalone\n    maxTextureSize: 1024\n    overridden: 0\n"),
                ("a.prefab", "aa05", ""),
                ("a long name.prefab", "aa06", ""),
                ("anim/smile.anim", "aa07", ""),
            ],
        );
        let model = root.join("m/a.fbx");
        let names = ["cloth", "Skin", "none"].map(String::from);
        let found = read_model(&model, &root).unwrap();
        assert_eq!(found.renderers.len(), 1);
        let renderer = &found.renderers[0];
        assert_eq!((renderer.path.as_str(), renderer.active, &renderer.weights[..]), ("wear/hat", false, &[0.0, 100.0][..]));
        assert_eq!(renderer.materials, [Some(0), None]);
        let NamedMaterials { materials, named } = read_named_materials(&model, &root, &names).unwrap();
        assert_eq!((materials[named["Skin"]].name.as_str(), materials[named["cloth"]].name.as_str()), ("skin", "other"));
        assert!(!named.contains_key("none"));
        let material = &found.materials[0];
        assert_eq!((material.shader.as_str(), material.floats["_Cutoff"], material.colors["_Color"]), ("ffff", 0.5, [1.0, 0.5, 0.0, 1.0]));
        assert_eq!(material.keywords, ["_A", "_B"]);
        assert_eq!(material.render_queue, 2460);
        assert_eq!(material.textures.len(), 1);
        let texture = &material.textures["_MainTex"];
        assert!(Path::new(&texture.path).ends_with("tex/skin.png"));
        assert_eq!((texture.scale, texture.offset, texture.srgb, texture.max_size), ([2.0, 1.0], [0.0, 0.5], false, 512));
        assert_eq!(found.clips.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["smile"]);
        let mut targets: Vec<(&str, &str)> = found.clips[0].targets.iter().map(|target| (target.path.as_str(), target.name.as_str())).collect();
        targets.sort();
        assert_eq!(targets, [("face", "\u{7B11}"), ("root/tail", "")]);
        assert!(best_prefab(&Project::open(&root), &model, "unknown").is_empty());
    }

    #[test]
    fn clip_keys_are_sorted_and_steps_have_no_slope() {
        let key = |time, value: &[f32], incoming: &[Option<f32>], outgoing: &[Option<f32>]| Key { time, value: value.to_vec(), incoming: incoming.to_vec(), outgoing: outgoing.to_vec() };
        let morph = vec![key(0.0, &[0.0], &[Some(0.0)], &[Some(0.0)]), key(0.5, &[100.0], &[None], &[Some(2.0)])];
        let euler = vec![key(0.0, &[1.0, 2.0, 3.0], &[Some(0.0), None, Some(0.0)], &[Some(0.0); 3])];
        assert_eq!(
            read_clip(CLIP).unwrap().curves,
            [
                Curve { kind: CurveKind::Morph, path: "face".into(), name: "笑".into(), order: 4, keys: morph },
                Curve { kind: CurveKind::Euler, path: "root/tail".into(), name: String::new(), order: 0, keys: euler },
            ]
        );
        assert!(read_clip("--- !u!74 &1\nAnimationClip:\n  m_RotationCurves: []\n").is_none());
    }

    #[test]
    fn project_root_stays_inside_readable_folders() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path();
        let model = top.join("Assets/a/b/m.fbx");
        let inner = |d: &Path| d.starts_with(top.join("Assets/a"));
        assert_eq!(project_root(&model, |d| d.starts_with(top)).unwrap(), top.join("Assets"));
        assert_eq!(project_root(&model, inner).unwrap(), top.join("Assets/a/b"));
        std::fs::create_dir_all(top.join("Assets/a/b")).unwrap();
        std::fs::write(top.join("Assets/a/b.meta"), "").unwrap();
        assert_eq!(project_root(&model, inner).unwrap(), top.join("Assets/a"));
        assert_eq!(project_root(&model, |_| false), None);
    }

    #[test]
    fn packaged_models_are_listed_before_extracting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.unitypackage");
        let broken = dir.path().join("broken.unitypackage");
        let files: [(&str, &[u8]); 6] = [
            ("01/asset", b"model"),
            ("01/pathname", b"Assets/m/a.fbx"),
            ("02/asset", b"image"),
            ("02/pathname", b"Assets/m/a.png"),
            ("03/asset", b"outside"),
            ("03/pathname", b"../b.fbx"),
        ];
        std::fs::write(&path, package(&files[..4])).unwrap();
        std::fs::write(&broken, "x").unwrap();
        let cache = PackageCache::default();
        assert!(cache.models(std::slice::from_ref(&path), &AtomicBool::new(true)).is_empty());
        let base = dir.path().join("cache");
        assert_eq!(cache.models(&[broken, path.clone()], &AtomicBool::new(false)), [(path.clone(), "Assets/m/a.fbx".to_string())]);
        assert!(!base.exists());
        assert!(cache.open_model(&path, "Assets/m/b.fbx", &base).is_err() && !base.exists());
        let (model, root) = cache.open_model(&path, "Assets/m/a.fbx", &base).unwrap();
        assert!(model.starts_with(&root));
        assert_eq!(std::fs::read(&model).unwrap(), b"model");
        assert_eq!(cache.open_model(&path, "Assets/m/a.fbx", &base).unwrap().1, root);
        let outside = dir.path().join("outside.unitypackage");
        std::fs::write(&outside, package(&files)).unwrap();
        assert_eq!(cache.models(&[outside], &AtomicBool::new(false)).len(), 1);
    }

    #[test]
    fn loose_models_use_a_package_next_to_them() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("top");
        let model = top.join("FBX/A.fbx");
        std::fs::create_dir_all(top.join("FBX")).unwrap();
        std::fs::create_dir_all(top.join("tools")).unwrap();
        std::fs::write(&model, "x").unwrap();
        let meta = b"guid: aa01\n";
        let matching = package(&[("aa01/asset", b"y"), ("aa01/asset.meta", meta), ("aa01/pathname", b"Assets/m/a.fbx")]);
        let unrelated = package(&[("aa01/asset", b"y"), ("aa01/pathname", b"Assets/m/b.fbx")]);
        std::fs::write(top.join("model.unitypackage"), matching).unwrap();
        std::fs::write(top.join("tools/z.unitypackage"), unrelated).unwrap();
        std::fs::write(top.join("FBX/broken.unitypackage"), "x").unwrap();
        assert!(nearby_packages(&model, |_| false).is_empty());
        let packages = nearby_packages(&model, |d| d.starts_with(&top));
        assert_eq!(packages, ["FBX/broken", "model", "tools/z"].map(|name| top.join(format!("{name}.unitypackage"))));
        let cache = PackageCache::default();
        let base = dir.path().join("cache");
        let (found, root) = cache.locate(&model, packages.clone(), &base).unwrap().unwrap();
        assert!(found.ends_with("Assets/m/a.fbx") && found.starts_with(&root));
        assert_eq!(cache.locate(&model, packages.clone(), &base).unwrap().unwrap().0, found);
        assert!(cache.locate(&top.join("FBX/c.fbx"), packages, &base).unwrap().is_none());
        assert_eq!(std::fs::read_dir(&base).unwrap().count(), 1);
    }
}

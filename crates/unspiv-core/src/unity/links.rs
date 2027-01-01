use std::cell::RefCell;
use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use unityfs::AssetManager;
use unityfs::classes::mesh::Mesh;
use unityfs::metadata::Metadata;

use crate::env::references::pointers;
use crate::graph::DepGraph;
use crate::index::UnsetMesh;
use crate::unity::scan::{ENGINE_ID, key_of};

const LINK_FILES_MAX: usize = 64;
const REFERRING_CLASSES: &[i32] = &[21, 23, 33, 137, 142];

pub fn link_missing(graph: &mut DepGraph) {
    link_renamed_files(graph);
    link_unset_meshes(graph);
}

const SAME_POSITION: f32 = 0.001;
const SAME_UV: f32 = 0.0005;
const SAME_SUBMESH: f32 = 0.9;
const COMMON_SHAPE_FILES: usize = 3;

pub type MeshShape = Vec<Vec<[f32; 5]>>;

type Holders<'a> = HashMap<(&'a str, u32), Vec<(usize, u64)>>;

pub fn link_unset_meshes(graph: &mut DepGraph) {
    let from: Vec<usize> = (0..graph.len()).filter(|&i| !graph.index.records[i].unset_meshes.is_empty()).collect();
    let links = {
        let holders = mesh_holders(graph, &from);
        let same_size = |_: &UnsetMesh, found: &[(usize, u64)]| if found.iter().all(|(_, size)| *size == found[0].1) { files_of(found) } else { BTreeSet::new() };
        from.iter().flat_map(|&i| unset_links(graph, &holders, &[i], &[i], same_size)).collect::<Vec<_>>()
    };
    for (from, to) in links {
        graph.attach(from, to);
    }
}

pub fn link_same_shapes(graph: &mut DepGraph, starts: &[usize]) {
    link_same_shapes_by(graph, starts, |path, mesh| guarded(|| mesh_shapes(path, mesh)));
}

pub fn link_same_shapes_by(graph: &mut DepGraph, starts: &[usize], shapes: impl Fn(&Path, &UnsetMesh) -> Vec<MeshShape>) {
    let mut known = KnownShapes::new();
    while let Some(request) = link_known_shapes(graph, starts, &known) {
        let (mesh, files) = request.read_by(&shapes);
        known.insert(mesh, files);
    }
}

pub type KnownShapes = HashMap<UnsetMesh, BTreeSet<usize>>;

pub struct ShapeRequest {
    mesh: UnsetMesh,
    files: Vec<(usize, PathBuf)>,
}

impl ShapeRequest {
    pub fn read(self) -> (UnsetMesh, BTreeSet<usize>) {
        self.read_by(|path, mesh| guarded(|| mesh_shapes(path, mesh)))
    }

    fn read_by(self, shapes: impl Fn(&Path, &UnsetMesh) -> Vec<MeshShape>) -> (UnsetMesh, BTreeSet<usize>) {
        let Self { mesh, files } = self;
        let same = common_shape(files.into_iter().map(|(j, path)| (j, shapes(&path, &mesh))));
        (mesh, same)
    }
}

pub fn link_known_shapes(graph: &mut DepGraph, starts: &[usize], known: &KnownShapes) -> Option<ShapeRequest> {
    let from: Vec<usize> = graph.closure_many(starts).0.into_iter().filter(|&i| !graph.index.records[i].unset_meshes.is_empty()).collect();
    if from.is_empty() {
        return None;
    }
    let request = RefCell::new(None);
    let links = {
        let holders = mesh_holders(graph, &from);
        let same_shape = |mesh: &UnsetMesh, found: &[(usize, u64)]| {
            if let Some(files) = known.get(mesh) {
                return files.clone();
            }
            request.borrow_mut().get_or_insert_with(|| ShapeRequest {
                mesh: mesh.clone(),
                files: files_of(found).into_iter().map(|j| (j, graph.index.abs_path(&graph.index.records[j]))).collect(),
            });
            BTreeSet::new()
        };
        unset_links(graph, &holders, starts, &from, same_shape)
    };
    let request = request.into_inner();
    if request.is_none() {
        for (from, to) in links {
            graph.attach(from, to);
        }
    }
    request
}

fn files_of(found: &[(usize, u64)]) -> BTreeSet<usize> {
    found.iter().map(|(j, _)| *j).collect()
}

fn common_shape(files: impl Iterator<Item = (usize, Vec<MeshShape>)>) -> BTreeSet<usize> {
    let mut groups: Vec<(MeshShape, BTreeSet<usize>)> = Vec::new();
    for (j, shapes) in files {
        let mut shapes = shapes.into_iter();
        let Some(shape) = shapes.next() else { return BTreeSet::new() };
        if !shapes.all(|other| looks_same(&shape, &other)) {
            return BTreeSet::new();
        }
        match groups.iter_mut().find(|(first, _)| looks_same(first, &shape)) {
            Some((_, group)) => drop(group.insert(j)),
            None => groups.push((shape, BTreeSet::from([j]))),
        }
    }
    groups.sort_by_key(|(_, group)| Reverse(group.len()));
    let is_clear = match groups.as_slice() {
        [(_, first), (_, second), ..] => first.len() >= COMMON_SHAPE_FILES && first.len() > second.len(),
        _ => true,
    };
    groups.into_iter().next().filter(|_| is_clear).map(|(_, group)| group).unwrap_or_default()
}

fn mesh_holders<'a>(graph: &'a DepGraph, from: &[usize]) -> Holders<'a> {
    let records = &graph.index.records;
    let wanted: HashSet<(&str, u32)> = from.iter().flat_map(|&i| &records[i].unset_meshes).map(|m| (m.name.as_str(), m.bones)).collect();
    let mut holders = Holders::new();
    for (i, r) in records.iter().enumerate() {
        for m in r.meshes.iter().filter(|m| wanted.contains(&(m.name.as_str(), m.bones))) {
            holders.entry((&m.name, m.bones)).or_default().push((i, m.size));
        }
    }
    holders
}

fn unset_links(graph: &DepGraph, holders: &Holders, starts: &[usize], from: &[usize], pick: impl Fn(&UnsetMesh, &[(usize, u64)]) -> BTreeSet<usize>) -> Vec<(usize, usize)> {
    let records = &graph.index.records;
    let mut have: HashSet<usize> = graph.closure_many(starts).0.into_iter().collect();
    let mut links = Vec::new();
    for &i in from {
        for m in &records[i].unset_meshes {
            let Some(found) = holders.get(&(m.name.as_str(), m.bones)) else { continue };
            if found.iter().any(|(j, _)| have.contains(j)) {
                continue;
            }
            let files = pick(m, found);
            let picked = || found.iter().filter(|(j, _)| files.contains(j));
            let copies = |size: u64| picked().filter(|(_, s)| *s == size).count();
            let best = picked().min_by_key(|&&(j, size)| (Reverse(copies(size)), records[j].has_type("GameObject"), graph.deps(j).len(), j));
            links.extend(best.map(|(j, _)| (i, *j)));
            have.extend(best.map(|(j, _)| *j));
        }
    }
    links
}

fn mesh_shapes(path: &Path, wanted: &UnsetMesh) -> Option<Vec<MeshShape>> {
    let am = AssetManager::open_classes(path, &[43]).ok()?;
    let mut found = Vec::new();
    for (name, sf) in &am.files {
        for object in sf.objects.iter().filter(|o| o.class_id == 43) {
            let mesh = Mesh::read_with_resources(&am.read_object_value(name, 0, object.path_id).ok()?, &sf.unity_version, &am).ok()?;
            if mesh.m_Name == wanted.name && mesh.m_BoneNameHashes.as_ref().is_some_and(|h| h.len() == wanted.bones as usize) {
                found.push(mesh_shape(&mesh)?);
            }
        }
    }
    Some(found)
}

fn mesh_shape(mesh: &Mesh) -> Option<MeshShape> {
    let positions = mesh.get_vertices().ok()?;
    let uvs = mesh.extract_uvs().ok().filter(|uv| uv.len() == positions.len());
    let corner = |i: u32| {
        let p = positions.get(i as usize)?;
        let (u, v) = uvs.as_ref().map_or((0.0, 0.0), |uv| uv[i as usize]);
        Some([p.x, p.y, p.z, u, v].map(|f| f + 0.0))
    };
    let surface = |triangles: Vec<[u32; 3]>| {
        let mut corners = triangles.into_iter().flatten().map(corner).collect::<Option<Vec<_>>>()?;
        corners.sort_unstable_by(|a: &[f32; 5], b| a.iter().zip(b).map(|(x, y)| x.total_cmp(y)).find(|o| o.is_ne()).unwrap_or(Ordering::Equal));
        corners.dedup();
        Some(corners)
    };
    let shape: MeshShape = mesh.triangles().ok()?.into_iter().map(surface).collect::<Option<_>>()?;
    shape.iter().any(|s| !s.is_empty()).then_some(shape)
}

pub fn looks_same(a: &MeshShape, b: &MeshShape) -> bool {
    if a == b {
        return true;
    }
    let points = || a.iter().chain(b).flatten();
    let extent = (0..3).map(|k| points().fold(f32::MIN, |m, p| m.max(p[k])) - points().fold(f32::MAX, |m, p| m.min(p[k]))).fold(0.0, f32::max);
    let near = extent * SAME_POSITION;
    a.len() == b.len() && near > 0.0 && near.is_finite() && is_covered(a, b, near) && is_covered(b, a, near)
}

fn is_covered(shape: &MeshShape, by: &MeshShape, near: f32) -> bool {
    let cell = |p: &[f32; 5]| [p[0], p[1], p[2]].map(|v| (v / near).floor() as i64);
    let mut grid: HashMap<[i64; 3], Vec<(usize, [f32; 5])>> = HashMap::new();
    for (submesh, points) in by.iter().enumerate() {
        for p in points {
            grid.entry(cell(p)).or_default().push((submesh, *p));
        }
    }
    let is_near = |p: &[f32; 5], q: &[f32; 5]| (0..3).all(|k| (p[k] - q[k]).abs() <= near) && (3..5).all(|k| (p[k] - q[k]).abs() <= SAME_UV);
    shape.iter().enumerate().all(|(submesh, points)| {
        let mut kept = 0;
        let found = points.iter().all(|p| {
            let c = cell(p);
            let around = (0..27).filter_map(|n| grid.get(&[c[0] + n % 3 - 1, c[1] + n / 3 % 3 - 1, c[2] + n / 9 - 1])).flatten();
            let (mut anywhere, mut here) = (false, false);
            for (s, _) in around.filter(|(_, q)| is_near(p, q)) {
                anywhere = true;
                here |= *s == submesh;
            }
            kept += usize::from(here);
            anywhere
        });
        found && kept as f32 >= points.len() as f32 * SAME_SUBMESH
    })
}

fn link_renamed_files(graph: &mut DepGraph) {
    let unity: Vec<usize> = (0..graph.len()).filter(|&i| graph.index.records[i].engine == ENGINE_ID).collect();
    if unity.len() < 2 || unity.len() > LINK_FILES_MAX || unity.iter().all(|&i| graph.missing(i).is_empty()) {
        return;
    }
    let paths: Vec<_> = graph.index.records.iter().map(|r| graph.index.abs_path(r)).collect();
    let objects: HashMap<usize, HashSet<i64>> = unity.iter().map(|&i| (i, guarded(|| object_ids(&paths[i])))).collect();
    link_missing_by(graph, &objects, |i| guarded(|| external_ids(&paths[i])));
}

pub fn link_missing_by(graph: &mut DepGraph, objects: &HashMap<usize, HashSet<i64>>, external: impl Fn(usize) -> HashMap<String, HashSet<i64>>) {
    let mut links = Vec::new();
    for i in (0..graph.len()).filter(|i| objects.contains_key(i) && !graph.missing(*i).is_empty()) {
        let wanted = external(i);
        for key in graph.missing(i) {
            let Some(ids) = wanted.get(key) else { continue };
            let ids: HashSet<i64> = ids.iter().copied().filter(|id| is_hashed_id(*id)).collect();
            let best = objects
                .iter()
                .filter(|(j, _)| **j != i)
                .map(|(j, have)| (ids.intersection(have).count(), Reverse(*j)))
                .filter(|(hits, _)| *hits > 0)
                .max();
            if let Some((hits, Reverse(j))) = best {
                links.push((i, j, key.clone(), hits == ids.len()));
            }
        }
    }
    for (from, to, key, complete) in links {
        graph.link(from, to, complete.then_some(key.as_str()));
    }
}

pub(crate) fn is_hashed_id(path_id: i64) -> bool {
    path_id.unsigned_abs() > u32::MAX as u64
}

fn guarded<T: Default>(read: impl FnOnce() -> Option<T>) -> T {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(read)).ok().flatten().unwrap_or_default()
}

fn object_ids(path: &Path) -> Option<HashSet<i64>> {
    let meta = Metadata::open(path).ok()?;
    Some(meta.files.iter().flat_map(|f| f.file.object_map.keys().copied()).collect())
}

fn external_ids(path: &Path) -> Option<HashMap<String, HashSet<i64>>> {
    let am = AssetManager::open_classes(path, REFERRING_CLASSES).ok()?;
    let mut found: HashMap<String, HashSet<i64>> = HashMap::new();
    for (name, sf) in &am.files {
        for object in sf.objects.iter().filter(|o| REFERRING_CLASSES.contains(&o.class_id)) {
            let Ok(value) = am.read_object_value(name, 0, object.path_id) else { continue };
            let mut ptrs = Vec::new();
            pointers(&value, &mut ptrs);
            for (file_id, path_id) in ptrs {
                let Some(external) = usize::try_from(file_id - 1).ok().and_then(|n| sf.externals.get(n)) else { continue };
                found.entry(key_of(&external.path_name)).or_default().insert(path_id);
            }
        }
    }
    Some(found)
}

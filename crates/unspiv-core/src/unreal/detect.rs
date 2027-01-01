use crate::{CatalogEntry, DepGraph, Detector, naming};

use std::collections::HashSet;

use unrealfs::package::Package;
use unrealfs::properties::{PropValue, Properties};

use crate::unity::detect::{CATEGORY_CHARACTER, CATEGORY_OTHER};
use crate::unreal::scan::{ENGINE_ID, HINT_HUMANOID, HINT_LEVEL, HINT_SKIN_TABLE, key_of};
use crate::unreal::variants::attach_variants;

pub struct UnrealModelDetector;

pub const KIND_MODEL3D: &str = "model3d";

const MESHES: &[&str] = &["SkeletalMesh", "StaticMesh"];

fn has_mesh(r: &crate::FileRecord) -> bool {
    MESHES.iter().any(|t| r.has_type(t))
}

impl Detector for UnrealModelDetector {
    fn detect(&self, graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
        let mut found = Vec::new();
        for i in graph.roots() {
            let r = &graph.index.records[i];
            if r.engine != ENGINE_ID {
                continue;
            }
            let (files, missing) = graph.closure(i);
            let is_blueprint = r.has_type("BlueprintGeneratedClass");
            if !has_mesh(r) && !(is_blueprint && files.iter().any(|&f| has_mesh(&graph.index.records[f]))) {
                continue;
            }
            found.push(model_entry(graph, i, files.len(), missing.len()));
        }
        merge_parts(graph, &mut found);
        let (mut skins, covered) = skin_entries(graph);
        if !covered.is_empty() {
            found.retain(|e| !is_covered(graph, e, &covered));
        }
        let mut reached = vec![false; graph.len()];
        for e in skins.iter().chain(&found) {
            let reach = if graph.index.records[e.root].has_type("LevelSequence") {
                std::iter::once(e.root).chain(e.parts.iter().copied()).collect()
            } else {
                e.closure(graph).0
            };
            for f in reach {
                reached[f] = true;
            }
        }
        let mut unreached: Vec<CatalogEntry> = (0..graph.len())
            .filter(|&i| {
                let r = &graph.index.records[i];
                !reached[i] && !covered.contains(&i) && r.engine == ENGINE_ID && has_mesh(r) && !r.has_type("BlueprintGeneratedClass")
            })
            .map(|i| {
                let (files, missing) = graph.closure(i);
                model_entry(graph, i, files.len(), missing.len())
            })
            .collect();
        merge_parts(graph, &mut unreached);
        found.extend(unreached);
        attach_variants(graph, &mut found);
        open_with_head(graph, &mut found);
        let listed = found.iter().map(|e| e.root).collect();
        found.extend(level_entries(graph, &listed));
        for e in skins.iter_mut().chain(found.iter_mut()) {
            e.category = Some(model3d_category(graph, e).to_string());
        }
        out.extend(skins);
        out.extend(found);
    }
}

fn is_head_part(r: &crate::FileRecord) -> bool {
    !r.has_hint(HINT_HUMANOID) && tokens(r.file_name()).iter().any(|t| t.starts_with("face") || t.starts_with("head"))
}

fn meshes_of(graph: &DepGraph, owner: usize) -> Vec<usize> {
    graph.deps(owner).iter().copied().filter(|&d| graph.index.records[d].has_type("SkeletalMesh")).collect()
}

fn blueprints_with<'a>(graph: &'a DepGraph, mesh: usize) -> impl Iterator<Item = usize> + 'a {
    let records = &graph.index.records;
    graph.referrers(mesh).iter().copied().filter(|&owner| records[owner].engine == ENGINE_ID && records[owner].has_type("BlueprintGeneratedClass"))
}

fn assemblies_of<'a>(graph: &'a DepGraph, body: usize) -> impl Iterator<Item = (usize, Vec<usize>)> + 'a {
    let records = &graph.index.records;
    blueprints_with(graph, body)
        .map(|owner| (owner, meshes_of(graph, owner)))
        .filter(move |(_, m)| m.iter().any(|&d| is_head_part(&records[d])) && m.iter().all(|&d| d == body || !records[d].has_hint(HINT_HUMANOID)))
}

fn assembly_of(graph: &DepGraph, body: usize) -> Option<usize> {
    assemblies_of(graph, body).min_by_key(|(owner, m)| (m.len(), graph.closure(*owner).0.len(), *owner)).map(|(owner, _)| owner)
}

fn dressed_by(graph: &DepGraph, mesh: usize) -> Option<usize> {
    if !materials_of(graph, mesh).is_empty() {
        return None;
    }
    let bodies = |owner: usize| meshes_of(graph, owner).into_iter().filter(|&m| m != mesh && !is_named_part(&graph.index.records[m])).count();
    blueprints_with(graph, mesh)
        .filter(|&owner| !materials_of(graph, owner).is_empty() && bodies(owner) == 0)
        .min_by_key(|&owner| (std::cmp::Reverse(materials_of(graph, owner).len()), graph.closure(owner).0.len(), owner))
}

fn is_named_part(r: &crate::FileRecord) -> bool {
    parse_part(r.file_name()).is_some() || is_head_part(r)
}

fn materials_of(graph: &DepGraph, mesh: usize) -> HashSet<usize> {
    let is_material = |r: &crate::FileRecord| r.has_type("MaterialInstanceConstant") || r.has_type("Material");
    graph.deps(mesh).iter().copied().filter(|&d| is_material(&graph.index.records[d])).collect()
}

fn heads_of_twin(graph: &DepGraph, body: usize) -> Vec<usize> {
    let records = &graph.index.records;
    if blueprints_with(graph, body).next().is_some() {
        return Vec::new();
    }
    let materials = materials_of(graph, body);
    let shared = |mesh: usize| materials_of(graph, mesh).intersection(&materials).count();
    let heads: HashSet<usize> =
        materials.iter().flat_map(|&m| graph.referrers(m)).copied().filter(|&f| records[f].has_type("SkeletalMesh") && is_head_part(&records[f])).collect();
    let twins: HashSet<usize> = heads
        .iter()
        .flat_map(|&head| blueprints_with(graph, head))
        .flat_map(|owner| meshes_of(graph, owner))
        .filter(|&m| records[m].has_hint(HINT_HUMANOID))
        .collect();
    twins
        .into_iter()
        .filter(|&twin| {
            let worn: HashSet<usize> = assemblies_of(graph, twin).flat_map(|(_, m)| m).collect();
            shared(twin) > 0 && heads.is_subset(&worn)
        })
        .max_by_key(|&twin| (shared(twin), std::cmp::Reverse(twin)))
        .and_then(|twin| assembly_of(graph, twin))
        .map_or_else(Vec::new, |owner| meshes_of(graph, owner).into_iter().filter(|m| heads.contains(m)).collect())
}

fn open_with_head(graph: &DepGraph, entries: &mut [CatalogEntry]) {
    let records = &graph.index.records;
    let mut roots: HashSet<usize> = entries.iter().map(|e| e.root).collect();
    for e in entries.iter_mut() {
        let r = &records[e.root];
        if e.piece || !e.parts.is_empty() || !e.variants.is_empty() || !r.has_type("SkeletalMesh") || !r.has_hint(HINT_HUMANOID) {
            continue;
        }
        if let Some(owner) = assembly_of(graph, e.root).or_else(|| dressed_by(graph, e.root)).filter(|owner| roots.insert(*owner)) {
            e.root = owner;
            e.id = records[owner].path.clone();
        } else {
            e.parts = heads_of_twin(graph, e.root);
        }
        let (files, missing) = e.closure(graph);
        e.file_count = files.len();
        e.missing_count = missing.len();
    }
}

fn is_level(r: &crate::FileRecord) -> bool {
    r.engine == ENGINE_ID && r.has_hint(HINT_LEVEL)
}

fn level_entries(graph: &DepGraph, listed: &HashSet<usize>) -> Vec<CatalogEntry> {
    let records = &graph.index.records;
    (0..graph.len())
        .filter(|&i| is_level(&records[i]) && !listed.contains(&i))
        .filter_map(|i| {
            let (files, missing) = graph.closure(i);
            files.iter().any(|&f| has_mesh(&records[f])).then(|| model_entry(graph, i, files.len(), missing.len()))
        })
        .collect()
}

pub(crate) fn model_entry(graph: &DepGraph, i: usize, file_count: usize, missing_count: usize) -> CatalogEntry {
    let r = &graph.index.records[i];
    CatalogEntry {
        id: r.path.clone(),
        name: naming::display_name(r.file_name(), &[]),
        kind: KIND_MODEL3D.to_string(),
        engine: ENGINE_ID.to_string(),
        root: i,
        file_count,
        missing_count,
        category: None,
        parts: Vec::new(),
        object: None,
        unlisted: false,
        scene: None,
        variants: Vec::new(),
        piece: false,
        beside_model: false,
    }
}

struct PartName {
    kind: &'static str,
    slot: String,
    side: Option<String>,
    prefix: String,
}

fn tokens(name: &str) -> Vec<String> {
    naming::stem(name).to_ascii_lowercase().split('_').filter(|t| !t.is_empty()).map(str::to_string).collect()
}

fn part_kind(token: &str) -> Option<&'static str> {
    let word = token.trim_end_matches(|c: char| c.is_ascii_digit());
    match word {
        "face" => Some("face"),
        "hair" => Some("hair"),
        "hat" => Some("hat"),
        "shoe" | "shoes" => Some("shoe"),
        "part" => Some("part"),
        _ => None,
    }
}

fn parse_part(file_name: &str) -> Option<PartName> {
    let t = tokens(file_name);
    let at = t.iter().position(|w| part_kind(w).is_some())?;
    let side = t[at + 1..].iter().find(|w| *w == "l" || *w == "r").cloned();
    let kind = part_kind(&t[at]).unwrap();
    let slot = if kind == "part" { t[at].clone() } else { kind.to_string() };
    Some(PartName { kind, slot, side, prefix: t[..at].join("_") })
}

fn host_prefixes(file_name: &str) -> Vec<String> {
    let t = tokens(file_name);
    match t.iter().position(|w| w.starts_with("body")) {
        Some(at) => vec![t[..at].join("_"), t[..=at].join("_")],
        None => {
            let end = t.iter().position(|w| w.starts_with("skm")).unwrap_or(t.len());
            vec![t[..end].join("_")]
        }
    }
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count()
}

fn merge_parts(graph: &DepGraph, entries: &mut Vec<CatalogEntry>) {
    let records = &graph.index.records;
    let folder_of = |path: &str| path.rsplit_once('/').map_or("", |(d, _)| d).to_string();
    let skeletal = |r: &crate::FileRecord| r.engine == ENGINE_ID && r.has_type("SkeletalMesh") && !r.has_type("BlueprintGeneratedClass");
    let mut part_files: std::collections::HashMap<String, Vec<(usize, PartName)>> = std::collections::HashMap::new();
    for (i, r) in records.iter().enumerate() {
        if skeletal(r) {
            if let Some(part) = parse_part(r.file_name()) {
                part_files.entry(folder_of(&r.path)).or_default().push((i, part));
            }
        }
    }
    let mut merged: HashSet<usize> = HashSet::new();
    let mut owned: HashSet<(String, String)> = HashSet::new();
    for e in entries.iter() {
        let r = &records[e.root];
        if skeletal(r) && parse_part(r.file_name()).is_none() {
            let folder = folder_of(&r.path);
            owned.extend(host_prefixes(r.file_name()).into_iter().map(|p| (folder.clone(), p)));
        }
    }
    for e in entries.iter_mut() {
        let r = &records[e.root];
        if !skeletal(r) || parse_part(r.file_name()).is_some() {
            continue;
        }
        let Some(candidates) = part_files.get(&folder_of(&r.path)) else { continue };
        let host_name = naming::stem(r.file_name()).to_ascii_lowercase();
        let prefixes = host_prefixes(&host_name);
        let mut chosen: Vec<((&str, Option<&str>), usize, usize)> = Vec::new();
        for (f, part) in candidates {
            let owner_elsewhere = || owned.contains(&(folder_of(&r.path), part.prefix.clone()));
            if !prefixes.contains(&part.prefix) && (part.kind != "face" || owner_elsewhere()) {
                continue;
            }
            let part_name = naming::stem(records[*f].file_name()).to_ascii_lowercase();
            let score = common_prefix(&host_name, &part_name);
            let key = (part.slot.as_str(), part.side.as_deref());
            match chosen.iter_mut().find(|(k, _, _)| *k == key) {
                Some(c) => {
                    let better = score > c.2
                        || (score == c.2 && crate::catalog::natural_cmp(&records[*f].path, &records[c.1].path).is_lt());
                    if better {
                        c.1 = *f;
                        c.2 = score;
                    }
                }
                None => chosen.push((key, *f, score)),
            }
        }
        if chosen.is_empty() {
            continue;
        }
        let mut list: Vec<usize> = chosen.iter().map(|c| c.1).collect();
        list.sort_by(|&a, &b| crate::catalog::natural_cmp(&records[a].path, &records[b].path));
        merged.extend(&list);
        e.parts = list;
        let (files, missing) = e.closure(graph);
        e.file_count = files.len();
        e.missing_count = missing.len();
    }
    entries.retain(|e| !merged.contains(&e.root));
}

const BODY_FIELDS: &[&str] = &["CharacterSkinMesh_Body", "CharacterSkinMesh_Body_Gameplay"];
const HEAD_FIELDS: &[&str] = &["CharacterSkinMesh_Head", "CharacterSkinMesh_Head_Gameplay"];
const MESH_FIELDS: &[&str] = &[
    "CharacterSkinMesh_Body",
    "CharacterSkinMesh_Body_AllAges",
    "CharacterSkinMesh_Body_Gameplay",
    "CharacterSkinMesh_Body_Gameplay_AllAges",
    "CharacterSkinMesh_Body_Manifestation",
    "CharacterSkinMesh_Body_Manifestation_AllAges",
    "CharacterSkinMesh_Head",
    "CharacterSkinMesh_Head_Gameplay",
    "OriginalCharacterSkinMesh_Head",
];

fn soft_path<'a>(props: &'a Properties, field: &str) -> Option<&'a str> {
    match props.get(field) {
        Some(PropValue::Name(p)) if p != "None" && !p.is_empty() => Some(p.as_str()),
        _ => None,
    }
}

fn resolve_package(graph: &DepGraph, path: &str, from: &str) -> Option<usize> {
    let package = path.split(['.', ':']).next().unwrap_or(path);
    let candidates = graph.providers_of(&key_of(package));
    let tail = package.splitn(3, '/').nth(2).unwrap_or(package).to_ascii_lowercase();
    candidates
        .iter()
        .copied()
        .find(|&c| {
            let p = graph.index.records[c].path.to_ascii_lowercase();
            p.rsplit_once('.').map_or(p.as_str(), |(s, _)| s).ends_with(&tail)
        })
        .or_else(|| graph.provider_of(&key_of(package), from))
}

fn read_table(graph: &DepGraph, record: usize) -> Result<Vec<(String, Properties)>, String> {
    let r = &graph.index.records[record];
    let pkg = Package::open(&graph.index.abs_path(r))?;
    unrealfs::data_table::read_data_table(&pkg).ok_or("no DataTable")?
}

fn skin_entries(graph: &DepGraph) -> (Vec<CatalogEntry>, HashSet<usize>) {
    let records = &graph.index.records;
    let mut entries = Vec::new();
    let mut covered = HashSet::new();
    let mut seen = HashSet::new();
    for t in (0..records.len()).filter(|&i| records[i].engine == ENGINE_ID && records[i].has_hint(HINT_SKIN_TABLE)) {
        let rows = match read_table(graph, t) {
            Ok(rows) => rows,
            Err(e) => {
                eprintln!("[unreal] {}: {}", records[t].path, e);
                continue;
            }
        };
        let from = records[t].path.as_str();
        let pick = |props: &Properties, fields: &[&str]| fields.iter().find_map(|f| soft_path(props, f)).and_then(|p| resolve_package(graph, p, from));
        for (row, props) in &rows {
            covered.extend(MESH_FIELDS.iter().filter_map(|f| soft_path(props, f)).filter_map(|p| resolve_package(graph, p, from)));
            let Some(body) = pick(props, BODY_FIELDS) else { continue };
            let head = pick(props, HEAD_FIELDS);
            if !seen.insert((body, head)) {
                continue;
            }
            let mut e = CatalogEntry {
                id: format!("{}#{}", records[t].path, row),
                name: format!("{} ({})", row, character_label(records[body].file_name())),
                kind: KIND_MODEL3D.to_string(),
                engine: ENGINE_ID.to_string(),
                root: body,
                file_count: 0,
                missing_count: 0,
                category: None,
                parts: head.into_iter().collect(),
                object: None,
                unlisted: false,
                scene: None,
                variants: Vec::new(),
                piece: false,
                beside_model: false,
            };
            let (files, missing) = e.closure(graph);
            e.file_count = files.len();
            e.missing_count = missing.len();
            entries.push(e);
        }
    }
    (entries, covered)
}

fn character_label(file_name: &str) -> String {
    let stem = naming::stem(file_name);
    let lower = stem.to_ascii_lowercase();
    match lower.find("_body") {
        Some(at) if at > 0 => stem[..at].to_string(),
        _ => stem.to_string(),
    }
}

fn model3d_category(graph: &DepGraph, e: &CatalogEntry) -> &'static str {
    let records = &graph.index.records;
    if records[e.root].has_type("LevelSequence") || is_level(&records[e.root]) {
        return CATEGORY_OTHER;
    }
    let (files, _) = e.closure(graph);
    if files.iter().any(|&f| records[f].has_hint(HINT_HUMANOID)) { CATEGORY_CHARACTER } else { CATEGORY_OTHER }
}

fn is_covered(graph: &DepGraph, e: &CatalogEntry, covered: &HashSet<usize>) -> bool {
    let records = &graph.index.records;
    if !records[e.root].has_type("BlueprintGeneratedClass") {
        return covered.contains(&e.root) || e.parts.iter().any(|p| covered.contains(p));
    }
    let (files, _) = e.closure(graph);
    files.iter().any(|f| covered.contains(f))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        let f = parse_part("girl001_01_face01_skm.uasset").unwrap();
        assert_eq!((f.kind, f.prefix.as_str(), f.side), ("face", "girl001_01", None));
        let s = parse_part("girl002b_02H_shoe_L_skm.uasset").unwrap();
        assert_eq!((s.kind, s.prefix.as_str(), s.side.as_deref()), ("shoe", "girl002b_02h", Some("l")));
        let p = parse_part("girl001b_02_ma_body01_part1_skm.uasset").unwrap();
        assert_eq!((p.kind, p.prefix.as_str()), ("part", "girl001b_02_ma_body01"));
        let h = parse_part("SK_Girl_Hair01.uasset").unwrap();
        assert_eq!((h.kind, h.slot.as_str(), h.prefix.as_str()), ("hair", "hair", "sk_girl"));
        assert_eq!(host_prefixes("sk_girl_body01")[0], h.prefix);
        assert!(parse_part("girl001_body01_skm.uasset").is_none());
        assert_eq!(host_prefixes("girl001_01h_body01_skm"), ["girl001_01h", "girl001_01h_body01"]);
        assert_eq!(host_prefixes("girl004b_h_skm_a"), ["girl004b_h"]);
        assert_eq!(character_label("girl012a_02_body01_skm.uasset"), "girl012a_02");
    }
}

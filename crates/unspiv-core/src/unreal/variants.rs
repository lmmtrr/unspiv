use std::collections::{BTreeMap, HashMap, HashSet};

use crate::catalog::{EntryVariant, natural_cmp};
use crate::unreal::detect::{KIND_MODEL3D, model_entry};
use crate::unreal::scan::{ENGINE_ID, HINT_HUMANOID};
use crate::{CatalogEntry, DepGraph, FileRecord, naming};

const SCENE_TYPES: &[&str] = &["BlueprintGeneratedClass", "World", "LevelSequence", "NiagaraSystem", "DataTable"];

const SLOTS: &[&str] = &["face", "head", "hair", "hat", "shoe", "body"];

fn is_mesh(r: &FileRecord) -> bool {
    r.engine == ENGINE_ID && r.has_type("SkeletalMesh") && !r.has_type("BlueprintGeneratedClass")
}

fn stem_tokens(r: &FileRecord) -> Vec<&str> {
    naming::stem(r.file_name()).split('_').collect()
}

fn slot_kind(token: &str) -> Option<&'static str> {
    let token = token.to_ascii_lowercase();
    let word = token.trim_end_matches(|c: char| c.is_ascii_digit());
    SLOTS.iter().copied().find(|s| word.strip_prefix(s).is_some_and(|rest| rest.len() < 2))
}

fn slot_of(r: &FileRecord) -> Option<(&'static str, Option<char>)> {
    let tokens = stem_tokens(r);
    let (at, kind) = tokens.iter().enumerate().find_map(|(i, t)| slot_kind(t).map(|kind| (i, kind)))?;
    let side = tokens[at + 1..].iter().map(|t| t.to_ascii_lowercase()).find(|t| t == "l" || t == "r").and_then(|t| t.chars().next());
    Some((kind, side))
}

fn is_body(r: &FileRecord) -> bool {
    slot_of(r).is_some_and(|(kind, _)| kind == "body")
}

fn hosts(records: &[FileRecord], meshes: &[usize], extras: &HashSet<usize>) -> Vec<usize> {
    let bodies: Vec<usize> = meshes.iter().copied().filter(|&m| is_body(&records[m])).collect();
    if !bodies.is_empty() {
        return bodies;
    }
    let plain: Vec<usize> = meshes.iter().copied().filter(|&m| slot_of(&records[m]).is_none()).collect();
    let rigged: Vec<usize> = plain.iter().copied().filter(|&m| records[m].has_hint(HINT_HUMANOID)).collect();
    let clothes = if rigged.is_empty() { plain } else { rigged };
    let worn: Vec<usize> = clothes.iter().copied().filter(|m| !extras.contains(m)).collect();
    if worn.is_empty() { clothes } else { worn }
}

fn has_texture(graph: &DepGraph, i: usize) -> bool {
    graph.closure(i).0.iter().any(|&f| graph.index.records[f].types.iter().any(|(t, _)| t.starts_with("Texture")))
}

fn is_one_character(records: &[FileRecord], meshes: &[usize]) -> bool {
    let mut seen = HashSet::new();
    let slots: Vec<_> = meshes.iter().filter_map(|&m| slot_of(&records[m])).collect();
    slots.iter().any(|(kind, _)| matches!(*kind, "face" | "head" | "hair")) && slots.iter().all(|s| seen.insert(*s))
}

struct Combinations {
    sets: Vec<Vec<usize>>,
    extras: HashSet<usize>,
    rigs: HashSet<usize>,
}

fn combinations(graph: &DepGraph) -> Combinations {
    let records = &graph.index.records;
    let mut sets: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in (0..records.len()).filter(|&i| is_mesh(&records[i])) {
        for &owner in graph.referrers(i) {
            let r = &records[owner];
            if r.engine == ENGINE_ID && !is_mesh(r) && !SCENE_TYPES.iter().any(|t| r.has_type(t)) {
                sets.entry(owner).or_default().push(i);
            }
        }
    }
    let mut textured: HashMap<usize, bool> = HashMap::new();
    let mut found = HashSet::new();
    let mut rigs = HashSet::new();
    for mut meshes in sets.into_values() {
        meshes.dedup();
        let shown: Vec<usize> = meshes.iter().copied().filter(|&m| *textured.entry(m).or_insert_with(|| has_texture(graph, m))).collect();
        let all = meshes;
        let meshes = if shown.is_empty() { all.clone() } else { shown };
        if meshes.len() > 1 && is_one_character(records, &meshes) {
            rigs.extend(all.into_iter().filter(|m| !meshes.contains(m) && records[*m].has_hint(HINT_HUMANOID)));
            found.insert(meshes);
        }
    }
    let without = |set: &[usize], m: usize| set.iter().copied().filter(|&x| x != m).collect::<Vec<_>>();
    let extras = found.iter().flat_map(|set| set.iter().copied().filter(|&m| found.contains(&without(set, m)))).collect();
    let mut sets: Vec<Vec<usize>> = found.into_iter().collect();
    sets.sort();
    Combinations { sets, extras, rigs }
}

fn representatives(records: &[FileRecord], sets: &[Vec<usize>], extras: &HashSet<usize>, listed: &HashSet<usize>) -> HashSet<usize> {
    let mut open: BTreeMap<usize, HashSet<usize>> = BTreeMap::new();
    for (k, meshes) in sets.iter().enumerate() {
        for host in hosts(records, meshes, extras).into_iter().filter(|h| listed.contains(h) && !is_body(&records[*h])) {
            open.entry(host).or_default().insert(k);
        }
    }
    let total: HashMap<usize, usize> = open.iter().map(|(h, s)| (*h, s.len())).collect();
    let mut chosen = HashSet::new();
    while let Some((host, covered)) = open.iter().max_by_key(|(host, sets)| (sets.len(), total[*host], std::cmp::Reverse(**host))).map(|(h, s)| (*h, s.clone())) {
        if covered.is_empty() {
            break;
        }
        chosen.insert(host);
        for sets in open.values_mut() {
            sets.retain(|k| !covered.contains(k));
        }
    }
    chosen
}

fn pair_key(r: &FileRecord, slot: &str) -> Option<(String, String)> {
    let tokens = stem_tokens(r);
    let at = tokens.iter().position(|t| slot_kind(t) == Some(slot))?;
    let label = tokens[at].to_ascii_lowercase();
    let number = label.strip_prefix(slot)?;
    if number.is_empty() {
        return None;
    }
    let name = [&tokens[..at], &[number], &tokens[at + 1..]].concat().join("_").to_ascii_lowercase();
    let folder = r.path.rsplit_once('/').map_or("", |(dir, _)| dir);
    Some((folder.to_ascii_lowercase(), name))
}

fn is_near(a: &str, b: &str) -> bool {
    let parent = |dir: &str| dir.rsplit_once('/').map(|(up, _)| up.to_string());
    a == b || parent(a).is_some_and(|up| parent(b) == Some(up))
}

fn heads_by_name(records: &[FileRecord]) -> HashMap<String, Vec<(String, usize)>> {
    let mut out: HashMap<String, Vec<(String, usize)>> = HashMap::new();
    for (i, r) in records.iter().enumerate().filter(|(_, r)| is_mesh(r)) {
        if let Some((folder, name)) = pair_key(r, "head") {
            out.entry(name).or_default().push((folder, i));
        }
    }
    out
}

fn matching_head(r: &FileRecord, heads: &HashMap<String, Vec<(String, usize)>>) -> Option<usize> {
    let (folder, name) = pair_key(r, "body")?;
    let near: Vec<usize> = heads.get(&name)?.iter().filter(|(dir, _)| is_near(dir, &folder)).map(|(_, i)| *i).collect();
    (near.len() == 1).then(|| near[0])
}

fn recount(graph: &DepGraph, e: &mut CatalogEntry) {
    let (files, missing) = e.closure(graph);
    e.file_count = files.len();
    e.missing_count = missing.len();
}

pub fn hide_pieces(entries: &mut Vec<CatalogEntry>, keep: impl Fn(&CatalogEntry) -> bool) {
    if entries.iter().any(|e| e.kind == KIND_MODEL3D && !e.piece) {
        entries.retain(|e| !e.piece || keep(e));
    }
}

fn labels(records: &[FileRecord], lists: &[Vec<usize>]) -> Vec<String> {
    let names: Vec<Vec<Vec<&str>>> = lists.iter().map(|parts| parts.iter().map(|&p| stem_tokens(&records[p])).collect()).collect();
    let all: Vec<&Vec<&str>> = names.iter().flatten().collect();
    let limit = all.iter().map(|t| t.len() - 1).min().unwrap_or(0);
    let shared = (0..limit).take_while(|&k| all.iter().all(|t| t[k] == all[0][k])).count();
    names.iter().map(|parts| parts.iter().map(|t| t[shared..].join("_")).collect::<Vec<_>>().join(" + ")).collect()
}

fn unlisted_hosts(graph: &DepGraph, found: &Combinations, entries: &[CatalogEntry]) -> Vec<usize> {
    let records = &graph.index.records;
    let listed: HashSet<usize> = entries.iter().map(|e| e.root).collect();
    let mut open: Vec<Vec<usize>> = found.sets.iter().filter(|set| !hosts(records, set, &found.extras).iter().any(|h| listed.contains(h))).cloned().collect();
    let wanted: HashSet<usize> = open.iter().flatten().copied().collect();
    if wanted.is_empty() {
        return Vec::new();
    }
    for e in entries.iter().filter(|e| !is_mesh(&records[e.root])) {
        let shown: HashSet<usize> = e.closure(graph).0.into_iter().filter(|f| wanted.contains(f)).collect();
        if !shown.is_empty() {
            open.retain(|set| !set.iter().all(|m| shown.contains(m)));
        }
    }
    let candidates: HashSet<usize> = open.iter().flat_map(|set| hosts(records, set, &found.extras)).collect();
    let mut out: Vec<usize> = representatives(records, &open, &found.extras, &candidates).into_iter().collect();
    out.extend(candidates.into_iter().filter(|&h| is_body(&records[h])));
    out.sort();
    out
}

pub fn attach_variants(graph: &DepGraph, entries: &mut Vec<CatalogEntry>) {
    let records = &graph.index.records;
    let found = combinations(graph);
    for host in unlisted_hosts(graph, &found, entries) {
        entries.push(model_entry(graph, host, 0, 0));
    }
    let mut by_host: HashMap<usize, Vec<Vec<usize>>> = HashMap::new();
    let Combinations { sets, extras, rigs } = found;
    let listed: HashSet<usize> = entries.iter().map(|e| e.root).collect();
    let chosen = representatives(records, &sets, &extras, &listed);
    let heads = heads_by_name(records);
    let members: HashSet<usize> = sets.iter().flat_map(|meshes| hosts(records, meshes, &HashSet::new())).collect();
    for meshes in &sets {
        for host in hosts(records, meshes, &extras) {
            let mut parts: Vec<usize> = meshes.iter().copied().filter(|&m| m != host).collect();
            parts.sort_by(|&a, &b| natural_cmp(&records[a].path, &records[b].path));
            by_host.entry(host).or_default().push(parts);
        }
    }
    for e in entries.iter_mut().filter(|e| is_mesh(&records[e.root])) {
        let r = &records[e.root];
        let hosted = by_host.contains_key(&e.root);
        e.piece = rigs.contains(&e.root) || match slot_of(r) {
            Some(("body", _)) => false,
            Some(_) => true,
            None => members.contains(&e.root) && !chosen.contains(&e.root),
        };
        if !hosted && e.parts.is_empty() && !e.piece {
            if let Some(head) = matching_head(r, &heads) {
                e.parts.push(head);
                recount(graph, e);
            }
        }
        let Some(mut lists) = by_host.remove(&e.root) else { continue };
        let defined = lists.contains(&e.parts);
        let body = is_body(r) || chosen.contains(&e.root);
        if !defined && !(body && e.parts.is_empty()) {
            lists.push(e.parts.clone());
        }
        let names = labels(records, &lists).into_iter().map(|name| if name.is_empty() { e.name.clone() } else { name });
        let mut variants: Vec<EntryVariant> = names.zip(lists).map(|(name, parts)| EntryVariant { name, parts }).collect();
        variants.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.parts.cmp(&b.parts)));
        let guessed = std::mem::take(&mut e.parts);
        let shared = |v: &EntryVariant| v.parts.iter().filter(|p| guessed.contains(p)).count();
        let rank = |v: &EntryVariant| match v.parts == guessed {
            true if defined => 2,
            true => 0,
            false => 1,
        };
        let haired = |v: &EntryVariant| v.parts.iter().any(|&p| slot_of(&records[p]).is_some_and(|(kind, _)| matches!(kind, "hair" | "head")));
        let skeletons = |m: usize| graph.deps(m).iter().copied().filter(|&d| records[d].has_type("Skeleton")).collect::<HashSet<_>>();
        let rig = skeletons(e.root);
        let foreign = |v: &EntryVariant| v.parts.iter().filter(|&&p| rig.is_disjoint(&skeletons(p))).count();
        let best = variants.iter().enumerate().max_by_key(|(i, v)| (!body && v.parts == guessed, haired(v), shared(v), std::cmp::Reverse(foreign(v)), rank(v), std::cmp::Reverse(*i)));
        e.parts = best.map(|(_, v)| v.parts.clone()).unwrap_or_default();
        if variants.len() > 1 {
            e.variants = variants;
        }
        recount(graph, e);
    }
}

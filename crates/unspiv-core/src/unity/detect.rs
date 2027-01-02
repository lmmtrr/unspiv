use crate::unity::image_uses::UsedImages;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;

use unityfs::AssetManager;

use crate::unreal::scan::HINT_LEVEL;
use crate::catalog::EntryVariant;
use crate::{CatalogEntry, DepGraph, Detector, naming};

use crate::env::references::{BONE_NAME_CLASSES, skinned_bone_names};
use crate::index::{PlacedModel, SubAsset};
use crate::unity::scene_models::distinct;
use crate::unity::scan::{ENGINE_ID, HINT_LIVE2D, HINT_MODEL_FILE, HINT_SPINE};

pub struct Model3dDetector;

pub const KIND_MODEL3D: &str = "model3d";

const RENDERERS: &[&str] = &["SkinnedMeshRenderer", "MeshRenderer"];
const PARTICLES: &str = "ParticleSystem";
const SPRITES: &str = "SpriteRenderer";

impl Detector for Model3dDetector {
    fn detect(&self, graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
        for i in 0..graph.len() {
            let r = &graph.index.records[i];
            if !r.placed.is_empty() {
                continue;
            }
            if !graph.referrers(i).is_empty() && (!is_standalone_character(r) || is_source_of_prefab(graph, i)) {
                continue;
            }
            let has_sprites = r.has_type(SPRITES);
            if r.engine != ENGINE_ID || !r.has_type("GameObject") || !(has_sprites || RENDERERS.iter().any(|t| r.has_type(t))) {
                continue;
            }
            let (files, missing) = graph.closure(i);
            let has = |name: &str| files.iter().any(|&f| graph.index.records[f].has_type(name));
            if !has("Mesh") && !(has_sprites && has("Sprite")) {
                continue;
            }
            if files.iter().any(|&f| is_2d(&graph.index.records[f])) {
                continue;
            }
            out.push(CatalogEntry {
                id: r.path.clone(),
                name: model_name(r),
                kind: KIND_MODEL3D.to_string(),
                engine: ENGINE_ID.to_string(),
                root: i,
                file_count: files.len(),
                missing_count: missing.len(),
                category: Some(model3d_category(r).to_string()),
                parts: Vec::new(),
                object: None,
                unlisted: false,
                scene: None,
                variants: Vec::new(),
                piece: false,
                beside_model: false,
            });
        }
        merge_parts(graph, out);
        merge_named_parts(graph, out);
        offer_heads(graph, out);
        list_prefabs(graph, out);
        list_placed(graph, out);
    }
}

fn list_prefabs(graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
    for (i, r) in graph.index.records.iter().enumerate().filter(|(_, r)| !r.prefabs.is_empty()) {
        let (files, missing) = graph.closure(i);
        out.extend(r.prefabs.iter().map(|prefab| character_entry(r, i, prefab, files.len(), missing.len())));
    }
}

fn list_placed(graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
    let mut folders: BTreeMap<&str, Vec<(usize, &PlacedModel)>> = BTreeMap::new();
    for (i, r) in graph.index.records.iter().enumerate().filter(|(_, r)| !r.placed.is_empty()) {
        folders.entry(r.path.rsplit_once('/').map_or("", |(dir, _)| dir)).or_default().extend(r.placed.iter().map(|p| (i, p)));
    }
    let listed: Vec<(usize, String)> = out.iter().filter(|e| e.category.as_deref() == Some(CATEGORY_CHARACTER)).map(|e| (e.root, e.name.to_lowercase())).collect();
    let is_listed = &|dir: &str, model: &PlacedModel| {
        let name = model.object.name.to_lowercase();
        let is_same = |r: &crate::FileRecord| r.shapes.contains(&model.shape) && (dir.is_empty() || r.path.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/')));
        listed.iter().any(|(root, other)| *other == name && is_same(&graph.index.records[*root]))
    };
    let found: Vec<(usize, &SubAsset)> = folders.into_iter().flat_map(|(dir, placed)| distinct(placed.into_iter()).into_iter().filter(move |(_, p)| !is_listed(dir, p)).map(|(i, p)| (i, &p.object))).collect();
    for (i, object) in found {
        let (files, missing) = graph.closure(i);
        out.push(character_entry(&graph.index.records[i], i, object, files.len(), missing.len()));
    }
}

fn character_entry(r: &crate::FileRecord, root: usize, object: &SubAsset, file_count: usize, missing_count: usize) -> CatalogEntry {
    CatalogEntry { kind: KIND_MODEL3D.to_string(), category: Some(CATEGORY_CHARACTER.to_string()), ..object_entry(r, root, object, file_count, missing_count) }
}

fn is_standalone_character(r: &crate::FileRecord) -> bool {
    model3d_category(r) == CATEGORY_CHARACTER && split_slot(r.file_name()).is_none_or(|(_, slot)| slot == HOST_SLOT)
}

fn model_name(r: &crate::FileRecord) -> String {
    let type_names: Vec<&str> = r.types.iter().map(|(t, _)| t.as_str()).collect();
    naming::record_name(r, &type_names)
}

fn is_source_of_prefab(graph: &DepGraph, i: usize) -> bool {
    graph.referrers(i).iter().any(|&j| is_prefab_of(&graph.index.records[j], &graph.index.records[i]))
}

fn is_prefab_of(r: &crate::FileRecord, source: &crate::FileRecord) -> bool {
    source.has_hint(HINT_MODEL_FILE) && !r.has_hint(HINT_MODEL_FILE) && is_standalone_character(r) && (model_name(r) == model_name(source) || is_longer_name_of_same_rig(r, source))
}

const CLIP_TYPES: &[&str] = &["AnimationClip", "AnimatorController", "AnimatorOverrideController"];

pub fn clips_of_same_model(graph: &DepGraph, root: usize) -> Vec<usize> {
    let records = &graph.index.records;
    let (files, _) = graph.closure(root);
    if files.iter().any(|&i| CLIP_TYPES.iter().any(|t| records[i].has_type(t))) {
        return Vec::new();
    }
    let users = graph.deps(root).iter().filter(|&&i| is_prefab_of(&records[root], &records[i])).flat_map(|&i| graph.referrers(i));
    let clips: BTreeSet<usize> = users.flat_map(|&user| graph.deps(user)).copied().filter(|&i| records[i].has_type("AnimationClip")).collect();
    clips.into_iter().collect()
}

fn is_longer_name_of_same_rig(prefab: &crate::FileRecord, source: &crate::FileRecord) -> bool {
    let (name, source_name) = (model_name(prefab).to_lowercase(), model_name(source).to_lowercase());
    let (words, source_words) = (name_tokens(&name), name_tokens(&source_name));
    source.rig.is_some() && prefab.rig == source.rig && !source_words.is_empty() && source_words.iter().all(|word| words.contains(word))
}

const CREATURE_BONES: u32 = 12;
const SMALL_CREATURE_WORDS: u32 = 3;
const HOST_SLOT: &str = "body";
const HEAD_SLOT: &str = "head";
const PART_SLOTS: &[&str] = &["face", "hair", "head"];
const SWAPPED_SLOT: &str = "hair";
const COSTUME_TOKENS: usize = 2;
const SHARE_DIR: &str = "_shared";

fn is_shared_side(share: &str, folder: &str) -> bool {
    let (a, b): (Vec<&str>, Vec<&str>) = (share.split('/').collect(), folder.split('/').collect());
    let mut differing = a.iter().zip(&b).filter(|(x, y)| x != y);
    a.len() == b.len() && differing.next().is_some_and(|(x, _)| x.eq_ignore_ascii_case(SHARE_DIR)) && differing.next().is_none()
}

struct PartFolders<'a> {
    shares: Vec<&'a str>,
}

impl<'a> PartFolders<'a> {
    fn new(folders: impl Iterator<Item = &'a str>) -> Self {
        let mut shares: Vec<&str> = folders.filter(|f| f.split('/').any(|d| d.eq_ignore_ascii_case(SHARE_DIR))).collect();
        shares.sort_unstable();
        shares.dedup();
        Self { shares }
    }

    fn of(&self, folder: &'a str) -> Vec<&'a str> {
        std::iter::once(folder).chain(self.shares.iter().copied().filter(|s| is_shared_side(s, folder))).collect()
    }
}

pub(super) fn mentions_slot(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    std::iter::once(&HOST_SLOT).chain(PART_SLOTS).any(|slot| path.contains(&format!("_{slot}")))
}

pub(super) fn split_slot(file_name: &str) -> Option<(String, &'static str)> {
    let stem = naming::stem(file_name).to_ascii_lowercase();
    let (prefix, slot) = stem.rsplit_once('_')?;
    let slot = std::iter::once(HOST_SLOT).chain(PART_SLOTS.iter().copied()).find(|s| *s == slot)?;
    (!prefix.is_empty()).then(|| (prefix.to_string(), slot))
}

fn name_tokens(prefix: &str) -> Vec<&str> {
    prefix.split(['-', '_']).filter(|t| !t.is_empty()).collect()
}

fn hair_variants<'a>(
    name: &str,
    tokens: &[&str],
    chosen: &[usize],
    slot_of: impl Fn(usize) -> Option<&'static str>,
    hairs: impl Iterator<Item = (usize, &'a str)>,
) -> Vec<EntryVariant> {
    let owner = &tokens[..tokens.len().saturating_sub(COSTUME_TOKENS)];
    if owner.is_empty() {
        return Vec::new();
    }
    let at = chosen.iter().position(|&i| slot_of(i) == Some(SWAPPED_SLOT));
    let mut variants: Vec<EntryVariant> = hairs
        .filter_map(|(hair, prefix)| {
            let style = name_tokens(prefix).strip_prefix(owner)?.join("-");
            let mut parts = chosen.to_vec();
            match at {
                Some(at) => parts[at] = hair,
                None => parts.push(hair),
            }
            Some(EntryVariant { name: if style.is_empty() { prefix.to_string() } else { style }, parts })
        })
        .collect();
    if at.is_none() {
        variants.push(EntryVariant { name: name.to_string(), parts: chosen.to_vec() });
    }
    variants.sort_by(|a, b| crate::catalog::natural_cmp(&a.name, &b.name).then_with(|| a.parts.cmp(&b.parts)));
    if variants.len() > 1 { variants } else { Vec::new() }
}

fn merge_parts(graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
    let records = &graph.index.records;
    let folder_of = |i: usize| records[i].path.rsplit_once('/').map_or("", |(d, _)| d);
    let hosts: Vec<(usize, String)> = out
        .iter()
        .enumerate()
        .filter(|(_, e)| e.kind == KIND_MODEL3D && e.engine == ENGINE_ID && e.parts.is_empty())
        .filter_map(|(n, e)| match split_slot(records[e.root].file_name())? {
            (prefix, HOST_SLOT) => Some((n, prefix)),
            _ => None,
        })
        .collect();
    if hosts.is_empty() {
        return;
    }
    let parts: Vec<(usize, String, &'static str)> = records
        .iter()
        .enumerate()
        .filter(|(_, r)| r.engine == ENGINE_ID && r.has_type("GameObject") && RENDERERS.iter().any(|t| r.has_type(t)))
        .filter_map(|(i, r)| match split_slot(r.file_name())? {
            (_, HOST_SLOT) => None,
            (prefix, slot) => Some((i, prefix, slot)),
        })
        .collect();
    let part_folders = PartFolders::new(parts.iter().map(|(i, _, _)| folder_of(*i)));
    let host_prefixes: HashSet<(&str, &str)> =
        hosts.iter().flat_map(|(n, p)| part_folders.of(folder_of(out[*n].root)).into_iter().map(move |f| (f, p.as_str()))).collect();
    let mut merged: HashSet<usize> = HashSet::new();
    let mut assigned: Vec<(usize, Vec<usize>, Vec<EntryVariant>)> = Vec::new();
    for (host, prefix) in &hosts {
        let folders = part_folders.of(folder_of(out[*host].root));
        let tokens = name_tokens(prefix);
        let mut chosen: Vec<usize> = Vec::new();
        for slot in PART_SLOTS {
            let found = folders.iter().find_map(|&folder| {
                let same_folder = || parts.iter().filter(|(i, _, s)| s == slot && folder_of(*i) == folder);
                let exact = same_folder().find(|(_, p, _)| p == prefix).map(|(i, _, _)| *i);
                let shared = || {
                    same_folder()
                        .filter(|(_, p, _)| !host_prefixes.contains(&(folder, p.as_str())))
                        .map(|(i, p, _)| (*i, name_tokens(p).iter().zip(&tokens).take_while(|(a, b)| a == b).count()))
                        .filter(|(_, common)| *common > 0 && *common + COSTUME_TOKENS >= tokens.len())
                        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| crate::catalog::natural_cmp(&records[b.0].path, &records[a.0].path)))
                        .map(|(i, _)| i)
                };
                exact.or_else(shared)
            });
            chosen.extend(found);
        }
        if chosen.is_empty() {
            continue;
        }
        merged.extend(&chosen);
        let slot_of = |i: usize| parts.iter().find(|(p, _, _)| *p == i).map(|(_, _, slot)| *slot);
        let mut styles: HashSet<&str> = HashSet::new();
        let hairs = folders
            .iter()
            .flat_map(|&folder| parts.iter().filter(move |(i, _, slot)| *slot == SWAPPED_SLOT && folder_of(*i) == folder))
            .map(|(i, p, _)| (*i, p.as_str()))
            .filter(|(_, p)| styles.insert(*p));
        let variants = hair_variants(&out[*host].name, &tokens, &chosen, slot_of, hairs);
        assigned.push((*host, chosen, variants));
    }
    for (host, chosen, variants) in assigned {
        let e = &mut out[host];
        e.parts = chosen;
        e.variants = variants;
        e.category = Some(CATEGORY_CHARACTER.to_string());
        let (files, missing) = e.closure(graph);
        e.file_count = files.len();
        e.missing_count = missing.len();
    }
    let part_files: HashSet<usize> = parts.iter().map(|(i, _, _)| *i).collect();
    out.retain(|e| e.kind != KIND_MODEL3D || !merged.contains(&e.root));
    for e in out.iter_mut() {
        if e.kind == KIND_MODEL3D && part_files.contains(&e.root) {
            e.category = Some(CATEGORY_OTHER.to_string());
        }
    }
}

fn merge_named_parts(graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
    let records = &graph.index.records;
    let mut hosts: Vec<(usize, &str, Vec<(String, &str)>)> = Vec::new();
    let mut parts: Vec<(usize, &str, Vec<(String, &str)>)> = Vec::new();
    for (n, e) in out.iter().enumerate() {
        let r = &records[e.root];
        if e.kind != KIND_MODEL3D || e.engine != ENGINE_ID || !e.parts.is_empty() || r.slot_prefabs.is_empty() {
            continue;
        }
        let folder = r.path.rsplit_once('/').map_or("", |(d, _)| d);
        let slots: Vec<(String, &str)> = r.slot_prefabs.iter().filter_map(|p| split_slot(p)).collect();
        let is_host = slots.iter().any(|(_, slot)| *slot == HOST_SLOT);
        if is_host { &mut hosts } else { &mut parts }.push((n, folder, slots));
    }
    let part_folders = PartFolders::new(parts.iter().map(|(_, f, _)| *f));
    let mut merged: HashSet<usize> = HashSet::new();
    for (host, folder, slots) in &hosts {
        let folders = part_folders.of(folder);
        let has = |prefix: &str, slot: &str| slots.iter().any(|(p, s)| p == prefix && *s == slot);
        let chosen: Vec<usize> = parts
            .iter()
            .filter(|(_, f, wanted)| folders.contains(f) && wanted.iter().all(|(p, s)| has(p, HOST_SLOT) && !has(p, s)))
            .map(|(n, _, _)| out[*n].root)
            .collect();
        if chosen.is_empty() {
            continue;
        }
        merged.extend(&chosen);
        let e = &mut out[*host];
        e.parts = chosen;
        e.category = Some(CATEGORY_CHARACTER.to_string());
        let (files, missing) = e.closure(graph);
        e.file_count = files.len();
        e.missing_count = missing.len();
    }
    out.retain(|e| e.kind != KIND_MODEL3D || !merged.contains(&e.root));
}

struct SlottedName {
    family: String,
    slot: String,
    rest: Vec<String>,
}

fn slotted_names(file_name: &str) -> Vec<SlottedName> {
    let stem = naming::stem(file_name).to_ascii_lowercase();
    let tokens: Vec<&str> = stem.split('_').filter(|t| !t.is_empty()).collect();
    let rest = |at: usize| tokens[at + 1..].iter().map(|t| t.to_string()).collect();
    (1..tokens.len().saturating_sub(1)).map(|at| SlottedName { family: tokens[..at].join("_"), slot: tokens[at].to_string(), rest: rest(at) }).collect()
}

fn offer_heads(graph: &DepGraph, out: &mut [CatalogEntry]) {
    let records = &graph.index.records;
    let folder_of = |e: &CatalogEntry| records[e.root].path.rsplit_once('/').map_or("", |(d, _)| d);
    let names: Vec<(usize, SlottedName)> = out
        .iter()
        .enumerate()
        .filter(|(_, e)| e.kind == KIND_MODEL3D && e.engine == ENGINE_ID && e.parts.is_empty() && records[e.root].has_type("SkinnedMeshRenderer"))
        .flat_map(|(n, e)| slotted_names(records[e.root].file_name()).into_iter().map(move |name| (n, name)))
        .collect();
    let part_folders = PartFolders::new(names.iter().map(|(n, _)| folder_of(&out[*n])));
    let mut heads: HashMap<(&str, &str), Vec<(usize, &SlottedName)>> = HashMap::new();
    for (n, name) in names.iter().filter(|(_, name)| name.slot == HEAD_SLOT) {
        heads.entry((folder_of(&out[*n]), &name.family)).or_default().push((*n, name));
    }
    let mut offers: Vec<(usize, Vec<EntryVariant>)> = Vec::new();
    let mut pieces: HashSet<usize> = HashSet::new();
    for (host, body) in names.iter().filter(|(n, name)| name.slot == HOST_SLOT && out[*n].category.as_deref() == Some(CATEGORY_CHARACTER)) {
        let folders = part_folders.of(folder_of(&out[*host]));
        let heads: Vec<&(usize, &SlottedName)> = folders.iter().filter_map(|f| heads.get(&(*f, body.family.as_str()))).flatten().collect();
        if heads.is_empty() {
            continue;
        }
        let worn: Vec<usize> = names
            .iter()
            .filter(|(n, name)| name.family == body.family && name.slot != HOST_SLOT && name.slot != HEAD_SLOT && name.rest[0] == body.rest[0] && folders.contains(&folder_of(&out[*n])))
            .map(|(n, _)| *n)
            .collect();
        let with = |head: Option<usize>| head.into_iter().chain(worn.iter().copied()).map(|n| out[n].root).collect();
        let mut variants: Vec<EntryVariant> = heads.iter().map(|(n, head)| EntryVariant { name: head.rest.join("_"), parts: with(Some(*n)) }).collect();
        variants.sort_by(|a, b| crate::catalog::natural_cmp(&a.name, &b.name).then_with(|| a.parts.cmp(&b.parts)));
        variants.push(EntryVariant { name: out[*host].name.clone(), parts: with(None) });
        pieces.extend(heads.iter().map(|(n, _)| *n).chain(worn.iter().copied()));
        offers.push((*host, variants));
    }
    for n in pieces {
        out[n].piece = true;
    }
    for (host, variants) in offers {
        let e = &mut out[host];
        e.parts = variants[0].parts.clone();
        e.variants = variants;
        let (files, missing) = e.closure(graph);
        e.file_count = files.len();
        e.missing_count = missing.len();
    }
}

pub fn merge_models(graph: &DepGraph, entries: &mut Vec<CatalogEntry>) {
    let models: Vec<usize> = (0..entries.len()).filter(|&n| entries[n].kind == KIND_MODEL3D && entries[n].engine == ENGINE_ID).collect();
    if models.iter().any(|&n| entries[n].piece) {
        let offers: Vec<usize> = models.iter().map(|&n| entries[n].variants.len()).filter(|&count| count > 0).collect();
        if offers.len() > 1 || offers.iter().any(|&count| count > 2) {
            entries.retain(|e| !e.piece);
            return;
        }
    }
    merge_into_host(graph, entries, models);
}

pub fn merge_folder_models(graph: &DepGraph, entries: &mut Vec<CatalogEntry>, folder: &Path) {
    let bones = |i: usize| {
        let path = graph.index.abs_path(&graph.index.records[i]);
        std::panic::catch_unwind(|| AssetManager::open_classes(&path, &BONE_NAME_CLASSES).map(|am| skinned_bone_names(&am)).unwrap_or_default()).unwrap_or_default()
    };
    merge_folder_models_by(graph, entries, folder, bones);
}

pub fn merge_folder_models_by(graph: &DepGraph, entries: &mut Vec<CatalogEntry>, folder: &Path, bones: impl Fn(usize) -> Vec<HashSet<String>>) {
    let records = &graph.index.records;
    let models: Vec<usize> = (0..entries.len())
        .filter(|&n| entries[n].kind == KIND_MODEL3D && entries[n].engine == ENGINE_ID)
        .filter(|&n| graph.index.abs_path(&records[entries[n].root]).parent() == Some(folder))
        .collect();
    let (hosts, parts): (Vec<usize>, Vec<usize>) = models.iter().copied().partition(|&n| records[entries[n].root].has_type("Animator"));
    if hosts.len() != 1 || parts.is_empty() || !parts.iter().all(|&n| records[entries[n].root].has_type("SkinnedMeshRenderer")) {
        return;
    }
    let host_bones: HashSet<String> = bones(entries[hosts[0]].root).into_iter().flatten().collect();
    let fits = |n: usize| {
        let skins = bones(entries[n].root);
        !skins.is_empty() && skins.iter().all(|skin| !skin.is_disjoint(&host_bones))
    };
    if !host_bones.is_empty() && parts.iter().all(|&n| fits(n)) {
        merge_into_host(graph, entries, models);
    }
}

fn merge_into_host(graph: &DepGraph, entries: &mut Vec<CatalogEntry>, models: Vec<usize>) {
    let records = &graph.index.records;
    if models.len() < 2 {
        return;
    }
    let rank = |n: usize| {
        let r = &records[entries[n].root];
        (r.has_type("Animator"), r.type_count("Transform"))
    };
    let host = models.iter().copied().max_by(|&a, &b| rank(a).cmp(&rank(b)).then_with(|| crate::catalog::natural_cmp(&records[entries[b].root].path, &records[entries[a].root].path))).unwrap();
    let mut parts = entries[host].parts.clone();
    for &n in models.iter().filter(|&&n| n != host) {
        for p in std::iter::once(entries[n].root).chain(entries[n].parts.iter().copied()) {
            if p != entries[host].root && !parts.contains(&p) {
                parts.push(p);
            }
        }
    }
    let e = &mut entries[host];
    e.parts = parts;
    e.variants = Vec::new();
    e.category = Some(CATEGORY_CHARACTER.to_string());
    let (files, missing) = e.closure(graph);
    e.file_count = files.len();
    e.missing_count = missing.len();
    let keep = entries[host].id.clone();
    let drop: HashSet<String> = models.iter().map(|&n| entries[n].id.clone()).filter(|id| *id != keep).collect();
    entries.retain(|e| !drop.contains(&e.id));
}

pub const CATEGORY_CHARACTER: &str = "character";
pub const CATEGORY_OTHER: &str = "other";
pub const CATEGORY_2D: &str = "2d";
pub const CATEGORY_ASSET: &str = "asset";
pub const CATEGORY_HIDDEN: &str = "hidden";

pub fn hide_other_models(entries: &mut [CatalogEntry], keep: impl Fn(&CatalogEntry) -> bool) {
    let is_character = |e: &CatalogEntry| e.category.as_deref() == Some(CATEGORY_CHARACTER);
    if !entries.iter().any(|e| e.kind == KIND_MODEL3D && is_character(e)) {
        return;
    }
    for e in entries.iter_mut().filter(|e| e.kind == KIND_MODEL3D && !is_character(e) && !keep(e)) {
        e.category = Some(CATEGORY_HIDDEN.to_string());
    }
}

pub fn is_hidden(e: &CatalogEntry) -> bool {
    e.category.as_deref() == Some(CATEGORY_HIDDEN)
}

pub fn model3d_category(r: &crate::FileRecord) -> &'static str {
    let n = |t: &str| r.type_count(t);
    let is_character = n("PlayableDirector") == 0
        && n("MeshRenderer") < 100
        && n("SkinnedMeshRenderer") > 0
        && n("Animator") + n("Animation") > 0
        && n("Transform") >= 50
        && n(PARTICLES) * 2 <= n("Transform")
        && r.rig.as_ref().is_none_or(is_creature);
    if is_character {
        CATEGORY_CHARACTER
    } else if is_sprite_scene(r) {
        CATEGORY_2D
    } else {
        CATEGORY_OTHER
    }
}

pub(super) fn is_creature(rig: &crate::index::Rig) -> bool {
    (rig.bones >= CREATURE_BONES || rig.body_words >= SMALL_CREATURE_WORDS) && (rig.body_words > 0 || rig.avatar)
}

fn is_sprite_scene(r: &crate::FileRecord) -> bool {
    r.has_type(SPRITES) && !RENDERERS.iter().any(|t| r.has_type(t))
}

fn is_2d(r: &crate::FileRecord) -> bool {
    r.has_hint(HINT_LIVE2D) || r.has_hint(HINT_SPINE) || is_ugui_sprite(r)
}

fn is_ugui_sprite(r: &crate::FileRecord) -> bool {
    r.has_type("Sprite") && r.has_type("SpriteAtlas") && r.has_type("RectTransform")
}

pub const KIND_SPINE: &str = "spine";
pub const KIND_LIVE2D: &str = "live2d";
pub const KIND_UGUI: &str = "ugui";

pub struct Model2dDetector;

impl Detector for Model2dDetector {
    fn detect(&self, graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
        let kinds: [(&str, fn(&crate::FileRecord) -> bool); 3] = [
            (KIND_LIVE2D, |r| r.has_hint(HINT_LIVE2D)),
            (KIND_SPINE, |r| r.has_hint(HINT_SPINE)),
            (KIND_UGUI, is_ugui_sprite),
        ];
        let mut taken = vec![false; graph.len()];
        let loose = loose_spines(graph);
        for &skeleton in loose.values().map(|parts| &parts[0]) {
            taken[skeleton] = true;
        }
        for (kind, matches) in kinds {
            let candidates: Vec<usize> = (0..graph.len())
                .filter(|&i| !taken[i] && graph.index.records[i].engine == ENGINE_ID && matches(&graph.index.records[i]))
                .collect();
            let closures: Vec<(usize, Vec<usize>, Vec<String>)> =
                candidates.iter().map(|&i| { let (f, m) = graph.closure(i); (i, f, m) }).collect();
            for (i, files, missing) in &closures {
                let inner = closures
                    .iter()
                    .any(|(j, other, _)| j != i && other.contains(i) && (!files.contains(j) || j < i));
                if inner {
                    continue;
                }
                taken[*i] = true;
                let r = &graph.index.records[*i];
                let type_names: Vec<&str> = r.types.iter().map(|(t, _)| t.as_str()).collect();
                let parts = if kind == KIND_SPINE { loose.get(i).cloned().unwrap_or_default() } else { Vec::new() };
                let (files, missing) = if parts.is_empty() { (files.clone(), missing.clone()) } else { graph.closure_many(&[&[*i], parts.as_slice()].concat()) };
                let entry = CatalogEntry {
                    id: r.path.clone(),
                    name: naming::record_name(r, &type_names),
                    kind: kind.to_string(),
                    engine: ENGINE_ID.to_string(),
                    root: *i,
                    file_count: files.len(),
                    missing_count: missing.len(),
                    category: Some(CATEGORY_2D.to_string()),
                    parts,
                    object: None,
                    unlisted: false,
                    scene: None,
                    variants: Vec::new(),
                    piece: false,
                    beside_model: false,
                };
                let scenes = match kind {
                    KIND_SPINE => skeleton_stems(r),
                    KIND_LIVE2D if !r.has_hint(HINT_SPINE) => r.skeletons.clone(),
                    _ => Vec::new(),
                };
                if scenes.len() < 2 {
                    out.push(entry);
                    continue;
                }
                out.extend(scenes.into_iter().map(|stem| CatalogEntry { id: format!("{}#{}", r.path, stem), name: stem.clone(), scene: Some(stem), ..entry.clone() }));
            }
        }
    }
}

const SKELETON_SUFFIXES: &[&str] = &[".skel", ".skl", ".json"];
const ATLAS_SUFFIX: &str = ".atlas";

fn loose_spines(graph: &DepGraph) -> HashMap<usize, Vec<usize>> {
    let records = &graph.index.records;
    let place = |r: &crate::FileRecord| {
        let folder = r.path.rsplit_once('/').map_or("", |(d, _)| d).to_string();
        (folder, naming::stem(r.file_name()).to_ascii_lowercase())
    };
    let atlases: Vec<(usize, String, String)> = records
        .iter()
        .enumerate()
        .filter(|(_, r)| r.engine == ENGINE_ID && r.has_hint(HINT_SPINE) && r.skeletons.is_empty())
        .filter_map(|(i, r)| {
            let (folder, stem) = place(r);
            Some((i, folder, stem.strip_suffix(ATLAS_SUFFIX).filter(|base| !base.is_empty())?.to_string()))
        })
        .collect();
    if atlases.is_empty() {
        return HashMap::new();
    }
    let files: HashMap<(String, String), usize> =
        records.iter().enumerate().filter(|(_, r)| r.engine == ENGINE_ID && (r.has_type("TextAsset") || r.has_type("Texture2D"))).map(|(i, r)| (place(r), i)).collect();
    atlases
        .into_iter()
        .filter_map(|(atlas, folder, base)| {
            let find = |suffix: &str| files.get(&(folder.clone(), format!("{base}{suffix}"))).copied();
            let skeleton = SKELETON_SUFFIXES.iter().filter_map(|suffix| find(suffix)).find(|&i| records[i].has_type("TextAsset"))?;
            let image = find("").filter(|&i| records[i].has_type("Texture2D"));
            Some((atlas, std::iter::once(skeleton).chain(image).collect()))
        })
        .collect()
}

fn skeleton_stems(r: &crate::FileRecord) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    r.skeletons
        .iter()
        .map(|name| naming::skeleton_stem(name).to_string())
        .filter(|stem| !stem.is_empty() && seen.insert(stem.to_ascii_lowercase()))
        .collect()
}

pub const KIND_ASSETS: &str = "assets";

pub const UNITY_VIEW_ORDER: &[(i32, &str, &str)] = &[
    (83, "AudioClip", "audio"),
    (329, "VideoClip", "video"),
    (152, "MovieTexture", "video"),
    (28, "Texture2D", "image"),
    (213, "Sprite", "sprite"),
    (49, "TextAsset", "text"),
    (114, "MonoBehaviour", "monobehaviour"),
    (48, "Shader", "text"),
    (74, "AnimationClip", "text"),
    (89, "Cubemap", "image"),
    (187, "Texture2DArray", "image"),
    (188, "CubemapArray", "image"),
    (117, "Texture3D", "image"),
];

pub const UNREAL_VIEW_ORDER: &[(&str, &str)] = &[
    ("SoundWave", "audio"),
    ("FileMediaSource", "video"),
    ("Texture2D", "image"),
    ("TextureCube", "image"),
    ("Texture2DArray", "image"),
    ("StringTable", "text"),
    ("DataTable", "data"),
    ("CurveTable", "data"),
];

pub fn is_unreal_viewable(class: &str) -> bool {
    UNREAL_VIEW_ORDER.iter().any(|(t, _)| *t == class)
}

fn view_media(r: &crate::FileRecord) -> Option<&'static str> {
    if r.engine == ENGINE_ID {
        UNITY_VIEW_ORDER.iter().find(|(_, t, _)| r.has_type(t)).map(|(_, _, m)| *m)
    } else if r.engine == crate::unreal::ENGINE_ID {
        UNREAL_VIEW_ORDER.iter().find(|(t, _)| r.has_type(t)).map(|(_, m)| *m)
    } else {
        None
    }
}

pub fn is_viewable(r: &crate::FileRecord) -> bool {
    view_media(r).is_some()
}

pub fn asset_media(r: &crate::FileRecord) -> &'static str {
    view_media(r).unwrap_or("data")
}

pub fn sub_asset_media(class_id: i32) -> &'static str {
    UNITY_VIEW_ORDER.iter().find(|(c, _, _)| *c == class_id).map_or("data", |(_, _, m)| m)
}

pub fn entry_media(e: &CatalogEntry, r: &crate::FileRecord) -> &'static str {
    if let Some(o) = &e.object {
        return sub_asset_media(o.class_id);
    }
    if e.unlisted {
        return "monobehaviour";
    }
    match asset_media(r) {
        "data" if r.engine == ENGINE_ID => "monobehaviour",
        m => m,
    }
}

pub const UNLISTED_SUFFIX: &str = "monobehaviour";

fn object_entry(r: &crate::FileRecord, root: usize, o: &crate::index::SubAsset, file_count: usize, missing_count: usize) -> CatalogEntry {
    CatalogEntry {
        id: format!("{}#{}#{}", r.path, o.file, o.path_id),
        name: o.name.clone(),
        kind: KIND_ASSETS.to_string(),
        engine: r.engine.clone(),
        root,
        file_count,
        missing_count,
        category: Some(CATEGORY_ASSET.to_string()),
        parts: Vec::new(),
        object: Some(o.clone()),
        unlisted: false,
        scene: None,
        variants: Vec::new(),
        piece: false,
        beside_model: false,
    }
}

pub struct AssetFileDetector;

impl Detector for AssetFileDetector {
    fn detect(&self, graph: &DepGraph, out: &mut Vec<CatalogEntry>) {
        let used = UsedImages::new(graph);
        let mut covered = vec![false; graph.len()];
        let mut closed = vec![false; graph.len()];
        for e in out.iter() {
            covered[e.root] = true;
            let root = &graph.index.records[e.root];
            if root.has_hint(HINT_LEVEL) || (e.kind == KIND_MODEL3D && is_sprite_scene(root)) {
                closed[e.root] = true;
                continue;
            }
            let files = e.closure(graph).0;
            let is_loose_spine = e.kind == KIND_SPINE && !e.parts.is_empty();
            let is_closed = e.kind == KIND_UGUI || is_loose_spine || !used.knows(graph, &files);
            for f in files {
                covered[f] = true;
                closed[f] |= is_closed;
            }
        }
        for (i, r) in graph.index.records.iter().enumerate() {
            if closed[i] || !is_viewable(r) {
                continue;
            }
            let unused = if covered[i] { used.unused_in(r) } else { Vec::new() };
            if covered[i] && unused.is_empty() {
                continue;
            }
            let (files, missing) = graph.closure(i);
            if covered[i] {
                out.extend(unused.into_iter().map(|o| CatalogEntry { beside_model: true, ..object_entry(r, i, &r.objects[o], files.len(), missing.len()) }));
                continue;
            }
            if !r.objects.is_empty() {
                out.extend(r.objects.iter().map(|o| object_entry(r, i, o, files.len(), missing.len())));
                let listed = r.objects.iter().filter(|o| o.class_id == 114).count() as u32;
                if r.engine == ENGINE_ID && r.type_count("MonoBehaviour") > listed {
                    out.push(CatalogEntry {
                        id: format!("{}#{}", r.path, UNLISTED_SUFFIX),
                        name: naming::record_name(r, &["MonoBehaviour"]),
                        kind: KIND_ASSETS.to_string(),
                        engine: r.engine.clone(),
                        root: i,
                        file_count: files.len(),
                        missing_count: missing.len(),
                        category: Some(CATEGORY_ASSET.to_string()),
                        parts: Vec::new(),
                        object: None,
                        unlisted: true,
                        scene: None,
                        variants: Vec::new(),
                        piece: false,
                        beside_model: false,
                    });
                }
                continue;
            }
            let type_names: Vec<&str> = r.types.iter().map(|(t, _)| t.as_str()).collect();
            out.push(CatalogEntry {
                id: r.path.clone(),
                name: naming::record_name(r, &type_names),
                kind: KIND_ASSETS.to_string(),
                engine: r.engine.clone(),
                root: i,
                file_count: files.len(),
                missing_count: missing.len(),
                category: Some(CATEGORY_ASSET.to_string()),
                parts: Vec::new(),
                object: None,
                unlisted: false,
                scene: None,
                variants: Vec::new(),
                piece: false,
                beside_model: false,
            });
        }
    }
}

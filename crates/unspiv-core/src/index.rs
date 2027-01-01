use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const INDEX_FORMAT: u32 = 21;
pub const CRI_FORMAT: u32 = 21;
pub const SCENE_MODELS_FORMAT: u32 = 20;
pub const PREFABS_FORMAT: u32 = 17;
pub const MODEL_FILE_FORMAT: u32 = 16;
pub const IMAGE_USES_FORMAT: u32 = 15;
pub const LIVE2D_FORMAT: u32 = 14;
pub const RIG_FORMAT: u32 = 13;
const OLDEST_FORMAT: u32 = 12;

const MAGIC: &[u8; 8] = b"UNSPVIDX";

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FileRecord {
    pub path: String,
    pub size: u64,
    pub mtime: i64,
    pub engine: String,
    pub provides: Vec<String>,
    pub requires: Vec<String>,
    pub types: Vec<(String, u32)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub objects: Vec<SubAsset>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skeletons: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub slot_prefabs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rig: Option<Rig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub meshes: Vec<SkinnedMesh>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unset_meshes: Vec<UnsetMesh>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_uses: Vec<ImageUse>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prefabs: Vec<SubAsset>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub placed: Vec<PlacedModel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shapes: Vec<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubAsset {
    pub file: String,
    pub path_id: i64,
    pub class_id: i32,
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlacedModel {
    pub object: SubAsset,
    pub active: bool,
    pub looks: u64,
    pub shape: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rig {
    pub bones: u32,
    pub body_words: u32,
    pub avatar: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkinnedMesh {
    pub name: String,
    pub bones: u32,
    pub size: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct UnsetMesh {
    pub name: String,
    pub bones: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ImageUse {
    pub key: u32,
    pub path_id: i64,
}

impl FileRecord {
    pub fn key_at(&self, key: u32) -> Option<&str> {
        self.provides.iter().chain(&self.requires).nth(key as usize).map(String::as_str)
    }

    pub fn file_name(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or(&self.path)
    }

    pub fn type_count(&self, name: &str) -> u32 {
        self.types.iter().find(|(t, _)| t == name).map_or(0, |(_, n)| *n)
    }

    pub fn is_player_data(&self) -> bool {
        self.provides.len() > 1 && self.provides.iter().any(|p| p == unityfs::player::GLOBALS)
    }

    pub fn is_player_root(&self) -> bool {
        self.is_player_data() || unityfs::player::is_globals(self.file_name())
    }

    pub fn has_type(&self, name: &str) -> bool {
        self.type_count(name) > 0
    }

    pub fn has_hint(&self, hint: &str) -> bool {
        self.hints.iter().any(|h| h == hint)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IgnoredFile {
    pub path: String,
    pub size: u64,
    pub mtime: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cri: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Index {
    pub format: u32,
    pub root: PathBuf,
    pub records: Vec<FileRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignored: Vec<IgnoredFile>,
}

impl Index {
    pub fn load(cache_file: &Path) -> Option<Index> {
        let bytes = std::fs::read(cache_file).ok()?;
        let index = decode(&bytes)?;
        Some(index)
    }

    pub fn save(&self, cache_file: &Path) -> std::io::Result<()> {
        if let Some(dir) = cache_file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = cache_file.with_extension("tmp");
        std::fs::write(&tmp, encode(self))?;
        std::fs::rename(tmp, cache_file)?;
        let _ = std::fs::remove_file(cache_file.with_extension("json"));
        Ok(())
    }

    pub fn abs_path(&self, record: &FileRecord) -> PathBuf {
        self.root.join(&record.path)
    }
}

pub fn default_cache_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("XDG_CACHE_HOME"))
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("unspiv").join("index")
}

pub fn cache_file_in(dir: &Path, root: &Path) -> PathBuf {
    let key = root.to_string_lossy().to_lowercase();
    dir.join(format!("{:016x}.bin", fnv1a(key.as_bytes())))
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

pub(crate) struct Writer(pub(crate) Vec<u8>);

impl Writer {
    pub(crate) fn uint(&mut self, mut v: u64) {
        while v >= 0x80 {
            self.0.push(v as u8 | 0x80);
            v >>= 7;
        }
        self.0.push(v as u8);
    }

    pub(crate) fn int(&mut self, v: i64) {
        self.uint(((v << 1) ^ (v >> 63)) as u64);
    }

    pub(crate) fn str(&mut self, s: &str) {
        self.uint(s.len() as u64);
        self.0.extend_from_slice(s.as_bytes());
    }

    fn opt_str(&mut self, s: &Option<String>) {
        match s {
            Some(s) => {
                self.0.push(1);
                self.str(s);
            }
            None => self.0.push(0),
        }
    }

    pub(crate) fn strs(&mut self, v: &[String]) {
        self.uint(v.len() as u64);
        for s in v {
            self.str(s);
        }
    }
}

pub(crate) struct Reader<'a> {
    pub(crate) bytes: &'a [u8],
    pub(crate) pos: usize,
}

impl Reader<'_> {
    pub(crate) fn byte(&mut self) -> Option<u8> {
        let b = *self.bytes.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }

    pub(crate) fn uint(&mut self) -> Option<u64> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let b = self.byte()?;
            v |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return Some(v);
            }
        }
        None
    }

    fn u32(&mut self) -> Option<u32> {
        u32::try_from(self.uint()?).ok()
    }

    pub(crate) fn int(&mut self) -> Option<i64> {
        let v = self.uint()?;
        Some((v >> 1) as i64 ^ -((v & 1) as i64))
    }

    fn len(&mut self) -> Option<usize> {
        usize::try_from(self.uint()?).ok().filter(|&n| n <= self.bytes.len() - self.pos)
    }

    pub(crate) fn str(&mut self) -> Option<String> {
        let n = self.len()?;
        let s = std::str::from_utf8(&self.bytes[self.pos..self.pos + n]).ok()?.to_owned();
        self.pos += n;
        Some(s)
    }

    fn opt_str(&mut self) -> Option<Option<String>> {
        match self.byte()? {
            0 => Some(None),
            1 => self.str().map(Some),
            _ => None,
        }
    }

    pub(crate) fn list<T>(&mut self, mut item: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let n = self.len()?;
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            out.push(item(self)?);
        }
        Some(out)
    }

    pub(crate) fn strs(&mut self) -> Option<Vec<String>> {
        self.list(Self::str)
    }
}

fn encode(index: &Index) -> Vec<u8> {
    let mut w = Writer(Vec::with_capacity(1 << 20));
    w.0.extend_from_slice(MAGIC);
    w.uint(u64::from(index.format));
    w.str(&index.root.to_string_lossy());
    w.uint(index.records.len() as u64);
    for r in &index.records {
        w.str(&r.path);
        w.uint(r.size);
        w.int(r.mtime);
        w.str(&r.engine);
        w.strs(&r.provides);
        w.strs(&r.requires);
        w.uint(r.types.len() as u64);
        for (name, count) in &r.types {
            w.str(name);
            w.uint(u64::from(*count));
        }
        w.strs(&r.hints);
        w.opt_str(&r.asset_name);
        encode_objects(&mut w, &r.objects);
        w.strs(&r.skeletons);
        w.strs(&r.slot_prefabs);
        if index.format >= RIG_FORMAT {
            encode_rig(&mut w, r);
        }
        if index.format >= IMAGE_USES_FORMAT {
            w.uint(r.image_uses.len() as u64);
            for u in &r.image_uses {
                w.uint(u64::from(u.key));
                w.int(u.path_id);
            }
        }
        if index.format >= PREFABS_FORMAT {
            encode_objects(&mut w, &r.prefabs);
        }
        if index.format >= SCENE_MODELS_FORMAT {
            w.uint(r.placed.len() as u64);
            for p in &r.placed {
                encode_object(&mut w, &p.object);
                w.uint(u64::from(p.active));
                w.uint(p.looks);
                w.uint(p.shape);
            }
            w.uint(r.shapes.len() as u64);
            r.shapes.iter().for_each(|&s| w.uint(s));
        }
        w.opt_str(&r.error);
    }
    w.uint(index.ignored.len() as u64);
    for f in &index.ignored {
        w.str(&f.path);
        w.uint(f.size);
        w.int(f.mtime);
        if index.format >= CRI_FORMAT {
            w.opt_str(&f.cri);
        }
    }
    w.0
}

fn encode_objects(w: &mut Writer, objects: &[SubAsset]) {
    w.uint(objects.len() as u64);
    objects.iter().for_each(|o| encode_object(w, o));
}

fn encode_object(w: &mut Writer, o: &SubAsset) {
    w.str(&o.file);
    w.int(o.path_id);
    w.int(i64::from(o.class_id));
    w.str(&o.name);
}

fn decode_object(r: &mut Reader) -> Option<SubAsset> {
    Some(SubAsset { file: r.str()?, path_id: r.int()?, class_id: i32::try_from(r.int()?).ok()?, name: r.str()? })
}

fn decode_objects(r: &mut Reader) -> Option<Vec<SubAsset>> {
    r.list(decode_object)
}

fn encode_rig(w: &mut Writer, r: &FileRecord) {
    w.uint(u64::from(r.rig.is_some()));
    if let Some(rig) = &r.rig {
        w.uint(u64::from(rig.bones));
        w.uint(u64::from(rig.body_words));
        w.uint(u64::from(rig.avatar));
    }
    w.uint(r.meshes.len() as u64);
    for m in &r.meshes {
        w.str(&m.name);
        w.uint(u64::from(m.bones));
        w.uint(m.size);
    }
    w.uint(r.unset_meshes.len() as u64);
    for m in &r.unset_meshes {
        w.str(&m.name);
        w.uint(u64::from(m.bones));
    }
}

fn decode(bytes: &[u8]) -> Option<Index> {
    let mut r = Reader { bytes: bytes.strip_prefix(MAGIC)?, pos: 0 };
    let format = u32::try_from(r.uint()?).ok()?;
    if !(OLDEST_FORMAT..=INDEX_FORMAT).contains(&format) {
        return None;
    }
    let has_rig = format >= RIG_FORMAT;
    let has_image_uses = format >= IMAGE_USES_FORMAT;
    let has_prefabs = format >= PREFABS_FORMAT;
    let has_placed = format >= SCENE_MODELS_FORMAT;
    let root = PathBuf::from(r.str()?);
    let records = r.list(|r| {
        Some(FileRecord {
            path: r.str()?,
            size: r.uint()?,
            mtime: r.int()?,
            engine: r.str()?,
            provides: r.strs()?,
            requires: r.strs()?,
            types: r.list(|r| Some((r.str()?, u32::try_from(r.uint()?).ok()?)))?,
            hints: r.strs()?,
            asset_name: r.opt_str()?,
            objects: decode_objects(r)?,
            skeletons: r.strs()?,
            slot_prefabs: r.strs()?,
            rig: match if has_rig { r.uint()? } else { 0 } {
                0 => None,
                _ => Some(Rig { bones: r.u32()?, body_words: r.u32()?, avatar: r.uint()? != 0 }),
            },
            meshes: if has_rig { r.list(|r| Some(SkinnedMesh { name: r.str()?, bones: r.u32()?, size: r.uint()? }))? } else { Vec::new() },
            unset_meshes: if has_rig { r.list(|r| Some(UnsetMesh { name: r.str()?, bones: r.u32()? }))? } else { Vec::new() },
            image_uses: if has_image_uses { r.list(|r| Some(ImageUse { key: r.u32()?, path_id: r.int()? }))? } else { Vec::new() },
            prefabs: if has_prefabs { decode_objects(r)? } else { Vec::new() },
            placed: if has_placed { r.list(|r| Some(PlacedModel { object: decode_object(r)?, active: r.uint()? != 0, looks: r.uint()?, shape: r.uint()? }))? } else { Vec::new() },
            shapes: if has_placed { r.list(Reader::uint)? } else { Vec::new() },
            error: r.opt_str()?,
        })
    })?;
    let has_cri = format >= CRI_FORMAT;
    let ignored = r.list(|r| Some(IgnoredFile { path: r.str()?, size: r.uint()?, mtime: r.int()?, cri: if has_cri { r.opt_str()? } else { None } }))?;
    (r.pos == r.bytes.len()).then_some(Index { format, root, records, ignored })
}

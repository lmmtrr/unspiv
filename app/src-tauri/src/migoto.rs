use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::AppHandle;

use crate::binary::media_kind;
use crate::error::CommandError;
use crate::image_file::is_srgb_dds;
use crate::run_blocking;
use crate::storage::ensure_readable;

const MAX_INI_BYTES: u64 = 16 << 20;
const MAX_CALL_DEPTH: usize = 16;
const MAX_DRAWS: usize = 4096;
const POSITION_BYTES: usize = 12;
const TANGENT_OFFSET: usize = 24;
const TANGENT_STRIDE: usize = 40;
const HALF_UV_BYTES: usize = 4;
const FLOAT_UV_BYTES: usize = 8;
const MAX_UV_TRIANGLES: usize = 20_000;
const MIN_UV_ALIGNMENT: f32 = 0.5;
const SHADER_KEYS: [&str; 6] = ["vs", "hs", "ds", "gs", "ps", "cs"];
const BLOCK_WORDS: [&str; 5] = ["if", "elif", "else", "else if", "endif"];
const ROOT_PREFIXES: [&str; 2] = ["textureoverride", "shaderoverride"];
const LIST_PREFIXES: [&str; 3] = ["textureoverride", "shaderoverride", "commandlist"];

struct Section {
    name: String,
    lines: Vec<(String, String)>,
}

#[derive(Clone, Debug, PartialEq)]
struct Buffer {
    path: PathBuf,
    stride: usize,
    format: String,
}

#[derive(Clone, Debug, PartialEq)]
struct Draw {
    name: String,
    vertices: Buffer,
    others: Vec<Buffer>,
    indices: Buffer,
    first: usize,
    count: Option<usize>,
    base: i64,
    textures: Vec<PathBuf>,
}

#[derive(Default)]
struct Bindings {
    vertex: Vec<(String, Option<Buffer>)>,
    index: Option<Buffer>,
    textures: Vec<PathBuf>,
    drawn: bool,
}

struct Ini {
    sections: HashMap<String, Section>,
    order: Vec<String>,
    dir: PathBuf,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct VertexSource {
    path: PathBuf,
    stride: usize,
    offset: usize,
    half: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct UvLayout {
    offset: usize,
    half: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ModPart {
    name: String,
    vertices: VertexSource,
    uvs: Option<VertexSource>,
    indices: PathBuf,
    index_size: usize,
    first: usize,
    count: Option<usize>,
    base: i64,
    texture: Option<PathBuf>,
}

fn strip_prefix_of(name: &str, prefixes: &[&str]) -> String {
    let lower = name.to_ascii_lowercase();
    let cut = prefixes.iter().find(|prefix| lower.starts_with(**prefix)).map_or(0, |prefix| prefix.len());
    name[cut..].trim_start_matches('_').to_string()
}

fn is_block_line(line: &str) -> bool {
    let word = line.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
    BLOCK_WORDS.contains(&word.as_str())
}

fn index_size(format: &str) -> Option<usize> {
    match format.to_ascii_lowercase().trim_start_matches("dxgi_format_") {
        "r16_uint" => Some(2),
        "r32_uint" => Some(4),
        _ => None,
    }
}

impl Ini {
    fn parse(text: &str, dir: &Path) -> Self {
        let mut ini = Self { sections: HashMap::new(), order: Vec::new(), dir: dir.to_path_buf() };
        let mut current = String::new();
        for line in text.trim_start_matches('\u{feff}').lines().map(str::trim) {
            if line.is_empty() || line.starts_with(';') {
                continue;
            }
            if let Some(name) = line.strip_prefix('[').and_then(|rest| rest.split_once(']')).map(|(name, _)| name.trim()) {
                current = name.to_ascii_lowercase();
                if !ini.sections.contains_key(&current) {
                    ini.order.push(current.clone());
                    ini.sections.insert(current.clone(), Section { name: name.to_string(), lines: Vec::new() });
                }
                continue;
            }
            if is_block_line(line) {
                continue;
            }
            if let (Some(section), Some((key, value))) = (ini.sections.get_mut(&current), line.split_once('=')) {
                section.lines.push((key.trim().to_ascii_lowercase(), value.trim().to_string()));
            }
        }
        ini
    }

    fn read(path: &Path) -> Option<Self> {
        let size = std::fs::metadata(path).ok()?.len();
        if size > MAX_INI_BYTES {
            return None;
        }
        let bytes = std::fs::read(path).ok()?;
        Some(Self::parse(&String::from_utf8_lossy(&bytes), path.parent()?))
    }

    fn file(&self, name: &str) -> Option<PathBuf> {
        let name = name.trim().trim_matches('"').replace('\\', "/");
        let path = self.dir.join(&name);
        (!name.is_empty() && path.is_file()).then_some(path)
    }

    fn resource(&self, value: &str) -> Option<Buffer> {
        let name = value.split_whitespace().last()?.to_ascii_lowercase();
        if !name.starts_with("resource") {
            return None;
        }
        let lines = &self.sections.get(&name)?.lines;
        let get = |wanted: &str| lines.iter().find(|(key, _)| key == wanted).map(|(_, value)| value.as_str());
        Some(Buffer { path: self.file(get("filename")?)?, stride: get("stride").and_then(|s| s.parse().ok()).unwrap_or(0), format: get("format").unwrap_or_default().to_string() })
    }

    fn draws(&self) -> Vec<Draw> {
        let mut draws = Vec::new();
        for key in self.order.iter().filter(|key| ROOT_PREFIXES.iter().any(|prefix| key.starts_with(prefix))) {
            self.run(key, &mut Bindings::default(), &mut draws, 0);
        }
        draws
    }

    fn run(&self, key: &str, state: &mut Bindings, draws: &mut Vec<Draw>, depth: usize) {
        let Some(section) = self.sections.get(key).filter(|_| depth < MAX_CALL_DEPTH && draws.len() < MAX_DRAWS) else { return };
        for (key, value) in &section.lines {
            if key == "run" {
                self.run(&value.to_ascii_lowercase(), state, draws, depth + 1);
            } else if key == "drawindexed" {
                self.draw(section, value, state, draws);
            } else if key == "ib" {
                state.index = self.resource(value);
            } else if key.strip_prefix("vb").is_some_and(|slot| slot.parse::<u32>().is_ok()) {
                let buffer = self.resource(value);
                match state.vertex.iter_mut().find(|(slot, _)| slot == key) {
                    Some((_, bound)) => *bound = buffer,
                    None => state.vertex.push((key.clone(), buffer)),
                }
            } else if key.strip_prefix("ps-t").is_some_and(|slot| slot.parse::<u32>().is_ok()) {
                let Some(image) = self.resource(value).map(|buffer| buffer.path).filter(|path| media_kind(path).is_some_and(|kind| kind.0 == "image")) else { continue };
                if std::mem::take(&mut state.drawn) {
                    state.textures.clear();
                }
                if !state.textures.contains(&image) {
                    state.textures.push(image);
                }
            }
        }
    }

    fn draw(&self, section: &Section, value: &str, state: &mut Bindings, draws: &mut Vec<Draw>) {
        let numbers: Vec<Option<i64>> = value.split(',').map(|part| part.trim().parse().ok()).collect();
        let (first, count, base) = match numbers[..] {
            [Some(count), Some(first), Some(base)] if count > 0 && first >= 0 => (first as usize, Some(count as usize), base),
            _ if value.eq_ignore_ascii_case("auto") => (0, None, 0),
            _ => return,
        };
        let bound = |wanted: &str| state.vertex.iter().find(|(slot, _)| slot == wanted).and_then(|(_, buffer)| buffer.clone());
        let Some(vertices) = bound("vb0").filter(|buffer| buffer.stride >= POSITION_BYTES) else { return };
        let Some(indices) = state.index.clone().filter(|buffer| index_size(&buffer.format).is_some()) else { return };
        let others = state.vertex.iter().filter_map(|(_, buffer)| buffer.clone()).filter(|buffer| buffer.stride >= HALF_UV_BYTES && buffer.path != vertices.path).collect();
        state.drawn = true;
        let is_same = |draw: &Draw| draw.vertices == vertices && draw.indices == indices && (draw.first, draw.count, draw.base) == (first, count, base);
        if draws.len() < MAX_DRAWS && !draws.iter().any(is_same) {
            draws.push(Draw { name: strip_prefix_of(&section.name, &LIST_PREFIXES), vertices, others, indices, first, count, base, textures: state.textures.clone() });
        }
    }

    fn referenced_files(&self) -> HashSet<PathBuf> {
        self.sections
            .values()
            .flat_map(|section| &section.lines)
            .filter(|(key, _)| key == "filename" || SHADER_KEYS.contains(&key.as_str()))
            .filter_map(|(_, value)| self.file(value))
            .collect()
    }
}

fn float_at(data: &[u8], offset: usize) -> f32 {
    data.get(offset..offset + 4).map_or(f32::NAN, |bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn half_at(data: &[u8], offset: usize) -> f32 {
    let Some(bytes) = data.get(offset..offset + 2) else { return f32::NAN };
    let bits = u16::from_le_bytes([bytes[0], bytes[1]]);
    let sign = if bits & 0x8000 == 0 { 1.0 } else { -1.0 };
    let fraction = f32::from(bits & 0x3ff) / 1024.0;
    sign * match i32::from(bits >> 10 & 0x1f) {
        0 => fraction * 2f32.powi(-14),
        31 => f32::NAN,
        exponent => (1.0 + fraction) * 2f32.powi(exponent - 15),
    }
}

fn vec3_at(data: &[u8], offset: usize) -> [f32; 3] {
    [0, 4, 8].map(|at| float_at(data, offset + at))
}

fn sample_triangles(indices: &[u8], size: usize) -> Vec<[usize; 3]> {
    let total = indices.len() / (size * 3);
    let index = |at: usize| indices[at * size..(at + 1) * size].iter().rev().fold(0, |value, byte| value << 8 | usize::from(*byte));
    (0..total).step_by(total.div_ceil(MAX_UV_TRIANGLES).max(1)).map(|i| [index(i * 3), index(i * 3 + 1), index(i * 3 + 2)]).collect()
}

fn tangent_alignment(vertices: &[u8], triangles: &[[usize; 3]], uv: impl Fn(usize) -> [f32; 2]) -> f32 {
    let cosine = |triangle: &[usize; 3]| {
        let [a, b, c] = triangle.map(|vertex| vec3_at(vertices, vertex * TANGENT_STRIDE));
        let [ua, ub, uc] = triangle.map(&uv);
        let (v1, v2) = (ub[1] - ua[1], uc[1] - ua[1]);
        let area = (ub[0] - ua[0]) * v2 - (uc[0] - ua[0]) * v1;
        let stored = vec3_at(vertices, triangle[0] * TANGENT_STRIDE + TANGENT_OFFSET);
        let along: [f32; 3] = std::array::from_fn(|k| ((b[k] - a[k]) * v2 - (c[k] - a[k]) * v1) * area.signum());
        let dot = |x: [f32; 3], y: [f32; 3]| x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
        let cosine = dot(along, stored) / (dot(along, along) * dot(stored, stored)).sqrt();
        if cosine.is_finite() && area != 0.0 { cosine } else { 0.0 }
    };
    triangles.iter().map(cosine).sum::<f32>() / triangles.len().max(1) as f32
}

fn uv_layout(vertices: &[u8], triangles: &[[usize; 3]], data: &[u8], stride: usize) -> Option<(f32, UvLayout)> {
    let layouts = [(false, FLOAT_UV_BYTES), (true, HALF_UV_BYTES)].into_iter().flat_map(|(half, size)| (0..(stride + 1).saturating_sub(size)).step_by(4).map(move |offset| UvLayout { offset, half }));
    layouts
        .map(|layout| {
            let uv = |vertex: usize| {
                let at = vertex * stride + layout.offset;
                if layout.half { [half_at(data, at), half_at(data, at + 2)] } else { [float_at(data, at), float_at(data, at + 4)] }
            };
            (tangent_alignment(vertices, triangles, uv), layout)
        })
        .filter(|(score, _)| *score >= MIN_UV_ALIGNMENT)
        .max_by(|a, b| a.0.total_cmp(&b.0))
}

fn find_uvs(draw: &Draw) -> Result<Option<VertexSource>, CommandError> {
    if draw.vertices.stride != TANGENT_STRIDE || draw.others.is_empty() {
        return Ok(None);
    }
    let read = |path: &Path| std::fs::read(path).map_err(|e| e.to_string());
    let vertices = read(&draw.vertices.path)?;
    let triangles = sample_triangles(&read(&draw.indices.path)?, index_size(&draw.indices.format).unwrap_or(2));
    let mut best: Option<(f32, VertexSource)> = None;
    for buffer in &draw.others {
        let Some((score, UvLayout { offset, half })) = uv_layout(&vertices, &triangles, &read(&buffer.path)?, buffer.stride) else { continue };
        if best.as_ref().is_none_or(|(top, _)| score > *top) {
            best = Some((score, VertexSource { path: buffer.path.clone(), stride: buffer.stride, offset, half }));
        }
    }
    Ok(best.map(|(_, source)| source))
}

pub(crate) fn model_files(path: &Path) -> Option<HashSet<PathBuf>> {
    let ini = Ini::read(path)?;
    (!ini.draws().is_empty()).then(|| ini.referenced_files())
}

fn parts(path: &Path, check: &dyn Fn(&Path) -> Result<(), CommandError>) -> Result<Vec<ModPart>, CommandError> {
    let ini = Ini::read(path).ok_or_else(|| "unreadable mod ini".to_string())?;
    let mut found: HashMap<(PathBuf, PathBuf, Vec<PathBuf>), Option<VertexSource>> = HashMap::new();
    let mut parts = Vec::new();
    for draw in ini.draws() {
        let files = draw.others.iter().map(|buffer| &buffer.path).chain(&draw.textures).chain([&draw.vertices.path, &draw.indices.path]);
        files.into_iter().try_for_each(|file| check(file))?;
        let key = (draw.vertices.path.clone(), draw.indices.path.clone(), draw.others.iter().map(|buffer| buffer.path.clone()).collect());
        let uvs = match found.get(&key) {
            Some(uvs) => uvs.clone(),
            None => found.entry(key).or_insert(find_uvs(&draw)?).clone(),
        };
        let texture = draw.textures.iter().find(|path| is_srgb_dds(path)).or(draw.textures.first()).cloned();
        parts.push(ModPart {
            name: draw.name,
            vertices: VertexSource { path: draw.vertices.path, stride: draw.vertices.stride, offset: 0, half: false },
            uvs,
            index_size: index_size(&draw.indices.format).unwrap_or(2),
            indices: draw.indices.path,
            first: draw.first,
            count: draw.count,
            base: draw.base,
            texture,
        });
    }
    Ok(parts)
}

#[tauri::command]
pub async fn mod_parts(app: AppHandle, path: String) -> Result<Vec<ModPart>, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        parts(Path::new(&path), &|file| ensure_readable(&app, file))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{half_at, model_files, parts, sample_triangles, uv_layout};
    use std::path::Path;

    const MOD: &str = "; comment\n[ResourcePos]\ntype = Buffer\nstride = 40\nfilename = pos.buf\n[ResourceUv]\nstride = 12\nfilename = sub\\uv.buf\n[ResourceIB]\nformat = DXGI_FORMAT_R16_UINT\nfilename = ib.buf\n[ResourceN]\nfilename = n.dds\n[ResourceA]\nfilename = a.dds\n[ResourceB]\nfilename = b.dds\n[ResourceSave]\n[TextureOverride_One]\nhash = 1\nrun = CommandListPaint\n[TextureOverride_Lod]\nrun = commandlistpaint\n[CustomShaderX]\ncs = skin.hlsl\n[CommandListPaint]\nResourceSave = ref vb0\nvb0 = ResourcePos\nvb1 = ref ResourceUv\nib = ResourceIB\nif $slot == 0\nps-t0 = ResourceN\nendif\nps-t1 = ResourceA\ndrawindexed = 3, 0, 0\nps-t0 = ResourceB\ndrawindexed = 6, 3, 2\ndrawindexed = $n, 0, 0\nvb0 = ResourceSave\ndrawindexed = 9, 0, 0\n";

    fn dds(code: u32) -> Vec<u8> {
        let mut data = vec![0; 148];
        data[..4].copy_from_slice(b"DDS ");
        data[84..88].copy_from_slice(b"DX10");
        data[128..132].copy_from_slice(&code.to_le_bytes());
        data
    }

    const GRID: usize = 5;

    fn floats(values: &[f32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    fn grid() -> impl Iterator<Item = (f32, f32)> {
        (0..GRID * GRID).map(|i| ((i % GRID) as f32, (i / GRID) as f32))
    }

    fn grid_vertices() -> Vec<u8> {
        grid().flat_map(|(x, y)| floats(&[x, y, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0])).collect()
    }

    fn grid_indices() -> Vec<u8> {
        let cells = (0..GRID - 1).flat_map(|y| (0..GRID - 1).map(move |x| y * GRID + x));
        cells.flat_map(|i| [i, i + 1, i + GRID, i + 1, i + GRID + 1, i + GRID]).flat_map(|i| (i as u16).to_le_bytes()).collect()
    }

    fn uv_rows() -> Vec<u8> {
        grid().flat_map(|(x, y)| [vec![255, 128, (x * 9.0) as u8, 128], floats(&[x / 8.0, 1.0 - y / 8.0])].concat()).collect()
    }

    fn write_mod(dir: &Path) -> std::path::PathBuf {
        std::fs::create_dir(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/uv.buf"), uv_rows()).unwrap();
        std::fs::write(dir.join("pos.buf"), grid_vertices()).unwrap();
        std::fs::write(dir.join("ib.buf"), grid_indices()).unwrap();
        std::fs::write(dir.join("skin.hlsl"), b"x").unwrap();
        for (name, code) in [("n.dds", 98), ("a.dds", 99), ("b.dds", 98)] {
            std::fs::write(dir.join(name), dds(code)).unwrap();
        }
        std::fs::write(dir.join("mod.ini"), MOD).unwrap();
        dir.join("mod.ini")
    }

    #[test]
    fn follows_command_lists_and_skips_restored_or_computed_draws() {
        let dir = tempfile::tempdir().unwrap();
        let found = parts(&write_mod(dir.path()), &|_| Ok(())).unwrap();
        let drawn: Vec<_> = found.iter().map(|p| (p.name.as_str(), p.first, p.count, p.base, p.index_size)).collect();
        assert_eq!(drawn, [("Paint", 0, Some(3), 0, 2), ("Paint", 3, Some(6), 2, 2)]);
        let textures: Vec<_> = found.iter().map(|p| p.texture.as_ref().unwrap().file_name().unwrap().to_str().unwrap()).collect();
        assert_eq!(textures, ["a.dds", "b.dds"]);
        let uvs = found[0].uvs.as_ref().unwrap();
        assert_eq!((uvs.stride, uvs.offset, uvs.half), (12, 4, false));
        assert_eq!(found[0].vertices.stride, 40);
    }

    #[test]
    fn lists_the_files_of_a_mod_and_ignores_other_inis() {
        let dir = tempfile::tempdir().unwrap();
        let files = model_files(&write_mod(dir.path())).unwrap();
        for name in ["a.dds", "b.dds", "n.dds", "skin.hlsl", "pos.buf"] {
            assert!(files.contains(&dir.path().join(name)), "{name}");
        }
        std::fs::write(dir.path().join("settings.ini"), "[View]\nmode = 1\n").unwrap();
        assert!(model_files(&dir.path().join("settings.ini")).is_none());
        std::fs::remove_file(dir.path().join("pos.buf")).unwrap();
        assert!(model_files(&dir.path().join("mod.ini")).is_none());
    }

    #[test]
    fn uvs_follow_the_stored_tangents_not_other_unit_range_values() {
        let triangles = sample_triangles(&grid_indices(), 2);
        let halves = [0x0000u16, 0x3400, 0x3800, 0x3a00, 0x3c00];
        let decoys = || grid().map(|(x, y)| floats(&[y / 5.0, (x * 7.0 + y * 3.0) % 5.0 / 5.0, 0.9, 0.0]));
        let rows: Vec<u8> = decoys().zip(grid()).flat_map(|(row, (x, y))| [row, halves[x as usize].to_le_bytes().to_vec(), halves[y as usize].to_le_bytes().to_vec()].concat()).collect();
        let (score, layout) = uv_layout(&grid_vertices(), &triangles, &rows, 20).unwrap();
        assert!(score > 0.99);
        assert_eq!((layout.offset, layout.half), (16, true));
        assert!(uv_layout(&grid_vertices(), &triangles, &decoys().flatten().collect::<Vec<u8>>(), 16).is_none());
        assert!(uv_layout(&grid_vertices(), &triangles, &[], 12).is_none());
    }

    #[test]
    fn half_floats_are_decoded() {
        let value = |bits: u16| half_at(&bits.to_le_bytes(), 0);
        assert_eq!([0x0000, 0x3c00, 0xc000, 0x3555, 0x0001].map(value), [0.0, 1.0, -2.0, 0.333_251_95, 2f32.powi(-24)]);
        assert!(value(0x7c00).is_nan() && half_at(&[0], 0).is_nan());
    }
}

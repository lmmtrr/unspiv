use rayon::prelude::*;

use crate::bits::{Bits, RUNS_A, RUNS_B, padded};
use crate::dsp::{Block, Reference, add, add_flat, fill, inverse, mean, put, soften_edges};
use crate::tables::{INTER, INTRA_CHROMA, INTRA_LUMA};

const MACRO: usize = 32;
const DC_STEPS: [i32; 37] = [
    0x400, 0x4C2, 0x5A8, 0x6BA, 0x800, 0x983, 0xB50, 0xD74, 0x1000, 0x1307, 0x16A1, 0x1AE9, 0x2000, 0x260E, 0x2D41, 0x35D1, 0x4000, 0x4C1C, 0x5A82, 0x6BA3, 0x8000, 0x9838, 0xB505, 0xD745, 0x10000, 0x13070, 0x16A0A,
    0x1AE8A, 0x20000, 0x260E0, 0x2D414, 0x35D14, 0x40000, 0x4C1C0, 0x5A828, 0x6BA28, 0x80000,
];
const FIRST_QUANTIZER: i32 = 16;
const LOWEST_DC_QUANTIZER: i32 = 8;
const FIRST_DC: i32 = 1024;
const INTRA_RANGE: (i32, i32) = (0, 0x7FF);
const ZIGZAG: [u8; 64] = [
    0, 8, 1, 2, 9, 16, 24, 17, 10, 3, 4, 11, 18, 25, 32, 40, 33, 26, 19, 12, 5, 6, 13, 20, 27, 34, 41, 48, 56, 49, 42, 35, 28, 21, 14, 7, 15, 22, 29, 36, 43, 50, 57, 58, 51, 44, 37, 30, 23, 31, 38, 45, 52, 59, 60, 53, 46, 39, 47,
    54, 61, 62, 55, 63,
];
const NO_ROW_EDGES: u32 = 0x8000;
const NO_COLUMN_EDGES: u32 = 0x4000;
const HAS_EDGES: u32 = 0x10000;
const WIDE: u32 = 0x40000;
const FLAT_ALPHA: u32 = 0x80000;
const CURRENT_SYNTAX: u32 = 0x2000;
const BAND_COUNTS: [usize; 4] = [2, 3, 4, 8];

const INTRA: u8 = 0;
const SKIP: u8 = 1;
const INTER_BLOCK: u8 = 3;

type Vector = (i32, i32);

pub struct Plane {
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub data: Vec<u8>,
}

impl Plane {
    fn new(columns: usize, rows: usize, unit: usize, width: usize, height: usize) -> Plane {
        Plane { width, height, stride: columns * unit, data: vec![0; columns * unit * rows * unit] }
    }

    fn reference(&self) -> Reference<'_> {
        let height = self.data.len().checked_div(self.stride).unwrap_or(0);
        Reference { data: &self.data, width: self.stride, height }
    }
}

pub struct Decoder {
    columns: usize,
    height: usize,
    bands: Vec<usize>,
    alpha: bool,
    current: Vec<Plane>,
    previous: Vec<Plane>,
}

fn bands(rows: usize, count: usize) -> Vec<usize> {
    let mut out = vec![0];
    let mut start = 0;
    let mut end = (rows + count) * MACRO - 1;
    for i in 0..count - 1 {
        start += (end - start) / (count - i) & !(MACRO - 1);
        end -= MACRO;
        out.push(start / MACRO);
    }
    out.push(rows);
    out
}

impl Decoder {
    pub fn new(width: usize, height: usize, flags: u32) -> Decoder {
        let (columns, rows) = (width.div_ceil(MACRO), height.div_ceil(MACRO));
        let alpha = flags & 0x100000 != 0;
        let planes = || {
            let mut out = vec![Plane::new(columns, rows, MACRO, width, height)];
            out.extend((0..2).map(|_| Plane::new(columns, rows, MACRO / 2, width.div_ceil(2), height.div_ceil(2))));
            out.extend(alpha.then(|| Plane::new(columns, rows, MACRO, width, height)));
            out
        };
        Decoder { columns, height, bands: bands(rows, BAND_COUNTS[(flags & 3) as usize]), alpha, current: planes(), previous: planes() }
    }

    pub fn planes(&self) -> &[Plane] {
        &self.current
    }

    pub fn decode(&mut self, frame: &[u8], key: bool) -> Option<()> {
        let word = |i: usize| Some(u32::from_le_bytes(frame.get(i * 4..i * 4 + 4)?.try_into().ok()?));
        let flags = word(0)?;
        if flags & CURRENT_SYNTAX == 0 {
            return None;
        }
        let count = self.bands.len() - 1;
        let mut starts = vec![count * 4];
        for i in 1..count {
            starts.push(word(i)? as usize);
        }
        starts.push(frame.len());
        let data = padded(frame);
        let mut readers = starts.windows(2).map(|w| Bits::new(&data, w[0], w[1])).collect::<Option<Vec<_>>>()?;
        let mut row_edges = Vec::new();
        let mut column_edges = Vec::new();
        if self.height == 0 || self.columns == 0 {
            return None;
        }
        if flags & HAS_EDGES != 0 {
            if flags & NO_ROW_EDGES == 0 {
                row_edges = readers[0].edge_flags(self.height.div_ceil(16) * 2 - 1)?;
            }
            if flags & NO_COLUMN_EDGES == 0 {
                column_edges = readers[0].edge_flags(self.columns * 4 - 1)?;
            }
        }
        std::mem::swap(&mut self.current, &mut self.previous);
        let alpha = self.alpha && flags & FLAT_ALPHA == 0;
        if self.alpha && !alpha {
            self.current[3].data.fill((flags >> 24) as u8);
        }
        let references: Vec<Reference> = self.previous.iter().map(Plane::reference).collect();
        let mut rest: Vec<(&mut [u8], usize)> = self.current.iter_mut().map(|p| (p.data.as_mut_slice(), p.stride)).collect();
        let mut jobs = Vec::new();
        for (bits, band) in readers.into_iter().zip(self.bands.windows(2)) {
            let mut planes = Vec::new();
            for (i, (data, stride)) in rest.iter_mut().enumerate() {
                let unit = if i == 1 || i == 2 { MACRO / 2 } else { MACRO };
                let (own, after) = std::mem::take(data).split_at_mut((band[1] - band[0]) * unit * *stride);
                *data = after;
                planes.push((own, *stride));
            }
            jobs.push(Band { bits, first: band[0], rows: band[1] - band[0], columns: self.columns, flags, key, alpha, planes, references: &references });
        }
        jobs.into_par_iter().map(Band::decode).collect::<Option<Vec<()>>>()?;
        if row_edges.contains(&true) || column_edges.contains(&true) {
            let used = if alpha { 4 } else { 3 };
            self.current[..used].par_iter_mut().enumerate().for_each(|(i, plane)| {
                let step = if i == 1 || i == 2 { 2 } else { 1 };
                let chosen = |edges: &[bool]| edges.iter().step_by(step).enumerate().filter(|(_, on)| **on).map(|(i, _)| i).collect::<Vec<usize>>();
                soften_edges(&mut plane.data, plane.stride, &chosen(&column_edges), &chosen(&row_edges));
            });
        }
        Some(())
    }
}

struct Band<'a> {
    bits: Bits<'a>,
    first: usize,
    rows: usize,
    columns: usize,
    flags: u32,
    key: bool,
    alpha: bool,
    planes: Vec<(&'a mut [u8], usize)>,
    references: &'a [Reference<'a>],
}

fn median(a: i32, b: i32, c: i32) -> i32 {
    a.max(b).min(a.min(b).max(c))
}

fn median_vector(a: Vector, b: Vector, c: Vector) -> Vector {
    (median(a.0, b.0, c.0), median(a.1, b.1, c.1))
}

fn extend(near: i32, far: i32) -> i32 {
    near.max(far).min(near.min(far).max(2 * near - far))
}

fn gradient(corner: i32, up: i32, left: i32) -> i32 {
    corner.max(up).max(left).min(corner.min(up).min(left).max(up + left - corner))
}

fn at(index: usize) -> (usize, usize) {
    let (group, inner) = (index / 4, index % 4);
    (group % 2 * 2 + inner % 2, group / 2 * 2 + inner / 2)
}

struct Levels {
    side: usize,
    stride: usize,
    above: Vec<i32>,
    rows: Vec<i32>,
}

impl Levels {
    fn new(columns: usize, side: usize) -> Levels {
        let stride = columns * side;
        Levels { side, stride, above: vec![0; stride], rows: vec![0; stride * side] }
    }

    fn next_row(&mut self) {
        let last = self.stride * (self.side - 1);
        self.above.copy_from_slice(&self.rows[last..]);
    }

    fn predict(&mut self, column: usize, top: bool, deltas: &mut [i32]) {
        let left = column * self.side;
        for (i, delta) in deltas.iter_mut().enumerate() {
            let (x, y) = at(i);
            let x = x + left;
            let here = y * self.stride + x;
            let up: &[i32] = if y == 0 { &self.above } else { &self.rows[(y - 1) * self.stride..] };
            let predicted = match (y > 0 || !top, x > 0) {
                (true, true) => gradient(up[x - 1], up[x], self.rows[here - 1]),
                (true, false) => extend(up[x], up[x + 1]),
                (false, true) if x % 2 == 0 => extend(self.rows[here - 1], self.rows[here + self.stride - 1]),
                (false, true) => self.rows[here - 1],
                (false, false) => FIRST_DC,
            };
            *delta = (*delta + predicted).clamp(INTRA_RANGE.0, INTRA_RANGE.1);
            self.rows[here] = *delta;
        }
    }

    fn measure(&mut self, column: usize, pixels: &[u8], stride: usize) {
        for y in 0..self.side {
            for x in 0..self.side {
                if x + 1 == self.side || y + 1 == self.side {
                    self.rows[y * self.stride + column * self.side + x] = mean(&pixels[y * 8 * stride + x * 8..], stride);
                }
            }
        }
    }
}

fn predict_residual(deltas: &mut [i32], limit: i32) {
    let mut grid = [[0; 4]; 4];
    for (i, delta) in deltas.iter_mut().enumerate() {
        let (x, y) = at(i);
        let predicted = match (y > 0, x > 0) {
            (true, true) => gradient(grid[y - 1][x - 1], grid[y - 1][x], grid[y][x - 1]),
            (true, false) => extend(grid[y - 1][x], grid[y - 1][x + 1]),
            (false, true) if x % 2 == 0 => extend(grid[y][x - 1], grid[y + 1][x - 1]),
            (false, true) => grid[y][x - 1],
            (false, false) => 0,
        };
        *delta = (*delta + predicted).clamp(-limit, limit);
        grid[y][x] = *delta;
    }
}

struct Component {
    levels: Levels,
    intra: u32,
    inter: u32,
}

impl Band<'_> {
    fn decode(mut self) -> Option<()> {
        let sides = [4, 2, 2, 4];
        let used = if self.alpha { 4 } else { 3 };
        let mut parts: Vec<Component> = sides[..used].iter().map(|&side| Component { levels: Levels::new(self.columns, side), intra: 0, inter: 0 }).collect();
        let mut quantizers = [vec![0i32; self.columns], vec![0i32; self.columns]];
        let mut vectors: Vec<[Vector; 4]> = vec![[(0, 0); 4]; self.columns];
        for row in 0..self.rows {
            let top = row == 0;
            let mut order = [2u8, INTER_BLOCK, SKIP, INTRA];
            let mut corner = [0; 2];
            let mut vector_corner = [(0, 0); 4];
            for part in &mut parts {
                part.levels.next_row();
                part.intra = 0;
                part.inter = 0;
            }
            for column in 0..self.columns {
                let above = [quantizers[0][column], quantizers[1][column]];
                for (kind, line) in quantizers.iter_mut().enumerate() {
                    line[column] = match (top, column) {
                        (true, 0) => FIRST_QUANTIZER,
                        (true, _) => line[column - 1],
                        (false, 0) => line[column],
                        (false, _) => median(corner[kind], line[column], line[column - 1]),
                    };
                }
                corner = above;
                let vectors_above = vectors[column];
                let near = Neighbors { top, first: column == 0, above: vectors_above, corner: vector_corner, left: if column > 0 { vectors[column - 1] } else { [(0, 0); 4] } };
                vector_corner = vectors_above;
                let kind = if self.key { INTRA } else { self.kind(&mut order)? };
                vectors[column] = match kind {
                    INTRA => near.guess(),
                    SKIP => [(0, 0); 4],
                    _ => near.read(&mut self.bits)?,
                };
                if kind != INTRA {
                    self.motion(row, column, &vectors[column]);
                }
                if kind == INTRA || kind == INTER_BLOCK {
                    let quantizer = &mut quantizers[(kind == INTER_BLOCK) as usize][column];
                    *quantizer = self.quantizer(*quantizer)?;
                    let quantizer = *quantizer;
                    if kind == INTRA {
                        self.intra(row, column, quantizer, &mut parts)?;
                    } else {
                        self.residual(row, column, quantizer, &mut parts)?;
                    }
                }
                if kind != INTRA {
                    for (plane, part) in parts.iter_mut().enumerate() {
                        let (pixels, stride) = self.block(plane, row, column);
                        part.levels.measure(column, pixels, stride);
                    }
                }
            }
        }
        (self.bits.left() < 32).then_some(())
    }

    fn block(&mut self, plane: usize, row: usize, column: usize) -> (&mut [u8], usize) {
        let unit = if plane == 1 || plane == 2 { MACRO / 2 } else { MACRO };
        let (data, stride) = &mut self.planes[plane];
        (&mut data[row * unit * *stride + column * unit..], *stride)
    }

    fn kind(&mut self, order: &mut [u8; 4]) -> Option<u8> {
        let index = [0, 1, 3, 2][self.bits.zeros(3)? as usize];
        let kind = order[index];
        if index > 0 {
            order.swap(index, index - 1);
        }
        Some(kind)
    }

    fn quantizer(&mut self, predicted: i32) -> Option<i32> {
        let mut step = self.bits.zeros(4)? as i32;
        if step == 3 {
            step += self.bits.take(1)? as i32;
        } else if step == 4 {
            step = self.bits.take(5)? as i32 + 5;
        }
        if step != 0 {
            step = self.bits.signed(step)?;
        }
        let quantizer = predicted + step;
        (0..DC_STEPS.len() as i32).contains(&quantizer).then_some(quantizer)
    }

    fn luma_pattern(&mut self, previous: u32) -> Option<u32> {
        let ones = (previous & 0xFFFF).count_ones();
        let (count, mask) = if ones < 8 { (ones, 0) } else { (16 - ones, 0xFFFF) };
        let mut pattern = 0;
        if !self.bits.flag()? {
            if count >= 4 {
                pattern = self.bits.take(16)?;
            } else {
                for i in 0..4 {
                    if !self.bits.flag()? {
                        pattern |= self.bits.take(4)? << (i * 4);
                    }
                }
            }
        }
        pattern ^= mask;
        if (self.flags & WIDE == 0 || pattern != 0) && self.bits.flag()? {
            pattern |= pattern << 16;
        }
        Some(pattern)
    }

    fn chroma_pattern(&mut self, previous: u32) -> Option<u32> {
        if self.bits.flag()? {
            return Some(previous & 0xF0000 | if (previous & 0xF).count_ones() > 1 { 0xF } else { 0 });
        }
        let pattern = self.bits.take(4)?;
        Some(if self.bits.flag()? { pattern | pattern << 16 } else { pattern })
    }

    fn deltas(&mut self, out: &mut [i32], quantizer: i32) -> Option<()> {
        out.fill(0);
        if !self.bits.flag()? {
            return Some(());
        }
        let step = DC_STEPS[quantizer.max(LOWEST_DC_QUANTIZER) as usize] as i64;
        for value in out {
            let size = self.bits.magnitude(0)?;
            if size != 0 {
                *value = self.bits.signed(((size as i64 * step + 0x1FF) >> 10) as i32)?;
            }
        }
        Some(())
    }

    fn coefficients(&mut self, block: &mut Block, second: bool, table: &[u16; 64], shift: i32) -> Option<()> {
        let book = if second { &*RUNS_A } else { &*RUNS_B };
        let mut index = 1;
        let mut plain = 0;
        while index < 64 {
            if plain > 0 {
                plain -= 1;
            } else {
                match self.bits.symbol(book)? {
                    11 => index += self.bits.take(6)? as usize,
                    12 => break,
                    13 => plain = 6,
                    run => index += run as usize,
                }
                if index > 63 {
                    break;
                }
            }
            let size = self.bits.magnitude(1)?;
            let level = self.bits.signed(size)? as i64;
            let position = ZIGZAG[index] as usize;
            block[position % 8][position / 8] = ((((level * table[position] as i64) << shift) + 0x40) >> 7) as i32;
            index += 1;
        }
        Some(())
    }

    fn component(&mut self, plane: usize, row: usize, column: usize, quantizer: i32, part: &mut Component, top: bool, intra: bool) -> Option<()> {
        let luma = plane == 0 || plane == 3;
        let count = if luma { 16 } else { 4 };
        let previous = if intra { part.intra } else { part.inter };
        let pattern = if luma { self.luma_pattern(previous)? } else { self.chroma_pattern(previous)? };
        let mut deltas = [0; 16];
        let deltas = &mut deltas[..count];
        self.deltas(deltas, quantizer)?;
        let tables = match (intra, luma) {
            (false, _) => &INTER,
            (true, true) => &INTRA_LUMA,
            (true, false) => &INTRA_CHROMA,
        };
        if intra {
            part.intra = pattern;
            part.levels.predict(column, top, deltas);
        } else {
            part.inter = pattern;
            predict_residual(deltas, if self.flags & WIDE != 0 { 0x7FF } else { 0x3FF });
        }
        let table = &tables[(quantizer & 3) as usize];
        for (i, &level) in deltas.iter().enumerate() {
            let (x, y) = at(i);
            let base = level * 8 + 32;
            let coded = pattern >> i & 1 != 0;
            let mut block = [[0; 8]; 8];
            if coded {
                self.coefficients(&mut block, pattern >> (16 + i / 4 * 4) != 0, table, quantizer >> 2)?;
            }
            let (pixels, stride) = self.block(plane, row, column);
            let pixels = &mut pixels[y * 8 * stride + x * 8..];
            match (coded, intra) {
                (true, _) => {
                    block[0][0] = base;
                    let block = inverse(&block);
                    if intra { put(pixels, stride, &block) } else { add(pixels, stride, &block) }
                }
                (false, true) => fill(pixels, stride, base >> 6),
                (false, false) if base >> 6 != 0 => add_flat(pixels, stride, base >> 6),
                _ => {}
            }
        }
        Some(())
    }

    fn intra(&mut self, row: usize, column: usize, quantizer: i32, parts: &mut [Component]) -> Option<()> {
        let count = parts.len();
        for plane in [0, 2, 1, 3].into_iter().filter(|&p| p < count) {
            self.component(plane, row, column, quantizer, &mut parts[plane], row == 0, true)?;
        }
        Some(())
    }

    fn residual(&mut self, row: usize, column: usize, quantizer: i32, parts: &mut [Component]) -> Option<()> {
        self.component(0, row, column, quantizer, &mut parts[0], false, false)?;
        if self.bits.flag()? {
            for plane in [2, 1] {
                self.component(plane, row, column, quantizer, &mut parts[plane], false, false)?;
            }
        } else {
            parts[1].inter = 0;
            parts[2].inter = 0;
        }
        if parts.len() > 3 {
            self.component(3, row, column, quantizer, &mut parts[3], false, false)?;
        }
        Some(())
    }

    fn motion(&mut self, row: usize, column: usize, vectors: &[Vector; 4]) {
        let references = self.references;
        for plane in 0..if self.alpha { 4 } else { 3 } {
            let chroma = plane == 1 || plane == 2;
            let size = if chroma { 8 } else { 16 };
            let (left, top) = (column * size * 2, (self.first + row) * size * 2);
            let (pixels, stride) = self.block(plane, row, column);
            for (i, &vector) in vectors.iter().enumerate() {
                let (dx, dy) = (i % 2 * size, i / 2 * size);
                let out = &mut pixels[dy * stride + dx..];
                let (x, y) = ((left + dx) as i32, (top + dy) as i32);
                if chroma {
                    references[plane].chroma(out, stride, x, y, vector);
                } else {
                    references[plane].luma(out, stride, x, y, vector);
                }
            }
        }
    }
}

struct Neighbors {
    top: bool,
    first: bool,
    above: [Vector; 4],
    corner: [Vector; 4],
    left: [Vector; 4],
}

impl Neighbors {
    fn base(&self) -> Vector {
        match (self.top, self.first) {
            (true, true) => (0, 0),
            (true, false) => median_vector(self.left[0], self.left[1], self.left[3]),
            (false, true) => median_vector(self.above[0], self.above[2], self.above[3]),
            (false, false) => median_vector(self.corner[3], self.above[2], self.left[1]),
        }
    }

    fn fill(&self, deltas: [Vector; 4], guessing: bool) -> [Vector; 4] {
        let plus = |a: Vector, b: Vector| (a.0 + b.0, a.1 + b.1);
        let mut v = deltas;
        v[0] = plus(v[0], self.base());
        if self.top {
            if self.first {
                v[1] = plus(v[1], v[0]);
                v[2] = plus(v[2], v[0]);
            } else {
                v[2] = plus(v[2], median_vector(self.left[1], self.left[3], v[0]));
                v[1] = plus(v[1], median_vector(if guessing { self.left[3] } else { self.left[1] }, v[0], v[2]));
            }
        } else {
            v[1] = plus(v[1], median_vector(self.above[2], self.above[3], v[0]));
            v[2] = plus(v[2], if self.first { median_vector(self.above[2], v[0], v[1]) } else { median_vector(self.left[1], self.left[3], v[0]) });
        }
        v[3] = plus(v[3], median_vector(v[0], v[1], v[2]));
        v
    }

    fn guess(&self) -> [Vector; 4] {
        self.fill([(0, 0); 4], true)
    }

    fn read(&self, bits: &mut Bits) -> Option<[Vector; 4]> {
        let count = if bits.flag()? { 1 } else { 4 };
        let mut deltas = [(0, 0); 4];
        for delta in &mut deltas[..count] {
            delta.0 = bits.vector()?;
        }
        for delta in &mut deltas[..count] {
            delta.1 = bits.vector()?;
        }
        if count == 1 {
            let base = self.base();
            return Some([(base.0 + deltas[0].0, base.1 + deltas[0].1); 4]);
        }
        Some(self.fill(deltas, false))
    }
}

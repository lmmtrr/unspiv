use rayon::prelude::*;

pub(crate) type Block = [[i32; 8]; 8];

#[inline(always)]
fn transpose(block: &Block) -> Block {
    let mut out = [[0; 8]; 8];
    for (y, row) in block.iter().enumerate() {
        for (x, &value) in row.iter().enumerate() {
            out[x][y] = value;
        }
    }
    out
}

#[inline(always)]
fn pass(s: &Block) -> Block {
    let mut out = [[0; 8]; 8];
    for i in 0..8 {
        let a = |v: i32| v + (v >> 2);
        let c = |v: i32| v - (v >> 2) - (v >> 4);
        let d = |v: i32| v + (v >> 2) - (v >> 4);
        let (sum, difference) = (s[3][i] + s[5][i], s[3][i] - s[5][i]);
        let (even, odd) = (a(s[2][i]) + (s[6][i] >> 1), (s[2][i] >> 1) - a(s[6][i]));
        let (low, high) = (s[0][i] + s[4][i], s[0][i] - s[4][i]);
        let (p, q) = (s[1][i] + sum, s[1][i] - sum);
        let (r, t) = (difference + s[7][i], difference - s[7][i]);
        let outer = [d(p) + (r >> 2), q + c(t), c(q) - t, (p >> 2) - d(r)];
        let inner = [low + even, high + odd, high - odd, low - even];
        for k in 0..4 {
            out[k][i] = inner[k] + outer[k];
            out[7 - k][i] = inner[k] - outer[k];
        }
    }
    out
}

pub(crate) fn inverse(coefficients: &Block) -> Block {
    let mut out = transpose(&pass(&transpose(&pass(coefficients))));
    out.iter_mut().flatten().for_each(|v| *v >>= 6);
    out
}

pub(crate) fn put(dst: &mut [u8], stride: usize, block: &Block) {
    for (row, line) in dst.chunks_mut(stride).zip(block) {
        for (out, &value) in row[..8].iter_mut().zip(line) {
            *out = value.clamp(0, 255) as u8;
        }
    }
}

pub(crate) fn fill(dst: &mut [u8], stride: usize, value: i32) {
    for row in dst.chunks_mut(stride).take(8) {
        row[..8].fill(value.clamp(0, 255) as u8);
    }
}

pub(crate) fn add(dst: &mut [u8], stride: usize, block: &Block) {
    for (row, line) in dst.chunks_mut(stride).zip(block) {
        for (out, &value) in row[..8].iter_mut().zip(line) {
            *out = (*out as i32 + value).clamp(0, 255) as u8;
        }
    }
}

pub(crate) fn add_flat(dst: &mut [u8], stride: usize, value: i32) {
    for row in dst.chunks_mut(stride).take(8) {
        for out in &mut row[..8] {
            *out = (*out as i32 + value).clamp(0, 255) as u8;
        }
    }
}

pub(crate) fn mean(src: &[u8], stride: usize) -> i32 {
    let mut rows = [[0u16; 8]; 8];
    for (row, line) in rows.iter_mut().zip(src.chunks(stride)) {
        for (out, &value) in row.iter_mut().zip(&line[..8]) {
            *out = value as u16;
        }
    }
    let mut count = 8;
    while count > 1 {
        count /= 2;
        for i in 0..count {
            let (a, b) = (rows[2 * i], rows[2 * i + 1]);
            for x in 0..8 {
                rows[i][x] = (a[x] + b[x] + 1) >> 1;
            }
        }
    }
    rows[0].iter().map(|&v| v as i32).sum()
}

pub(crate) struct Reference<'a> {
    pub(crate) data: &'a [u8],
    pub(crate) width: usize,
    pub(crate) height: usize,
}

const WINDOW: usize = 24;

impl Reference<'_> {
    fn window<'b>(&'b self, x: i32, y: i32, size: usize, spare: &'b mut [u8; WINDOW * WINDOW]) -> (&'b [u8], usize) {
        if x >= 0 && y >= 0 && x as usize + size <= self.width && y as usize + size <= self.height {
            return (&self.data[y as usize * self.width + x as usize..], self.width);
        }
        for (dy, row) in spare.chunks_exact_mut(WINDOW).take(size).enumerate() {
            let line = (y + dy as i32).clamp(0, self.height as i32 - 1) as usize * self.width;
            for (dx, out) in row[..size].iter_mut().enumerate() {
                *out = self.data[line + (x + dx as i32).clamp(0, self.width as i32 - 1) as usize];
            }
        }
        (spare, WINDOW)
    }

    pub(crate) fn luma(&self, dst: &mut [u8], stride: usize, x: i32, y: i32, vector: (i32, i32)) {
        let mut spare = [0; WINDOW * WINDOW];
        let (x, y) = (x + (vector.0 >> 1), y + (vector.1 >> 1));
        let (half_x, half_y) = (vector.0 & 1 != 0, vector.1 & 1 != 0);
        if !half_x && !half_y {
            let (src, step) = self.window(x, y, 16, &mut spare);
            for (out, line) in dst.chunks_mut(stride).zip(src.chunks(step)).take(16) {
                out[..16].copy_from_slice(&line[..16]);
            }
            return;
        }
        let (src, step) = self.window(x - 2, y - 2, 21, &mut spare);
        let mut rows = [[0i32; 16]; 21];
        for (row, line) in rows.iter_mut().zip(src.chunks(step)) {
            let line = &line[..21];
            for (i, out) in row.iter_mut().enumerate() {
                *out = if half_x { half([line[i], line[i + 1], line[i + 2], line[i + 3], line[i + 4], line[i + 5]].map(i32::from)) } else { line[i + 2] as i32 };
            }
        }
        for (i, out) in dst.chunks_mut(stride).take(16).enumerate() {
            for (k, value) in out[..16].iter_mut().enumerate() {
                let filtered = if half_y { half([rows[i][k], rows[i + 1][k], rows[i + 2][k], rows[i + 3][k], rows[i + 4][k], rows[i + 5][k]]) } else { rows[i + 2][k] };
                *value = filtered.clamp(0, 255) as u8;
            }
        }
    }

    pub(crate) fn chroma(&self, dst: &mut [u8], stride: usize, x: i32, y: i32, vector: (i32, i32)) {
        let mut spare = [0; WINDOW * WINDOW];
        let (fx, fy) = (vector.0 & 3, vector.1 & 3);
        let (src, step) = self.window(x + (vector.0 >> 2), y + (vector.1 >> 2), 9, &mut spare);
        for (out, (line, next)) in dst.chunks_mut(stride).zip(src.chunks(step).zip(src[step..].chunks(step))).take(8) {
            let (out, line, next) = (&mut out[..8], &line[..9], &next[..9]);
            for i in 0..8 {
                let across = |row: &[u8]| row[i] as i32 * (4 - fx) + row[i + 1] as i32 * fx;
                out[i] = ((across(line) * (4 - fy) + across(next) * fy + 8) >> 4) as u8;
            }
        }
    }
}

#[inline(always)]
fn half(v: [i32; 6]) -> i32 {
    ((((v[2] + v[3]) * 19) >> 1) - (v[1] + v[4]) * 2 + ((v[0] + v[5]) >> 1) + 8) >> 4
}

const EDGE_STEP: usize = 8;

#[inline(always)]
fn soften(outer: u8, near: &mut u8, far: &mut u8, beyond: u8) {
    let (a, b) = (*near as i32, *far as i32);
    let shift = (3 * (b - a) - (beyond as i32 - outer as i32) + 4) >> 3;
    *near = (a + shift).clamp(0, 255) as u8;
    *far = (b - shift).clamp(0, 255) as u8;
}

pub(crate) fn soften_edges(data: &mut [u8], stride: usize, columns: &[usize], rows: &[usize]) {
    if !columns.is_empty() {
        data.par_chunks_mut(stride * EDGE_STEP).for_each(|part| {
            for line in part.chunks_exact_mut(stride) {
                for &x in columns {
                    if let [outer, near, far, beyond] = &mut line[x * EDGE_STEP - 2..x * EDGE_STEP + 2] {
                        soften(*outer, near, far, *beyond);
                    }
                }
            }
        });
    }
    let above = EDGE_STEP / 2;
    data[above * stride..].par_chunks_exact_mut(stride * EDGE_STEP).enumerate().for_each(|(i, part)| {
        if rows.binary_search(&(i + 1)).is_err() {
            return;
        }
        let (before, after) = part.split_at_mut(above * stride);
        let (outer, near) = before[(above - 2) * stride..].split_at_mut(stride);
        let (far, beyond) = after[..2 * stride].split_at_mut(stride);
        for ((outer, near), (far, beyond)) in outer.iter().zip(near).zip(far.iter_mut().zip(beyond.iter())) {
            soften(*outer, near, far, *beyond);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_is_softened_only_at_the_chosen_edges() {
        let step = |i: usize| if i < 8 { 100 } else { 108 };
        let across: Vec<u8> = (0..32 * 32).map(|i| step(i % 32)).collect();
        let down: Vec<u8> = (0..32 * 32).map(|i| step(i / 32)).collect();
        let mut changed = across.clone();
        soften_edges(&mut changed, 32, &[1], &[]);
        assert!(changed.chunks(32).all(|line| line[6..10] == [100, 102, 106, 108]));
        let mut changed = down.clone();
        soften_edges(&mut changed, 32, &[], &[1]);
        assert!((0..32).all(|x| [6, 7, 8, 9].map(|y| changed[y * 32 + x]) == [100, 102, 106, 108]));
        let mut changed = across.clone();
        soften_edges(&mut changed, 32, &[2, 3], &[1, 3]);
        assert_eq!(changed, across);
    }
}

use std::f32::consts::PI;

use crate::cri::wav;

const HEADER_MAGIC: &[u8] = b"ABEU";
const HEADER_SIZE: usize = 28;
const SEEK_MAGIC: &[u8] = b"SEEK";
const SEEK_HEADER: usize = 15;
const BLOCK_MAGIC: u16 = 0x9999;
const TRIMMED: u16 = 0xFFFF;
const MAX_CHANNELS: usize = 16;
const OVERLAP_SHARE: usize = 16;
const LEVEL_BITS: usize = 7;
const LEVEL_STEP: f32 = 0.152_891_65;
const RUN_UNIT: usize = 8;
const RUN_LENGTHS: [usize; 16] = [2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 32, 64];
const CRITICAL_BANDS: [usize; 25] = [100, 200, 300, 400, 510, 630, 770, 920, 1080, 1270, 1480, 1720, 2000, 2320, 2700, 3150, 3700, 4400, 5300, 6400, 7700, 9500, 12000, 15500, 24500];

fn u16_at(d: &[u8], p: usize) -> Option<u16> {
    Some(u16::from_le_bytes(d.get(p..p + 2)?.try_into().ok()?))
}

fn u32_at(d: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_le_bytes(d.get(p..p + 4)?.try_into().ok()?))
}

struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
}

impl Bits<'_> {
    fn take(&mut self, count: usize) -> Option<u32> {
        if self.pos + count > self.data.len() * 8 {
            return None;
        }
        let first = self.pos / 8;
        let mut word = [0; 8];
        let bytes = &self.data[first..self.data.len().min(first + 8)];
        word[..bytes.len()].copy_from_slice(bytes);
        let value = u64::from_le_bytes(word) >> (self.pos % 8) & ((1 << count) - 1);
        self.pos += count;
        Some(value as u32)
    }

    fn float(&mut self) -> Option<f32> {
        let power = self.take(5)? as i32;
        let value = self.take(23)? as f32 * 2f32.powi(power - 23);
        Some(if self.take(1)? != 0 { -value } else { value })
    }

    fn align(&mut self) {
        self.pos = self.pos.next_multiple_of(32);
    }
}

struct Transform {
    size: usize,
    bands: Vec<usize>,
    twist: Vec<(f32, f32)>,
    roots: Vec<(f32, f32)>,
    scale: f32,
}

fn unit(angle: f32) -> (f32, f32) {
    (angle.cos(), angle.sin())
}

fn multiply(a: (f32, f32), b: (f32, f32)) -> (f32, f32) {
    (a.0 * b.0 - a.1 * b.1, a.0 * b.1 + a.1 * b.0)
}

impl Transform {
    fn new(rate: usize) -> Transform {
        let size = match rate {
            44100.. => 2048,
            22050.. => 1024,
            _ => 512,
        };
        let half = rate.div_ceil(2);
        let count = 1 + CRITICAL_BANDS[..24].iter().take_while(|&&f| half > f).count();
        let mut bands = vec![2];
        bands.extend(CRITICAL_BANDS[..count - 1].iter().map(|f| f * size / half & !1));
        bands.push(size);
        Transform {
            size,
            bands,
            twist: (0..size).map(|k| unit(PI * k as f32 / (2 * size) as f32)).collect(),
            roots: (0..size / 2).map(|k| unit(2.0 * PI * k as f32 / size as f32)).collect(),
            scale: 2.0 / (size as f32).sqrt(),
        }
    }

    fn read(&self, bits: &mut Bits) -> Option<Vec<f32>> {
        let mut out = vec![0.0; self.size];
        out[0] = bits.float()?;
        out[1] = bits.float()?;
        let levels = (1..self.bands.len()).map(|_| Some((bits.take(LEVEL_BITS)? as f32 * LEVEL_STEP).exp())).collect::<Option<Vec<f32>>>()?;
        let mut band = 0;
        let mut at = 2;
        let mut run = [0u32; RUN_UNIT * 64];
        while at < self.size {
            let units = if bits.take(1)? != 0 { RUN_LENGTHS[bits.take(4)? as usize] } else { 1 };
            let end = (at + units * RUN_UNIT).min(self.size);
            let width = bits.take(4)? as usize;
            if width > 0 {
                let run = &mut run[..end - at];
                for value in run.iter_mut() {
                    *value = bits.take(width)?;
                }
                for (i, &value) in run.iter().enumerate().filter(|(_, v)| **v != 0) {
                    while self.bands[band + 1] <= at + i {
                        band += 1;
                    }
                    let level = levels[band] * value as f32;
                    out[at + i] = if bits.take(1)? != 0 { -level } else { level };
                }
            }
            at = end;
        }
        Some(out)
    }

    fn samples(&self, coefficients: &[f32]) -> Vec<f32> {
        let shift = usize::BITS - self.size.trailing_zeros();
        let mut work = vec![(0.0, 0.0); self.size];
        for (k, (&c, &(re, im))) in coefficients.iter().zip(&self.twist).enumerate() {
            work[k.reverse_bits() >> shift] = (c * re, c * im);
        }
        let mut half = 1;
        while half < self.size {
            let stride = self.size / (half * 2);
            for group in work.chunks_exact_mut(half * 2) {
                let (low, high) = group.split_at_mut(half);
                for (i, (a, b)) in low.iter_mut().zip(high).enumerate() {
                    let turned = multiply(*b, self.roots[i * stride]);
                    *b = (a.0 - turned.0, a.1 - turned.1);
                    *a = (a.0 + turned.0, a.1 + turned.1);
                }
            }
            half *= 2;
        }
        let mut out = vec![0.0; self.size];
        for n in 0..self.size / 2 {
            out[2 * n] = work[n].0 * self.scale;
            out[2 * n + 1] = work[self.size - 1 - n].0 * self.scale;
        }
        out
    }
}

fn blocks(d: &[u8], mut at: usize) -> Option<Vec<&[u8]>> {
    let mut out = Vec::new();
    while at < d.len() {
        if d[at..].starts_with(SEEK_MAGIC) {
            at = (u32_at(d, at + SEEK_HEADER - 4)? as usize).checked_mul(2)?.checked_add(at + SEEK_HEADER)?;
            continue;
        }
        if u16_at(d, at)? != BLOCK_MAGIC {
            return None;
        }
        let mut size = u16_at(d, at + 2)?;
        at += 4;
        if size == TRIMMED {
            size = u16_at(d, at)?;
            at += 4;
        }
        out.push(d.get(at..at + size as usize)?);
        at += size as usize;
    }
    Some(out)
}

pub(crate) fn to_wav(d: &[u8]) -> Option<Vec<u8>> {
    if !d.starts_with(HEADER_MAGIC) {
        return None;
    }
    let (channels, rate, length) = (*d.get(5)? as usize, u32_at(d, 8)?, u32_at(d, 12)? as usize);
    if !(1..=MAX_CHANNELS).contains(&channels) || rate == 0 {
        return None;
    }
    let blocks = blocks(d, HEADER_SIZE + u16_at(d, 24)? as usize * 2)?;
    let mut mixer = Mixer::new(channels, rate);
    let length = length.min(blocks.len() * mixer.step);
    for block in blocks {
        mixer.push(&mut Bits { data: block, pos: 0 })?;
    }
    mixer.pcm.truncate(length * channels * 2);
    Some(wav(channels, rate, &mixer.pcm))
}

pub(crate) fn packets_to_wav(channels: usize, rate: u32, packets: &[Vec<u8>]) -> Option<Vec<u8>> {
    if !(1..=MAX_CHANNELS).contains(&channels) || rate == 0 {
        return None;
    }
    let mut mixer = Mixer::new(channels, rate);
    for packet in packets {
        let mut bits = Bits { data: packet.get(4..)?, pos: 0 };
        while bits.pos < bits.data.len() * 8 {
            mixer.push(&mut bits)?;
            bits.align();
        }
    }
    Some(wav(channels, rate, &mixer.pcm))
}

struct Mixer {
    transform: Transform,
    step: usize,
    tails: Vec<Vec<f32>>,
    pcm: Vec<u8>,
}

impl Mixer {
    fn new(channels: usize, rate: u32) -> Mixer {
        let transform = Transform::new(rate as usize);
        let step = transform.size - transform.size / OVERLAP_SHARE;
        Mixer { transform, step, tails: vec![Vec::new(); channels], pcm: Vec::new() }
    }

    fn push(&mut self, bits: &mut Bits) -> Option<()> {
        let channels = self.tails.len();
        let overlap = self.transform.size - self.step;
        let start = self.pcm.len();
        self.pcm.resize(start + self.step * channels * 2, 0);
        for (channel, tail) in self.tails.iter_mut().enumerate() {
            if channel % 2 == 0 {
                bits.align();
                bits.take(2)?;
            }
            let mut samples = self.transform.samples(&self.transform.read(bits)?);
            for (i, (sample, old)) in samples.iter_mut().zip(tail.iter()).enumerate() {
                *sample = old + (*sample - old) * i as f32 / overlap as f32;
            }
            *tail = samples.split_off(self.step);
            for (i, sample) in samples.iter().enumerate() {
                let at = start + (i * channels + channel) * 2;
                self.pcm[at..at + 2].copy_from_slice(&(sample.round() as i16).to_le_bytes());
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Writer {
        data: Vec<u8>,
        used: usize,
    }

    impl Writer {
        fn put(&mut self, value: u32, count: usize) {
            for i in 0..count {
                if self.used % 8 == 0 {
                    self.data.push(0);
                }
                *self.data.last_mut().unwrap() |= ((value >> i & 1) as u8) << (self.used % 8);
                self.used += 1;
            }
        }
    }

    fn channel(w: &mut Writer, constant: u32, run: &[(u32, u32)]) {
        w.put(12, 5);
        w.put(constant << 11, 23);
        w.put(0, 1 + 29);
        for _ in 0..25 {
            w.put(0, LEVEL_BITS);
        }
        if !run.is_empty() {
            w.put(0, 1);
            w.put(3, 4);
            run.iter().for_each(|r| w.put(r.0, 3));
            run.iter().filter(|r| r.0 != 0).for_each(|r| w.put(r.1, 1));
        }
        for _ in 0..4 {
            w.put(0x1F, 5);
            w.put(0, 4);
        }
    }

    fn file(channels: u8, length: u32, blocks: &[Vec<u8>]) -> Vec<u8> {
        let mut d = HEADER_MAGIC.to_vec();
        d.extend_from_slice(&[1, channels, 0, 0]);
        d.extend_from_slice(&48000u32.to_le_bytes());
        d.extend_from_slice(&length.to_le_bytes());
        d.extend_from_slice(&[0; 12]);
        d.extend_from_slice(b"SEEK\0\x80\x07\0\0\0\0\x01\0\0\0\0\0");
        for (i, block) in blocks.iter().enumerate() {
            d.extend_from_slice(&BLOCK_MAGIC.to_le_bytes());
            if i + 1 == blocks.len() {
                d.extend_from_slice(&TRIMMED.to_le_bytes());
            }
            d.extend_from_slice(&(block.len() as u16).to_le_bytes());
            if i + 1 == blocks.len() {
                d.extend_from_slice(&[10, 0]);
            }
            d.extend_from_slice(block);
        }
        d
    }

    fn block(channels: &[u32]) -> Vec<u8> {
        let mut w = Writer::default();
        w.put(0, 2);
        channels.iter().for_each(|&c| channel(&mut w, c, &[]));
        w.data.resize(w.data.len().next_multiple_of(4), 0);
        w.data
    }

    fn pcm(wav: &[u8]) -> Vec<i16> {
        wav[44..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect()
    }

    #[test]
    fn constant_blocks_are_faded_into_each_other_and_trimmed() {
        let out = pcm(&to_wav(&file(2, 1930, &[block(&[2048, 1024]), block(&[1024, 1024])])).unwrap());
        let level = |constant: f32| (constant * 2.0 / 2048f32.sqrt()).round() as i16;
        let (loud, quiet) = (level(2048.0), level(1024.0));
        assert_eq!(out.len(), 1930 * 2);
        assert_eq!((out[0], out[1], out[1919 * 2]), (loud, quiet, loud));
        assert!(out[1929 * 2] < loud && out[1929 * 2] > quiet);
        assert_eq!(out[1929 * 2 + 1], quiet);
    }

    #[test]
    fn signs_follow_the_whole_run_of_magnitudes() {
        let mut w = Writer::default();
        channel(&mut w, 0, &[(5, 1), (0, 0), (3, 0), (0, 0), (0, 0), (0, 0), (0, 0), (7, 1)]);
        let out = Transform::new(48000).read(&mut Bits { data: &w.data, pos: 0 }).unwrap();
        assert_eq!(out[2..10], [-5.0, 0.0, 3.0, 0.0, 0.0, 0.0, 0.0, -7.0]);
        assert!(out[10..].iter().all(|&v| v == 0.0));
    }

    #[test]
    fn transform_matches_the_cosine_sum() {
        let t = Transform::new(16000);
        let coefficients: Vec<f32> = (0..t.size).map(|k| ((k * 37 % 101) as f32 - 50.0) / (1 + k) as f32).collect();
        let out = t.samples(&coefficients);
        for n in [0, 1, 100, 511] {
            let sum: f64 = coefficients.iter().enumerate().map(|(k, &c)| c as f64 * (std::f64::consts::PI * k as f64 * (2 * n + 1) as f64 / (2 * t.size) as f64).cos()).sum();
            assert!((out[n] as f64 - sum * t.scale as f64).abs() < 1e-3);
        }
    }

    #[test]
    fn packets_of_a_video_continue_each_other() {
        let packet = |blocks: &[Vec<u8>]| [vec![0; 4], blocks.concat()].concat();
        let (loud, quiet) = (block(&[2048, 1024]), block(&[1024, 1024]));
        let whole = packets_to_wav(2, 48000, &[packet(&[loud.clone(), quiet.clone()])]).unwrap();
        assert_eq!(pcm(&whole).len(), 1920 * 2 * 2);
        assert_eq!(whole, packets_to_wav(2, 48000, &[packet(&[loud.clone()]), packet(&[quiet])]).unwrap());
        assert!(packets_to_wav(2, 48000, &[packet(&[loud[..40].to_vec()])]).is_none());
    }

    #[test]
    fn damaged_data_is_refused() {
        let good = file(1, 1920, &[block(&[1])]);
        assert!(to_wav(&good).is_some());
        assert!(to_wav(&good[..good.len() - 8]).is_none());
        assert!(to_wav(b"OggS").is_none());
    }
}

use std::sync::RwLock;

use crate::hca_tables::*;

const SUBFRAMES: usize = 8;
const SAMPLES: usize = 128;
const HALF: usize = 64;
const MDCT_BITS: usize = 7;
const MASK: u32 = 0x7F7F7F7F;
const V200: u32 = 0x0200;
const CIPHER_KEYED: u32 = 56;
const CHECKSUM_BITS: usize = 16;

static KEYS: RwLock<Vec<u64>> = RwLock::new(Vec::new());

#[derive(Clone, Copy, PartialEq, Default)]
enum Kind {
    #[default]
    Discrete,
    Primary,
    Secondary,
}

struct Bits<'a> {
    data: &'a [u8],
    size: usize,
    bit: usize,
}

impl<'a> Bits<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, size: data.len() * 8, bit: 0 }
    }

    fn peek(&self, n: usize) -> u32 {
        if n == 0 || self.bit + n > self.size {
            return 0;
        }
        let byte = self.bit >> 3;
        let mut v: u64 = 0;
        for i in 0..5 {
            v = (v << 8) | *self.data.get(byte + i).unwrap_or(&0) as u64;
        }
        ((v >> (40 - (self.bit & 7) - n)) & ((1u64 << n) - 1)) as u32
    }

    fn read(&mut self, n: usize) -> u32 {
        let v = self.peek(n);
        self.bit += n;
        v
    }

    fn skip(&mut self, n: isize) {
        self.bit = (self.bit as isize + n).max(0) as usize;
    }
}

fn f(bits: u32) -> f32 {
    f32::from_bits(bits)
}

pub struct Header {
    pub version: u32,
    pub header_size: usize,
    pub channels: usize,
    pub sample_rate: u32,
    pub frame_count: usize,
    pub encoder_delay: usize,
    pub encoder_padding: usize,
    pub frame_size: usize,
    min_resolution: u32,
    max_resolution: u32,
    track_count: usize,
    channel_config: u32,
    total_band_count: usize,
    base_band_count: usize,
    stereo_band_count: usize,
    bands_per_hfr_group: usize,
    ath_type: u32,
    pub ciph_type: u32,
}

pub fn parse_header(d: &[u8]) -> Option<Header> {
    let mut br = Bits::new(d);
    let tag = |br: &Bits, name: u32| br.peek(32) & MASK == name;
    if !tag(&br, 0x48434100) {
        return None;
    }
    br.skip(32);
    let version = br.read(16);
    let header_size = br.read(16) as usize;
    if ![0x0101, 0x0102, 0x0103, 0x0200, 0x0300].contains(&version) || d.len() < header_size {
        return None;
    }
    let mut size = header_size.checked_sub(8)?;
    if size < 0x10 || !tag(&br, 0x666D7400) {
        return None;
    }
    br.skip(32);
    let channels = br.read(8) as usize;
    let sample_rate = br.read(24);
    let frame_count = br.read(32) as usize;
    let encoder_delay = br.read(16) as usize;
    let encoder_padding = br.read(16) as usize;
    if !(1..=16).contains(&channels) || frame_count == 0 || sample_rate == 0 {
        return None;
    }
    size -= 0x10;
    let mut h = Header {
        version,
        header_size,
        channels,
        sample_rate,
        frame_count,
        encoder_delay,
        encoder_padding,
        frame_size: 0,
        min_resolution: 0,
        max_resolution: 0,
        track_count: 0,
        channel_config: 0,
        total_band_count: 0,
        base_band_count: 0,
        stereo_band_count: 0,
        bands_per_hfr_group: 0,
        ath_type: 0,
        ciph_type: 0,
    };
    let mut ms_stereo = 0;
    if size >= 0x10 && tag(&br, 0x636F6D70) {
        br.skip(32);
        h.frame_size = br.read(16) as usize;
        h.min_resolution = br.read(8);
        h.max_resolution = br.read(8);
        h.track_count = br.read(8) as usize;
        h.channel_config = br.read(8);
        h.total_band_count = br.read(8) as usize;
        h.base_band_count = br.read(8) as usize;
        h.stereo_band_count = br.read(8) as usize;
        h.bands_per_hfr_group = br.read(8) as usize;
        ms_stereo = br.read(8);
        br.read(8);
        size -= 0x10;
    } else if size >= 0x0c && tag(&br, 0x64656300) {
        br.skip(32);
        h.frame_size = br.read(16) as usize;
        h.min_resolution = br.read(8);
        h.max_resolution = br.read(8);
        h.total_band_count = br.read(8) as usize + 1;
        h.base_band_count = br.read(8) as usize + 1;
        h.track_count = br.read(4) as usize;
        h.channel_config = br.read(4);
        let stereo_type = br.read(8);
        if stereo_type == 0 {
            h.base_band_count = h.total_band_count;
        }
        h.stereo_band_count = h.total_band_count.checked_sub(h.base_band_count)?;
        size -= 0x0c;
    } else {
        return None;
    }
    if size >= 0x08 && tag(&br, 0x76627200) {
        return None;
    }
    if size >= 0x06 && tag(&br, 0x61746800) {
        br.skip(32);
        h.ath_type = br.read(16);
    } else {
        h.ath_type = if version < V200 { 1 } else { 0 };
    }
    if size >= 0x10 && tag(&br, 0x6C6F6F70) {
        br.skip(32 + 32 + 32 + 16 + 16);
        size -= 0x10;
    }
    if size >= 0x06 && tag(&br, 0x63697068) {
        br.skip(32);
        h.ciph_type = br.read(16);
    }
    if !(8..=0xFFFF).contains(&h.frame_size) || ms_stereo != 0 || h.ath_type > 1 || ![0, 1, CIPHER_KEYED].contains(&h.ciph_type) {
        return None;
    }
    if version <= V200 {
        if h.min_resolution != 1 || h.max_resolution != 15 {
            return None;
        }
    } else if h.min_resolution > h.max_resolution || h.max_resolution > 15 {
        return None;
    }
    h.track_count = h.track_count.max(1);
    if h.track_count > channels
        || h.total_band_count > SAMPLES
        || h.total_band_count == 0
        || h.base_band_count + h.stereo_band_count > h.total_band_count
        || h.base_band_count + h.stereo_band_count == 0
        || h.stereo_band_count > h.base_band_count
        || h.bands_per_hfr_group > SAMPLES
    {
        return None;
    }
    Some(h)
}

fn channel_kinds(h: &Header) -> Vec<Kind> {
    use Kind::*;
    let mut kinds = vec![Discrete; h.channels];
    let per_track = h.channels / h.track_count;
    if h.stereo_band_count == 0 || per_track < 2 {
        return kinds;
    }
    for t in 0..h.track_count {
        let pattern: &[Kind] = match per_track {
            2 => &[Primary, Secondary],
            3 => &[Primary, Secondary, Discrete],
            4 if h.channel_config == 0 => &[Primary, Secondary, Primary, Secondary],
            4 => &[Primary, Secondary, Discrete, Discrete],
            5 if h.channel_config <= 2 => &[Primary, Secondary, Discrete, Primary, Secondary],
            5 => &[Primary, Secondary, Discrete, Discrete, Discrete],
            6 => &[Primary, Secondary, Discrete, Discrete, Primary, Secondary],
            7 => &[Primary, Secondary, Discrete, Discrete, Primary, Secondary, Discrete],
            8 => &[Primary, Secondary, Discrete, Discrete, Primary, Secondary, Primary, Secondary],
            _ => &[],
        };
        for (i, k) in pattern.iter().enumerate() {
            kinds[t * per_track + i] = *k;
        }
    }
    kinds
}

struct Channel {
    kind: Kind,
    coded_count: usize,
    intensity: [u8; SUBFRAMES],
    scalefactors: [u8; SAMPLES],
    resolution: [u8; SAMPLES],
    noises: [u8; SAMPLES],
    noise_count: usize,
    valid_count: usize,
    gain: [f32; SAMPLES],
    spectra: [[f32; SAMPLES]; SUBFRAMES],
    previous: [f32; SAMPLES],
    wave: [[f32; SAMPLES]; SUBFRAMES],
}

impl Channel {
    fn new(kind: Kind, coded_count: usize) -> Self {
        Self {
            kind,
            coded_count,
            intensity: [0; SUBFRAMES],
            scalefactors: [0; SAMPLES],
            resolution: [0; SAMPLES],
            noises: [0; SAMPLES],
            noise_count: 0,
            valid_count: 0,
            gain: [0.0; SAMPLES],
            spectra: [[0.0; SAMPLES]; SUBFRAMES],
            previous: [0.0; SAMPLES],
            wave: [[0.0; SAMPLES]; SUBFRAMES],
        }
    }

    fn unpack_scalefactors(&mut self, br: &mut Bits, hfr_group_count: usize, version: u32) -> Option<()> {
        let cs_count = self.coded_count;
        let hs_count = if self.kind == Kind::Secondary || hfr_group_count == 0 || version <= V200 { 0 } else { hfr_group_count };
        let sf_count = (cs_count + hs_count).min(SAMPLES);
        let delta_bits = br.read(3) as usize;
        if delta_bits >= 6 {
            for i in 0..sf_count {
                self.scalefactors[i] = br.read(6) as u8;
            }
        } else if delta_bits > 0 {
            let expected = (1u32 << delta_bits) - 1;
            let mut value = br.read(6) as i32;
            self.scalefactors[0] = value as u8;
            for i in 1..sf_count {
                let delta = br.read(delta_bits);
                if delta == expected {
                    value = br.read(6) as i32;
                } else {
                    value += delta as i32 - (expected >> 1) as i32;
                    if !(0..64).contains(&value) {
                        return None;
                    }
                }
                self.scalefactors[i] = value as u8;
            }
        } else {
            self.scalefactors = [0; SAMPLES];
        }
        for i in (1..=hs_count).rev() {
            self.scalefactors[SAMPLES - 1 - hs_count + i] = self.scalefactors[cs_count - 1 + i];
        }
        Some(())
    }

    fn unpack_intensity(&mut self, br: &mut Bits, hfr_group_count: usize, version: u32) -> Option<()> {
        if self.kind == Kind::Secondary {
            let mut value = br.peek(4) as u8;
            if version <= V200 {
                self.intensity[0] = value;
                if value < 15 {
                    br.skip(4);
                    for i in 1..SUBFRAMES {
                        self.intensity[i] = br.read(4) as u8;
                    }
                }
            } else if value < 15 {
                br.skip(4);
                let delta_bits = br.read(2) as usize;
                self.intensity[0] = value;
                if delta_bits == 3 {
                    for i in 1..SUBFRAMES {
                        self.intensity[i] = br.read(4) as u8;
                    }
                } else {
                    let bmax = (2u32 << delta_bits) - 1;
                    for i in 1..SUBFRAMES {
                        let delta = br.read(delta_bits + 1);
                        if delta == bmax {
                            value = br.read(4) as u8;
                        } else {
                            let v = value as i32 - (bmax >> 1) as i32 + delta as i32;
                            if !(0..=15).contains(&v) {
                                return Some(());
                            }
                            value = v as u8;
                        }
                        self.intensity[i] = value;
                    }
                }
            } else {
                br.skip(4);
                self.intensity = [7; SUBFRAMES];
            }
        } else if version <= V200 {
            for i in 0..hfr_group_count {
                self.scalefactors[SAMPLES - hfr_group_count + i] = br.read(6) as u8;
            }
        }
        Some(())
    }

    fn calculate_resolution(&mut self, packed_noise_level: u32, ath: &[u8; SAMPLES], min_res: u32, max_res: u32) {
        let mut noise_count = 0;
        let mut valid_count = 0;
        for i in 0..self.coded_count {
            let mut res: u32 = 0;
            let sf = self.scalefactors[i] as i32;
            if sf > 0 {
                let noise_level = ath[i] as i32 + ((packed_noise_level.wrapping_add(i as u32)) >> 8) as i32;
                let pos = noise_level + 1 - ((5 * sf) >> 1);
                res = if pos < 0 { 15 } else if pos <= 65 { INVERT_TABLE[pos as usize] as u32 } else { 0 };
                res = res.clamp(min_res, max_res.max(min_res));
                if res < 1 {
                    self.noises[noise_count] = i as u8;
                    noise_count += 1;
                } else {
                    self.noises[SAMPLES - 1 - valid_count] = i as u8;
                    valid_count += 1;
                }
            }
            self.resolution[i] = res as u8;
        }
        self.noise_count = noise_count;
        self.valid_count = valid_count;
        for r in &mut self.resolution[self.coded_count..] {
            *r = 0;
        }
    }

    fn calculate_gain(&mut self) {
        for i in 0..self.coded_count {
            self.gain[i] = f(SCALING_TABLE[self.scalefactors[i] as usize]) * f(RANGE_TABLE[self.resolution[i] as usize]);
        }
    }

    fn dequantize(&mut self, br: &mut Bits, subframe: usize) {
        for i in 0..self.coded_count {
            let res = self.resolution[i] as usize;
            let bits = MAX_BIT_TABLE[res] as usize;
            let code = br.read(bits);
            let qc = if res > 7 {
                let signed = (1 - ((code & 1) as i32) * 2) * (code >> 1) as i32;
                if signed == 0 {
                    br.skip(-1);
                }
                signed as f32
            } else {
                let index = (res << 4) + code as usize;
                br.skip(READ_BIT_TABLE[index] as isize - bits as isize);
                READ_VAL_TABLE[index]
            };
            self.spectra[subframe][i] = self.gain[i] * qc;
        }
        for v in &mut self.spectra[subframe][self.coded_count..] {
            *v = 0.0;
        }
    }

    fn reconstruct_noise(&mut self, min_res: u32, random: &mut u32, subframe: usize) {
        if min_res > 0 || self.valid_count == 0 || self.noise_count == 0 {
            return;
        }
        for i in 0..self.noise_count {
            *random = random.wrapping_mul(0x343FD).wrapping_add(0x269EC3);
            let out = ((*random >> 16) & 0x7FFF) as usize;
            let random_index = SAMPLES - self.valid_count + ((out * self.valid_count) >> 15);
            let target = self.noises[i] as usize;
            let source = self.noises[random_index] as usize;
            let sc = (self.scalefactors[target] as i32 - self.scalefactors[source] as i32 + 62).max(0) as usize;
            self.spectra[subframe][target] = f(SCALE_CONVERSION_TABLE[sc.min(127)]) * self.spectra[subframe][source];
        }
    }

    fn reconstruct_high_frequency(&mut self, h: &Header, hfr_group_count: usize, subframe: usize) {
        if h.bands_per_hfr_group == 0 || self.kind == Kind::Secondary {
            return;
        }
        let start = h.stereo_band_count + h.base_band_count;
        let mut high = start as isize;
        let mut low = start as isize - 1;
        let group_limit = if h.version <= V200 { hfr_group_count } else { hfr_group_count >> 1 };
        'groups: for group in 0..hfr_group_count {
            let adjust = if group < group_limit { -1 } else { 1 };
            for _ in 0..h.bands_per_hfr_group {
                if high >= h.total_band_count as isize || low < 0 {
                    break 'groups;
                }
                let hfr = self.scalefactors[SAMPLES - hfr_group_count + group] as i32;
                let sc = (hfr - self.scalefactors[low as usize] as i32 + 63).max(0) as usize;
                self.spectra[subframe][high as usize] = f(SCALE_CONVERSION_TABLE[sc.min(127)]) * self.spectra[subframe][low as usize];
                high += 1;
                low += adjust;
            }
        }
        if high > 0 {
            self.spectra[subframe][high as usize - 1] = 0.0;
        }
    }

    fn imdct(&mut self, subframe: usize) {
        let mut a = self.spectra[subframe];
        let mut b = [0.0f32; SAMPLES];
        let (mut count1, mut count2) = (1usize, HALF);
        for _ in 0..MDCT_BITS {
            let mut src = 0;
            for j in 0..count1 {
                let base = j * 2 * count2;
                for k in 0..count2 {
                    let (x, y) = (a[src], a[src + 1]);
                    src += 2;
                    b[base + k] = x + y;
                    b[base + count2 + k] = x - y;
                }
            }
            std::mem::swap(&mut a, &mut b);
            count1 <<= 1;
            count2 >>= 1;
        }
        let (mut count1, mut count2) = (HALF, 1usize);
        for i in 0..MDCT_BITS {
            let mut t = i * 64;
            for j in 0..count1 {
                let base = j * 2 * count2;
                for k in 0..count2 {
                    let x = a[base + k];
                    let y = a[base + count2 + k];
                    let (s, c) = (f(SIN_TABLES[t]), f(COS_TABLES[t]));
                    t += 1;
                    b[base + k] = x * s - y * c;
                    b[base + 2 * count2 - 1 - k] = x * c + y * s;
                }
            }
            std::mem::swap(&mut a, &mut b);
            count1 >>= 1;
            count2 <<= 1;
        }
        let w = |i: usize| f(WINDOW[i]);
        let prev = self.previous;
        for i in 0..HALF {
            self.wave[subframe][i] = w(i) * a[i + HALF] + prev[i];
            self.wave[subframe][i + HALF] = w(i + HALF) * a[SAMPLES - 1 - i] - prev[i + HALF];
            self.previous[i] = w(SAMPLES - 1 - i) * a[HALF - i - 1];
            self.previous[i + HALF] = w(HALF - i - 1) * a[i];
        }
        self.spectra[subframe] = a;
    }
}

fn parse_key(text: &str) -> Option<u64> {
    let hex = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X"));
    match hex {
        Some(digits) => u64::from_str_radix(digits, 16).ok(),
        None if text.bytes().any(|b| b.is_ascii_alphabetic()) => u64::from_str_radix(text, 16).ok(),
        None => text.parse().ok(),
    }
}

pub fn set_keys(text: &str) -> Result<(), String> {
    let keys = text
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .map(|s| parse_key(s).filter(|k| *k != 0).ok_or_else(|| "invalid HCA key".to_string()))
        .collect::<Result<Vec<u64>, String>>()?;
    *KEYS.write().unwrap_or_else(|e| e.into_inner()) = keys;
    Ok(())
}

fn keys() -> Vec<u64> {
    KEYS.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn has_keys() -> bool {
    !keys().is_empty()
}

pub fn needs_key(d: &[u8]) -> bool {
    parse_header(d).is_some_and(|h| h.ciph_type == CIPHER_KEYED)
}

fn with_subkey(key: u64, subkey: u16) -> u64 {
    if subkey == 0 {
        return key;
    }
    key.wrapping_mul((subkey as u64) << 16 | (!subkey).wrapping_add(2) as u64)
}

fn nibble_table(seed: u8) -> [u8; 16] {
    let (mul, add) = ((seed & 1) << 3 | 5, seed & 0xE | 1);
    let mut value = seed >> 4;
    std::array::from_fn(|_| {
        value = value.wrapping_mul(mul).wrapping_add(add) & 0xF;
        value
    })
}

fn keyed_table(key: u64) -> [u8; 256] {
    let k = key.wrapping_sub(1).to_le_bytes();
    let seeds = [
        k[1], k[1] ^ k[6], k[2] ^ k[3], k[2], k[2] ^ k[1], k[3] ^ k[4], k[3], k[3] ^ k[2],
        k[4] ^ k[5], k[4], k[4] ^ k[3], k[5] ^ k[6], k[5], k[5] ^ k[4], k[6] ^ k[1], k[6],
    ];
    let high = nibble_table(k[0]);
    let rows = seeds.map(nibble_table);
    let mut table = [0u8; 256];
    let shuffled = (1..=256usize).map(|i| i * 17 & 0xFF).map(|x| high[x >> 4] << 4 | rows[x >> 4][x & 15]).filter(|v| *v != 0 && *v != 0xFF);
    for (slot, v) in table[1..255].iter_mut().zip(shuffled) {
        *slot = v;
    }
    table[0xFF] = 0xFF;
    table
}

fn cipher_table(ciph_type: u32) -> [u8; 256] {
    let mut table = [0u8; 256];
    if ciph_type == 1 {
        let mut v: u32 = 0;
        for slot in table.iter_mut().take(255).skip(1) {
            v = (v * 13 + 11) & 0xFF;
            if v == 0 || v == 0xFF {
                v = (v * 13 + 11) & 0xFF;
            }
            *slot = v as u8;
        }
        table[0xFF] = 0xFF;
    } else {
        for (i, slot) in table.iter_mut().enumerate() {
            *slot = i as u8;
        }
    }
    table
}

fn ath_curve(h: &Header) -> [u8; SAMPLES] {
    let mut curve = [0u8; SAMPLES];
    if h.ath_type != 1 {
        return curve;
    }
    let mut acc: u32 = 0;
    for i in 0..SAMPLES {
        acc = acc.wrapping_add(h.sample_rate);
        let index = (acc >> 13) as usize;
        if index >= 654 {
            for c in &mut curve[i..] {
                *c = 0xFF;
            }
            break;
        }
        curve[i] = ATH_BASE_CURVE[index];
    }
    curve
}

pub fn is_hca(d: &[u8]) -> bool {
    d.len() >= 4 && u32::from_be_bytes([d[0], d[1], d[2], d[3]]) & MASK == 0x48434100
}

pub fn decodable(header: &[u8]) -> bool {
    parse_header(header).is_some()
}

pub fn header_size(d: &[u8]) -> Option<usize> {
    if !is_hca(d) {
        return None;
    }
    Some(u16::from_be_bytes([*d.get(6)?, *d.get(7)?]) as usize)
}

pub fn to_wav(d: &[u8], subkey: u16) -> Option<Vec<u8>> {
    let h = parse_header(d)?;
    if h.ciph_type != CIPHER_KEYED {
        return decode(d, &h, &cipher_table(h.ciph_type));
    }
    keys().into_iter().find_map(|key| decode(d, &h, &keyed_table(with_subkey(key, subkey))))
}

fn decode(d: &[u8], h: &Header, cipher: &[u8; 256]) -> Option<Vec<u8>> {
    let kinds = channel_kinds(h);
    let mut channels: Vec<Channel> = kinds
        .iter()
        .map(|&k| Channel::new(k, h.base_band_count + if k == Kind::Secondary { 0 } else { h.stereo_band_count }))
        .collect();
    let hfr_group_count = if h.bands_per_hfr_group > 0 {
        (h.total_band_count - h.base_band_count - h.stereo_band_count).div_ceil(h.bands_per_hfr_group)
    } else {
        0
    };
    let ath = ath_curve(h);
    let mut random: u32 = 1;
    let available_frames = d.len().saturating_sub(h.header_size) / h.frame_size;
    let frame_count = h.frame_count.min(available_frames);
    let total = frame_count.checked_mul(SUBFRAMES)?.checked_mul(SAMPLES)?;
    let keep = total.saturating_sub(h.encoder_delay.saturating_add(h.encoder_padding));
    let mut pcm: Vec<u8> = Vec::new();
    let cap = keep.checked_mul(h.channels)?.checked_mul(2)?;
    pcm.try_reserve_exact(cap).ok()?;
    let mut sample_index = 0usize;
    let mut frame = vec![0u8; h.frame_size];
    for n in 0..frame_count {
        let start = h.header_size + n * h.frame_size;
        let Some(src) = d.get(start..start + h.frame_size) else { break };
        if src[0] != 0xFF || src[1] != 0xFF {
            break;
        }
        for (dst, s) in frame.iter_mut().zip(src) {
            *dst = cipher[*s as usize];
        }
        let mut br = Bits::new(&frame);
        br.skip(16);
        let noise = br.read(9);
        let boundary = br.read(7);
        let packed = (noise << 8).wrapping_sub(boundary);
        for ch in channels.iter_mut() {
            ch.unpack_scalefactors(&mut br, hfr_group_count, h.version)?;
            ch.unpack_intensity(&mut br, hfr_group_count, h.version)?;
            ch.calculate_resolution(packed, &ath, h.min_resolution, h.max_resolution);
            ch.calculate_gain();
        }
        for sub in 0..SUBFRAMES {
            for ch in channels.iter_mut() {
                ch.dequantize(&mut br, sub);
            }
        }
        if h.ciph_type == CIPHER_KEYED && br.bit + CHECKSUM_BITS > br.size {
            return None;
        }
        for sub in 0..SUBFRAMES {
            let hfr_channels = if h.channel_config & 0x80 != 0 { 1 } else { h.channels };
            for ch in channels.iter_mut().take(hfr_channels) {
                ch.reconstruct_noise(h.min_resolution, &mut random, sub);
                ch.reconstruct_high_frequency(h, hfr_group_count, sub);
            }
            if h.stereo_band_count > 0 {
                for c in 0..h.channels.saturating_sub(1) {
                    if channels[c].kind != Kind::Primary {
                        continue;
                    }
                    let ratio_l = f(INTENSITY_RATIO_TABLE[channels[c + 1].intensity[sub] as usize & 15]);
                    let ratio_r = 2.0 - ratio_l;
                    for band in h.base_band_count..h.total_band_count {
                        let v = channels[c].spectra[sub][band];
                        channels[c].spectra[sub][band] = v * ratio_l;
                        channels[c + 1].spectra[sub][band] = v * ratio_r;
                    }
                }
            }
            for ch in channels.iter_mut() {
                ch.imdct(sub);
            }
        }
        for sub in 0..SUBFRAMES {
            for i in 0..SAMPLES {
                if sample_index >= h.encoder_delay && sample_index - h.encoder_delay < keep {
                    for ch in &channels {
                        let s = ((ch.wave[sub][i] * 32768.0) as i32).clamp(-32768, 32767) as i16;
                        pcm.extend_from_slice(&s.to_le_bytes());
                    }
                }
                sample_index += 1;
            }
        }
    }
    if pcm.is_empty() {
        return None;
    }
    Some(crate::cri::wav(h.channels, h.sample_rate, &pcm))
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_garbage() {
        assert!(super::to_wav(b"HCA\0\x03\x00\x00\x60", 0).is_none());
        assert!(!super::is_hca(b"RIFF"));
    }

    #[test]
    fn keyed_tables_are_permutations() {
        for key in [1u64, 0x0123_4567_89AB_CDEF, super::with_subkey(987654321, 0x1234)] {
            let mut table = super::keyed_table(key);
            assert_eq!((table[0], table[255]), (0, 255));
            table.sort();
            assert!(table.iter().enumerate().all(|(i, v)| i == *v as usize));
        }
    }

    #[test]
    fn keys_are_decimal_or_hexadecimal() {
        assert_eq!(super::parse_key("1234"), Some(1234));
        assert_eq!(super::parse_key("0x1234"), Some(0x1234));
        assert_eq!(super::parse_key("00ab"), Some(0xAB));
        assert_eq!(super::parse_key("xyz"), None);
        assert_eq!(super::with_subkey(5, 0), 5);
        assert_eq!(super::with_subkey(1, 2), 0x2FFFF);
    }

    #[test]
    fn decodes_silence_frames() {
        let mut h = Vec::new();
        h.extend_from_slice(b"HCA\0");
        h.extend_from_slice(&0x0200u16.to_be_bytes());
        h.extend_from_slice(&0x0040u16.to_be_bytes());
        h.extend_from_slice(b"fmt\0");
        h.push(2);
        h.extend_from_slice(&44100u32.to_be_bytes()[1..]);
        h.extend_from_slice(&2u32.to_be_bytes());
        h.extend_from_slice(&0u16.to_be_bytes());
        h.extend_from_slice(&0u16.to_be_bytes());
        h.extend_from_slice(b"comp");
        h.extend_from_slice(&0x100u16.to_be_bytes());
        h.extend_from_slice(&[1, 15, 1, 0, 128, 100, 28, 0, 0, 0]);
        h.resize(0x40, 0);
        let mut d = h.clone();
        for _ in 0..2 {
            let mut frame = vec![0u8; 0x100];
            frame[0] = 0xFF;
            frame[1] = 0xFF;
            d.extend_from_slice(&frame);
        }
        let wav = super::to_wav(&d, 0).unwrap();
        assert_eq!(wav.len(), 44 + 2 * 1024 * 2 * 2);
        assert!(wav[44..].iter().all(|&b| b == 0));
    }
}

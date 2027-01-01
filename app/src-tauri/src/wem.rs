use unityfs::fsb5::Ogg;

use crate::cri::wav;

const PCM: u16 = 0x0001;
const PCM_EXTENSIBLE: u16 = 0xFFFE;
const PTADPCM: u16 = 0x8311;
const VORBIS: u16 = 0xFFFF;
const VORBIS_FMT_SIZE: usize = 0x42;
const VORBIS_INFO: usize = 0x18;
const STANDARD_PACKETS: [u32; 4] = [0x4A, 0x4B, 0x69, 0x70];
const PTADPCM_TABLE: [[(i32, usize); 8]; 12] = [
    [(0, 0), (1, 0), (2, 0), (3, 0), (5, 1), (7, 1), (10, 2), (14, 2)],
    [(1, 0), (3, 1), (5, 1), (7, 1), (10, 2), (14, 2), (20, 3), (28, 3)],
    [(2, 1), (6, 2), (10, 2), (14, 2), (20, 3), (28, 3), (40, 4), (56, 4)],
    [(4, 2), (12, 3), (20, 3), (28, 3), (40, 4), (56, 4), (80, 5), (112, 5)],
    [(8, 3), (24, 4), (40, 4), (56, 4), (80, 5), (112, 5), (160, 6), (224, 6)],
    [(16, 4), (48, 5), (80, 5), (112, 5), (160, 6), (224, 6), (320, 7), (448, 7)],
    [(32, 5), (96, 6), (160, 6), (224, 6), (320, 7), (448, 7), (640, 8), (896, 8)],
    [(64, 6), (192, 7), (320, 7), (448, 7), (640, 8), (896, 8), (1280, 9), (1792, 9)],
    [(128, 7), (384, 8), (640, 8), (896, 8), (1280, 9), (1792, 9), (2560, 10), (3584, 10)],
    [(256, 8), (768, 9), (1280, 9), (1792, 9), (2560, 10), (3584, 10), (5120, 11), (7168, 11)],
    [(512, 9), (1536, 10), (2560, 10), (3584, 10), (5120, 11), (7168, 11), (10240, 11), (14336, 11)],
    [(1024, 10), (3072, 11), (5120, 11), (7168, 11), (10240, 11), (14336, 11), (20480, 11), (28672, 11)],
];
static CODEBOOKS: &[u8] = include_bytes!("wem_codebooks.bin");

fn u16_at(d: &[u8], p: usize) -> Option<u16> {
    Some(u16::from_le_bytes(d.get(p..p + 2)?.try_into().ok()?))
}

fn u32_at(d: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_le_bytes(d.get(p..p + 4)?.try_into().ok()?))
}

fn ilog(v: u32) -> u32 {
    u32::BITS - v.leading_zeros()
}

struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl BitReader<'_> {
    fn read(&mut self, bits: u32) -> Option<u32> {
        let mut value = 0;
        for i in 0..bits {
            let byte = *self.data.get(self.pos / 8)?;
            value |= ((byte >> (self.pos % 8)) as u32 & 1) << i;
            self.pos += 1;
        }
        Some(value)
    }
}

#[derive(Default)]
struct BitWriter {
    out: Vec<u8>,
    used: u32,
}

impl BitWriter {
    fn write(&mut self, value: u32, bits: u32) {
        for i in 0..bits {
            if self.used == 0 {
                self.out.push(0);
            }
            *self.out.last_mut().unwrap() |= (((value >> i) & 1) as u8) << self.used;
            self.used = (self.used + 1) % 8;
        }
    }

    fn copy(&mut self, from: &mut BitReader, bits: u32) -> Option<u32> {
        let value = from.read(bits)?;
        self.write(value, bits);
        Some(value)
    }
}

fn codebook(id: usize) -> Option<&'static [u8]> {
    let table = u32_at(CODEBOOKS, CODEBOOKS.len() - 4)? as usize;
    let offset = |i: usize| Some(u32_at(CODEBOOKS, table + i * 4)? as usize);
    CODEBOOKS.get(offset(id)?..offset(id + 1)?)
}

fn lookup_values(entries: u32, dimensions: u32) -> u32 {
    let fits = |v: u32| (v as u64).checked_pow(dimensions).is_some_and(|n| n <= entries as u64);
    (1..=entries).take_while(|&v| fits(v)).last().unwrap_or(0)
}

fn write_codebook(id: usize, w: &mut BitWriter) -> Option<()> {
    let r = &mut BitReader { data: codebook(id)?, pos: 0 };
    let (dimensions, entries) = (r.read(4)?, r.read(14)?);
    w.write(0x564342, 24);
    w.write(dimensions, 16);
    w.write(entries, 24);
    if w.copy(r, 1)? == 1 {
        w.copy(r, 5)?;
        let mut current = 0;
        while current < entries {
            current += w.copy(r, ilog(entries - current))?;
        }
    } else {
        let length_bits = r.read(3)?;
        let sparse = w.copy(r, 1)? == 1;
        for _ in 0..entries {
            if !sparse || w.copy(r, 1)? == 1 {
                w.write(r.read(length_bits)?, 5);
            }
        }
    }
    let lookup = r.read(1)?;
    w.write(lookup, 4);
    if lookup == 1 {
        w.copy(r, 32)?;
        w.copy(r, 32)?;
        let value_bits = w.copy(r, 4)? + 1;
        w.copy(r, 1)?;
        for _ in 0..lookup_values(entries, dimensions) {
            w.copy(r, value_bits)?;
        }
    }
    Some(())
}

fn copy_floor(r: &mut BitReader, w: &mut BitWriter) -> Option<()> {
    w.write(1, 16);
    let partitions = w.copy(r, 5)?;
    let classes = (0..partitions).map(|_| w.copy(r, 4)).collect::<Option<Vec<u32>>>()?;
    let mut dimensions = Vec::new();
    for _ in 0..classes.iter().max().map_or(0, |m| m + 1) {
        dimensions.push(w.copy(r, 3)? + 1);
        let subclasses = w.copy(r, 2)?;
        if subclasses != 0 {
            w.copy(r, 8)?;
        }
        for _ in 0..1 << subclasses {
            w.copy(r, 8)?;
        }
    }
    w.copy(r, 2)?;
    let range_bits = w.copy(r, 4)?;
    for class in classes {
        for _ in 0..dimensions[class as usize] {
            w.copy(r, range_bits)?;
        }
    }
    Some(())
}

fn copy_residue(r: &mut BitReader, w: &mut BitWriter) -> Option<()> {
    w.write(r.read(2)?, 16);
    for _ in 0..3 {
        w.copy(r, 24)?;
    }
    let classifications = w.copy(r, 6)? + 1;
    w.copy(r, 8)?;
    let mut books = 0;
    for _ in 0..classifications {
        books += w.copy(r, 3)?.count_ones();
        if w.copy(r, 1)? == 1 {
            books += w.copy(r, 5)?.count_ones();
        }
    }
    for _ in 0..books {
        w.copy(r, 8)?;
    }
    Some(())
}

fn copy_mapping(r: &mut BitReader, w: &mut BitWriter, channels: u32) -> Option<()> {
    w.write(0, 16);
    let submaps = if w.copy(r, 1)? == 1 { w.copy(r, 4)? + 1 } else { 1 };
    if w.copy(r, 1)? == 1 {
        for _ in 0..w.copy(r, 8)? + 1 {
            w.copy(r, ilog(channels - 1))?;
            w.copy(r, ilog(channels - 1))?;
        }
    }
    w.copy(r, 2)?;
    if submaps > 1 {
        for _ in 0..channels {
            w.copy(r, 4)?;
        }
    }
    for _ in 0..submaps * 3 {
        w.copy(r, 8)?;
    }
    Some(())
}

fn rebuild_setup(packed: &[u8], channels: u32) -> Option<(Vec<u8>, Vec<bool>)> {
    let r = &mut BitReader { data: packed, pos: 0 };
    let w = &mut BitWriter::default();
    for b in *b"\x05vorbis" {
        w.write(b as u32, 8);
    }
    for _ in 0..w.copy(r, 8)? + 1 {
        write_codebook(r.read(10)? as usize, w)?;
    }
    w.write(0, 6 + 16);
    for _ in 0..w.copy(r, 6)? + 1 {
        copy_floor(r, w)?;
    }
    for _ in 0..w.copy(r, 6)? + 1 {
        copy_residue(r, w)?;
    }
    for _ in 0..w.copy(r, 6)? + 1 {
        copy_mapping(r, w, channels)?;
    }
    let mut long_modes = Vec::new();
    for _ in 0..w.copy(r, 6)? + 1 {
        long_modes.push(w.copy(r, 1)? == 1);
        w.write(0, 32);
        w.copy(r, 8)?;
    }
    w.write(1, 1);
    Some((std::mem::take(&mut w.out), long_modes))
}

fn split_packets(mut data: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    while let Some(packet) = u16_at(data, 0).and_then(|size| data.get(2..2 + size as usize)) {
        data = &data[2 + packet.len()..];
        if !packet.is_empty() {
            out.push(packet);
        }
    }
    out
}

fn restore_packet(packet: &[u8], mode_bits: u32, long: bool, previous_long: bool, next_long: bool) -> Option<Vec<u8>> {
    let r = &mut BitReader { data: packet, pos: 0 };
    let w = &mut BitWriter::default();
    w.write(0, 1);
    w.copy(r, mode_bits)?;
    if long {
        w.write(previous_long as u32, 1);
        w.write(next_long as u32, 1);
    }
    w.copy(r, 8 - mode_bits)?;
    for &b in &packet[1..] {
        w.write(b as u32, 8);
    }
    Some(std::mem::take(&mut w.out))
}

fn vorbis_to_ogg(fmt: &[u8], data: &[u8]) -> Option<Vec<u8>> {
    if fmt.len() != VORBIS_FMT_SIZE {
        return None;
    }
    let info = &fmt[VORBIS_INFO..];
    let (channels, rate) = (u8::try_from(u16_at(fmt, 2)?).ok().filter(|&c| c > 0)?, u32_at(fmt, 4)?);
    let (samples, setup_at, audio_at) = (u32_at(info, 0)? as i64, u32_at(info, 0x10)? as usize, u32_at(info, 0x14)? as usize);
    let stripped = !STANDARD_PACKETS.contains(&u32_at(info, 4)?);
    let (serial, short, long) = (u32_at(info, 0x24)?, info[0x28], info[0x29]);
    if short > 13 || long > 13 {
        return None;
    }
    let setup_size = u16_at(data, setup_at)? as usize;
    let (setup, long_modes) = rebuild_setup(data.get(setup_at + 2..setup_at + 2 + setup_size)?, channels as u32)?;
    let mut ident = b"\x01vorbis\0\0\0\0".to_vec();
    ident.push(channels);
    ident.extend_from_slice(&rate.to_le_bytes());
    ident.extend_from_slice(&[0; 12]);
    ident.extend_from_slice(&[short | (long << 4), 1]);
    let mut ogg = Ogg::new(serial);
    ogg.packet(&ident, 0, true, false);
    ogg.packet(b"\x03vorbis\0\0\0\0\0\0\0\0\x01", 0, false, false);
    ogg.packet(&setup, 0, false, false);
    let mode_bits = ilog(long_modes.len() as u32 - 1);
    let packets = split_packets(data.get(audio_at..)?);
    let is_long = |packet: &&[u8]| {
        let mode = (packet[0] as u32 >> (!stripped as u32)) & ((1 << mode_bits) - 1);
        long_modes.get(mode as usize).copied()
    };
    let windows = packets.iter().map(is_long).collect::<Option<Vec<bool>>>()?;
    let size = |is_long: bool| 1i64 << if is_long { long } else { short };
    let mut granule = 0;
    for (i, packet) in packets.iter().enumerate() {
        let previous = i > 0 && windows[i - 1];
        if i > 0 {
            granule += (size(previous) + size(windows[i])) / 4;
        }
        let last = i + 1 == packets.len();
        let end = if last && samples > 0 { granule.min(samples) } else { granule };
        if stripped {
            let next = windows.get(i + 1).copied().unwrap_or(false);
            ogg.packet(&restore_packet(packet, mode_bits, windows[i], previous, next)?, end, false, last);
        } else {
            ogg.packet(packet, end, false, last);
        }
    }
    Some(ogg.into_bytes())
}

fn ptadpcm_step(index: usize, nibble: u8) -> (i32, usize) {
    let Some(row) = PTADPCM_TABLE.get(index) else { return (0, 0) };
    let (step, next) = row[if nibble < 8 { 7 - nibble } else { nibble - 8 } as usize];
    (if nibble < 8 { -step } else { step }, next)
}

fn decode_ptadpcm(channels: usize, block: usize, data: &[u8]) -> Option<Vec<u8>> {
    let frame = block.checked_div(channels).filter(|&f| f > 5)?;
    let per_frame = 2 + (frame - 5) * 2;
    let mut samples = vec![0i16; data.len() / block * per_frame * channels];
    for (b, block) in data.chunks_exact(block).enumerate() {
        for (ch, f) in block.chunks_exact(frame).take(channels).enumerate() {
            let (mut before, mut last) = (i16::from_le_bytes([f[0], f[1]]) as i32, i16::from_le_bytes([f[2], f[3]]) as i32);
            let mut index = f[4] as usize;
            let mut put = |i: usize, v: i32| samples[(b * per_frame + i) * channels + ch] = v as i16;
            put(0, before);
            put(1, last);
            for (i, nibble) in f[5..].iter().flat_map(|b| [b & 15, b >> 4]).enumerate() {
                let (step, next) = ptadpcm_step(index, nibble);
                let sample = (step + 2 * last - before).clamp(-32768, 32767);
                (before, last, index) = (last, sample, next);
                put(i + 2, sample);
            }
        }
    }
    Some(samples.iter().flat_map(|s| s.to_le_bytes()).collect())
}

pub(crate) fn convert(d: &[u8]) -> Option<Vec<u8>> {
    if d.get(..4)? != b"RIFF" || d.get(8..12)? != b"WAVE" {
        return None;
    }
    let (mut fmt, mut data) = (None, None);
    let mut at = 12;
    while let (Some(id), Some(size)) = (d.get(at..at + 4), u32_at(d, at + 4)) {
        let end = (at + 8).saturating_add(size as usize);
        let body = &d[at + 8..end.min(d.len())];
        match id {
            b"fmt " => fmt = Some(body),
            b"data" => data = Some(body),
            _ => {}
        }
        at = end;
    }
    let (fmt, data) = (fmt?, data?);
    let (channels, rate) = (u16_at(fmt, 2)? as usize, u32_at(fmt, 4)?);
    match u16_at(fmt, 0)? {
        PCM | PCM_EXTENSIBLE if u16_at(fmt, 14)? == 16 => Some(wav(channels, rate, data)),
        PTADPCM => Some(wav(channels, rate, &decode_ptadpcm(channels, u16_at(fmt, 12)? as usize, data)?)),
        VORBIS => vorbis_to_ogg(fmt, data),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{BitReader, BitWriter, codebook, convert, decode_ptadpcm, lookup_values, restore_packet, write_codebook};

    fn wem(tag: u16, channels: u16, block: u16, data: &[u8]) -> Vec<u8> {
        let mut d = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0".to_vec();
        for v in [tag, channels, 0xBB80, 0, 0, 0, block, 16] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(b"data");
        d.extend_from_slice(&(data.len() as u32).to_le_bytes());
        d.extend_from_slice(data);
        d
    }

    #[test]
    fn extensible_pcm_becomes_a_plain_wav() {
        let out = convert(&wem(0xFFFE, 2, 4, &[1, 2, 3, 4])).unwrap();
        assert_eq!(out[20..24], [1, 0, 2, 0]);
        assert_eq!(out[44..], [1, 2, 3, 4]);
        assert!(convert(&wem(0x3041, 2, 4, &[1, 2, 3, 4])).is_none());
        assert!(convert(b"RIFF").is_none());
    }

    #[test]
    fn ptadpcm_continues_from_the_frame_header() {
        let pcm = decode_ptadpcm(1, 6, &[10, 0, 20, 0, 0, 0xF7]).unwrap();
        let samples: Vec<i16> = pcm.chunks(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        assert_eq!(samples, [10, 20, 30, 54]);
        assert!(decode_ptadpcm(0, 6, &[]).is_none());
    }

    #[test]
    fn every_known_codebook_can_be_rebuilt() {
        let count = (0..).take_while(|&id| codebook(id).is_some()).count();
        assert!(count > 500);
        for id in 0..count {
            let mut w = BitWriter::default();
            write_codebook(id, &mut w).unwrap();
            assert_eq!(w.out[..3], *b"BCV");
        }
        assert_eq!(lookup_values(81, 4), 3);
        assert_eq!(lookup_values(80, 4), 2);
    }

    #[test]
    fn stripped_packets_get_their_window_bits_back() {
        let out = restore_packet(&[0b1010_1011, 0xFF], 1, true, true, false).unwrap();
        let mut r = BitReader { data: &out, pos: 0 };
        assert_eq!([1, 1, 1, 1, 7, 8].map(|n| r.read(n).unwrap()), [0, 1, 1, 0, 0b101_0101, 0xFF]);
    }
}

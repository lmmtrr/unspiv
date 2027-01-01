use unityfs::fsb5::Ogg;

use crate::cri::wav;

const OPUS_MAGIC: &[u8] = b"UE4OPUS\0";
const OPUS_HEADER: usize = 0x11;
const OPUS_RATE: u32 = 48000;
const OPUS_PRE_SKIP: u16 = 312;
const OPUS_SERIAL: u32 = 0x5545;
const MS_ADPCM: u16 = 2;
const ADAPTATION: [i32; 16] = [230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230];
const COEFFICIENTS: [(i32, i32); 7] = [(256, 0), (512, -256), (0, 0), (192, 64), (240, 0), (460, -208), (392, -232)];
const MIN_DELTA: i32 = 16;

fn u16_at(d: &[u8], p: usize) -> Option<u16> {
    Some(u16::from_le_bytes(d.get(p..p + 2)?.try_into().ok()?))
}

fn u32_at(d: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_le_bytes(d.get(p..p + 4)?.try_into().ok()?))
}

fn packet_samples(packet: &[u8]) -> Option<u64> {
    let toc = *packet.first()?;
    let config = toc >> 3;
    let frame = match config {
        0..=11 => [480, 960, 1920, 2880][config as usize & 3],
        12..=15 => [480, 960][config as usize & 1],
        _ => [120, 240, 480, 960][config as usize & 3],
    };
    let count = match toc & 3 {
        0 => 1,
        1 | 2 => 2,
        _ => *packet.get(1)? as u64 & 0x3F,
    };
    Some(frame * count)
}

fn opus_to_ogg(d: &[u8]) -> Option<Vec<u8>> {
    if !d.starts_with(OPUS_MAGIC) {
        return None;
    }
    let (rate, samples, channels) = (u16_at(d, 8)?, u32_at(d, 10)?, *d.get(14)?);
    if !(1..=2).contains(&channels) {
        return None;
    }
    let mut packets = Vec::new();
    let mut at = OPUS_HEADER;
    while let Some(size) = u16_at(d, at).filter(|&s| s > 0) {
        packets.push(d.get(at + 2..at + 2 + size as usize)?);
        at += 2 + size as usize;
    }
    let mut head = b"OpusHead\x01".to_vec();
    head.push(channels);
    head.extend_from_slice(&OPUS_PRE_SKIP.to_le_bytes());
    head.extend_from_slice(&(rate as u32).to_le_bytes());
    head.extend_from_slice(&[0; 3]);
    let mut ogg = Ogg::new(OPUS_SERIAL);
    ogg.packet(&head, 0, true, false);
    ogg.packet(b"OpusTags\0\0\0\0\0\0\0\0", 0, false, false);
    let end = samples as u64 * OPUS_RATE as u64 / (rate as u64).max(1) + OPUS_PRE_SKIP as u64;
    let mut granule = 0;
    let last = packets.len().checked_sub(1)?;
    for (i, packet) in packets.into_iter().enumerate() {
        granule += packet_samples(packet)?;
        let position = if i == last && samples > 0 { granule.min(end) } else { granule };
        ogg.packet(packet, position as i64, false, i == last);
    }
    Some(ogg.into_bytes())
}

#[derive(Default, Clone, Copy)]
struct Channel {
    coefficients: (i32, i32),
    delta: i32,
    previous: i32,
    older: i32,
}

impl Channel {
    fn next(&mut self, nibble: u8) -> i16 {
        let signed = if nibble >= 8 { nibble as i32 - 16 } else { nibble as i32 };
        let predicted = (self.previous * self.coefficients.0 + self.older * self.coefficients.1) / 256;
        let sample = predicted.saturating_add(signed.saturating_mul(self.delta)).clamp(i16::MIN as i32, i16::MAX as i32);
        self.older = self.previous;
        self.previous = sample;
        self.delta = (ADAPTATION[nibble as usize].saturating_mul(self.delta) / 256).max(MIN_DELTA);
        sample as i16
    }
}

fn decode_block(block: &[u8], channels: usize, out: &mut Vec<u8>) -> Option<()> {
    let mut state = [Channel::default(); 2];
    let word = |field: usize, c: usize| u16_at(block, channels + (field * channels + c) * 2).map(|v| v as i16 as i32);
    for (c, ch) in state.iter_mut().enumerate().take(channels) {
        *ch = Channel { coefficients: *COEFFICIENTS.get(*block.get(c)? as usize)?, delta: word(0, c)?, previous: word(1, c)?, older: word(2, c)? };
    }
    for ch in &state[..channels] {
        out.extend_from_slice(&(ch.older as i16).to_le_bytes());
    }
    for ch in &state[..channels] {
        out.extend_from_slice(&(ch.previous as i16).to_le_bytes());
    }
    let nibbles = block[channels * 7..].iter().flat_map(|b| [b >> 4, b & 15]);
    for (i, nibble) in nibbles.enumerate() {
        out.extend_from_slice(&state[i % channels].next(nibble).to_le_bytes());
    }
    Some(())
}

fn adpcm_to_wav(d: &[u8]) -> Option<Vec<u8>> {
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
        at = end.saturating_add(size as usize & 1);
    }
    let (fmt, data) = (fmt?, data?);
    let (channels, rate, block) = (u16_at(fmt, 2)? as usize, u32_at(fmt, 4)?, u16_at(fmt, 12)? as usize);
    if u16_at(fmt, 0)? != MS_ADPCM || !(1..=2).contains(&channels) || block <= channels * 7 {
        return None;
    }
    let mut pcm = Vec::with_capacity(data.len() * 4);
    for chunk in data.chunks(block).filter(|c| c.len() > channels * 7) {
        decode_block(chunk, channels, &mut pcm)?;
    }
    Some(wav(channels, rate, &pcm))
}

pub(crate) fn playable(data: Vec<u8>) -> Vec<u8> {
    opus_to_ogg(&data).or_else(|| adpcm_to_wav(&data)).or_else(|| crate::bink_audio::to_wav(&data)).unwrap_or(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opus_packets_become_an_ogg_stream() {
        let mut d = OPUS_MAGIC.to_vec();
        d.extend_from_slice(&48000u16.to_le_bytes());
        d.extend_from_slice(&1500u32.to_le_bytes());
        d.push(2);
        d.extend_from_slice(&2u16.to_le_bytes());
        for packet in [[0xFC, 1, 2], [0xFC, 3, 4]] {
            d.extend_from_slice(&3u16.to_le_bytes());
            d.extend_from_slice(&packet);
        }
        let ogg = playable(d);
        let pages: Vec<usize> = ogg.windows(4).enumerate().filter(|(_, w)| w == b"OggS").map(|(i, _)| i).collect();
        let granule = |p: usize| i64::from_le_bytes(ogg[p + 6..p + 14].try_into().unwrap());
        assert_eq!(pages.len(), 4);
        assert_eq!((granule(pages[2]), granule(pages[3])), (960, 1812));
        assert_eq!(ogg[pages[3] + 5] & 4, 4);
    }

    #[test]
    fn adpcm_blocks_start_with_their_two_stored_samples() {
        let mut block = vec![0u8];
        for v in [16i16, 100, 50] {
            block.extend_from_slice(&v.to_le_bytes());
        }
        block.push(0x1F);
        let mut d = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0".to_vec();
        for v in [2u16, 1, 22050, 0, 0, 0, 8, 4] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(b"data\x08\0\0\0");
        d.extend_from_slice(&block);
        let samples: Vec<i16> = playable(d)[44..].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        assert_eq!(samples, [50, 100, 116, 100]);
    }

    #[test]
    fn other_data_is_left_alone() {
        assert_eq!(playable(b"OggS1234".to_vec()), b"OggS1234");
    }
}

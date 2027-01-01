const IVF_HEADER: usize = 32;
const IVF_FRAME_HEADER: usize = 12;
const CLUSTER_MAX_MS: u64 = 30_000;
const ELEMENT_HEADER: usize = 12;
const CUE_SIZE: usize = 48;

struct Frame<'a> {
    ms: u64,
    key: bool,
    data: &'a [u8],
}

fn element(out: &mut Vec<u8>, id: &[u8], body: &[u8]) {
    out.extend_from_slice(id);
    out.extend_from_slice(&(body.len() as u64 | (1 << 56)).to_be_bytes());
    out.extend_from_slice(body);
}

fn uint(out: &mut Vec<u8>, id: &[u8], value: u64) {
    out.extend_from_slice(id);
    out.push(0x88);
    out.extend_from_slice(&value.to_be_bytes());
}

fn u32_at(d: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_le_bytes(d.get(p..p + 4)?.try_into().ok()?))
}

fn is_vp9_key(data: &[u8]) -> bool {
    data.first().is_some_and(|b| if b & 0x30 == 0x30 { b & 0x06 == 0 } else { b & 0x0C == 0 })
}

fn is_vp8_key(data: &[u8]) -> bool {
    data.first().is_some_and(|b| b & 1 == 0)
}

fn read_frames(ivf: &[u8], start: usize, ms_per_tick: f64, is_key: fn(&[u8]) -> bool) -> Vec<Frame<'_>> {
    let mut out: Vec<Frame> = Vec::new();
    let mut at = start;
    while let Some(size) = u32_at(ivf, at) {
        let body = at + IVF_FRAME_HEADER;
        let Some(data) = ivf.get(body..body + size as usize) else { break };
        let tick = u64::from_le_bytes(ivf[at + 4..body].try_into().unwrap());
        out.push(Frame { ms: (tick as f64 * ms_per_tick).round() as u64, key: is_key(data), data });
        at = body + size as usize;
    }
    out
}

fn split_clusters<'a, 'b>(frames: &'a [Frame<'b>]) -> Vec<&'a [Frame<'b>]> {
    let mut out = Vec::new();
    let mut from = 0;
    for i in 1..=frames.len() {
        if i == frames.len() || frames[i].key || frames[i].ms.saturating_sub(frames[from].ms) > CLUSTER_MAX_MS {
            out.push(&frames[from..i]);
            from = i;
        }
    }
    out
}

fn cluster_body(frames: &[Frame]) -> Vec<u8> {
    let base = frames[0].ms;
    let mut out = Vec::new();
    uint(&mut out, &[0xE7], base);
    for f in frames {
        out.push(0xA3);
        out.extend_from_slice(&((f.data.len() + 4) as u64 | (1 << 56)).to_be_bytes());
        out.push(0x81);
        out.extend_from_slice(&(f.ms.saturating_sub(base) as i16).to_be_bytes());
        out.push(if f.key { 0x80 } else { 0 });
        out.extend_from_slice(f.data);
    }
    out
}

fn cue(ms: u64, position: usize) -> Vec<u8> {
    let (mut place, mut point, mut out) = (Vec::new(), Vec::new(), Vec::new());
    uint(&mut place, &[0xF7], 1);
    uint(&mut place, &[0xF1], position as u64);
    uint(&mut point, &[0xB3], ms);
    element(&mut point, &[0xB7], &place);
    element(&mut out, &[0xBB], &point);
    out
}

pub(crate) fn from_ivf(ivf: &[u8]) -> Option<Vec<u8>> {
    if ivf.get(..4)? != b"DKIF" {
        return None;
    }
    let start = (u16::from_le_bytes([*ivf.get(6)?, *ivf.get(7)?]) as usize).max(IVF_HEADER);
    let (codec, is_key): (&[u8], fn(&[u8]) -> bool) = match ivf.get(8..12)? {
        b"VP90" => (b"V_VP9", is_vp9_key),
        b"VP80" => (b"V_VP8", is_vp8_key),
        _ => return None,
    };
    let (size, rate, scale) = (u32_at(ivf, 12)?, u32_at(ivf, 16)?, u32_at(ivf, 20)?);
    if rate == 0 || scale == 0 {
        return None;
    }
    let ms_per_tick = 1000.0 * scale as f64 / rate as f64;
    let frames = read_frames(ivf, start, ms_per_tick, is_key);
    let duration = frames.last()?.ms as f64 + ms_per_tick;
    let mut header = Vec::new();
    element(&mut header, &[0x42, 0x82], b"webm");
    uint(&mut header, &[0x42, 0x87], 4);
    uint(&mut header, &[0x42, 0x85], 2);
    let mut info = Vec::new();
    uint(&mut info, &[0x2A, 0xD7, 0xB1], 1_000_000);
    element(&mut info, &[0x44, 0x89], &duration.to_be_bytes());
    element(&mut info, &[0x4D, 0x80], b"unspiv");
    element(&mut info, &[0x57, 0x41], b"unspiv");
    let mut video = Vec::new();
    uint(&mut video, &[0xB0], (size & 0xFFFF) as u64);
    uint(&mut video, &[0xBA], (size >> 16) as u64);
    let mut track = Vec::new();
    for (id, value) in [(&[0xD7][..], 1), (&[0x73, 0xC5], 1), (&[0x83], 1), (&[0x9C], 0), (&[0x23, 0xE3, 0x83], (ms_per_tick * 1e6) as u64)] {
        uint(&mut track, id, value);
    }
    element(&mut track, &[0x86], codec);
    element(&mut track, &[0xE0], &video);
    let mut tracks = Vec::new();
    element(&mut tracks, &[0xAE], &track);
    let mut segment = Vec::with_capacity(ivf.len() + ivf.len() / 64 + 4096);
    element(&mut segment, &[0x15, 0x49, 0xA9, 0x66], &info);
    element(&mut segment, &[0x16, 0x54, 0xAE, 0x6B], &tracks);
    let clusters = split_clusters(&frames);
    let mut position = segment.len() + ELEMENT_HEADER + clusters.iter().filter(|c| c[0].key).count() * CUE_SIZE;
    let bodies: Vec<Vec<u8>> = clusters.iter().map(|c| cluster_body(c)).collect();
    let mut cues = Vec::new();
    for (cluster, body) in clusters.iter().zip(&bodies) {
        if cluster[0].key {
            cues.extend(cue(cluster[0].ms, position));
        }
        position += ELEMENT_HEADER + body.len();
    }
    element(&mut segment, &[0x1C, 0x53, 0xBB, 0x6B], &cues);
    for body in bodies {
        element(&mut segment, &[0x1F, 0x43, 0xB6, 0x75], &body);
    }
    let mut out = Vec::with_capacity(segment.len() + 64);
    element(&mut out, &[0x1A, 0x45, 0xDF, 0xA3], &header);
    element(&mut out, &[0x18, 0x53, 0x80, 0x67], &segment);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::from_ivf;

    const CLUSTER: [u8; 4] = [0x1F, 0x43, 0xB6, 0x75];

    fn ivf(codec: &[u8; 4], frames: &[(u64, &[u8])]) -> Vec<u8> {
        let mut d = b"DKIF\0\0\x20\0".to_vec();
        d.extend_from_slice(codec);
        d.extend_from_slice(&[64, 0, 32, 0]);
        d.extend_from_slice(&30000u32.to_le_bytes());
        d.extend_from_slice(&1000u32.to_le_bytes());
        d.extend_from_slice(&[0; 8]);
        for (tick, data) in frames {
            d.extend_from_slice(&(data.len() as u32).to_le_bytes());
            d.extend_from_slice(&tick.to_le_bytes());
            d.extend_from_slice(data);
        }
        d
    }

    #[test]
    fn cues_point_at_the_clusters_of_key_frames() {
        let out = from_ivf(&ivf(b"VP90", &[(0, &[0x82, 1]), (1, &[0x86, 2]), (2, &[0x82, 3]), (2000, &[0x86, 4])])).unwrap();
        let segment = out.windows(4).position(|w| w == [0x18, 0x53, 0x80, 0x67]).unwrap() + 12;
        let is_cue = |(_, w): &(usize, &[u8])| *w == [0xF1, 0x88];
        let targets: Vec<usize> = out.windows(2).enumerate().filter(is_cue).map(|(i, _)| segment + u64::from_be_bytes(out[i + 2..i + 10].try_into().unwrap()) as usize).collect();
        assert_eq!(targets.len(), 2);
        assert!(targets.iter().all(|&t| out[t..t + 4] == CLUSTER));
        assert_eq!(out.windows(4).filter(|w| *w == CLUSTER).count(), 3);
    }

    #[test]
    fn only_known_codecs_with_frames_are_wrapped() {
        assert!(from_ivf(&ivf(b"H264", &[(0, &[0])])).is_none());
        assert!(from_ivf(&ivf(b"VP90", &[])).is_none());
        assert!(from_ivf(&[0, 0, 1, 0xB3]).is_none());
    }
}

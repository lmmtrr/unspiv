use std::ops::Range;

const NAL_SLICE: u8 = 1;
const NAL_IDR: u8 = 5;
const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;
const NAL_AUD: u8 = 9;
const NAL_FILLER: u8 = 12;
const SLICE_HEADER_MAX: usize = 64;
const MATRIX: [u32; 9] = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

struct Bits {
    data: Vec<u8>,
    at: usize,
}

impl Bits {
    fn new(nal: &[u8]) -> Self {
        let mut data: Vec<u8> = Vec::with_capacity(nal.len());
        let mut zeros = 0;
        for &b in nal {
            if zeros >= 2 && b == 3 {
                zeros = 0;
                continue;
            }
            zeros = if b == 0 { zeros + 1 } else { 0 };
            data.push(b);
        }
        Self { data, at: 8 }
    }

    fn bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.at >> 3)?;
        let bit = byte >> (7 - (self.at & 7)) & 1;
        self.at += 1;
        Some(bit as u32)
    }

    fn read(&mut self, n: u32) -> Option<u32> {
        (0..n).try_fold(0u32, |v, _| Some(v << 1 | self.bit()?))
    }

    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u32 << zeros) - 1 + self.read(zeros)?)
    }

    fn se(&mut self) -> Option<i32> {
        let v = self.ue()? as i64;
        Some(if v & 1 == 1 { (v + 1) / 2 } else { -(v / 2) } as i32)
    }
}

struct Sps {
    chroma_format: u32,
    luma_depth: u32,
    chroma_depth: u32,
    high: bool,
    separate_planes: bool,
    frame_num_bits: u32,
    poc_type: u32,
    poc_bits: u32,
    frames_only: bool,
    width: u32,
    height: u32,
}

fn skip_scaling_list(b: &mut Bits, size: usize) -> Option<()> {
    let (mut last, mut next) = (8i32, 8i32);
    for _ in 0..size {
        if next != 0 {
            next = (last + b.se()? + 256) & 255;
        }
        if next != 0 {
            last = next;
        }
    }
    Some(())
}

fn parse_sps(nal: &[u8]) -> Option<Sps> {
    let mut b = Bits::new(nal);
    let profile = b.read(8)?;
    b.read(16)?;
    b.ue()?;
    let high = matches!(profile, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135);
    let (mut chroma_format, mut luma_depth, mut chroma_depth, mut separate_planes) = (1, 0, 0, false);
    if high {
        chroma_format = b.ue()?;
        separate_planes = chroma_format == 3 && b.bit()? == 1;
        luma_depth = b.ue()?;
        chroma_depth = b.ue()?;
        b.bit()?;
        if b.bit()? == 1 {
            for i in 0..if chroma_format == 3 { 12 } else { 8 } {
                if b.bit()? == 1 {
                    skip_scaling_list(&mut b, if i < 6 { 16 } else { 64 })?;
                }
            }
        }
    }
    let frame_num_bits = b.ue()? + 4;
    let poc_type = b.ue()?;
    let poc_bits = if poc_type == 0 { b.ue()? + 4 } else { 0 };
    if !matches!(poc_type, 0 | 2) || frame_num_bits > 16 || poc_bits > 16 || chroma_format > 3 || luma_depth > 6 || chroma_depth > 6 {
        return None;
    }
    b.ue()?;
    b.bit()?;
    let (columns, rows) = (b.ue()?.checked_add(1)?, b.ue()?.checked_add(1)?);
    let frames_only = b.bit()? == 1;
    if !frames_only {
        b.bit()?;
    }
    b.bit()?;
    let mut crop = [0u32; 4];
    if b.bit()? == 1 {
        for side in &mut crop {
            *side = b.ue()?;
        }
    }
    let field = if frames_only { 1 } else { 2 };
    let subsampled = !separate_planes;
    let unit_x = if subsampled && matches!(chroma_format, 1 | 2) { 2 } else { 1 };
    let unit_y = field * if subsampled && chroma_format == 1 { 2 } else { 1 };
    let size = |blocks: u32, scale: u32, a: u32, b: u32, unit: u32| blocks.checked_mul(16 * scale)?.checked_sub(a.checked_add(b)?.checked_mul(unit)?);
    let width = size(columns, 1, crop[0], crop[1], unit_x)?;
    let height = size(rows, field, crop[2], crop[3], unit_y)?;
    if !(1..=0xFFFF).contains(&width) || !(1..=0xFFFF).contains(&height) {
        return None;
    }
    Some(Sps { chroma_format, luma_depth, chroma_depth, high, separate_planes, frame_num_bits, poc_type, poc_bits, frames_only, width, height })
}

fn poc_lsb(nal: &[u8], sps: &Sps) -> Option<i64> {
    let mut b = Bits::new(&nal[..nal.len().min(SLICE_HEADER_MAX)]);
    for _ in 0..3 {
        b.ue()?;
    }
    if sps.separate_planes {
        b.read(2)?;
    }
    b.read(sps.frame_num_bits)?;
    if !sps.frames_only && b.bit()? == 1 {
        return None;
    }
    if nal[0] & 31 == NAL_IDR {
        b.ue()?;
    }
    Some(b.read(sps.poc_bits)? as i64)
}

fn nal_units(d: &[u8]) -> Vec<Range<usize>> {
    let mut out: Vec<Range<usize>> = Vec::new();
    let mut open = None;
    let mut i = 0;
    let mut close = |from: Option<usize>, to: usize| {
        let Some(from) = from else { return };
        let len = d[from..to].iter().rposition(|&b| b != 0).map_or(0, |p| p + 1);
        if len > 0 {
            out.push(from..from + len);
        }
    };
    while i + 2 < d.len() {
        match d[i + 2] {
            0 => i += 1,
            1 if d[i] == 0 && d[i + 1] == 0 => {
                close(open, i);
                open = Some(i + 3);
                i += 3;
            }
            _ => i += 3,
        }
    }
    close(open, d.len());
    out
}

struct Sample {
    nals: Vec<Range<usize>>,
    size: usize,
    key: bool,
    poc: i64,
}

struct Stream {
    sps: Vec<Range<usize>>,
    pps: Vec<Range<usize>>,
    info: Sps,
    samples: Vec<Sample>,
}

fn read_stream(d: &[u8]) -> Option<Stream> {
    let nals = nal_units(d);
    let first = d.get(nals.first()?.clone())?[0];
    if first & 0x80 != 0 || !matches!(first & 31, 6..=9) {
        return None;
    }
    let mut stream: Option<Stream> = None;
    let mut pending: Vec<Range<usize>> = Vec::new();
    let mut in_picture = false;
    let (mut previous_lsb, mut previous_msb) = (0i64, 0i64);
    for range in nals {
        let nal = &d[range.clone()];
        let kind = nal[0] & 31;
        match kind {
            NAL_SLICE | NAL_IDR => {
                let s = stream.as_mut()?;
                let starts = !in_picture || nal.get(1)? & 0x80 != 0;
                if starts {
                    let mut poc = 2 * s.samples.len() as i64;
                    if s.info.poc_type == 0 {
                        if kind == NAL_IDR {
                            (previous_lsb, previous_msb) = (0, 0);
                        }
                        let lsb = poc_lsb(nal, &s.info)?;
                        let span = 1i64 << s.info.poc_bits;
                        let msb = if lsb < previous_lsb && previous_lsb - lsb >= span / 2 {
                            previous_msb + span
                        } else if lsb > previous_lsb && lsb - previous_lsb > span / 2 {
                            previous_msb - span
                        } else {
                            previous_msb
                        };
                        if nal[0] & 0x60 != 0 {
                            (previous_lsb, previous_msb) = (lsb, msb);
                        }
                        poc = msb + lsb;
                    }
                    s.samples.push(Sample { nals: std::mem::take(&mut pending), size: 0, key: kind == NAL_IDR, poc });
                    in_picture = true;
                }
                let sample = s.samples.last_mut()?;
                sample.nals.append(&mut pending);
                sample.nals.push(range);
            }
            2..=4 => return None,
            NAL_AUD => in_picture = false,
            NAL_FILLER => {}
            NAL_SPS | NAL_PPS => {
                in_picture = false;
                if stream.is_none() && kind == NAL_SPS {
                    stream = Some(Stream { sps: vec![range.clone()], pps: Vec::new(), info: parse_sps(nal)?, samples: Vec::new() });
                }
                let s = stream.as_mut()?;
                let known = if kind == NAL_SPS { &mut s.sps } else { &mut s.pps };
                if known.iter().any(|k| d[k.clone()] == *nal) {
                    continue;
                }
                if s.samples.is_empty() {
                    known.push(range);
                } else {
                    pending.push(range);
                }
            }
            6 => {
                in_picture = false;
                pending.push(range);
            }
            _ => pending.push(range),
        }
    }
    let mut stream = stream.filter(|s| !s.samples.is_empty() && !s.pps.is_empty() && s.sps.len() < 32 && s.pps.len() < 256)?;
    for sample in &mut stream.samples {
        sample.size = sample.nals.iter().map(|r| 4 + r.len()).sum();
    }
    Some(stream)
}

fn display_order(samples: &[Sample]) -> Vec<usize> {
    let mut out = vec![0; samples.len()];
    let mut from = 0;
    for i in 1..=samples.len() {
        if i == samples.len() || samples[i].key {
            let mut order: Vec<usize> = (from..i).collect();
            order.sort_by_key(|&k| samples[k].poc);
            for (rank, k) in order.into_iter().enumerate() {
                out[k] = from + rank;
            }
            from = i;
        }
    }
    out
}

fn words(values: impl IntoIterator<Item = u32>) -> Vec<u8> {
    values.into_iter().flat_map(u32::to_be_bytes).collect()
}

fn atom(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
    let size = 8 + parts.iter().map(|p| p.len()).sum::<usize>();
    let mut out = Vec::with_capacity(size);
    out.extend_from_slice(&(size as u32).to_be_bytes());
    out.extend_from_slice(kind);
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

fn runs(values: impl IntoIterator<Item = u32>) -> Vec<(u32, u32)> {
    let mut out: Vec<(u32, u32)> = Vec::new();
    for v in values {
        match out.last_mut() {
            Some(last) if last.1 == v => last.0 += 1,
            _ => out.push((1, v)),
        }
    }
    out
}

fn run_table(kind: &[u8; 4], runs: &[(u32, u32)]) -> Vec<u8> {
    atom(kind, &[&words([0, runs.len() as u32]), &words(runs.iter().flat_map(|r| [r.0, r.1]))])
}

fn sample_entry(d: &[u8], s: &Stream) -> Vec<u8> {
    let sps = &d[s.sps[0].clone()];
    let mut config = vec![1, sps[1], sps[2], sps[3], 0xFF, 0xE0 | s.sps.len() as u8];
    for (i, range) in s.sps.iter().chain(&s.pps).enumerate() {
        if i == s.sps.len() {
            config.push(s.pps.len() as u8);
        }
        config.extend_from_slice(&(range.len() as u16).to_be_bytes());
        config.extend_from_slice(&d[range.clone()]);
    }
    if s.info.high {
        config.extend_from_slice(&[0xFC | s.info.chroma_format as u8, 0xF8 | s.info.luma_depth as u8, 0xF8 | s.info.chroma_depth as u8, 0]);
    }
    let mut entry = vec![0u8; 78];
    entry[7] = 1;
    entry[24..26].copy_from_slice(&(s.info.width as u16).to_be_bytes());
    entry[26..28].copy_from_slice(&(s.info.height as u16).to_be_bytes());
    entry[28..32].copy_from_slice(&0x480000u32.to_be_bytes());
    entry[32..36].copy_from_slice(&0x480000u32.to_be_bytes());
    entry[41] = 1;
    entry[74..78].copy_from_slice(&[0, 0x18, 0xFF, 0xFF]);
    atom(b"avc1", &[&entry, &atom(b"avcC", &[&config])])
}

fn movie(d: &[u8], s: &Stream, timescale: u32, step: u32, data_at: u64) -> Option<Vec<u8>> {
    let count = s.samples.len() as u32;
    let duration = count.checked_mul(step)?;
    let order = display_order(&s.samples);
    let delay = order.iter().enumerate().map(|(i, &shown)| i.saturating_sub(shown)).max()? as u32;
    let offsets = order.iter().enumerate().map(|(i, &shown)| (shown as u32 + delay - i as u32) * step);
    let keys: Vec<u32> = s.samples.iter().enumerate().filter(|(_, x)| x.key).map(|(i, _)| i as u32 + 1).collect();
    let mvhd = atom(b"mvhd", &[&words([0, 0, 0, timescale, duration, 0x10000, 0x01000000, 0, 0]), &words(MATRIX), &[0; 24], &words([2])]);
    let tkhd = atom(b"tkhd", &[&words([3, 0, 0, 1, 0, duration, 0, 0, 0, 0]), &words(MATRIX), &words([s.info.width << 16, s.info.height << 16])]);
    let edts = atom(b"edts", &[&atom(b"elst", &[&words([0, 1, duration, delay * step, 0x10000])])]);
    let mdhd = atom(b"mdhd", &[&words([0, 0, 0, timescale, duration, 0x55C40000])]);
    let hdlr = atom(b"hdlr", &[&[0; 8], b"vide", &[0; 13]]);
    let dinf = atom(b"dinf", &[&atom(b"dref", &[&words([0, 1]), &atom(b"url ", &[&words([1])])])]);
    let stbl = atom(b"stbl", &[
        &atom(b"stsd", &[&words([0, 1]), &sample_entry(d, s)]),
        &run_table(b"stts", &[(count, step)]),
        &run_table(b"ctts", &runs(offsets)),
        &atom(b"stss", &[&words([0, keys.len() as u32]), &words(keys)]),
        &atom(b"stsc", &[&words([0, 1, 1, count, 1])]),
        &atom(b"stsz", &[&words([0, 0, count]), &words(s.samples.iter().map(|x| x.size as u32))]),
        &atom(b"co64", &[&words([0, 1]), &data_at.to_be_bytes()]),
    ]);
    let minf = atom(b"minf", &[&atom(b"vmhd", &[&words([1, 0, 0])]), &dinf, &stbl]);
    let mdia = atom(b"mdia", &[&mdhd, &hdlr, &minf]);
    Some(atom(b"moov", &[&mvhd, &atom(b"trak", &[&tkhd, &edts, &mdia])]))
}

pub(crate) fn from_h264(d: &[u8], timescale: u32, step: u32) -> Option<Vec<u8>> {
    if timescale == 0 || step == 0 {
        return None;
    }
    let s = read_stream(d)?;
    let ftyp = atom(b"ftyp", &[b"isom", &words([0x200]), b"isomavc1"]);
    let head = ftyp.len() + movie(d, &s, timescale, step, 0)?.len() + 16;
    let body: usize = s.samples.iter().map(|x| x.size).sum();
    let mut out = Vec::with_capacity(head + body);
    out.extend_from_slice(&ftyp);
    out.extend_from_slice(&movie(d, &s, timescale, step, head as u64)?);
    out.extend_from_slice(&words([1]));
    out.extend_from_slice(b"mdat");
    out.extend_from_slice(&(16 + body as u64).to_be_bytes());
    for range in s.samples.iter().flat_map(|x| &x.nals) {
        out.extend_from_slice(&(range.len() as u32).to_be_bytes());
        out.extend_from_slice(&d[range.clone()]);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::from_h264;

    struct Writer(Vec<u8>, usize);

    impl Writer {
        fn put(&mut self, value: u32, n: u32) {
            for i in (0..n).rev() {
                if self.1 & 7 == 0 {
                    self.0.push(0);
                }
                *self.0.last_mut().unwrap() |= ((value >> i & 1) as u8) << (7 - (self.1 & 7));
                self.1 += 1;
            }
        }

        fn ue(&mut self, value: u32) {
            let n = 32 - (value + 1).leading_zeros();
            self.put(0, n - 1);
            self.put(value + 1, n);
        }

        fn nal(mut self, header: u8) -> Vec<u8> {
            self.put(1, 1);
            [&[0, 0, 0, 1, header][..], &self.0].concat()
        }
    }

    fn sps() -> Vec<u8> {
        let mut w = Writer(Vec::new(), 0);
        w.put(0x4D401E, 24);
        for v in [0, 0, 0, 0, 2] {
            w.ue(v);
        }
        w.put(0, 1);
        w.ue(3);
        w.ue(2);
        w.put(0b111, 3);
        for v in [0, 0, 0, 4] {
            w.ue(v);
        }
        w.put(0, 1);
        w.nal(0x67)
    }

    fn slice(header: u8, poc: u32) -> Vec<u8> {
        let mut w = Writer(Vec::new(), 0);
        for v in [0, 7, 0] {
            w.ue(v);
        }
        w.put(0, 4);
        if header & 31 == 5 {
            w.ue(0);
        }
        w.put(poc, 4);
        w.put(0xAB, 8);
        w.nal(header)
    }

    fn words_of(d: &[u8], kind: &[u8; 4]) -> Vec<u32> {
        let at = d.windows(4).position(|w| w == kind).unwrap();
        let size = u32::from_be_bytes(d[at - 4..at].try_into().unwrap()) as usize;
        d[at + 4..at - 4 + size].chunks_exact(4).map(|c| u32::from_be_bytes(c.try_into().unwrap())).collect()
    }

    #[test]
    fn reordered_frames_get_composition_offsets() {
        let pictures = [slice(0x65, 0), slice(0x41, 6), slice(0x01, 2), slice(0x01, 4), slice(0x41, 12), slice(0x65, 0)];
        let stream = [vec![sps(), vec![0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80]], pictures.to_vec()].concat().concat();
        let out = from_h264(&stream, 24000, 1000).unwrap();
        assert_eq!(words_of(&out, b"stts"), [0, 1, 6, 1000]);
        assert_eq!(words_of(&out, b"ctts"), [0, 4, 1, 1000, 1, 3000, 2, 0, 2, 1000]);
        assert_eq!(words_of(&out, b"stss"), [0, 2, 1, 6]);
        assert_eq!(words_of(&out, b"elst")[3], 1000);
        assert_eq!(words_of(&out, b"tkhd")[19..], [64 << 16, 40 << 16]);
        let at = words_of(&out, b"co64")[3] as usize;
        assert_eq!(out[at + 4..at + pictures[0].len()], pictures[0][4..]);
        assert_eq!(words_of(&out, b"stsz")[3..].iter().sum::<u32>() as usize, out.len() - at);
    }

    #[test]
    fn other_streams_are_rejected() {
        assert!(from_h264(&[0, 0, 1, 0xB3, 1, 2, 3], 30, 1).is_none());
        assert!(from_h264(b"DKIF", 30, 1).is_none());
        assert!(from_h264(&sps(), 30, 1).is_none());
    }
}

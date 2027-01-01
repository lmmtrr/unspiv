use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use tauri::ipc::Response;
use tauri::AppHandle;

use crate::error::CommandError;
use crate::run_blocking;
use crate::storage::ensure_readable;

#[derive(Clone)]
enum Value {
    Int(i64),
    Str(String),
    Data(usize, usize),
    Other,
}

struct Table {
    names: Vec<String>,
    rows: Vec<Vec<Option<Value>>>,
}

const DEFAULT_FRAME_RATE: (u32, u32) = (30, 1);

type Afs2Entry = (i64, u64, u64);

struct Awb {
    subkey: u16,
    entries: Vec<Afs2Entry>,
}

#[derive(serde::Serialize)]
pub struct CriTrack {
    name: String,
    path: String,
    offset: u64,
    size: u64,
    subkey: u16,
    mime: Option<&'static str>,
    ext: &'static str,
}

fn be16(d: &[u8], p: usize) -> Option<usize> {
    Some(u16::from_be_bytes(d.get(p..p + 2)?.try_into().ok()?) as usize)
}

fn be32(d: &[u8], p: usize) -> Option<usize> {
    Some(u32::from_be_bytes(d.get(p..p + 4)?.try_into().ok()?) as usize)
}

fn le(d: &[u8], p: usize, n: usize) -> Option<u64> {
    Some(d.get(p..p + n)?.iter().rev().fold(0u64, |a, &b| (a << 8) | b as u64))
}

fn cstr(d: &[u8], p: usize) -> Option<String> {
    let s = d.get(p..)?;
    let end = s.iter().position(|&b| b == 0)?;
    Some(String::from_utf8_lossy(&s[..end]).into_owned())
}

fn value(d: &[u8], p: usize, ty: u8, strings: usize, data: usize) -> Option<(Value, usize)> {
    Some(match ty {
        0 => (Value::Int(*d.get(p)? as i64), 1),
        1 => (Value::Int(*d.get(p)? as i8 as i64), 1),
        2 => (Value::Int(be16(d, p)? as i64), 2),
        3 => (Value::Int(be16(d, p)? as u16 as i16 as i64), 2),
        4 => (Value::Int(be32(d, p)? as i64), 4),
        5 => (Value::Int(be32(d, p)? as u32 as i32 as i64), 4),
        6 | 7 => (Value::Int(i64::from_be_bytes(d.get(p..p + 8)?.try_into().ok()?)), 8),
        8 => (Value::Other, 4),
        9 => (Value::Other, 8),
        10 => (Value::Str(cstr(d, strings + be32(d, p)?)?), 4),
        11 => (Value::Data(data + be32(d, p)?, be32(d, p + 4)?), 8),
        12 => (Value::Other, 16),
        _ => return None,
    })
}

impl Table {
    fn parse(d: &[u8], at: usize) -> Option<Table> {
        if d.get(at..at + 4)? != b"@UTF" {
            return None;
        }
        let b = at + 8;
        let rows_at = b + be16(d, b + 2)?;
        let strings = b + be32(d, b + 4)?;
        let data = b + be32(d, b + 8)?;
        let (columns, row_width, row_count) = (be16(d, b + 16)?, be16(d, b + 18)?, be32(d, b + 20)?);
        let mut p = b + 24;
        let mut cols = Vec::new();
        for _ in 0..columns {
            let flags = *d.get(p)?;
            let name = cstr(d, strings + be32(d, p + 1)?)?;
            p += 5;
            let constant = if flags >> 4 == 3 {
                let (v, n) = value(d, p, flags & 15, strings, data)?;
                p += n;
                Some(v)
            } else {
                None
            };
            cols.push((name, flags >> 4, flags & 15, constant));
        }
        let rows_end = row_count.checked_mul(row_width).and_then(|n| rows_at.checked_add(n))?;
        if rows_end > d.len() {
            return None;
        }
        let mut rows = Vec::new();
        for r in 0..row_count {
            let mut q = rows_at + r * row_width;
            let mut row = Vec::with_capacity(cols.len());
            for (_, storage, ty, constant) in &cols {
                row.push(match storage {
                    5 => {
                        let (v, n) = value(d, q, *ty, strings, data)?;
                        q += n;
                        Some(v)
                    }
                    3 => constant.clone(),
                    _ => None,
                });
            }
            rows.push(row);
        }
        Some(Table { names: cols.into_iter().map(|c| c.0).collect(), rows })
    }

    fn get(&self, row: usize, name: &str) -> Option<&Value> {
        let c = self.names.iter().position(|n| n == name)?;
        self.rows.get(row)?.get(c)?.as_ref()
    }

    fn int(&self, row: usize, name: &str) -> Option<i64> {
        match self.get(row, name)? {
            Value::Int(v) => Some(*v),
            _ => None,
        }
    }

    fn string(&self, row: usize, name: &str) -> Option<String> {
        match self.get(row, name)? {
            Value::Str(s) => Some(s.clone()),
            _ => None,
        }
    }

    fn range(&self, row: usize, name: &str) -> Option<(usize, usize)> {
        match self.get(row, name)? {
            Value::Data(o, l) if *l > 0 => Some((*o, *l)),
            _ => None,
        }
    }

    fn data<'a>(&self, d: &'a [u8], row: usize, name: &str) -> Option<&'a [u8]> {
        let (o, l) = self.range(row, name)?;
        d.get(o..o + l)
    }

    fn table(&self, d: &[u8], row: usize, name: &str) -> Option<Table> {
        Table::parse(d, self.range(row, name)?.0)
    }
}

struct Acb<'a> {
    d: &'a [u8],
    synths: Option<Table>,
    sequences: Option<Table>,
    tracks: Option<Table>,
    events: Option<Table>,
    commands: Option<Table>,
}

impl Acb<'_> {
    fn walk(&self, ty: usize, index: usize, depth: u32, out: &mut Vec<usize>) {
        if depth > 8 {
            return;
        }
        match ty {
            1 => out.push(index),
            2 => {
                let Some(items) = self.synths.as_ref().and_then(|t| t.data(self.d, index, "ReferenceItems")) else { return };
                for c in items.chunks_exact(4) {
                    self.walk(be16(c, 0).unwrap_or(0), be16(c, 2).unwrap_or(0), depth + 1, out);
                }
            }
            3 => {
                let Some(list) = self.sequences.as_ref().and_then(|t| t.data(self.d, index, "TrackIndex")) else { return };
                for c in list.chunks_exact(2) {
                    if let Some(command) = self.track_command(be16(c, 0).unwrap_or(0)) {
                        self.walk_commands(command, depth, out);
                    }
                }
            }
            _ => {}
        }
    }

    fn track_command(&self, track: usize) -> Option<&[u8]> {
        let tracks = self.tracks.as_ref()?;
        if let (Some(events), Some(i)) = (&self.events, tracks.int(track, "EventIndex")) {
            return events.data(self.d, i as usize, "Command");
        }
        self.commands.as_ref()?.data(self.d, tracks.int(track, "CommandIndex")? as usize, "Command")
    }

    fn walk_commands(&self, cmd: &[u8], depth: u32, out: &mut Vec<usize>) {
        let mut p = 0;
        while p + 3 <= cmd.len() {
            let (code, size) = (be16(cmd, p).unwrap_or(0), cmd[p + 2] as usize);
            if (code == 2000 || code == 2003) && size >= 4 && p + 7 <= cmd.len() {
                self.walk(be16(cmd, p + 3).unwrap_or(0), be16(cmd, p + 5).unwrap_or(0), depth + 1, out);
            }
            p += 3 + size;
        }
    }
}

fn afs2(h: &[u8]) -> Option<Awb> {
    if h.get(0..4)? != b"AFS2" {
        return None;
    }
    let (osz, isz) = (*h.get(5)? as usize, *h.get(6)? as usize);
    let n = le(h, 8, 4)? as usize;
    let align = le(h, 12, 2)?.max(1);
    let offsets = 16 + n * isz;
    let entries = (0..n)
        .map(|i| {
            let start = le(h, offsets + i * osz, osz)?;
            let end = le(h, offsets + (i + 1) * osz, osz)?;
            Some((le(h, 16 + i * isz, isz)? as i64, start.div_ceil(align) * align, end))
        })
        .collect::<Option<Vec<Afs2Entry>>>()?;
    Some(Awb { subkey: le(h, 14, 2)? as u16, entries })
}

fn read_at(path: &Path, offset: u64, len: usize) -> Option<Vec<u8>> {
    let mut f = File::open(path).ok()?;
    f.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = Vec::new();
    f.take(len as u64).read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn stream_awb(path: &Path) -> Option<Awb> {
    let head = read_at(path, 0, 16)?;
    let n = le(&head, 8, 4)? as usize;
    afs2(&read_at(path, 0, 16 + n * *head.get(6)? as usize + (n + 1) * *head.get(5)? as usize)?)
}

fn sniff(head: &[u8]) -> (Option<&'static str>, &'static str) {
    match head {
        [0x80, 0, _, _, 3 | 4, _, 4, ..] if head.get(0x13).is_none_or(|f| *f != 8 && *f != 9) => (Some("audio/wav"), "wav"),
        [_, _, _, _, b'f', b't', b'y', b'p', ..] => (Some("audio/mp4"), "m4a"),
        [b'R', b'I', b'F', b'F', ..] => (Some("audio/wav"), "wav"),
        [b'O', b'g', b'g', b'S', ..] => (Some("audio/ogg"), "ogg"),
        [b'H', b'C', b'A', 0, ..] | [0xc8, 0xc3, 0xc1, 0, ..] => (None, "hca"),
        [0x80, 0, ..] => (None, "adx"),
        _ => (None, "bin"),
    }
}

fn waveform_names(d: &[u8], header: &Table, count: usize) -> Vec<Option<String>> {
    let sub = |name: &str| header.table(d, 0, name);
    let acb = Acb { d, synths: sub("SynthTable"), sequences: sub("SequenceTable"), tracks: sub("TrackTable"), events: sub("TrackEventTable"), commands: sub("CommandTable") };
    let mut names = vec![None; count];
    let (Some(cues), Some(cue_names)) = (sub("CueTable"), sub("CueNameTable")) else { return names };
    for row in 0..cue_names.rows.len() {
        let (Some(name), Some(cue)) = (cue_names.string(row, "CueName"), cue_names.int(row, "CueIndex")) else { continue };
        let (Some(ty), Some(index)) = (cues.int(cue as usize, "ReferenceType"), cues.int(cue as usize, "ReferenceIndex")) else { continue };
        let mut found = Vec::new();
        acb.walk(ty as usize, index as usize, 0, &mut found);
        found.dedup();
        let many = found.len() > 1;
        for (k, w) in found.into_iter().enumerate() {
            if let Some(slot) = names.get_mut(w).filter(|s| s.is_none()) {
                *slot = Some(if many { format!("{name}_{}", k + 1) } else { name.clone() });
            }
        }
    }
    names
}

fn cri_track(name: String, file: &Path, base: u64, awb: &Awb, entry: &Afs2Entry) -> CriTrack {
    let offset = base + entry.1;
    let head = read_at(file, offset, 0x14).unwrap_or_default();
    let (mime, ext) = match crate::hca::header_size(&head) {
        Some(n) if read_at(file, offset, n).is_some_and(|h| crate::hca::decodable(&h)) => (Some("audio/wav"), "wav"),
        _ => sniff(&head),
    };
    CriTrack { name, path: file.to_string_lossy().into_owned(), offset, size: entry.2.saturating_sub(entry.1), subkey: awb.subkey, mime, ext }
}

fn stem_of(path: &Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

fn read_awb(path: &Path) -> Result<Vec<CriTrack>, String> {
    let awb = stream_awb(path).ok_or("not an AWB file")?;
    let stem = stem_of(path);
    Ok(awb.entries.iter().map(|e| cri_track(format!("{stem}_{}", e.0), path, 0, &awb, e)).collect())
}

fn read_tracks(path: &Path) -> Result<Vec<CriTrack>, String> {
    if read_at(path, 0, 4).is_some_and(|h| h == b"AFS2") { read_awb(path) } else { read_acb(path) }
}

fn read_acb(path: &Path) -> Result<Vec<CriTrack>, String> {
    let d = std::fs::read(path).map_err(|e| e.to_string())?;
    let header = Table::parse(&d, 0).ok_or("not an ACB file")?;
    let waveforms = header.table(&d, 0, "WaveformTable").ok_or("ACB has no waveforms")?;
    let names = waveform_names(&d, &header, waveforms.rows.len());
    let memory = header.range(0, "AwbFile").and_then(|(o, l)| Some((o as u64, afs2(d.get(o..o + l)?)?)));
    let stream_path = path.with_extension("awb");
    let streamed = |w: usize| waveforms.int(w, "Streaming").unwrap_or(0) != 0;
    let stream = (0..waveforms.rows.len()).any(streamed).then(|| stream_awb(&stream_path)).flatten();
    let stem = stem_of(path);
    let mut out = Vec::new();
    for (w, name) in names.into_iter().enumerate() {
        let id = |column: &str| waveforms.int(w, column).or_else(|| waveforms.int(w, "Id"));
        let entry = |awb: &'_ Awb, id: Option<i64>| awb.entries.iter().find(|x| Some(x.0) == id).copied();
        let from_stream = stream.as_ref().filter(|_| streamed(w)).and_then(|awb| Some((stream_path.as_path(), 0, awb, entry(awb, id("StreamAwbId"))?)));
        let from_memory = || memory.as_ref().filter(|_| waveforms.int(w, "Streaming") != Some(1)).and_then(|(base, awb)| Some((path, *base, awb, entry(awb, id("MemoryAwbId"))?)));
        let Some((file, base, awb, entry)) = from_stream.or_else(from_memory) else { continue };
        out.push(cri_track(name.unwrap_or_else(|| format!("{stem}_{w}")), file, base, awb, &entry));
    }
    Ok(out)
}

fn adx_coefs(cutoff: f64, rate: f64) -> (i32, i32) {
    let a = std::f64::consts::SQRT_2 - (2.0 * std::f64::consts::PI * cutoff / rate).cos();
    let b = std::f64::consts::SQRT_2 - 1.0;
    let c = (a - ((a + b) * (a - b)).sqrt()) / b;
    ((c * 8192.0) as i32, (c * c * -4096.0) as i32)
}

pub(crate) fn wav(channels: usize, rate: u32, pcm: &[u8]) -> Vec<u8> {
    let ch = channels.clamp(1, u16::MAX as usize);
    let block_align = (ch as u16).saturating_mul(2);
    let byte_rate = rate.saturating_mul(block_align as u32);
    let data_len = pcm.len().min(u32::MAX as usize - 36) as u32;
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36u32.saturating_add(data_len)).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&(ch as u16).to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

fn adx_to_wav(d: &[u8]) -> Option<Vec<u8>> {
    if d.get(0..2)? != [0x80, 0] {
        return None;
    }
    let start = be16(d, 2)? + 4;
    let (kind, block, bits, channels) = (*d.get(4)?, *d.get(5)? as usize, *d.get(6)?, *d.get(7)? as usize);
    let rate = be32(d, 8)? as u32;
    let encrypted = d.get(0x13).is_some_and(|f| *f == 8 || *f == 9);
    if !matches!(kind, 3 | 4) || bits != 4 || block < 3 || !(1..=8).contains(&channels) || rate == 0 || encrypted {
        return None;
    }
    let (coef1, coef2) = adx_coefs(be16(d, 16)? as f64, rate as f64);
    let per_frame = (block - 2) * 2;
    let frames = d.len().saturating_sub(start) / (block * channels);
    let total = be32(d, 12)?.min(frames * per_frame);
    let mut hist = vec![(0i32, 0i32); channels];
    let mut samples = vec![0i16; per_frame * channels];
    let mut pcm = Vec::with_capacity(total * channels * 2);
    let mut frame = 0;
    while frame * per_frame < total {
        for (ch, (h1, h2)) in hist.iter_mut().enumerate() {
            let at = start + (frame * channels + ch) * block;
            let f = &d[at..at + block];
            let raw = i16::from_be_bytes([f[0], f[1]]) as i32;
            let scale = if kind == 4 { 1 << (12 - raw.clamp(0, 12)) } else { raw + 1 };
            for i in 0..per_frame {
                let byte = f[2 + i / 2];
                let nibble = if i & 1 == 0 { (byte as i8) >> 4 } else { ((byte << 4) as i8) >> 4 } as i32;
                let s = (nibble * scale + ((coef1 * *h1 + coef2 * *h2) >> 12)).clamp(-32768, 32767);
                *h2 = *h1;
                *h1 = s;
                samples[i * channels + ch] = s as i16;
            }
        }
        let n = per_frame.min(total - frame * per_frame);
        for s in &samples[..n * channels] {
            pcm.extend_from_slice(&s.to_le_bytes());
        }
        frame += 1;
    }
    Some(wav(channels, rate, &pcm))
}

fn to_wav(d: &[u8], subkey: u16) -> Option<Vec<u8>> {
    adx_to_wav(d).or_else(|| crate::hca::to_wav(d, subkey))
}

fn key_error(d: &[u8]) -> Option<CommandError> {
    if !crate::hca::needs_key(d) {
        return None;
    }
    let code = if crate::hca::has_keys() { "hca_key_wrong" } else { "hca_key_required" };
    Some(CommandError::new(code, "HCA audio is encrypted"))
}

fn find_crid(f: &mut File) -> Result<u64, String> {
    let mut buf = vec![0u8; 1 << 16];
    let (mut base, mut kept) = (0u64, 0usize);
    loop {
        let n = f.read(&mut buf[kept..]).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("not a USM file".into());
        }
        let filled = kept + n;
        if let Some(i) = buf[..filled].windows(4).position(|w| w == b"CRID") {
            return Ok(base + i as u64);
        }
        kept = filled.min(3);
        buf.copy_within(filled - kept..filled, 0);
        base += (filled - kept) as u64;
    }
}

fn usm_stream(path: &Path, id: &[u8; 4], kind: u8) -> Result<Vec<u8>, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let mut p = find_crid(&mut f)?;
    let mut es = Vec::new();
    let mut head = [0u8; 16];
    while p + 16 <= len {
        f.seek(SeekFrom::Start(p)).map_err(|e| e.to_string())?;
        f.read_exact(&mut head).map_err(|e| e.to_string())?;
        let size = be32(&head, 4).unwrap_or(0) as u64;
        if &head[..4] == id && head[12] == 0 && head[15] & 3 == kind {
            let (skip, footer) = (be16(&head, 8).unwrap_or(0) as u64, be16(&head, 10).unwrap_or(0) as u64);
            let (start, end) = (p + 8 + skip, (p + 8 + size).saturating_sub(footer));
            if start <= end && end <= len {
                f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
                (&mut f).take(end - start).read_to_end(&mut es).map_err(|e| e.to_string())?;
            }
        }
        p += 8 + size;
    }
    Ok(es)
}

fn read_usm(path: &Path) -> Result<Vec<u8>, String> {
    let es = usm_stream(path, b"@SFV", 0)?;
    if es.is_empty() {
        return Err("USM has no video stream".into());
    }
    Ok(es)
}

fn usm_frame_rate(path: &Path) -> Option<(u32, u32)> {
    let header = usm_stream(path, b"@SFV", 1).ok()?;
    let info = Table::parse(&header, 0)?;
    let value = |name: &str| info.int(0, name).and_then(|v| u32::try_from(v).ok()).filter(|v| *v > 0);
    Some((value("framerate_n")?, value("framerate_d")?))
}

fn wrap_video(path: &Path, es: &[u8]) -> Option<Vec<u8>> {
    crate::webm::from_ivf(es).or_else(|| {
        let (rate, scale) = usm_frame_rate(path).unwrap_or(DEFAULT_FRAME_RATE);
        crate::mp4::from_h264(es, rate, scale)
    })
}

pub(crate) fn usm_wrapped(path: &Path) -> Result<Option<Vec<u8>>, String> {
    Ok(wrap_video(path, &read_usm(path)?))
}

fn read_usm_audio(path: &Path) -> Result<Vec<u8>, String> {
    let es = usm_stream(path, b"@SFA", 0)?;
    if es.is_empty() {
        return Err("USM has no audio stream".into());
    }
    to_wav(&es, 0).ok_or_else(|| "unsupported USM audio".into())
}

#[tauri::command]
pub async fn acb_tracks(app: AppHandle, path: String) -> Result<Vec<CriTrack>, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        Ok(read_tracks(Path::new(&path))?)
    })
    .await
}

#[tauri::command]
pub async fn usm_video(app: AppHandle, path: String) -> Result<Response, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        let video = read_usm(Path::new(&path))?;
        Ok(Response::new(wrap_video(Path::new(&path), &video).unwrap_or(video)))
    })
    .await
}

#[tauri::command]
pub async fn usm_audio(app: AppHandle, path: String) -> Result<Response, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        Ok(Response::new(read_usm_audio(Path::new(&path))?))
    })
    .await
}

#[tauri::command]
pub async fn wem_read(app: AppHandle, path: String) -> Result<Response, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        let data = std::fs::read(&path).map_err(|e| e.to_string())?;
        Ok(Response::new(crate::wem::convert(&data).ok_or("unsupported WEM audio")?))
    })
    .await
}

#[tauri::command]
pub async fn cri_read(app: AppHandle, path: String, offset: u64, size: u64, subkey: Option<u16>) -> Result<Response, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        let buf = read_at(Path::new(&path), offset, size as usize).ok_or_else(|| format!("cannot read {path}"))?;
        match to_wav(&buf, subkey.unwrap_or(0)) {
            Some(wav) => Ok(Response::new(wav)),
            None => key_error(&buf).map_or(Ok(Response::new(buf)), Err),
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    fn usm_chunk(id: &[u8; 4], kind: u8, body: &[u8], footer: u16) -> Vec<u8> {
        let size = 0x18 + body.len() + footer as usize;
        let mut c = id.to_vec();
        c.extend_from_slice(&(size as u32).to_be_bytes());
        c.extend_from_slice(&0x18u16.to_be_bytes());
        c.extend_from_slice(&footer.to_be_bytes());
        c.extend_from_slice(&[0, 0, 0, kind]);
        c.resize(8 + 0x18, 0);
        c.extend_from_slice(body);
        c.resize(8 + size, 0);
        c
    }

    #[test]
    fn usm_stream_collects_data_chunks_of_one_stream() {
        let mut d = vec![0xAAu8; 70000];
        d.extend(usm_chunk(b"CRID", 1, b"header", 0));
        d.extend(usm_chunk(b"@SFV", 0, b"vid0", 4));
        d.extend(usm_chunk(b"@SFA", 0, b"aud0", 0));
        d.extend(usm_chunk(b"@SFV", 1, b"meta", 0));
        d.extend(usm_chunk(b"@SFV", 0, b"vid1", 0));
        let path = std::env::temp_dir().join(format!("unspiv-usm-test-{}.usm", std::process::id()));
        std::fs::write(&path, &d).unwrap();
        let video = super::usm_stream(&path, b"@SFV", 0);
        let audio = super::usm_stream(&path, b"@SFA", 0);
        let _ = std::fs::remove_file(&path);
        assert_eq!(video.unwrap(), b"vid0vid1");
        assert_eq!(audio.unwrap(), b"aud0");
    }

    #[test]
    fn awb_opens_without_its_acb() {
        let mut d = b"AFS2\x02\x04\x02\0".to_vec();
        d.extend_from_slice(&2u32.to_le_bytes());
        d.extend_from_slice(&[32, 0, 0x34, 0x12]);
        d.extend_from_slice(&[0, 0, 7, 0]);
        for end in [32u32, 70, 100] {
            d.extend_from_slice(&end.to_le_bytes());
        }
        d.resize(100, 0);
        d[96..100].copy_from_slice(b"OggS");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("voice.awb");
        std::fs::write(&path, &d).unwrap();
        let tracks = super::read_tracks(&path).unwrap();
        let summary: Vec<_> = tracks.iter().map(|t| (t.name.as_str(), t.offset, t.subkey, t.ext)).collect();
        assert_eq!(summary, [("voice_0", 32, 0x1234, "bin"), ("voice_7", 96, 0x1234, "ogg")]);
    }

    fn encode_adx(channels: usize, rate: u32, cutoff: u16, input: &[Vec<i32>]) -> Vec<u8> {
        let (coef1, coef2) = super::adx_coefs(cutoff as f64, rate as f64);
        let total = input[0].len();
        let mut d = vec![0u8; 0x20];
        d[0] = 0x80;
        d[2..4].copy_from_slice(&0x1cu16.to_be_bytes());
        d[4] = 3;
        d[5] = 18;
        d[6] = 4;
        d[7] = channels as u8;
        d[8..12].copy_from_slice(&rate.to_be_bytes());
        d[12..16].copy_from_slice(&(total as u32).to_be_bytes());
        d[16..18].copy_from_slice(&cutoff.to_be_bytes());
        d[0x12] = 4;
        d[0x1a..0x20].copy_from_slice(b"(c)CRI");
        let mut hist = vec![(0i32, 0i32); channels];
        for start in (0..total).step_by(32) {
            for (ch, (h1, h2)) in hist.iter_mut().enumerate() {
                let x: Vec<i32> = (0..32).map(|i| input[ch].get(start + i).copied().unwrap_or(0)).collect();
                let peak = x.iter().map(|v| (v - ((coef1 * *h1 + coef2 * *h2) >> 12)).abs()).max().unwrap_or(0);
                let scale = (peak / 7 + 1).max(1);
                let mut frame = vec![0u8; 18];
                frame[0..2].copy_from_slice(&((scale - 1) as i16).to_be_bytes());
                for (i, v) in x.iter().enumerate() {
                    let pred = (coef1 * *h1 + coef2 * *h2) >> 12;
                    let nibble = ((v - pred) as f64 / scale as f64).round().clamp(-8.0, 7.0) as i32;
                    let s = (nibble * scale + pred).clamp(-32768, 32767);
                    *h2 = *h1;
                    *h1 = s;
                    frame[2 + i / 2] |= ((nibble & 15) as u8) << if i & 1 == 0 { 4 } else { 0 };
                }
                d.extend_from_slice(&frame);
            }
        }
        d
    }

    #[test]
    fn adx_roundtrip() {
        for channels in [1usize, 2] {
            let input: Vec<Vec<i32>> = (0..channels)
                .map(|ch| (0..1000).map(|i| (12000.0 * (i as f64 * (0.05 + ch as f64 * 0.03)).sin()) as i32).collect())
                .collect();
            let out = super::adx_to_wav(&encode_adx(channels, 22050, 500, &input)).unwrap();
            assert_eq!(&out[0..4], b"RIFF");
            let pcm: Vec<i32> = out[44..].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as i32).collect();
            assert_eq!(pcm.len(), 1000 * channels);
            for ch in 0..channels {
                let (mut signal, mut noise) = (0f64, 0f64);
                for i in 0..1000 {
                    let (x, y) = (input[ch][i] as f64, pcm[i * channels + ch] as f64);
                    signal += x * x;
                    noise += (x - y) * (x - y);
                }
                let snr = 10.0 * (signal / noise.max(1.0)).log10();
                assert!(snr > 20.0, "channel {ch} snr {snr}");
            }
        }
        assert_eq!(super::sniff(&encode_adx(1, 22050, 500, &[vec![0; 32]])[..0x14]), (Some("audio/wav"), "wav"));
    }

    #[test]
    #[ignore]
    fn dump_cri() {
        for path in std::env::var("CRI_FILES").unwrap().split(';') {
            let path = std::path::Path::new(path);
            if path.extension().is_some_and(|e| e == "usm") {
                let es = super::read_usm(path).unwrap();
                println!("rate {:?} audio {:?}", super::usm_frame_rate(path), super::read_usm_audio(path).map(|a| a.len()));
                if let Ok(out) = std::env::var("CRI_OUT") {
                    std::fs::write(out, super::wrap_video(path, &es).unwrap()).unwrap();
                }
                println!("{} es {} bytes head {:02x?}", path.display(), es.len(), &es[..8]);
                continue;
            }
            let tracks = super::read_tracks(path).unwrap();
            println!("{} {} tracks", path.display(), tracks.len());
            for t in tracks {
                println!("  {} {} {} {:?}", t.name, t.offset, t.size, t.mime);
            }
        }
    }
}

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use crate::decoder::{Decoder, Plane};

const HEADER: usize = 44;
const TRACK_SIZE: usize = 12;
const MAX_TRACKS: usize = 256;
const MAX_SIDE: u32 = 8192;
const MAX_FRAMES: usize = 1 << 20;

#[derive(Clone, Copy)]
pub struct Track {
    pub rate: u32,
    pub channels: u32,
}

pub struct Movie {
    file: File,
    pub width: u32,
    pub height: u32,
    pub rate: (u32, u32),
    pub tracks: Vec<Track>,
    index: Vec<u32>,
    decoder: Decoder,
    shown: Option<usize>,
}

fn word(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

fn read_at(file: &mut File, start: u64, length: usize) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    file.take(length as u64).read_to_end(&mut data).map_err(|e| e.to_string())?;
    Ok(data)
}

impl Movie {
    pub fn open(path: &Path) -> Result<Movie, String> {
        let mut file = File::open(path).map_err(|e| e.to_string())?;
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        let head = read_at(&mut file, 0, HEADER + 4)?;
        if !head.starts_with(b"KB2") {
            return Err("not a Bink 2 video".into());
        }
        if !(b'h'..=b'n').contains(&head[3]) {
            return Err(format!("unsupported Bink 2 version '{}'", head[3] as char));
        }
        let field = |i: usize| word(&head, i * 4).ok_or("the Bink 2 header is cut off");
        let (frames, width, height, rate, flags, tracks) = (field(2)? as usize, field(5)?, field(6)?, (field(7)?, field(8)?), field(9)?, field(10)? as usize);
        if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) || !(1..=MAX_FRAMES).contains(&frames) || tracks > MAX_TRACKS || rate.0 == 0 || rate.1 == 0 {
            return Err("the Bink 2 header is damaged".into());
        }
        let table = read_at(&mut file, HEADER as u64, 4 + tracks * TRACK_SIZE + (frames + 1) * 4)?;
        let (extra, index) = [4, 0]
            .into_iter()
            .find_map(|extra| {
                let start = extra + tracks * TRACK_SIZE;
                let index = (0..=frames).map(|i| word(&table, start + i * 4)).collect::<Option<Vec<u32>>>()?;
                let ordered = index.windows(2).all(|w| w[0] & !1 < w[1] & !1);
                (ordered && index[0] & !1 >= (HEADER + start + (frames + 1) * 4) as u32 && *index.last()? as u64 <= size).then_some((extra, index))
            })
            .ok_or("the Bink 2 frame table is damaged")?;
        let tracks = (0..tracks)
            .map(|i| {
                let info = word(&table, extra + (tracks + i) * 4).unwrap_or(0);
                Track { rate: info & 0xFFFF, channels: if info >> 16 & 0x2000 != 0 { 2 } else { 1 } }
            })
            .collect();
        Ok(Movie { file, width, height, rate, tracks, index, decoder: Decoder::new(width as usize, height as usize, flags), shown: None })
    }

    pub fn frame_count(&self) -> usize {
        self.index.len() - 1
    }

    fn is_key(&self, frame: usize) -> bool {
        frame == 0 || self.index[frame] & 1 != 0
    }

    fn read_frame(&mut self, frame: usize) -> Result<Vec<u8>, String> {
        let (start, end) = (self.index[frame] & !1, self.index[frame + 1] & !1);
        read_at(&mut self.file, start as u64, (end - start) as usize)
    }

    fn split<'a>(&self, frame: &'a [u8]) -> Option<(Vec<&'a [u8]>, &'a [u8])> {
        let mut at = 0;
        let mut audio = Vec::new();
        for _ in &self.tracks {
            let size = word(frame, at)? as usize;
            let body = at.checked_add(4)?;
            let end = body.checked_add(size)?;
            audio.push(frame.get(body..end)?);
            at = end;
        }
        Some((audio, &frame[at..]))
    }

    pub fn show(&mut self, frame: usize) -> Result<&[Plane], String> {
        let frame = frame.min(self.frame_count() - 1);
        if self.shown != Some(frame) {
            let key = (0..=frame).rev().find(|&i| self.is_key(i)).unwrap_or(0);
            let first = match self.shown {
                Some(shown) if shown < frame && shown >= key => shown + 1,
                _ => key,
            };
            self.shown = None;
            for i in first..=frame {
                let data = self.read_frame(i)?;
                let damaged = || format!("Bink 2 frame {i} is damaged");
                let video = self.split(&data).ok_or_else(damaged)?.1;
                let key = self.is_key(i);
                self.decoder.decode(video, key).ok_or_else(damaged)?;
            }
            self.shown = Some(frame);
        }
        Ok(self.decoder.planes())
    }

    pub fn audio(&mut self, track: usize) -> Result<Vec<Vec<u8>>, String> {
        let mut out = Vec::new();
        for i in 0..self.frame_count() {
            let data = self.read_frame(i)?;
            let (audio, _) = self.split(&data).ok_or("the Bink 2 audio is damaged")?;
            out.extend(audio.get(track).filter(|a| !a.is_empty()).map(|a| a.to_vec()));
        }
        Ok(out)
    }
}

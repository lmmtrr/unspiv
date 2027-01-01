use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufReader, Cursor, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use lzma_rust2::Lzma2Reader;
use rayon::prelude::*;
use sevenz_rust2::{Archive, ArchiveEntry, BlockDecoder, EncoderMethod, Error, Password, SIGNATURE_HEADER_SIZE, default_entry_extract_fn};

use crate::stoppable::Stoppable;

const BATCH_MAX_BYTES: u64 = 1 << 30;
const READ_BUFFER: usize = 1 << 20;

#[derive(Default)]
pub(crate) struct SevenZipProgress {
    decoded: AtomicU64,
    written: AtomicU64,
}

impl SevenZipProgress {
    pub(crate) fn done(&self) -> u64 {
        (self.decoded.load(Ordering::Relaxed) + self.written.load(Ordering::Relaxed)) / 2
    }
}

struct Counted<'a, R> {
    inner: R,
    counters: &'a [&'a AtomicU64],
}

impl<R: Read> Read for Counted<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        for counter in self.counters {
            counter.fetch_add(n as u64, Ordering::Relaxed);
        }
        Ok(n)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Unit {
    offset: u64,
    packed: u64,
    unpacked: u64,
}

fn scan_units(path: &Path, start: u64, len: u64) -> io::Result<Vec<Unit>> {
    let mut source = BufReader::new(File::open(path)?);
    source.seek(SeekFrom::Start(start))?;
    let mut units: Vec<Unit> = Vec::new();
    let mut pos = 0;
    while pos < len {
        let mut head = [0u8; 6];
        source.read_exact(&mut head[..1])?;
        let control = head[0];
        if control == 0 {
            break;
        }
        let head_len = match control {
            0xC0.. => 6,
            0x80.. => 5,
            1 | 2 => 3,
            _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid LZMA2 chunk")),
        };
        source.read_exact(&mut head[1..head_len])?;
        let size = |i: usize| u64::from(u16::from_be_bytes([head[i], head[i + 1]])) + 1;
        let (unpacked, body) = if control >= 0x80 { ((u64::from(control & 0x1F) << 16) + size(1), size(3)) } else { (size(1), size(1)) };
        if control >= 0xE0 || control == 1 || units.is_empty() {
            units.push(Unit { offset: start + pos, packed: 0, unpacked: 0 });
        }
        let packed = head_len as u64 + body;
        if let Some(unit) = units.last_mut() {
            unit.packed += packed;
            unit.unpacked += unpacked;
        }
        source.seek_relative(body as i64)?;
        pos += packed;
    }
    Ok(units)
}

fn unit_reader(path: &Path, unit: Unit, dict_size: u32) -> io::Result<impl Read + use<>> {
    let mut source = File::open(path)?;
    source.seek(SeekFrom::Start(unit.offset))?;
    let packed = BufReader::with_capacity(READ_BUFFER, source.take(unit.packed)).chain(&[0u8][..]);
    let dict_size = u64::from(dict_size).min(unit.unpacked.max(1 << 16)) as u32;
    Ok(Lzma2Reader::new(packed, dict_size, None).take(unit.unpacked))
}

struct UnitsReader<'a> {
    path: &'a Path,
    dict_size: u32,
    units: VecDeque<Unit>,
    ready: VecDeque<Box<dyn Read + 'a>>,
    decoded: &'a [&'a AtomicU64],
    cancel: &'a AtomicBool,
}

impl UnitsReader<'_> {
    fn next_batch(&mut self) -> io::Result<()> {
        let mut batch = Vec::new();
        let mut bytes = 0;
        while let Some(unit) = self.units.front().copied() {
            if !batch.is_empty() && (batch.len() >= rayon::current_num_threads() || bytes + unit.unpacked > BATCH_MAX_BYTES) {
                break;
            }
            bytes += unit.unpacked;
            batch.push(unit);
            self.units.pop_front();
        }
        let (path, dict_size, decoded, cancel) = (self.path, self.dict_size, self.decoded, self.cancel);
        let open = |unit: Unit| unit_reader(path, unit, dict_size).map(|inner| Counted { inner: Stoppable { inner, cancel }, counters: decoded });
        if let [unit] = batch[..] {
            self.ready.push_back(Box::new(open(unit)?));
            return Ok(());
        }
        let buffers: Vec<Vec<u8>> = batch
            .into_par_iter()
            .map(|unit| {
                let mut out = Vec::with_capacity(unit.unpacked as usize);
                open(unit)?.read_to_end(&mut out)?;
                Ok(out)
            })
            .collect::<io::Result<_>>()?;
        self.ready.extend(buffers.into_iter().map(|b| Box::new(Cursor::new(b)) as Box<dyn Read>));
        Ok(())
    }
}

impl Read for UnitsReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        loop {
            if let Some(current) = self.ready.front_mut() {
                let n = current.read(buf)?;
                if n > 0 {
                    return Ok(n);
                }
                self.ready.pop_front();
            } else if self.units.is_empty() {
                return Ok(0);
            } else {
                self.next_batch()?;
            }
        }
    }
}

struct Checked<R> {
    inner: R,
    hasher: crc32fast::Hasher,
    size: u64,
}

impl<R: Read> Read for Checked<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hasher.update(&buf[..n]);
        self.size += n as u64;
        Ok(n)
    }
}

fn dict_size(properties: &[u8]) -> Option<u32> {
    match *properties.first()? {
        40 => Some(u32::MAX),
        bits @ 0..40 => Some((2 | u32::from(bits & 1)) << (bits / 2 + 11)),
        _ => None,
    }
}

pub(crate) fn entry_path(dest: &Path, name: &str) -> Result<PathBuf, Error> {
    let mut path = dest.to_path_buf();
    for component in Path::new(&name.replace('\\', "/")).components() {
        match component {
            Component::Normal(part) => path.push(part),
            Component::CurDir => {}
            _ => return Err(io::Error::other(format!("unsafe entry path: {name}")).into()),
        }
    }
    Ok(path)
}

fn extract_lzma2_block(path: &Path, archive: &Archive, block: usize, dest: &Path, progress: &SevenZipProgress, cancel: &AtomicBool) -> Result<bool, Error> {
    let [coder] = &archive.blocks[block].coders[..] else { return Ok(false) };
    if coder.encoder_method_id() != EncoderMethod::ID_LZMA2 {
        return Ok(false);
    }
    let pack = archive.stream_map.block_first_pack_stream_index().get(block).copied();
    let Some((offset, len)) = pack.and_then(|i| archive.stream_map.pack_stream_offsets().get(i).copied().zip(archive.pack_sizes().get(i).copied())) else {
        return Ok(false);
    };
    let Some(dict_size) = dict_size(coder.properties()) else { return Ok(false) };
    let units = scan_units(path, SIGNATURE_HEADER_SIZE + archive.pack_pos() + offset, len)?;
    let mut source = UnitsReader { path, dict_size, units: units.into(), ready: VecDeque::new(), decoded: &[&progress.decoded], cancel };
    let entries = archive.files.iter().zip(&archive.stream_map.file_block_index).filter(|(_, b)| **b == Some(block));
    for (entry, _) in entries {
        let inner = Counted { inner: Stoppable { inner: source.by_ref().take(entry.size()), cancel }, counters: &[&progress.written] };
        let mut reader = Checked { inner, hasher: crc32fast::Hasher::new(), size: 0 };
        default_entry_extract_fn(entry, &mut reader, &entry_path(dest, entry.name())?)?;
        if reader.size != entry.size() || (entry.has_crc && u64::from(reader.hasher.finalize()) != entry.crc) {
            return Err(io::Error::other(format!("corrupt data: {}", entry.name())).into());
        }
    }
    Ok(true)
}

pub(crate) fn extract(path: &Path, dest: &Path, progress: &SevenZipProgress, cancel: &AtomicBool) -> Result<(), Error> {
    let archive = Archive::open(path)?;
    let password = Password::empty();
    let mut source = File::open(path)?;
    let mut extract_entry = |entry: &ArchiveEntry, reader: &mut dyn Read| {
        let mut reader = Counted { inner: Stoppable { inner: reader, cancel }, counters: &[&progress.decoded, &progress.written] };
        default_entry_extract_fn(entry, &mut reader, &entry_path(dest, entry.name())?)
    };
    for block in 0..archive.blocks.len() {
        if !extract_lzma2_block(path, &archive, block, dest, progress, cancel)? {
            BlockDecoder::new(1, block, &archive, &password, &mut source).for_each_entries(&mut extract_entry)?;
        }
    }
    for (entry, block) in archive.files.iter().zip(&archive.stream_map.file_block_index) {
        if block.is_none() {
            extract_entry(entry, &mut io::empty())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{SevenZipProgress, extract, scan_units};
    use std::sync::atomic::AtomicBool;
    use sevenz_rust2::encoder_options::{Lzma2Options, LzmaOptions};
    use sevenz_rust2::{Archive, ArchiveWriter, EncoderConfiguration, SIGNATURE_HEADER_SIZE};

    #[test]
    fn extracts_every_layout_and_counts_all_bytes() {
        let root = tempfile::tempdir().unwrap();
        let src = root.path().join("src");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        let noise: Vec<u8> = (0..3_000_000u32).map(|i| (i.wrapping_mul(2654435761) >> 21) as u8).collect();
        let files = [("a.bin", &noise[..]), ("empty.txt", &[][..]), ("sub/b.bin", &noise[..1_234_567]), ("sub/c.txt", b"text")];
        for (name, data) in files {
            std::fs::write(src.join(name), data).unwrap();
        }
        let total: u64 = files.iter().map(|(_, data)| data.len() as u64).sum();
        let configs: [(EncoderConfiguration, bool); 3] = [
            (Lzma2Options::from_level(1).into(), false),
            (Lzma2Options::from_level_mt(1, 4, 1 << 20).into(), true),
            (LzmaOptions::from_level(1).into(), false),
        ];
        for (i, (config, split)) in configs.into_iter().enumerate() {
            let path = root.path().join(format!("{i}.7z"));
            let mut writer = ArchiveWriter::create(&path).unwrap();
            writer.set_content_methods(vec![config]);
            writer.push_source_path(&src, |_| true).unwrap();
            writer.finish().unwrap();
            if split {
                let archive = Archive::open(&path).unwrap();
                let units = scan_units(&path, SIGNATURE_HEADER_SIZE + archive.pack_pos(), archive.pack_sizes()[0]).unwrap();
                assert!(units.len() > 1);
                assert_eq!(units.iter().map(|u| u.unpacked).sum::<u64>(), total);
            }
            let dest = root.path().join(format!("out{i}"));
            let progress = SevenZipProgress::default();
            assert!(extract(&path, &root.path().join(format!("stopped{i}")), &SevenZipProgress::default(), &AtomicBool::new(true)).is_err());
            extract(&path, &dest, &progress, &AtomicBool::new(false)).unwrap();
            assert_eq!(progress.done(), total);
            let out = if dest.join("src").is_dir() { dest.join("src") } else { dest };
            for (name, data) in files {
                assert!(std::fs::read(out.join(name)).unwrap() == data, "{i} {name}");
            }
        }
    }
}

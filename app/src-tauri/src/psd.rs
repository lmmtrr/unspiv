use flate2::read::ZlibDecoder;
use rayon::prelude::*;
use std::io::Read;

const MAX_PIXELS: usize = 1 << 28;
const WIDE_KEYS: [&[u8]; 13] = [b"LMsk", b"Lr16", b"Lr32", b"Layr", b"Mt16", b"Mt32", b"Mtrn", b"Alph", b"FMsk", b"lnk2", b"FEid", b"FXid", b"PxSD"];

const BITMAP: usize = 0;
const GRAYSCALE: usize = 1;
const INDEXED: usize = 2;
const RGB: usize = 3;
const CMYK: usize = 4;
const MULTICHANNEL: usize = 7;
const DUOTONE: usize = 8;
const LAB: usize = 9;

struct Reader<'a> {
    data: &'a [u8],
}

impl<'a> Reader<'a> {
    fn bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.data.split_at_checked(len)?;
        self.data = rest;
        Some(head)
    }

    fn uint(&mut self, size: usize) -> Option<usize> {
        let value = self.bytes(size)?.iter().fold(0u64, |v, &b| v << 8 | b as u64);
        usize::try_from(value).ok()
    }

    fn block(&mut self, len_size: usize) -> Option<&'a [u8]> {
        let len = self.uint(len_size)?;
        self.bytes(len)
    }

    fn skip_padding(&mut self, len: usize, align: usize) {
        let pad = len.next_multiple_of(align) - len;
        self.data = self.data.get(pad..).unwrap_or_default();
    }
}

struct Header {
    big: bool,
    channels: usize,
    width: usize,
    height: usize,
    depth: usize,
    mode: usize,
}

impl Header {
    fn read(r: &mut Reader) -> Option<Self> {
        if r.bytes(4)? != b"8BPS" {
            return None;
        }
        let version = r.uint(2)?;
        r.bytes(6)?;
        let (channels, height, width, depth, mode) = (r.uint(2)?, r.uint(4)?, r.uint(4)?, r.uint(2)?, r.uint(2)?);
        matches!(version, 1 | 2).then_some(Self { big: version == 2, channels, width, height, depth, mode })
    }

    fn row_bytes(&self) -> usize {
        (self.width * self.depth).div_ceil(8)
    }

    fn color_channels(&self) -> Option<usize> {
        let depths: &[usize] = match self.mode {
            BITMAP => &[1],
            INDEXED => &[8],
            GRAYSCALE | RGB => &[8, 16, 32],
            CMYK | MULTICHANNEL | DUOTONE | LAB => &[8, 16],
            _ => return None,
        };
        let count = match self.mode {
            RGB | LAB => 3,
            CMYK => 4,
            MULTICHANNEL if self.channels >= 3 => self.channels.min(4),
            _ => 1,
        };
        (depths.contains(&self.depth) && self.channels >= count).then_some(count)
    }
}

fn resource(data: &[u8], wanted: usize) -> Option<&[u8]> {
    let mut r = Reader { data };
    loop {
        r.bytes(4)?;
        let id = r.uint(2)?;
        let name = r.block(1)?;
        r.skip_padding(name.len() + 1, 2);
        let body = r.block(4)?;
        if id == wanted {
            return Some(body);
        }
        r.skip_padding(body.len(), 2);
    }
}

fn negative_layer_count(info: &[u8]) -> bool {
    info.len() >= 2 && info[0] & 0x80 != 0
}

fn merged_transparency(layers: &[u8], big: bool) -> Option<bool> {
    let mut r = Reader { data: layers };
    if negative_layer_count(r.block(if big { 8 } else { 4 })?) {
        return Some(true);
    }
    r.block(4)?;
    loop {
        if !matches!(r.bytes(4)?, b"8BIM" | b"8B64") {
            return None;
        }
        let key = r.bytes(4)?;
        let body = r.block(if big && WIDE_KEYS.contains(&key) { 8 } else { 4 })?;
        match key {
            b"Mt16" | b"Mt32" | b"Mtrn" => return Some(true),
            b"Lr16" | b"Lr32" | b"Layr" if negative_layer_count(body) => return Some(true),
            _ => r.skip_padding(body.len(), 4),
        }
    }
}

fn unpack_bits(mut src: &[u8], out: &mut [u8]) -> Option<()> {
    let mut at = 0;
    while at < out.len() {
        let (&code, rest) = src.split_first()?;
        src = rest;
        match code {
            0..=127 => {
                let (literal, rest) = src.split_at_checked(code as usize + 1)?;
                let n = literal.len().min(out.len() - at);
                out[at..at + n].copy_from_slice(&literal[..n]);
                at += n;
                src = rest;
            }
            128 => {}
            _ => {
                let (&value, rest) = src.split_first()?;
                let n = (257 - code as usize).min(out.len() - at);
                out[at..at + n].fill(value);
                at += n;
                src = rest;
            }
        }
    }
    Some(())
}

fn undo_prediction(row: &mut [u8], depth: usize) {
    if depth == 16 {
        for i in (2..row.len()).step_by(2) {
            let previous = u16::from_be_bytes([row[i - 2], row[i - 1]]);
            let value = u16::from_be_bytes([row[i], row[i + 1]]).wrapping_add(previous);
            row[i..i + 2].copy_from_slice(&value.to_be_bytes());
        }
        return;
    }
    for i in 1..row.len() {
        row[i] = row[i].wrapping_add(row[i - 1]);
    }
    if depth == 32 {
        let split = row.to_vec();
        let width = row.len() / 4;
        for (i, b) in row.iter_mut().enumerate() {
            *b = split[i % 4 * width + i / 4];
        }
    }
}

fn read_planes(mut r: Reader, header: &Header, count: usize) -> Option<Vec<Vec<u8>>> {
    let row_bytes = header.row_bytes();
    let plane_bytes = row_bytes * header.height;
    match r.uint(2)? {
        0 => (0..count).map(|_| r.bytes(plane_bytes).map(<[u8]>::to_vec)).collect(),
        1 => {
            let size = if header.big { 4 } else { 2 };
            let mut table = Reader { data: r.bytes(size * header.height * header.channels)? };
            let mut planes = Vec::with_capacity(count);
            for _ in 0..count {
                let rows: Option<Vec<&[u8]>> = (0..header.height).map(|_| r.bytes(table.uint(size)?)).collect();
                planes.push(rows?);
            }
            planes
                .into_par_iter()
                .map(|rows| {
                    let mut plane = vec![0; plane_bytes];
                    plane.par_chunks_exact_mut(row_bytes).zip(rows).try_for_each(|(out, src)| unpack_bits(src, out))?;
                    Some(plane)
                })
                .collect()
        }
        compression @ (2 | 3) => {
            let mut raw = Vec::new();
            ZlibDecoder::new(r.data).take((plane_bytes * count) as u64).read_to_end(&mut raw).ok()?;
            if raw.len() < plane_bytes * count {
                return None;
            }
            if compression == 3 {
                raw.par_chunks_exact_mut(row_bytes).for_each(|row| undo_prediction(row, header.depth));
            }
            Some(raw.chunks_exact(plane_bytes).map(<[u8]>::to_vec).collect())
        }
        _ => None,
    }
}

fn srgb_encode(linear: f32) -> f32 {
    if linear <= 0.003_130_8 { linear * 12.92 } else { 1.055 * linear.powf(1.0 / 2.4) - 0.055 }
}

fn to_unorm(value: f32) -> u8 {
    (value.clamp(0.0, 1.0) * 255.0).round() as u8
}

fn to_8bit(plane: Vec<u8>, header: &Header, is_alpha: bool) -> Vec<u8> {
    match header.depth {
        1 => plane
            .chunks_exact(header.row_bytes())
            .flat_map(|row| (0..header.width).map(|x| if row[x / 8] & (0x80 >> (x % 8)) != 0 { 0 } else { 255 }))
            .collect(),
        16 => plane.chunks_exact(2).map(|b| ((u16::from_be_bytes([b[0], b[1]]) as u32 * 255 + 32767) / 65535) as u8).collect(),
        32 => plane
            .par_chunks_exact(4)
            .map(|b| {
                let value = f32::from_be_bytes([b[0], b[1], b[2], b[3]]);
                to_unorm(if is_alpha { value } else { srgb_encode(value) })
            })
            .collect(),
        _ => plane,
    }
}

fn remove_matte(value: u8, matte: u8, alpha: u8) -> u8 {
    if matches!(alpha, 0 | 255) {
        return value;
    }
    let (value, matte, alpha) = (value as i32, matte as i32, alpha as i32);
    (matte + (value - matte) * 255 / alpha).clamp(0, 255) as u8
}

fn lab_to_rgb(l: u8, a: u8, b: u8) -> [u8; 3] {
    let fy = (l as f32 / 2.55 + 16.0) / 116.0;
    let fx = fy + (a as f32 - 128.0) / 500.0;
    let fz = fy - (b as f32 - 128.0) / 200.0;
    let inverse = |t: f32| if t > 6.0 / 29.0 { t * t * t } else { (t - 4.0 / 29.0) * 108.0 / 841.0 };
    let (x, y, z) = (inverse(fx) * 0.964_22, inverse(fy), inverse(fz) * 0.825_21);
    [
        3.133_856 * x - 1.616_867 * y - 0.490_615 * z,
        -0.978_768 * x + 1.916_142 * y + 0.033_454 * z,
        0.071_945 * x - 0.228_991 * y + 1.405_243 * z,
    ]
    .map(|v| to_unorm(srgb_encode(v)))
}

fn cmyk_to_rgb(c: u8, m: u8, y: u8, k: u8) -> [u8; 3] {
    [c, m, y].map(|v| ((v as u32 * k as u32 + 127) / 255) as u8)
}

pub(crate) fn decode(data: &[u8]) -> Result<(u32, u32, Vec<u8>), &'static str> {
    const BROKEN: &str = "broken PSD file";
    let mut r = Reader { data };
    let header = Header::read(&mut r).ok_or("not a PSD file")?;
    let colors = header.color_channels().ok_or("unsupported PSD color mode")?;
    let pixels = header.width.checked_mul(header.height).filter(|&n| n > 0).ok_or(BROKEN)?;
    if pixels > MAX_PIXELS {
        return Err("PSD image is too large");
    }
    let palette = r.block(4).ok_or(BROKEN)?;
    if header.mode == INDEXED && palette.len() < 768 {
        return Err(BROKEN);
    }
    let resources = r.block(4).ok_or(BROKEN)?;
    if resource(resources, 1057).and_then(|v| v.get(4)) == Some(&0) {
        return Err("PSD has no merged image (saved without \"Maximize Compatibility\")");
    }
    let layers = r.block(if header.big { 8 } else { 4 }).ok_or(BROKEN)?;
    let has_alpha = header.channels > colors && merged_transparency(layers, header.big).unwrap_or(false);
    let clear_index = resource(resources, 1047).and_then(|v| Some(u16::from_be_bytes([*v.first()?, *v.get(1)?])));
    let planes: Vec<Vec<u8>> = read_planes(r, &header, colors + has_alpha as usize)
        .ok_or("broken PSD image data")?
        .into_iter()
        .enumerate()
        .map(|(i, plane)| to_8bit(plane, &header, i == colors))
        .collect();
    let mut rgba = vec![0u8; pixels * 4];
    rgba.par_chunks_exact_mut(4).enumerate().for_each(|(i, out)| {
        let mut alpha = if has_alpha { planes[colors][i] } else { 255 };
        let color = |channel: usize| {
            let matte = if header.mode == LAB && channel > 0 { 128 } else { 255 };
            remove_matte(planes[channel][i], matte, alpha)
        };
        let rgb = match (header.mode, colors) {
            (INDEXED, _) => {
                let index = planes[0][i] as usize;
                if clear_index == Some(index as u16) {
                    alpha = 0;
                }
                [palette[index], palette[index + 256], palette[index + 512]]
            }
            (LAB, _) => lab_to_rgb(color(0), color(1), color(2)),
            (_, 4) => cmyk_to_rgb(color(0), color(1), color(2), color(3)),
            (_, 3) => [color(0), color(1), color(2)],
            _ => [color(0); 3],
        };
        out[..3].copy_from_slice(&rgb);
        out[3] = alpha;
    });
    Ok((header.width as u32, header.height as u32, rgba))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::ZlibEncoder};
    use std::io::Write;

    #[derive(Default)]
    struct Psd<'a> {
        big: bool,
        channels: u16,
        size: (u32, u32),
        depth: u16,
        mode: usize,
        palette: &'a [u8],
        resources: &'a [(u16, &'a [u8])],
        layers: &'a [u8],
        compression: u16,
        body: &'a [u8],
    }

    impl Psd<'_> {
        fn decode(&self) -> Result<Vec<u8>, &'static str> {
            let mut out = b"8BPS".to_vec();
            out.extend((1 + self.big as u16).to_be_bytes());
            out.extend([0; 6]);
            out.extend(self.channels.to_be_bytes());
            out.extend(self.size.1.to_be_bytes());
            out.extend(self.size.0.to_be_bytes());
            out.extend(self.depth.to_be_bytes());
            out.extend((self.mode as u16).to_be_bytes());
            out.extend((self.palette.len() as u32).to_be_bytes());
            out.extend(self.palette);
            let mut resources = Vec::new();
            for (id, body) in self.resources {
                resources.extend(b"8BIM");
                resources.extend(id.to_be_bytes());
                resources.extend([0, 0]);
                resources.extend((body.len() as u32).to_be_bytes());
                resources.extend(*body);
                resources.resize(resources.len().next_multiple_of(2), 0);
            }
            out.extend((resources.len() as u32).to_be_bytes());
            out.extend(resources);
            let layers_len = (self.layers.len() as u64).to_be_bytes();
            out.extend(&layers_len[if self.big { 0 } else { 4 }..]);
            out.extend(self.layers);
            out.extend(self.compression.to_be_bytes());
            out.extend(self.body);
            let (width, height, rgba) = decode(&out)?;
            assert_eq!((width, height), self.size);
            Ok(rgba)
        }
    }

    const TRANSPARENT: &[u8] = &[0, 0, 0, 2, 0xff, 0xff];

    fn zlib(data: &[u8]) -> Vec<u8> {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn rle_image_with_transparency_loses_its_white_matte() {
        let rows = [&[0xfe, 255][..], &[2, 127, 0, 255], &[2, 127, 0, 255], &[2, 128, 255, 0]];
        for big in [false, true] {
            let mut body = Vec::new();
            for row in rows {
                let len = (row.len() as u32).to_be_bytes();
                body.extend(&len[if big { 0 } else { 2 }..]);
            }
            rows.iter().for_each(|row| body.extend(*row));
            let layers: &[u8] = if big { &[0, 0, 0, 0, 0, 0, 0, 2, 0xff, 0xff] } else { TRANSPARENT };
            let psd = Psd { big, channels: 4, size: (3, 1), depth: 8, mode: RGB, layers, compression: 1, body: &body, ..Default::default() };
            assert_eq!(psd.decode().unwrap(), [255, 0, 0, 128, 255, 0, 0, 255, 255, 255, 255, 0]);
        }
    }

    #[test]
    fn extra_channel_is_alpha_only_when_the_file_says_so() {
        let mt16 = [&[0; 8][..], b"8BIMPatt", &[0, 0, 0, 1, 9, 0, 0, 0], b"8BIMMt16", &[0; 4]].concat();
        let body = [0x80, 0x80, 0, 0];
        let psd = |layers| Psd { channels: 2, size: (1, 1), depth: 16, mode: GRAYSCALE, layers, body: &body, ..Default::default() }.decode().unwrap();
        assert_eq!(psd(&[]), [128, 128, 128, 255]);
        assert_eq!(psd(&[0, 0, 0, 2, 0, 1]), [128, 128, 128, 255]);
        assert_eq!(psd(&mt16), [128, 128, 128, 0]);
    }

    #[test]
    fn color_modes_become_rgb() {
        let one = |mode, depth, body: &[u8]| Psd { channels: body.len() as u16, size: (1, 1), depth, mode, body, ..Default::default() }.decode();
        assert_eq!(one(CMYK, 8, &[0, 255, 255, 255]).unwrap(), [0, 255, 255, 255]);
        assert_eq!(one(CMYK, 8, &[255, 255, 255, 0]).unwrap(), [0, 0, 0, 255]);
        assert_eq!(one(MULTICHANNEL, 8, &[1, 2, 3]).unwrap(), [1, 2, 3, 255]);
        assert_eq!(one(DUOTONE, 8, &[7]).unwrap(), [7, 7, 7, 255]);
        assert_eq!(one(LAB, 8, &[255, 128, 128]).unwrap(), [255, 255, 255, 255]);
        assert_eq!(one(LAB, 8, &[0, 128, 128]).unwrap(), [0, 0, 0, 255]);
        assert!(one(5, 8, &[0]).is_err());
        assert!(one(RGB, 8, &[0, 0]).is_err());
        let bitmap = Psd { channels: 1, size: (9, 1), depth: 1, mode: BITMAP, body: &[0x80, 0x80], ..Default::default() }.decode().unwrap();
        let gray: Vec<u8> = bitmap.chunks_exact(4).map(|p| p[0]).collect();
        assert_eq!(gray, [0, 255, 255, 255, 255, 255, 255, 255, 0]);
    }

    #[test]
    fn indexed_colors_use_the_palette_and_its_clear_entry() {
        let mut palette = vec![0; 768];
        (palette[1], palette[257], palette[513]) = (10, 20, 30);
        let psd = Psd { channels: 1, size: (2, 1), depth: 8, mode: INDEXED, palette: &palette, resources: &[(1000, &[1]), (1047, &[0, 2])], body: &[1, 2], ..Default::default() };
        assert_eq!(psd.decode().unwrap(), [10, 20, 30, 255, 0, 0, 0, 0]);
    }

    #[test]
    fn zip_rows_are_unpredicted_for_every_depth() {
        let gray = |depth, compression, raw: &[u8]| {
            let body = zlib(raw);
            let rgba = Psd { channels: 1, size: (2, 1), depth, mode: GRAYSCALE, compression, body: &body, ..Default::default() }.decode().unwrap();
            [rgba[0], rgba[4]]
        };
        assert_eq!(gray(8, 2, &[200, 100]), [200, 100]);
        assert_eq!(gray(8, 3, &[200, 156]), [200, 100]);
        assert_eq!(gray(16, 3, &[0xff, 0xff, 0, 1]), [255, 0]);
        let planar = [0x3f, 0x3e, 0x80, 0x80, 0, 0, 0, 0];
        let deltas: Vec<u8> = (0..8).map(|i| if i == 0 { planar[0] } else { u8::wrapping_sub(planar[i], planar[i - 1]) }).collect();
        assert_eq!(gray(32, 3, &deltas), [255, 137]);
    }

    #[test]
    fn unusable_files_are_errors() {
        let base = Psd { channels: 3, size: (1, 1), depth: 8, mode: RGB, body: &[1, 2, 3], ..Default::default() };
        assert!(Psd { resources: &[(1057, &[0, 0, 0, 1, 1])], ..base }.decode().is_ok());
        assert!(Psd { resources: &[(1057, &[0, 0, 0, 1, 0])], ..base }.decode().unwrap_err().contains("no merged image"));
        assert!(Psd { body: &[1, 2], ..base }.decode().is_err());
        assert!(Psd { size: (0, 1), ..base }.decode().is_err());
        assert!(Psd { size: (300_000, 300_000), ..base }.decode().is_err());
        assert!(decode(b"8BPS").is_err());
    }
}

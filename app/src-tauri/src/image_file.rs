use image::{ImageFormat, RgbaImage};
use std::io::Read;
use std::path::Path;
use tauri::ipc::Response;
use tauri::AppHandle;

use crate::error::CommandError;
use crate::run_blocking;
use crate::storage::ensure_readable;

type BlockDecoder = fn(&[u8], usize, usize, &mut [u32]) -> Result<(), &'static str>;

fn bc6_unsigned(data: &[u8], w: usize, h: usize, out: &mut [u32]) -> Result<(), &'static str> {
    unityfs::decode_bc6h(data, w, h, out, false).then_some(()).ok_or("bc6h data too short")
}

fn bc6_signed(data: &[u8], w: usize, h: usize, out: &mut [u32]) -> Result<(), &'static str> {
    unityfs::decode_bc6h(data, w, h, out, true).then_some(()).ok_or("bc6h data too short")
}

enum DdsFormat {
    Block(BlockDecoder, usize),
    Rgba8 { bgr: bool, opaque: bool },
    Gray { alpha: bool },
    Masks { bits: u32, masks: [u32; 4] },
}

fn u32_at(data: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(data.get(offset..offset + 4)?.try_into().ok()?))
}

fn dxgi_format(code: u32) -> Option<DdsFormat> {
    Some(match code {
        70..=72 => DdsFormat::Block(texture2ddecoder::decode_bc1a, 8),
        73..=75 => DdsFormat::Block(texture2ddecoder::decode_bc2, 16),
        76..=78 => DdsFormat::Block(texture2ddecoder::decode_bc3, 16),
        79..=81 => DdsFormat::Block(texture2ddecoder::decode_bc4, 8),
        82..=84 => DdsFormat::Block(texture2ddecoder::decode_bc5, 16),
        94 | 95 => DdsFormat::Block(bc6_unsigned, 16),
        96 => DdsFormat::Block(bc6_signed, 16),
        97..=99 => DdsFormat::Block(texture2ddecoder::decode_bc7, 16),
        27..=29 => DdsFormat::Rgba8 { bgr: false, opaque: false },
        87 | 90 | 91 => DdsFormat::Rgba8 { bgr: true, opaque: false },
        88 | 92 | 93 => DdsFormat::Rgba8 { bgr: true, opaque: true },
        60..=64 => DdsFormat::Gray { alpha: false },
        65 => DdsFormat::Gray { alpha: true },
        _ => return None,
    })
}

pub(crate) fn is_srgb_dds(path: &Path) -> bool {
    let mut header = [0; 148];
    let is_read = std::fs::File::open(path).and_then(|mut file| file.read_exact(&mut header)).is_ok();
    is_read && &header[..4] == b"DDS " && &header[84..88] == b"DX10" && matches!(u32_at(&header, 128), Some(29 | 72 | 75 | 78 | 91 | 93 | 99))
}

fn legacy_format(data: &[u8]) -> Option<DdsFormat> {
    let flags = u32_at(data, 80)?;
    if flags & 4 != 0 {
        return Some(match &data[84..88] {
            b"DXT1" => DdsFormat::Block(texture2ddecoder::decode_bc1a, 8),
            b"DXT2" | b"DXT3" => DdsFormat::Block(texture2ddecoder::decode_bc2, 16),
            b"DXT4" | b"DXT5" => DdsFormat::Block(texture2ddecoder::decode_bc3, 16),
            b"ATI1" | b"BC4U" | b"BC4S" => DdsFormat::Block(texture2ddecoder::decode_bc4, 8),
            b"ATI2" | b"BC5U" | b"BC5S" => DdsFormat::Block(texture2ddecoder::decode_bc5, 16),
            _ => return None,
        });
    }
    let bits = u32_at(data, 88)?;
    let mut masks = [u32_at(data, 92)?, u32_at(data, 96)?, u32_at(data, 100)?, u32_at(data, 104)?];
    if flags & 3 == 0 {
        masks[3] = 0;
    }
    if flags & 0x2_0000 != 0 {
        masks[1] = masks[0];
        masks[2] = masks[0];
    }
    matches!(bits, 8 | 16 | 24 | 32).then_some(DdsFormat::Masks { bits, masks })
}

fn mask_value(pixel: u32, mask: u32) -> Option<u8> {
    if mask == 0 {
        return None;
    }
    let max = mask >> mask.trailing_zeros();
    Some((((pixel & mask) >> mask.trailing_zeros()) as u64 * 255 / max as u64) as u8)
}

fn decode_dds(data: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if data.get(..4)? != b"DDS " {
        return None;
    }
    let height = u32_at(data, 12)? as usize;
    let width = u32_at(data, 16)? as usize;
    let dx10 = data.get(84..88)? == b"DX10";
    let format = if dx10 { dxgi_format(u32_at(data, 128)?)? } else { legacy_format(data)? };
    let body = data.get(if dx10 { 148 } else { 128 }..)?;
    let pixels = width.checked_mul(height)?;
    let rgba_len = pixels.checked_mul(4)?;
    let mut rgba = Vec::new();
    match format {
        DdsFormat::Block(decode, block_size) => {
            let aligned_w = width.checked_add(3)? / 4 * 4;
            let aligned_h = height.checked_add(3)? / 4 * 4;
            let blocks = (aligned_w / 4).checked_mul(aligned_h / 4)?;
            let need = blocks.checked_mul(block_size)?;
            let src = body.get(..need)?;
            let out_len = aligned_w.checked_mul(aligned_h)?;
            rgba.try_reserve_exact(rgba_len).ok()?;
            let mut out = vec![0u32; out_len];
            decode(src, aligned_w, aligned_h, &mut out).ok()?;
            for y in 0..height {
                for p in &out[y * aligned_w..y * aligned_w + width] {
                    let b = p.to_le_bytes();
                    rgba.extend_from_slice(&[b[2], b[1], b[0], b[3]]);
                }
            }
        }
        DdsFormat::Rgba8 { bgr, opaque } => {
            let src = body.get(..rgba_len)?;
            rgba.try_reserve_exact(rgba_len).ok()?;
            for px in src.chunks_exact(4) {
                let (r, b) = if bgr { (px[2], px[0]) } else { (px[0], px[2]) };
                rgba.extend_from_slice(&[r, px[1], b, if opaque { 255 } else { px[3] }]);
            }
        }
        DdsFormat::Gray { alpha } => {
            let src = body.get(..pixels)?;
            rgba.try_reserve_exact(rgba_len).ok()?;
            for &v in src {
                rgba.extend_from_slice(&if alpha { [255, 255, 255, v] } else { [v, v, v, 255] });
            }
        }
        DdsFormat::Masks { bits, masks } => {
            let step = bits as usize / 8;
            for px in body.get(..pixels * step)?.chunks_exact(step) {
                let mut word = [0u8; 4];
                word[..step].copy_from_slice(px);
                let pixel = u32::from_le_bytes(word);
                let [r, g, b, a] = masks.map(|m| mask_value(pixel, m));
                rgba.extend_from_slice(&[r.unwrap_or(0), g.unwrap_or(0), b.unwrap_or(0), a.unwrap_or(255)]);
                if r.is_none() && g.is_none() && b.is_none() {
                    let n = rgba.len();
                    rgba[n - 4..n - 1].fill(255);
                }
            }
        }
    }
    Some((width as u32, height as u32, rgba))
}

fn decode_file(path: &Path) -> Result<(u32, u32, Vec<u8>), String> {
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let format = match ext.as_str() {
        "dds" => return decode_dds(&data).ok_or_else(|| "unsupported DDS format".to_string()),
        "psd" | "psb" => return crate::psd::decode(&data).map_err(str::to_string),
        "png" => ImageFormat::Png,
        "jpg" | "jpeg" => ImageFormat::Jpeg,
        "bmp" => ImageFormat::Bmp,
        "tga" => ImageFormat::Tga,
        "tif" | "tiff" => ImageFormat::Tiff,
        _ => return Err(format!("unsupported image: {ext}")),
    };
    let image = image::load_from_memory_with_format(&data, format).map_err(|e| e.to_string())?.to_rgba8();
    Ok((image.width(), image.height(), image.into_raw()))
}

fn shrink((width, height, rgba): (u32, u32, Vec<u8>), max_size: u32) -> (u32, u32, Vec<u8>) {
    let longest = width.max(height);
    if max_size == 0 || longest <= max_size {
        return (width, height, rgba);
    }
    let scaled = |side: u32| ((side as u64 * max_size as u64 / longest as u64) as u32).max(1);
    let Some(image) = RgbaImage::from_raw(width, height, rgba) else { return (0, 0, Vec::new()) };
    let small = image::imageops::thumbnail(&image, scaled(width), scaled(height));
    (small.width(), small.height(), small.into_raw())
}

#[tauri::command]
pub async fn image_decode(app: AppHandle, path: String, max_size: Option<u32>) -> Result<Response, CommandError> {
    run_blocking(move || {
        ensure_readable(&app, &path)?;
        let (width, height, rgba) = shrink(decode_file(Path::new(&path))?, max_size.unwrap_or(0));
        let mut out = Vec::with_capacity(8 + rgba.len());
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&rgba);
        Ok(Response::new(out))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::shrink;

    #[test]
    fn shrink_keeps_the_ratio_and_small_images() {
        let image = (8, 4, [0u8, 100].repeat(64));
        assert_eq!(shrink(image.clone(), 0), image);
        assert_eq!(shrink(image.clone(), 8), image);
        let (width, height, rgba) = shrink(image, 2);
        assert_eq!((width, height), (2, 1));
        assert_eq!(rgba, [0, 100, 0, 100, 0, 100, 0, 100]);
        assert_eq!(shrink((8, 1, vec![9; 32]), 2).1, 1);
    }
}

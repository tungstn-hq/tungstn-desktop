//! Lossless BMP compaction. File gaps/trailers and reserved fields are removed;
//! palette, bitfields, scanlines, orientation and embedded ICC remain intact.
use super::*;

const PROFILE_LINKED: u32 = 0x4c49_4e4b;
const PROFILE_EMBEDDED: u32 = 0x4d42_4544;

pub(super) fn inspect(input: &[u8]) -> Result<Container> {
    if !input.starts_with(b"BM") || input.len() < 26 {
        return Err(Error::Invalid);
    }
    let declared = u32_at(input, 2)? as usize;
    let pixels_at = u32_at(input, 10)? as usize;
    let size = u32_at(input, 14)? as usize;
    if !matches!(size, 12 | 40 | 52 | 56 | 108 | 124) {
        return Err(Error::Unsupported);
    }
    let dib = input.get(14..14 + size).ok_or(Error::Invalid)?;
    let (width, height, bits, compression, used, stride, image_size) = if size == 12 {
        if u16_at(dib, 8)? != 1 {
            return Err(Error::Invalid);
        }
        let width = u16_at(dib, 4)? as u32;
        let height = u16_at(dib, 6)? as u32;
        let bits = u16_at(dib, 10)?;
        (width, height, bits, 0, 0, 3, 0)
    } else {
        let width = u32_at(dib, 4)? as i32;
        let height = u32_at(dib, 8)? as i32;
        let compression = u32_at(dib, 16)?;
        if width <= 0 || height == 0 || height == i32::MIN || u16_at(dib, 12)? != 1 {
            return Err(Error::Invalid);
        }
        if height < 0 && !matches!(compression, 0 | 3) {
            return Err(Error::Unsupported);
        }
        (
            width as u32,
            height.unsigned_abs(),
            u16_at(dib, 14)?,
            compression,
            u32_at(dib, 32)? as usize,
            4,
            u32_at(dib, 20)? as usize,
        )
    };
    if width == 0 || height == 0 || !matches!(bits, 1 | 4 | 8 | 16 | 24 | 32) {
        return Err(Error::Unsupported);
    }
    if size == 12 && !matches!(bits, 1 | 4 | 8 | 24) {
        return Err(Error::Unsupported);
    }
    if !matches!((compression, bits), (0, _) | (1, 8) | (2, 4) | (3, 16 | 32)) {
        return Err(Error::Unsupported);
    }
    let palette_entries = if bits <= 8 {
        let max = 1 << bits;
        if used > max {
            return Err(Error::Invalid);
        }
        if used == 0 { max } else { used }
    } else {
        used
    };
    if palette_entries > 256 {
        return Err(Error::Unsupported);
    }
    let masks = if compression == 3 && size == 40 {
        12
    } else {
        0
    };
    let palette_at = 14 + size + masks;
    let prefix_end = palette_at + palette_entries * stride;
    let mut header = input.get(..prefix_end).ok_or(Error::Invalid)?.to_vec();
    if pixels_at < prefix_end || pixels_at > input.len() || declared > input.len() {
        return Err(Error::Invalid);
    }
    if compression == 3 {
        let at = 14 + 40;
        let count = if size >= 56 { 4 } else { 3 };
        let mut used = 0_u32;
        for i in 0..count {
            let mask = u32_at(input, at + i * 4)?;
            if mask == 0 {
                if i < 3 {
                    return Err(Error::Invalid);
                }
                continue;
            }
            let normalized = mask >> mask.trailing_zeros();
            if mask & used != 0
                || (bits < 32 && mask >> bits != 0)
                || normalized & normalized.wrapping_add(1) != 0
            {
                return Err(Error::Invalid);
            }
            used |= mask;
        }
    }
    let pixel_len = if matches!(compression, 1 | 2) {
        if image_size == 0 {
            return Err(Error::Invalid);
        }
        image_size
    } else {
        let row = (u64::from(width) * u64::from(bits)).div_ceil(32) * 4;
        let length = row.checked_mul(u64::from(height)).ok_or(Error::TooLarge)?;
        if length > crate::MAX_IMAGE_BYTES as u64 {
            return Err(Error::TooLarge);
        }
        if image_size != 0 && image_size != length as usize {
            return Err(Error::Invalid);
        }
        length as usize
    };
    let pixel_end = pixels_at.checked_add(pixel_len).ok_or(Error::Invalid)?;
    let pixels = input.get(pixels_at..pixel_end).ok_or(Error::Invalid)?;
    if declared < pixel_end {
        return Err(Error::Invalid);
    }
    if matches!(compression, 1 | 2) {
        // RLE absolute runs are word-aligned. Moving an odd-offset stream can
        // change how decoders consume its padding; that layout is unqualified.
        if !pixels_at.is_multiple_of(2) {
            return Err(Error::Unsupported);
        }
        validate_rle(pixels, width, height, bits, palette_entries)?;
    } else if bits <= 8 && palette_entries < 1 << bits {
        let row_bytes = (width as usize * bits as usize).div_ceil(32) * 4;
        for row in pixels.chunks_exact(row_bytes) {
            for x in 0..width as usize {
                let bit = x * bits as usize;
                let index =
                    (row[bit / 8] >> (8 - bits as usize - bit % 8)) & ((1_u16 << bits) - 1) as u8;
                if index as usize >= palette_entries {
                    return Err(Error::Invalid);
                }
            }
        }
    }
    let mut report = crate::MetadataRemoval::default();
    let mut profile_range = None;
    let mut profile = &[][..];
    if size >= 108 {
        let color = u32_at(dib, 56)?;
        if color == PROFILE_LINKED {
            return Err(Error::Unsupported);
        }
        if !matches!(color, 0 | 0x7352_4742 | 0x5769_6e20 | PROFILE_EMBEDDED) {
            return Err(Error::Unsupported);
        }
        if color == PROFILE_EMBEDDED {
            if size != 124 {
                return Err(Error::Invalid);
            }
            let start = 14_usize
                .checked_add(u32_at(dib, 112)? as usize)
                .ok_or(Error::Invalid)?;
            let length = u32_at(dib, 116)? as usize;
            let end = start.checked_add(length).ok_or(Error::Invalid)?;
            if start < prefix_end
                || (start < pixel_end && end > pixels_at)
                || end > declared
                || length > 4 * 1024 * 1024
            {
                return Err(Error::Invalid);
            }
            profile = input.get(start..end).ok_or(Error::Invalid)?;
            if profile.len() < 128
                || profile.get(36..40) != Some(b"acsp")
                || u32::from_be_bytes(profile[..4].try_into().map_err(|_| Error::Invalid)?) as usize
                    != length
            {
                return Err(Error::Invalid);
            }
            profile_range = Some(start..end);
            report.retain_binary("BMP.ICC_PROFILE", profile);
        }
        report.retain_binary("BMP.ColorSpace", &dib[56..108]);
        if size == 124 {
            report.retain_binary("BMP.RenderingIntent", &dib[108..112]);
            removed(&mut report, "BMP.Reserved", &dib[120..124]);
            if color != PROFILE_EMBEDDED {
                removed(&mut report, "BMP.UnusedProfileReference", &dib[112..120]);
            }
            header[14 + 112..14 + 124].fill(0);
        }
    }
    removed(&mut report, "BMP.FileReserved", &input[6..10]);
    header[6..10].fill(0);
    if stride == 4 {
        let reserved: Vec<_> = header[palette_at..]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|v| v[3])
            .collect();
        removed(&mut report, "BMP.PaletteReserved", &reserved);
        for entry in header[palette_at..].as_chunks_mut::<4>().0 {
            entry[3] = 0;
        }
    }
    if size >= 40 {
        report.retain_binary("BMP.Resolution", &dib[24..32]);
    }
    for gap in [prefix_end..pixels_at, pixel_end..input.len()] {
        if let Some(profile) = &profile_range
            && profile.start >= gap.start
            && profile.end <= gap.end
        {
            removed(
                &mut report,
                "BMP.UnreferencedData",
                &input[gap.start..profile.start],
            );
            removed(
                &mut report,
                "BMP.UnreferencedData",
                &input[profile.end..gap.end],
            );
            continue;
        }
        removed(&mut report, "BMP.UnreferencedData", &input[gap]);
    }
    // Compare rendering fields independently of their physical locations.
    let mut rendering = Sha256::new();
    rendering.update(&header[14..]);
    rendering.update(pixels);
    rendering.update(profile);
    let new_pixels_at = header.len();
    header[10..14].copy_from_slice(&(new_pixels_at as u32).to_le_bytes());
    header.extend(pixels);
    if !profile.is_empty() {
        let location = (header.len() - 14) as u32;
        header[14 + 112..14 + 116].copy_from_slice(&location.to_le_bytes());
        header[14 + 116..14 + 120].copy_from_slice(&(profile.len() as u32).to_le_bytes());
        header.extend(profile);
    }
    let length = header.len() as u32;
    header[2..6].copy_from_slice(&length.to_le_bytes());
    Ok(finish(header, rendering, None, report))
}

fn removed(report: &mut crate::MetadataRemoval, key: &str, bytes: &[u8]) {
    if bytes.iter().any(|b| *b != 0) {
        report.binary(key, bytes);
    }
}

fn u16_at(bytes: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(
        bytes
            .get(at..at + 2)
            .ok_or(Error::Invalid)?
            .try_into()
            .map_err(|_| Error::Invalid)?,
    ))
}
fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(
        bytes
            .get(at..at + 4)
            .ok_or(Error::Invalid)?
            .try_into()
            .map_err(|_| Error::Invalid)?,
    ))
}

fn validate_rle(bytes: &[u8], width: u32, height: u32, bits: u16, colors: usize) -> Result<()> {
    let (mut at, mut x, mut y) = (0, 0_u32, 0_u32);
    while at < bytes.len() {
        let pair = bytes.get(at..at + 2).ok_or(Error::Invalid)?;
        at += 2;
        if pair[0] == 0 {
            match pair[1] {
                0 => {
                    x = 0;
                    y = y.checked_add(1).ok_or(Error::Invalid)?;
                    if y > height {
                        return Err(Error::Invalid);
                    }
                }
                1 => {
                    return if at == bytes.len() {
                        Ok(())
                    } else {
                        Err(Error::Unsupported)
                    };
                }
                2 => {
                    let delta = bytes.get(at..at + 2).ok_or(Error::Invalid)?;
                    at += 2;
                    x = x.checked_add(u32::from(delta[0])).ok_or(Error::Invalid)?;
                    y = y.checked_add(u32::from(delta[1])).ok_or(Error::Invalid)?;
                    if x > width || y >= height {
                        return Err(Error::Invalid);
                    }
                }
                count => {
                    let length = if bits == 8 {
                        count as usize
                    } else {
                        (count as usize).div_ceil(2)
                    };
                    let data = bytes.get(at..at + length).ok_or(Error::Invalid)?;
                    for i in 0..count as usize {
                        let value = if bits == 8 {
                            data[i]
                        } else if i % 2 == 0 {
                            data[i / 2] >> 4
                        } else {
                            data[i / 2] & 15
                        };
                        if value as usize >= colors {
                            return Err(Error::Invalid);
                        }
                    }
                    at = at
                        .checked_add(length + (length & 1))
                        .filter(|v| *v <= bytes.len())
                        .ok_or(Error::Invalid)?;
                    x = x.checked_add(u32::from(count)).ok_or(Error::Invalid)?;
                    if x > width || y >= height {
                        return Err(Error::Invalid);
                    }
                }
            }
        } else {
            if (bits == 8 && pair[1] as usize >= colors)
                || (bits == 4
                    && ((pair[1] >> 4) as usize >= colors
                        || (pair[0] > 1 && (pair[1] & 15) as usize >= colors)))
            {
                return Err(Error::Invalid);
            }
            x = x.checked_add(u32::from(pair[0])).ok_or(Error::Invalid)?;
            if x > width || y >= height {
                return Err(Error::Invalid);
            }
        }
    }
    Err(Error::Invalid)
}

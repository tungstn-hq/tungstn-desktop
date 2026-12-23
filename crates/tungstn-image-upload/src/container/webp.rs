use super::*;

pub(super) fn inspect(input: &[u8], clean: bool) -> Result<Container> {
    if input.len() < 12 || &input[..4] != b"RIFF" || &input[8..12] != b"WEBP" {
        return Err(Error::Invalid);
    }
    let declared = u32::from_le_bytes(input[4..8].try_into().map_err(|_| Error::Invalid)?) as usize;
    if declared.checked_add(8) != Some(input.len()) {
        return Err(Error::Invalid);
    }
    let mut output = input[..12].to_vec();
    let mut rendering = Sha256::new();
    let mut exif = None;
    let mut metadata_removal = crate::MetadataRemoval::default();
    let mut at = 12;
    let mut pictures = 0;
    let mut has_vp8x = false;
    let mut animated = false;
    let mut animation_header = false;
    let mut seen = std::collections::HashSet::new();
    while at < input.len() {
        let header = input.get(at..at + 8).ok_or(Error::Invalid)?;
        let kind = &header[..4];
        let len = u32::from_le_bytes(header[4..8].try_into().map_err(|_| Error::Invalid)?) as usize;
        let end = at
            .checked_add(8)
            .and_then(|n| n.checked_add(len + (len & 1)))
            .filter(|n| *n <= input.len())
            .ok_or(Error::Invalid)?;
        let data = &input[at + 8..at + 8 + len];
        if kind != b"ANMF" && !seen.insert(kind.to_vec()) {
            return Err(Error::Invalid);
        }
        match kind {
            b"VP8X" => {
                if at != 12 || len != 10 || data[0] & 0xc1 != 0 || data[1..4] != [0; 3] {
                    return Err(Error::Invalid);
                }
                has_vp8x = true;
                animated = data[0] & 2 != 0;
                let mut display = data.to_vec();
                display[0] &= !0x0c; // Only EXIF/XMP presence flags may change.
                rendering.update(kind);
                rendering.update(&display);
            }
            b"EXIF" => set_exif(&mut exif, data.strip_prefix(b"Exif\0\0").unwrap_or(data))?,
            b"XMP " => {}
            b"C2PA" => {
                if !clean {
                    metadata_removal.binary("WebP.C2PA (Content Credentials)", data);
                }
            }
            b"VP8 " | b"VP8L" => {
                if animated || len == 0 {
                    return Err(Error::Invalid);
                }
                if !has_vp8x {
                    // RFC 9649 simple WebP contains only a single VP8/VP8L chunk.
                    // Exiv2 upgrades simple WebP to extended format by prepending a
                    // canonical VP8X header derived from the bitstream header.
                    if at != 12 || end != input.len() {
                        return Err(Error::Invalid);
                    }
                    let display = simple_vp8x(kind, data)?;
                    rendering.update(b"VP8X");
                    rendering.update(display);
                }
                pictures += 1;
                rendering.update(header);
                rendering.update(data);
            }
            b"ANMF" => {
                if !animated || !animation_header || len < 24 {
                    return Err(Error::Invalid);
                }
                validate_frame(&data[16..])?;
                pictures += 1;
                rendering.update(header);
                rendering.update(data);
            }
            b"ANIM" => {
                if !animated || len != 6 {
                    return Err(Error::Invalid);
                }
                animation_header = true;
                rendering.update(header);
                rendering.update(data);
            }
            b"ICCP" | b"ALPH" => {
                if !clean && kind == b"ICCP" {
                    metadata_removal.retain_binary("WebP.ICC_PROFILE", data);
                }
                rendering.update(header);
                rendering.update(data);
            }
            _ => return Err(Error::Unsupported),
        }
        if !matches!(kind, b"XMP " | b"C2PA") || !clean {
            output.extend_from_slice(&input[at..at + 8 + len]);
            if len & 1 != 0 {
                output.push(0);
            }
        }
        at = end;
    }
    if pictures == 0 || (!animated && pictures != 1) {
        return Err(Error::Invalid);
    }
    if clean && output.get(12..16) == Some(b"VP8X") {
        output[20] &= !0x0c;
        if exif.is_some() {
            output[20] |= 8;
        }
    }
    let size = u32::try_from(output.len() - 8).map_err(|_| Error::Invalid)?;
    output[4..8].copy_from_slice(&size.to_le_bytes());
    Ok(finish(output, rendering, exif, metadata_removal))
}

fn simple_vp8x(kind: &[u8], data: &[u8]) -> Result<[u8; 10]> {
    let (flags, width_minus_1, height_minus_1) = if kind == b"VP8 " {
        if data.len() < 10 || data[0] & 1 != 0 || data[3..6] != [0x9d, 0x01, 0x2a] {
            return Err(Error::Invalid);
        }
        let width = u32::from(u16::from_le_bytes([data[6], data[7]]) & 0x3fff);
        let height = u32::from(u16::from_le_bytes([data[8], data[9]]) & 0x3fff);
        if width == 0 || height == 0 {
            return Err(Error::Invalid);
        }
        (0_u8, width - 1, height - 1)
    } else {
        if data.len() < 5 || data[0] != 0x2f {
            return Err(Error::Invalid);
        }
        let bits = u32::from_le_bytes(data[1..5].try_into().map_err(|_| Error::Invalid)?);
        if bits >> 29 != 0 {
            return Err(Error::Invalid);
        }
        let flags = if (bits >> 28) & 1 != 0 { 0x10 } else { 0 };
        (flags, bits & 0x3fff, (bits >> 14) & 0x3fff)
    };
    let width = width_minus_1.to_le_bytes();
    let height = height_minus_1.to_le_bytes();
    Ok([
        flags, 0, 0, 0, width[0], width[1], width[2], height[0], height[1], height[2],
    ])
}

fn validate_frame(mut bytes: &[u8]) -> Result<()> {
    let mut picture = false;
    while !bytes.is_empty() {
        let header = bytes.get(..8).ok_or(Error::Invalid)?;
        let len = u32::from_le_bytes(header[4..8].try_into().map_err(|_| Error::Invalid)?) as usize;
        match &header[..4] {
            b"VP8 " | b"VP8L" if !picture && len > 0 => picture = true,
            b"ALPH" if !picture => {}
            _ => return Err(Error::Unsupported),
        }
        bytes = bytes.get(8 + len + (len & 1)..).ok_or(Error::Invalid)?;
    }
    if picture { Ok(()) } else { Err(Error::Invalid) }
}

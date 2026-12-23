use super::*;
use std::io::Read;

pub(super) fn inspect(input: &[u8], clean: bool) -> Result<Container> {
    if !input.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(Error::Invalid);
    }
    let mut output = input[..8].to_vec();
    let mut rendering = Sha256::new();
    let mut exif = None;
    let mut metadata_removal = crate::MetadataRemoval::default();
    let mut at = 8;
    let mut image_data = false;
    let mut height = 0;
    let mut interlaced = false;
    let mut decoding_hint = None;
    let mut animation = None;
    let mut frames = 0;
    let mut sequence = 0;
    let mut seen = std::collections::HashSet::new();
    let mut profile_bytes = None;
    let mut display_chunks = super::png_display::DisplayChunks::default();
    while at < input.len() {
        let header = input.get(at..at + 8).ok_or(Error::Invalid)?;
        let len = u32::from_be_bytes(header[..4].try_into().map_err(|_| Error::Invalid)?) as usize;
        let end = at
            .checked_add(12)
            .and_then(|n| n.checked_add(len))
            .filter(|n| *n <= input.len())
            .ok_or(Error::Invalid)?;
        let kind = &header[4..8];
        let data = &input[at + 8..end - 4];
        let crc = u32::from_be_bytes(input[end - 4..end].try_into().map_err(|_| Error::Invalid)?);
        if crc32fast::hash(&input[at + 4..end - 4]) != crc {
            return Err(Error::Invalid);
        }
        if at == 8 && kind != b"IHDR" {
            return Err(Error::Invalid);
        }
        // C2PA Content Credentials are ancillary provenance, not image data.
        // Remove the whole opaque manifest, including assertions and signatures.
        let metadata = matches!(kind, b"tEXt" | b"iTXt" | b"zTXt" | b"tIME" | b"caBX");
        if metadata && !clean {
            if kind == b"caBX" {
                metadata_removal.binary("PNG.caBX (C2PA Content Credentials)", data);
            } else {
                super::png_report::record(kind, data, &mut metadata_removal);
            }
        }
        if !metadata
            && !matches!(kind, b"IDAT" | b"fdAT" | b"fcTL" | b"sPLT")
            && !seen.insert(kind.to_vec())
        {
            return Err(Error::Invalid);
        }
        match kind {
            b"IHDR" => {
                if len != 13
                    || data[..4] == [0; 4]
                    || data[4..8] == [0; 4]
                    || data[10] != 0
                    || data[11] != 0
                    || data[12] > 1
                {
                    return Err(Error::Invalid);
                }
                if !matches!(
                    (data[9], data[8]),
                    (0, 1 | 2 | 4 | 8 | 16) | (2 | 4 | 6, 8 | 16) | (3, 1 | 2 | 4 | 8)
                ) {
                    return Err(Error::Invalid);
                }
                height = u32::from_be_bytes(data[4..8].try_into().map_err(|_| Error::Invalid)?);
                interlaced = data[12] != 0;
            }
            b"iDOT" => {
                if image_data || interlaced {
                    return Err(Error::Invalid);
                }
                decoding_hint = Some(super::png_idot::Hint::new(data, at, output.len(), height)?);
            }
            b"IDAT" => {
                if let Some(hint) = &mut decoding_hint {
                    hint.image_data(at, output.len(), len);
                }
                image_data = true;
            }
            b"IEND" => {
                display_chunks.finish()?;
                if len != 0
                    || end != input.len()
                    || !image_data
                    || animation.is_some_and(|n| n != frames)
                {
                    return Err(Error::Invalid);
                }
                output.extend_from_slice(&input[at..end]);
                rendering.update(&input[at..end]);
                if let Some(profile) = profile_bytes {
                    rendering.update(b"iCCP");
                    rendering.update(profile);
                }
                let hint_range = decoding_hint
                    .map(|hint| hint.finish(&mut output, clean))
                    .transpose()?
                    .flatten();
                let mut result = finish(output, rendering, exif, metadata_removal);
                result.png_decoding_hint = hint_range;
                return Ok(result);
            }
            b"eXIf" => set_exif(&mut exif, data)?,
            b"acTL" => {
                if len != 8 || image_data {
                    return Err(Error::Invalid);
                }
                let n = u32::from_be_bytes(data[..4].try_into().map_err(|_| Error::Invalid)?);
                if n == 0 {
                    return Err(Error::Invalid);
                }
                animation = Some(n);
            }
            b"fcTL" | b"fdAT" => {
                if animation.is_none() || (kind == b"fcTL" && len != 26) || len < 4 {
                    return Err(Error::Invalid);
                }
                let n = u32::from_be_bytes(data[..4].try_into().map_err(|_| Error::Invalid)?);
                if n != sequence {
                    return Err(Error::Invalid);
                }
                sequence += 1;
                if kind == b"fcTL" {
                    frames += 1;
                }
            }
            b"PLTE" | b"cICP" | b"mDCV" | b"cLLI" | b"hIST" | b"sPLT" => {
                display_chunks.inspect(kind, data, image_data)?;
            }
            b"tRNS" | b"iCCP" | b"sRGB" | b"gAMA" | b"cHRM" | b"sBIT" | b"bKGD" | b"pHYs" => {}
            _ if metadata => {}
            _ => return Err(Error::Unsupported),
        }
        if !metadata || !clean {
            output.extend_from_slice(&input[at..end]);
        }
        if kind == b"iCCP" {
            // Exiv2 recompresses profiles losslessly. Compare the actual source
            // profile, not its zlib header or compression level.
            let name_end = data.iter().position(|b| *b == 0).ok_or(Error::Invalid)?;
            if name_end == 0 || name_end > 79 || data.get(name_end + 1) != Some(&0) {
                return Err(Error::Invalid);
            }
            let mut profile = Vec::new();
            flate2::read::ZlibDecoder::new(&data[name_end + 2..])
                .take(4 * 1024 * 1024 + 1)
                .read_to_end(&mut profile)
                .map_err(|_| Error::Invalid)?;
            if profile.len() > 4 * 1024 * 1024 {
                return Err(Error::TooLarge);
            }
            if !clean {
                metadata_removal.retain_binary("PNG.ICC_PROFILE", &profile);
            }
            profile_bytes = Some(profile);
        } else if !metadata && !matches!(kind, b"eXIf" | b"iDOT") {
            rendering.update(&input[at..end]);
            if !clean
                && matches!(
                    kind,
                    b"sRGB"
                        | b"gAMA"
                        | b"cHRM"
                        | b"sBIT"
                        | b"bKGD"
                        | b"pHYs"
                        | b"cICP"
                        | b"mDCV"
                        | b"cLLI"
                        | b"hIST"
                        | b"sPLT"
                )
            {
                metadata_removal.retain_binary(&format!("PNG.{}", crate::report::text(kind)), data);
            }
        }
        at = end;
    }
    Err(Error::Invalid)
}

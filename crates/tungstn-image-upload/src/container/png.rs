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
    let mut native_skip_ranges = Vec::new();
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
            if kind == b"iTXt" && is_empty_uncompressed_non_carrier_itxt(data) {
                native_skip_ranges.push(at..end);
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
                if !clean && let Some(hint) = &decoding_hint {
                    let span = hint.referenced_span();
                    if native_skip_ranges
                        .iter()
                        .any(|range| range.start >= span.start && range.end <= span.end)
                    {
                        native_skip_ranges.push(hint.source_chunk_range());
                        native_skip_ranges.sort_unstable_by_key(|range| range.start);
                    }
                }
                let hint_range = decoding_hint
                    .map(|hint| hint.finish(&mut output, clean))
                    .transpose()?
                    .flatten();
                let mut result = finish(output, rendering, exif, metadata_removal);
                result.png_decoding_hint = hint_range;
                result.native_skip_ranges = native_skip_ranges;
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

/// Exiv2 0.28.9 throws `corrupted image metadata` on spec-valid uncompressed
/// `iTXt` chunks whose text payload is empty (0 bytes), such as KDE Spectacle's
/// `subGeometryList` chunk. Skip only strictly spec-valid, non-carrier empty
/// uncompressed `iTXt` chunks when staging for Exiv2 so malformed chunks and
/// XMP/EXIF/IPTC carriers still reach Exiv2 unchanged.
fn is_empty_uncompressed_non_carrier_itxt(data: &[u8]) -> bool {
    let Some(kw_end) = data.iter().position(|b| *b == 0) else {
        return false;
    };
    let keyword = &data[..kw_end];
    if !(1..=79).contains(&keyword.len())
        || keyword.iter().any(|b| !matches!(b, 32..=126 | 161..=255))
        || keyword.first() == Some(&b' ')
        || keyword.last() == Some(&b' ')
        || keyword.windows(2).any(|pair| pair == b"  ")
    {
        return false;
    }
    if matches!(
        keyword,
        b"XML:com.adobe.xmp"
            | b"Raw profile type exif"
            | b"Raw profile type iptc"
            | b"Raw profile type xmp"
            | b"Raw profile type APP1"
    ) {
        return false;
    }
    let Some(after_kw) = data.get(kw_end + 1..) else {
        return false;
    };
    // Uncompressed (flag = 0) with compression method = 0.
    if after_kw.get(..2) != Some(&[0, 0]) {
        return false;
    }
    let Some(after_flags) = after_kw.get(2..) else {
        return false;
    };
    let Some(lang_end) = after_flags.iter().position(|b| *b == 0) else {
        return false;
    };
    let language = &after_flags[..lang_end];
    if language.iter().any(|b| !matches!(b, 0x21..=0x7e)) {
        return false;
    }
    let Some(after_lang) = after_flags.get(lang_end + 1..) else {
        return false;
    };
    let Some(trans_end) = after_lang.iter().position(|b| *b == 0) else {
        return false;
    };
    let translated = &after_lang[..trans_end];
    let Ok(translated_str) = std::str::from_utf8(translated) else {
        return false;
    };
    if translated_str.chars().any(char::is_control) {
        return false;
    }
    let text = &after_lang[trans_end + 1..];
    text.is_empty()
}

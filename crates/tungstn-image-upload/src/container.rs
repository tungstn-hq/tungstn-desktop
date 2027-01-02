use crate::{PreparationError as Error, Result};
use sha2::{Digest, Sha256};

mod bmp;
mod jpeg;
mod jpeg_c2pa;
mod jpeg_report;
mod png;
mod png_display;
mod png_idot;
mod png_report;
mod tiff;
mod webp;

#[cfg(test)]
mod extension_tests;
#[cfg(test)]
mod legacy_tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Format {
    Jpeg,
    Png,
    Webp,
    Gif,
    Bmp,
    Tiff,
}

impl Format {
    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Webp => "webp",
            Self::Gif => "gif",
            Self::Bmp => "bmp",
            Self::Tiff => "tiff",
        }
    }
    pub(crate) fn mime(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
            Self::Bmp => "image/bmp",
            Self::Tiff => "image/tiff",
        }
    }
}

pub(crate) fn detect(bytes: &[u8], declared: &str) -> Result<Option<Format>> {
    if bytes.starts_with(b"\xff\xd8") {
        return Ok(Some(Format::Jpeg));
    }
    if bytes.starts_with(b"\x89PNG") {
        return Ok(Some(Format::Png));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Ok(Some(Format::Gif));
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Ok(Some(Format::Webp));
    }
    if bytes.starts_with(b"BM") {
        return Ok(Some(Format::Bmp));
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        if bytes.get(8..12) == Some(b"CR\x02\0") {
            return Err(Error::Unsupported);
        }
        return Ok(Some(Format::Tiff));
    }
    // Recognize deferred raster/RAW containers even when MIME is misleading.
    let image_magic: &[&[u8]] = &[
        b"II+\0",
        b"MM\0+",
        b"8BPS",
        b"\xff\x0a",
        b"\0\0\0\x0cJXL ",
        b"\0\0\0\x0cjP  ",
        b"\xff\x4f\xff\x51",
        b"IIRO",
        b"MMOR",
        b"IIU\0",
        b"FUJIFILMCCD-RAW",
        b"\0MRM",
        b"FOVb",
        b"\0\0\x01\0",
        b"\0\0\x02\0",
        b"gimp xcf",
        b"v/1\x01",
        b"II\x1a\0\0\0HEAPCCDR",
        b"P1\n",
        b"P2\n",
        b"P3\n",
        b"P4\n",
        b"P5\n",
        b"P6\n",
        b"P7\n",
    ];
    if image_magic.iter().any(|magic| bytes.starts_with(magic)) {
        return Err(Error::Unsupported);
    }
    // BMFF video keeps its existing behavior; an image brand anywhere in ftyp
    // blocks HEIF/AVIF (including CR3) without interpreting image item payloads.
    if bytes.get(4..8) == Some(b"ftyp") {
        let size = u32::from_be_bytes(
            bytes
                .get(..4)
                .ok_or(Error::Invalid)?
                .try_into()
                .map_err(|_| Error::Invalid)?,
        ) as usize;
        if size < 16 || size > bytes.len() {
            return Err(Error::Invalid);
        }
        let (brands, _) = bytes[8..size].as_chunks::<4>();
        if brands.iter().any(|b| {
            matches!(
                b,
                b"avif"
                    | b"avis"
                    | b"heic"
                    | b"heix"
                    | b"hevc"
                    | b"hevx"
                    | b"heim"
                    | b"heis"
                    | b"hevm"
                    | b"hevs"
                    | b"mif1"
                    | b"msf1"
                    | b"miaf"
                    | b"avci"
                    | b"avcs"
                    | b"crx "
            )
        }) {
            return Err(Error::Unsupported);
        }
    }
    let prefix = &bytes[..bytes.len().min(4096)];
    let text = std::str::from_utf8(prefix)
        .unwrap_or("")
        .trim_start_matches('\u{feff}')
        .trim_start();
    if (text.starts_with("<svg") || text.starts_with("<?xml") || text.starts_with("<!--"))
        && text
            .as_bytes()
            .windows(4)
            .any(|w| w.eq_ignore_ascii_case(b"<svg"))
    {
        return Err(Error::Unsupported);
    }
    if declared.trim().to_ascii_lowercase().starts_with("image/") {
        return Err(Error::Unsupported);
    }
    Ok(None)
}

pub(crate) struct Container {
    pub(crate) bytes: Vec<u8>,
    pub(crate) rendering: [u8; 32],
    pub(crate) exif: Option<Vec<u8>>,
    pub(crate) metadata_removal: crate::MetadataRemoval,
    // Payload range of a validated Apple decoding hint in `bytes`.
    pub(crate) png_decoding_hint: Option<std::ops::Range<usize>>,
    // Sorted, non-overlapping source byte ranges of spec-valid PNG chunks
    // omitted only when staging the temporary file for native Exiv2 rewriting.
    pub(crate) native_skip_ranges: Vec<std::ops::Range<usize>>,
    // TIFF can have a separate XMP packet on each page. Each one must pass the
    // same native display-override check before its metadata may be removed.
    pub(crate) xmp_ranges: Vec<std::ops::Range<usize>>,
}

pub(crate) fn inspect(bytes: &[u8], format: Format, clean: bool) -> Result<Container> {
    match format {
        Format::Jpeg => jpeg::inspect(bytes, clean),
        Format::Png => png::inspect(bytes, clean),
        Format::Webp => webp::inspect(bytes, clean),
        Format::Gif => Err(Error::Unsupported),
        Format::Bmp => bmp::inspect(bytes),
        Format::Tiff => tiff::inspect(bytes),
    }
}

fn set_exif(exif: &mut Option<Vec<u8>>, bytes: &[u8]) -> Result<()> {
    if exif.is_some() || bytes.len() > 1024 * 1024 {
        return Err(Error::Invalid);
    }
    *exif = Some(bytes.to_vec());
    Ok(())
}

fn finish(
    bytes: Vec<u8>,
    rendering: Sha256,
    exif: Option<Vec<u8>>,
    metadata_removal: crate::MetadataRemoval,
) -> Container {
    Container {
        bytes,
        rendering: rendering.finalize().into(),
        exif,
        metadata_removal,
        xmp_ranges: Vec::new(),
        png_decoding_hint: None,
        native_skip_ranges: Vec::new(),
    }
}

// GIF is an intentional exception, but a magic prefix alone is not a GIF.
pub(crate) fn validate_gif(bytes: &[u8]) -> Result<crate::MetadataRemoval> {
    if bytes.len() < 14 || bytes[6..10].as_chunks::<2>().0.contains(&[0, 0]) {
        return Err(Error::Invalid);
    }
    let mut at = 13;
    if bytes[10] & 0x80 != 0 {
        at += 3 * (1 << ((bytes[10] & 7) + 1));
    }
    let mut images = 0;
    let mut report = crate::MetadataRemoval::default();
    loop {
        let marker = *bytes.get(at).ok_or(Error::Invalid)?;
        at += 1;
        let mut extension = None;
        let extension_start = at;
        match marker {
            0x3b => {
                return if images > 0 && at == bytes.len() {
                    Ok(report)
                } else {
                    Err(Error::Invalid)
                };
            }
            0x21 => {
                extension = Some(*bytes.get(at).ok_or(Error::Invalid)?);
                at += 1;
            }
            0x2c => {
                let descriptor = bytes.get(at..at + 9).ok_or(Error::Invalid)?;
                if descriptor[4..8].as_chunks::<2>().0.contains(&[0, 0]) {
                    return Err(Error::Invalid);
                }
                at += 9;
                if descriptor[8] & 0x80 != 0 {
                    at += 3 * (1 << ((descriptor[8] & 7) + 1));
                }
                if !matches!(bytes.get(at), Some(2..=8)) {
                    return Err(Error::Invalid);
                }
                at += 1;
                images += 1;
            }
            _ => return Err(Error::Invalid),
        }
        loop {
            let len = *bytes.get(at).ok_or(Error::Invalid)? as usize;
            at += 1;
            if len == 0 {
                break;
            }
            at = at.checked_add(len).ok_or(Error::Invalid)?;
            if at > bytes.len() {
                return Err(Error::Invalid);
            }
        }
        if let Some(label) = extension {
            let data = &bytes[extension_start + 1..at];
            if label == 0xfe {
                report.retained_count += 1;
                report.retain_append("GIF.Comment: ");
                let mut blocks = data;
                while blocks[0] != 0 {
                    let len = blocks[0] as usize;
                    // Each GIF sub-block is at most 255 bytes; append is bounded.
                    report.retain_append(&crate::report::text(&blocks[1..1 + len]));
                    blocks = &blocks[1 + len..];
                }
                report.retain_append("\n");
            } else {
                let name = match label {
                    0xff => "Application",
                    0xf9 => "GraphicControl",
                    0x01 => "PlainText",
                    _ => "Extension",
                };
                report.retain_binary(&format!("GIF.{name} (0x{label:02x})"), data);
            }
        }
    }
}

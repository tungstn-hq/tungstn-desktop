//! Media handling: upload, download, thumbnails, and caching.

use crate::error::Result;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Validate untrusted MXC values before passing them to the SDK or the renderer.
pub(crate) fn validated_mxc(uri: &str) -> Option<&str> {
    let (server, id) = uri.strip_prefix("mxc://")?.split_once('/')?;
    // Ruma represents the offset of the slash (including the scheme) as a u8.
    if server.len() > usize::from(u8::MAX) - 6 || id.is_empty() {
        return None;
    }
    <&matrix_sdk::ruma::MxcUri>::from(uri)
        .is_valid()
        .then_some(uri)
}

/// Detect the MIME type of image bytes from leading magic bytes.
///
/// Returns `"application/octet-stream"` for unrecognised formats.
pub(crate) fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"<svg") || bytes.starts_with(b"<?xml") {
        "image/svg+xml"
    } else {
        "application/octet-stream"
    }
}

const NON_AUDIO_FTYP_BRANDS: &[[u8; 4]] = &[
    *b"avif", *b"avis", *b"heic", *b"heix", *b"hevc", *b"hevx", *b"mif1", *b"msf1", *b"jp2 ",
    *b"miaf",
];

const ALLOWED_AUDIO_MP4_BRANDS: &[[u8; 4]] = &[
    *b"M4A ", *b"M4B ", *b"M4P ", *b"mp41", *b"mp42", *b"isom", *b"iso2", *b"iso5", *b"iso6",
    *b"dash", *b"qt  ", *b"3gp4", *b"3gp5", *b"3gp6", *b"f4a ", *b"mmp4",
];

fn is_id3v2_header(bytes: &[u8]) -> bool {
    bytes.len() >= 10
        && bytes.starts_with(b"ID3")
        && bytes[3] != 0xFF
        && bytes[4] != 0xFF
        && bytes[6..10].iter().all(|byte| byte & 0x80 == 0)
}

fn is_mpeg_audio_frame(bytes: &[u8]) -> bool {
    if bytes.len() < 4 || bytes[0] != 0xFF || (bytes[1] & 0xE0) != 0xE0 {
        return false;
    }
    // Reject UTF-16LE BOM (`FF FE`), which otherwise collides with MPEG-1 Layer I frame sync.
    if bytes[1] == 0xFE {
        return false;
    }
    let version = (bytes[1] >> 3) & 0x03;
    let layer = (bytes[1] >> 1) & 0x03;
    let bitrate_index = (bytes[2] >> 4) & 0x0F;
    let sample_rate_index = (bytes[2] >> 2) & 0x03;

    version != 0x01
        && layer != 0x00
        && bitrate_index != 0x00
        && bitrate_index != 0x0F
        && sample_rate_index != 0x03
}

fn is_audio_mp4_ftyp(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let box_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let Ok(ftyp_end) = usize::try_from(box_size) else {
        return false;
    };
    if !(12..=4096).contains(&box_size) || !box_size.is_multiple_of(4) || ftyp_end > bytes.len() {
        return false;
    }
    let major_brand = &bytes[8..12];
    if NON_AUDIO_FTYP_BRANDS
        .iter()
        .any(|brand| brand == major_brand)
    {
        return false;
    }
    let mut has_allowed_brand = ALLOWED_AUDIO_MP4_BRANDS
        .iter()
        .any(|brand| brand == major_brand);

    if ftyp_end >= 20 {
        for compat_brand in bytes[16..ftyp_end].chunks_exact(4) {
            if NON_AUDIO_FTYP_BRANDS
                .iter()
                .any(|brand| brand == compat_brand)
            {
                return false;
            }
            if ALLOWED_AUDIO_MP4_BRANDS
                .iter()
                .any(|brand| brand == compat_brand)
            {
                has_allowed_brand = true;
            }
        }
    }

    has_allowed_brand
}

/// Detect an allowlisted audio container MIME type from leading magic bytes.
///
/// Supports OGG (`audio/ogg`), MP3 via ID3v2 or raw MPEG audio frame sync (`audio/mpeg`),
/// WebM/EBML (`audio/webm`), WAV (`audio/wav`), FLAC (`audio/flac`), and ISO BMFF MP4/M4A
/// containers (`audio/mp4`) while explicitly rejecting image/markup/unrecognized payloads.
pub fn detect_audio_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes
        .iter()
        .copied()
        .find(|byte| !byte.is_ascii_whitespace())
        .is_none_or(|first| first == b'<')
    {
        return None;
    }

    if bytes.starts_with(b"OggS") {
        Some("audio/ogg")
    } else if is_id3v2_header(bytes) || is_mpeg_audio_frame(bytes) {
        Some("audio/mpeg")
    } else if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        Some("audio/webm")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        Some("audio/wav")
    } else if bytes.starts_with(b"fLaC") {
        Some("audio/flac")
    } else if is_audio_mp4_ftyp(bytes) {
        Some("audio/mp4")
    } else {
        None
    }
}

/// Convert an MXC URI to an unauthenticated Matrix media URL.
///
/// Non-MXC URLs are returned unchanged so callers can pass through any
/// already-resolved HTTP(S) media locations.
pub fn resolve_media_url(uri: &str) -> String {
    let Some(rest) = uri.strip_prefix("mxc://") else {
        return uri.to_string();
    };

    let Some((server_name, media_id)) = rest.split_once('/') else {
        return uri.to_string();
    };

    if server_name.is_empty() || media_id.is_empty() {
        return uri.to_string();
    }

    format!("https://{server_name}/_matrix/media/v3/download/{server_name}/{media_id}")
}

/// Information about a cached media file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedMedia {
    pub mxc_uri: String,
    pub local_path: String,
    pub mime_type: Option<String>,
    pub size: Option<u64>,
}

/// Media cache backed by the filesystem with SQLite metadata.
pub struct MediaCache {
    cache_dir: PathBuf,
}

impl MediaCache {
    pub fn new(cache_dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&cache_dir)?;
        Ok(Self { cache_dir })
    }

    /// Check if a media item is in cache.
    pub fn has(&self, mxc_uri: &str) -> bool {
        self.path_for(mxc_uri).exists()
    }

    /// Get the local file path for a cached item.
    pub fn get(&self, mxc_uri: &str) -> Option<PathBuf> {
        let path = self.path_for(mxc_uri);
        if path.exists() { Some(path) } else { None }
    }

    /// Store data in the cache and return the local path.
    pub fn put(&self, mxc_uri: &str, data: &[u8]) -> Result<PathBuf> {
        let path = self.path_for(mxc_uri);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, data)?;
        Ok(path)
    }

    fn path_for(&self, mxc_uri: &str) -> PathBuf {
        use sha2::{Digest, Sha256};
        // Hash the URI to produce a flat, safe filename (no traversal possible)
        let hash = Sha256::digest(mxc_uri.as_bytes());
        let hex = format!("{hash:x}");
        self.cache_dir.join(hex)
    }
}

#[cfg(test)]
mod tests {
    use super::detect_audio_mime;

    fn ftyp_box(major: &[u8; 4], compat: &[[u8; 4]]) -> Vec<u8> {
        let size = u32::try_from(16 + compat.len() * 4).expect("small test box size");
        let mut bytes = Vec::with_capacity(size as usize);
        bytes.extend_from_slice(&size.to_be_bytes());
        bytes.extend_from_slice(b"ftyp");
        bytes.extend_from_slice(major);
        bytes.extend_from_slice(&0u32.to_be_bytes());
        for brand in compat {
            bytes.extend_from_slice(brand);
        }
        bytes
    }

    #[test]
    fn detects_all_six_allowlisted_audio_containers() {
        // 1. OGG
        assert_eq!(
            detect_audio_mime(b"OggS\x00\x02\x00\x00"),
            Some("audio/ogg")
        );

        // 2a. MP3 with valid ID3v2.3 header (synchsafe size bytes < 0x80)
        assert_eq!(
            detect_audio_mime(b"ID3\x03\x00\x00\x00\x00\x01\x7Fpayload"),
            Some("audio/mpeg")
        );

        // 2b. MP3 raw MPEG1 Layer III (128 kbps, 44.1 kHz) and MPEG2 Layer III frames
        assert_eq!(
            detect_audio_mime(&[0xFF, 0xFB, 0x90, 0x00, 0x00]),
            Some("audio/mpeg")
        );
        assert_eq!(
            detect_audio_mime(&[0xFF, 0xF2, 0x80, 0x00]),
            Some("audio/mpeg")
        );
        assert_eq!(
            detect_audio_mime(&[0xFF, 0xE3, 0x40, 0x00]),
            Some("audio/mpeg")
        );

        // 3. WebM / EBML
        assert_eq!(
            detect_audio_mime(&[0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42]),
            Some("audio/webm")
        );

        // 4. WAV
        assert_eq!(
            detect_audio_mime(b"RIFF\x24\x00\x00\x00WAVEfmt "),
            Some("audio/wav")
        );

        // 5. FLAC
        assert_eq!(
            detect_audio_mime(b"fLaC\x00\x00\x00\x22"),
            Some("audio/flac")
        );

        // 6. MP4 / M4A container brands
        assert_eq!(
            detect_audio_mime(&ftyp_box(b"M4A ", &[*b"M4A ", *b"mp42", *b"isom"])),
            Some("audio/mp4")
        );
        assert_eq!(
            detect_audio_mime(&ftyp_box(b"isom", &[*b"isom", *b"iso2", *b"mp41"])),
            Some("audio/mp4")
        );
        assert_eq!(
            detect_audio_mime(&ftyp_box(b"dash", &[*b"iso6", *b"mp41"])),
            Some("audio/mp4")
        );
        // Unrecognized major brand with valid audio compatible brand
        assert_eq!(
            detect_audio_mime(&ftyp_box(b"xxxx", &[*b"M4A "])),
            Some("audio/mp4")
        );
        // Minimal 12-byte ftyp header
        assert_eq!(
            detect_audio_mime(b"\x00\x00\x00\x0cftypM4A "),
            Some("audio/mp4")
        );
    }

    #[test]
    fn rejects_markup_images_corrupt_and_truncated_headers() {
        // Empty / whitespace
        assert_eq!(detect_audio_mime(b""), None);
        assert_eq!(detect_audio_mime(b"   \r\n\t "), None);

        // HTML / XML / SVG / script (including leading whitespace and HTML-comment ftyp polyglot)
        assert_eq!(detect_audio_mime(b"<!DOCTYPE html><html></html>"), None);
        assert_eq!(
            detect_audio_mime(b"  <html><script>alert(1)</script></html>"),
            None
        );
        assert_eq!(
            detect_audio_mime(b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            None
        );
        assert_eq!(detect_audio_mime(b"<?xml version='1.0'?><svg/>"), None);
        assert_eq!(detect_audio_mime(b"<script>alert(1)</script>"), None);
        assert_eq!(detect_audio_mime(b"<!--ftypM4A -->"), None);

        // Raster image formats
        assert_eq!(
            detect_audio_mime(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"),
            None
        );
        assert_eq!(detect_audio_mime(b"\xFF\xD8\xFF\xE0\x00\x10JFIF"), None);
        assert_eq!(detect_audio_mime(b"GIF89a\x01\x00\x01\x00"), None);
        assert_eq!(detect_audio_mime(b"RIFF\x24\x00\x00\x00WEBPVP8 "), None);

        // ISO BMFF image containers (AVIF / HEIC / HEIF / JPEG 2000) must not sniff as audio/mp4
        for image_brand in [
            b"avif", b"avis", b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1", b"jp2 ",
        ] {
            assert_eq!(
                detect_audio_mime(&ftyp_box(image_brand, &[*b"mif1", *b"isom"])),
                None,
                "major brand {:?} must be rejected",
                std::str::from_utf8(image_brand)
            );
            assert_eq!(
                detect_audio_mime(&ftyp_box(b"isom", &[*b"isom", *image_brand])),
                None,
                "compatible brand {:?} must be rejected even with isom major brand",
                std::str::from_utf8(image_brand)
            );
        }

        // Invalid / truncated MP4 ftyp boxes
        assert_eq!(detect_audio_mime(b"\x00\x00\x00\x08ftypM4A "), None); // box_size < 12
        assert_eq!(detect_audio_mime(b"\x00\x00\x00\x10ftypM4A"), None); // truncated (< 12 bytes)
        assert_eq!(
            detect_audio_mime(b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00"),
            None
        ); // 16-byte buffer claiming box_size = 24 (truncated ftyp)
        assert_eq!(detect_audio_mime(&ftyp_box(b"xxxx", &[*b"yyyy"])), None); // unknown brands

        // Invalid / truncated ID3v2 headers
        assert_eq!(detect_audio_mime(b"ID3\x03\x00\x00\x00\x00\x00"), None); // < 10 bytes
        assert_eq!(detect_audio_mime(b"ID3\xFF\x00\x00\x00\x00\x00\x00"), None); // invalid major version 0xFF
        assert_eq!(detect_audio_mime(b"ID3\x03\x00\x00\x80\x00\x00\x00"), None); // non-synchsafe size byte

        // Invalid / truncated MPEG audio sync frames and UTF-16LE BOM collision
        assert_eq!(detect_audio_mime(&[0xFF, 0xFF, 0xFF, 0xFF]), None);
        assert_eq!(
            detect_audio_mime(&[0xFF, 0xFE, 0x20, 0x00, 0x41, 0x00]),
            None
        ); // UTF-16LE BOM text
        assert_eq!(detect_audio_mime(&[0xFF, 0xFE, 0x90, 0x00]), None); // UTF-16LE BOM colliding with Layer I
        assert_eq!(detect_audio_mime(&[0xFF, 0xFB, 0x90]), None); // truncated (< 4 bytes)
        assert_eq!(detect_audio_mime(&[0xFF, 0xEB, 0x90, 0x00]), None); // reserved MPEG version (01)
        assert_eq!(detect_audio_mime(&[0xFF, 0xF9, 0x50, 0x80]), None); // reserved layer 00 (ADTS)
        assert_eq!(detect_audio_mime(&[0xFF, 0xFB, 0x00, 0x00]), None); // bitrate index 0x00
        assert_eq!(detect_audio_mime(&[0xFF, 0xFB, 0xF0, 0x00]), None); // bitrate index 0x0F
        assert_eq!(detect_audio_mime(&[0xFF, 0xFB, 0x9C, 0x00]), None); // reserved sample rate 0x03

        // Truncated OGG / WAV / FLAC / WebM / random bytes
        assert_eq!(detect_audio_mime(b"Ogg"), None);
        assert_eq!(detect_audio_mime(b"RIFF\x24\x00\x00\x00WAV"), None);
        assert_eq!(detect_audio_mime(b"RIFF\x24\x00\x00\x00AVI "), None);
        assert_eq!(detect_audio_mime(b"fLa"), None);
        assert_eq!(detect_audio_mime(&[0x1A, 0x45, 0xDF]), None);
        assert_eq!(detect_audio_mime(b"random binary \x01\x02\x03\x04"), None);
    }
}

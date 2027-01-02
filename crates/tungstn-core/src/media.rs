//! Media handling: upload, download, thumbnails, and caching.

use crate::error::{CoreError, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const MAX_MXC_SERVER_LEN: usize = (u8::MAX as usize) - 6;
const MAX_MXC_MEDIA_ID_LEN: usize = 255;

/// Maximum width or height (in pixels) accepted for an emoticon image.
pub(crate) const MAX_EMOTICON_DIMENSION: u32 = 4096;
/// Maximum total pixel area (`width * height`) accepted for a single emoticon frame.
pub(crate) const MAX_EMOTICON_PIXELS: u64 = 4_000_000;
/// Maximum number of animation frames accepted for an emoticon image.
pub(crate) const MAX_EMOTICON_ANIMATION_FRAMES: u32 = 512;
/// Maximum cumulative decoded pixel budget across animation frames.
pub(crate) const MAX_EMOTICON_ANIMATION_TOTAL_PIXELS: u64 = 128_000_000;

fn is_valid_mxc_port(port: &str) -> bool {
    if port == "0" {
        return true;
    }
    let bytes = port.as_bytes();
    (1..=5).contains(&bytes.len())
        && matches!(bytes[0], b'1'..=b'9')
        && bytes.iter().all(u8::is_ascii_digit)
        && port.parse::<u16>().is_ok()
}

fn is_valid_mxc_dns_or_ipv4_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    // Reject dot-segments (".", ".."), empty labels, >63-byte DNS labels,
    // leading/trailing dots, consecutive dots, and labels starting or ending with '-'.
    let labels_valid = host.split('.').all(|label| {
        let bytes = label.as_bytes();
        (1..=63).contains(&bytes.len())
            && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
            && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
    });
    if !labels_valid {
        return false;
    }
    if host
        .split('.')
        .all(|label| label.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return host.parse::<std::net::Ipv4Addr>().is_ok();
    }
    true
}

fn is_valid_mxc_server(server: &str) -> bool {
    if server.is_empty() || server.len() > MAX_MXC_SERVER_LEN {
        return false;
    }
    if let Some(rest) = server.strip_prefix('[') {
        let Some((ipv6_host, after_bracket)) = rest.split_once(']') else {
            return false;
        };
        if ipv6_host.parse::<std::net::Ipv6Addr>().is_err() {
            return false;
        }
        return match after_bracket {
            "" => true,
            _ => after_bracket
                .strip_prefix(':')
                .is_some_and(is_valid_mxc_port),
        };
    }
    if server.contains(']') {
        return false;
    }
    let (host, port) = match server.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (server, None),
    };
    is_valid_mxc_dns_or_ipv4_host(host) && port.is_none_or(is_valid_mxc_port)
}

/// Validate untrusted MXC values before passing them to the SDK or the renderer.
pub(crate) fn validated_mxc(uri: &str) -> Option<&str> {
    let (server, id) = uri.strip_prefix("mxc://")?.split_once('/')?;
    // Enforce strict server host/port syntax (blocking dot-segment traversal and
    // non-canonical ports), Ruma's legacy u8 slash offset (249 bytes), and the
    // Matrix MXC media_id upper bound (255 bytes).
    if !is_valid_mxc_server(server) || id.is_empty() || id.len() > MAX_MXC_MEDIA_ID_LEN {
        return None;
    }
    <&matrix_sdk::ruma::MxcUri>::from(uri)
        .is_valid()
        .then_some(uri)
}

/// Provisional Beeper reaction shortcode content field name.
pub(crate) const REACTION_SHORTCODE_CONTENT_KEY: &str = "com.beeper.reaction.shortcode";
const MAX_REACTION_SHORTCODE_LEN: usize = 64;

/// Sanitize a reaction shortcode into canonical `":name:"` form.
///
/// Accepts `name` or `:name:` with surrounding ASCII whitespace trimmed.
/// Requires 1..=64 ASCII characters matching `[A-Za-z0-9_+-]+`.
pub(crate) fn sanitize_reaction_shortcode(raw: &str) -> Option<String> {
    let trimmed = raw.trim_ascii();
    let inner = trimmed
        .strip_prefix(':')
        .and_then(|rest| rest.strip_suffix(':'))
        .unwrap_or(trimmed);
    if inner.is_empty()
        || inner.len() > MAX_REACTION_SHORTCODE_LEN
        || !inner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'+' | b'-'))
    {
        return None;
    }
    Some(format!(":{inner}:"))
}

/// Build optional `extra_content` for an outbound reaction add.
///
/// Only attaches `"com.beeper.reaction.shortcode"` when the reaction key is a
/// valid `mxc://` URI and the supplied shortcode passes [`sanitize_reaction_shortcode`].
pub(crate) fn reaction_extra_content(
    key: &str,
    metadata: Option<&tungstn_ipc_types::ReactionExtraMetadata>,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    validated_mxc(key)?;
    let shortcode = metadata
        .and_then(|meta| meta.shortcode.as_deref())
        .and_then(sanitize_reaction_shortcode)?;
    let mut extra = serde_json::Map::new();
    extra.insert(
        REACTION_SHORTCODE_CONTENT_KEY.to_owned(),
        serde_json::Value::String(shortcode),
    );
    Some(extra)
}

/// Validate an outbound reaction key when adding a new reaction.
///
/// Any reaction key prefixed with `"mxc://"` must be a valid MXC URI.
pub(crate) fn validate_reaction_key_for_add(key: &str) -> Result<()> {
    if key.starts_with("mxc://") && validated_mxc(key).is_none() {
        return Err(CoreError::InvalidInput(
            "Invalid mxc:// reaction key".to_owned(),
        ));
    }
    Ok(())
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

fn emoticon_frame_pixels(width: u32, height: u32) -> Option<u64> {
    if width == 0
        || height == 0
        || width > MAX_EMOTICON_DIMENSION
        || height > MAX_EMOTICON_DIMENSION
    {
        return None;
    }
    let pixels = u64::from(width).checked_mul(u64::from(height))?;
    (pixels <= MAX_EMOTICON_PIXELS).then_some(pixels)
}

fn animation_pixels_within_bounds(
    canvas_pixels: u64,
    frames: u32,
    cumulative_frame_pixels: u64,
) -> bool {
    if frames == 0 || frames > MAX_EMOTICON_ANIMATION_FRAMES {
        return false;
    }
    let Some(canvas_total) = canvas_pixels.checked_mul(u64::from(frames)) else {
        return false;
    };
    canvas_total <= MAX_EMOTICON_ANIMATION_TOTAL_PIXELS
        && cumulative_frame_pixels <= MAX_EMOTICON_ANIMATION_TOTAL_PIXELS
}

fn parse_png_ihdr_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // 8-byte PNG signature + 4-byte IHDR length + 4-byte "IHDR" + 13-byte IHDR data + 4-byte CRC.
    if bytes.len() < 33 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let ihdr_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if ihdr_len != 13 || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((width, height))
}

fn validate_png_dimensions(bytes: &[u8]) -> bool {
    let Some((ihdr_w, ihdr_h)) = parse_png_ihdr_dimensions(bytes) else {
        return false;
    };
    let Some(ihdr_pixels) = emoticon_frame_pixels(ihdr_w, ihdr_h) else {
        return false;
    };

    let mut pos: usize = 33;
    let mut actl_num_frames: Option<u32> = None;
    let mut fctl_count: u32 = 0;
    let mut cumulative_fctl_pixels: u64 = 0;
    let mut saw_iend = false;

    while pos < bytes.len() {
        let Some(header_end) = pos.checked_add(8) else {
            return false;
        };
        if header_end > bytes.len() {
            return false;
        }
        let chunk_len_raw =
            u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        if chunk_len_raw > 0x7fff_ffff {
            return false;
        }
        let Ok(chunk_len) = usize::try_from(chunk_len_raw) else {
            return false;
        };
        let Some(data_end) = header_end.checked_add(chunk_len) else {
            return false;
        };
        let Some(chunk_end) = data_end.checked_add(4) else {
            return false;
        };
        if chunk_end > bytes.len() {
            return false;
        }

        let chunk_type = &bytes[pos + 4..pos + 8];
        let chunk_data = &bytes[header_end..data_end];
        match chunk_type {
            b"acTL" => {
                if chunk_data.len() != 8 || actl_num_frames.is_some() {
                    return false;
                }
                let num_frames = u32::from_be_bytes([
                    chunk_data[0],
                    chunk_data[1],
                    chunk_data[2],
                    chunk_data[3],
                ]);
                if num_frames == 0 || num_frames > MAX_EMOTICON_ANIMATION_FRAMES {
                    return false;
                }
                actl_num_frames = Some(num_frames);
            }
            b"fcTL" => {
                if chunk_data.len() != 26 {
                    return false;
                }
                fctl_count = fctl_count.saturating_add(1);
                if fctl_count > MAX_EMOTICON_ANIMATION_FRAMES {
                    return false;
                }
                let frame_w = u32::from_be_bytes([
                    chunk_data[4],
                    chunk_data[5],
                    chunk_data[6],
                    chunk_data[7],
                ]);
                let frame_h = u32::from_be_bytes([
                    chunk_data[8],
                    chunk_data[9],
                    chunk_data[10],
                    chunk_data[11],
                ]);
                let Some(frame_pixels) = emoticon_frame_pixels(frame_w, frame_h) else {
                    return false;
                };
                let Some(next_total) = cumulative_fctl_pixels.checked_add(frame_pixels) else {
                    return false;
                };
                if next_total > MAX_EMOTICON_ANIMATION_TOTAL_PIXELS {
                    return false;
                }
                cumulative_fctl_pixels = next_total;
            }
            b"IEND" => {
                if chunk_len != 0 {
                    return false;
                }
                saw_iend = true;
                break;
            }
            _ => {}
        }

        pos = chunk_end;
    }

    if !saw_iend {
        return false;
    }
    let frames = actl_num_frames.unwrap_or(0).max(fctl_count);
    if frames > 0 {
        return animation_pixels_within_bounds(ihdr_pixels, frames, cumulative_fctl_pixels);
    }
    true
}

fn skip_gif_sub_blocks(bytes: &[u8], mut pos: usize) -> Option<usize> {
    loop {
        let &len = bytes.get(pos)?;
        pos = pos.checked_add(1)?;
        if len == 0 {
            return Some(pos);
        }
        pos = pos.checked_add(usize::from(len))?;
        if pos > bytes.len() {
            return None;
        }
    }
}

fn validate_gif_dimensions(bytes: &[u8]) -> bool {
    if bytes.len() < 14 || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return false;
    }
    let canvas_w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
    let canvas_h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
    let Some(canvas_pixels) = emoticon_frame_pixels(canvas_w, canvas_h) else {
        return false;
    };
    let packed = bytes[10];

    let mut pos: usize = 13;
    if packed & 0x80 != 0 {
        let gct_size = 3_usize << ((packed & 0x07) + 1);
        let Some(next) = pos.checked_add(gct_size) else {
            return false;
        };
        if next > bytes.len() {
            return false;
        }
        pos = next;
    }

    let mut frames: u32 = 0;
    let mut cumulative_frame_pixels: u64 = 0;
    while let Some(&introducer) = bytes.get(pos) {
        let Some(after_introducer) = pos.checked_add(1) else {
            return false;
        };
        pos = after_introducer;
        match introducer {
            0x3B => break,
            0x2C => {
                let Some(desc_end) = pos.checked_add(9) else {
                    return false;
                };
                let Some(desc) = bytes.get(pos..desc_end) else {
                    return false;
                };
                frames = frames.saturating_add(1);
                if frames > MAX_EMOTICON_ANIMATION_FRAMES {
                    return false;
                }
                let frame_w = u32::from(u16::from_le_bytes([desc[4], desc[5]]));
                let frame_h = u32::from(u16::from_le_bytes([desc[6], desc[7]]));
                let Some(frame_pixels) = emoticon_frame_pixels(frame_w, frame_h) else {
                    return false;
                };
                let Some(next_total) = cumulative_frame_pixels.checked_add(frame_pixels) else {
                    return false;
                };
                if next_total > MAX_EMOTICON_ANIMATION_TOTAL_PIXELS {
                    return false;
                }
                cumulative_frame_pixels = next_total;

                let local_packed = desc[8];
                pos = desc_end;
                if local_packed & 0x80 != 0 {
                    let lct_size = 3_usize << ((local_packed & 0x07) + 1);
                    let Some(next) = pos.checked_add(lct_size) else {
                        return false;
                    };
                    if next > bytes.len() {
                        return false;
                    }
                    pos = next;
                }
                // Skip 1-byte LZW minimum code size, then sub-blocks.
                if pos >= bytes.len() {
                    return false;
                }
                let Some(sub_start) = pos.checked_add(1) else {
                    return false;
                };
                let Some(next_pos) = skip_gif_sub_blocks(bytes, sub_start) else {
                    return false;
                };
                pos = next_pos;
            }
            0x21 => {
                // Skip 1-byte extension label, then sub-blocks.
                if pos >= bytes.len() {
                    return false;
                }
                let Some(sub_start) = pos.checked_add(1) else {
                    return false;
                };
                let Some(next_pos) = skip_gif_sub_blocks(bytes, sub_start) else {
                    return false;
                };
                pos = next_pos;
            }
            _ => return false,
        }
    }

    animation_pixels_within_bounds(canvas_pixels, frames, cumulative_frame_pixels)
}

fn read_webp_chunk(bytes: &[u8], pos: usize, end: usize) -> Option<([u8; 4], &[u8], usize)> {
    let header_end = pos.checked_add(8)?;
    if header_end > end {
        return None;
    }
    let fourcc = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
    let raw_size = u32::from_le_bytes([
        bytes[pos + 4],
        bytes[pos + 5],
        bytes[pos + 6],
        bytes[pos + 7],
    ]);
    let payload_len = usize::try_from(raw_size).ok()?;
    let payload_end = header_end.checked_add(payload_len)?;
    if payload_end > end {
        return None;
    }
    let next_pos = if payload_end == end {
        end
    } else {
        let padded_len = payload_len.checked_add(payload_len & 1)?;
        let candidate = header_end.checked_add(padded_len)?;
        if candidate > end {
            return None;
        }
        candidate
    };
    Some((fourcc, &bytes[header_end..payload_end], next_pos))
}

fn parse_vp8_dimensions(payload: &[u8]) -> Option<(u32, u32)> {
    // RFC 6386 §9.1: 3-byte frame tag (bit 0 == 0 for keyframe),
    // 3-byte start code 0x9d 0x01 0x2a, then 16-bit LE width & height (14-bit value + 2-bit scale).
    if payload.len() < 10 || (payload[0] & 0x01) != 0 || payload[3..6] != [0x9d, 0x01, 0x2a] {
        return None;
    }
    let width = u32::from(u16::from_le_bytes([payload[6], payload[7]]) & 0x3fff);
    let height = u32::from(u16::from_le_bytes([payload[8], payload[9]]) & 0x3fff);
    Some((width, height))
}

fn parse_vp8l_dimensions(payload: &[u8]) -> Option<(u32, u32)> {
    // WebP Lossless spec: 0x2f signature byte followed by 14-bit (width - 1) and 14-bit (height - 1).
    if payload.len() < 5 || payload[0] != 0x2f {
        return None;
    }
    let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
    let width = 1 + (bits & 0x3fff);
    let height = 1 + ((bits >> 14) & 0x3fff);
    Some((width, height))
}

fn parse_vp8x_dimensions(payload: &[u8]) -> Option<(u32, u32)> {
    // RFC 9649 §2.7: 1-byte flags, 3-byte reserved, 24-bit LE (width - 1), 24-bit LE (height - 1).
    if payload.len() < 10 {
        return None;
    }
    let width = 1_u32.checked_add(u32::from_le_bytes([payload[4], payload[5], payload[6], 0]))?;
    let height = 1_u32.checked_add(u32::from_le_bytes([payload[7], payload[8], payload[9], 0]))?;
    Some((width, height))
}

fn validate_webp_anmf_chunk(payload: &[u8]) -> Option<u64> {
    if payload.len() < 16 {
        return None;
    }
    let frame_w = 1_u32.saturating_add(u32::from_le_bytes([payload[6], payload[7], payload[8], 0]));
    let frame_h = 1_u32.saturating_add(u32::from_le_bytes([
        payload[9],
        payload[10],
        payload[11],
        0,
    ]));
    let mut effective_pixels = emoticon_frame_pixels(frame_w, frame_h)?;
    let mut sub_pos = 16;
    while sub_pos < payload.len() {
        let (sub_fourcc, sub_payload, next_pos) = read_webp_chunk(payload, sub_pos, payload.len())?;
        match &sub_fourcc {
            b"VP8 " => {
                let (w, h) = parse_vp8_dimensions(sub_payload)?;
                effective_pixels = effective_pixels.max(emoticon_frame_pixels(w, h)?);
            }
            b"VP8L" => {
                let (w, h) = parse_vp8l_dimensions(sub_payload)?;
                effective_pixels = effective_pixels.max(emoticon_frame_pixels(w, h)?);
            }
            _ => {}
        }
        sub_pos = next_pos;
    }
    Some(effective_pixels)
}

fn validate_webp_vp8x(bytes: &[u8], vp8x_payload: &[u8], mut pos: usize, riff_end: usize) -> bool {
    let Some((canvas_w, canvas_h)) = parse_vp8x_dimensions(vp8x_payload) else {
        return false;
    };
    let Some(canvas_pixels) = emoticon_frame_pixels(canvas_w, canvas_h) else {
        return false;
    };
    let has_animation = (vp8x_payload[0] & 0x02) != 0;
    let mut anmf_count: u32 = 0;
    let mut cumulative_frame_pixels: u64 = 0;
    let mut has_still_image_chunk = false;

    while pos < riff_end {
        let Some((fourcc, payload, next_pos)) = read_webp_chunk(bytes, pos, riff_end) else {
            return false;
        };
        match &fourcc {
            b"VP8 " => {
                has_still_image_chunk = true;
                let Some(frame_pixels) =
                    parse_vp8_dimensions(payload).and_then(|(w, h)| emoticon_frame_pixels(w, h))
                else {
                    return false;
                };
                let Some(next_total) = cumulative_frame_pixels.checked_add(frame_pixels) else {
                    return false;
                };
                if next_total > MAX_EMOTICON_ANIMATION_TOTAL_PIXELS {
                    return false;
                }
                cumulative_frame_pixels = next_total;
            }
            b"VP8L" => {
                has_still_image_chunk = true;
                let Some(frame_pixels) =
                    parse_vp8l_dimensions(payload).and_then(|(w, h)| emoticon_frame_pixels(w, h))
                else {
                    return false;
                };
                let Some(next_total) = cumulative_frame_pixels.checked_add(frame_pixels) else {
                    return false;
                };
                if next_total > MAX_EMOTICON_ANIMATION_TOTAL_PIXELS {
                    return false;
                }
                cumulative_frame_pixels = next_total;
            }
            b"ANMF" => {
                anmf_count = anmf_count.saturating_add(1);
                if anmf_count > MAX_EMOTICON_ANIMATION_FRAMES {
                    return false;
                }
                let Some(frame_pixels) = validate_webp_anmf_chunk(payload) else {
                    return false;
                };
                let Some(next_total) = cumulative_frame_pixels.checked_add(frame_pixels) else {
                    return false;
                };
                if next_total > MAX_EMOTICON_ANIMATION_TOTAL_PIXELS {
                    return false;
                }
                cumulative_frame_pixels = next_total;
            }
            _ => {}
        }
        pos = next_pos;
    }

    if (has_animation && anmf_count == 0) || (anmf_count == 0 && !has_still_image_chunk) {
        return false;
    }
    let frames = anmf_count.max(1);
    animation_pixels_within_bounds(canvas_pixels, frames, cumulative_frame_pixels)
}

fn validate_webp_dimensions(bytes: &[u8]) -> bool {
    if bytes.len() < 20 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return false;
    }
    let riff_size_raw = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if riff_size_raw < 4 {
        return false;
    }
    let Ok(riff_size) = usize::try_from(riff_size_raw) else {
        return false;
    };
    let Some(riff_end) = 8_usize.checked_add(riff_size) else {
        return false;
    };
    if riff_end > bytes.len() {
        return false;
    }
    let Some((fourcc, payload, next_pos)) = read_webp_chunk(bytes, 12, riff_end) else {
        return false;
    };
    match &fourcc {
        b"VP8 " => parse_vp8_dimensions(payload)
            .and_then(|(w, h)| emoticon_frame_pixels(w, h))
            .is_some(),
        b"VP8L" => parse_vp8l_dimensions(payload)
            .and_then(|(w, h)| emoticon_frame_pixels(w, h))
            .is_some(),
        b"VP8X" => validate_webp_vp8x(bytes, payload, next_pos, riff_end),
        _ => false,
    }
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // Must begin with SOI (0xFF 0xD8) followed by a marker prefix (0xFF).
    if bytes.len() < 4 || !bytes.starts_with(b"\xff\xd8\xff") {
        return None;
    }

    let mut pos: usize = 2;
    while pos < bytes.len() {
        if bytes[pos] != 0xFF {
            return None;
        }
        while bytes.get(pos) == Some(&0xFF) {
            pos += 1;
        }
        let marker = *bytes.get(pos)?;
        pos += 1;

        match marker {
            // Byte stuffing (0x00), unexpected nested SOI (0xD8), EOI (0xD9), or SOS (0xDA)
            // before any SOF frame header means no valid dimensions can be read.
            0x00 | 0xD8 | 0xD9 | 0xDA => return None,
            // Standalone markers with no length field: TEM (0x01) and RST0..=RST7 (0xD0..=0xD7).
            0x01 | 0xD0..=0xD7 => continue,
            _ => {}
        }

        let len_end = pos.checked_add(2)?;
        let len_bytes = bytes.get(pos..len_end)?;
        let seg_len = usize::from(u16::from_be_bytes([len_bytes[0], len_bytes[1]]));
        if seg_len < 2 {
            return None;
        }
        let seg_end = pos.checked_add(seg_len)?;
        if seg_end > bytes.len() {
            return None;
        }

        // SOF0..=SOF15 (0xC0..=0xCF), excluding DHT (0xC4), JPG (0xC8), and DAC (0xCC).
        if matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        ) {
            // Frame header: 2-byte length + 1-byte precision + 2-byte height + 2-byte width + 1-byte Nf.
            if seg_len < 8 {
                return None;
            }
            let height = u32::from(u16::from_be_bytes([bytes[pos + 3], bytes[pos + 4]]));
            let width = u32::from(u16::from_be_bytes([bytes[pos + 5], bytes[pos + 6]]));
            return Some((width, height));
        }

        pos = seg_end;
    }

    None
}

/// Validate that raster image bytes have a parseable header whose dimensions
/// and animation frame budgets satisfy emoticon limits (`width, height <= 4096`,
/// single-frame pixels `<= 4_000_000`, animation frames `<= 512`, cumulative
/// animation pixels `<= 128_000_000`).
///
/// Fails closed on unrecognized formats, zero dimensions, and truncated/corrupt headers.
pub(crate) fn valid_emoticon_dimensions(bytes: &[u8]) -> bool {
    match detect_image_mime(bytes) {
        "image/png" => validate_png_dimensions(bytes),
        "image/gif" => validate_gif_dimensions(bytes),
        "image/webp" => validate_webp_dimensions(bytes),
        "image/jpeg" => parse_jpeg_dimensions(bytes)
            .and_then(|(w, h)| emoticon_frame_pixels(w, h))
            .is_some(),
        _ => false,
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
        for compat_brand in bytes[16..ftyp_end].as_chunks::<4>().0 {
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
    use super::{
        MAX_EMOTICON_ANIMATION_FRAMES, MAX_EMOTICON_ANIMATION_TOTAL_PIXELS, MAX_EMOTICON_DIMENSION,
        MAX_EMOTICON_PIXELS, MAX_MXC_MEDIA_ID_LEN, MAX_MXC_SERVER_LEN, detect_audio_mime,
        valid_emoticon_dimensions, validate_reaction_key_for_add, validated_mxc,
    };

    fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
        let len = u32::try_from(data.len()).expect("small test PNG chunk");
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        out.extend_from_slice(&[0; 4]); // placeholder CRC
    }

    fn make_png_with_chunks(
        width: u32,
        height: u32,
        extra_chunks: &[(&[u8; 4], Vec<u8>)],
    ) -> Vec<u8> {
        let mut out = Vec::with_capacity(45);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // bit depth, RGBA, compression, filter, interlace
        push_png_chunk(&mut out, b"IHDR", &ihdr);
        for (chunk_type, data) in extra_chunks {
            push_png_chunk(&mut out, chunk_type, data);
        }
        push_png_chunk(&mut out, b"IEND", &[]);
        out
    }

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        make_png_with_chunks(width, height, &[])
    }

    fn make_apng_actl(num_frames: u32) -> Vec<u8> {
        let mut data = Vec::with_capacity(8);
        data.extend_from_slice(&num_frames.to_be_bytes());
        data.extend_from_slice(&0_u32.to_be_bytes()); // infinite loop
        data
    }

    fn make_apng_fctl(seq: u32, width: u32, height: u32) -> Vec<u8> {
        let mut data = Vec::with_capacity(26);
        data.extend_from_slice(&seq.to_be_bytes());
        data.extend_from_slice(&width.to_be_bytes());
        data.extend_from_slice(&height.to_be_bytes());
        data.extend_from_slice(&0_u32.to_be_bytes()); // x_offset
        data.extend_from_slice(&0_u32.to_be_bytes()); // y_offset
        data.extend_from_slice(&1_u16.to_be_bytes()); // delay_num
        data.extend_from_slice(&10_u16.to_be_bytes()); // delay_den
        data.push(0); // dispose_op
        data.push(0); // blend_op
        data
    }

    fn make_gif_with_frames(
        magic: &[u8; 6],
        canvas_w: u16,
        canvas_h: u16,
        frames: &[(u16, u16)],
    ) -> Vec<u8> {
        let mut out = Vec::with_capacity(28 + frames.len() * 15);
        out.extend_from_slice(magic);
        out.extend_from_slice(&canvas_w.to_le_bytes());
        out.extend_from_slice(&canvas_h.to_le_bytes());
        out.extend_from_slice(&[0x00, 0x00, 0x00]); // packed (no GCT), bg, aspect
        for &(fw, fh) in frames {
            out.push(0x2C); // image descriptor
            out.extend_from_slice(&0_u16.to_le_bytes()); // left
            out.extend_from_slice(&0_u16.to_le_bytes()); // top
            out.extend_from_slice(&fw.to_le_bytes());
            out.extend_from_slice(&fh.to_le_bytes());
            out.push(0x00); // packed (no LCT)
            out.push(0x02); // LZW min code size
            out.extend_from_slice(&[0x02, 0x4C, 0x01, 0x00]); // minimal sub-block + terminator
        }
        out.push(0x3B); // trailer
        out
    }

    fn make_gif(magic: &[u8; 6], width: u16, height: u16) -> Vec<u8> {
        make_gif_with_frames(magic, width, height, &[(width, height)])
    }

    fn vp8l_payload(width: u32, height: u32) -> Vec<u8> {
        let bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
        let mut payload = vec![0x2f];
        payload.extend_from_slice(&bits.to_le_bytes());
        payload
    }

    fn make_anmf_chunk(frame_w: u32, frame_h: u32, inner_vp8l: Option<(u32, u32)>) -> Vec<u8> {
        let mut payload = vec![0; 6];
        payload.extend_from_slice(&(frame_w - 1).to_le_bytes()[..3]);
        payload.extend_from_slice(&(frame_h - 1).to_le_bytes()[..3]);
        payload.extend_from_slice(&[50, 0, 0, 0]);
        if let Some((w, h)) = inner_vp8l {
            push_riff_chunk(&mut payload, b"VP8L", &vp8l_payload(w, h));
        }
        let mut chunk = Vec::new();
        push_riff_chunk(&mut chunk, b"ANMF", &payload);
        chunk
    }

    fn push_riff_chunk(out: &mut Vec<u8>, fourcc: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(fourcc);
        let size = u32::try_from(payload.len()).expect("small test chunk");
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(payload);
        if !payload.len().is_multiple_of(2) {
            out.push(0x00);
        }
    }

    fn wrap_riff_webp(body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(12 + body.len());
        out.extend_from_slice(b"RIFF");
        let riff_size = u32::try_from(4 + body.len()).expect("small test riff");
        out.extend_from_slice(&riff_size.to_le_bytes());
        out.extend_from_slice(b"WEBP");
        out.extend_from_slice(body);
        out
    }

    fn make_webp_vp8(width: u16, height: u16) -> Vec<u8> {
        let mut payload = vec![0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a];
        payload.extend_from_slice(&(width & 0x3fff).to_le_bytes());
        payload.extend_from_slice(&(height & 0x3fff).to_le_bytes());
        let mut body = Vec::new();
        push_riff_chunk(&mut body, b"VP8 ", &payload);
        wrap_riff_webp(&body)
    }

    fn make_webp_vp8l(width: u32, height: u32) -> Vec<u8> {
        let bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
        let mut payload = vec![0x2f];
        payload.extend_from_slice(&bits.to_le_bytes());
        let mut body = Vec::new();
        push_riff_chunk(&mut body, b"VP8L", &payload);
        wrap_riff_webp(&body)
    }

    fn make_webp_vp8x(flags: u8, width: u32, height: u32, extra_chunks: &[u8]) -> Vec<u8> {
        let mut payload = vec![flags, 0, 0, 0];
        payload.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
        payload.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
        let mut body = Vec::new();
        push_riff_chunk(&mut body, b"VP8X", &payload);
        body.extend_from_slice(extra_chunks);
        wrap_riff_webp(&body)
    }

    fn push_jpeg_segment(out: &mut Vec<u8>, marker: u8, payload: &[u8]) {
        out.push(0xFF);
        out.push(marker);
        let len = u16::try_from(payload.len() + 2).expect("small test segment");
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(payload);
    }

    fn make_jpeg(sof_marker: u8, width: u16, height: u16) -> Vec<u8> {
        let mut out = vec![0xFF, 0xD8];
        // APP0 JFIF header
        push_jpeg_segment(
            &mut out,
            0xE0,
            b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00",
        );
        // SOF payload: precision (8), height (BE u16), width (BE u16), components (3) + component specs
        let mut sof = vec![8];
        sof.extend_from_slice(&height.to_be_bytes());
        sof.extend_from_slice(&width.to_be_bytes());
        sof.push(3);
        sof.extend_from_slice(&[1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
        push_jpeg_segment(&mut out, sof_marker, &sof);
        out.extend_from_slice(&[0xFF, 0xD9]);
        out
    }

    fn dns_server_name_of_len(length: usize) -> String {
        assert!(length >= 193);
        format!(
            "{}.{}.{}.{}",
            "a".repeat(63),
            "b".repeat(63),
            "c".repeat(63),
            "d".repeat(length - 192)
        )
    }

    #[test]
    fn validated_mxc_enforces_server_media_id_port_and_ipv6_bounds() {
        assert_eq!(MAX_MXC_SERVER_LEN, 249);
        assert_eq!(MAX_MXC_MEDIA_ID_LEN, 255);

        // Media ID boundary: 255 valid, 256 invalid, empty invalid.
        let id_255 = format!("mxc://example.org/{}", "a".repeat(255));
        let id_256 = format!("mxc://example.org/{}", "a".repeat(256));
        assert_eq!(validated_mxc(&id_255), Some(id_255.as_str()));
        assert_eq!(validated_mxc(&id_256), None);
        assert_eq!(validated_mxc("mxc://example.org/"), None);

        // Server length boundary: 249 valid, 250 and 253 invalid.
        let server_249 = format!("mxc://{}/emoji", dns_server_name_of_len(249));
        let server_250 = format!("mxc://{}/emoji", dns_server_name_of_len(250));
        let server_253 = format!("mxc://{}/emoji", dns_server_name_of_len(253));
        assert_eq!(validated_mxc(&server_249), Some(server_249.as_str()));
        assert_eq!(validated_mxc(&server_250), None);
        assert_eq!(validated_mxc(&server_253), None);

        // Ports (valid vs invalid, matching TS isValidMxcPort parity).
        assert_eq!(
            validated_mxc("mxc://example.org:0/emoji"),
            Some("mxc://example.org:0/emoji")
        );
        assert_eq!(
            validated_mxc("mxc://example.org:8448/emoji_1-2"),
            Some("mxc://example.org:8448/emoji_1-2")
        );
        assert_eq!(
            validated_mxc("mxc://example.org:65535/emoji"),
            Some("mxc://example.org:65535/emoji")
        );
        assert_eq!(
            validated_mxc("mxc://192.0.2.1/emoji"),
            Some("mxc://192.0.2.1/emoji")
        );
        assert_eq!(
            validated_mxc("mxc://192.0.2.1:8448/emoji"),
            Some("mxc://192.0.2.1:8448/emoji")
        );
        for bad_port in [
            "mxc://example.org:00/id",
            "mxc://example.org:08448/id",
            "mxc://example.org:0000008448/id",
            "mxc://example.org:+8448/id",
            "mxc://example.org:65536/id",
            "mxc://example.org:99999/emoji",
            "mxc://example.org:abc/emoji",
            "mxc://example.org:/emoji",
        ] {
            assert_eq!(
                validated_mxc(bad_port),
                None,
                "expected invalid: {bad_port}"
            );
        }

        // IPv6 literals (with and without port).
        assert_eq!(
            validated_mxc("mxc://[2001:db8::1]/emoji"),
            Some("mxc://[2001:db8::1]/emoji")
        );
        assert_eq!(
            validated_mxc("mxc://[2001:db8::1]:8448/emoji"),
            Some("mxc://[2001:db8::1]:8448/emoji")
        );
        assert_eq!(
            validated_mxc("mxc://[2001:db8::1]:0/emoji"),
            Some("mxc://[2001:db8::1]:0/emoji")
        );
        for bad_ipv6 in [
            "mxc://2001:db8::1/emoji",
            "mxc://[not-ipv6]/emoji",
            "mxc://[2001:db8::1]:08448/id",
            "mxc://[2001:db8::1]:+8448/id",
            "mxc://[2001:db8::1]:00/id",
            "mxc://[2001:db8::1]extra/id",
        ] {
            assert_eq!(
                validated_mxc(bad_ipv6),
                None,
                "expected invalid: {bad_ipv6}"
            );
        }

        // Malformed schemes, dot-segment server traversal, invalid DNS labels,
        // extra path segments, query strings, and traversal.
        let long_label = format!("mxc://{}.org/id", "a".repeat(64));
        let single_249_label = format!("mxc://{}/id", "a".repeat(249));
        for invalid in [
            "",
            "https://example.org/emoji",
            "mxc://example.org",
            "mxc:///emoji",
            "mxc://../config",
            "mxc://./id",
            "mxc://example..org/id",
            "mxc://.example.org/id",
            "mxc://example.org./id",
            "mxc://-bad/id",
            "mxc://bad-/id",
            "mxc://example.-bad/id",
            long_label.as_str(),
            single_249_label.as_str(),
            "mxc://01.2.3.4/id",
            "mxc://00.0.0.0/id",
            "mxc://999.1.1.1/id",
            "mxc://256.1.1.1/id",
            "mxc://1.2.3/id",
            "mxc://1.2.3.4.5/id",
            "mxc://12345/id",
            "mxc://example.org/a/b",
            "mxc://example.org/emoji?size=1",
            "mxc://example.org/emoji#frag",
            "mxc://example.org/..secret",
        ] {
            assert_eq!(validated_mxc(invalid), None, "expected invalid: {invalid}");
        }
    }

    #[test]
    fn validate_reaction_key_for_add_guards_only_mxc_prefixed_keys() {
        assert!(validate_reaction_key_for_add("👍").is_ok());
        assert!(validate_reaction_key_for_add(":blobcat:").is_ok());
        assert!(validate_reaction_key_for_add("mxc://example.org/valid_123").is_ok());
        assert!(validate_reaction_key_for_add("mxc://[2001:db8::1]:8448/valid-id").is_ok());

        for malformed in [
            "mxc://",
            "mxc://example.org/",
            "mxc://example.org/bad/path",
            "mxc://example.org/bad?x=1",
            &format!("mxc://example.org/{}", "x".repeat(256)),
            &format!("mxc://{}/ok", dns_server_name_of_len(250)),
        ] {
            let err = validate_reaction_key_for_add(malformed)
                .expect_err("malformed mxc:// key must be rejected");
            assert!(
                matches!(err, crate::error::CoreError::InvalidInput(_)),
                "expected InvalidInput for {malformed}, got {err:?}"
            );
        }
    }

    #[test]
    fn valid_emoticon_dimensions_accepts_valid_png_gif_webp_and_jpeg_within_limits() {
        assert_eq!(MAX_EMOTICON_DIMENSION, 4096);
        assert_eq!(MAX_EMOTICON_PIXELS, 4_000_000);
        assert_eq!(MAX_EMOTICON_ANIMATION_FRAMES, 512);
        assert_eq!(MAX_EMOTICON_ANIMATION_TOTAL_PIXELS, 128_000_000);

        // PNG: small, square pixel boundary (2000x2000 = 4_000_000), max single edge (4096x976).
        assert!(valid_emoticon_dimensions(&make_png(1, 1)));
        assert!(valid_emoticon_dimensions(&make_png(64, 64)));
        assert!(valid_emoticon_dimensions(&make_png(2000, 2000)));
        assert!(valid_emoticon_dimensions(&make_png(4096, 976)));
        assert!(valid_emoticon_dimensions(&make_png(976, 4096)));

        // Valid APNG within frame & cumulative pixel limits.
        let valid_apng = make_png_with_chunks(
            64,
            64,
            &[
                (b"acTL", make_apng_actl(2)),
                (b"fcTL", make_apng_fctl(0, 64, 64)),
                (b"fcTL", make_apng_fctl(1, 32, 32)),
            ],
        );
        assert!(valid_emoticon_dimensions(&valid_apng));

        // GIF87a and GIF89a (including multi-frame within limits).
        assert!(valid_emoticon_dimensions(&make_gif(b"GIF87a", 32, 32)));
        assert!(valid_emoticon_dimensions(&make_gif(b"GIF89a", 2000, 2000)));
        assert!(valid_emoticon_dimensions(&make_gif_with_frames(
            b"GIF89a",
            64,
            64,
            &[(64, 64), (32, 32)],
        )));

        // WebP VP8 (including scale bits in upper 2 bits of width/height), VP8L, VP8X.
        assert!(valid_emoticon_dimensions(&make_webp_vp8(128, 128)));
        let mut vp8_with_scale = make_webp_vp8(256, 128);
        vp8_with_scale[27] |= 0xC0; // upper 2 bits of width = horizontal scale
        vp8_with_scale[29] |= 0x80; // upper 2 bits of height = vertical scale
        assert!(valid_emoticon_dimensions(&vp8_with_scale));

        assert!(valid_emoticon_dimensions(&make_webp_vp8l(128, 128)));
        assert!(valid_emoticon_dimensions(&make_webp_vp8l(2000, 2000)));
        let mut still_vp8l_chunk = Vec::new();
        push_riff_chunk(&mut still_vp8l_chunk, b"VP8L", &vp8l_payload(64, 64));
        assert!(valid_emoticon_dimensions(&make_webp_vp8x(
            0x00,
            64,
            64,
            &still_vp8l_chunk,
        )));

        // WebP VP8X with nested ANMF + VP8L frame within limits.
        let anmf = make_anmf_chunk(64, 64, Some((64, 64)));
        assert!(valid_emoticon_dimensions(&make_webp_vp8x(
            0x02, 64, 64, &anmf
        )));

        // JPEG SOF0..SOF15 (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC).
        for sof in [
            0xC0_u8, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
        ] {
            assert!(
                valid_emoticon_dimensions(&make_jpeg(sof, 128, 96)),
                "SOF marker 0x{sof:02X} should be accepted"
            );
        }

        // JPEG with skipped APP1 (embedded fake SOF0), DHT (0xC4), JPG (0xC8), DAC (0xCC),
        // standalone RST0 (0xD0), and multiple 0xFF fill bytes before progressive SOF2.
        let mut complex_jpeg = vec![0xFF, 0xD8];
        let fake_embedded_sof = [0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x27, 0x10, 0x27, 0x10, 0x01];
        push_jpeg_segment(&mut complex_jpeg, 0xE1, &fake_embedded_sof);
        push_jpeg_segment(
            &mut complex_jpeg,
            0xC4,
            &[0x00, 0x01, 0x02, 0x03, 0x04, 0x05],
        );
        push_jpeg_segment(
            &mut complex_jpeg,
            0xC8,
            &[0x00, 0x01, 0x02, 0x03, 0x04, 0x05],
        );
        push_jpeg_segment(
            &mut complex_jpeg,
            0xCC,
            &[0x00, 0x01, 0x02, 0x03, 0x04, 0x05],
        );
        complex_jpeg.extend_from_slice(&[0xFF, 0xD0]); // standalone RST0
        complex_jpeg.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xC2]); // fill bytes + SOF2
        let mut sof = vec![8];
        sof.extend_from_slice(&976_u16.to_be_bytes()); // height
        sof.extend_from_slice(&4096_u16.to_be_bytes()); // width
        sof.push(3);
        let seg_len = u16::try_from(sof.len() + 2).expect("small sof");
        complex_jpeg.extend_from_slice(&seg_len.to_be_bytes());
        complex_jpeg.extend_from_slice(&sof);
        complex_jpeg.extend_from_slice(&[0xFF, 0xD9]);
        assert!(valid_emoticon_dimensions(&complex_jpeg));
    }

    #[test]
    fn valid_emoticon_dimensions_rejects_decompression_bombs_and_oversized_images() {
        for (w, h) in [
            (10_000_u32, 10_000_u32),
            (4097, 1),
            (1, 4097),
            (2001, 2000), // 4_002_000 > 4_000_000
            (2000, 2001),
            (4096, 977), // 4_001_792 > 4_000_000
            (977, 4096),
        ] {
            assert!(!valid_emoticon_dimensions(&make_png(w, h)), "PNG {w}x{h}");
            assert!(
                !valid_emoticon_dimensions(&make_gif(b"GIF89a", w as u16, h as u16)),
                "GIF {w}x{h}"
            );
            assert!(
                !valid_emoticon_dimensions(&make_webp_vp8(w as u16, h as u16)),
                "WebP VP8 {w}x{h}"
            );
            assert!(
                !valid_emoticon_dimensions(&make_webp_vp8l(w, h)),
                "WebP VP8L {w}x{h}"
            );
            assert!(
                !valid_emoticon_dimensions(&make_webp_vp8x(0x00, w, h, &[])),
                "WebP VP8X {w}x{h}"
            );
            assert!(
                !valid_emoticon_dimensions(&make_jpeg(0xC0, w as u16, h as u16)),
                "JPEG {w}x{h}"
            );
        }

        // WebP VP8X claiming 64x64 canvas while smuggling a 2001x2000 ANMF frame.
        let bomb_anmf = make_anmf_chunk(2001, 2000, None);
        assert!(!valid_emoticon_dimensions(&make_webp_vp8x(
            0x02, 64, 64, &bomb_anmf
        )));

        // WebP VP8X with zero image chunks (header-only) must be rejected.
        assert!(!valid_emoticon_dimensions(&make_webp_vp8x(
            0x00,
            64,
            64,
            &[]
        )));
        assert!(!valid_emoticon_dimensions(&make_webp_vp8x(
            0x02,
            64,
            64,
            &[]
        )));

        // WebP VP8X exceeding 512 ANMF frames (513 frames of 1x1).
        let mut many_anmf = Vec::new();
        let tiny_anmf = make_anmf_chunk(1, 1, None);
        for _ in 0..=MAX_EMOTICON_ANIMATION_FRAMES {
            many_anmf.extend_from_slice(&tiny_anmf);
        }
        assert!(!valid_emoticon_dimensions(&make_webp_vp8x(
            0x02, 1, 1, &many_anmf
        )));

        // WebP VP8X exceeding 128M cumulative ANMF pixels (33 frames of 2000x2000 = 132M).
        let mut big_anmf_stream = Vec::new();
        let large_anmf = make_anmf_chunk(2000, 2000, None);
        for _ in 0..33 {
            big_anmf_stream.extend_from_slice(&large_anmf);
        }
        assert!(!valid_emoticon_dimensions(&make_webp_vp8x(
            0x02,
            2000,
            2000,
            &big_anmf_stream,
        )));

        // GIF with benign 16x16 Logical Screen Descriptor smuggling a 65535x65535 local 0x2C frame.
        assert!(!valid_emoticon_dimensions(&make_gif_with_frames(
            b"GIF89a",
            16,
            16,
            &[(65535, 65535)],
        )));
        // GIF with zero image descriptors.
        assert!(!valid_emoticon_dimensions(&make_gif_with_frames(
            b"GIF89a",
            16,
            16,
            &[],
        )));
        // GIF exceeding 512 frames (513 frames of 1x1).
        let too_many_gif_frames =
            vec![(1_u16, 1_u16); (MAX_EMOTICON_ANIMATION_FRAMES + 1) as usize];
        assert!(!valid_emoticon_dimensions(&make_gif_with_frames(
            b"GIF89a",
            1,
            1,
            &too_many_gif_frames,
        )));
        // GIF exceeding 128M cumulative pixels (33 frames of 2000x2000 = 132M).
        let pixel_bomb_gif_frames = vec![(2000_u16, 2000_u16); 33];
        assert!(!valid_emoticon_dimensions(&make_gif_with_frames(
            b"GIF89a",
            2000,
            2000,
            &pixel_bomb_gif_frames,
        )));

        // APNG acTL claiming > 512 frames.
        assert!(!valid_emoticon_dimensions(&make_png_with_chunks(
            64,
            64,
            &[(b"acTL", make_apng_actl(MAX_EMOTICON_ANIMATION_FRAMES + 1))],
        )));
        // APNG with benign 64x64 IHDR smuggling a 5000x5000 fcTL frame.
        assert!(!valid_emoticon_dimensions(&make_png_with_chunks(
            64,
            64,
            &[
                (b"acTL", make_apng_actl(1)),
                (b"fcTL", make_apng_fctl(0, 5000, 5000)),
            ],
        )));
        // APNG exceeding 512 fcTL chunks.
        let mut too_many_fctl = vec![(b"acTL", make_apng_actl(MAX_EMOTICON_ANIMATION_FRAMES))];
        for seq in 0..=MAX_EMOTICON_ANIMATION_FRAMES {
            too_many_fctl.push((b"fcTL", make_apng_fctl(seq, 1, 1)));
        }
        assert!(!valid_emoticon_dimensions(&make_png_with_chunks(
            1,
            1,
            &too_many_fctl,
        )));
        // APNG exceeding 128M cumulative pixels (33 frames of 2000x2000 = 132M).
        let mut pixel_bomb_fctl = vec![(b"acTL", make_apng_actl(33))];
        for seq in 0..33 {
            pixel_bomb_fctl.push((b"fcTL", make_apng_fctl(seq, 2000, 2000)));
        }
        assert!(!valid_emoticon_dimensions(&make_png_with_chunks(
            2000,
            2000,
            &pixel_bomb_fctl,
        )));

        // JPEG with APP1 containing a tiny 16x16 fake SOF0 followed by a real 10000x10000 SOF0.
        let mut spoofed_jpeg = vec![0xFF, 0xD8];
        let tiny_fake_sof = [0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01];
        push_jpeg_segment(&mut spoofed_jpeg, 0xE1, &tiny_fake_sof);
        let mut real_bomb_sof = vec![8];
        real_bomb_sof.extend_from_slice(&10_000_u16.to_be_bytes());
        real_bomb_sof.extend_from_slice(&10_000_u16.to_be_bytes());
        real_bomb_sof.push(3);
        push_jpeg_segment(&mut spoofed_jpeg, 0xC0, &real_bomb_sof);
        spoofed_jpeg.extend_from_slice(&[0xFF, 0xD9]);
        assert!(!valid_emoticon_dimensions(&spoofed_jpeg));
    }

    #[test]
    fn valid_emoticon_dimensions_rejects_zero_truncated_corrupt_and_non_raster_inputs() {
        // Zero dimensions.
        assert!(!valid_emoticon_dimensions(&make_png(0, 64)));
        assert!(!valid_emoticon_dimensions(&make_png(64, 0)));
        assert!(!valid_emoticon_dimensions(&make_gif(b"GIF89a", 0, 64)));
        assert!(!valid_emoticon_dimensions(&make_gif(b"GIF89a", 64, 0)));
        assert!(!valid_emoticon_dimensions(&make_webp_vp8(0, 64)));
        assert!(!valid_emoticon_dimensions(&make_webp_vp8(64, 0)));
        assert!(!valid_emoticon_dimensions(&make_jpeg(0xC0, 0, 64)));
        assert!(!valid_emoticon_dimensions(&make_jpeg(0xC0, 64, 0)));

        // Truncated PNG (IHDR missing CRC/fields, missing IEND, truncated trailing chunk) and non-IHDR first chunk.
        let png = make_png(64, 64);
        for len in [0, 8, 16, 24, 32, 33, png.len() - 1] {
            assert!(!valid_emoticon_dimensions(&png[..len]), "PNG trunc {len}");
        }
        let mut bad_png_chunk = make_png(64, 64);
        bad_png_chunk[12..16].copy_from_slice(b"IDAT");
        assert!(!valid_emoticon_dimensions(&bad_png_chunk));

        // Truncated GIF (truncated LSD, truncated image descriptor, truncated sub-block).
        let gif = make_gif(b"GIF89a", 64, 64);
        for len in [0, 6, 10, 12, 13, 20, gif.len() - 2] {
            assert!(!valid_emoticon_dimensions(&gif[..len]), "GIF trunc {len}");
        }

        // Truncated/corrupt WebP (bad start code, interframe bit, bad VP8L sig, truncated RIFF).
        let vp8 = make_webp_vp8(64, 64);
        for len in [0, 12, 19, 25, vp8.len() - 1] {
            assert!(!valid_emoticon_dimensions(&vp8[..len]), "VP8 trunc {len}");
        }
        let mut interframe_vp8 = make_webp_vp8(64, 64);
        interframe_vp8[20] |= 0x01;
        assert!(!valid_emoticon_dimensions(&interframe_vp8));
        let mut bad_start_vp8 = make_webp_vp8(64, 64);
        bad_start_vp8[23] = 0x00;
        assert!(!valid_emoticon_dimensions(&bad_start_vp8));

        let mut bad_sig_vp8l = make_webp_vp8l(64, 64);
        bad_sig_vp8l[20] = 0x00;
        assert!(!valid_emoticon_dimensions(&bad_sig_vp8l));

        let vp8x = make_webp_vp8x(0x00, 64, 64, &[]);
        assert!(!valid_emoticon_dimensions(&vp8x[..vp8x.len() - 1]));

        // Truncated/corrupt JPEG (no SOF, SOS before SOF, bad segment length < 2, short SOF,
        // non-marker byte, truncated segment).
        assert!(!valid_emoticon_dimensions(&[0xFF, 0xD8, 0xFF, 0xD9]));
        assert!(!valid_emoticon_dimensions(&[
            0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x02
        ]));
        assert!(!valid_emoticon_dimensions(&[
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x01
        ]));
        assert!(!valid_emoticon_dimensions(&[
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x06, 8, 0, 1, 0
        ]));
        assert!(!valid_emoticon_dimensions(&[
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x20, 0x00
        ]));
        assert!(!valid_emoticon_dimensions(&[
            0xFF, 0xD8, 0xFF, 0xD8, 0xFF, 0xC0
        ]));
        assert!(!valid_emoticon_dimensions(&[0xFF, 0xD8, 0xFF, 0x00]));
        assert!(!valid_emoticon_dimensions(&[
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x02, 0x12
        ]));

        // Non-raster formats fail closed.
        for non_raster in [
            &b""[..],
            b"<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'/>",
            b"<!DOCTYPE html><html><body>hi</body></html>",
            b"\x00\x00\x00\x14ftypisom\x00\x00\x02\x00isom",
            b"random bytes",
        ] {
            assert!(!valid_emoticon_dimensions(non_raster));
        }
    }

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

    #[test]
    fn sanitize_reaction_shortcode_accepts_safe_ascii_and_rejects_invalid_values() {
        assert_eq!(
            super::sanitize_reaction_shortcode("heart").as_deref(),
            Some(":heart:")
        );
        assert_eq!(
            super::sanitize_reaction_shortcode("  :blob_cat+1-ok:  ").as_deref(),
            Some(":blob_cat+1-ok:")
        );
        let max_len = "a".repeat(super::MAX_REACTION_SHORTCODE_LEN);
        assert_eq!(
            super::sanitize_reaction_shortcode(&max_len).as_deref(),
            Some(format!(":{max_len}:").as_str())
        );

        let too_long = "a".repeat(super::MAX_REACTION_SHORTCODE_LEN + 1);
        for invalid in [
            "",
            "   ",
            "::",
            ":missing_end",
            "missing_start:",
            "::double::",
            ":has space:",
            ":line\nbreak:",
            ":ctrl\x07char:",
            ":emoji_😀:",
            ":slash/bad:",
            "\u{feff}ok\u{feff}",
            "\u{0085}ok\u{0085}",
            too_long.as_str(),
        ] {
            assert_eq!(
                super::sanitize_reaction_shortcode(invalid),
                None,
                "expected None for {invalid:?}"
            );
        }
    }

    #[test]
    fn reaction_extra_content_only_attaches_shortcode_for_valid_mxc_keys() {
        let meta = tungstn_ipc_types::ReactionExtraMetadata {
            shortcode: Some("blobcat".to_owned()),
        };

        let attached = super::reaction_extra_content("mxc://example.org/blobcat", Some(&meta))
            .expect("valid mxc + shortcode attaches extra content");
        assert_eq!(
            attached.get(super::REACTION_SHORTCODE_CONTENT_KEY),
            Some(&serde_json::json!(":blobcat:"))
        );

        assert!(super::reaction_extra_content("👍", Some(&meta)).is_none());
        assert!(super::reaction_extra_content(":blobcat:", Some(&meta)).is_none());
        assert!(super::reaction_extra_content("mxc://example.org/", Some(&meta)).is_none());
        assert!(super::reaction_extra_content("mxc://example.org/blobcat", None).is_none());
        assert!(
            super::reaction_extra_content(
                "mxc://example.org/blobcat",
                Some(&tungstn_ipc_types::ReactionExtraMetadata {
                    shortcode: Some(":bad space:".to_owned()),
                }),
            )
            .is_none()
        );
    }
}

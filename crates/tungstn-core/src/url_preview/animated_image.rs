//! Pure-Rust header and bounds validation plus SSRF-hardened fetching for
//! remote animated GIF and WebP previews.

use std::io;

use url::Url;

use crate::net::ssrf::validate_public_url;

use super::{MAX_URL_BYTES, build_preview_http_client, parse_clean_https_url};

/// Maximum accepted response size (16 MiB) for a remote animated image.
pub const MAX_REMOTE_ANIMATED_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ANIMATED_FRAME_DIM: u32 = 4096;
const MAX_ANIMATED_FRAME_PIXELS: u64 = 16_777_216;
const MAX_ANIMATED_FRAMES: u32 = 512;
const MAX_ANIMATED_TOTAL_PIXELS: u64 = 250_000_000;

/// Typed, privacy-safe failure classification for remote animated image fetches.
///
/// Error messages intentionally exclude URLs, hostnames, paths, and query parameters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum RemoteAnimatedImageError {
    #[error("Remote animated image URL scheme is not supported")]
    UnsupportedScheme,
    #[error("Remote animated image URL is invalid")]
    InvalidUrl,
    #[error("Remote animated image host is blocked")]
    BlockedHost,
    #[error("Remote animated image URL extension is not supported")]
    UnsupportedExtension,
    #[error("Remote animated image redirect blocked")]
    RedirectBlocked,
    #[error("Remote animated image request returned HTTP status {0}")]
    HttpStatus(u16),
    #[error("Remote animated image exceeds byte limit")]
    TooLarge,
    #[error("Remote animated image MIME type is not supported")]
    UnsupportedMime,
    #[error("Remote animated image header is invalid")]
    InvalidImageHeader,
    #[error("Remote animated image frame dimensions exceed limit")]
    FrameTooLarge,
    #[error("Remote animated image frame count exceeds limit")]
    TooManyFrames,
    #[error("Remote animated image total pixel count exceeds limit")]
    TotalPixelLimit,
    #[error("Remote animated image request timed out")]
    Timeout,
    #[error("Remote animated image network error")]
    Network,
}

impl RemoteAnimatedImageError {
    /// Returns a static snake_case diagnostic code safe for logging.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::UnsupportedScheme => "unsupported_scheme",
            Self::InvalidUrl => "invalid_url",
            Self::BlockedHost => "blocked_host",
            Self::UnsupportedExtension => "unsupported_extension",
            Self::RedirectBlocked => "redirect_blocked",
            Self::HttpStatus(_) => "http_status",
            Self::TooLarge => "too_large",
            Self::UnsupportedMime => "unsupported_mime",
            Self::InvalidImageHeader => "invalid_image_header",
            Self::FrameTooLarge => "frame_too_large",
            Self::TooManyFrames => "too_many_frames",
            Self::TotalPixelLimit => "total_pixel_limit",
            Self::Timeout => "timeout",
            Self::Network => "network_error",
        }
    }
}

fn classify_rejected_url(raw: &str) -> RemoteAnimatedImageError {
    if raw.is_empty()
        || raw.len() > MAX_URL_BYTES
        || raw.bytes().any(|b| b <= 0x20 || b == 0x7f || b == b'\\')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return RemoteAnimatedImageError::InvalidUrl;
    }

    let has_https_prefix = raw
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"));
    if !has_https_prefix {
        return match Url::parse(raw) {
            Ok(parsed) if parsed.scheme() != "https" => RemoteAnimatedImageError::UnsupportedScheme,
            _ => RemoteAnimatedImageError::InvalidUrl,
        };
    }

    let authority = raw[8..].split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return RemoteAnimatedImageError::InvalidUrl;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let Some((_, after_bracket)) = rest.split_once(']') else {
            return RemoteAnimatedImageError::InvalidUrl;
        };
        if !after_bracket.is_empty() {
            return RemoteAnimatedImageError::InvalidUrl;
        }
    } else if authority.contains(':')
        || authority.starts_with('.')
        || authority.ends_with('.')
        || authority.contains("..")
    {
        return RemoteAnimatedImageError::InvalidUrl;
    }

    let Ok(url) = Url::parse(raw) else {
        return RemoteAnimatedImageError::InvalidUrl;
    };
    if url.scheme() != "https" {
        return RemoteAnimatedImageError::UnsupportedScheme;
    }
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return RemoteAnimatedImageError::InvalidUrl;
    }
    if url.host().is_none() {
        return RemoteAnimatedImageError::InvalidUrl;
    }
    if validate_public_url(&url, "https").is_err() {
        return RemoteAnimatedImageError::BlockedHost;
    }
    RemoteAnimatedImageError::InvalidUrl
}

fn parse_remote_animated_image_url(
    raw: &str,
) -> std::result::Result<Url, RemoteAnimatedImageError> {
    let url = parse_clean_https_url(raw).map_err(|_| classify_rejected_url(raw))?;
    if !url
        .path()
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("gif") || ext.eq_ignore_ascii_case("webp"))
    {
        return Err(RemoteAnimatedImageError::UnsupportedExtension);
    }
    Ok(url)
}

fn is_public_resolver_rejection(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(err) = current {
        if let Some(io_err) = err.downcast_ref::<io::Error>()
            && io_err.kind() == io::ErrorKind::PermissionDenied
            && matches!(
                io_err.to_string().as_str(),
                "Endpoint has a non-public address" | "Local host name"
            )
        {
            return true;
        }
        current = err.source();
    }
    false
}

fn classify_reqwest_error(error: &reqwest::Error) -> RemoteAnimatedImageError {
    if error.is_timeout() {
        return RemoteAnimatedImageError::Timeout;
    }
    if error.is_builder() || is_public_resolver_rejection(error) {
        return RemoteAnimatedImageError::BlockedHost;
    }
    let message = error.to_string().to_ascii_lowercase();
    if message.contains("length limit") || message.contains("size limit") {
        return RemoteAnimatedImageError::TooLarge;
    }
    RemoteAnimatedImageError::Network
}

fn validate_frame_dimensions(
    width: u32,
    height: u32,
) -> std::result::Result<u64, RemoteAnimatedImageError> {
    if width == 0
        || height == 0
        || width > MAX_ANIMATED_FRAME_DIM
        || height > MAX_ANIMATED_FRAME_DIM
    {
        return Err(RemoteAnimatedImageError::FrameTooLarge);
    }
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or(RemoteAnimatedImageError::FrameTooLarge)?;
    if pixels > MAX_ANIMATED_FRAME_PIXELS {
        return Err(RemoteAnimatedImageError::FrameTooLarge);
    }
    Ok(pixels)
}

fn validate_total_pixels(
    canvas_pixels: u64,
    frames: u32,
    cumulative_frame_pixels: u64,
) -> std::result::Result<(), RemoteAnimatedImageError> {
    let canvas_total = canvas_pixels
        .checked_mul(u64::from(frames))
        .ok_or(RemoteAnimatedImageError::TotalPixelLimit)?;
    if canvas_total > MAX_ANIMATED_TOTAL_PIXELS
        || cumulative_frame_pixels > MAX_ANIMATED_TOTAL_PIXELS
    {
        return Err(RemoteAnimatedImageError::TotalPixelLimit);
    }
    Ok(())
}

fn skip_gif_sub_blocks(
    bytes: &[u8],
    mut pos: usize,
) -> std::result::Result<usize, RemoteAnimatedImageError> {
    loop {
        let &len = bytes
            .get(pos)
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        pos = pos
            .checked_add(1)
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        if len == 0 {
            return Ok(pos);
        }
        pos = pos
            .checked_add(usize::from(len))
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        if pos > bytes.len() {
            return Err(RemoteAnimatedImageError::InvalidImageHeader);
        }
    }
}

fn validate_gif_header_and_bounds(
    bytes: &[u8],
) -> std::result::Result<(), RemoteAnimatedImageError> {
    if bytes.len() < 14 || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }

    let canvas_w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
    let canvas_h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
    let canvas_pixels = validate_frame_dimensions(canvas_w, canvas_h)?;
    let packed = bytes[10];

    let mut pos: usize = 13;
    if packed & 0x80 != 0 {
        let gct_size = 3_usize << ((packed & 0x07) + 1);
        pos = pos
            .checked_add(gct_size)
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        if pos > bytes.len() {
            return Err(RemoteAnimatedImageError::InvalidImageHeader);
        }
    }

    let mut frames: u32 = 0;
    let mut cumulative_frame_pixels: u64 = 0;
    while let Some(&introducer) = bytes.get(pos) {
        pos = pos
            .checked_add(1)
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        match introducer {
            0x3B => break,
            0x2C => {
                let desc_end = pos
                    .checked_add(9)
                    .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
                let desc = bytes
                    .get(pos..desc_end)
                    .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
                frames = frames
                    .checked_add(1)
                    .ok_or(RemoteAnimatedImageError::TooManyFrames)?;
                if frames > MAX_ANIMATED_FRAMES {
                    return Err(RemoteAnimatedImageError::TooManyFrames);
                }
                let frame_w = u32::from(u16::from_le_bytes([desc[4], desc[5]]));
                let frame_h = u32::from(u16::from_le_bytes([desc[6], desc[7]]));
                let frame_pixels = validate_frame_dimensions(frame_w, frame_h)?;
                cumulative_frame_pixels = cumulative_frame_pixels
                    .checked_add(frame_pixels)
                    .ok_or(RemoteAnimatedImageError::TotalPixelLimit)?;
                let local_packed = desc[8];
                pos = desc_end;
                if local_packed & 0x80 != 0 {
                    let lct_size = 3_usize << ((local_packed & 0x07) + 1);
                    pos = pos
                        .checked_add(lct_size)
                        .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
                    if pos > bytes.len() {
                        return Err(RemoteAnimatedImageError::InvalidImageHeader);
                    }
                }
                // Skip 1-byte LZW minimum code size, then sub-blocks.
                if pos >= bytes.len() {
                    return Err(RemoteAnimatedImageError::InvalidImageHeader);
                }
                pos = pos
                    .checked_add(1)
                    .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
                pos = skip_gif_sub_blocks(bytes, pos)?;
            }
            0x21 => {
                // Skip 1-byte extension label, then sub-blocks.
                if pos >= bytes.len() {
                    return Err(RemoteAnimatedImageError::InvalidImageHeader);
                }
                pos = pos
                    .checked_add(1)
                    .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
                pos = skip_gif_sub_blocks(bytes, pos)?;
            }
            _ => return Err(RemoteAnimatedImageError::InvalidImageHeader),
        }
    }

    if frames == 0 {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    validate_total_pixels(canvas_pixels, frames, cumulative_frame_pixels)
}

fn read_riff_chunk(
    bytes: &[u8],
    pos: usize,
    end: usize,
) -> std::result::Result<([u8; 4], &[u8], usize), RemoteAnimatedImageError> {
    let header_end = pos
        .checked_add(8)
        .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
    if header_end > end {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let fourcc = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
    let raw_size = u32::from_le_bytes([
        bytes[pos + 4],
        bytes[pos + 5],
        bytes[pos + 6],
        bytes[pos + 7],
    ]);
    let payload_len =
        usize::try_from(raw_size).map_err(|_| RemoteAnimatedImageError::InvalidImageHeader)?;
    let payload_end = header_end
        .checked_add(payload_len)
        .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
    if payload_end > end {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let next_pos = if payload_end == end {
        end
    } else {
        let padded_len = payload_len
            .checked_add(payload_len & 1)
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        let candidate = header_end
            .checked_add(padded_len)
            .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
        if candidate > end {
            return Err(RemoteAnimatedImageError::InvalidImageHeader);
        }
        candidate
    };
    Ok((fourcc, &bytes[header_end..payload_end], next_pos))
}

fn le24_plus_one(bytes: &[u8]) -> u32 {
    1 + u32::from_le_bytes([bytes[0], bytes[1], bytes[2], 0])
}

fn parse_vp8_dimensions(payload: &[u8]) -> std::result::Result<u64, RemoteAnimatedImageError> {
    if payload.len() < 10 || (payload[0] & 0x01) != 0 || payload[3..6] != [0x9d, 0x01, 0x2a] {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let width = u32::from(u16::from_le_bytes([payload[6], payload[7]]) & 0x3fff);
    let height = u32::from(u16::from_le_bytes([payload[8], payload[9]]) & 0x3fff);
    validate_frame_dimensions(width, height)
}

fn parse_vp8l_dimensions(payload: &[u8]) -> std::result::Result<u64, RemoteAnimatedImageError> {
    if payload.len() < 5 || payload[0] != 0x2f {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
    let width = 1 + (bits & 0x3fff);
    let height = 1 + ((bits >> 14) & 0x3fff);
    validate_frame_dimensions(width, height)
}

fn validate_webp_anmf_chunk(payload: &[u8]) -> std::result::Result<u64, RemoteAnimatedImageError> {
    if payload.len() < 16 {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let frame_w = le24_plus_one(&payload[6..9]);
    let frame_h = le24_plus_one(&payload[9..12]);
    let mut effective_pixels = validate_frame_dimensions(frame_w, frame_h)?;

    let mut sub_pos = 16;
    while sub_pos < payload.len() {
        let (sub_fourcc, sub_payload, next_sub_pos) =
            read_riff_chunk(payload, sub_pos, payload.len())?;
        match &sub_fourcc {
            b"VP8 " => {
                effective_pixels = effective_pixels.max(parse_vp8_dimensions(sub_payload)?);
            }
            b"VP8L" => {
                effective_pixels = effective_pixels.max(parse_vp8l_dimensions(sub_payload)?);
            }
            _ => {}
        }
        sub_pos = next_sub_pos;
    }

    Ok(effective_pixels)
}

fn validate_webp_vp8x(
    bytes: &[u8],
    vp8x_payload: &[u8],
    mut pos: usize,
    riff_end: usize,
) -> std::result::Result<(), RemoteAnimatedImageError> {
    if vp8x_payload.len() < 10 {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let has_animation = (vp8x_payload[0] & 0x02) != 0;
    let canvas_w = le24_plus_one(&vp8x_payload[4..7]);
    let canvas_h = le24_plus_one(&vp8x_payload[7..10]);
    let canvas_pixels = validate_frame_dimensions(canvas_w, canvas_h)?;

    let mut anmf_count: u32 = 0;
    let mut cumulative_frame_pixels: u64 = 0;
    let mut has_still_image_chunk = false;

    while pos < riff_end {
        let (fourcc, payload, next_pos) = read_riff_chunk(bytes, pos, riff_end)?;
        match &fourcc {
            b"ANMF" => {
                anmf_count = anmf_count
                    .checked_add(1)
                    .ok_or(RemoteAnimatedImageError::TooManyFrames)?;
                if anmf_count > MAX_ANIMATED_FRAMES {
                    return Err(RemoteAnimatedImageError::TooManyFrames);
                }
                let frame_pixels = validate_webp_anmf_chunk(payload)?;
                cumulative_frame_pixels = cumulative_frame_pixels
                    .checked_add(frame_pixels)
                    .ok_or(RemoteAnimatedImageError::TotalPixelLimit)?;
            }
            b"VP8 " => {
                has_still_image_chunk = true;
                let frame_pixels = parse_vp8_dimensions(payload)?;
                cumulative_frame_pixels = cumulative_frame_pixels
                    .checked_add(frame_pixels)
                    .ok_or(RemoteAnimatedImageError::TotalPixelLimit)?;
            }
            b"VP8L" => {
                has_still_image_chunk = true;
                let frame_pixels = parse_vp8l_dimensions(payload)?;
                cumulative_frame_pixels = cumulative_frame_pixels
                    .checked_add(frame_pixels)
                    .ok_or(RemoteAnimatedImageError::TotalPixelLimit)?;
            }
            _ => {}
        }
        pos = next_pos;
    }

    if (has_animation && anmf_count == 0) || (anmf_count == 0 && !has_still_image_chunk) {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let frames = anmf_count.max(1);
    validate_total_pixels(canvas_pixels, frames, cumulative_frame_pixels)
}

fn validate_webp_header_and_bounds(
    bytes: &[u8],
) -> std::result::Result<(), RemoteAnimatedImageError> {
    if bytes.len() < 20 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let riff_size_raw = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if riff_size_raw < 4 {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }
    let riff_size =
        usize::try_from(riff_size_raw).map_err(|_| RemoteAnimatedImageError::InvalidImageHeader)?;
    let riff_end = 8_usize
        .checked_add(riff_size)
        .ok_or(RemoteAnimatedImageError::InvalidImageHeader)?;
    if riff_end > bytes.len() {
        return Err(RemoteAnimatedImageError::InvalidImageHeader);
    }

    let (fourcc, payload, next_pos) = read_riff_chunk(bytes, 12, riff_end)?;
    match &fourcc {
        b"VP8 " => {
            let pixels = parse_vp8_dimensions(payload)?;
            validate_total_pixels(pixels, 1, pixels)
        }
        b"VP8L" => {
            let pixels = parse_vp8l_dimensions(payload)?;
            validate_total_pixels(pixels, 1, pixels)
        }
        b"VP8X" => validate_webp_vp8x(bytes, payload, next_pos, riff_end),
        _ => Err(RemoteAnimatedImageError::InvalidImageHeader),
    }
}

pub(crate) fn validate_animated_image_bytes(
    bytes: &[u8],
) -> std::result::Result<(), RemoteAnimatedImageError> {
    match crate::media::detect_image_mime(bytes) {
        "image/gif" => validate_gif_header_and_bounds(bytes),
        "image/webp" => validate_webp_header_and_bounds(bytes),
        _ => Err(RemoteAnimatedImageError::UnsupportedMime),
    }
}

async fn read_animated_image_bytes(
    mut response: reqwest::Response,
) -> std::result::Result<Vec<u8>, RemoteAnimatedImageError> {
    let header_length = response
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| text.trim().parse::<u64>().ok());
    if response
        .content_length()
        .is_some_and(|length| length > MAX_REMOTE_ANIMATED_IMAGE_BYTES as u64)
        || header_length.is_some_and(|length| length > MAX_REMOTE_ANIMATED_IMAGE_BYTES as u64)
    {
        return Err(RemoteAnimatedImageError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| classify_reqwest_error(&err))?
    {
        if chunk.len() > MAX_REMOTE_ANIMATED_IMAGE_BYTES - bytes.len() {
            return Err(RemoteAnimatedImageError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(super) async fn read_animated_image(
    response: reqwest::Response,
) -> std::result::Result<Vec<u8>, RemoteAnimatedImageError> {
    let status = response.status();
    if status.is_redirection() {
        return Err(RemoteAnimatedImageError::RedirectBlocked);
    }
    if !status.is_success() {
        return Err(RemoteAnimatedImageError::HttpStatus(status.as_u16()));
    }
    let bytes = read_animated_image_bytes(response).await?;
    validate_animated_image_bytes(&bytes)?;
    Ok(bytes)
}

/// Fetch and validate an explicitly requested GIF or WebP using the unpooled
/// SSRF-hardened preview transport policy.
pub async fn fetch_remote_animated_image(
    raw: &str,
) -> std::result::Result<Vec<u8>, RemoteAnimatedImageError> {
    let url = parse_remote_animated_image_url(raw)?;
    let client = build_preview_http_client().map_err(|_| RemoteAnimatedImageError::Network)?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|err| classify_reqwest_error(&err))?;
    read_animated_image(response).await
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::exports::http::Response;

    use super::*;

    fn build_gif(canvas_w: u16, canvas_h: u16, frames: &[(u16, u16)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"GIF89a");
        out.extend_from_slice(&canvas_w.to_le_bytes());
        out.extend_from_slice(&canvas_h.to_le_bytes());
        out.push(0x00); // packed (no GCT)
        out.push(0x00); // bg
        out.push(0x00); // aspect
        // Add a NETSCAPE2.0 application extension to cover 0x21 extension skipping.
        out.extend_from_slice(&[0x21, 0xFF, 0x0B]);
        out.extend_from_slice(b"NETSCAPE2.0");
        out.extend_from_slice(&[0x03, 0x01, 0x00, 0x00, 0x00]);
        for &(fw, fh) in frames {
            out.push(0x2C);
            out.extend_from_slice(&0_u16.to_le_bytes()); // left
            out.extend_from_slice(&0_u16.to_le_bytes()); // top
            out.extend_from_slice(&fw.to_le_bytes());
            out.extend_from_slice(&fh.to_le_bytes());
            out.push(0x00); // packed (no LCT)
            out.push(0x02); // LZW min code size
            out.extend_from_slice(&[0x02, 0x4C, 0x01, 0x00]); // minimal sub-block + terminator
        }
        out.push(0x3B);
        out
    }

    fn push_riff_chunk(out: &mut Vec<u8>, fourcc: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(fourcc);
        let size = u32::try_from(payload.len()).expect("chunk fits in u32");
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(payload);
        if !payload.len().is_multiple_of(2) {
            out.push(0x00);
        }
    }

    fn wrap_riff_webp(body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(12 + body.len());
        out.extend_from_slice(b"RIFF");
        let riff_size = u32::try_from(4 + body.len()).expect("riff fits in u32");
        out.extend_from_slice(&riff_size.to_le_bytes());
        out.extend_from_slice(b"WEBP");
        out.extend_from_slice(body);
        out
    }

    fn vp8_payload(width: u16, height: u16) -> Vec<u8> {
        let mut payload = vec![0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a];
        payload.extend_from_slice(&(width & 0x3fff).to_le_bytes());
        payload.extend_from_slice(&(height & 0x3fff).to_le_bytes());
        payload
    }

    fn vp8l_payload(width: u32, height: u32) -> Vec<u8> {
        let bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
        let mut payload = vec![0x2f];
        payload.extend_from_slice(&bits.to_le_bytes());
        payload
    }

    fn push_le24_minus_one(out: &mut Vec<u8>, value: u32) {
        let bytes = (value - 1).to_le_bytes();
        out.extend_from_slice(&bytes[..3]);
    }

    fn vp8x_chunk_payload(flags: u8, canvas_w: u32, canvas_h: u32) -> Vec<u8> {
        let mut payload = vec![flags, 0, 0, 0];
        push_le24_minus_one(&mut payload, canvas_w);
        push_le24_minus_one(&mut payload, canvas_h);
        payload
    }

    fn anmf_chunk_payload(
        frame_w: u32,
        frame_h: u32,
        inner_bitstream: Option<(&[u8; 4], Vec<u8>)>,
    ) -> Vec<u8> {
        let mut payload = vec![0; 6]; // x, y
        push_le24_minus_one(&mut payload, frame_w);
        push_le24_minus_one(&mut payload, frame_h);
        payload.extend_from_slice(&[100, 0, 0, 0]); // duration + flags
        if let Some((fourcc, data)) = inner_bitstream {
            push_riff_chunk(&mut payload, fourcc, &data);
        }
        payload
    }

    #[test]
    fn error_codes_match_expected_snake_case_contract() {
        let cases = [
            (
                RemoteAnimatedImageError::UnsupportedScheme,
                "unsupported_scheme",
            ),
            (RemoteAnimatedImageError::InvalidUrl, "invalid_url"),
            (RemoteAnimatedImageError::BlockedHost, "blocked_host"),
            (
                RemoteAnimatedImageError::UnsupportedExtension,
                "unsupported_extension",
            ),
            (
                RemoteAnimatedImageError::RedirectBlocked,
                "redirect_blocked",
            ),
            (RemoteAnimatedImageError::HttpStatus(404), "http_status"),
            (RemoteAnimatedImageError::TooLarge, "too_large"),
            (
                RemoteAnimatedImageError::UnsupportedMime,
                "unsupported_mime",
            ),
            (
                RemoteAnimatedImageError::InvalidImageHeader,
                "invalid_image_header",
            ),
            (RemoteAnimatedImageError::FrameTooLarge, "frame_too_large"),
            (RemoteAnimatedImageError::TooManyFrames, "too_many_frames"),
            (
                RemoteAnimatedImageError::TotalPixelLimit,
                "total_pixel_limit",
            ),
            (RemoteAnimatedImageError::Timeout, "timeout"),
            (RemoteAnimatedImageError::Network, "network_error"),
        ];
        for (error, expected_code) in cases {
            assert_eq!(error.code(), expected_code);
        }
    }

    #[tokio::test]
    async fn classifies_url_validation_errors_accurately() {
        let long_url = format!("https://example.org/{}.gif", "a".repeat(2050));
        let cases: &[(&str, RemoteAnimatedImageError)] = &[
            (
                "http://example.org/preview.gif",
                RemoteAnimatedImageError::UnsupportedScheme,
            ),
            (
                "ftp://example.org/preview.gif",
                RemoteAnimatedImageError::UnsupportedScheme,
            ),
            (
                "data:image/gif;base64,R0lGODlh",
                RemoteAnimatedImageError::UnsupportedScheme,
            ),
            (
                "https://localhost/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://[::1]/preview.webp",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://[::ffff:127.0.0.1]/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://127.0.0.1/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://10.0.0.1/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://192.0.2.1/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://svc.internal/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://router.home.arpa/preview.gif",
                RemoteAnimatedImageError::BlockedHost,
            ),
            (
                "https://example.org/preview.html",
                RemoteAnimatedImageError::UnsupportedExtension,
            ),
            (
                "https://example.org/preview.png",
                RemoteAnimatedImageError::UnsupportedExtension,
            ),
            (
                "https://example.org/preview.gif/extra",
                RemoteAnimatedImageError::UnsupportedExtension,
            ),
            (
                "https://example.org./preview.gif",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            (
                "https://example.org:443/preview.gif",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            (
                "https://example.org:444/preview.gif",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            (
                "https://user@example.org/preview.gif",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            (
                "https://example.org/pre\\view.gif",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            (
                "https://example.org/preview.gif\n",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            (
                "https://8.8.8.8/preview.gif",
                RemoteAnimatedImageError::InvalidUrl,
            ),
            ("not a url", RemoteAnimatedImageError::InvalidUrl),
            (&long_url, RemoteAnimatedImageError::InvalidUrl),
        ];

        for &(raw, expected) in cases {
            let err = fetch_remote_animated_image(raw)
                .await
                .expect_err(&format!("expected failure for {raw}"));
            assert_eq!(err, expected, "wrong error classification for {raw}");
            assert!(!err.to_string().contains("example.org"));
        }
    }

    #[tokio::test]
    async fn read_animated_image_classifies_http_size_and_mime_errors() {
        let redirect = Response::builder()
            .status(302)
            .header("location", "https://example.org/next.gif")
            .body(build_gif(2, 2, &[(2, 2)]))
            .expect("redirect response");
        assert_eq!(
            read_animated_image(redirect.into()).await,
            Err(RemoteAnimatedImageError::RedirectBlocked)
        );

        for status in [404_u16, 429, 503] {
            let resp = Response::builder()
                .status(status)
                .body("err")
                .expect("status response");
            assert_eq!(
                read_animated_image(resp.into()).await,
                Err(RemoteAnimatedImageError::HttpStatus(status))
            );
        }

        let oversized_header = Response::builder()
            .status(200)
            .header(
                "content-length",
                (MAX_REMOTE_ANIMATED_IMAGE_BYTES + 1).to_string(),
            )
            .body("")
            .expect("oversized header response");
        assert_eq!(
            read_animated_image(oversized_header.into()).await,
            Err(RemoteAnimatedImageError::TooLarge)
        );

        let chunks = futures_util::stream::iter([
            Ok::<_, io::Error>(vec![0_u8; MAX_REMOTE_ANIMATED_IMAGE_BYTES]),
            Ok(vec![0_u8; 1]),
        ]);
        let oversized_stream = Response::new(reqwest::Body::wrap_stream(chunks));
        assert_eq!(
            read_animated_image(oversized_stream.into()).await,
            Err(RemoteAnimatedImageError::TooLarge)
        );

        let html = Response::new("<html>not an image</html>");
        assert_eq!(
            read_animated_image(html.into()).await,
            Err(RemoteAnimatedImageError::UnsupportedMime)
        );

        let png = Response::new(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A][..]);
        assert_eq!(
            read_animated_image(png.into()).await,
            Err(RemoteAnimatedImageError::UnsupportedMime)
        );

        let valid_gif = build_gif(4, 4, &[(4, 4)]);
        let ok_resp = Response::new(valid_gif.clone());
        assert_eq!(read_animated_image(ok_resp.into()).await, Ok(valid_gif));
    }

    #[test]
    fn gif_validator_accepts_valid_single_and_multiframe_including_behance_size() {
        assert_eq!(
            validate_animated_image_bytes(&build_gif(1, 1, &[(1, 1)])),
            Ok(())
        );
        // 1400x1400 x 50 = 98,000,000 pixels (real-world Behance GIF from live repro).
        let frames = vec![(1400, 1400); 50];
        assert_eq!(
            validate_animated_image_bytes(&build_gif(1400, 1400, &frames)),
            Ok(())
        );
        // GIF87a with Global Color Table and Local Color Table.
        let mut gif87 = b"GIF87a".to_vec();
        gif87.extend_from_slice(&4_u16.to_le_bytes());
        gif87.extend_from_slice(&4_u16.to_le_bytes());
        gif87.push(0x80); // GCT present, size = 3 * 2 = 6 bytes
        gif87.extend_from_slice(&[0x00, 0x00]);
        gif87.extend_from_slice(&[0; 6]); // GCT
        gif87.push(0x2C);
        gif87.extend_from_slice(&[0, 0, 0, 0, 4, 0, 4, 0, 0x80]); // LCT size = 6 bytes
        gif87.extend_from_slice(&[0; 6]); // LCT
        gif87.extend_from_slice(&[0x02, 0x01, 0x00, 0x00, 0x3B]);
        assert_eq!(validate_animated_image_bytes(&gif87), Ok(()));
    }

    #[test]
    fn gif_validator_rejects_oversized_dims_frames_pixels_and_truncated_headers() {
        assert_eq!(
            validate_animated_image_bytes(&build_gif(0, 10, &[(1, 1)])),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );
        assert_eq!(
            validate_animated_image_bytes(&build_gif(10, 0, &[(1, 1)])),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );
        assert_eq!(
            validate_animated_image_bytes(&build_gif(4097, 10, &[(1, 1)])),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );
        assert_eq!(
            validate_animated_image_bytes(&build_gif(10, 4097, &[(1, 1)])),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );
        assert_eq!(
            validate_animated_image_bytes(&build_gif(10, 10, &[(4097, 10)])),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );
        assert_eq!(
            validate_animated_image_bytes(&build_gif(10, 10, &[(0, 10)])),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        let too_many = vec![(1, 1); 513];
        assert_eq!(
            validate_animated_image_bytes(&build_gif(1, 1, &too_many)),
            Err(RemoteAnimatedImageError::TooManyFrames)
        );

        // Canvas total pixel bomb: 4096 * 4096 * 15 = 251,658,240 > 250,000,000.
        let canvas_bomb = vec![(1, 1); 15];
        assert_eq!(
            validate_animated_image_bytes(&build_gif(4096, 4096, &canvas_bomb)),
            Err(RemoteAnimatedImageError::TotalPixelLimit)
        );

        // Subframe cumulative pixel bomb on a 1x1 canvas: 15 * 4096 * 4096 > 250,000,000.
        let subframe_bomb = vec![(4096, 4096); 15];
        assert_eq!(
            validate_animated_image_bytes(&build_gif(1, 1, &subframe_bomb)),
            Err(RemoteAnimatedImageError::TotalPixelLimit)
        );

        // Zero frames.
        assert_eq!(
            validate_animated_image_bytes(&build_gif(4, 4, &[])),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );
        // Short header.
        assert_eq!(
            validate_animated_image_bytes(b"GIF89a\x01\x00\x01\x00\x00\x00"),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );
        // Truncated GCT.
        let mut bad_gct = b"GIF89a\x01\x00\x01\x00\x87\x00\x00\x3B".to_vec();
        assert_eq!(
            validate_animated_image_bytes(&bad_gct),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );
        // Unexpected block introducer.
        bad_gct[10] = 0x00;
        bad_gct[13] = 0x99;
        assert_eq!(
            validate_animated_image_bytes(&bad_gct),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );
        // Truncated mid-sub-block.
        let mut trunc = build_gif(4, 4, &[(4, 4)]);
        trunc.truncate(trunc.len() - 3);
        assert_eq!(
            validate_animated_image_bytes(&trunc),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );
    }

    #[test]
    fn webp_validator_accepts_valid_vp8_vp8l_and_animated_vp8x() {
        let mut vp8_body = Vec::new();
        push_riff_chunk(&mut vp8_body, b"VP8 ", &vp8_payload(320, 240));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&vp8_body)),
            Ok(())
        );

        let mut vp8l_body = Vec::new();
        push_riff_chunk(&mut vp8l_body, b"VP8L", &vp8l_payload(640, 480));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&vp8l_body)),
            Ok(())
        );

        // Minimal 25-byte VP8L without trailing odd pad byte.
        let mut minimal_vp8l = b"RIFF".to_vec();
        minimal_vp8l.extend_from_slice(&17_u32.to_le_bytes());
        minimal_vp8l.extend_from_slice(b"WEBP");
        minimal_vp8l.extend_from_slice(b"VP8L");
        minimal_vp8l.extend_from_slice(&5_u32.to_le_bytes());
        minimal_vp8l.extend_from_slice(&vp8l_payload(16, 16));
        assert_eq!(minimal_vp8l.len(), 25);
        assert_eq!(validate_animated_image_bytes(&minimal_vp8l), Ok(()));

        // Animated VP8X + ANMF (with inner VP8L and VP8 bitstreams).
        let mut anim_body = Vec::new();
        push_riff_chunk(&mut anim_body, b"VP8X", &vp8x_chunk_payload(0x02, 400, 300));
        push_riff_chunk(
            &mut anim_body,
            b"ANMF",
            &anmf_chunk_payload(400, 300, Some((b"VP8L", vp8l_payload(400, 300)))),
        );
        push_riff_chunk(
            &mut anim_body,
            b"ANMF",
            &anmf_chunk_payload(400, 300, Some((b"VP8 ", vp8_payload(400, 300)))),
        );
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&anim_body)),
            Ok(())
        );

        // Non-animated VP8X with top-level VP8 chunk.
        let mut still_vp8x = Vec::new();
        push_riff_chunk(
            &mut still_vp8x,
            b"VP8X",
            &vp8x_chunk_payload(0x00, 200, 100),
        );
        push_riff_chunk(&mut still_vp8x, b"VP8 ", &vp8_payload(200, 100));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&still_vp8x)),
            Ok(())
        );
    }

    #[test]
    fn webp_validator_rejects_oversized_spoofed_overflowing_and_malformed_containers() {
        // Oversized VP8 & VP8L dims.
        let mut big_vp8 = Vec::new();
        push_riff_chunk(&mut big_vp8, b"VP8 ", &vp8_payload(4097, 10));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&big_vp8)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        let mut zero_vp8 = Vec::new();
        push_riff_chunk(&mut zero_vp8, b"VP8 ", &vp8_payload(0, 10));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&zero_vp8)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        let mut big_vp8l = Vec::new();
        push_riff_chunk(&mut big_vp8l, b"VP8L", &vp8l_payload(10, 4097));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&big_vp8l)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        // Oversized VP8X canvas.
        let mut big_canvas = Vec::new();
        push_riff_chunk(
            &mut big_canvas,
            b"VP8X",
            &vp8x_chunk_payload(0x02, 4097, 10),
        );
        push_riff_chunk(&mut big_canvas, b"ANMF", &anmf_chunk_payload(10, 10, None));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&big_canvas)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        // Oversized ANMF header dimensions.
        let mut big_anmf = Vec::new();
        push_riff_chunk(&mut big_anmf, b"VP8X", &vp8x_chunk_payload(0x02, 10, 10));
        push_riff_chunk(&mut big_anmf, b"ANMF", &anmf_chunk_payload(4097, 10, None));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&big_anmf)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        // Header-spoofing bomb: ANMF header claims 10x10, inner VP8L claims 4097x10.
        let mut spoofed_inner = Vec::new();
        push_riff_chunk(
            &mut spoofed_inner,
            b"VP8X",
            &vp8x_chunk_payload(0x02, 10, 10),
        );
        push_riff_chunk(
            &mut spoofed_inner,
            b"ANMF",
            &anmf_chunk_payload(10, 10, Some((b"VP8L", vp8l_payload(4097, 10)))),
        );
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&spoofed_inner)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        // Header-spoofing cumulative pixel bomb: 1x1 canvas, 1x1 ANMF headers, 15x inner 4096x4096 VP8.
        let mut spoofed_pixels = Vec::new();
        push_riff_chunk(
            &mut spoofed_pixels,
            b"VP8X",
            &vp8x_chunk_payload(0x02, 1, 1),
        );
        for _ in 0..15 {
            push_riff_chunk(
                &mut spoofed_pixels,
                b"ANMF",
                &anmf_chunk_payload(1, 1, Some((b"VP8 ", vp8_payload(4096, 4096)))),
            );
        }
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&spoofed_pixels)),
            Err(RemoteAnimatedImageError::TotalPixelLimit)
        );

        // Non-animated VP8X with spoofed top-level VP8 > 4096.
        let mut spoofed_still = Vec::new();
        push_riff_chunk(
            &mut spoofed_still,
            b"VP8X",
            &vp8x_chunk_payload(0x00, 10, 10),
        );
        push_riff_chunk(&mut spoofed_still, b"VP8 ", &vp8_payload(4097, 10));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&spoofed_still)),
            Err(RemoteAnimatedImageError::FrameTooLarge)
        );

        // > 512 ANMF frames.
        let mut many_frames = Vec::new();
        push_riff_chunk(&mut many_frames, b"VP8X", &vp8x_chunk_payload(0x02, 2, 2));
        for _ in 0..513 {
            push_riff_chunk(&mut many_frames, b"ANMF", &anmf_chunk_payload(2, 2, None));
        }
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&many_frames)),
            Err(RemoteAnimatedImageError::TooManyFrames)
        );

        // Total pixel limit on canvas.
        let mut total_bomb = Vec::new();
        push_riff_chunk(
            &mut total_bomb,
            b"VP8X",
            &vp8x_chunk_payload(0x02, 4096, 4096),
        );
        for _ in 0..15 {
            push_riff_chunk(&mut total_bomb, b"ANMF", &anmf_chunk_payload(1, 1, None));
        }
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&total_bomb)),
            Err(RemoteAnimatedImageError::TotalPixelLimit)
        );

        // Animated VP8X with 0 ANMF chunks -> InvalidImageHeader.
        let mut empty_anim = Vec::new();
        push_riff_chunk(&mut empty_anim, b"VP8X", &vp8x_chunk_payload(0x02, 16, 16));
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&empty_anim)),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );

        // Bad VP8 sync bytes.
        let mut bad_sync = Vec::new();
        push_riff_chunk(
            &mut bad_sync,
            b"VP8 ",
            &[0, 0, 0, 0x00, 0x00, 0x00, 1, 0, 1, 0],
        );
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&bad_sync)),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );

        // Unknown leading FourCC.
        let mut unknown_fourcc = Vec::new();
        push_riff_chunk(&mut unknown_fourcc, b"JUNK", &[0; 12]);
        assert_eq!(
            validate_animated_image_bytes(&wrap_riff_webp(&unknown_fourcc)),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );

        // Overflowing RIFF size (u32::MAX) and truncated RIFF container.
        let mut overflow_riff = b"RIFF\xff\xff\xff\xffWEBPVP8 \x0a\x00\x00\x00".to_vec();
        overflow_riff.extend_from_slice(&vp8_payload(10, 10));
        assert_eq!(
            validate_animated_image_bytes(&overflow_riff),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );

        // Overflowing chunk length (u32::MAX).
        let mut overflow_chunk = b"RIFF".to_vec();
        overflow_chunk.extend_from_slice(&20_u32.to_le_bytes());
        overflow_chunk.extend_from_slice(b"WEBP");
        overflow_chunk.extend_from_slice(b"VP8X");
        overflow_chunk.extend_from_slice(&u32::MAX.to_le_bytes());
        overflow_chunk.extend_from_slice(&[0; 12]);
        assert_eq!(
            validate_animated_image_bytes(&overflow_chunk),
            Err(RemoteAnimatedImageError::InvalidImageHeader)
        );
    }
}

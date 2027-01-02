//! Fail-closed container bounds validation for soundboard audio clips.
//!
//! Soundboard clips are bounded at 512 KiB on upload and 1 MiB on download,
//! which still leaves room for compressed "audio decompression bombs" (for
//! example, a tiny FLAC with constant subframes, an ID3v2+FLAC polyglot, a
//! trailing APEv2 tag smuggling MPEG frames, a Matroska/WebM stream using
//! `ContentEncodings` header-stripping or `SeekHead` cluster reordering, or a
//! low-sample-rate Vorbis stream expanding under Web Audio's 48 kHz resampling
//! inside `AudioContext.decodeAudioData()`).
//!
//! This module inspects the 5 mathematically bounded soundboard container
//! families (`audio/ogg`, `audio/mpeg`, `audio/webm`, `audio/wav`,
//! `audio/flac`) with zero external decoder dependencies and rejects any
//! payload that is structurally invalid, ambiguous/duplicated, uses an
//! unsupported codec or content-encoding transform, exceeds
//! [`MAX_SOUNDBOARD_DURATION_SECONDS`] (16 s), or expands beyond
//! [`MAX_SOUNDBOARD_DECODED_PCM_BYTES`] (16 MiB float32 PCM at
//! `sample_rate.max(48_000)`).
//!
//! Raw `audio/mp4` (M4A/AAC) clips are intentionally rejected here because ISO
//! BMFF sample tables cannot bound concatenated silent AAC `raw_data_block`s
//! packed inside a single `stsz` sample without full AAC bitstream decoding;
//! local `.m4a` uploads are transparently re-encoded in the upload trimmer.

use crate::media::detect_audio_mime;

/// Hard upper bound on decoded soundboard clip duration (15 s spec cap + 1 s
/// encoder-padding / pre-skip tolerance).
pub(crate) const MAX_SOUNDBOARD_DURATION_SECONDS: u64 = 16;

/// Hard upper bound on decoded soundboard duration in nanoseconds.
const MAX_SOUNDBOARD_DURATION_NS: u128 = (MAX_SOUNDBOARD_DURATION_SECONDS as u128) * 1_000_000_000;

/// Hard upper bound on decoded float32 PCM bytes (`frames * channels * 4`).
pub(crate) const MAX_SOUNDBOARD_DECODED_PCM_BYTES: u64 = 16 * 1024 * 1024;

/// Output sample-rate floor assumed for Web Audio `AudioContext.decodeAudioData()`
/// resampling so low-rate (e.g. 8 kHz) streams cannot bypass decoded RAM caps.
const WEBAUDIO_RESAMPLE_FLOOR_HZ: u32 = 48_000;

/// Conservative worst-case duration and PCM bounds for Vorbis packet counts
/// when container granule/timestamps could be forged while individual frames
/// vary between `blocksize_0` and `blocksize_1`.
const MAX_VORBIS_UPPER_DURATION_NS: u128 = 64_000_000_000;
const MAX_VORBIS_UPPER_PCM_BYTES: u64 = 32 * 1024 * 1024;

const MAX_SOUNDBOARD_CHANNELS: u32 = 8;
const MAX_SOUNDBOARD_SAMPLE_RATE: u32 = 192_000;
const MAX_MP3_LEADING_ZERO_BYTES: usize = 64;
const MAX_MP3_UNPARSED_BYTES: usize = 128;
const MAX_APEV2_TAG_BYTES: usize = 4_096;

/// Reason a soundboard audio buffer failed structural or decoded-size bounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SoundboardAudioBoundsError {
    /// Payload is truncated, corrupt, or uses an unsupported container/codec.
    UnsupportedContainer(&'static str),
    /// Payload expands past the allowed duration or decoded float32 PCM ceiling.
    ExceedsBounds(&'static str),
}

/// Detect the allowlisted audio MIME type AND verify fail-closed container
/// duration and decoded float32 PCM bounds.
pub(crate) fn validate_soundboard_audio_container(
    bytes: &[u8],
) -> Result<&'static str, SoundboardAudioBoundsError> {
    let Some(mime) = detect_audio_mime(bytes) else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Soundboard clip is not an allowlisted audio format",
        ));
    };

    match mime {
        "audio/wav" => validate_wav_bounds(bytes)?,
        "audio/flac" => validate_flac_bounds(bytes)?,
        "audio/ogg" => validate_ogg_bounds(bytes)?,
        "audio/mpeg" => validate_mp3_bounds(bytes)?,
        "audio/webm" => validate_webm_bounds(bytes)?,
        "audio/mp4" => {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "MP4/M4A soundboard clips are not supported; use OGG/Opus, WebM, MP3, WAV, or FLAC",
            ));
        }
        _ => {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Soundboard clip is not an allowlisted audio format",
            ));
        }
    }

    Ok(mime)
}

fn resampled_pcm_bytes(frames: u64, sample_rate: u32, channels: u32) -> u64 {
    let effective_sr = sample_rate.max(WEBAUDIO_RESAMPLE_FLOOR_HZ);
    let resampled_frames =
        (u128::from(frames) * u128::from(effective_sr)).div_ceil(u128::from(sample_rate.max(1)));
    let pcm = resampled_frames
        .saturating_mul(u128::from(channels))
        .saturating_mul(4);
    u64::try_from(pcm).unwrap_or(u64::MAX)
}

fn check_sample_bounds(
    frames: u64,
    sample_rate: u32,
    channels: u32,
) -> Result<(), SoundboardAudioBoundsError> {
    if sample_rate == 0 || sample_rate > MAX_SOUNDBOARD_SAMPLE_RATE {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Soundboard clip has an unsupported audio sample rate",
        ));
    }
    if channels == 0 || channels > MAX_SOUNDBOARD_CHANNELS {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Soundboard clip has an unsupported channel count",
        ));
    }
    if frames == 0 {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Soundboard clip contains no audio samples",
        ));
    }
    let max_frames = u64::from(sample_rate).saturating_mul(MAX_SOUNDBOARD_DURATION_SECONDS);
    if frames > max_frames {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard clip exceeds the maximum allowed audio duration",
        ));
    }
    let pcm_bytes = resampled_pcm_bytes(frames, sample_rate, channels);
    if pcm_bytes > MAX_SOUNDBOARD_DECODED_PCM_BYTES {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard clip decoded PCM size exceeds safety limit",
        ));
    }
    Ok(())
}

fn check_duration_and_pcm(
    duration_ns: u128,
    pcm_bytes: u64,
) -> Result<(), SoundboardAudioBoundsError> {
    if duration_ns == 0 || pcm_bytes == 0 {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Soundboard clip contains no audio samples",
        ));
    }
    if duration_ns > MAX_SOUNDBOARD_DURATION_NS {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard clip exceeds the maximum allowed audio duration",
        ));
    }
    if pcm_bytes > MAX_SOUNDBOARD_DECODED_PCM_BYTES {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard clip decoded PCM size exceeds safety limit",
        ));
    }
    Ok(())
}

fn check_vorbis_upper_bounds(
    upper_duration_ns: u128,
    upper_pcm_bytes: u64,
) -> Result<(), SoundboardAudioBoundsError> {
    if upper_duration_ns > MAX_VORBIS_UPPER_DURATION_NS {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard Vorbis clip exceeds maximum worst-case duration",
        ));
    }
    if upper_pcm_bytes > MAX_VORBIS_UPPER_PCM_BYTES {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard Vorbis clip exceeds decoded PCM safety limit",
        ));
    }
    Ok(())
}

// ── WAV ───────────────────────────────────────────────────────────────────────

fn validate_wav_bounds(bytes: &[u8]) -> Result<(), SoundboardAudioBoundsError> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Invalid WAV header",
        ));
    }

    let mut fmt_channels: Option<u32> = None;
    let mut fmt_sample_rate: Option<u32> = None;
    let mut fmt_block_align: Option<u32> = None;
    let mut data_bytes: Option<u64> = None;
    let mut data_truncated = false;

    let mut offset = 12usize;
    let mut chunks_seen = 0usize;
    while offset + 8 <= bytes.len() {
        chunks_seen += 1;
        if chunks_seen > 512 {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "WAV container contains too many chunks",
            ));
        }

        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]);
        let data_start = offset + 8;
        let remaining = bytes.len() - data_start;

        if chunk_id == b"fmt " {
            if fmt_channels.is_some() {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WAV container contains duplicate fmt chunks",
                ));
            }
            if data_bytes.is_some() {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WAV fmt chunk must precede data chunk",
                ));
            }
            let Ok(chunk_len) = usize::try_from(chunk_size) else {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Invalid WAV fmt chunk size",
                ));
            };
            if chunk_len < 16 || chunk_len > remaining {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Truncated WAV fmt chunk",
                ));
            }
            let fmt = &bytes[data_start..data_start + chunk_len];
            let audio_format = u16::from_le_bytes([fmt[0], fmt[1]]);
            let channels = u32::from(u16::from_le_bytes([fmt[2], fmt[3]]));
            let sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
            let block_align = u32::from(u16::from_le_bytes([fmt[12], fmt[13]]));
            let bits_per_sample = u32::from(u16::from_le_bytes([fmt[14], fmt[15]]));

            let supported_format = match audio_format {
                1 | 3 | 6 | 7 => true,
                0xFFFE if chunk_len >= 40 => {
                    // WAVE_FORMAT_EXTENSIBLE subformat GUID prefix: PCM (1) or IEEE float (3).
                    let sub_tag = u16::from_le_bytes([fmt[24], fmt[25]]);
                    (sub_tag == 1 || sub_tag == 3)
                        && fmt[26..40]
                            == [
                                0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00,
                                0x38, 0x9B, 0x71,
                            ]
                }
                _ => false,
            };
            if !supported_format {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Unsupported WAV audio encoding",
                ));
            }
            if channels == 0
                || channels > MAX_SOUNDBOARD_CHANNELS
                || sample_rate == 0
                || sample_rate > MAX_SOUNDBOARD_SAMPLE_RATE
                || bits_per_sample == 0
                || block_align == 0
                || block_align < channels.saturating_mul(bits_per_sample.div_ceil(8))
            {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Invalid WAV format parameters",
                ));
            }

            fmt_channels = Some(channels);
            fmt_sample_rate = Some(sample_rate);
            fmt_block_align = Some(block_align);
        } else if chunk_id == b"data" {
            if fmt_channels.is_none() {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WAV data chunk appeared before fmt chunk",
                ));
            }
            if data_bytes.is_some() {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WAV container contains duplicate data chunks",
                ));
            }
            data_bytes = Some(u64::from(chunk_size));
            if usize::try_from(chunk_size)
                .ok()
                .is_none_or(|len| len > remaining)
            {
                data_truncated = true;
                break;
            }
        } else if usize::try_from(chunk_size)
            .ok()
            .is_none_or(|len| len > remaining)
        {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated WAV chunk",
            ));
        }

        let Ok(chunk_len) = usize::try_from(chunk_size) else {
            break;
        };
        let padded = chunk_len.checked_add(chunk_len & 1).ok_or(
            SoundboardAudioBoundsError::UnsupportedContainer("WAV chunk size overflow"),
        )?;
        offset = data_start.checked_add(padded).ok_or(
            SoundboardAudioBoundsError::UnsupportedContainer("WAV chunk offset overflow"),
        )?;
    }

    let (Some(channels), Some(sample_rate), Some(block_align), Some(total_data_bytes)) =
        (fmt_channels, fmt_sample_rate, fmt_block_align, data_bytes)
    else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "WAV container is missing fmt or data chunk",
        ));
    };

    let frames = total_data_bytes / u64::from(block_align);
    check_sample_bounds(frames, sample_rate, channels)?;
    if data_truncated {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Truncated or unbounded WAV data chunk",
        ));
    }
    Ok(())
}

// ── FLAC ──────────────────────────────────────────────────────────────────────

fn flac_crc8(bytes: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &byte in bytes {
        crc ^= byte;
        for _ in 0..8 {
            if crc & 0x80 != 0 {
                crc = (crc << 1) ^ 0x07;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

fn parse_flac_utf8_number(bytes: &[u8]) -> Option<(u64, usize)> {
    let first = *bytes.first()?;
    if first & 0x80 == 0 {
        return Some((u64::from(first), 1));
    }
    let len = first.leading_ones() as usize;
    if !(2..=7).contains(&len) || bytes.len() < len {
        return None;
    }
    let mask = if len == 7 { 0 } else { (1u8 << (7 - len)) - 1 };
    let mut value = u64::from(first & mask);
    for &cont in &bytes[1..len] {
        if cont & 0xC0 != 0x80 {
            return None;
        }
        value = (value << 6) | u64::from(cont & 0x3F);
    }
    Some((value, len))
}

struct FlacFrameHeader {
    header_len: usize,
    block_size: u64,
    sample_rate: u32,
    channels: u32,
}

fn parse_flac_frame_header(bytes: &[u8], stream_sample_rate: u32) -> Option<FlacFrameHeader> {
    if bytes.len() < 6 || bytes[0] != 0xFF || (bytes[1] & 0xFE) != 0xF8 {
        return None;
    }
    let bs_code = bytes[2] >> 4;
    let sr_code = bytes[2] & 0x0F;
    let ch_assign = bytes[3] >> 4;
    let sample_size_code = (bytes[3] >> 1) & 0x07;
    let reserved = bytes[3] & 0x01;
    if bs_code == 0
        || sr_code == 0x0F
        || sample_size_code == 3
        || sample_size_code == 7
        || reserved != 0
    {
        return None;
    }
    let channels = match ch_assign {
        0..=7 => u32::from(ch_assign) + 1,
        8..=10 => 2,
        _ => return None,
    };

    let (_, utf8_len) = parse_flac_utf8_number(&bytes[4..])?;
    let mut pos = 4 + utf8_len;

    let block_size = match bs_code {
        1 => 192u64,
        2..=5 => 576u64 << (bs_code - 2),
        6 => {
            let raw = *bytes.get(pos)?;
            pos += 1;
            u64::from(raw) + 1
        }
        7 => {
            let b0 = *bytes.get(pos)?;
            let b1 = *bytes.get(pos + 1)?;
            pos += 2;
            u64::from(u16::from_be_bytes([b0, b1])) + 1
        }
        8..=15 => 256u64 << (bs_code - 8),
        _ => return None,
    };

    let sample_rate = match sr_code {
        0 => stream_sample_rate,
        1 => 88_200,
        2 => 176_400,
        3 => 192_000,
        4 => 8_000,
        5 => 16_000,
        6 => 22_050,
        7 => 24_000,
        8 => 32_000,
        9 => 44_100,
        10 => 48_000,
        11 => 96_000,
        12 => {
            let raw = *bytes.get(pos)?;
            pos += 1;
            u32::from(raw) * 1_000
        }
        13 => {
            let b0 = *bytes.get(pos)?;
            let b1 = *bytes.get(pos + 1)?;
            pos += 2;
            u32::from(u16::from_be_bytes([b0, b1]))
        }
        14 => {
            let b0 = *bytes.get(pos)?;
            let b1 = *bytes.get(pos + 1)?;
            pos += 2;
            u32::from(u16::from_be_bytes([b0, b1])) * 10
        }
        _ => return None,
    };
    if sample_rate == 0 || sample_rate > MAX_SOUNDBOARD_SAMPLE_RATE {
        return None;
    }

    let expected_crc = *bytes.get(pos)?;
    if flac_crc8(&bytes[..pos]) != expected_crc {
        return None;
    }

    Some(FlacFrameHeader {
        header_len: pos + 1,
        block_size,
        sample_rate,
        channels,
    })
}

fn validate_flac_bounds(bytes: &[u8]) -> Result<(), SoundboardAudioBoundsError> {
    if bytes.len() < 42 || &bytes[0..4] != b"fLaC" {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Invalid or truncated FLAC header",
        ));
    }

    let first_block_type = bytes[4] & 0x7F;
    let first_block_len =
        (usize::from(bytes[5]) << 16) | (usize::from(bytes[6]) << 8) | usize::from(bytes[7]);
    if first_block_type != 0 || first_block_len != 34 {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "FLAC stream is missing valid STREAMINFO metadata block",
        ));
    }

    let info = &bytes[8..42];
    let min_block_size = u16::from_be_bytes([info[0], info[1]]);
    let max_block_size = u16::from_be_bytes([info[2], info[3]]);
    if min_block_size < 16 || max_block_size < min_block_size {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "FLAC STREAMINFO block size range is invalid",
        ));
    }

    let packed = u64::from_be_bytes([
        info[10], info[11], info[12], info[13], info[14], info[15], info[16], info[17],
    ]);
    let sample_rate = ((packed >> 44) & 0xF_FFFF) as u32;
    let channels = (((packed >> 41) & 0x07) as u32) + 1;
    let total_samples = packed & 0xF_FFFF_FFFF;

    // Require bounded STREAMINFO total_samples and verify header limits immediately.
    check_sample_bounds(total_samples, sample_rate, channels)?;

    // Walk metadata blocks to locate the start of audio frames.
    let mut pos = 4usize;
    let mut blocks = 0usize;
    loop {
        blocks += 1;
        if blocks > 128 || pos + 4 > bytes.len() {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed FLAC metadata block chain",
            ));
        }
        let header_byte = bytes[pos];
        let is_last = header_byte & 0x80 != 0;
        let block_type = header_byte & 0x7F;
        if block_type == 127 || (blocks > 1 && block_type == 0) {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Invalid or duplicate FLAC metadata block",
            ));
        }
        let block_len = (usize::from(bytes[pos + 1]) << 16)
            | (usize::from(bytes[pos + 2]) << 8)
            | usize::from(bytes[pos + 3]);
        pos = pos
            .checked_add(4)
            .and_then(|next| next.checked_add(block_len))
            .filter(|&end| end <= bytes.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated FLAC metadata block",
            ))?;
        if is_last {
            break;
        }
    }

    let audio_bytes = &bytes[pos..];
    let Some(first_frame) = parse_flac_frame_header(audio_bytes, sample_rate) else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "FLAC stream is missing a valid initial audio frame",
        ));
    };
    if first_frame.channels != channels || first_frame.sample_rate != sample_rate {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "FLAC audio frame parameters disagree with STREAMINFO",
        ));
    }

    // Scan remaining audio bytes for EVERY CRC-8-verified FLAC frame header
    // (including frames whose sample rate or channel count differs from STREAMINFO)
    // so neither spoofed STREAMINFO nor mid-stream parameter switching can hide a bomb.
    let mut observed_duration_ns =
        (u128::from(first_frame.block_size) * 1_000_000_000) / u128::from(first_frame.sample_rate);
    let mut observed_pcm_bytes = resampled_pcm_bytes(
        first_frame.block_size,
        first_frame.sample_rate,
        first_frame.channels,
    );
    check_duration_and_pcm(observed_duration_ns, observed_pcm_bytes)?;

    let mut scan = first_frame.header_len;
    while scan + 6 <= audio_bytes.len() {
        if audio_bytes[scan] == 0xFF
            && (audio_bytes[scan + 1] & 0xFE) == 0xF8
            && let Some(frame) = parse_flac_frame_header(&audio_bytes[scan..], sample_rate)
        {
            let frame_ns =
                (u128::from(frame.block_size) * 1_000_000_000) / u128::from(frame.sample_rate);
            let frame_pcm =
                resampled_pcm_bytes(frame.block_size, frame.sample_rate, frame.channels);
            observed_duration_ns = observed_duration_ns.saturating_add(frame_ns);
            observed_pcm_bytes = observed_pcm_bytes.saturating_add(frame_pcm);
            check_duration_and_pcm(observed_duration_ns, observed_pcm_bytes)?;
            scan += frame.header_len;
        } else {
            scan += 1;
        }
    }

    Ok(())
}

// ── Opus packet TOC duration helper (shared by Ogg Opus & WebM Opus) ──────────

/// Return exact 48 kHz sample count of an Opus packet from its RFC 6716 TOC
/// header (plus frame-count byte when `c == 3`).
fn opus_packet_samples(packet: &[u8]) -> Option<u64> {
    let toc = *packet.first()?;
    let config = toc >> 3;
    let c = toc & 0x03;

    let frame_samples: u64 = match config {
        // SILK-only (NB/MB/WB): 10, 20, 40, 60 ms
        0..=11 => match config % 4 {
            0 => 480,
            1 => 960,
            2 => 1_920,
            _ => 2_880,
        },
        // Hybrid (SWB/FB): 10, 20 ms
        12..=15 => match (config - 12) % 2 {
            0 => 480,
            _ => 960,
        },
        // CELT-only (NB/WB/SWB/FB): 2.5, 5, 10, 20 ms
        _ => match (config - 16) % 4 {
            0 => 120,
            1 => 240,
            2 => 480,
            _ => 960,
        },
    };

    let frame_count: u64 = match c {
        0 => 1,
        1 | 2 => 2,
        _ => {
            let count = u64::from(*packet.get(1)? & 0x3F);
            if !(1..=48).contains(&count) {
                return None;
            }
            count
        }
    };

    Some(frame_samples * frame_count)
}

// ── Ogg (Opus / Vorbis) ───────────────────────────────────────────────────────

#[derive(Clone, Copy)]
enum OggCodec {
    Opus { pre_skip: u64 },
    Vorbis { blocksize_0: u64, blocksize_1: u64 },
}

struct OggStreamSummary {
    duration_ns: u128,
    pcm_bytes: u64,
    vorbis_upper_duration_ns: u128,
    vorbis_upper_pcm_bytes: u64,
}

struct OggStreamState {
    serial: u32,
    codec: OggCodec,
    channels: u32,
    sample_rate: u32,
    max_granule: Option<u64>,
    packets_seen: u64,
    opus_toc_samples: u64,
    vorbis_audio_packets: u64,
    in_packet: bool,
    cur_packet_prefix: Vec<u8>,
}

impl OggStreamState {
    fn on_packet_completed(&mut self) -> Result<(), SoundboardAudioBoundsError> {
        let packet_index = self.packets_seen;
        self.packets_seen = self.packets_seen.saturating_add(1);
        match self.codec {
            OggCodec::Opus { .. } => {
                // Packet 0 is OpusHead, packet 1 is OpusTags, packets >= 2 are audio.
                if packet_index >= 2 && !self.cur_packet_prefix.is_empty() {
                    let samples = opus_packet_samples(&self.cur_packet_prefix).ok_or(
                        SoundboardAudioBoundsError::UnsupportedContainer(
                            "Malformed Opus audio packet header",
                        ),
                    )?;
                    self.opus_toc_samples = self.opus_toc_samples.saturating_add(samples);
                }
            }
            OggCodec::Vorbis { .. } => {
                // Packets 0..=2 are identification, comment, and setup headers.
                if packet_index >= 3 {
                    self.vorbis_audio_packets = self.vorbis_audio_packets.saturating_add(1);
                }
            }
        }
        self.cur_packet_prefix.clear();
        self.in_packet = false;
        Ok(())
    }

    fn finalize(&self) -> Result<OggStreamSummary, SoundboardAudioBoundsError> {
        match self.codec {
            OggCodec::Opus { pre_skip } => {
                let granule_samples = self
                    .max_granule
                    .map(|g| g.saturating_sub(pre_skip))
                    .unwrap_or(0);
                let toc_samples = self.opus_toc_samples.saturating_sub(pre_skip);
                let effective_samples = granule_samples.max(toc_samples);
                check_sample_bounds(effective_samples, self.sample_rate, self.channels)?;
                // Also verify raw declared granule position itself isn't wildly oversized.
                if let Some(raw_granule) = self.max_granule {
                    let max_raw = u64::from(self.sample_rate)
                        .saturating_mul(MAX_SOUNDBOARD_DURATION_SECONDS)
                        .saturating_add(pre_skip);
                    if raw_granule > max_raw {
                        return Err(SoundboardAudioBoundsError::ExceedsBounds(
                            "Soundboard clip exceeds the maximum allowed audio duration",
                        ));
                    }
                }
                let duration_ns =
                    (u128::from(effective_samples) * 1_000_000_000) / u128::from(self.sample_rate);
                let pcm_bytes =
                    resampled_pcm_bytes(effective_samples, self.sample_rate, self.channels);
                Ok(OggStreamSummary {
                    duration_ns,
                    pcm_bytes,
                    vorbis_upper_duration_ns: 0,
                    vorbis_upper_pcm_bytes: 0,
                })
            }
            OggCodec::Vorbis {
                blocksize_0,
                blocksize_1,
            } => {
                let Some(max_granule) = self.max_granule else {
                    return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                        "Ogg Vorbis stream is missing granule position",
                    ));
                };
                if self.vorbis_audio_packets == 0 {
                    return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                        "Ogg Vorbis stream contains no audio packets",
                    ));
                }
                check_sample_bounds(max_granule, self.sample_rate, self.channels)?;

                // Lower bound on actual decoded samples (immune to fake low granule_pos).
                let lower_bound_samples = self
                    .vorbis_audio_packets
                    .saturating_sub(1)
                    .saturating_mul(blocksize_0 / 2);
                if lower_bound_samples > 0 {
                    check_sample_bounds(lower_bound_samples, self.sample_rate, self.channels)?;
                }

                // Hard upper bound on worst-case duration and 48 kHz resampled PCM if an attacker
                // mixes tiny blocksize_0 with large blocksize_1, low sample rates, or forged granules.
                let upper_samples = self.vorbis_audio_packets.saturating_mul(blocksize_1 / 2);
                let upper_duration_ns =
                    (u128::from(upper_samples) * 1_000_000_000) / u128::from(self.sample_rate);
                let upper_pcm_bytes =
                    resampled_pcm_bytes(upper_samples, self.sample_rate, self.channels);
                check_vorbis_upper_bounds(upper_duration_ns, upper_pcm_bytes)?;

                let effective_samples = max_granule.max(lower_bound_samples);
                let duration_ns =
                    (u128::from(effective_samples) * 1_000_000_000) / u128::from(self.sample_rate);
                let pcm_bytes =
                    resampled_pcm_bytes(effective_samples, self.sample_rate, self.channels);
                Ok(OggStreamSummary {
                    duration_ns,
                    pcm_bytes,
                    vorbis_upper_duration_ns: upper_duration_ns,
                    vorbis_upper_pcm_bytes: upper_pcm_bytes,
                })
            }
        }
    }
}

fn validate_ogg_bounds(bytes: &[u8]) -> Result<(), SoundboardAudioBoundsError> {
    let mut pos = 0usize;
    let mut active_streams: Vec<OggStreamState> = Vec::new();
    let mut total_duration_ns = 0u128;
    let mut total_pcm_bytes = 0u64;
    let mut total_vorbis_upper_duration_ns = 0u128;
    let mut total_vorbis_upper_pcm_bytes = 0u64;
    let mut total_streams_seen = 0usize;
    let mut pages_seen = 0usize;

    let mut accumulate = |summary: OggStreamSummary| -> Result<(), SoundboardAudioBoundsError> {
        total_duration_ns = total_duration_ns.saturating_add(summary.duration_ns);
        total_pcm_bytes = total_pcm_bytes.saturating_add(summary.pcm_bytes);
        total_vorbis_upper_duration_ns =
            total_vorbis_upper_duration_ns.saturating_add(summary.vorbis_upper_duration_ns);
        total_vorbis_upper_pcm_bytes =
            total_vorbis_upper_pcm_bytes.saturating_add(summary.vorbis_upper_pcm_bytes);
        check_duration_and_pcm(total_duration_ns, total_pcm_bytes)?;
        check_vorbis_upper_bounds(total_vorbis_upper_duration_ns, total_vorbis_upper_pcm_bytes)?;
        Ok(())
    };

    while pos < bytes.len() {
        // Tolerate trailing all-zero EOF padding (e.g., fixed power-of-two export buffers)
        // only after at least one logical stream was parsed and every stream ended via EOS.
        // Requiring *every* remaining byte to be 0x00 blocks smuggled chained streams and
        // non-zero polyglot trailers hidden behind zero padding.
        if total_streams_seen > 0
            && active_streams.is_empty()
            && bytes[pos..].iter().all(|&b| b == 0x00)
        {
            break;
        }
        pages_seen += 1;
        if pages_seen > 16_384 {
            return Err(SoundboardAudioBoundsError::ExceedsBounds(
                "Ogg stream contains too many pages",
            ));
        }
        if pos + 27 > bytes.len() || &bytes[pos..pos + 4] != b"OggS" || bytes[pos + 4] != 0 {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed Ogg page header",
            ));
        }
        let header_type = bytes[pos + 5];
        let granule_pos = i64::from_le_bytes([
            bytes[pos + 6],
            bytes[pos + 7],
            bytes[pos + 8],
            bytes[pos + 9],
            bytes[pos + 10],
            bytes[pos + 11],
            bytes[pos + 12],
            bytes[pos + 13],
        ]);
        let serial = u32::from_le_bytes([
            bytes[pos + 14],
            bytes[pos + 15],
            bytes[pos + 16],
            bytes[pos + 17],
        ]);
        let num_segments = usize::from(bytes[pos + 26]);
        let seg_table_start = pos + 27;
        let seg_table_end = seg_table_start + num_segments;
        if seg_table_end > bytes.len() {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated Ogg segment table",
            ));
        }
        let lacing = &bytes[seg_table_start..seg_table_end];
        let body_len: usize = lacing.iter().map(|&b| usize::from(b)).sum();
        let body_start = seg_table_end;
        let body_end = body_start
            .checked_add(body_len)
            .filter(|&end| end <= bytes.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated Ogg page body",
            ))?;
        let body = &bytes[body_start..body_end];
        pos = body_end;

        let is_continued = header_type & 0x01 != 0;
        let is_bos = header_type & 0x02 != 0;
        let is_eos = header_type & 0x04 != 0;

        if is_bos {
            total_streams_seen += 1;
            if total_streams_seen > 16 {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Ogg container contains too many logical streams",
                ));
            }
            if let Some(idx) = active_streams.iter().position(|s| s.serial == serial) {
                let finished = active_streams.remove(idx);
                accumulate(finished.finalize()?)?;
            }

            let stream = parse_ogg_bos_stream(serial, body)?;
            active_streams.push(stream);
        }

        let Some(stream_idx) = active_streams.iter().position(|s| s.serial == serial) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Ogg page references unknown logical stream",
            ));
        };
        let stream = &mut active_streams[stream_idx];

        if granule_pos >= 0 {
            let g = granule_pos as u64;
            stream.max_granule = Some(stream.max_granule.map_or(g, |prev| prev.max(g)));
        }

        // Feed lacing segments into packet boundaries.
        let mut body_offset = 0usize;
        for (idx, &seg_len_u8) in lacing.iter().enumerate() {
            let seg_len = usize::from(seg_len_u8);
            let seg = &body[body_offset..body_offset + seg_len];
            body_offset += seg_len;

            if idx == 0 && is_continued {
                if !stream.in_packet {
                    stream.in_packet = true;
                }
            } else if !stream.in_packet {
                stream.in_packet = true;
                stream.cur_packet_prefix.clear();
            }

            if stream.cur_packet_prefix.len() < 4 {
                let need = 4 - stream.cur_packet_prefix.len();
                let take = need.min(seg.len());
                stream.cur_packet_prefix.extend_from_slice(&seg[..take]);
            }

            if seg_len_u8 < 255 {
                stream.on_packet_completed()?;
            }
        }

        if is_eos {
            let finished = active_streams.remove(stream_idx);
            accumulate(finished.finalize()?)?;
        }
    }

    for remaining in active_streams {
        accumulate(remaining.finalize()?)?;
    }

    if total_streams_seen == 0 {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Ogg container has no beginning-of-stream header",
        ));
    }

    check_duration_and_pcm(total_duration_ns, total_pcm_bytes)?;
    check_vorbis_upper_bounds(total_vorbis_upper_duration_ns, total_vorbis_upper_pcm_bytes)
}

fn parse_ogg_bos_stream(
    serial: u32,
    body: &[u8],
) -> Result<OggStreamState, SoundboardAudioBoundsError> {
    if body.len() >= 19 && body.starts_with(b"OpusHead") {
        let channels = u32::from(body[9]);
        if channels == 0 || channels > MAX_SOUNDBOARD_CHANNELS {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Invalid Ogg Opus channel count",
            ));
        }
        let pre_skip = u64::from(u16::from_le_bytes([body[10], body[11]]));
        Ok(OggStreamState {
            serial,
            codec: OggCodec::Opus { pre_skip },
            channels,
            sample_rate: 48_000,
            max_granule: None,
            packets_seen: 0,
            opus_toc_samples: 0,
            vorbis_audio_packets: 0,
            in_packet: false,
            cur_packet_prefix: Vec::with_capacity(4),
        })
    } else if body.len() >= 30 && body.starts_with(b"\x01vorbis") {
        let channels = u32::from(body[11]);
        let sample_rate = u32::from_le_bytes([body[12], body[13], body[14], body[15]]);
        let bs0_exp = body[28] & 0x0F;
        let bs1_exp = body[28] >> 4;
        if channels == 0
            || channels > MAX_SOUNDBOARD_CHANNELS
            || sample_rate == 0
            || sample_rate > MAX_SOUNDBOARD_SAMPLE_RATE
            || !(6..=13).contains(&bs0_exp)
            || !(6..=13).contains(&bs1_exp)
            || bs0_exp > bs1_exp
        {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Invalid Ogg Vorbis identification header",
            ));
        }
        Ok(OggStreamState {
            serial,
            codec: OggCodec::Vorbis {
                blocksize_0: 1u64 << bs0_exp,
                blocksize_1: 1u64 << bs1_exp,
            },
            channels,
            sample_rate,
            max_granule: None,
            packets_seen: 0,
            opus_toc_samples: 0,
            vorbis_audio_packets: 0,
            in_packet: false,
            cur_packet_prefix: Vec::with_capacity(4),
        })
    } else {
        Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Unsupported Ogg audio codec (only Opus and Vorbis are supported)",
        ))
    }
}

// ── MP3 (MPEG Audio) ──────────────────────────────────────────────────────────

struct MpegFrameInfo {
    frame_size: usize,
    samples_per_frame: u64,
    sample_rate: u32,
    channels: u32,
}

fn parse_mpeg_frame_header(bytes: &[u8]) -> Option<MpegFrameInfo> {
    if bytes.len() < 4 || bytes[0] != 0xFF || (bytes[1] & 0xE0) != 0xE0 || bytes[1] == 0xFE {
        return None;
    }
    let version = (bytes[1] >> 3) & 0x03; // 0 = 2.5, 1 = reserved, 2 = 2, 3 = 1
    let layer = (bytes[1] >> 1) & 0x03; // 0 = reserved, 1 = III, 2 = II, 3 = I
    let bitrate_idx = usize::from((bytes[2] >> 4) & 0x0F);
    let sr_idx = usize::from((bytes[2] >> 2) & 0x03);
    let padding = u32::from((bytes[2] >> 1) & 0x01);
    let channel_mode = (bytes[3] >> 6) & 0x03;

    if version == 1 || layer == 0 || bitrate_idx == 0 || bitrate_idx == 15 || sr_idx == 3 {
        return None;
    }

    const SR_MPEG1: [u32; 3] = [44_100, 48_000, 32_000];
    const SR_MPEG2: [u32; 3] = [22_050, 24_000, 16_000];
    const SR_MPEG25: [u32; 3] = [11_025, 12_000, 8_000];
    let sample_rate = match version {
        3 => SR_MPEG1[sr_idx],
        2 => SR_MPEG2[sr_idx],
        0 => SR_MPEG25[sr_idx],
        _ => return None,
    };

    const V1_L1: [u32; 15] = [
        0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448,
    ];
    const V1_L2: [u32; 15] = [
        0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
    ];
    const V1_L3: [u32; 15] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
    ];
    const V2_L1: [u32; 15] = [
        0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256,
    ];
    const V2_L23: [u32; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

    let bitrate_kbps = match (version == 3, layer) {
        (true, 3) => V1_L1[bitrate_idx],
        (true, 2) => V1_L2[bitrate_idx],
        (true, 1) => V1_L3[bitrate_idx],
        (false, 3) => V2_L1[bitrate_idx],
        (false, 2 | 1) => V2_L23[bitrate_idx],
        _ => return None,
    };
    let bitrate_bps = bitrate_kbps * 1_000;

    let (samples_per_frame, frame_size_u32) = match (version == 3, layer) {
        (_, 3) => (384u64, (12 * bitrate_bps / sample_rate + padding) * 4),
        (_, 2) => (1_152u64, 144 * bitrate_bps / sample_rate + padding),
        (true, 1) => (1_152u64, 144 * bitrate_bps / sample_rate + padding),
        (false, 1) => (576u64, 72 * bitrate_bps / sample_rate + padding),
        _ => return None,
    };

    let frame_size = usize::try_from(frame_size_u32).ok()?;
    if frame_size < 4 {
        return None;
    }

    let channels = if channel_mode == 3 { 1 } else { 2 };

    Some(MpegFrameInfo {
        frame_size,
        samples_per_frame,
        sample_rate,
        channels,
    })
}

fn starts_with_non_mpeg_container_magic(slice: &[u8]) -> bool {
    slice.starts_with(b"fLaC")
        || slice.starts_with(b"OggS")
        || slice.starts_with(b"RIFF")
        || slice.starts_with(&[0x1A, 0x45, 0xDF, 0xA3])
        || slice.starts_with(b"FORM")
        || slice.starts_with(b".snd")
        || slice.starts_with(b"wvpk")
        || slice.starts_with(b"MAC ")
        || slice.starts_with(b"MThd")
        || slice.starts_with(b"<")
        || (slice.len() >= 8 && &slice[4..8] == b"ftyp")
}

/// Returns true ONLY when `tail` is a small (`<= 4 KiB`), spec-valid APEv2 tag
/// reaching EOF (optionally followed by a 128-byte ID3v1 `TAG` footer) whose
/// header/footer fields agree and whose body contains zero valid MPEG frame syncs.
fn is_trailing_apev2_tag(tail: &[u8]) -> bool {
    if tail.len() < 32 || &tail[0..8] != b"APETAGEX" {
        return false;
    }
    let version = u32::from_le_bytes([tail[8], tail[9], tail[10], tail[11]]);
    if version != 1000 && version != 2000 {
        return false;
    }
    let tag_size = u32::from_le_bytes([tail[12], tail[13], tail[14], tail[15]]) as usize;
    let item_count = u32::from_le_bytes([tail[16], tail[17], tail[18], tail[19]]);
    let flags = u32::from_le_bytes([tail[20], tail[21], tail[22], tail[23]]);
    let is_header = (flags & (1 << 29)) != 0;
    if tag_size < 32 {
        return false;
    }

    if !is_header {
        // Footer-only APEv2 tag: only skip the 32-byte footer itself at EOF (or EOF-128 before TAG).
        let after_footer = &tail[32..];
        return after_footer.is_empty()
            || (after_footer.len() == 128 && &after_footer[0..3] == b"TAG");
    }

    let Some(total_ape_len) = tag_size.checked_add(32) else {
        return false;
    };
    if total_ape_len > MAX_APEV2_TAG_BYTES || total_ape_len > tail.len() {
        return false;
    }
    let footer_start = total_ape_len - 32;
    let footer = &tail[footer_start..total_ape_len];
    if &footer[0..8] != b"APETAGEX" {
        return false;
    }
    let footer_version = u32::from_le_bytes([footer[8], footer[9], footer[10], footer[11]]);
    let footer_size = u32::from_le_bytes([footer[12], footer[13], footer[14], footer[15]]) as usize;
    let footer_items = u32::from_le_bytes([footer[16], footer[17], footer[18], footer[19]]);
    let footer_flags = u32::from_le_bytes([footer[20], footer[21], footer[22], footer[23]]);
    if footer_version != version
        || footer_size != tag_size
        || footer_items != item_count
        || (footer_flags & (1 << 29)) != 0
    {
        return false;
    }
    let after_ape = &tail[total_ape_len..];
    if !(after_ape.is_empty() || (after_ape.len() == 128 && &after_ape[0..3] == b"TAG")) {
        return false;
    }

    // Reject if ANY valid MPEG audio frame header appears inside the APEv2 body
    // (FFmpeg can still decode MPEG frames smuggled inside valid APEv2 items).
    let body = &tail[32..footer_start];
    for idx in 0..body.len().saturating_sub(3) {
        if body[idx] == 0xFF && parse_mpeg_frame_header(&body[idx..]).is_some() {
            return false;
        }
    }
    true
}

fn validate_mp3_bounds(bytes: &[u8]) -> Result<(), SoundboardAudioBoundsError> {
    let mut pos = 0usize;

    // Skip one or more leading ID3v2 tags (major version 2..=4; 10-byte footer only in v2.4).
    while pos + 10 <= bytes.len()
        && &bytes[pos..pos + 3] == b"ID3"
        && (2..=4).contains(&bytes[pos + 3])
        && bytes[pos + 4] != 0xFF
        && bytes[pos + 6..pos + 10].iter().all(|b| b & 0x80 == 0)
    {
        let tag_size = (usize::from(bytes[pos + 6]) << 21)
            | (usize::from(bytes[pos + 7]) << 14)
            | (usize::from(bytes[pos + 8]) << 7)
            | usize::from(bytes[pos + 9]);
        let footer = if bytes[pos + 3] == 4 && (bytes[pos + 5] & 0x10 != 0) {
            10
        } else {
            0
        };
        pos = pos
            .checked_add(10)
            .and_then(|v| v.checked_add(tag_size))
            .and_then(|v| v.checked_add(footer))
            .filter(|&end| end <= bytes.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated ID3v2 tag in MP3 file",
            ))?;
    }

    if pos >= bytes.len() {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "MP3 file contains no MPEG audio frames after ID3v2 header",
        ));
    }

    // Reject ID3v2-prefixed container polyglots (e.g. ID3v2 + fLaC/OggS/WebM/WAV/MP4),
    // which FFmpeg strips before probing and dispatches to a non-MP3 demuxer.
    if starts_with_non_mpeg_container_magic(&bytes[pos..]) {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "ID3v2-prefixed non-MPEG container polyglots are not supported",
        ));
    }

    // Allow only small zero-byte padding between ID3v2 and frame 0; never arbitrary junk.
    let mut leading_zeros = 0usize;
    while pos < bytes.len() && bytes[pos] == 0x00 && leading_zeros < MAX_MP3_LEADING_ZERO_BYTES {
        pos += 1;
        leading_zeros += 1;
    }
    if parse_mpeg_frame_header(&bytes[pos..]).is_none() {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "MP3 stream must begin with a valid MPEG audio frame",
        ));
    }

    let mut total_duration_ns = 0u128;
    let mut total_pcm_bytes = 0u64;
    let mut frame_count = 0u64;
    let mut unparsed_bytes = 0usize;

    while pos + 4 <= bytes.len() {
        // Stop cleanly ONLY at verified EOF-anchored trailing tags or tiny trailing zero padding.
        if bytes.len() - pos == 128 && &bytes[pos..pos + 3] == b"TAG" {
            break;
        }
        if is_trailing_apev2_tag(&bytes[pos..]) {
            break;
        }
        if bytes.len() - pos <= MAX_MP3_LEADING_ZERO_BYTES
            && bytes[pos..].iter().all(|&b| b == 0x00)
        {
            break;
        }

        if let Some(frame) = parse_mpeg_frame_header(&bytes[pos..]) {
            if pos + frame.frame_size > bytes.len() {
                if frame_count > 0 && bytes.len() - pos <= MAX_MP3_UNPARSED_BYTES {
                    break;
                }
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Truncated MPEG audio frame",
                ));
            }
            frame_count += 1;
            let frame_ns = (u128::from(frame.samples_per_frame) * 1_000_000_000)
                / u128::from(frame.sample_rate);
            let frame_pcm =
                resampled_pcm_bytes(frame.samples_per_frame, frame.sample_rate, frame.channels);
            total_duration_ns = total_duration_ns.saturating_add(frame_ns);
            total_pcm_bytes = total_pcm_bytes.saturating_add(frame_pcm);
            check_duration_and_pcm(total_duration_ns, total_pcm_bytes)?;
            pos += frame.frame_size;
        } else {
            // Keep scanning forward (so FFmpeg resync cannot hide frames behind junk),
            // while strictly capping total unparsed bytes so non-MPEG payloads fail closed.
            unparsed_bytes += 1;
            if unparsed_bytes > MAX_MP3_UNPARSED_BYTES {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "MP3 stream contains excessive unparsed data",
                ));
            }
            pos += 1;
        }
    }

    if frame_count == 0 {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "MP3 file contains no valid MPEG audio frames",
        ));
    }

    check_duration_and_pcm(total_duration_ns, total_pcm_bytes)
}

// ── WebM / EBML ───────────────────────────────────────────────────────────────

fn read_ebml_id(bytes: &[u8], offset: usize) -> Option<(u32, usize)> {
    let first = *bytes.get(offset)?;
    if first == 0 {
        return None;
    }
    let width = (first.leading_zeros() as usize) + 1;
    if width > 4 || offset + width > bytes.len() {
        return None;
    }
    let mut id = 0u32;
    for i in 0..width {
        id = (id << 8) | u32::from(bytes[offset + i]);
    }
    Some((id, width))
}

/// Returns `(Some(size), width)` for finite EBML sizes, or `(None, width)` for
/// the EBML unknown-size sentinel (all data bits = 1).
fn read_ebml_size(bytes: &[u8], offset: usize) -> Option<(Option<u64>, usize)> {
    let first = *bytes.get(offset)?;
    if first == 0 {
        return None;
    }
    let width = (first.leading_zeros() as usize) + 1;
    if width > 8 || offset + width > bytes.len() {
        return None;
    }
    let mask = if width == 8 {
        0u8
    } else {
        (1u8 << (8 - width)) - 1
    };
    let mut value = u64::from(first & mask);
    let mut all_ones = (first & mask) == mask;
    for i in 1..width {
        let byte = bytes[offset + i];
        value = (value << 8) | u64::from(byte);
        if byte != 0xFF {
            all_ones = false;
        }
    }
    if all_ones {
        Some((None, width))
    } else {
        Some((Some(value), width))
    }
}

fn read_ebml_uint(slice: &[u8]) -> Option<u64> {
    if slice.len() > 8 {
        return None;
    }
    let mut value = 0u64;
    for &b in slice {
        value = (value << 8) | u64::from(b);
    }
    Some(value)
}

fn read_ebml_float(slice: &[u8]) -> Option<f64> {
    match slice.len() {
        4 => Some(f64::from(f32::from_be_bytes([
            slice[0], slice[1], slice[2], slice[3],
        ]))),
        8 => Some(f64::from_be_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ])),
        _ => None,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WebmAudioCodec {
    Opus,
    Vorbis,
}

struct WebmVorbisParams {
    channels: u32,
    sample_rate: u32,
    blocksize_0: u64,
    blocksize_1: u64,
}

struct WebmAudioTrack {
    track_number: u64,
    codec: WebmAudioCodec,
    channels: u32,
    sample_rate: u32,
    vorbis_blocksize_0: u64,
    vorbis_blocksize_1: u64,
    opus_samples: u64,
    vorbis_frames: u64,
    min_ts: Option<i128>,
    max_ts: Option<i128>,
    block_count: u64,
}

fn parse_webm_vorbis_codec_private(codec_private: &[u8]) -> Option<WebmVorbisParams> {
    // Matroska/WebM Vorbis CodecPrivate uses Xiph lacing: byte 0 == 2 (3 packets),
    // followed by lacing sizes for packet 0 (identification) and packet 1 (comment).
    if codec_private.len() < 3 || codec_private[0] != 2 {
        return None;
    }
    let mut pos = 1usize;
    let mut pkt0_len = 0usize;
    loop {
        let b = *codec_private.get(pos)?;
        pos += 1;
        pkt0_len = pkt0_len.saturating_add(usize::from(b));
        if b < 255 {
            break;
        }
    }
    loop {
        let b = *codec_private.get(pos)?;
        pos += 1;
        if b < 255 {
            break;
        }
    }
    let id_pkt = codec_private.get(pos..pos.checked_add(pkt0_len)?)?;
    if id_pkt.len() < 30 || !id_pkt.starts_with(b"\x01vorbis") {
        return None;
    }
    let channels = u32::from(id_pkt[11]);
    let sample_rate = u32::from_le_bytes([id_pkt[12], id_pkt[13], id_pkt[14], id_pkt[15]]);
    let bs0_exp = id_pkt[28] & 0x0F;
    let bs1_exp = id_pkt[28] >> 4;
    if channels == 0
        || channels > MAX_SOUNDBOARD_CHANNELS
        || sample_rate == 0
        || sample_rate > MAX_SOUNDBOARD_SAMPLE_RATE
        || !(6..=13).contains(&bs0_exp)
        || !(6..=13).contains(&bs1_exp)
        || bs0_exp > bs1_exp
    {
        return None;
    }
    Some(WebmVorbisParams {
        channels,
        sample_rate,
        blocksize_0: 1u64 << bs0_exp,
        blocksize_1: 1u64 << bs1_exp,
    })
}

fn validate_ebml_header(payload: &[u8]) -> Result<(), SoundboardAudioBoundsError> {
    let mut pos = 0usize;
    let mut doc_type: Option<&[u8]> = None;
    while pos < payload.len() {
        let Some((id, id_len)) = read_ebml_id(payload, pos) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed EBML header child ID",
            ));
        };
        let Some((size_opt, size_len)) = read_ebml_size(payload, pos + id_len) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed EBML header child size",
            ));
        };
        let start = pos + id_len + size_len;
        let len = usize::try_from(size_opt.ok_or(
            SoundboardAudioBoundsError::UnsupportedContainer("Unbounded EBML header child"),
        )?)
        .map_err(|_| SoundboardAudioBoundsError::UnsupportedContainer("Oversized EBML child"))?;
        let end = start
            .checked_add(len)
            .filter(|&e| e <= payload.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated EBML header child",
            ))?;
        if id == 0x4282 {
            // Strip any trailing NUL bytes per EBML string spec.
            let mut dt = &payload[start..end];
            while dt.last() == Some(&0) {
                dt = &dt[..dt.len() - 1];
            }
            doc_type = Some(dt);
        }
        pos = end;
    }

    match doc_type {
        Some(b"webm" | b"matroska") => Ok(()),
        _ => Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Unsupported EBML DocType (expected webm or matroska)",
        )),
    }
}

fn parse_webm_track_entry(
    payload: &[u8],
) -> Result<Option<WebmAudioTrack>, SoundboardAudioBoundsError> {
    let mut pos = 0usize;
    let mut track_number = None;
    let mut track_type = None;
    let mut codec_id: Option<&[u8]> = None;
    let mut codec_private: Option<&[u8]> = None;
    let mut channels = 1u32;
    let mut sample_rate = 8_000u32;

    while pos < payload.len() {
        let Some((id, id_len)) = read_ebml_id(payload, pos) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed WebM TrackEntry ID",
            ));
        };
        let Some((size_opt, size_len)) = read_ebml_size(payload, pos + id_len) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed WebM TrackEntry size",
            ));
        };
        let data_start = pos + id_len + size_len;
        let data_len = usize::try_from(size_opt.ok_or(
            SoundboardAudioBoundsError::UnsupportedContainer("Unbounded WebM TrackEntry child"),
        )?)
        .map_err(|_| SoundboardAudioBoundsError::UnsupportedContainer("Oversized WebM element"))?;
        let data_end = data_start
            .checked_add(data_len)
            .filter(|&e| e <= payload.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated WebM TrackEntry child",
            ))?;
        let data = &payload[data_start..data_end];
        pos = data_end;

        match id {
            0xD7 => track_number = read_ebml_uint(data),
            0x83 => track_type = read_ebml_uint(data),
            0x86 => codec_id = Some(data),
            0x63A2 => codec_private = Some(data),
            // Reject Matroska ContentEncodings (header stripping, zlib, encryption), which
            // would rewrite block payloads inside FFmpeg after our parser inspects them.
            0x6D80 => {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WebM/Matroska ContentEncodings tracks are not supported",
                ));
            }
            0xE1 => {
                // Audio settings sub-element.
                let mut apos = 0usize;
                while apos < data.len() {
                    let Some((aid, aid_len)) = read_ebml_id(data, apos) else {
                        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                            "Malformed WebM Audio element",
                        ));
                    };
                    let Some((asize_opt, asize_len)) = read_ebml_size(data, apos + aid_len) else {
                        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                            "Malformed WebM Audio size",
                        ));
                    };
                    let astart = apos + aid_len + asize_len;
                    let alen = usize::try_from(asize_opt.ok_or(
                        SoundboardAudioBoundsError::UnsupportedContainer(
                            "Unbounded WebM Audio child",
                        ),
                    )?)
                    .map_err(|_| {
                        SoundboardAudioBoundsError::UnsupportedContainer("Oversized WebM Audio")
                    })?;
                    let aend = astart
                        .checked_add(alen)
                        .filter(|&e| e <= data.len())
                        .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                            "Truncated WebM Audio child",
                        ))?;
                    let adata = &data[astart..aend];
                    apos = aend;
                    match aid {
                        0x9F => {
                            let ch = read_ebml_uint(adata).unwrap_or(0);
                            channels = u32::try_from(ch).unwrap_or(u32::MAX);
                        }
                        0xB5 => {
                            let sr = read_ebml_float(adata).unwrap_or(0.0);
                            if !sr.is_finite()
                                || sr <= 0.0
                                || sr > f64::from(MAX_SOUNDBOARD_SAMPLE_RATE)
                            {
                                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                    "WebM audio track has invalid sampling frequency",
                                ));
                            }
                            sample_rate = sr.round() as u32;
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    if track_type != Some(2) {
        return Ok(None);
    }

    let codec = match codec_id {
        Some(b"A_OPUS") => WebmAudioCodec::Opus,
        Some(b"A_VORBIS") => WebmAudioCodec::Vorbis,
        _ => {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Unsupported WebM audio codec (only Opus and Vorbis are supported)",
            ));
        }
    };

    let Some(track_number) = track_number else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "WebM audio track is missing TrackNumber",
        ));
    };

    match codec {
        WebmAudioCodec::Opus => {
            let Some(priv_data) = codec_private else {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WebM A_OPUS track is missing OpusHead CodecPrivate",
                ));
            };
            if priv_data.len() < 19 || !priv_data.starts_with(b"OpusHead") {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Invalid OpusHead CodecPrivate in WebM A_OPUS track",
                ));
            }
            let opus_channels = u32::from(priv_data[9]);
            if opus_channels == 0
                || opus_channels > MAX_SOUNDBOARD_CHANNELS
                || channels == 0
                || channels > MAX_SOUNDBOARD_CHANNELS
                || opus_channels != channels
            {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WebM A_OPUS channel count is invalid or disagrees with OpusHead",
                ));
            }
            Ok(Some(WebmAudioTrack {
                track_number,
                codec,
                channels: opus_channels,
                sample_rate: 48_000,
                vorbis_blocksize_0: 0,
                vorbis_blocksize_1: 0,
                opus_samples: 0,
                vorbis_frames: 0,
                min_ts: None,
                max_ts: None,
                block_count: 0,
            }))
        }
        WebmAudioCodec::Vorbis => {
            let Some(vorbis) = codec_private.and_then(parse_webm_vorbis_codec_private) else {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WebM A_VORBIS track is missing valid Vorbis CodecPrivate header",
                ));
            };
            if channels != vorbis.channels || sample_rate != vorbis.sample_rate {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "WebM A_VORBIS header disagrees with TrackEntry audio settings",
                ));
            }
            Ok(Some(WebmAudioTrack {
                track_number,
                codec,
                channels: vorbis.channels,
                sample_rate: vorbis.sample_rate,
                vorbis_blocksize_0: vorbis.blocksize_0,
                vorbis_blocksize_1: vorbis.blocksize_1,
                opus_samples: 0,
                vorbis_frames: 0,
                min_ts: None,
                max_ts: None,
                block_count: 0,
            }))
        }
    }
}

fn inspect_webm_block(
    block: &[u8],
    cluster_ts: u64,
    audio_tracks: &mut [WebmAudioTrack],
) -> Result<(), SoundboardAudioBoundsError> {
    let Some((track_num_opt, tn_len)) = read_ebml_size(block, 0) else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Malformed WebM Block track number",
        ));
    };
    let track_num = track_num_opt.ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
        "Invalid WebM Block track number",
    ))?;
    if tn_len + 3 > block.len() {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Truncated WebM Block header",
        ));
    }
    let rel_ts = i16::from_be_bytes([block[tn_len], block[tn_len + 1]]);
    let flags = block[tn_len + 2];
    let payload = &block[tn_len + 3..];

    let Some(track) = audio_tracks
        .iter_mut()
        .find(|t| t.track_number == track_num)
    else {
        return Ok(());
    };

    let abs_ts = i128::from(cluster_ts) + i128::from(rel_ts);
    track.min_ts = Some(track.min_ts.map_or(abs_ts, |prev| prev.min(abs_ts)));
    track.max_ts = Some(track.max_ts.map_or(abs_ts, |prev| prev.max(abs_ts)));
    track.block_count = track.block_count.saturating_add(1);

    let lacing = (flags >> 1) & 0x03;
    match lacing {
        0 => match track.codec {
            WebmAudioCodec::Opus => {
                let samples = opus_packet_samples(payload).ok_or(
                    SoundboardAudioBoundsError::UnsupportedContainer(
                        "Malformed Opus frame in WebM block",
                    ),
                )?;
                track.opus_samples = track.opus_samples.saturating_add(samples);
            }
            WebmAudioCodec::Vorbis => {
                track.vorbis_frames = track.vorbis_frames.saturating_add(1);
            }
        },
        1 => {
            let num_frames = usize::from(*payload.first().ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Truncated Xiph lacing"),
            )?) + 1;
            let mut offset = 1usize;
            let mut frame_sizes = Vec::with_capacity(num_frames);
            let mut sum_sizes = 0usize;
            for _ in 0..num_frames - 1 {
                let mut fsize = 0usize;
                loop {
                    let b = *payload.get(offset).ok_or(
                        SoundboardAudioBoundsError::UnsupportedContainer("Truncated Xiph lace"),
                    )?;
                    offset += 1;
                    fsize = fsize.saturating_add(usize::from(b));
                    if b < 255 {
                        break;
                    }
                }
                sum_sizes = sum_sizes.saturating_add(fsize);
                frame_sizes.push(fsize);
            }
            let remaining = payload.len().checked_sub(offset).ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Truncated Xiph laced data"),
            )?;
            let last_size = remaining.checked_sub(sum_sizes).ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Invalid Xiph laced sizes"),
            )?;
            frame_sizes.push(last_size);

            match track.codec {
                WebmAudioCodec::Opus => {
                    for fsize in frame_sizes {
                        let frame = &payload[offset..offset + fsize];
                        offset += fsize;
                        let samples = opus_packet_samples(frame).ok_or(
                            SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed Opus frame in Xiph-laced WebM block",
                            ),
                        )?;
                        track.opus_samples = track.opus_samples.saturating_add(samples);
                    }
                }
                WebmAudioCodec::Vorbis => {
                    track.vorbis_frames = track.vorbis_frames.saturating_add(num_frames as u64);
                }
            }
        }
        2 => {
            let num_frames = usize::from(*payload.first().ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Truncated fixed lacing"),
            )?) + 1;
            let data = &payload[1..];
            if data.is_empty() || !data.len().is_multiple_of(num_frames) {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Invalid fixed-size WebM lacing",
                ));
            }
            let frame_size = data.len() / num_frames;
            match track.codec {
                WebmAudioCodec::Opus => {
                    for idx in 0..num_frames {
                        let frame = &data[idx * frame_size..(idx + 1) * frame_size];
                        let samples = opus_packet_samples(frame).ok_or(
                            SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed Opus frame in fixed-laced WebM block",
                            ),
                        )?;
                        track.opus_samples = track.opus_samples.saturating_add(samples);
                    }
                }
                WebmAudioCodec::Vorbis => {
                    track.vorbis_frames = track.vorbis_frames.saturating_add(num_frames as u64);
                }
            }
        }
        _ => {
            let num_frames = usize::from(*payload.first().ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Truncated EBML lacing"),
            )?) + 1;
            let mut offset = 1usize;
            let (first_opt, first_w) = read_ebml_size(payload, offset).ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Malformed EBML lace size"),
            )?;
            offset += first_w;
            let mut cur_size = i64::try_from(first_opt.ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Invalid EBML lace size"),
            )?)
            .map_err(|_| {
                SoundboardAudioBoundsError::UnsupportedContainer("Oversized EBML lace size")
            })?;
            let mut frame_sizes = Vec::with_capacity(num_frames);
            frame_sizes.push(usize::try_from(cur_size).map_err(|_| {
                SoundboardAudioBoundsError::UnsupportedContainer("Invalid EBML lace size")
            })?);
            let mut sum_sizes = frame_sizes[0];
            for _ in 1..num_frames - 1 {
                let (delta_opt, dw) = read_ebml_size(payload, offset).ok_or(
                    SoundboardAudioBoundsError::UnsupportedContainer("Malformed EBML lace delta"),
                )?;
                offset += dw;
                let raw = delta_opt.ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Invalid EBML lace delta",
                ))?;
                let bias = (1i64 << (7 * dw - 1)) - 1;
                let signed_delta = (raw as i64) - bias;
                cur_size = cur_size.checked_add(signed_delta).ok_or(
                    SoundboardAudioBoundsError::UnsupportedContainer("EBML lace delta overflow"),
                )?;
                let sz = usize::try_from(cur_size).map_err(|_| {
                    SoundboardAudioBoundsError::UnsupportedContainer("Negative EBML lace size")
                })?;
                sum_sizes = sum_sizes.saturating_add(sz);
                frame_sizes.push(sz);
            }
            let remaining = payload.len().checked_sub(offset).ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Truncated EBML laced data"),
            )?;
            let last_size = remaining.checked_sub(sum_sizes).ok_or(
                SoundboardAudioBoundsError::UnsupportedContainer("Invalid EBML laced sizes"),
            )?;
            frame_sizes.push(last_size);

            match track.codec {
                WebmAudioCodec::Opus => {
                    for fsize in frame_sizes {
                        let frame = &payload[offset..offset + fsize];
                        offset += fsize;
                        let samples = opus_packet_samples(frame).ok_or(
                            SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed Opus frame in EBML-laced WebM block",
                            ),
                        )?;
                        track.opus_samples = track.opus_samples.saturating_add(samples);
                    }
                }
                WebmAudioCodec::Vorbis => {
                    track.vorbis_frames = track.vorbis_frames.saturating_add(num_frames as u64);
                }
            }
        }
    }

    if track.codec == WebmAudioCodec::Opus {
        check_sample_bounds(track.opus_samples, track.sample_rate, track.channels)?;
    } else {
        let lower_samples = track
            .vorbis_frames
            .saturating_sub(1)
            .saturating_mul(track.vorbis_blocksize_0 / 2);
        if lower_samples > 0 {
            check_sample_bounds(lower_samples, track.sample_rate, track.channels)?;
        }
        let upper_samples = track
            .vorbis_frames
            .saturating_mul(track.vorbis_blocksize_1 / 2);
        let upper_duration_ns =
            (u128::from(upper_samples) * 1_000_000_000) / u128::from(track.sample_rate);
        let upper_pcm = resampled_pcm_bytes(upper_samples, track.sample_rate, track.channels);
        check_vorbis_upper_bounds(upper_duration_ns, upper_pcm)?;
    }

    Ok(())
}

/// Find the byte length of an unknown-size Cluster element inside `segment[cstart..]`
/// by stepping over its EBML children until a top-level Segment child ID or EOF.
fn find_unknown_size_cluster_end(
    segment: &[u8],
    cstart: usize,
    element_budget: &mut usize,
) -> Result<usize, SoundboardAudioBoundsError> {
    let mut cpos = cstart;
    while cpos < segment.len() {
        *element_budget =
            element_budget
                .checked_sub(1)
                .ok_or(SoundboardAudioBoundsError::ExceedsBounds(
                    "WebM cluster contains too many elements",
                ))?;
        let Some((cid, cid_len)) = read_ebml_id(segment, cpos) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed WebM Cluster child",
            ));
        };
        if matches!(cid, 0x1A45_DFA3 | 0x1853_8067) {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Unexpected nested top-level EBML/Segment element inside WebM Cluster",
            ));
        }
        if matches!(
            cid,
            0x1F43_B675 | 0x1C53_BB6B | 0x1549_A966 | 0x1654_AE6B | 0x1254_C367 | 0x114D_9B74
        ) {
            return Ok(cpos);
        }
        let Some((csize_opt, csize_len)) = read_ebml_size(segment, cpos + cid_len) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed WebM Cluster child size",
            ));
        };
        let bstart = cpos + cid_len + csize_len;
        let blen = usize::try_from(csize_opt.ok_or(
            SoundboardAudioBoundsError::UnsupportedContainer("Unbounded WebM Cluster child"),
        )?)
        .map_err(|_| {
            SoundboardAudioBoundsError::UnsupportedContainer("Oversized WebM Cluster child")
        })?;
        cpos = bstart
            .checked_add(blen)
            .filter(|&e| e <= segment.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated WebM Cluster child",
            ))?;
    }
    Ok(segment.len())
}

fn inspect_webm_cluster(
    cluster: &[u8],
    audio_tracks: &mut [WebmAudioTrack],
    element_budget: &mut usize,
) -> Result<(), SoundboardAudioBoundsError> {
    let mut cpos = 0usize;
    let mut cluster_ts = 0u64;
    while cpos < cluster.len() {
        *element_budget =
            element_budget
                .checked_sub(1)
                .ok_or(SoundboardAudioBoundsError::ExceedsBounds(
                    "WebM cluster contains too many elements",
                ))?;
        let Some((cid, cid_len)) = read_ebml_id(cluster, cpos) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed WebM Cluster child",
            ));
        };
        let Some((csize_opt, csize_len)) = read_ebml_size(cluster, cpos + cid_len) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed WebM Cluster child size",
            ));
        };
        let bstart = cpos + cid_len + csize_len;
        let blen = usize::try_from(csize_opt.ok_or(
            SoundboardAudioBoundsError::UnsupportedContainer("Unbounded WebM Cluster child"),
        )?)
        .map_err(|_| {
            SoundboardAudioBoundsError::UnsupportedContainer("Oversized WebM Cluster child")
        })?;
        let bend = bstart
            .checked_add(blen)
            .filter(|&e| e <= cluster.len())
            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                "Truncated WebM Cluster child",
            ))?;
        let bdata = &cluster[bstart..bend];
        cpos = bend;

        match cid {
            0xE7 => {
                cluster_ts = read_ebml_uint(bdata).ok_or(
                    SoundboardAudioBoundsError::UnsupportedContainer(
                        "Malformed WebM Cluster Timestamp",
                    ),
                )?;
            }
            0xA3 => {
                inspect_webm_block(bdata, cluster_ts, audio_tracks)?;
            }
            0xA0 => {
                let mut gpos = 0usize;
                while gpos < bdata.len() {
                    let Some((gid, gid_len)) = read_ebml_id(bdata, gpos) else {
                        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                            "Malformed WebM BlockGroup child",
                        ));
                    };
                    let Some((gsize_opt, gsize_len)) = read_ebml_size(bdata, gpos + gid_len) else {
                        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                            "Malformed WebM BlockGroup child size",
                        ));
                    };
                    let dstart = gpos + gid_len + gsize_len;
                    let dlen = usize::try_from(gsize_opt.ok_or(
                        SoundboardAudioBoundsError::UnsupportedContainer(
                            "Unbounded WebM BlockGroup child",
                        ),
                    )?)
                    .map_err(|_| {
                        SoundboardAudioBoundsError::UnsupportedContainer(
                            "Oversized WebM BlockGroup child",
                        )
                    })?;
                    let dend = dstart
                        .checked_add(dlen)
                        .filter(|&e| e <= bdata.len())
                        .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                            "Truncated WebM BlockGroup child",
                        ))?;
                    if gid == 0xA1 {
                        inspect_webm_block(&bdata[dstart..dend], cluster_ts, audio_tracks)?;
                    }
                    gpos = dend;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_webm_bounds(bytes: &[u8]) -> Result<(), SoundboardAudioBoundsError> {
    let Some((first_id, first_id_len)) = read_ebml_id(bytes, 0) else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Invalid EBML header",
        ));
    };
    if first_id != 0x1A45_DFA3 {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "WebM file must begin with an EBML header",
        ));
    }
    let Some((ebml_size_opt, ebml_size_len)) = read_ebml_size(bytes, first_id_len) else {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "Invalid EBML header size",
        ));
    };
    let ebml_size = usize::try_from(ebml_size_opt.ok_or(
        SoundboardAudioBoundsError::UnsupportedContainer("Unbounded EBML header"),
    )?)
    .map_err(|_| SoundboardAudioBoundsError::UnsupportedContainer("Oversized EBML header"))?;
    let ebml_body_start = first_id_len + ebml_size_len;
    let mut pos = ebml_body_start
        .checked_add(ebml_size)
        .filter(|&end| end <= bytes.len())
        .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
            "Truncated EBML header",
        ))?;
    validate_ebml_header(&bytes[ebml_body_start..pos])?;

    let mut saw_segment = false;
    let mut saw_info = false;
    let mut saw_tracks = false;
    let mut timestamp_scale_ns: u64 = 1_000_000;
    let mut info_duration_ticks: Option<f64> = None;
    let mut audio_tracks: Vec<WebmAudioTrack> = Vec::new();
    let mut cluster_slices: Vec<&[u8]> = Vec::new();
    let mut element_budget = 65_536usize;

    while pos < bytes.len() {
        let Some((top_id, top_id_len)) = read_ebml_id(bytes, pos) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed top-level WebM element ID",
            ));
        };
        let Some((top_size_opt, top_size_len)) = read_ebml_size(bytes, pos + top_id_len) else {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed top-level WebM element size",
            ));
        };
        let seg_start = pos + top_id_len + top_size_len;
        let seg_end = match top_size_opt {
            Some(sz) => usize::try_from(sz)
                .ok()
                .and_then(|len| seg_start.checked_add(len))
                .filter(|&end| end <= bytes.len())
                .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Truncated top-level WebM element",
                ))?,
            None => bytes.len(),
        };
        pos = seg_end;

        if top_id != 0x1853_8067 {
            continue;
        }
        if saw_segment {
            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "WebM container contains multiple Segment elements",
            ));
        }
        saw_segment = true;
        let segment = &bytes[seg_start..seg_end];
        let mut spos = 0usize;

        // Pass 1: collect Info, Tracks, and every Cluster slice so SeekHead-reordered
        // Clusters appearing before Tracks are STILL inspected in Pass 2.
        while spos < segment.len() {
            element_budget =
                element_budget
                    .checked_sub(1)
                    .ok_or(SoundboardAudioBoundsError::ExceedsBounds(
                        "WebM segment contains too many elements",
                    ))?;
            let Some((id, id_len)) = read_ebml_id(segment, spos) else {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Malformed WebM segment child ID",
                ));
            };
            let Some((size_opt, size_len)) = read_ebml_size(segment, spos + id_len) else {
                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                    "Malformed WebM segment child size",
                ));
            };
            let cstart = spos + id_len + size_len;
            let cend = match size_opt {
                Some(sz) => usize::try_from(sz)
                    .ok()
                    .and_then(|len| cstart.checked_add(len))
                    .filter(|&end| end <= segment.len())
                    .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                        "Truncated WebM segment child",
                    ))?,
                None if id == 0x1F43_B675 => {
                    find_unknown_size_cluster_end(segment, cstart, &mut element_budget)?
                }
                None => {
                    return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                        "Unexpected unknown-size WebM element",
                    ));
                }
            };
            let child = &segment[cstart..cend];
            spos = cend;

            match id {
                0x1A45_DFA3 | 0x1853_8067 => {
                    return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                        "Unexpected nested top-level EBML/Segment element inside WebM Segment",
                    ));
                }
                0x1549_A966 => {
                    if saw_info {
                        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                            "WebM Segment contains duplicate Info elements",
                        ));
                    }
                    saw_info = true;
                    let mut ipos = 0usize;
                    while ipos < child.len() {
                        let Some((iid, iid_len)) = read_ebml_id(child, ipos) else {
                            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed WebM Info child",
                            ));
                        };
                        let Some((isize_opt, isize_len)) = read_ebml_size(child, ipos + iid_len)
                        else {
                            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed WebM Info child size",
                            ));
                        };
                        let istart = ipos + iid_len + isize_len;
                        let ilen = usize::try_from(isize_opt.ok_or(
                            SoundboardAudioBoundsError::UnsupportedContainer(
                                "Unbounded WebM Info child",
                            ),
                        )?)
                        .map_err(|_| {
                            SoundboardAudioBoundsError::UnsupportedContainer("Oversized WebM Info")
                        })?;
                        let iend = istart
                            .checked_add(ilen)
                            .filter(|&e| e <= child.len())
                            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                                "Truncated WebM Info child",
                            ))?;
                        let idata = &child[istart..iend];
                        ipos = iend;
                        match iid {
                            0x002A_D7B1 => {
                                let scale = read_ebml_uint(idata).unwrap_or(0);
                                if scale == 0 {
                                    return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                        "WebM TimestampScale cannot be zero",
                                    ));
                                }
                                timestamp_scale_ns = scale;
                            }
                            0x4489 => {
                                let dur = read_ebml_float(idata).ok_or(
                                    SoundboardAudioBoundsError::UnsupportedContainer(
                                        "Malformed WebM Duration float",
                                    ),
                                )?;
                                if !dur.is_finite() || dur < 0.0 {
                                    return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                        "Invalid WebM Duration value",
                                    ));
                                }
                                info_duration_ticks = Some(dur);
                            }
                            _ => {}
                        }
                    }
                }
                0x1654_AE6B => {
                    if saw_tracks {
                        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                            "WebM Segment contains duplicate Tracks elements",
                        ));
                    }
                    saw_tracks = true;
                    let mut tpos = 0usize;
                    while tpos < child.len() {
                        let Some((tid, tid_len)) = read_ebml_id(child, tpos) else {
                            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed WebM Tracks child",
                            ));
                        };
                        let Some((tsize_opt, tsize_len)) = read_ebml_size(child, tpos + tid_len)
                        else {
                            return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                "Malformed WebM Tracks child size",
                            ));
                        };
                        let tstart = tpos + tid_len + tsize_len;
                        let tlen = usize::try_from(tsize_opt.ok_or(
                            SoundboardAudioBoundsError::UnsupportedContainer(
                                "Unbounded WebM TrackEntry",
                            ),
                        )?)
                        .map_err(|_| {
                            SoundboardAudioBoundsError::UnsupportedContainer(
                                "Oversized WebM TrackEntry",
                            )
                        })?;
                        let tend = tstart
                            .checked_add(tlen)
                            .filter(|&e| e <= child.len())
                            .ok_or(SoundboardAudioBoundsError::UnsupportedContainer(
                                "Truncated WebM TrackEntry",
                            ))?;
                        let tdata = &child[tstart..tend];
                        tpos = tend;
                        if tid == 0xAE
                            && let Some(track) = parse_webm_track_entry(tdata)?
                        {
                            if audio_tracks
                                .iter()
                                .any(|existing| existing.track_number == track.track_number)
                            {
                                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                    "WebM Tracks contains duplicate audio TrackNumber",
                                ));
                            }
                            if audio_tracks.len() >= 8 {
                                return Err(SoundboardAudioBoundsError::UnsupportedContainer(
                                    "WebM contains too many audio tracks",
                                ));
                            }
                            audio_tracks.push(track);
                        }
                    }
                }
                0x1F43_B675 => {
                    cluster_slices.push(child);
                }
                _ => {}
            }
        }
    }

    if !saw_segment || audio_tracks.is_empty() {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "WebM container has no supported audio track",
        ));
    }

    // Pass 2: inspect EVERY Cluster against the complete audio_tracks table.
    for cluster in cluster_slices {
        inspect_webm_cluster(cluster, &mut audio_tracks, &mut element_budget)?;
    }

    let info_duration_ns = match info_duration_ticks {
        Some(ticks) => {
            let ns = ticks * (timestamp_scale_ns as f64);
            if !ns.is_finite() || ns > (MAX_SOUNDBOARD_DURATION_NS as f64) {
                return Err(SoundboardAudioBoundsError::ExceedsBounds(
                    "Soundboard clip exceeds the maximum allowed audio duration",
                ));
            }
            ns.max(0.0).round() as u128
        }
        None => 0,
    };

    let mut total_pcm_bytes = 0u64;
    let mut total_vorbis_upper_duration_ns = 0u128;
    let mut total_vorbis_upper_pcm_bytes = 0u64;
    let mut saw_any_audio_block = false;
    for track in &audio_tracks {
        if track.block_count == 0 {
            continue;
        }
        saw_any_audio_block = true;
        let span_ticks = match (track.min_ts, track.max_ts) {
            (Some(min_ts), Some(max_ts)) => max_ts.saturating_sub(min_ts).max(0) as u128,
            _ => 0,
        };
        let span_ns = span_ticks.saturating_mul(u128::from(timestamp_scale_ns));
        if span_ns > MAX_SOUNDBOARD_DURATION_NS {
            return Err(SoundboardAudioBoundsError::ExceedsBounds(
                "Soundboard clip exceeds the maximum allowed audio duration",
            ));
        }

        let effective_ns = match track.codec {
            WebmAudioCodec::Opus => {
                check_sample_bounds(track.opus_samples, track.sample_rate, track.channels)?;
                let opus_ns = (u128::from(track.opus_samples) * 1_000_000_000)
                    / u128::from(track.sample_rate);
                opus_ns.max(span_ns).max(info_duration_ns)
            }
            WebmAudioCodec::Vorbis => {
                let lower_samples = track
                    .vorbis_frames
                    .saturating_sub(1)
                    .saturating_mul(track.vorbis_blocksize_0 / 2);
                let lower_ns =
                    (u128::from(lower_samples) * 1_000_000_000) / u128::from(track.sample_rate);
                let upper_samples = track
                    .vorbis_frames
                    .saturating_mul(track.vorbis_blocksize_1 / 2);
                let upper_ns =
                    (u128::from(upper_samples) * 1_000_000_000) / u128::from(track.sample_rate);
                let upper_pcm =
                    resampled_pcm_bytes(upper_samples, track.sample_rate, track.channels);
                total_vorbis_upper_duration_ns =
                    total_vorbis_upper_duration_ns.saturating_add(upper_ns);
                total_vorbis_upper_pcm_bytes =
                    total_vorbis_upper_pcm_bytes.saturating_add(upper_pcm);
                check_vorbis_upper_bounds(
                    total_vorbis_upper_duration_ns,
                    total_vorbis_upper_pcm_bytes,
                )?;

                let effective = span_ns.max(info_duration_ns).max(lower_ns).max(1_000_000);
                if effective > MAX_SOUNDBOARD_DURATION_NS {
                    return Err(SoundboardAudioBoundsError::ExceedsBounds(
                        "Soundboard clip exceeds the maximum allowed audio duration",
                    ));
                }
                effective
            }
        };

        let frames =
            ((effective_ns.saturating_mul(u128::from(track.sample_rate))) / 1_000_000_000).max(1);
        let frames_u64 = u64::try_from(frames).unwrap_or(u64::MAX);
        check_sample_bounds(frames_u64, track.sample_rate, track.channels)?;
        total_pcm_bytes = total_pcm_bytes.saturating_add(resampled_pcm_bytes(
            frames_u64,
            track.sample_rate,
            track.channels,
        ));
    }

    if !saw_any_audio_block {
        return Err(SoundboardAudioBoundsError::UnsupportedContainer(
            "WebM container contains no audio blocks",
        ));
    }
    if total_pcm_bytes > MAX_SOUNDBOARD_DECODED_PCM_BYTES {
        return Err(SoundboardAudioBoundsError::ExceedsBounds(
            "Soundboard clip decoded PCM size exceeds safety limit",
        ));
    }

    Ok(())
}

/// Test helpers for generating minimal valid audio containers across unit test suites.
#[cfg(test)]
pub(crate) mod test_fixtures {
    use super::flac_crc8;

    /// Build a minimal valid Ogg Opus stream embedding `tag` in `OpusTags` and
    /// padding the vendor comment so the encoded length is at least `min_bytes`
    /// (safe up to 60 KiB per comment page).
    pub(crate) fn valid_ogg_opus_tagged(tag: &str, min_bytes: usize) -> Vec<u8> {
        let base_overhead = 47 + 44 + 31; // OpusHead + empty OpusTags + 1 audio page
        let desired_vendor_len = tag.len().max(min_bytes.saturating_sub(base_overhead));
        let mut vendor = tag.as_bytes().to_vec();
        if vendor.len() < desired_vendor_len {
            vendor.resize(desired_vendor_len, b'x');
        }
        let mut out = Vec::new();
        let serial = 0x1234_5678u32;

        let mut opus_head = Vec::with_capacity(19);
        opus_head.extend_from_slice(b"OpusHead");
        opus_head.push(1);
        opus_head.push(2);
        opus_head.extend_from_slice(&0u16.to_le_bytes());
        opus_head.extend_from_slice(&48_000u32.to_le_bytes());
        opus_head.extend_from_slice(&0i16.to_le_bytes());
        opus_head.push(0);
        push_ogg_page(&mut out, 0x02, 0, serial, 0, &[&opus_head]);

        let mut opus_tags = Vec::with_capacity(16 + vendor.len());
        opus_tags.extend_from_slice(b"OpusTags");
        opus_tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        opus_tags.extend_from_slice(&vendor);
        opus_tags.extend_from_slice(&0u32.to_le_bytes());
        push_ogg_page(&mut out, 0x00, 0, serial, 1, &[&opus_tags]);

        let pkt = [0xFCu8, 0x00, 0x00];
        push_ogg_page(&mut out, 0x04, 960, serial, 2, &[&pkt]);
        out
    }

    /// Build a minimal valid Ogg Opus stream with `num_20ms_packets` silent 20 ms
    /// Opus packets (each 960 samples at 48 kHz).
    pub(crate) fn valid_ogg_opus(
        channels: u8,
        num_20ms_packets: usize,
        comment_pad: usize,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        let serial = 0x1234_5678u32;

        let mut opus_head = Vec::with_capacity(19);
        opus_head.extend_from_slice(b"OpusHead");
        opus_head.push(1);
        opus_head.push(channels);
        opus_head.extend_from_slice(&0u16.to_le_bytes());
        opus_head.extend_from_slice(&48_000u32.to_le_bytes());
        opus_head.extend_from_slice(&0i16.to_le_bytes());
        opus_head.push(0);
        push_ogg_page(&mut out, 0x02, 0, serial, 0, &[&opus_head]);

        let mut opus_tags = Vec::with_capacity(16 + comment_pad);
        opus_tags.extend_from_slice(b"OpusTags");
        opus_tags.extend_from_slice(&(comment_pad as u32).to_le_bytes());
        opus_tags.resize(opus_tags.len() + comment_pad, b'a');
        opus_tags.extend_from_slice(&0u32.to_le_bytes());
        push_ogg_page(&mut out, 0x00, 0, serial, 1, &[&opus_tags]);

        let pkt = [0xFCu8, 0x00, 0x00];
        let mut granule = 0i64;
        let chunks: Vec<&[u8]> = vec![&pkt; num_20ms_packets.max(1)];
        for (seq, (idx, chunk)) in (2u32..).zip(chunks.chunks(50).enumerate()) {
            let is_last = (idx + 1) * 50 >= chunks.len();
            granule += (chunk.len() as i64) * 960;
            push_ogg_page(
                &mut out,
                if is_last { 0x04 } else { 0x00 },
                granule,
                serial,
                seq,
                chunk,
            );
        }
        out
    }

    pub(crate) fn push_ogg_page(
        out: &mut Vec<u8>,
        header_type: u8,
        granule_pos: i64,
        serial: u32,
        seq: u32,
        packets: &[&[u8]],
    ) {
        let mut lacing = Vec::new();
        let mut body = Vec::new();
        for pkt in packets {
            let mut rem = pkt.len();
            while rem >= 255 {
                lacing.push(255u8);
                rem -= 255;
            }
            lacing.push(rem as u8);
            body.extend_from_slice(pkt);
        }
        assert!(lacing.len() <= 255, "test page has too many segments");
        out.extend_from_slice(b"OggS");
        out.push(0);
        out.push(header_type);
        out.extend_from_slice(&granule_pos.to_le_bytes());
        out.extend_from_slice(&serial.to_le_bytes());
        out.extend_from_slice(&seq.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.push(lacing.len() as u8);
        out.extend_from_slice(&lacing);
        out.extend_from_slice(&body);
    }

    pub(crate) fn valid_wav(sample_rate: u32, channels: u16, frames: u32) -> Vec<u8> {
        let bits_per_sample = 16u16;
        let block_align = channels * (bits_per_sample / 8);
        let byte_rate = sample_rate * u32::from(block_align);
        let data_len = frames * u32::from(block_align);
        let riff_len = 36 + data_len;
        let mut out = Vec::with_capacity(44 + data_len as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&riff_len.to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&bits_per_sample.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        out.resize(out.len() + data_len as usize, 0);
        out
    }

    pub(crate) fn build_flac(
        sample_rate: u32,
        channels: u32,
        declared_total_samples: u64,
        frame_count: usize,
        frame_block_code: u8,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"fLaC");
        out.push(0x80);
        out.extend_from_slice(&[0x00, 0x00, 34]);
        let mut info = [0u8; 34];
        info[0..2].copy_from_slice(&4096u16.to_be_bytes());
        info[2..4].copy_from_slice(&4096u16.to_be_bytes());
        let packed = (u64::from(sample_rate) << 44)
            | (u64::from(channels - 1) << 41)
            | (15u64 << 36)
            | (declared_total_samples & 0xF_FFFF_FFFF);
        info[10..18].copy_from_slice(&packed.to_be_bytes());
        out.extend_from_slice(&info);

        for i in 0..frame_count {
            let mut hdr = vec![
                0xFF,
                0xF8,
                frame_block_code << 4,
                ((channels as u8 - 1) << 4) | 0x08,
                (i % 128) as u8,
            ];
            let crc = flac_crc8(&hdr);
            hdr.push(crc);
            hdr.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00]);
            out.extend_from_slice(&hdr);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::test_fixtures::{build_flac, push_ogg_page, valid_ogg_opus, valid_wav};
    use super::{SoundboardAudioBoundsError, flac_crc8, validate_soundboard_audio_container};

    fn build_mp3_frames(num_frames: usize) -> Vec<u8> {
        // MPEG-1 Layer III, 128 kbps, 48 kHz, stereo, no padding:
        // frame_size = 144 * 128000 / 48000 = 384 bytes; 1152 samples = 24 ms/frame.
        let mut out = Vec::with_capacity(num_frames * 384);
        for _ in 0..num_frames {
            let start = out.len();
            out.extend_from_slice(&[0xFF, 0xFB, 0x94, 0x00]);
            out.resize(start + 384, 0x00);
        }
        out
    }

    fn build_m4a_minimal() -> Vec<u8> {
        let mut ftyp = Vec::new();
        ftyp.extend_from_slice(&20u32.to_be_bytes());
        ftyp.extend_from_slice(b"ftyp");
        ftyp.extend_from_slice(b"M4A ");
        ftyp.extend_from_slice(&0u32.to_be_bytes());
        ftyp.extend_from_slice(b"M4A ");
        ftyp
    }

    fn build_apev2_tag(body: &[u8], item_count: u32, valid_footer: bool) -> Vec<u8> {
        let tag_size = u32::try_from(body.len() + 32).expect("apev2 size");
        let mut out = Vec::with_capacity(body.len() + 64);
        // Header (flags bit 29 = is_header, bit 31 = contains_header)
        out.extend_from_slice(b"APETAGEX");
        out.extend_from_slice(&2000u32.to_le_bytes());
        out.extend_from_slice(&tag_size.to_le_bytes());
        out.extend_from_slice(&item_count.to_le_bytes());
        out.extend_from_slice(&((1u32 << 31) | (1u32 << 29)).to_le_bytes());
        out.extend_from_slice(&[0u8; 8]);
        out.extend_from_slice(body);
        // Footer
        out.extend_from_slice(b"APETAGEX");
        if valid_footer {
            out.extend_from_slice(&2000u32.to_le_bytes());
            out.extend_from_slice(&tag_size.to_le_bytes());
            out.extend_from_slice(&item_count.to_le_bytes());
            out.extend_from_slice(&(1u32 << 31).to_le_bytes());
            out.extend_from_slice(&[0u8; 8]);
        } else {
            out.extend_from_slice(&[0u8; 24]);
        }
        out
    }

    fn ebml_vint_size(val: usize) -> Vec<u8> {
        if val < 0x7F {
            vec![0x80 | (val as u8)]
        } else if val < 0x3FFF {
            vec![0x40 | ((val >> 8) as u8), (val & 0xFF) as u8]
        } else {
            vec![
                0x20 | ((val >> 16) as u8),
                ((val >> 8) & 0xFF) as u8,
                (val & 0xFF) as u8,
            ]
        }
    }

    fn ebml_elem(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(id);
        out.extend_from_slice(&ebml_vint_size(payload.len()));
        out.extend_from_slice(payload);
        out
    }

    fn opus_head_bytes(channels: u8) -> Vec<u8> {
        let mut h = Vec::with_capacity(19);
        h.extend_from_slice(b"OpusHead");
        h.push(1);
        h.push(channels);
        h.extend_from_slice(&0u16.to_le_bytes());
        h.extend_from_slice(&48_000u32.to_le_bytes());
        h.extend_from_slice(&0i16.to_le_bytes());
        h.push(0);
        h
    }

    fn build_webm_opus_ex(
        info_duration_ms: f32,
        cluster_ts_ms: u32,
        num_60ms_blocks: usize,
        cluster_before_tracks: bool,
        include_content_encodings: bool,
        opus_head_channels: u8,
    ) -> Vec<u8> {
        let ebml_hdr = ebml_elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &ebml_elem(&[0x42, 0x82], b"webm"),
        );

        let mut info_body = Vec::new();
        info_body.extend_from_slice(&ebml_elem(&[0x2A, 0xD7, 0xB1], &1_000_000u32.to_be_bytes()));
        info_body.extend_from_slice(&ebml_elem(&[0x44, 0x89], &info_duration_ms.to_be_bytes()));
        let info = ebml_elem(&[0x15, 0x49, 0xA9, 0x66], &info_body);

        let mut audio_body = Vec::new();
        audio_body.extend_from_slice(&ebml_elem(&[0x9F], &[2u8])); // EBML says 2 channels
        audio_body.extend_from_slice(&ebml_elem(&[0xB5], &48_000.0f32.to_be_bytes()));
        let audio = ebml_elem(&[0xE1], &audio_body);

        let mut track_body = Vec::new();
        track_body.extend_from_slice(&ebml_elem(&[0xD7], &[1u8]));
        track_body.extend_from_slice(&ebml_elem(&[0x83], &[2u8]));
        track_body.extend_from_slice(&ebml_elem(&[0x86], b"A_OPUS"));
        track_body.extend_from_slice(&ebml_elem(
            &[0x63, 0xA2],
            &opus_head_bytes(opus_head_channels),
        ));
        if include_content_encodings {
            // ContentEncodings (0x6D80) -> Header stripping
            track_body.extend_from_slice(&ebml_elem(&[0x6D, 0x80], &[0x62, 0x40, 0x80]));
        }
        track_body.extend_from_slice(&audio);
        let track_entry = ebml_elem(&[0xAE], &track_body);
        let tracks = ebml_elem(&[0x16, 0x54, 0xAE, 0x6B], &track_entry);

        let mut cluster_body = Vec::new();
        cluster_body.extend_from_slice(&ebml_elem(&[0xE7], &cluster_ts_ms.to_be_bytes()));
        for i in 0..num_60ms_blocks {
            let rel_ts = ((i * 60).min(30_000)) as i16;
            let mut sb = vec![0x81];
            sb.extend_from_slice(&rel_ts.to_be_bytes());
            sb.push(0x80);
            sb.push(0x18); // 60 ms SILK, c=0
            sb.push(0x00);
            cluster_body.extend_from_slice(&ebml_elem(&[0xA3], &sb));
        }
        let cluster = ebml_elem(&[0x1F, 0x43, 0xB6, 0x75], &cluster_body);

        let mut seg_body = Vec::new();
        seg_body.extend_from_slice(&info);
        if cluster_before_tracks {
            seg_body.extend_from_slice(&cluster);
            seg_body.extend_from_slice(&tracks);
        } else {
            seg_body.extend_from_slice(&tracks);
            seg_body.extend_from_slice(&cluster);
        }
        let segment = ebml_elem(&[0x18, 0x53, 0x80, 0x67], &seg_body);

        let mut out = Vec::new();
        out.extend_from_slice(&ebml_hdr);
        out.extend_from_slice(&segment);
        out
    }

    #[test]
    fn accepts_valid_clips_across_all_five_bounded_soundboard_containers() {
        assert_eq!(
            validate_soundboard_audio_container(&valid_wav(48_000, 2, 48_000)),
            Ok("audio/wav")
        );
        assert_eq!(
            validate_soundboard_audio_container(&build_flac(48_000, 2, 48_000, 12, 0x0C)),
            Ok("audio/flac")
        );
        assert_eq!(
            validate_soundboard_audio_container(&valid_ogg_opus(2, 50, 0)),
            Ok("audio/ogg")
        );
        assert_eq!(
            validate_soundboard_audio_container(&build_mp3_frames(42)),
            Ok("audio/mpeg")
        );
        // Valid MP3 with legitimate small trailing text APEv2 tag + ID3v1 footer passes.
        let mut mp3_with_ape = build_mp3_frames(20);
        let mut ape_item = Vec::new();
        ape_item.extend_from_slice(&5u32.to_le_bytes());
        ape_item.extend_from_slice(&0u32.to_le_bytes());
        ape_item.extend_from_slice(b"TITLE\0hello");
        mp3_with_ape.extend_from_slice(&build_apev2_tag(&ape_item, 1, true));
        let mut id3v1 = vec![0u8; 128];
        id3v1[0..3].copy_from_slice(b"TAG");
        mp3_with_ape.extend_from_slice(&id3v1);
        assert_eq!(
            validate_soundboard_audio_container(&mp3_with_ape),
            Ok("audio/mpeg")
        );
        assert_eq!(
            validate_soundboard_audio_container(&build_webm_opus_ex(
                1_200.0, 0, 20, false, false, 2
            )),
            Ok("audio/webm")
        );
    }

    #[test]
    fn rejects_flac_decompression_bombs_and_mismatched_midstream_frames() {
        // 1. Declared 1 hour in STREAMINFO.
        let huge_declared = build_flac(48_000, 2, 48_000 * 3600, 1, 0x0C);
        assert!(matches!(
            validate_soundboard_audio_container(&huge_declared),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 2. Spoofed tiny STREAMINFO (1 s) hiding 200 x 4096-sample frames (~17 s).
        let spoofed_frames = build_flac(48_000, 2, 48_000, 200, 0x0C);
        assert!(matches!(
            validate_soundboard_audio_container(&spoofed_frames),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 3. Mid-stream mismatched-parameter FLAC frames (8 kHz mono inside 48 kHz stereo) must NOT be skipped.
        let mut mismatched = build_flac(48_000, 2, 48_000, 1, 0x0C);
        for i in 0..40usize {
            let mut hdr = vec![0xFF, 0xF8, (0x0C << 4) | 0x04, 0x08, (i % 128) as u8]; // 4096 samples @ 8 kHz mono = 0.512 s each -> 20.5 s
            let crc = flac_crc8(&hdr);
            hdr.push(crc);
            hdr.extend_from_slice(&[0u8; 5]);
            mismatched.extend_from_slice(&hdr);
        }
        assert!(matches!(
            validate_soundboard_audio_container(&mismatched),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 4. Unbounded STREAMINFO (total_samples == 0).
        let unbounded = build_flac(48_000, 2, 0, 1, 0x0C);
        assert!(matches!(
            validate_soundboard_audio_container(&unbounded),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));
    }

    #[test]
    fn rejects_mp3_polyglots_and_midstream_or_smuggled_apev2_tags() {
        // 1. Mid-stream APETAGEX early-break bypass (1 valid frame + APETAGEX + 700 frames = 16.8 s).
        let mut apetage_bomb = build_mp3_frames(1);
        apetage_bomb.extend_from_slice(b"APETAGEX");
        apetage_bomb.extend_from_slice(&build_mp3_frames(700));
        assert!(matches!(
            validate_soundboard_audio_container(&apetage_bomb),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 2. Spec-compliant trailing APEv2 tag smuggling 700 valid MPEG frames inside COMMENT item.
        let hidden_frames = build_mp3_frames(700);
        let mut ape_item = Vec::new();
        ape_item.extend_from_slice(&(hidden_frames.len() as u32).to_le_bytes());
        ape_item.extend_from_slice(&0u32.to_le_bytes());
        ape_item.extend_from_slice(b"COMMENT\0");
        ape_item.extend_from_slice(&hidden_frames);
        let mut smuggled_valid_ape = build_mp3_frames(1);
        smuggled_valid_ape.extend_from_slice(&build_apev2_tag(&ape_item, 1, true));
        assert!(validate_soundboard_audio_container(&smuggled_valid_ape).is_err());

        // 3. Trailing APEv2 tag with invalid footer (ver=0/size=0) smuggling frames.
        let mut bad_footer_ape = build_mp3_frames(1);
        bad_footer_ape.extend_from_slice(&build_apev2_tag(&hidden_frames, 0, false));
        assert!(validate_soundboard_audio_container(&bad_footer_ape).is_err());

        // 4. Even a tiny (< 4 KiB) APEv2 tag smuggling MPEG frames must NOT bypass frame scanning!
        let mut tiny_smuggled = build_mp3_frames(665); // ~15.96 s
        let extra_frames = build_mp3_frames(5); // +120 ms -> > 16 s total
        tiny_smuggled.extend_from_slice(&build_apev2_tag(&extra_frames, 0, true));
        assert!(matches!(
            validate_soundboard_audio_container(&tiny_smuggled),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 5. ID3v2 + fLaC polyglot (10-byte ID3v2 header + FLAC bomb).
        let mut id3_flac_polyglot = b"ID3\x03\x00\x00\x00\x00\x00\x00".to_vec();
        id3_flac_polyglot.extend_from_slice(&build_flac(48_000, 2, 48_000 * 3600, 1, 0x0C));
        assert!(matches!(
            validate_soundboard_audio_container(&id3_flac_polyglot),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));

        // 6. ID3v2 + OggS polyglot.
        let mut id3_ogg_polyglot = b"ID3\x03\x00\x00\x00\x00\x00\x00".to_vec();
        id3_ogg_polyglot.extend_from_slice(&valid_ogg_opus(2, 900, 0));
        assert!(matches!(
            validate_soundboard_audio_container(&id3_ogg_polyglot),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));

        // 7. Long MP3 with 1 junk byte after frame 1 still resyncs and rejects as ExceedsBounds.
        let mut long_mp3 = build_mp3_frames(1);
        long_mp3.push(0xAA);
        long_mp3.extend_from_slice(&build_mp3_frames(700));
        assert!(matches!(
            validate_soundboard_audio_container(&long_mp3),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));
    }

    #[test]
    fn rejects_mp4_m4a_soundboard_clips_fail_closed() {
        assert!(matches!(
            validate_soundboard_audio_container(&build_m4a_minimal()),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));
    }

    #[test]
    fn rejects_webm_content_encodings_seekhead_cluster_before_tracks_and_opus_channel_mismatch() {
        // 1. ContentEncodings (0x6D80) header-stripping / zlib track rejected fail-closed.
        let content_enc_bomb = build_webm_opus_ex(1_000.0, 0, 10, false, true, 2);
        assert!(matches!(
            validate_soundboard_audio_container(&content_enc_bomb),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));

        // 2. SeekHead ordering: 300 x 60 ms Cluster (18 s) placed BEFORE Tracks must still be inspected!
        let seekhead_bomb = build_webm_opus_ex(1_000.0, 0, 300, true, false, 2);
        assert!(matches!(
            validate_soundboard_audio_container(&seekhead_bomb),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 3. OpusHead channel count (8) disagreeing with EBML Channels (2) rejected fail-closed.
        let mismatch_ch = build_webm_opus_ex(1_000.0, 0, 10, false, false, 8);
        assert!(matches!(
            validate_soundboard_audio_container(&mismatch_ch),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));

        // 4. Spoofed Info.Duration (1 s) with 300 x 60 ms Opus blocks (18 s).
        let spoofed_webm = build_webm_opus_ex(1_000.0, 0, 300, false, false, 2);
        assert!(matches!(
            validate_soundboard_audio_container(&spoofed_webm),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 5. Duplicate TrackNumber in Tracks rejected fail-closed.
        let ebml_hdr = ebml_elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &ebml_elem(&[0x42, 0x82], b"webm"),
        );
        let mut audio_body = Vec::new();
        audio_body.extend_from_slice(&ebml_elem(&[0x9F], &[2u8]));
        audio_body.extend_from_slice(&ebml_elem(&[0xB5], &48_000.0f32.to_be_bytes()));
        let mut track_body = Vec::new();
        track_body.extend_from_slice(&ebml_elem(&[0xD7], &[1u8]));
        track_body.extend_from_slice(&ebml_elem(&[0x83], &[2u8]));
        track_body.extend_from_slice(&ebml_elem(&[0x86], b"A_OPUS"));
        track_body.extend_from_slice(&ebml_elem(&[0x63, 0xA2], &opus_head_bytes(2)));
        track_body.extend_from_slice(&ebml_elem(&[0xE1], &audio_body));
        let track_entry = ebml_elem(&[0xAE], &track_body);
        let mut dup_tracks_body = Vec::new();
        dup_tracks_body.extend_from_slice(&track_entry);
        dup_tracks_body.extend_from_slice(&track_entry);
        let dup_tracks = ebml_elem(&[0x16, 0x54, 0xAE, 0x6B], &dup_tracks_body);
        let mut dup_webm = Vec::new();
        dup_webm.extend_from_slice(&ebml_hdr);
        dup_webm.extend_from_slice(&ebml_elem(&[0x18, 0x53, 0x80, 0x67], &dup_tracks));
        assert!(matches!(
            validate_soundboard_audio_container(&dup_webm),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));
    }

    #[test]
    fn rejects_ogg_opus_forged_granule_low_sr_vorbis_and_chained_vorbis_amplification() {
        // 1. Forged low granule_pos on Ogg Opus (400 x 60 ms = 24 s).
        let mut forged = Vec::new();
        let serial = 0xCAFE_BABEu32;
        push_ogg_page(&mut forged, 0x02, 0, serial, 0, &[&opus_head_bytes(2)]);
        push_ogg_page(
            &mut forged,
            0x00,
            0,
            serial,
            1,
            &[b"OpusTags\0\0\0\0\0\0\0\0"],
        );
        let pkt_60ms = [0x18u8, 0x00];
        let pkts: Vec<&[u8]> = vec![&pkt_60ms; 400];
        for (idx, chunk) in pkts.chunks(50).enumerate() {
            let is_last = (idx + 1) * 50 >= pkts.len();
            push_ogg_page(
                &mut forged,
                if is_last { 0x04 } else { 0x00 },
                48_000,
                serial,
                (idx + 2) as u32,
                chunk,
            );
        }
        assert!(matches!(
            validate_soundboard_audio_container(&forged),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 2. Low-sample-rate 8 kHz mono Ogg Vorbis (bs0=64, bs1=8192, 2048 pkts, forged granule=8000).
        fn make_vorbis_stream(
            serial: u32,
            sr: u32,
            channels: u8,
            bs0_exp: u8,
            bs1_exp: u8,
            pkts: usize,
            granule: i64,
        ) -> Vec<u8> {
            let mut out = Vec::new();
            let mut id = vec![0u8; 30];
            id[0..7].copy_from_slice(b"\x01vorbis");
            id[11] = channels;
            id[12..16].copy_from_slice(&sr.to_le_bytes());
            id[28] = (bs1_exp << 4) | (bs0_exp & 0x0F);
            id[29] = 1;
            push_ogg_page(&mut out, 0x02, 0, serial, 0, &[&id]);
            push_ogg_page(
                &mut out,
                0x00,
                0,
                serial,
                1,
                &[b"\x03vorbis", b"\x05vorbis"],
            );
            let audio_pkt = [0x00u8, 0x01];
            let all_pkts: Vec<&[u8]> = vec![&audio_pkt; pkts];
            for (idx, chunk) in all_pkts.chunks(200).enumerate() {
                let is_last = (idx + 1) * 200 >= all_pkts.len();
                push_ogg_page(
                    &mut out,
                    if is_last { 0x04 } else { 0x00 },
                    if is_last { granule } else { -1 },
                    serial,
                    (idx + 2) as u32,
                    chunk,
                );
            }
            out
        }

        let low_sr_vorbis = make_vorbis_stream(1, 8_000, 1, 6, 13, 2_048, 8_000);
        assert!(matches!(
            validate_soundboard_audio_container(&low_sr_vorbis),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        // 3. Chained multi-stream Ogg Vorbis (16 streams x 500 packets with bs1=8192) must accumulate across streams!
        let mut chained = Vec::new();
        for s in 1..=16u32 {
            chained.extend_from_slice(&make_vorbis_stream(s, 48_000, 2, 6, 13, 500, 48_000));
        }
        assert!(matches!(
            validate_soundboard_audio_container(&chained),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));
    }

    #[test]
    fn ogg_allows_trailing_zero_padding_after_eos_and_rejects_smuggled_or_midstream_trailers() {
        fn make_opus_stream(serial: u32, with_eos: bool, empty_eos_page: bool) -> Vec<u8> {
            let mut out = Vec::new();
            push_ogg_page(&mut out, 0x02, 0, serial, 0, &[&opus_head_bytes(2)]);
            push_ogg_page(&mut out, 0x00, 0, serial, 1, &[b"OpusTags\0\0\0\0\0\0\0\0"]);
            let pkt_60ms = [0x18u8, 0x00];
            let audio_header_type = if with_eos && !empty_eos_page {
                0x04
            } else {
                0x00
            };
            push_ogg_page(&mut out, audio_header_type, 2_880, serial, 2, &[&pkt_60ms]);
            if with_eos && empty_eos_page {
                push_ogg_page(&mut out, 0x04, 2_880, serial, 3, &[]);
            }
            out
        }

        // 1. Valid Ogg Opus ending in an empty EOS page padded with 10,967 trailing 0x00 bytes (Discord export pattern).
        let base_empty_eos = make_opus_stream(0x0100_0000, true, true);
        let mut padded_power_of_two = base_empty_eos.clone();
        padded_power_of_two.resize(base_empty_eos.len() + 10_967, 0x00);
        assert_eq!(
            validate_soundboard_audio_container(&padded_power_of_two).expect("padded ogg allowed"),
            "audio/ogg"
        );

        // 2. Short (< 27 byte) trailing 0x00 padding after EOS is also accepted.
        let mut padded_short = base_empty_eos.clone();
        padded_short.push(0x00);
        assert_eq!(
            validate_soundboard_audio_container(&padded_short).expect("1-byte zero tail allowed"),
            "audio/ogg"
        );

        // 3. Valid chained 2-stream Ogg Opus (no gap between EOS and next BOS) with trailing 0x00 padding passes.
        let mut chained_padded = make_opus_stream(1, true, false);
        chained_padded.extend_from_slice(&make_opus_stream(2, true, true));
        chained_padded.resize(chained_padded.len() + 1_024, 0x00);
        assert_eq!(
            validate_soundboard_audio_container(&chained_padded).expect("chained padded allowed"),
            "audio/ogg"
        );

        // 4. Chained Ogg stream smuggled behind zero padding after EOS MUST be rejected.
        let mut smuggled_after_zeros = base_empty_eos.clone();
        smuggled_after_zeros.resize(base_empty_eos.len() + 64, 0x00);
        smuggled_after_zeros.extend_from_slice(&make_opus_stream(2, true, false));
        assert!(matches!(
            validate_soundboard_audio_container(&smuggled_after_zeros),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed Ogg page header"
            ))
        ));

        // 5. Non-zero polyglot trailer after EOS (directly or after zero padding) MUST be rejected.
        let mut polyglot_tail = base_empty_eos.clone();
        polyglot_tail.resize(base_empty_eos.len() + 128, 0x00);
        polyglot_tail.extend_from_slice(b"<html>");
        assert!(matches!(
            validate_soundboard_audio_container(&polyglot_tail),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed Ogg page header"
            ))
        ));

        // 6. Trailing 0x00 padding before EOS (active logical stream not terminated) MUST be rejected.
        let mut no_eos_padded = make_opus_stream(0x0100_0000, false, false);
        no_eos_padded.resize(no_eos_padded.len() + 64, 0x00);
        assert!(matches!(
            validate_soundboard_audio_container(&no_eos_padded),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(
                "Malformed Ogg page header"
            ))
        ));
    }

    #[test]
    fn rejects_wav_duplicate_fmt_and_truncated_or_dummy_payloads() {
        // WAV duplicate fmt chunk overwrite bypass (fmt #1 = 8 kHz 8-bit mono, fmt #2 = 96 kHz).
        let mut dup_wav = valid_wav(48_000, 2, 100);
        let second_fmt = dup_wav[12..36].to_vec();
        dup_wav.extend_from_slice(&second_fmt);
        assert!(matches!(
            validate_soundboard_audio_container(&dup_wav),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));

        // WAV huge data chunk header.
        let mut huge_wav = valid_wav(48_000, 2, 100);
        let fake_data_len = 48_000u32 * 20 * 4;
        huge_wav[40..44].copy_from_slice(&fake_data_len.to_le_bytes());
        assert!(matches!(
            validate_soundboard_audio_container(&huge_wav),
            Err(SoundboardAudioBoundsError::ExceedsBounds(_))
        ));

        assert!(matches!(
            validate_soundboard_audio_container(b"OggSnot-a-real-ogg"),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));
        assert!(matches!(
            validate_soundboard_audio_container(b"fLaC\x00\x00\x00\x22"),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));
        assert!(matches!(
            validate_soundboard_audio_container(b"RIFF\x24\x00\x00\x00WAVEfmt "),
            Err(SoundboardAudioBoundsError::UnsupportedContainer(_))
        ));
    }
}

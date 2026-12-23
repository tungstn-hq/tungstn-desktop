//! Checked conversion of VideoToolbox samples to complete pre-encoded access units.

#[cfg(target_os = "macos")]
mod av1;
#[cfg(target_os = "macos")]
pub(crate) use av1::Av1Samples;

use bytes::{Bytes, BytesMut};
use thiserror::Error;

const MAX_ACCESS_UNIT_BYTES: usize = 16 * 1024 * 1024;
const START_CODE: &[u8] = &[0, 0, 0, 1];

/// Validate FFmpeg's already-framed H.264 output without rewriting its bytes.
/// Return keyframe parameter sets so configuration epochs retain native semantics.
#[cfg(any(feature = "ffmpeg-videotoolbox", test))]
pub(crate) fn validate_h264_annex_b(
    sample: &[u8],
    keyframe: bool,
) -> Result<Vec<Vec<u8>>, BitstreamError> {
    if sample.is_empty() || sample.len() > MAX_ACCESS_UNIT_BYTES {
        return Err(BitstreamError::InvalidSample);
    }
    let prefix = if sample.starts_with(START_CODE) {
        4
    } else if sample.starts_with(&[0, 0, 1]) {
        3
    } else {
        return Err(BitstreamError::InvalidH264);
    };
    let mut remaining = &sample[prefix..];
    let mut sets = Vec::new();
    let mut has_idr = false;
    let mut has_picture = false;
    let mut sps = false;
    let mut pps = false;
    loop {
        let next = remaining.windows(3).position(|bytes| bytes == [0, 0, 1]);
        let mut nal = &remaining[..next.unwrap_or(remaining.len())];
        // Annex B trailing_zero_8bits, including a fourth start-code byte.
        while nal.last() == Some(&0) {
            nal = &nal[..nal.len() - 1];
        }
        let header = *nal.first().ok_or(BitstreamError::InvalidH264)?;
        let kind = header & 31;
        if header & 0x80 != 0 || kind == 0 || kind >= 24 {
            return Err(BitstreamError::InvalidH264);
        }
        has_idr |= kind == 5;
        has_picture |= matches!(kind, 1 | 5);
        if matches!(kind, 7 | 8) {
            if !keyframe || sets.len() == 32 {
                return Err(BitstreamError::InvalidH264);
            }
            if kind == 7 {
                validate_h264_sps_profile(nal)?;
                sps = true;
            }
            if kind == 8 {
                pps = true;
            }
            sets.push(nal.to_vec());
        }
        let Some(next) = next else {
            break;
        };
        remaining = &remaining[next + 3..];
    }
    if !has_picture || has_idr != keyframe || (keyframe && !(sps && pps)) {
        return Err(BitstreamError::InvalidH264);
    }
    Ok(sets)
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum BitstreamError {
    #[error("encoded sample is empty, truncated, or oversized")]
    InvalidSample,
    #[error("H.264 sample has invalid NAL lengths or parameter sets")]
    InvalidH264,
    #[error("AV1 sample is not a supported low-overhead Profile 0 temporal unit")]
    InvalidAv1,
}

#[cfg(test)]
mod annex_b_tests {
    use super::{BitstreamError, validate_h264_annex_b};

    const KEY: &[u8] = &[
        0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0x80, 0, 0, 0, 1, 0x65, 0x88,
    ];

    #[test]
    fn ffmpeg_annex_b_requires_self_contained_keys_and_truthful_metadata() {
        let sets = validate_h264_annex_b(KEY, true).expect("constrained-baseline key");
        assert_eq!(sets, [vec![0x67, 0x42, 0xe0, 0x1f], vec![0x68, 0x80]]);
        assert!(
            validate_h264_annex_b(&[0, 0, 1, 0x41, 0x88], false)
                .expect("delta")
                .is_empty()
        );
        for (sample, key) in [
            (KEY, false),
            (&[0, 0, 1, 0x65, 0x88][..], true),
            (&[0, 0, 1, 0x41, 0x88][..], true),
            (&[0, 0, 1][..], false),
            (&[0, 0, 1, 0x80][..], false),
            (&[0, 0, 1, 0x41, 0x88, 0, 0, 1][..], false),
        ] {
            assert_eq!(
                validate_h264_annex_b(sample, key),
                Err(BitstreamError::InvalidH264)
            );
        }
        let mut incompatible = KEY.to_vec();
        incompatible[5] = 0x64;
        assert_eq!(
            validate_h264_annex_b(&incompatible, true),
            Err(BitstreamError::InvalidH264)
        );
    }
}

pub(crate) fn h264_annex_b(
    sample: &[u8],
    length_bytes: usize,
    parameter_sets: &[Vec<u8>],
    keyframe: bool,
) -> Result<Bytes, BitstreamError> {
    if sample.is_empty() || sample.len() > MAX_ACCESS_UNIT_BYTES {
        return Err(BitstreamError::InvalidSample);
    }
    if !matches!(length_bytes, 1 | 2 | 4) {
        return Err(BitstreamError::InvalidH264);
    }
    let mut output = BytesMut::new();
    if keyframe {
        if !parameter_sets
            .iter()
            .any(|set| set.first().is_some_and(|header| header & 31 == 7))
            || !parameter_sets
                .iter()
                .any(|set| set.first().is_some_and(|header| header & 31 == 8))
        {
            return Err(BitstreamError::InvalidH264);
        }
        for set in parameter_sets {
            if !set
                .first()
                .is_some_and(|header| header & 0x80 == 0 && matches!(header & 31, 7 | 8))
            {
                return Err(BitstreamError::InvalidH264);
            }
            if set[0] & 31 == 7 {
                validate_h264_sps_profile(set)?;
            }
            append_nal(&mut output, set)?;
        }
    }
    let mut remaining = sample;
    let mut has_idr = false;
    let mut has_picture = false;
    while !remaining.is_empty() {
        let prefix = remaining
            .get(..length_bytes)
            .ok_or(BitstreamError::InvalidH264)?;
        let length = prefix
            .iter()
            .fold(0_usize, |value, byte| (value << 8) | usize::from(*byte));
        remaining = &remaining[length_bytes..];
        let nal = remaining
            .get(..length)
            .filter(|nal| !nal.is_empty())
            .ok_or(BitstreamError::InvalidH264)?;
        let kind = nal[0] & 31;
        if nal[0] & 0x80 != 0 || kind == 0 || kind >= 24 {
            return Err(BitstreamError::InvalidH264);
        }
        has_idr |= kind == 5;
        has_picture |= matches!(kind, 1 | 5);
        append_nal(&mut output, nal)?;
        remaining = &remaining[length..];
    }
    if !has_picture || has_idr != keyframe {
        return Err(BitstreamError::InvalidH264);
    }
    Ok(output.freeze())
}

fn validate_h264_sps_profile(sps: &[u8]) -> Result<(), BitstreamError> {
    // RFC 6184 §8.1: profile 42 / x1xx0000 is constrained baseline. AutoLevel may
    // choose a higher level for large/high-rate sources, as in the existing Linux sender.
    // https://www.rfc-editor.org/rfc/rfc6184.html#section-8.1
    let Some(&[0x42, constraints, level]) = sps.get(1..4) else {
        return Err(BitstreamError::InvalidH264);
    };
    if constraints & 0x4f != 0x40
        || !matches!(level, 10..=13 | 20..=22 | 30..=32 | 40..=42 | 50..=52 | 60..=62)
    {
        return Err(BitstreamError::InvalidH264);
    }
    Ok(())
}

fn append_nal(output: &mut BytesMut, nal: &[u8]) -> Result<(), BitstreamError> {
    if output.len().saturating_add(4).saturating_add(nal.len()) > MAX_ACCESS_UNIT_BYTES {
        return Err(BitstreamError::InvalidSample);
    }
    output.extend_from_slice(START_CODE);
    output.extend_from_slice(nal);
    Ok(())
}

#[cfg(target_os = "macos")]
fn av1_error(error: tungstn_media::av1::Av1Error) -> BitstreamError {
    match error {
        tungstn_media::av1::Av1Error::InvalidSample => BitstreamError::InvalidSample,
        tungstn_media::av1::Av1Error::InvalidAv1
        | tungstn_media::av1::Av1Error::Parser(_)
        | tungstn_media::av1::Av1Error::Dimensions(_) => BitstreamError::InvalidAv1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h264_keyframes_are_self_contained_and_deltas_stay_deltas() {
        let sets = [vec![0x67, 0x42, 0xc0, 0x1f], vec![0x68, 2]];
        assert_eq!(
            h264_annex_b(&[0, 0, 0, 2, 0x65, 3], 4, &sets, true).expect("IDR"),
            Bytes::from_static(&[
                0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 3
            ])
        );
        assert_eq!(
            h264_annex_b(&[2, 0x41, 3], 1, &[], false).expect("delta"),
            Bytes::from_static(&[0, 0, 0, 1, 0x41, 3])
        );
    }

    #[test]
    fn h264_rejects_truncation_and_inconsistent_keyframe_metadata() {
        for sample in [
            &[][..],
            &[0],
            &[0, 0, 0, 4, 0x41],
            &[0, 0, 0, 0],
            &[0, 0, 0, 1, 0xe5],
        ] {
            assert!(h264_annex_b(sample, 4, &[], false).is_err());
        }
        assert!(h264_annex_b(&[1, 0x65], 1, &[], true).is_err());
        assert!(h264_annex_b(&[1, 0x65], 1, &[], false).is_err());
        assert!(h264_annex_b(&[1, 0x41], 3, &[], false).is_err());
    }

    #[test]
    fn h264_rejects_incompatible_or_truncated_sps_profiles() {
        for sps in [
            vec![0x67, 0x64, 0, 31],
            vec![0x67, 0x42, 0x80, 31],
            vec![0x67, 0x42, 0xc0, 0],
            vec![0x67],
        ] {
            assert!(h264_annex_b(&[1, 0x65], 1, &[sps, vec![0x68, 1]], true).is_err());
        }
    }
}

//! Stateful AV1 validation using the same pinned portable parser as the Linux sender.
//! No VA-API/backend feature is enabled by this crate.

mod timing;

use crate::VideoResolution;
use bytes::{Bytes, BytesMut};
use cros_codecs::codec::av1::parser::{BitDepth, FrameType, ObuAction, ParsedObu, Parser, Profile};

const MAX_ACCESS_UNIT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, thiserror::Error, PartialEq, Eq)]
pub enum Av1Error {
    #[error("encoded sample is empty, truncated, or oversized")]
    InvalidSample,
    #[error("AV1 sample is not a supported low-overhead Profile 0 temporal unit")]
    InvalidAv1,
    #[error("AV1 parser rejected output: {0}")]
    Parser(String),
    #[error("AV1 output does not match the negotiated dimensions: {0}")]
    Dimensions(String),
}

#[derive(Default)]
pub struct Av1Samples {
    parser: Option<Box<Parser>>,
    sequence: Option<Vec<u8>>,
}

impl Av1Samples {
    pub fn access_unit(
        &mut self,
        sample: &[u8],
        configuration: Option<&[u8]>,
        keyframe: bool,
        resolution: VideoResolution,
    ) -> Result<(Bytes, bool), Av1Error> {
        if sample.is_empty() || sample.len() > MAX_ACCESS_UNIT_BYTES {
            return Err(Av1Error::InvalidSample);
        }
        let mut bytes = BytesMut::new();
        // AV1-in-ISOBMFF can keep the sequence in av1C instead of repeating it in each key sample.
        // The RTP boundary requires self-contained recovery; never infer headers from dimensions.
        if keyframe && !contains_sequence(sample)? {
            let sequence = configuration
                .map(configuration_obus)
                .transpose()?
                .or(self.sequence.as_deref())
                .ok_or(Av1Error::InvalidAv1)?;
            bytes.extend_from_slice(sequence);
        }
        if bytes.len().saturating_add(sample.len()) > MAX_ACCESS_UNIT_BYTES {
            return Err(Av1Error::InvalidSample);
        }
        bytes.extend_from_slice(sample);
        validate_av1(&bytes, keyframe)?;
        let parser = self.parser.get_or_insert_with(Box::default);
        let mut offset = 0;
        let mut header = None;
        let mut tiles = false;
        let mut changed = false;
        let mut sequence_seen = false;
        let mut sequence_dimensions = None;
        while offset < bytes.len() {
            let ObuAction::Process(obu) = parser
                .read_obu(&bytes[offset..])
                .map_err(Av1Error::Parser)?
            else {
                return Err(Av1Error::InvalidAv1);
            };
            let length = obu.bytes_used;
            if length == 0 || length > bytes.len() - offset {
                return Err(Av1Error::InvalidAv1);
            }
            match timing::parse_obu(parser, obu)? {
                ParsedObu::SequenceHeader(sequence) => {
                    // One configuration precedes one displayed frame. A later/duplicate sequence
                    // must not overwrite the configuration-change decision for this access unit.
                    if sequence_seen || header.is_some() {
                        return Err(Av1Error::InvalidAv1);
                    }
                    sequence_seen = true;
                    let color = &sequence.color_config;
                    if sequence.seq_profile != Profile::Profile0
                        || sequence.bit_depth != BitDepth::Depth8
                        || sequence.operating_points_cnt_minus_1 != 0
                        || sequence.operating_points[0].idc != 0
                        || sequence.still_picture
                        || sequence.reduced_still_picture_header
                        || color.mono_chrome
                        || !color.subsampling_x
                        || !color.subsampling_y
                    {
                        return Err(Av1Error::InvalidAv1);
                    }
                    let width = u32::from(sequence.max_frame_width_minus_1) + 1;
                    let height = u32::from(sequence.max_frame_height_minus_1) + 1;
                    if width != resolution.width() || height != resolution.height() {
                        sequence_dimensions = Some((width, height));
                    }
                    let encoded = &bytes[offset..offset + length];
                    changed = self
                        .sequence
                        .as_deref()
                        .is_some_and(|previous| previous != encoded);
                    if changed && !keyframe {
                        return Err(Av1Error::InvalidAv1);
                    }
                    self.sequence = Some(encoded.to_vec());
                }
                ParsedObu::FrameHeader(frame) => {
                    if header.replace(frame).is_some() {
                        return Err(Av1Error::InvalidAv1);
                    }
                }
                ParsedObu::Frame(frame) => {
                    if header.replace(frame.header).is_some() {
                        return Err(Av1Error::InvalidAv1);
                    }
                    tiles = true;
                }
                ParsedObu::TileGroup(_) => {
                    if header.is_none() {
                        return Err(Av1Error::InvalidAv1);
                    }
                    tiles = true;
                }
                ParsedObu::TemporalDelimiter | ParsedObu::Metadata | ParsedObu::Padding => {}
                _ => return Err(Av1Error::InvalidAv1),
            }
            offset += length;
        }
        let header = header.ok_or(Av1Error::InvalidAv1)?;
        if let Some((width, height)) = sequence_dimensions {
            return Err(Av1Error::Dimensions(format!(
                "sequence {width}x{height}, coded {}x{}, rendered {}x{}, requested {}x{}",
                header.frame_width,
                header.frame_height,
                header.render_width,
                header.render_height,
                resolution.width(),
                resolution.height()
            )));
        }
        if !tiles
            || !header.show_frame
            || header.show_existing_frame
            || (header.frame_type == FrameType::KeyFrame) != keyframe
        {
            return Err(Av1Error::InvalidAv1);
        }
        if header.frame_width != resolution.width()
            || header.frame_height != resolution.height()
            || header.render_width != resolution.width()
            || header.render_height != resolution.height()
        {
            return Err(Av1Error::Dimensions(format!(
                "coded {}x{}, rendered {}x{}, requested {}x{}",
                header.frame_width,
                header.frame_height,
                header.render_width,
                header.render_height,
                resolution.width(),
                resolution.height()
            )));
        }
        parser
            .ref_frame_update(&header)
            .map_err(|_| Av1Error::InvalidAv1)?;
        Ok((bytes.freeze(), changed))
    }
}

fn contains_sequence(mut bytes: &[u8]) -> Result<bool, Av1Error> {
    while let Some((&header, rest)) = bytes.split_first() {
        if header & 0x85 != 0 || header & 2 == 0 {
            return Err(Av1Error::InvalidAv1);
        }
        let (length, used) = obu_length(rest)?;
        bytes = rest
            .get(used..)
            .and_then(|payload| payload.get(length..))
            .ok_or(Av1Error::InvalidAv1)?;
        if (header >> 3) & 15 == 1 {
            return Ok(true);
        }
    }
    Ok(false)
}

fn configuration_obus(bytes: &[u8]) -> Result<&[u8], Av1Error> {
    // AV1CodecConfigurationRecord marker/version, Profile 0, 8-bit 4:2:0, no monochrome.
    if bytes.len() <= 4
        || bytes.len() > 64 * 1024
        || bytes[0] != 0x81
        || bytes[1] >> 5 != 0
        || bytes[2] & 0x7c != 0x0c
    {
        return Err(Av1Error::InvalidAv1);
    }
    Ok(&bytes[4..])
}

pub fn validate_av1(sample: &[u8], keyframe: bool) -> Result<(), Av1Error> {
    if sample.is_empty() || sample.len() > MAX_ACCESS_UNIT_BYTES {
        return Err(Av1Error::InvalidSample);
    }
    let mut remaining = sample;
    let mut sequence_header = false;
    let mut picture = false;
    while let Some((&header, rest)) = remaining.split_first() {
        // Forbidden/reserved bits, missing explicit size, and scalable extension headers are
        // unsupported. The native publisher is single-layer Profile 0, never implicit SVC.
        if header & 0x85 != 0 || header & 2 == 0 {
            return Err(Av1Error::InvalidAv1);
        }
        let kind = (header >> 3) & 15;
        let (length, consumed) = obu_length(rest)?;
        let payload = rest
            .get(consumed..consumed.saturating_add(length))
            .ok_or(Av1Error::InvalidAv1)?;
        match kind {
            1 => {
                if !payload.first().is_some_and(|byte| byte >> 5 == 0) {
                    return Err(Av1Error::InvalidAv1);
                }
                sequence_header = true;
            }
            3 | 6 => picture = true,
            2 | 4 | 5 | 7 | 15 => {}
            _ => return Err(Av1Error::InvalidAv1),
        }
        remaining = &rest[consumed + length..];
    }
    if !picture || (keyframe && !sequence_header) {
        return Err(Av1Error::InvalidAv1);
    }
    Ok(())
}

fn obu_length(bytes: &[u8]) -> Result<(usize, usize), Av1Error> {
    let mut length = 0_u64;
    for (index, &byte) in bytes.iter().take(8).enumerate() {
        length |= u64::from(byte & 0x7f) << (index * 7);
        if byte & 0x80 == 0 {
            let length = usize::try_from(length).map_err(|_| Av1Error::InvalidAv1)?;
            if length > MAX_ACCESS_UNIT_BYTES {
                return Err(Av1Error::InvalidAv1);
            }
            return Ok((length, index + 1));
        }
    }
    Err(Av1Error::InvalidAv1)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Synthetic gray 128x128/30fps; generated locally with FFmpeg + SVT-AV1 4.2.0:
    // -f lavfi -i color=c=gray:s=128x128:r=30 -frames:v 2 -pix_fmt yuv420p -c:v libsvtav1
    // -preset 12 -g 30 -svtav1-params pred-struct=1:hierarchical-levels=0:lp=1 -f ivf
    const KEY: &[u8] = &[
        0x12, 0, 0x0a, 0x0b, 2, 0, 0, 4, 0x19, 0xbf, 0xff, 0x12, 0xbe, 0x40, 0x10, 0x32, 0x0f,
        0x10, 0, 0x85, 0xa0, 4, 0x10, 0x20, 0x80, 0, 0, 0, 0xec, 0x89, 0x5c, 0xa8,
    ];
    const DELTA: &[u8] = &[
        0x12, 0, 0x32, 0x12, 0x30, 2, 0x3f, 0x40, 0, 0, 0x22, 0x46, 0, 0, 0, 0x80, 0, 0x80, 0,
        0x94, 0x5f, 0x40,
    ];

    #[test]
    fn av1_requires_bounded_obus_and_profile_zero_sequence_header() {
        assert!(validate_av1(&[0x0a, 1, 0, 0x32, 1, 0], true).is_ok());
        assert!(validate_av1(&[0x32, 1, 0], false).is_ok());
        for sample in [
            &[][..],
            &[0x32, 1, 0],
            &[0x0a, 1, 0x20, 0x32, 1, 0],
            &[0x32, 0x80],
            &[0x30, 0],
            &[0xb2, 0],
        ] {
            assert!(validate_av1(sample, true).is_err());
        }
    }

    #[test]
    fn rejects_duplicate_or_late_sequence_headers() {
        let resolution = VideoResolution::new(128, 128).expect("fixture size");
        let duplicate = [&KEY[..15], &KEY[2..]].concat();
        let trailing = [KEY, &KEY[2..15]].concat();
        for sample in [duplicate, trailing] {
            assert!(
                Av1Samples::default()
                    .access_unit(&sample, None, true, resolution)
                    .is_err()
            );
        }
    }

    #[test]
    fn validates_real_single_layer_key_and_inter_frames() {
        let mut samples = Av1Samples::default();
        let resolution = VideoResolution::new(128, 128).expect("fixture size");
        assert_eq!(
            samples
                .access_unit(KEY, None, true, resolution)
                .expect("key")
                .0
                .as_ref(),
            KEY
        );
        assert_eq!(
            samples
                .access_unit(DELTA, None, false, resolution)
                .expect("delta")
                .0
                .as_ref(),
            DELTA
        );
        let (recovery, changed) = samples
            .access_unit(&KEY[15..], None, true, resolution)
            .expect("cached sequence on IDR");
        assert!(!changed);
        assert_eq!(recovery.as_ref(), &KEY[2..]);
    }

    #[test]
    fn recovers_sequence_from_av1c_and_rejects_mismatched_frame_contracts() {
        let resolution = VideoResolution::new(128, 128).expect("fixture size");
        let mut config = vec![0x81, 0, 0x0c, 0];
        config.extend_from_slice(&KEY[2..15]);
        assert!(
            Av1Samples::default()
                .access_unit(&KEY[15..], Some(&config), true, resolution)
                .is_ok()
        );
        assert!(
            Av1Samples::default()
                .access_unit(KEY, None, false, resolution)
                .is_err()
        );
        assert!(
            Av1Samples::default()
                .access_unit(DELTA, None, false, resolution)
                .is_err()
        );
        assert!(
            Av1Samples::default()
                .access_unit(
                    KEY,
                    None,
                    true,
                    VideoResolution::new(256, 128).expect("size")
                )
                .is_err()
        );
        assert!(
            Av1Samples::default()
                .access_unit(&KEY[..20], None, true, resolution)
                .is_err()
        );
        config[2] |= 0x40;
        assert!(
            Av1Samples::default()
                .access_unit(&KEY[15..], Some(&config), true, resolution)
                .is_err()
        );
    }

    #[test]
    fn av1_samples_stays_compact_on_stack() {
        assert!(std::mem::size_of::<Av1Samples>() <= 64);
    }
}

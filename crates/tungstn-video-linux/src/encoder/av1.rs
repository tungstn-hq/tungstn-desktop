use std::{ops::Range, path::Path, sync::Arc};

use cros_codecs::{
    BlockingMode, FrameLayout, PlaneLayout, Resolution,
    backend::vaapi::encoder::VaapiBackend,
    codec::av1::{
        parser::{
            BitDepth, FrameType, ObuAction, ObuType, ParsedObu, Parser, Profile, SequenceHeaderObu,
        },
        synthesizer::Synthesizer,
    },
    encoder::{
        FrameMetadata, PredictionStructure, VideoEncoder, av1::EncoderConfig,
        stateless::av1::StatelessEncoder,
    },
};
use libva::Display;
use thiserror::Error;
use tungstn_media::VideoCodecProfile;

use super::av1_level::{Av1SequenceLevel, select_sequence_level};
use super::av1_rate_control::Av1RateControl;
use super::{VaapiEncoderEntrypoint, VaapiInputSurface, VaapiInputSurfacePool};

#[cfg(test)]
#[path = "av1_bitrate_tests.rs"]
mod bitrate_tests;

// The same pool spans the three-entry conversion ring, up to 100 ms of cadence buffering, and
// non-blocking encoder/reference ownership. Twelve 4K NV12 surfaces are roughly 150 MiB and keep
// those stages independent without unbounded allocation.
const INPUT_SURFACE_COUNT: usize = 12;
// LiveKit requests keyframes when viewers subscribe or receivers need recovery. Keep a
// natural keyframe only as a safety backstop: at 4K, frequently pacing a large intra frame
// starves following delta frames and creates a visible decode-delivery hitch.
const KEYFRAME_BACKSTOP_SECONDS: u32 = 30;

type Av1Encoder = StatelessEncoder<VaapiInputSurface, VaapiBackend<(), VaapiInputSurface>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VaapiAv1EncoderConfig {
    width: u32,
    height: u32,
    framerate: u32,
    bitrate_bps: u64,
    profile: VideoCodecProfile,
}

impl VaapiAv1EncoderConfig {
    pub fn new(
        width: u32,
        height: u32,
        framerate: u32,
        bitrate_bps: u64,
        profile: VideoCodecProfile,
    ) -> Result<Self, VaapiAv1EncoderError> {
        if width == 0 || height == 0 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
            return Err(VaapiAv1EncoderError::InvalidDimensions { width, height });
        }
        if framerate == 0 {
            return Err(VaapiAv1EncoderError::InvalidFramerate);
        }
        if bitrate_bps == 0 {
            return Err(VaapiAv1EncoderError::InvalidBitrate);
        }
        if profile != VideoCodecProfile::Av1Profile0 {
            return Err(VaapiAv1EncoderError::InvalidProfile(profile));
        }
        Ok(Self {
            width,
            height,
            framerate,
            bitrate_bps,
            profile,
        })
    }

    fn resolution(self) -> Resolution {
        Resolution {
            width: self.width,
            height: self.height,
        }
    }

    fn frame_layout(self) -> FrameLayout {
        let width = self.width as usize;
        let height = self.height as usize;
        FrameLayout {
            format: (b"NV12".into(), 0),
            size: self.resolution(),
            planes: vec![
                PlaneLayout {
                    buffer_index: 0,
                    offset: 0,
                    stride: width,
                },
                PlaneLayout {
                    buffer_index: 0,
                    offset: width * height,
                    stride: width,
                },
            ],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AppliedAv1Tuning {
    bitrate_bps: u64,
    framerate: u32,
    min_qindex: u32,
    rc_buffer_size: Option<u32>,
    max_frame_size: Option<u32>,
}

/// Low-delay AV1 Profile 0 encoder over encoder-owned NV12 VA surfaces.
pub struct VaapiAv1EncoderSession {
    display: Arc<Display>,
    encoder: Av1Encoder,
    rate_control: Av1RateControl,
    applied_tuning: AppliedAv1Tuning,
    input_pool: Option<VaapiInputSurfacePool>,
    frame_layout: FrameLayout,
    parser: Parser,
    sequence_level: Av1SequenceLevel,
    sequence_obu: Option<Box<[u8]>>,
    width: u32,
    height: u32,
    validated_stream_contract: bool,
}

impl VaapiAv1EncoderSession {
    pub fn open(
        render_node: &Path,
        entrypoint: VaapiEncoderEntrypoint,
        config: VaapiAv1EncoderConfig,
    ) -> Result<Self, VaapiAv1EncoderError> {
        let display = Display::open_drm_display(render_node).map_err(|error| {
            VaapiAv1EncoderError::Operation {
                operation: "VAAPI display creation",
                detail: error.to_string(),
            }
        })?;
        let (mut session, input_pool) = Self::open_with_display(display, entrypoint, config)?;
        session.input_pool = Some(input_pool);
        Ok(session)
    }

    pub(crate) fn open_for_cadence_worker(
        render_node: &Path,
        entrypoint: VaapiEncoderEntrypoint,
        config: VaapiAv1EncoderConfig,
    ) -> Result<(Self, VaapiInputSurfacePool), VaapiAv1EncoderError> {
        let display = Display::open_drm_display(render_node).map_err(|error| {
            VaapiAv1EncoderError::Operation {
                operation: "VAAPI display creation",
                detail: error.to_string(),
            }
        })?;
        Self::open_with_display(display, entrypoint, config)
    }

    fn open_with_display(
        display: Arc<Display>,
        entrypoint: VaapiEncoderEntrypoint,
        config: VaapiAv1EncoderConfig,
    ) -> Result<(Self, VaapiInputSurfacePool), VaapiAv1EncoderError> {
        let resolution = config.resolution();
        let frame_layout = config.frame_layout();
        let sequence_level = select_sequence_level(
            config.width,
            config.height,
            config.framerate,
            config.bitrate_bps,
        )
        .ok_or(VaapiAv1EncoderError::UnsupportedLevel {
            width: config.width,
            height: config.height,
            framerate: config.framerate,
            bitrate_bps: config.bitrate_bps,
        })?;
        let rate_control = Av1RateControl::new(
            config.width,
            config.height,
            config.bitrate_bps,
            config.framerate,
        );
        let initial_tunings = rate_control.tunings_for_frame(false);
        let applied_tuning = AppliedAv1Tuning {
            bitrate_bps: config.bitrate_bps,
            framerate: config.framerate,
            min_qindex: initial_tunings.min_quality,
            rc_buffer_size: initial_tunings.rc_buffer_size,
            max_frame_size: initial_tunings.max_frame_size,
        };
        let encoder_config = EncoderConfig {
            profile: Profile::Profile0,
            bit_depth: BitDepth::Depth8,
            resolution,
            pred_structure: PredictionStructure::LowDelay {
                limit: keyframe_interval_frames(config.framerate),
            },
            initial_tunings,
        };
        let encoder = Av1Encoder::new_native_vaapi(
            Arc::clone(&display),
            encoder_config,
            frame_layout.format.0,
            resolution,
            entrypoint == VaapiEncoderEntrypoint::LowPowerSlice,
            BlockingMode::NonBlocking,
        )
        .map_err(|error| VaapiAv1EncoderError::Operation {
            operation: "AV1 encoder creation",
            detail: error.to_string(),
        })?;

        let input_pool = VaapiInputSurfacePool::allocate(
            &display,
            config.width,
            config.height,
            INPUT_SURFACE_COUNT,
        )
        .map_err(|error| VaapiAv1EncoderError::Operation {
            operation: "NV12 input surface allocation",
            detail: error.to_string(),
        })?;

        Ok((
            Self {
                display,
                encoder,
                rate_control,
                applied_tuning,
                input_pool: None,
                frame_layout,
                parser: Parser::default(),
                sequence_level,
                sequence_obu: None,
                width: config.width,
                height: config.height,
                validated_stream_contract: false,
            },
            input_pool,
        ))
    }

    pub fn display(&self) -> &Arc<Display> {
        &self.display
    }

    pub fn acquire_input_surface(&mut self) -> Option<VaapiInputSurface> {
        self.input_pool.as_ref()?.acquire()
    }

    pub fn encode(
        &mut self,
        surface: VaapiInputSurface,
        timestamp_ns: u64,
        force_keyframe: bool,
    ) -> Result<(), VaapiAv1EncoderError> {
        self.apply_tunings_if_changed(force_keyframe, "AV1 compression tuning")?;
        self.encoder
            .encode(
                FrameMetadata {
                    timestamp: timestamp_ns,
                    layout: self.frame_layout.clone(),
                    force_keyframe,
                    force_idr: force_keyframe,
                },
                surface,
            )
            .map_err(|error| VaapiAv1EncoderError::Operation {
                operation: "AV1 frame submission",
                detail: error.to_string(),
            })?;
        self.rate_control.submitted(timestamp_ns, force_keyframe);
        Ok(())
    }

    pub fn poll(&mut self) -> Result<Option<VaapiAv1Output>, VaapiAv1EncoderError> {
        let output = self
            .encoder
            .poll()
            .map_err(|error| VaapiAv1EncoderError::Operation {
                operation: "AV1 output polling",
                detail: error.to_string(),
            })?;
        let Some(output) = output else {
            return Ok(None);
        };
        let mut bitstream = output.bitstream;
        let inspection = inspect_access_unit(&mut self.parser, &bitstream, self.sequence_level)?;
        if let Some(replacement) = &inspection.sequence_replacement {
            let mut normalized = Vec::with_capacity(
                bitstream
                    .len()
                    .saturating_sub(replacement.range.len())
                    .saturating_add(replacement.bytes.len()),
            );
            normalized.extend_from_slice(&bitstream[..replacement.range.start]);
            normalized.extend_from_slice(&replacement.bytes);
            normalized.extend_from_slice(&bitstream[replacement.range.end..]);
            bitstream = normalized;
        }
        if let Some(sequence_obu) = inspection.sequence_obu {
            self.sequence_obu = Some(sequence_obu);
        }
        if inspection.is_keyframe && !inspection.has_sequence_header {
            let sequence = self.sequence_obu.as_deref().ok_or_else(|| {
                VaapiAv1EncoderError::InvalidBitstreamContract {
                    detail: "the first keyframe has no AV1 sequence-header OBU".to_owned(),
                }
            })?;
            let mut recovered = Vec::with_capacity(bitstream.len().saturating_add(sequence.len()));
            recovered.extend_from_slice(&bitstream[..inspection.temporal_delimiter_end]);
            recovered.extend_from_slice(sequence);
            recovered.extend_from_slice(&bitstream[inspection.temporal_delimiter_end..]);
            bitstream = recovered;
        }
        if inspection.is_keyframe && !self.validated_stream_contract {
            tracing::info!(
                sequence_level_index = self.sequence_level.index,
                sequence_tier = self.sequence_level.tier,
                "validated WebRTC AV1 Profile 0 low-overhead access units"
            );
            self.validated_stream_contract = true;
        }

        self.rate_control.encoded(
            output.metadata.timestamp,
            bitstream.len(),
            inspection.is_keyframe,
            inspection.base_q_idx,
        );
        Ok(Some(VaapiAv1Output {
            timestamp_ns: output.metadata.timestamp,
            width: self.width,
            height: self.height,
            is_keyframe: inspection.is_keyframe,
            bitstream: bitstream.into_boxed_slice(),
        }))
    }

    pub fn tune(&mut self, bitrate_bps: u64, framerate: u32) -> Result<(), VaapiAv1EncoderError> {
        if bitrate_bps == 0 {
            return Err(VaapiAv1EncoderError::InvalidBitrate);
        }
        if framerate == 0 {
            return Err(VaapiAv1EncoderError::InvalidFramerate);
        }
        self.rate_control.set_rate(bitrate_bps, framerate);
        self.apply_tunings_if_changed(false, "AV1 encoder tuning")
    }

    fn apply_tunings_if_changed(
        &mut self,
        force_keyframe: bool,
        operation: &'static str,
    ) -> Result<(), VaapiAv1EncoderError> {
        let tunings = self.rate_control.tunings_for_frame(force_keyframe);
        let desired = AppliedAv1Tuning {
            bitrate_bps: self.rate_control.bitrate_bps(),
            framerate: self.rate_control.framerate(),
            min_qindex: tunings.min_quality,
            rc_buffer_size: tunings.rc_buffer_size,
            max_frame_size: tunings.max_frame_size,
        };
        if desired == self.applied_tuning {
            return Ok(());
        }
        self.encoder
            .tune(tunings)
            .map_err(|error| VaapiAv1EncoderError::Operation {
                operation,
                detail: error.to_string(),
            })?;
        self.applied_tuning = desired;
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct VaapiAv1Output {
    pub timestamp_ns: u64,
    pub width: u32,
    pub height: u32,
    pub is_keyframe: bool,
    pub bitstream: Box<[u8]>,
}

struct AccessUnitInspection {
    is_keyframe: bool,
    base_q_idx: u8,
    has_sequence_header: bool,
    temporal_delimiter_end: usize,
    sequence_obu: Option<Box<[u8]>>,
    sequence_replacement: Option<SequenceHeaderReplacement>,
}

struct SequenceHeaderReplacement {
    range: Range<usize>,
    bytes: Box<[u8]>,
}

fn inspect_access_unit(
    parser: &mut Parser,
    bitstream: &[u8],
    sequence_level: Av1SequenceLevel,
) -> Result<AccessUnitInspection, VaapiAv1EncoderError> {
    let mut offset = 0usize;
    let mut frame_header = None;
    let mut has_tile_data = false;
    let mut sequence_obu = None;
    let mut sequence_replacement = None;
    let mut temporal_delimiter_end = 0usize;

    while offset < bitstream.len() {
        let action = parser
            .read_obu(&bitstream[offset..])
            .map_err(bitstream_error)?;
        match action {
            ObuAction::Drop(bytes_used) => {
                let bytes_used = bytes_used as usize;
                if bytes_used == 0 {
                    return Err(bitstream_contract(
                        "AV1 parser did not consume a dropped OBU",
                    ));
                }
                offset = offset
                    .checked_add(bytes_used)
                    .ok_or_else(|| bitstream_contract("AV1 OBU offset overflowed while parsing"))?;
            }
            ObuAction::Process(obu) => {
                let bytes_used = obu.bytes_used;
                if bytes_used == 0 || offset.saturating_add(bytes_used) > bitstream.len() {
                    return Err(bitstream_contract(
                        "AV1 parser reported an invalid OBU length",
                    ));
                }
                let obu_type = obu.header.obu_type;
                if obu_type == ObuType::TemporalDelimiter && offset == 0 {
                    temporal_delimiter_end = bytes_used;
                }
                match parser.parse_obu(obu).map_err(bitstream_error)? {
                    ParsedObu::SequenceHeader(sequence) => {
                        if sequence.seq_profile != Profile::Profile0
                            || sequence.bit_depth != BitDepth::Depth8
                        {
                            return Err(bitstream_contract(format!(
                                "AV1 sequence declares {:?} at {:?}, expected Profile0 8-bit",
                                sequence.seq_profile, sequence.bit_depth
                            )));
                        }
                        let normalized = normalized_sequence_header(&sequence, sequence_level)?;
                        sequence_obu = Some(normalized.clone());
                        if normalized.as_ref() != &bitstream[offset..offset + bytes_used] {
                            sequence_replacement = Some(SequenceHeaderReplacement {
                                range: offset..offset + bytes_used,
                                bytes: normalized,
                            });
                        }
                    }
                    ParsedObu::FrameHeader(header) => frame_header = Some(header),
                    ParsedObu::Frame(frame) => {
                        parser
                            .ref_frame_update(&frame.header)
                            .map_err(bitstream_error)?;
                        frame_header = Some(frame.header);
                        has_tile_data = true;
                    }
                    ParsedObu::TileGroup(_) => has_tile_data = true,
                    _ => {}
                }
                offset += bytes_used;
            }
        }
    }

    let header =
        frame_header.ok_or_else(|| bitstream_contract("access unit has no frame header"))?;
    if !has_tile_data {
        return Err(bitstream_contract("access unit has no tile data"));
    }
    if header.obu_header.obu_type == ObuType::FrameHeader {
        parser.ref_frame_update(&header).map_err(bitstream_error)?;
    }
    Ok(AccessUnitInspection {
        is_keyframe: header.frame_type == FrameType::KeyFrame,
        base_q_idx: u8::try_from(header.quantization_params.base_q_idx).unwrap_or(u8::MAX),
        has_sequence_header: sequence_obu.is_some(),
        temporal_delimiter_end,
        sequence_obu,
        sequence_replacement,
    })
}

fn normalized_sequence_header(
    sequence: &SequenceHeaderObu,
    level: Av1SequenceLevel,
) -> Result<Box<[u8]>, VaapiAv1EncoderError> {
    if sequence.operating_points_cnt_minus_1 != 0 {
        return Err(bitstream_contract(
            "native realtime AV1 encoder produced multiple operating points",
        ));
    }
    let mut normalized = sequence.clone();
    normalized.operating_points[0].seq_level_idx = level.index;
    normalized.operating_points[0].seq_tier = level.tier;
    let mut bytes = Vec::new();
    Synthesizer::<'_, SequenceHeaderObu, _>::synthesize(&normalized, &mut bytes)
        .map_err(bitstream_error)?;
    Ok(bytes.into_boxed_slice())
}

fn bitstream_error(detail: impl ToString) -> VaapiAv1EncoderError {
    bitstream_contract(detail.to_string())
}

fn bitstream_contract(detail: impl Into<String>) -> VaapiAv1EncoderError {
    VaapiAv1EncoderError::InvalidBitstreamContract {
        detail: detail.into(),
    }
}

fn keyframe_interval_frames(framerate: u32) -> u16 {
    framerate
        .saturating_mul(KEYFRAME_BACKSTOP_SECONDS)
        .min(u32::from(u16::MAX)) as u16
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum VaapiAv1EncoderError {
    #[error("AV1 encoder dimensions must be non-zero and even, got {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    #[error("AV1 encoder frame rate must be non-zero")]
    InvalidFramerate,
    #[error("AV1 encoder bitrate must be non-zero")]
    InvalidBitrate,
    #[error(
        "AV1 parameters {width}x{height}@{framerate} and {bitrate_bps} bps exceed defined levels"
    )]
    UnsupportedLevel {
        width: u32,
        height: u32,
        framerate: u32,
        bitrate_bps: u64,
    },
    #[error("profile {0:?} is not the 8-bit AV1 Profile 0 profile")]
    InvalidProfile(VideoCodecProfile),
    #[error("AV1 bitstream is incompatible with the WebRTC contract: {detail}")]
    InvalidBitstreamContract { detail: String },
    #[error("{operation} failed: {detail}")]
    Operation {
        operation: &'static str,
        detail: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::probe_vaapi_encoder_capabilities;

    #[test]
    fn configuration_requires_profile_zero_and_even_nv12_dimensions() {
        assert_eq!(
            VaapiAv1EncoderConfig::new(1_919, 1_080, 60, 8_000_000, VideoCodecProfile::Av1Profile0,),
            Err(VaapiAv1EncoderError::InvalidDimensions {
                width: 1_919,
                height: 1_080,
            })
        );
        assert_eq!(
            VaapiAv1EncoderConfig::new(1_920, 1_080, 60, 8_000_000, VideoCodecProfile::H264High,),
            Err(VaapiAv1EncoderError::InvalidProfile(
                VideoCodecProfile::H264High,
            ))
        );
    }

    #[test]
    fn natural_keyframes_remain_a_bounded_recovery_backstop() {
        assert_eq!(keyframe_interval_frames(30), 900);
        assert_eq!(keyframe_interval_frames(60), 1_800);
        assert_eq!(keyframe_interval_frames(u32::MAX), u16::MAX);
    }

    #[test]
    fn normalizes_the_encoder_level_placeholder_in_sequence_headers() {
        let level_two_sequence = [
            0x0a, 0x0c, 0x00, 0x00, 0x00, 0x05, 0xdf, 0x7f, 0xc3, 0x78, 0x04, 0x3a, 0x00, 0x80,
        ];
        let mut parser = Parser::default();
        let ObuAction::Process(obu) = parser
            .read_obu(&level_two_sequence)
            .expect("sequence OBU should parse")
        else {
            panic!("sequence OBU was unexpectedly dropped");
        };
        let ParsedObu::SequenceHeader(sequence) =
            parser.parse_obu(obu).expect("sequence header should parse")
        else {
            panic!("expected a sequence header");
        };
        assert_eq!(sequence.operating_points[0].seq_level_idx, 0);

        let normalized =
            normalized_sequence_header(&sequence, Av1SequenceLevel { index: 13, tier: 1 })
                .expect("sequence header should normalize");
        let mut normalized_parser = Parser::default();
        let ObuAction::Process(obu) = normalized_parser
            .read_obu(&normalized)
            .expect("normalized sequence OBU should parse")
        else {
            panic!("normalized sequence OBU was unexpectedly dropped");
        };
        let ParsedObu::SequenceHeader(sequence) = normalized_parser
            .parse_obu(obu)
            .expect("normalized sequence header should parse")
        else {
            panic!("expected a normalized sequence header");
        };
        assert_eq!(sequence.operating_points[0].seq_level_idx, 13);
        assert_eq!(sequence.operating_points[0].seq_tier, 1);
    }

    #[test]
    #[ignore = "requires a real VAAPI AV1 Profile 0 encoder"]
    fn active_vaapi_device_produces_parseable_profile_zero_access_units() {
        let report = probe_vaapi_encoder_capabilities();
        let selection = report
            .preferred_av1_encoder()
            .expect("test host must expose VAAPI AV1 Profile 0 encoding");
        let config = VaapiAv1EncoderConfig::new(
            3_840,
            2_160,
            60,
            50_000_000,
            VideoCodecProfile::Av1Profile0,
        )
        .expect("test encoder configuration");
        let mut encoder =
            VaapiAv1EncoderSession::open(selection.render_node(), selection.entrypoint(), config)
                .expect("VAAPI AV1 session should construct");

        for (index, force_keyframe) in [true, false].into_iter().enumerate() {
            if index == 1 {
                encoder
                    .tune(25_000_000, 60)
                    .expect("lower bitrate at the same FPS");
            }
            let input = encoder
                .acquire_input_surface()
                .expect("encoder should provide an input surface");
            {
                use std::borrow::Borrow;
                let surface: &libva::Surface<()> = input.borrow();
                let mut image = libva::Image::derive_from(surface, (3840, 2160))
                    .expect("map synthetic AV1 input");
                image.as_mut().fill(128);
            }
            encoder
                .encode(input, index as u64 * 16_666_667, force_keyframe)
                .expect("AV1 frame should submit without blocking");
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
            let output = loop {
                if let Some(output) = encoder
                    .poll()
                    .expect("AV1 access unit should satisfy the WebRTC contract")
                {
                    break output;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "non-blocking AV1 encoder did not finish within one second"
                );
                std::thread::yield_now();
            };
            assert_eq!(output.is_keyframe, force_keyframe);
            assert_eq!(output.timestamp_ns, index as u64 * 16_666_667);
            assert!(!output.bitstream.is_empty());
            if force_keyframe {
                assert_sequence_level(&output.bitstream, Av1SequenceLevel { index: 13, tier: 1 });
            }
        }
    }

    fn assert_sequence_level(bitstream: &[u8], expected: Av1SequenceLevel) {
        let mut parser = Parser::default();
        let mut offset = 0;
        while offset < bitstream.len() {
            let action = parser
                .read_obu(&bitstream[offset..])
                .expect("encoded OBU should parse");
            let bytes_used = match action {
                ObuAction::Drop(bytes_used) => bytes_used as usize,
                ObuAction::Process(obu) => {
                    let bytes_used = obu.bytes_used;
                    if let ParsedObu::SequenceHeader(sequence) = parser
                        .parse_obu(obu)
                        .expect("encoded OBU payload should parse")
                    {
                        assert_eq!(sequence.operating_points[0].seq_level_idx, expected.index);
                        assert_eq!(sequence.operating_points[0].seq_tier, expected.tier);
                        return;
                    }
                    bytes_used
                }
            };
            offset += bytes_used;
        }
        panic!("encoded keyframe did not contain an AV1 sequence header");
    }
}

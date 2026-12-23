use std::{path::Path, sync::Arc};

use cros_codecs::{
    BlockingMode, FrameLayout, PlaneLayout, Resolution,
    backend::vaapi::encoder::VaapiBackend,
    codec::h264::parser::{Level, Profile},
    encoder::{
        FrameMetadata, PredictionStructure, VideoEncoder, h264::EncoderConfig,
        stateless::h264::StatelessEncoder,
    },
};
use libva::Display;
use thiserror::Error;
use tungstn_media::VideoCodecProfile;

use super::rate_control::realtime_tunings;
use super::{VaapiEncoderEntrypoint, VaapiInputSurface, VaapiInputSurfacePool};

// Keep enough surfaces to overlap conversion, cadence selection, and non-blocking encoder input
// ownership. The conversion ring itself remains bounded at three surfaces.
// Match the AV1 pipeline: conversion, the bounded cadence buffer, and non-blocking encoder
// ownership must not contend for the same final free surface.
const INPUT_SURFACE_COUNT: usize = 12;
const KEYFRAME_BACKSTOP_SECONDS: u32 = 30;

type H264Encoder = StatelessEncoder<VaapiInputSurface, VaapiBackend<(), VaapiInputSurface>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VaapiH264EncoderConfig {
    width: u32,
    height: u32,
    framerate: u32,
    bitrate_bps: u64,
    profile: VideoCodecProfile,
}

impl VaapiH264EncoderConfig {
    pub fn new(
        width: u32,
        height: u32,
        framerate: u32,
        bitrate_bps: u64,
        profile: VideoCodecProfile,
    ) -> Result<Self, VaapiH264EncoderError> {
        if width == 0 || height == 0 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
            return Err(VaapiH264EncoderError::InvalidDimensions { width, height });
        }
        if framerate == 0 {
            return Err(VaapiH264EncoderError::InvalidFramerate);
        }
        if bitrate_bps == 0 {
            return Err(VaapiH264EncoderError::InvalidBitrate);
        }
        h264_profile(profile)?;
        minimum_level(width, height, framerate, bitrate_bps)?;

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

pub struct VaapiH264EncoderSession {
    display: Arc<Display>,
    encoder: H264Encoder,
    input_pool: Option<VaapiInputSurfacePool>,
    frame_layout: FrameLayout,
    width: u32,
    height: u32,
    validated_stream_contract: bool,
    parameter_sets: Option<Box<[u8]>>,
}

impl VaapiH264EncoderSession {
    pub fn open(
        render_node: &Path,
        entrypoint: VaapiEncoderEntrypoint,
        config: VaapiH264EncoderConfig,
    ) -> Result<Self, VaapiH264EncoderError> {
        let display = Display::open_drm_display(render_node).map_err(|error| {
            VaapiH264EncoderError::Operation {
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
        config: VaapiH264EncoderConfig,
    ) -> Result<(Self, VaapiInputSurfacePool), VaapiH264EncoderError> {
        let display = Display::open_drm_display(render_node).map_err(|error| {
            VaapiH264EncoderError::Operation {
                operation: "VAAPI display creation",
                detail: error.to_string(),
            }
        })?;
        Self::open_with_display(display, entrypoint, config)
    }

    fn open_with_display(
        display: Arc<Display>,
        entrypoint: VaapiEncoderEntrypoint,
        config: VaapiH264EncoderConfig,
    ) -> Result<(Self, VaapiInputSurfacePool), VaapiH264EncoderError> {
        let resolution = config.resolution();
        let frame_layout = config.frame_layout();
        let encoder_config = EncoderConfig {
            resolution,
            profile: h264_profile(config.profile)?,
            level: minimum_level(
                config.width,
                config.height,
                config.framerate,
                config.bitrate_bps,
            )?,
            initial_tunings: realtime_tunings(config.bitrate_bps, config.framerate),
            // PLI/FIR remains the immediate recovery path. Keep a bounded natural backstop for a
            // lost control request without injecting a large intra frame into a 4K stream every
            // couple of seconds.
            pred_structure: PredictionStructure::LowDelay {
                limit: keyframe_interval_frames(config.framerate),
            },
        };
        let encoder = H264Encoder::new_native_vaapi(
            Arc::clone(&display),
            encoder_config,
            frame_layout.format.0,
            resolution,
            entrypoint == VaapiEncoderEntrypoint::LowPowerSlice,
            BlockingMode::NonBlocking,
        )
        .map_err(|error| VaapiH264EncoderError::Operation {
            operation: "H.264 encoder creation",
            detail: error.to_string(),
        })?;

        let input_pool = VaapiInputSurfacePool::allocate(
            &display,
            config.width,
            config.height,
            INPUT_SURFACE_COUNT,
        )
        .map_err(|error| VaapiH264EncoderError::Operation {
            operation: "NV12 input surface allocation",
            detail: error.to_string(),
        })?;

        Ok((
            Self {
                display,
                encoder,
                input_pool: None,
                frame_layout,
                width: config.width,
                height: config.height,
                validated_stream_contract: false,
                parameter_sets: None,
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
    ) -> Result<(), VaapiH264EncoderError> {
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
            .map_err(|error| VaapiH264EncoderError::Operation {
                operation: "H.264 frame submission",
                detail: error.to_string(),
            })
    }

    pub fn poll(&mut self) -> Result<Option<VaapiH264Output>, VaapiH264EncoderError> {
        let output = self
            .encoder
            .poll()
            .map_err(|error| VaapiH264EncoderError::Operation {
                operation: "H.264 output polling",
                detail: error.to_string(),
            })?;
        let Some(output) = output else {
            return Ok(None);
        };
        let mut bitstream = output.bitstream;
        let is_keyframe = contains_idr_nalu(&bitstream);
        if is_keyframe {
            ensure_idr_parameter_sets(&mut bitstream, &mut self.parameter_sets)?;
        }
        if is_keyframe && !self.validated_stream_contract {
            let profile = h264_sps_profile_level(&bitstream).ok_or_else(|| {
                VaapiH264EncoderError::InvalidBitstreamContract {
                    detail: "the first IDR access unit has no Annex B SPS".to_owned(),
                }
            })?;
            if !profile.is_web_rtc_constrained_baseline() {
                return Err(VaapiH264EncoderError::InvalidBitstreamContract {
                    detail: format!(
                        "the first SPS declares profile-level-id={:02x}{:02x}{:02x}",
                        profile.profile_idc, profile.profile_iop, profile.level_idc
                    ),
                });
            }
            tracing::info!(
                profile_level_id = format_args!(
                    "{:02x}{:02x}{:02x}",
                    profile.profile_idc, profile.profile_iop, profile.level_idc
                ),
                "validated WebRTC H.264 constrained-baseline access units"
            );
            self.validated_stream_contract = true;
        }

        Ok(Some(VaapiH264Output {
            timestamp_ns: output.metadata.timestamp,
            width: self.width,
            height: self.height,
            is_keyframe,
            bitstream: bitstream.into_boxed_slice(),
        }))
    }

    pub fn drain(&mut self) -> Result<(), VaapiH264EncoderError> {
        self.encoder
            .drain()
            .map_err(|error| VaapiH264EncoderError::Operation {
                operation: "H.264 encoder draining",
                detail: error.to_string(),
            })
    }

    pub fn tune(&mut self, bitrate_bps: u64, framerate: u32) -> Result<(), VaapiH264EncoderError> {
        if bitrate_bps == 0 {
            return Err(VaapiH264EncoderError::InvalidBitrate);
        }
        if framerate == 0 {
            return Err(VaapiH264EncoderError::InvalidFramerate);
        }
        self.encoder
            .tune(realtime_tunings(bitrate_bps, framerate))
            .map_err(|error| VaapiH264EncoderError::Operation {
                operation: "H.264 encoder tuning",
                detail: error.to_string(),
            })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct VaapiH264Output {
    pub timestamp_ns: u64,
    pub width: u32,
    pub height: u32,
    pub is_keyframe: bool,
    pub bitstream: Box<[u8]>,
}

#[derive(Clone, Copy)]
struct AnnexBNalu<'a> {
    end: usize,
    payload: &'a [u8],
}

struct AnnexBNalus<'a> {
    bitstream: &'a [u8],
    cursor: usize,
}

impl<'a> AnnexBNalus<'a> {
    fn new(bitstream: &'a [u8]) -> Self {
        Self {
            bitstream,
            cursor: 0,
        }
    }
}

impl<'a> Iterator for AnnexBNalus<'a> {
    type Item = AnnexBNalu<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let (start, prefix_length) = annex_b_start_code(self.bitstream, self.cursor)?;
            let payload_start = start.saturating_add(prefix_length);
            let end = annex_b_start_code(self.bitstream, payload_start.saturating_add(1))
                .map_or(self.bitstream.len(), |(next_start, _)| next_start);
            self.cursor = end;
            if payload_start < end {
                return Some(AnnexBNalu {
                    end,
                    payload: &self.bitstream[payload_start..end],
                });
            }
        }
    }
}

fn annex_b_start_code(bitstream: &[u8], from: usize) -> Option<(usize, usize)> {
    let mut index = from;
    while index.saturating_add(3) <= bitstream.len() {
        if bitstream[index..].starts_with(&[0, 0, 0, 1]) {
            return Some((index, 4));
        }
        if bitstream[index..].starts_with(&[0, 0, 1]) {
            return Some((index, 3));
        }
        index = index.saturating_add(1);
    }
    None
}

fn nalu_type(nalu: AnnexBNalu<'_>) -> u8 {
    nalu.payload[0] & 0x1f
}

fn contains_idr_nalu(bitstream: &[u8]) -> bool {
    AnnexBNalus::new(bitstream).any(|nalu| nalu_type(nalu) == 5)
}

fn parameter_sets(bitstream: &[u8]) -> Option<Box<[u8]>> {
    let mut sps = None;
    let mut pps = None;
    for nalu in AnnexBNalus::new(bitstream) {
        match nalu_type(nalu) {
            7 => sps = Some(nalu.payload),
            8 => pps = Some(nalu.payload),
            _ => {}
        }
    }
    let (sps, pps) = (sps?, pps?);
    let mut sets = Vec::with_capacity(8 + sps.len() + pps.len());
    sets.extend_from_slice(&[0, 0, 0, 1]);
    sets.extend_from_slice(sps);
    sets.extend_from_slice(&[0, 0, 0, 1]);
    sets.extend_from_slice(pps);
    Some(sets.into_boxed_slice())
}

fn ensure_idr_parameter_sets(
    bitstream: &mut Vec<u8>,
    cached_parameter_sets: &mut Option<Box<[u8]>>,
) -> Result<(), VaapiH264EncoderError> {
    if let Some(current_parameter_sets) = parameter_sets(bitstream) {
        *cached_parameter_sets = Some(current_parameter_sets);
        return Ok(());
    }
    let cached = cached_parameter_sets.as_deref().ok_or_else(|| {
        VaapiH264EncoderError::InvalidBitstreamContract {
            detail: "the first IDR access unit has no Annex B SPS/PPS".to_owned(),
        }
    })?;
    let insertion_offset = AnnexBNalus::new(bitstream)
        .next()
        .filter(|nalu| nalu_type(*nalu) == 9)
        .map_or(0, |nalu| nalu.end);
    let mut recovered = Vec::with_capacity(bitstream.len().saturating_add(cached.len()));
    recovered.extend_from_slice(&bitstream[..insertion_offset]);
    recovered.extend_from_slice(cached);
    recovered.extend_from_slice(&bitstream[insertion_offset..]);
    *bitstream = recovered;
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct H264ProfileLevel {
    profile_idc: u8,
    profile_iop: u8,
    level_idc: u8,
}

impl H264ProfileLevel {
    const fn is_web_rtc_constrained_baseline(self) -> bool {
        self.profile_idc == 0x42 && self.profile_iop & 0xe0 == 0xe0
    }
}

fn h264_sps_profile_level(bitstream: &[u8]) -> Option<H264ProfileLevel> {
    for nalu in AnnexBNalus::new(bitstream) {
        if nalu_type(nalu) == 7 {
            return Some(H264ProfileLevel {
                profile_idc: *nalu.payload.get(1)?,
                profile_iop: *nalu.payload.get(2)?,
                level_idc: *nalu.payload.get(3)?,
            });
        }
    }
    None
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum VaapiH264EncoderError {
    #[error("H.264 encoder dimensions must be non-zero and even, got {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    #[error("H.264 encoder frame rate must be non-zero")]
    InvalidFramerate,
    #[error("H.264 encoder bitrate must be non-zero")]
    InvalidBitrate,
    #[error("profile {0:?} is not an H.264 profile")]
    InvalidProfile(VideoCodecProfile),
    #[error("H.264 encoder parameters exceed level 6.2")]
    ParametersExceedLevel,
    #[error("H.264 bitstream is incompatible with the negotiated WebRTC profile: {detail}")]
    InvalidBitstreamContract { detail: String },
    #[error("{operation} failed: {detail}")]
    Operation {
        operation: &'static str,
        detail: String,
    },
}

fn h264_profile(profile: VideoCodecProfile) -> Result<Profile, VaapiH264EncoderError> {
    match profile {
        VideoCodecProfile::H264ConstrainedBaseline => Ok(Profile::Baseline),
        VideoCodecProfile::H264Main => Ok(Profile::Main),
        VideoCodecProfile::H264High => Ok(Profile::High),
        _ => Err(VaapiH264EncoderError::InvalidProfile(profile)),
    }
}

fn minimum_level(
    width: u32,
    height: u32,
    framerate: u32,
    bitrate_bps: u64,
) -> Result<Level, VaapiH264EncoderError> {
    let macroblocks_per_frame = u64::from(width.div_ceil(16)) * u64::from(height.div_ceil(16));
    let macroblocks_per_second = macroblocks_per_frame
        .checked_mul(u64::from(framerate))
        .ok_or(VaapiH264EncoderError::ParametersExceedLevel)?;
    H264_LEVEL_LIMITS
        .iter()
        .find(|limits| {
            macroblocks_per_frame <= limits.max_macroblocks_per_frame
                && macroblocks_per_second <= limits.max_macroblocks_per_second
                && bitrate_bps <= limits.max_bitrate_bps
        })
        .map(|limits| limits.level)
        .ok_or(VaapiH264EncoderError::ParametersExceedLevel)
}

fn keyframe_interval_frames(framerate: u32) -> u16 {
    framerate
        .saturating_mul(KEYFRAME_BACKSTOP_SECONDS)
        .min(u32::from(u16::MAX)) as u16
}

#[derive(Clone, Copy)]
struct H264LevelLimits {
    level: Level,
    max_macroblocks_per_second: u64,
    max_macroblocks_per_frame: u64,
    max_bitrate_bps: u64,
}

const H264_LEVEL_LIMITS: &[H264LevelLimits] = &[
    H264LevelLimits {
        level: Level::L1,
        max_macroblocks_per_second: 1_485,
        max_macroblocks_per_frame: 99,
        max_bitrate_bps: 64_000,
    },
    H264LevelLimits {
        level: Level::L1_1,
        max_macroblocks_per_second: 3_000,
        max_macroblocks_per_frame: 396,
        max_bitrate_bps: 192_000,
    },
    H264LevelLimits {
        level: Level::L1_2,
        max_macroblocks_per_second: 6_000,
        max_macroblocks_per_frame: 396,
        max_bitrate_bps: 384_000,
    },
    H264LevelLimits {
        level: Level::L1_3,
        max_macroblocks_per_second: 11_880,
        max_macroblocks_per_frame: 396,
        max_bitrate_bps: 768_000,
    },
    H264LevelLimits {
        level: Level::L2_0,
        max_macroblocks_per_second: 11_880,
        max_macroblocks_per_frame: 396,
        max_bitrate_bps: 2_000_000,
    },
    H264LevelLimits {
        level: Level::L2_1,
        max_macroblocks_per_second: 19_800,
        max_macroblocks_per_frame: 792,
        max_bitrate_bps: 4_000_000,
    },
    H264LevelLimits {
        level: Level::L2_2,
        max_macroblocks_per_second: 20_250,
        max_macroblocks_per_frame: 1_620,
        max_bitrate_bps: 4_000_000,
    },
    H264LevelLimits {
        level: Level::L3,
        max_macroblocks_per_second: 40_500,
        max_macroblocks_per_frame: 1_620,
        max_bitrate_bps: 10_000_000,
    },
    H264LevelLimits {
        level: Level::L3_1,
        max_macroblocks_per_second: 108_000,
        max_macroblocks_per_frame: 3_600,
        max_bitrate_bps: 14_000_000,
    },
    H264LevelLimits {
        level: Level::L3_2,
        max_macroblocks_per_second: 216_000,
        max_macroblocks_per_frame: 5_120,
        max_bitrate_bps: 20_000_000,
    },
    H264LevelLimits {
        level: Level::L4,
        max_macroblocks_per_second: 245_760,
        max_macroblocks_per_frame: 8_192,
        max_bitrate_bps: 20_000_000,
    },
    H264LevelLimits {
        level: Level::L4_1,
        max_macroblocks_per_second: 245_760,
        max_macroblocks_per_frame: 8_192,
        max_bitrate_bps: 50_000_000,
    },
    H264LevelLimits {
        level: Level::L4_2,
        max_macroblocks_per_second: 522_240,
        max_macroblocks_per_frame: 8_704,
        max_bitrate_bps: 50_000_000,
    },
    H264LevelLimits {
        level: Level::L5,
        max_macroblocks_per_second: 589_824,
        max_macroblocks_per_frame: 22_080,
        max_bitrate_bps: 135_000_000,
    },
    H264LevelLimits {
        level: Level::L5_1,
        max_macroblocks_per_second: 983_040,
        max_macroblocks_per_frame: 36_864,
        max_bitrate_bps: 240_000_000,
    },
    H264LevelLimits {
        level: Level::L5_2,
        max_macroblocks_per_second: 2_073_600,
        max_macroblocks_per_frame: 36_864,
        max_bitrate_bps: 240_000_000,
    },
    H264LevelLimits {
        level: Level::L6,
        max_macroblocks_per_second: 4_177_920,
        max_macroblocks_per_frame: 139_264,
        max_bitrate_bps: 240_000_000,
    },
    H264LevelLimits {
        level: Level::L6_1,
        max_macroblocks_per_second: 8_355_840,
        max_macroblocks_per_frame: 139_264,
        max_bitrate_bps: 480_000_000,
    },
    H264LevelLimits {
        level: Level::L6_2,
        max_macroblocks_per_second: 16_711_680,
        max_macroblocks_per_frame: 139_264,
        max_bitrate_bps: 800_000_000,
    },
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::probe_vaapi_encoder_capabilities;

    #[test]
    fn configuration_rejects_non_h264_and_non_nv12_dimensions() {
        assert_eq!(
            VaapiH264EncoderConfig::new(1_919, 1_080, 60, 8_000_000, VideoCodecProfile::H264Main),
            Err(VaapiH264EncoderError::InvalidDimensions {
                width: 1_919,
                height: 1_080,
            })
        );
        assert_eq!(
            VaapiH264EncoderConfig::new(
                1_920,
                1_080,
                60,
                8_000_000,
                VideoCodecProfile::Av1Profile0
            ),
            Err(VaapiH264EncoderError::InvalidProfile(
                VideoCodecProfile::Av1Profile0
            ))
        );
    }

    #[test]
    fn level_selection_uses_frame_rate_and_resolution() {
        assert_eq!(minimum_level(1_920, 1_080, 30, 8_000_000), Ok(Level::L4));
        assert_eq!(minimum_level(1_920, 1_080, 60, 8_000_000), Ok(Level::L4_2));
        assert_eq!(minimum_level(3_840, 2_160, 60, 20_000_000), Ok(Level::L5_2));
    }

    #[test]
    fn natural_keyframes_remain_a_bounded_recovery_backstop() {
        assert_eq!(keyframe_interval_frames(30), 900);
        assert_eq!(keyframe_interval_frames(60), 1_800);
        assert_eq!(keyframe_interval_frames(u32::MAX), u16::MAX);
    }

    #[test]
    fn annex_b_idr_detection_uses_nalu_type_not_request_metadata() {
        assert!(contains_idr_nalu(&[0, 0, 0, 1, 0x65, 1, 2, 3]));
        assert!(contains_idr_nalu(&[9, 0, 0, 1, 0x05, 1]));
        assert!(!contains_idr_nalu(&[0, 0, 0, 1, 0x41, 1, 2, 3]));
        assert!(!contains_idr_nalu(&[0, 0, 0, 1]));
    }

    #[test]
    fn annex_b_sps_exposes_the_negotiated_profile_contract() {
        let access_unit = [
            0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x33, 0xaa,
        ];

        let profile = h264_sps_profile_level(&access_unit).expect("SPS profile-level-id");
        assert_eq!(
            profile,
            H264ProfileLevel {
                profile_idc: 0x42,
                profile_iop: 0xe0,
                level_idc: 0x33,
            }
        );
        assert!(profile.is_web_rtc_constrained_baseline());
        assert!(
            !H264ProfileLevel {
                profile_idc: 0x64,
                profile_iop: 0,
                level_idc: 0x33,
            }
            .is_web_rtc_constrained_baseline()
        );
    }

    #[test]
    fn cached_parameter_sets_make_a_later_idr_self_contained() {
        let mut first_idr = vec![
            0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x2a, 0xaa, 0, 0, 1, 0x68, 0xbb,
            0, 0, 1, 0x65, 0xcc,
        ];
        let mut cached = None;
        ensure_idr_parameter_sets(&mut first_idr, &mut cached).expect("initial IDR contract");

        let mut later_idr = vec![0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x65, 0xdd];
        ensure_idr_parameter_sets(&mut later_idr, &mut cached).expect("recovered IDR contract");

        let nalu_types = AnnexBNalus::new(&later_idr)
            .map(nalu_type)
            .collect::<Vec<_>>();
        assert_eq!(nalu_types, [9, 7, 8, 5]);
        assert_eq!(
            h264_sps_profile_level(&later_idr).map(|profile| profile.level_idc),
            Some(0x2a)
        );
    }

    #[test]
    #[ignore = "requires a real VAAPI H.264 encoder"]
    fn active_vaapi_device_produces_web_rtc_h264_at_high_bitrate() {
        let report = probe_vaapi_encoder_capabilities();
        let selection = report
            .preferred_h264_encoder()
            .expect("test host must expose constrained-baseline VAAPI H.264 encoding");
        let config = VaapiH264EncoderConfig::new(
            2_560,
            1_440,
            60,
            50_000_000,
            VideoCodecProfile::H264ConstrainedBaseline,
        )
        .expect("test encoder configuration");
        let mut encoder =
            VaapiH264EncoderSession::open(selection.render_node(), selection.entrypoint(), config)
                .expect("VAAPI H.264 session should construct");
        let input = encoder
            .acquire_input_surface()
            .expect("encoder should provide an input surface");
        encoder
            .encode(input, 0, true)
            .expect("50 Mbps frame submission must not overflow rate-control arithmetic");
        encoder.drain().expect("submitted frame should drain");
        let output = encoder
            .poll()
            .expect("encoded output should satisfy the WebRTC contract")
            .expect("drained encoder should return the access unit");
        if let Some(path) = std::env::var_os("TUNGSTN_H264_DUMP_PATH") {
            std::fs::write(path, &output.bitstream).expect("diagnostic access unit should write");
        }
        assert!(output.is_keyframe);
        assert!(
            h264_sps_profile_level(&output.bitstream)
                .expect("IDR should carry an SPS")
                .is_web_rtc_constrained_baseline()
        );
    }
}

#[cfg(test)]
#[path = "h264_bitrate_tests.rs"]
mod bitrate_tests;

//! Fixed-size native-frame descriptor shared by the media sidecar and presentation addon.

use std::str::Utf8Error;

pub mod common;
pub mod decode;
pub mod leases;
pub mod linux;
pub mod windows;
pub mod windows_decode;
pub mod windows_preview;

#[cfg(target_os = "windows")]
pub mod windows_transport;

/// Shared across presentation transports, including retired generations.
pub const MAX_ALLOCATION_BYTES: u64 = 256 * 1024 * 1024;

#[cfg(target_os = "linux")]
pub mod transport;

pub const PRESENTATION_PROTOCOL_VERSION: u16 = 8;
pub const PRESENTATION_TRACK_ID_CAPACITY: usize = 128;
pub const PRESENTATION_NONCE_SIZE: usize = 16;

pub fn nonce_matches(
    candidate: &[u8; PRESENTATION_NONCE_SIZE],
    expected: &[u8; PRESENTATION_NONCE_SIZE],
) -> bool {
    use subtle::ConstantTimeEq;
    candidate.ct_eq(expected).into()
}

pub const PRESENTATION_MAX_DIMENSION: u32 = 16_384;
pub const PRESENTATION_MAX_RENDER_LEAD_US: i64 = 5_000_000;
pub const PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC: u32 = u32::from_be_bytes(*b"BGRA");
pub const PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC: u32 = u32::from_be_bytes(*b"420v");
pub const PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC: u32 = u32::from_be_bytes(*b"420f");

pub fn format_pixel_format_fourcc(value: u32) -> String {
    let bytes = value.to_be_bytes();
    if bytes
        .iter()
        .all(|byte| byte.is_ascii_graphic() || *byte == b' ')
    {
        format!("'{}' (0x{value:08x})", String::from_utf8_lossy(&bytes))
    } else {
        format!("0x{value:08x}")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum PresentationPixelFormat {
    Bgra = 1,
    Nv12 = 2,
}

impl PresentationPixelFormat {
    /// Exact IOSurface fourcc Electron/Chromium requires for this import format on macOS.
    pub const fn surface_fourcc(self) -> u32 {
        match self {
            Self::Bgra => PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC,
            Self::Nv12 => PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum PresentationPreparationPath {
    Direct = 1,
    NativePixelTransfer = 2,
    CpuUpload = 3,
}

#[derive(Debug, Clone, Copy)]
pub struct PresentationFrameMetadata<'a> {
    pub track_id: &'a str,
    pub frame_token: u64,
    pub pixel_format: PresentationPixelFormat,
    /// Fourcc of the decoded source CVPixelBuffer, or zero for a software-backed frame.
    pub source_pixel_format: u32,
    pub preparation_path: PresentationPreparationPath,
    pub preparation_duration_us: u32,
    pub width: u32,
    pub height: u32,
    pub rotation_degrees: u32,
    /// libWebRTC's receiver-clock render deadline for this decoded frame.
    pub webrtc_render_deadline_us: i64,
    /// libWebRTC receiver-clock sample taken when the decoded frame reached Tungstn.
    pub decode_output_webrtc_clock_us: i64,
    /// Render lead derived entirely in libWebRTC's monotonic clock domain.
    pub render_lead_us: i64,
    /// macOS continuous-clock sample taken at the decoded-frame boundary.
    pub decode_output_monotonic_us: i64,
    /// The render deadline translated to Unix epoch microseconds at decode output.
    /// Diagnostic only; presentation decisions must not use this field.
    pub render_deadline_epoch_us: i64,
    /// Unix epoch time when the decoded frame reached the native video sink.
    /// Diagnostic only; presentation decisions must not use this field.
    pub decode_output_epoch_us: i64,
    pub presentation_epoch: u64,
    pub nonce: [u8; PRESENTATION_NONCE_SIZE],
}

impl TryFrom<u32> for PresentationPixelFormat {
    type Error = PresentationDescriptorError;

    fn try_from(value: u32) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Bgra),
            2 => Ok(Self::Nv12),
            _ => Err(PresentationDescriptorError::PixelFormat(value)),
        }
    }
}

impl TryFrom<u32> for PresentationPreparationPath {
    type Error = PresentationDescriptorError;

    fn try_from(value: u32) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Direct),
            2 => Ok(Self::NativePixelTransfer),
            3 => Ok(Self::CpuUpload),
            _ => Err(PresentationDescriptorError::PreparationPath(value)),
        }
    }
}

#[derive(Debug, Clone, Copy)]
#[repr(C)]
pub struct PresentationFrameDescriptor {
    pub protocol_version: u16,
    pub flags: u16,
    pub pixel_format: u32,
    pub source_pixel_format: u32,
    pub surface_pixel_format: u32,
    pub preparation_path: u32,
    pub preparation_duration_us: u32,
    pub width: u32,
    pub height: u32,
    pub visible_x: u32,
    pub visible_y: u32,
    pub visible_width: u32,
    pub visible_height: u32,
    pub rotation_degrees: u32,
    pub webrtc_render_deadline_us: i64,
    pub decode_output_webrtc_clock_us: i64,
    pub render_lead_us: i64,
    pub decode_output_monotonic_us: i64,
    pub render_deadline_epoch_us: i64,
    pub decode_output_epoch_us: i64,
    pub presentation_epoch: u64,
    pub frame_token: u64,
    pub track_id_len: u16,
    pub reserved: [u8; 6],
    pub nonce: [u8; PRESENTATION_NONCE_SIZE],
    pub track_id: [u8; PRESENTATION_TRACK_ID_CAPACITY],
}

impl PresentationFrameDescriptor {
    pub fn new(
        metadata: PresentationFrameMetadata<'_>,
    ) -> Result<Self, PresentationDescriptorError> {
        let track_id_len = u16::try_from(metadata.track_id.len())
            .map_err(|_| PresentationDescriptorError::TrackIdTooLong)?;
        if metadata.track_id.is_empty() {
            return Err(PresentationDescriptorError::EmptyTrackId);
        }
        if metadata.track_id.len() > PRESENTATION_TRACK_ID_CAPACITY {
            return Err(PresentationDescriptorError::TrackIdTooLong);
        }

        let mut encoded_track_id = [0_u8; PRESENTATION_TRACK_ID_CAPACITY];
        encoded_track_id[..metadata.track_id.len()].copy_from_slice(metadata.track_id.as_bytes());
        let descriptor = Self {
            protocol_version: PRESENTATION_PROTOCOL_VERSION,
            flags: u16::from(metadata.preparation_path != PresentationPreparationPath::CpuUpload),
            pixel_format: metadata.pixel_format as u32,
            source_pixel_format: metadata.source_pixel_format,
            surface_pixel_format: metadata.pixel_format.surface_fourcc(),
            preparation_path: metadata.preparation_path as u32,
            preparation_duration_us: metadata.preparation_duration_us,
            width: metadata.width,
            height: metadata.height,
            visible_x: 0,
            visible_y: 0,
            visible_width: metadata.width,
            visible_height: metadata.height,
            rotation_degrees: metadata.rotation_degrees,
            webrtc_render_deadline_us: metadata.webrtc_render_deadline_us,
            decode_output_webrtc_clock_us: metadata.decode_output_webrtc_clock_us,
            render_lead_us: metadata.render_lead_us,
            decode_output_monotonic_us: metadata.decode_output_monotonic_us,
            render_deadline_epoch_us: metadata.render_deadline_epoch_us,
            decode_output_epoch_us: metadata.decode_output_epoch_us,
            presentation_epoch: metadata.presentation_epoch,
            frame_token: metadata.frame_token,
            track_id_len,
            reserved: [0; 6],
            nonce: metadata.nonce,
            track_id: encoded_track_id,
        };
        descriptor.validate(&metadata.nonce)?;
        Ok(descriptor)
    }

    pub fn validate(
        &self,
        expected_nonce: &[u8; PRESENTATION_NONCE_SIZE],
    ) -> Result<(), PresentationDescriptorError> {
        if self.protocol_version != PRESENTATION_PROTOCOL_VERSION {
            return Err(PresentationDescriptorError::Version(self.protocol_version));
        }
        if self.flags & !1 != 0 || self.reserved != [0; 6] {
            return Err(PresentationDescriptorError::ReservedFields);
        }
        let pixel_format = PresentationPixelFormat::try_from(self.pixel_format)?;
        let preparation_path = PresentationPreparationPath::try_from(self.preparation_path)?;
        let expected_surface_fourcc = pixel_format.surface_fourcc();
        if self.surface_pixel_format != expected_surface_fourcc {
            return Err(PresentationDescriptorError::SurfacePixelFormat {
                advertised: self.surface_pixel_format,
                expected: expected_surface_fourcc,
            });
        }
        let expected_zero_cpu_readback = preparation_path != PresentationPreparationPath::CpuUpload;
        if self.zero_cpu_readback() != expected_zero_cpu_readback {
            return Err(PresentationDescriptorError::PreparationFlags);
        }
        match preparation_path {
            PresentationPreparationPath::Direct
                if self.source_pixel_format != self.surface_pixel_format =>
            {
                return Err(PresentationDescriptorError::PreparationContract);
            }
            PresentationPreparationPath::NativePixelTransfer
                if self.source_pixel_format != PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC
                    || self.surface_pixel_format
                        != PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC =>
            {
                return Err(PresentationDescriptorError::PreparationContract);
            }
            PresentationPreparationPath::CpuUpload
                if pixel_format != PresentationPixelFormat::Nv12 =>
            {
                return Err(PresentationDescriptorError::PreparationContract);
            }
            _ => {}
        }
        validate_dimensions(self)?;
        if !matches!(self.rotation_degrees, 0 | 90 | 180 | 270) {
            return Err(PresentationDescriptorError::Rotation(self.rotation_degrees));
        }
        if self.frame_token == 0 {
            return Err(PresentationDescriptorError::ZeroFrameToken);
        }
        if self.presentation_epoch == 0 {
            return Err(PresentationDescriptorError::ZeroPresentationEpoch);
        }
        if !nonce_matches(&self.nonce, expected_nonce) {
            return Err(PresentationDescriptorError::Authentication);
        }
        self.track_id()?;
        Ok(())
    }

    pub fn track_id(&self) -> Result<&str, PresentationDescriptorError> {
        let length = usize::from(self.track_id_len);
        if length == 0 {
            return Err(PresentationDescriptorError::EmptyTrackId);
        }
        if length > self.track_id.len() {
            return Err(PresentationDescriptorError::TrackIdTooLong);
        }
        std::str::from_utf8(&self.track_id[..length]).map_err(PresentationDescriptorError::Utf8)
    }

    pub fn zero_cpu_readback(&self) -> bool {
        self.flags & 1 != 0
    }

    pub fn preparation_path(
        &self,
    ) -> Result<PresentationPreparationPath, PresentationDescriptorError> {
        PresentationPreparationPath::try_from(self.preparation_path)
    }
}

/// Adjust a decode-boundary render lead for time already spent in native upload and Mach IPC.
///
/// Both timestamps must use the macOS continuous clock. Invalid, expired, or implausibly large
/// leads return `None`, which instructs the receiver to present the frame immediately.
pub fn adjusted_remaining_render_lead_us(
    render_lead_us: i64,
    decode_output_monotonic_us: i64,
    native_receive_monotonic_us: i64,
) -> Option<i64> {
    if !(0..=PRESENTATION_MAX_RENDER_LEAD_US).contains(&render_lead_us)
        || decode_output_monotonic_us <= 0
        || native_receive_monotonic_us < decode_output_monotonic_us
    {
        return None;
    }
    let elapsed_us = native_receive_monotonic_us.saturating_sub(decode_output_monotonic_us);
    render_lead_us
        .checked_sub(elapsed_us)
        .filter(|lead| *lead >= 0)
}

fn validate_dimensions(
    descriptor: &PresentationFrameDescriptor,
) -> Result<(), PresentationDescriptorError> {
    if descriptor.width == 0
        || descriptor.height == 0
        || descriptor.width > PRESENTATION_MAX_DIMENSION
        || descriptor.height > PRESENTATION_MAX_DIMENSION
    {
        return Err(PresentationDescriptorError::Dimensions);
    }
    let visible_right = descriptor
        .visible_x
        .checked_add(descriptor.visible_width)
        .ok_or(PresentationDescriptorError::VisibleRect)?;
    let visible_bottom = descriptor
        .visible_y
        .checked_add(descriptor.visible_height)
        .ok_or(PresentationDescriptorError::VisibleRect)?;
    if descriptor.visible_width == 0
        || descriptor.visible_height == 0
        || visible_right > descriptor.width
        || visible_bottom > descriptor.height
    {
        return Err(PresentationDescriptorError::VisibleRect);
    }
    Ok(())
}

#[derive(Debug)]
pub enum PresentationDescriptorError {
    Authentication,
    Dimensions,
    EmptyTrackId,
    PixelFormat(u32),
    PreparationContract,
    PreparationFlags,
    PreparationPath(u32),
    ReservedFields,
    Rotation(u32),
    TrackIdTooLong,
    SurfacePixelFormat { advertised: u32, expected: u32 },
    Utf8(Utf8Error),
    Version(u16),
    VisibleRect,
    ZeroFrameToken,
    ZeroPresentationEpoch,
}

#[cfg(test)]
mod tests {
    use super::{
        PRESENTATION_NONCE_SIZE, PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
        PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC, PresentationFrameDescriptor,
        PresentationFrameMetadata, PresentationPixelFormat, PresentationPreparationPath,
    };

    #[test]
    fn nonce_matches_requires_every_byte() {
        let nonce = [17; super::PRESENTATION_NONCE_SIZE];
        assert!(super::nonce_matches(&nonce, &nonce));
        for byte in 0..nonce.len() {
            let mut different = nonce;
            different[byte] ^= 1;
            assert!(!super::nonce_matches(&different, &nonce));
        }
    }

    #[test]
    fn descriptor_round_trips_validated_track_metadata() {
        let nonce = [7; PRESENTATION_NONCE_SIZE];
        let descriptor = PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: "TR_screen",
            frame_token: 42,
            pixel_format: PresentationPixelFormat::Nv12,
            source_pixel_format: PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            preparation_path: PresentationPreparationPath::Direct,
            preparation_duration_us: 0,
            width: 1920,
            height: 1080,
            rotation_degrees: 0,
            webrtc_render_deadline_us: 123_456,
            decode_output_webrtc_clock_us: 113_456,
            render_lead_us: 10_000,
            decode_output_monotonic_us: 8_000_000,
            render_deadline_epoch_us: 1_700_000_000_123_456,
            decode_output_epoch_us: 1_700_000_000_113_456,
            presentation_epoch: 9,
            nonce,
        })
        .expect("descriptor should be valid");

        assert_eq!(descriptor.track_id().expect("track id"), "TR_screen");
        assert!(descriptor.zero_cpu_readback());
        assert_eq!(
            descriptor.preparation_path().expect("preparation path"),
            PresentationPreparationPath::Direct
        );
        assert_eq!(
            descriptor.surface_pixel_format,
            PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC
        );
        assert_eq!(descriptor.presentation_epoch, 9);
        assert_eq!(descriptor.webrtc_render_deadline_us, 123_456);
        assert_eq!(descriptor.decode_output_webrtc_clock_us, 113_456);
        assert_eq!(descriptor.render_lead_us, 10_000);
        assert_eq!(descriptor.decode_output_monotonic_us, 8_000_000);
        assert_eq!(descriptor.render_deadline_epoch_us, 1_700_000_000_123_456);
        assert_eq!(descriptor.decode_output_epoch_us, 1_700_000_000_113_456);
        descriptor.validate(&nonce).expect("descriptor validation");
    }

    #[test]
    fn remaining_lead_subtracts_native_bridge_time() {
        assert_eq!(
            super::adjusted_remaining_render_lead_us(20_000, 1_000_000, 1_006_500),
            Some(13_500)
        );
    }

    #[test]
    fn expired_or_invalid_leads_are_immediately_due() {
        assert_eq!(
            super::adjusted_remaining_render_lead_us(5_000, 1_000_000, 1_006_000),
            None
        );
        assert_eq!(
            super::adjusted_remaining_render_lead_us(-1, 1_000_000, 1_000_000),
            None
        );
        assert_eq!(
            super::adjusted_remaining_render_lead_us(
                super::PRESENTATION_MAX_RENDER_LEAD_US + 1,
                1_000_000,
                1_000_000,
            ),
            None
        );
    }

    #[test]
    fn out_of_order_delivery_does_not_share_timing_state() {
        let later_frame = super::adjusted_remaining_render_lead_us(30_000, 2_000_000, 2_005_000);
        let earlier_frame = super::adjusted_remaining_render_lead_us(15_000, 1_990_000, 2_006_000);
        assert_eq!(later_frame, Some(25_000));
        assert_eq!(earlier_frame, None);
    }

    #[test]
    fn descriptor_version_mismatch_is_rejected() {
        let nonce = [9; super::PRESENTATION_NONCE_SIZE];
        let mut descriptor = PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: "TR_screen",
            frame_token: 1,
            pixel_format: PresentationPixelFormat::Nv12,
            source_pixel_format: PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            preparation_path: PresentationPreparationPath::Direct,
            preparation_duration_us: 0,
            width: 1_920,
            height: 1_080,
            rotation_degrees: 0,
            webrtc_render_deadline_us: 20_000,
            decode_output_webrtc_clock_us: 10_000,
            render_lead_us: 10_000,
            decode_output_monotonic_us: 1_000_000,
            render_deadline_epoch_us: 1_700_000_000_010_000,
            decode_output_epoch_us: 1_700_000_000_000_000,
            presentation_epoch: 1,
            nonce,
        })
        .expect("descriptor");
        descriptor.protocol_version -= 1;

        assert!(matches!(
            descriptor.validate(&nonce),
            Err(super::PresentationDescriptorError::Version(_))
        ));
    }

    #[test]
    fn native_full_range_transfer_describes_a_real_video_range_surface() {
        let nonce = [3; PRESENTATION_NONCE_SIZE];
        let descriptor = PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: "TR_screen",
            frame_token: 7,
            pixel_format: PresentationPixelFormat::Nv12,
            source_pixel_format: PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
            preparation_path: PresentationPreparationPath::NativePixelTransfer,
            preparation_duration_us: 875,
            width: 3_840,
            height: 2_160,
            rotation_degrees: 0,
            webrtc_render_deadline_us: 20_000,
            decode_output_webrtc_clock_us: 10_000,
            render_lead_us: 10_000,
            decode_output_monotonic_us: 1_000_000,
            render_deadline_epoch_us: 1_700_000_000_010_000,
            decode_output_epoch_us: 1_700_000_000_000_000,
            presentation_epoch: 2,
            nonce,
        })
        .expect("native-transfer descriptor");

        assert_eq!(
            descriptor.surface_pixel_format,
            PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC
        );
        assert_eq!(descriptor.preparation_duration_us, 875);
        assert!(descriptor.zero_cpu_readback());
    }

    #[test]
    fn full_range_surface_cannot_be_advertised_as_direct_nv12() {
        let nonce = [5; PRESENTATION_NONCE_SIZE];
        let result = PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: "TR_screen",
            frame_token: 8,
            pixel_format: PresentationPixelFormat::Nv12,
            source_pixel_format: PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
            preparation_path: PresentationPreparationPath::Direct,
            preparation_duration_us: 0,
            width: 1_920,
            height: 1_080,
            rotation_degrees: 0,
            webrtc_render_deadline_us: 20_000,
            decode_output_webrtc_clock_us: 10_000,
            render_lead_us: 10_000,
            decode_output_monotonic_us: 1_000_000,
            render_deadline_epoch_us: 1_700_000_000_010_000,
            decode_output_epoch_us: 1_700_000_000_000_000,
            presentation_epoch: 2,
            nonce,
        });

        assert!(matches!(
            result,
            Err(super::PresentationDescriptorError::PreparationContract)
        ));
    }

    #[test]
    fn descriptor_rejects_a_surface_fourcc_that_disagrees_with_import_format() {
        let nonce = [6; PRESENTATION_NONCE_SIZE];
        let mut descriptor = PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: "TR_screen",
            frame_token: 9,
            pixel_format: PresentationPixelFormat::Nv12,
            source_pixel_format: PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            preparation_path: PresentationPreparationPath::Direct,
            preparation_duration_us: 0,
            width: 1_920,
            height: 1_080,
            rotation_degrees: 0,
            webrtc_render_deadline_us: 20_000,
            decode_output_webrtc_clock_us: 10_000,
            render_lead_us: 10_000,
            decode_output_monotonic_us: 1_000_000,
            render_deadline_epoch_us: 1_700_000_000_010_000,
            decode_output_epoch_us: 1_700_000_000_000_000,
            presentation_epoch: 2,
            nonce,
        })
        .expect("descriptor");
        descriptor.surface_pixel_format = PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC;

        assert!(matches!(
            descriptor.validate(&nonce),
            Err(super::PresentationDescriptorError::SurfacePixelFormat { .. })
        ));
    }

    #[test]
    fn fourcc_diagnostics_include_text_and_hex() {
        assert_eq!(
            super::format_pixel_format_fourcc(PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC),
            "'420f' (0x34323066)"
        );
    }
}

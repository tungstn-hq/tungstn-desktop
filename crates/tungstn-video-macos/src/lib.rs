//! macOS capture and hardware encoding for the isolated native video worker.
//!
//! This crate owns ScreenCaptureKit and VideoToolbox resources, never a LiveKit room or keys.

#[cfg(target_os = "macos")]
mod admission;
#[cfg(any(target_os = "macos", test))]
mod bitstream;
#[cfg(any(target_os = "macos", test))]
mod metrics;
#[cfg(any(target_os = "macos", test))]
mod resize;
#[cfg(any(target_os = "macos", test))]
pub use bitstream::BitstreamError;

#[cfg(target_os = "macos")]
mod capabilities;
#[cfg(target_os = "macos")]
mod capture;
#[cfg(target_os = "macos")]
mod encoder;
#[cfg(target_os = "macos")]
mod encoder_backend;
#[cfg(all(target_os = "macos", feature = "ffmpeg-videotoolbox"))]
mod ffmpeg;
#[cfg(target_os = "macos")]
mod picker;
#[cfg(target_os = "macos")]
mod surfaces;

#[cfg(target_os = "macos")]
pub use capabilities::{MacEncoderCapabilities, probe_encoder_capabilities};
#[cfg(target_os = "macos")]
pub use capture::{MacCaptureSession, MacCaptureSnapshot};
#[cfg(target_os = "macos")]
pub use picker::{is_system_picker_available, run_with_main_runloop};

use thiserror::Error;
use tungstn_media::{ScreenShareSource, VideoCodec, VideoResolution};

#[derive(Clone, Copy, Debug)]
pub struct MacCaptureOptions {
    pub source: ScreenShareSource,
    pub codec: VideoCodec,
    pub max_resolution: VideoResolution,
    pub max_fps: u16,
    pub bitrate_bps: u64,
    pub shows_cursor: bool,
}

impl MacCaptureOptions {
    pub fn validate(self) -> Result<Self, MacCaptureError> {
        if matches!(
            self.source,
            ScreenShareSource::WindowsDisplay { .. } | ScreenShareSource::WindowsWindow { .. }
        ) || matches!(self.source, ScreenShareSource::Window { owner_pid, .. } if owner_pid.get() > i32::MAX as u32)
        {
            return Err(MacCaptureError::SourceUnavailable);
        }
        if !matches!(self.codec, VideoCodec::H264 | VideoCodec::Av1) {
            return Err(MacCaptureError::EncoderUnavailable);
        }
        if !(1..=240).contains(&self.max_fps)
            || !(1..=200_000_000).contains(&self.bitrate_bps)
            || self.max_resolution.width() > 16_384
            || self.max_resolution.height() > 16_384
        {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum MacCaptureError {
    #[error("the selected screen or window is no longer available; select it again")]
    SourceUnavailable,
    #[error("screen recording permission is required for the native capture helper")]
    PermissionDenied,
    #[error("a hardware encoder is not available for the requested codec/configuration")]
    EncoderUnavailable,
    #[error("the FFmpeg encoder requires a worker built with ffmpeg-videotoolbox")]
    FfmpegNotBuilt,
    #[error("invalid native screen-share configuration")]
    InvalidConfiguration,
    #[error("native screen sharing requires macOS 12.3 or later")]
    UnsupportedSystem,
    #[error("native capture was cancelled")]
    Cancelled,
    #[error("native capture operation timed out")]
    Timeout,
    #[error("native {operation} failed (status {status})")]
    Platform {
        operation: &'static str,
        status: i64,
    },
    #[error(transparent)]
    #[cfg(any(target_os = "macos", test))]
    Bitstream(#[from] BitstreamError),
}

#[cfg(target_os = "macos")]
pub(crate) fn check_status(operation: &'static str, status: i32) -> Result<(), MacCaptureError> {
    if status == 0 {
        Ok(())
    } else {
        Err(MacCaptureError::Platform {
            operation,
            status: i64::from(status),
        })
    }
}

/// Maximum per-axis dimension accepted by Apple VideoToolbox hardware H.264 encoders.
#[cfg(any(target_os = "macos", test))]
pub(crate) const MAX_ENCODER_DIMENSION: u32 = 4_096;

/// Maximum encoded pixel area (4K UHD SDR), keeping output within H.264 Level 5.2 @ 60 fps and
/// cross-platform hardware decoder/presenter limits (including Windows D3D11 shared textures).
#[cfg(any(target_os = "macos", test))]
pub(crate) const MAX_ENCODER_PIXELS: u64 = 3_840 * 2_160;

/// Fit physical source pixels without upscaling; NV12 requires even dimensions and hardware
/// VideoToolbox H.264 / cross-platform 4K SDR decoders enforce per-axis and total-pixel ceilings.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn fit_resolution(
    width: u32,
    height: u32,
    maximum: VideoResolution,
) -> Result<VideoResolution, MacCaptureError> {
    if width < 2 || height < 2 {
        return Err(MacCaptureError::SourceUnavailable);
    }
    let scale = (f64::from(maximum.width()) / f64::from(width))
        .min(f64::from(maximum.height()) / f64::from(height))
        .min(f64::from(MAX_ENCODER_DIMENSION) / f64::from(width))
        .min(f64::from(MAX_ENCODER_DIMENSION) / f64::from(height))
        .min((MAX_ENCODER_PIXELS as f64 / (f64::from(width) * f64::from(height))).sqrt())
        .min(1.0);
    let max_width = (maximum.width() & !1).min(MAX_ENCODER_DIMENSION);
    let max_height = (maximum.height() & !1).min(MAX_ENCODER_DIMENSION);
    let mut fitted_width = (((f64::from(width) * scale).floor() as u32) & !1).min(max_width);
    let mut fitted_height = (((f64::from(height) * scale).floor() as u32) & !1).min(max_height);
    while u64::from(fitted_width) * u64::from(fitted_height) > MAX_ENCODER_PIXELS {
        if fitted_width >= fitted_height {
            fitted_width = fitted_width.saturating_sub(2);
        } else {
            fitted_height = fitted_height.saturating_sub(2);
        }
    }
    VideoResolution::new(fitted_width, fitted_height)
        .map_err(|_| MacCaptureError::InvalidConfiguration)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::num::NonZeroU32;

    #[test]
    fn physical_dimensions_fit_without_upscale_or_aspect_stretch() {
        let limit = VideoResolution::new(1920, 1080).expect("limit");
        assert_eq!(fit_resolution(3840, 2160, limit).expect("4K"), limit);
        assert_eq!(
            fit_resolution(1001, 701, limit).expect("small window"),
            VideoResolution::new(1000, 700).expect("even")
        );
        assert_eq!(
            fit_resolution(1080, 1920, limit).expect("portrait"),
            VideoResolution::new(606, 1080).expect("fit")
        );
        assert!(fit_resolution(0, 100, limit).is_err());

        let source_cap = VideoResolution::new(16_384, 16_384).expect("source cap");
        // Native Retina displays within 4K pixel budget stay pixel-exact.
        assert_eq!(
            fit_resolution(3456, 2234, source_cap).expect("16-inch default retina"),
            VideoResolution::new(3456, 2234).expect("native 16-inch retina")
        );
        assert_eq!(
            fit_resolution(3840, 2160, source_cap).expect("4K UHD"),
            VideoResolution::new(3840, 2160).expect("4K UHD")
        );
        assert_eq!(
            fit_resolution(2160, 3840, source_cap).expect("4K portrait"),
            VideoResolution::new(2160, 3840).expect("4K portrait")
        );
        assert_eq!(
            fit_resolution(2056, 2580, source_cap).expect("half-screen retina window"),
            VideoResolution::new(2056, 2580).expect("half-screen retina")
        );
        // 16-inch MacBook Pro "More Space" (2056x1329 @ 2x = 4112x2658) full-size window and
        // display exceed VideoToolbox H.264's 4096-px limit; scale cleanly preserving aspect.
        let more_space_window =
            fit_resolution(4112, 2580, source_cap).expect("more-space full-size window");
        assert_eq!(
            more_space_window,
            VideoResolution::new(3634, 2280).expect("fitted more-space window")
        );
        assert!(more_space_window.width() <= MAX_ENCODER_DIMENSION);
        assert!(more_space_window.height() <= MAX_ENCODER_DIMENSION);
        assert!(
            u64::from(more_space_window.width()) * u64::from(more_space_window.height())
                <= MAX_ENCODER_PIXELS
        );
        let more_space_display =
            fit_resolution(4112, 2658, source_cap).expect("more-space display");
        assert_eq!(
            more_space_display,
            VideoResolution::new(3582, 2314).expect("fitted more-space display")
        );
        // 5K / 6K 16:9 displays fit cleanly to 4K UHD; super-ultrawides clamp at 4096 px width.
        assert_eq!(
            fit_resolution(5120, 2880, source_cap).expect("5K studio display"),
            VideoResolution::new(3840, 2160).expect("4K fit")
        );
        assert_eq!(
            fit_resolution(6016, 3384, source_cap).expect("6K XDR display"),
            VideoResolution::new(3840, 2160).expect("4K fit")
        );
        assert_eq!(
            fit_resolution(5120, 1440, source_cap).expect("32:9 ultrawide"),
            VideoResolution::new(4096, 1152).expect("4096-wide ultrawide fit")
        );
        assert_eq!(
            fit_resolution(2880, 5120, source_cap).expect("5K portrait"),
            VideoResolution::new(2160, 3840).expect("4K portrait fit")
        );
    }

    #[test]
    fn capture_requires_an_explicit_bounded_source_and_hardware_codec() {
        let options = MacCaptureOptions {
            source: ScreenShareSource::Display {
                display_id: NonZeroU32::new(42).expect("id"),
            },
            codec: VideoCodec::H264,
            max_resolution: VideoResolution::new(1920, 1080).expect("size"),
            max_fps: 60,
            bitrate_bps: 8_000_000,
            shows_cursor: true,
        };
        assert!(options.validate().is_ok());
        assert!(
            MacCaptureOptions {
                source: ScreenShareSource::SystemPicker,
                ..options
            }
            .validate()
            .is_ok()
        );
        assert!(
            MacCaptureOptions {
                source: ScreenShareSource::WindowsDisplay {
                    monitor: std::num::NonZeroU64::new(1).expect("monitor"),
                    device_name_hash: 2,
                },
                ..options
            }
            .validate()
            .is_err()
        );
        assert!(
            MacCaptureOptions {
                codec: VideoCodec::Vp9,
                ..options
            }
            .validate()
            .is_err()
        );
        assert!(
            MacCaptureOptions {
                max_fps: 0,
                ..options
            }
            .validate()
            .is_err()
        );
        assert!(
            MacCaptureOptions {
                bitrate_bps: 200_000_001,
                ..options
            }
            .validate()
            .is_err()
        );
        assert!(
            MacCaptureOptions {
                source: ScreenShareSource::Window {
                    window_id: NonZeroU32::new(4).expect("id"),
                    owner_pid: NonZeroU32::new(u32::MAX).expect("pid"),
                },
                ..options
            }
            .validate()
            .is_err()
        );
    }
}

//! Windows capture and codecs for the isolated video worker. No room or key ownership.

#[cfg(any(target_os = "windows", test))]
mod bitstream;
#[cfg(target_os = "windows")]
mod capabilities;
#[cfg(any(target_os = "windows", test))]
mod capture;
#[cfg(target_os = "windows")]
pub mod decoder;
#[cfg(any(target_os = "windows", test))]
mod display_color;
#[cfg(any(target_os = "windows", test))]
mod encoder;
#[cfg(any(target_os = "windows", test))]
mod gpu;
#[cfg(any(target_os = "windows", test))]
mod local_preview;
#[cfg(target_os = "windows")]
mod nvenc;
#[cfg(target_os = "windows")]
pub mod presentation;
#[cfg(all(target_os = "windows", feature = "qualification"))]
pub mod qualification;
#[cfg(target_os = "windows")]
mod runtime;
#[cfg(target_os = "windows")]
pub mod sources;
#[cfg(any(target_os = "windows", test))]
mod tonemap;
#[cfg(target_os = "windows")]
pub use capabilities::{WindowsEncoderCapabilities, probe_encoder_capabilities};
#[cfg(target_os = "windows")]
pub use capabilities::{probe_access_units, probe_codec_access_units};
#[cfg(target_os = "windows")]
pub use capture::{WindowsCaptureSession, WindowsCaptureSnapshot};
#[cfg(target_os = "windows")]
pub use decoder::{ExportedFrame, WindowsD3D11DecodeContext, probe_d3d11va_inventory};
#[cfg(target_os = "windows")]
pub use local_preview::WindowsLocalPreviewChannel;

use thiserror::Error;
use tungstn_media::{ScreenShareSource, VideoCodec, VideoResolution, codec::EncoderConfig};

#[derive(Clone, Copy, Debug)]
pub struct WindowsCaptureOptions {
    pub source: ScreenShareSource,
    pub codec: VideoCodec,
    pub max_resolution: VideoResolution,
    pub max_fps: u16,
    pub bitrate_bps: u64,
    pub shows_cursor: bool,
}
impl WindowsCaptureOptions {
    pub fn validate(self) -> Result<Self, WindowsVideoError> {
        if !matches!(
            self.source,
            ScreenShareSource::WindowsDisplay { .. } | ScreenShareSource::WindowsWindow { .. }
        ) {
            return Err(WindowsVideoError::SourceUnavailable);
        }
        if !matches!(self.codec, VideoCodec::H264 | VideoCodec::Av1) {
            return Err(WindowsVideoError::EncoderUnavailable);
        }
        if !EncoderConfig::valid_rate(self.bitrate_bps, u32::from(self.max_fps) * 1000)
            || self.max_resolution.width() > 16_384
            || self.max_resolution.height() > 16_384
        {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        Ok(self)
    }
}

/// Fit physical source pixels without upscaling. Limit every allocation to 4K SDR.
#[cfg(any(target_os = "windows", test))]
fn fit_resolution(
    width: u32,
    height: u32,
    maximum: VideoResolution,
    codec: VideoCodec,
) -> Result<VideoResolution, WindowsVideoError> {
    if !(2..=16384).contains(&width) || !(2..=16384).contains(&height) {
        return Err(WindowsVideoError::SourceUnavailable);
    }
    let scale = (f64::from(maximum.width()) / f64::from(width))
        .min(f64::from(maximum.height()) / f64::from(height))
        .min(3840.0 / f64::from(width))
        .min(3840.0 / f64::from(height))
        .min((3840.0 * 2160.0 / (f64::from(width) * f64::from(height))).sqrt())
        .min(1.0);
    // The tested AV1 MFT silently rounds an unaligned width up without signaling
    // a smaller render aperture. Negotiate aligned pixels before GPU conversion;
    // keep the published sequence/frame dimensions exact and within user limits.
    let (width_mask, height_mask) = if codec == VideoCodec::Av1 {
        (15, 7)
    } else {
        (1, 1)
    };
    VideoResolution::new(
        ((f64::from(width) * scale).floor() as u32) & !width_mask,
        ((f64::from(height) * scale).floor() as u32) & !height_mask,
    )
    .map_err(|_| WindowsVideoError::InvalidConfiguration)
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum WindowsVideoError {
    #[error("the graphics device was lost; select the source again")]
    DeviceLost,
    #[error("the selected source closed or changed; select it again")]
    SourceUnavailable,
    #[error("Windows Graphics Capture is unavailable")]
    UnsupportedSystem,
    #[error("screen capture permission was denied")]
    PermissionDenied,
    #[error("no locally qualified hardware encoder supports this configuration")]
    EncoderUnavailable,
    #[error("unsupported HDR or wide-color format")]
    UnsupportedHdr,
    #[error("invalid Windows video configuration")]
    InvalidConfiguration,
    #[error("native video operation timed out")]
    Timeout,
    #[error("Windows video operation failed: {0}")]
    Platform(String),
}

#[cfg(target_os = "windows")]
impl From<windows::core::Error> for WindowsVideoError {
    fn from(error: windows::core::Error) -> Self {
        if matches!(
            error.code(),
            windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED
                | windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_RESET
                | windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_HUNG
        ) {
            Self::DeviceLost
        } else if error.code() == windows::Win32::Foundation::E_ACCESSDENIED {
            Self::PermissionDenied
        } else {
            Self::Platform(error.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn output_bounds_fit_physical_pixels_and_never_upscale() {
        let maximum = VideoResolution::new(16_384, 16_384).expect("maximum");
        assert_eq!(
            fit_resolution(7680, 4320, maximum, VideoCodec::H264).expect("fit"),
            VideoResolution::new(3840, 2160).expect("4k")
        );
        assert_eq!(
            fit_resolution(1001, 701, maximum, VideoCodec::H264).expect("fit"),
            VideoResolution::new(1000, 700).expect("even")
        );
        assert_eq!(
            fit_resolution(2160, 3840, maximum, VideoCodec::H264).expect("portrait"),
            VideoResolution::new(2160, 3840).expect("portrait")
        );
        assert!(fit_resolution(0, 500, maximum, VideoCodec::H264).is_err());
        assert_eq!(
            fit_resolution(1902, 1130, maximum, VideoCodec::Av1).expect("aligned AV1"),
            VideoResolution::new(1888, 1128).expect("aligned size")
        );
        assert_eq!(
            fit_resolution(1920, 1080, maximum, VideoCodec::Av1).expect("1080p AV1"),
            VideoResolution::new(1920, 1080).expect("1080p")
        );
    }
    #[test]
    fn capture_requires_windows_authority_and_an_explicitly_supported_codec() {
        let options = WindowsCaptureOptions {
            source: ScreenShareSource::WindowsDisplay {
                monitor: std::num::NonZeroU64::new(42).expect("monitor"),
                device_name_hash: 1,
            },
            codec: VideoCodec::H264,
            max_resolution: VideoResolution::new(1920, 1080).expect("size"),
            max_fps: 60,
            bitrate_bps: 8_000_000,
            shows_cursor: true,
        };
        assert!(options.validate().is_ok());
        assert!(
            WindowsCaptureOptions {
                source: ScreenShareSource::SystemPicker,
                ..options
            }
            .validate()
            .is_err()
        );
        assert!(
            WindowsCaptureOptions {
                codec: VideoCodec::Vp9,
                ..options
            }
            .validate()
            .is_err()
        );
        assert!(
            WindowsCaptureOptions {
                max_fps: 0,
                ..options
            }
            .validate()
            .is_err()
        );
    }
}

//! Native NVIDIA NVENC API 12.1 shared core crate for Linux (CUDA) and Windows (Direct3D 11).
//!
//! - Dynamically loads `libnvidia-encode.so.1` (Linux) or `nvEncodeAPI64.dll` (Windows) with zero
//!   `DT_NEEDED` or static PE imports.
//! - Isolates all `unsafe` FFI code inside the private `ffi` module.
//! - Enforces Tungstn's reconciled CBR/VBV low-latency rate control, zero-IDR dynamic bitrate
//!   reconfiguration, WebRTC H.264 Constrained Baseline (`42e0xx`) normalization, and opt-in
//!   AV1 Profile 0 validation via `tungstn-media`.

mod backend;
mod bitstream;
mod config;
mod error;
mod ffi;
mod probe;
mod rate_control;
mod session;

use std::ffi::c_void;

use tungstn_media::{VideoCodec, VideoResolution};

pub use error::NvencError;
pub use ffi::loader::NvencLibrary;
pub use session::NvencSession;

/// Number of output bitstream buffers (and Win32 async completion events when enabled) allocated
/// per NVENC session, satisfying `nvEncodeAPI.h`'s `>= 4 + num_b_frames` requirement for 0-B
/// low-latency encoding.
pub const OUTPUT_SLOT_COUNT: usize = 4;

/// Wall-clock keyframe interval backstop in microseconds (30 seconds) when `gopLength` and
/// `idrPeriod` are configured to `NVENC_INFINITE_GOPLENGTH`.
pub const MAX_KEYFRAME_INTERVAL_US: u64 = 30_000_000;

/// Returns `true` when experimental NVENC AV1 encoding is explicitly opted in via
/// `TUNGSTN_NVENC_AV1` (`1`, `true`, or `yes`, case-insensitive).
pub fn av1_opt_in_enabled() -> bool {
    std::env::var("TUNGSTN_NVENC_AV1")
        .ok()
        .is_some_and(|raw| parse_opt_in_flag(&raw))
}

fn parse_opt_in_flag(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes"
    )
}

/// Platform graphics/compute device handle passed to [`NvencSession::open`] and
/// [`NvencSession::probe_capabilities`].
#[derive(Clone, Copy, Debug)]
pub enum NvencDeviceHandle {
    /// Active CUDA primary context (`CUcontext`) on Linux.
    Cuda(*mut c_void),
    /// Active Direct3D 11 device (`ID3D11Device*`) on Windows.
    Direct3D11(*mut c_void),
}

/// Supported NVENC input pixel formats.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NvencBufferFormat {
    /// 8-bit 4:2:0 semi-planar NV12 (BT.709 limited range).
    Nv12,
}

/// Configuration used to initialize a new [`NvencSession`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NvencSessionConfig {
    /// Target video codec (`VideoCodec::H264` or opt-in `VideoCodec::Av1`).
    pub codec: VideoCodec,
    /// Encoded frame dimensions (even pixels within device limits).
    pub resolution: VideoResolution,
    /// Initial target streaming bitrate in bits per second (5% CBR headroom applied internally).
    pub initial_bitrate_bps: u64,
    /// Initial nominal frame rate in millihertz (kept fixed in SPS VUI across rate updates).
    pub initial_fps_millihertz: u32,
    /// Request OS completion events (`enableEncodeAsync = 1`) when supported by the driver.
    pub enable_async_events: bool,
    /// Input surface pixel format.
    pub buffer_format: NvencBufferFormat,
}

/// Hardware capabilities reported by [`NvencSession::probe_capabilities`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NvencCapabilities {
    /// Hardware-supported Tungstn codecs with required profile, NV12 input, and CBR support.
    pub supported_codecs: Vec<VideoCodec>,
    /// Whether the driver supports asynchronous completion events (`NV_ENC_CAPS_ASYNC_ENCODE_SUPPORT`).
    pub async_encode_support: bool,
    /// Whether the driver supports dynamic bitrate reconfiguration without encoder reset.
    pub dyn_bitrate_change: bool,
    /// Whether CBR rate control (`NV_ENC_PARAMS_RC_CBR`) is supported.
    pub cbr_supported: bool,
    /// Minimum supported encoded width in pixels.
    pub min_width: u32,
    /// Maximum supported encoded width in pixels.
    pub max_width: u32,
    /// Minimum supported encoded height in pixels.
    pub min_height: u32,
    /// Maximum supported encoded height in pixels.
    pub max_height: u32,
}

impl NvencCapabilities {
    /// Returns `true` if `codec` is hardware-supported on this device.
    pub fn supports_codec(&self, codec: VideoCodec) -> bool {
        self.supported_codecs.contains(&codec)
    }

    /// Returns codecs eligible for publication under Tungstn's product gating (H.264 default-on;
    /// AV1 included only when [`av1_opt_in_enabled`] is `true`).
    pub fn publishable_codecs(&self) -> Vec<VideoCodec> {
        self.publishable_codecs_with_av1_opt_in(av1_opt_in_enabled())
    }

    fn publishable_codecs_with_av1_opt_in(&self, av1_enabled: bool) -> Vec<VideoCodec> {
        self.supported_codecs
            .iter()
            .copied()
            .filter(|codec| *codec != VideoCodec::Av1 || av1_enabled)
            .collect()
    }
}

/// Opaque handle representing a registered CUDA or D3D11 input resource owned by an [`NvencSession`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct NvencResourceId(pub(crate) u64);

/// Opaque token identifying one in-flight frame submitted via [`NvencSession::submit_frame`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NvencSubmitToken {
    pub(crate) id: u64,
    pub(crate) slot_idx: usize,
    pub(crate) resource: NvencResourceId,
    pub(crate) timestamp_us: u64,
}

impl NvencSubmitToken {
    /// Returns the output bitstream/event slot index (`0..OUTPUT_SLOT_COUNT`) used by this submission.
    pub const fn slot_idx(&self) -> usize {
        self.slot_idx
    }

    /// Returns the registered input resource associated with this submission.
    pub const fn resource(&self) -> NvencResourceId {
        self.resource
    }

    /// Returns the microsecond presentation timestamp submitted with this frame.
    pub const fn timestamp_us(&self) -> u64 {
        self.timestamp_us
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn av1_opt_in_parser_accepts_expected_truthy_tokens_only() {
        for truthy in ["1", "true", "TRUE", "True", "yes", " YES "] {
            assert!(parse_opt_in_flag(truthy), "expected truthy for {truthy:?}");
        }
        for falsy in ["", "0", "false", "no", "on", "2"] {
            assert!(!parse_opt_in_flag(falsy), "expected falsy for {falsy:?}");
        }
    }

    #[test]
    fn publishable_codecs_gates_av1_behind_opt_in() {
        let caps = NvencCapabilities {
            supported_codecs: vec![VideoCodec::H264, VideoCodec::Av1],
            async_encode_support: true,
            dyn_bitrate_change: true,
            cbr_supported: true,
            min_width: 64,
            max_width: 4096,
            min_height: 64,
            max_height: 4096,
        };
        assert!(caps.supports_codec(VideoCodec::H264));
        assert!(caps.supports_codec(VideoCodec::Av1));
        assert_eq!(
            caps.publishable_codecs_with_av1_opt_in(false),
            vec![VideoCodec::H264]
        );
        assert_eq!(
            caps.publishable_codecs_with_av1_opt_in(true),
            vec![VideoCodec::H264, VideoCodec::Av1]
        );
    }
}

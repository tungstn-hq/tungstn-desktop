//! Windows hardware video encoder dispatch (`NvencD3D11Encoder` + asynchronous Media Foundation
//! hardware MFT).
//!
//! Existing AMD/Intel/fallback Media Foundation MFT behavior stays intact inside `MfEncoder`.
//! `TUNGSTN_WINDOWS_ENCODER=auto|nvenc|mf` provides a diagnostic backend override.

use crate::WindowsVideoError;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tungstn_media::{
    VideoCodec, VideoResolution,
    codec::{EncoderConfig, MAX_PENDING_ENCODER_FRAMES},
};

/// H.264 Media Foundation VBV window in milliseconds (matches NVENC low-latency CBR).
const MF_H264_VBV_WINDOW_MS: u128 = 150;

/// AV1 Media Foundation VBV window in milliseconds (matches Linux VA-API AV1 RX 9070 XT).
const MF_AV1_VBV_WINDOW_MS: u128 = 250;

/// Natural periodic keyframe backstop interval in seconds (prevents 2/s GOP=30 keyframe storms).
const MF_KEYFRAME_BACKSTOP_SECONDS: u32 = 30;

/// Maximum buffered `METransformNeedInput` credits tracked by `MfEncoder`.
const MAX_MF_INPUT_CREDITS: u32 = 8;

/// 4 pre-allocated NV12 D3D11 ring surfaces for `MfEncoder`: up to 2 in-flight in the MFT
/// (`inputs < MAX_PENDING_ENCODER_FRAMES`, where `MAX_PENDING_ENCODER_FRAMES == 3`) + 1 pinned
/// `retained_slot` for static-desktop PLI keyframe recovery + 1 free write slot for concurrent
/// D3D11 video-processor / tone-map conversion.
pub(crate) const MF_RING_SLOTS: usize = 4;

const _: () = assert!(MF_RING_SLOTS > MAX_PENDING_ENCODER_FRAMES);

/// Submission plan for re-encoding the pinned `retained_slot` on static-desktop PLI recovery.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RetainedSlotPlan {
    /// `retained_slot` is idle (`!is_in_use`): re-submit directly with zero GPU copy.
    Direct(usize),
    /// `retained_slot` is still retained by a deferred-release MFT after output completion
    /// (for example, NVIDIA's H.264 MFT holding the last submitted `IMFSample` until the next
    /// `ProcessInput`): copy its immutable NV12 surface into disjoint idle slot `dst`.
    CopyToFree { src: usize, dst: usize },
}

/// Policy decision for `ICodecAPI::IsSupported(&CODECAPI_AVEncMPVDefaultBPictureCount)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DefaultBPictureSupport {
    /// `S_OK`: property is supported and `SetValue(0_u32)` must return `S_OK`.
    MustSetZero,
    /// `E_NOTIMPL`: property is not implemented by this MFT; skip `SetValue` and defensively
    /// verify `GetValue` does not report a positive count.
    AllowIfNotPositive,
    /// Any other HRESULT (including `S_FALSE` or COM/device errors): fail closed.
    Reject,
}

/// Classifies an `ICodecAPI::IsSupported` HRESULT for `CODECAPI_AVEncMPVDefaultBPictureCount`.
pub(crate) const fn classify_default_b_picture_support(hresult: i32) -> DefaultBPictureSupport {
    const HR_S_OK: i32 = 0;
    const HR_E_NOTIMPL: i32 = 0x8000_4001_u32 as i32;
    match hresult {
        HR_S_OK => DefaultBPictureSupport::MustSetZero,
        HR_E_NOTIMPL => DefaultBPictureSupport::AllowIfNotPositive,
        _ => DefaultBPictureSupport::Reject,
    }
}

/// Pure-Rust slot-ownership tracker for the 4-slot Media Foundation NV12 ring.
///
/// Per-slot `in_use` flags are shared with `InputReleased` and cleared strictly when the MFT
/// invokes or drops the tracked sample callback — never on `ProcessOutput` or timeout.
pub(crate) struct MfSlotTracker {
    in_use: [Arc<AtomicBool>; MF_RING_SLOTS],
    retained_slot: Option<usize>,
    staged_slot: Option<usize>,
}

impl MfSlotTracker {
    pub(crate) fn new() -> Self {
        Self {
            in_use: std::array::from_fn(|_| Arc::new(AtomicBool::new(false))),
            retained_slot: None,
            staged_slot: None,
        }
    }

    pub(crate) fn slot_in_use_flag(&self, slot_idx: usize) -> Option<Arc<AtomicBool>> {
        self.in_use.get(slot_idx).map(Arc::clone)
    }

    pub(crate) fn is_in_use(&self, slot_idx: usize) -> bool {
        self.in_use
            .get(slot_idx)
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    }

    /// Finds the first ring slot that is not `in_use` by the MFT, not pinned as `retained_slot`,
    /// and not currently holding a `staged_slot` handoff frame.
    pub(crate) fn find_free_write_slot(&self) -> Option<usize> {
        self.in_use.iter().enumerate().find_map(|(idx, in_use)| {
            (!in_use.load(Ordering::Acquire)
                && self.retained_slot != Some(idx)
                && self.staged_slot != Some(idx))
            .then_some(idx)
        })
    }

    /// Returns `true` when staging a frame has a guaranteed write slot — either a fresh free slot
    /// is available now or superseding the current `staged_slot` will immediately free one.
    pub(crate) fn has_write_slot_for_stage(&self) -> bool {
        self.staged_slot.is_some() || self.find_free_write_slot().is_some()
    }

    pub(crate) fn retained_slot(&self) -> Option<usize> {
        self.retained_slot
    }

    pub(crate) fn has_retained(&self) -> bool {
        self.retained_slot.is_some()
    }

    pub(crate) fn set_retained(&mut self, slot_idx: usize) {
        debug_assert!(slot_idx < self.in_use.len());
        self.retained_slot = Some(slot_idx);
    }

    pub(crate) fn clear_retained(&mut self) {
        self.retained_slot = None;
    }

    pub(crate) fn staged_slot(&self) -> Option<usize> {
        self.staged_slot
    }

    pub(crate) fn set_staged(&mut self, slot_idx: usize) {
        debug_assert!(slot_idx < self.in_use.len());
        debug_assert!(!self.is_in_use(slot_idx));
        debug_assert_ne!(self.retained_slot, Some(slot_idx));
        debug_assert!(self.staged_slot.is_none());
        self.staged_slot = Some(slot_idx);
    }

    pub(crate) fn take_staged(&mut self) -> Option<usize> {
        self.staged_slot.take()
    }

    pub(crate) fn clear_staged(&mut self) -> bool {
        self.staged_slot.take().is_some()
    }

    /// Plans static-desktop PLI keyframe recovery from the pinned `retained_slot`, returning
    /// `None` when a fresher `staged_slot` handoff frame is pending, no retained frame exists,
    /// or the retained slot is busy while the MFT is still actively encoding (`!mft_idle`).
    pub(crate) fn plan_retained_submission(&self, mft_idle: bool) -> Option<RetainedSlotPlan> {
        if self.staged_slot.is_some() {
            return None;
        }
        let src = self.retained_slot?;
        if !self.is_in_use(src) {
            return Some(RetainedSlotPlan::Direct(src));
        }
        if !mft_idle {
            return None;
        }
        let dst = self.find_free_write_slot()?;
        debug_assert_ne!(src, dst);
        Some(RetainedSlotPlan::CopyToFree { src, dst })
    }
}

/// Computed CBR rate-control parameters for a Media Foundation hardware encoder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MfRateControlValues {
    pub encoder_bps: u64,
    pub mean_bitrate: u32,
    pub buffer_size_bytes: u32,
}

/// Computes Media Foundation CBR bitrate and VBV buffer size with 5% streaming headroom,
/// cadence-scaled per-frame CBR budget, and a codec-matched VBV window with a 2-real-frame floor.
pub(crate) fn compute_mf_rate_control(
    codec: VideoCodec,
    bitrate_bps: u64,
    active_fps_millihertz: u32,
    configured_fps_millihertz: u32,
) -> Result<MfRateControlValues, WindowsVideoError> {
    if !EncoderConfig::valid_rate(bitrate_bps, active_fps_millihertz)
        || !EncoderConfig::valid_rate(bitrate_bps, configured_fps_millihertz)
    {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    let encoder_bps = bitrate_bps.saturating_sub(bitrate_bps.div_ceil(20)).max(1);
    let mean_bitrate = ((u128::from(encoder_bps) * u128::from(configured_fps_millihertz))
        / u128::from(active_fps_millihertz))
    .clamp(1, u128::from(u32::MAX)) as u32;
    let vbv_ms = match codec {
        VideoCodec::Av1 => MF_AV1_VBV_WINDOW_MS,
        _ => MF_H264_VBV_WINDOW_MS,
    };
    let real_frame_bytes =
        ((u128::from(encoder_bps) * 1_000) / (8 * u128::from(active_fps_millihertz))).max(1);
    let vbv_window_bytes = (u128::from(encoder_bps) * vbv_ms) / 8_000;
    let buffer_size_bytes = vbv_window_bytes
        .max(real_frame_bytes.saturating_mul(2))
        .clamp(1, u128::from(u32::MAX)) as u32;
    Ok(MfRateControlValues {
        encoder_bps,
        mean_bitrate,
        buffer_size_bytes,
    })
}

/// Computes the Media Foundation GOP length in frames for a 30-second periodic keyframe backstop.
pub(crate) const fn mf_gop_size_frames(configured_fps_millihertz: u32) -> u32 {
    let frames = configured_fps_millihertz
        .div_ceil(1_000)
        .saturating_mul(MF_KEYFRAME_BACKSTOP_SECONDS);
    if frames < 30 {
        30
    } else if frames > 10_000 {
        10_000
    } else {
        frames
    }
}

/// Selects `CODECAPI_AVEncCommonQualityVsSpeed` (0 = fastest, 100 = highest quality) by codec,
/// resolution, and pixel rate so high-throughput streams hit real-time 4K60 budgets.
pub(crate) const fn mf_quality_vs_speed(
    codec: VideoCodec,
    resolution: VideoResolution,
    fps_millihertz: u32,
) -> u32 {
    let pixels = resolution.width() as u64 * resolution.height() as u64;
    let pixel_rate_mhz = pixels as u128 * fps_millihertz as u128;
    let high_pixel_rate = pixels > 3_840 * 2_160
        || (pixels >= 7_500_000 && fps_millihertz >= 50_000)
        || pixel_rate_mhz >= 400_000_000_000;
    let av1_above_1080p60 =
        matches!(codec, VideoCodec::Av1) && (pixels > 1_920 * 1_080 || fps_millihertz > 60_000);
    if high_pixel_rate || av1_above_1080p60 {
        0
    } else if pixels > 2_560 * 1_440 || fps_millihertz > 60_000 {
        25
    } else if matches!(codec, VideoCodec::Av1) {
        33
    } else {
        50
    }
}

/// Requests `CODECAPI_AVEncVideoMaxNumRefFrame = 1` on speed-first tiers
/// (`mf_quality_vs_speed == 0`) to minimize hardware motion-estimation time and give 4K60 AV1
/// additional real-time headroom.
pub(crate) const fn mf_max_num_ref_frames(
    codec: VideoCodec,
    resolution: VideoResolution,
    fps_millihertz: u32,
) -> Option<u32> {
    if mf_quality_vs_speed(codec, resolution, fps_millihertz) == 0 {
        Some(1)
    } else {
        None
    }
}

/// Clamps `requested` into `[min, max]` and snaps it to the nearest valid `min + k * delta` step
/// within `[min, max]` without arithmetic overflow.
pub(crate) fn clamp_stepped_u32(requested: u32, min: u32, max: u32, delta: u32) -> u32 {
    if max < min {
        return requested;
    }
    let clamped = requested.clamp(min, max);
    if delta <= 1 {
        return clamped;
    }
    let min_u64 = u64::from(min);
    let max_u64 = u64::from(max);
    let offset = u64::from(clamped - min);
    let step = u64::from(delta);
    let lower = (offset / step) * step;
    let upper = lower.saturating_add(step);
    let chosen = if min_u64 + upper <= max_u64 && upper - offset < offset - lower {
        upper
    } else {
        lower
    };
    (min_u64 + chosen) as u32
}

/// Diagnostic backend selector controlled by `TUNGSTN_WINDOWS_ENCODER`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsEncoderPreference {
    /// Prefer native NVIDIA NVENC when available and live-probed healthy, falling back to Media
    /// Foundation MFT.
    Auto,
    /// Require native NVIDIA NVENC (fail instead of falling back to Media Foundation).
    Nvenc,
    /// Force Media Foundation hardware MFT (skip NVENC completely).
    MediaFoundation,
}

/// Reads `TUNGSTN_WINDOWS_ENCODER` (`auto`, `nvenc`, or `mf`).
#[cfg(target_os = "windows")]
pub(crate) fn windows_encoder_preference() -> WindowsEncoderPreference {
    let raw = std::env::var("TUNGSTN_WINDOWS_ENCODER").ok();
    parse_windows_encoder_preference(raw.as_deref())
}

pub(crate) fn parse_windows_encoder_preference(raw: Option<&str>) -> WindowsEncoderPreference {
    let Some(value) = raw.map(str::trim).filter(|text| !text.is_empty()) else {
        return WindowsEncoderPreference::Auto;
    };
    match value.to_ascii_lowercase().as_str() {
        "auto" => WindowsEncoderPreference::Auto,
        "nvenc" => WindowsEncoderPreference::Nvenc,
        "mf" | "mediafoundation" | "media_foundation" => WindowsEncoderPreference::MediaFoundation,
        other => {
            tracing::warn!(
                value = other,
                "unrecognized TUNGSTN_WINDOWS_ENCODER value; defaulting to auto"
            );
            WindowsEncoderPreference::Auto
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) use imp::{Encoder, hardware_encoders_for, subtype};

#[cfg(target_os = "windows")]
mod imp {
    #![allow(
        unsafe_code,
        reason = "audited Media Foundation COM ownership and buffer boundary"
    )]

    use super::{
        DefaultBPictureSupport, MAX_MF_INPUT_CREDITS, MF_RING_SLOTS, MfSlotTracker,
        RetainedSlotPlan, clamp_stepped_u32, classify_default_b_picture_support,
        compute_mf_rate_control, mf_gop_size_frames, mf_max_num_ref_frames, mf_quality_vs_speed,
    };
    use crate::{
        WindowsVideoError,
        bitstream::H264,
        capture::Win32Event,
        display_color::DisplayColorMode,
        gpu::{CachedNv12OutputView, Converter, Gpu},
        nvenc::NvencD3D11Encoder,
    };
    use std::{
        cell::{Cell, RefCell},
        collections::HashMap,
        mem::ManuallyDrop,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        time::{Duration, Instant},
    };
    use tungstn_media::{
        CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp, ScreenShareSource,
        ScreenShareStageTiming, VideoCodec,
        av1::Av1Samples,
        codec::{EncoderConfig, EncoderOutput, EncoderSession, MAX_PENDING_ENCODER_FRAMES},
    };
    use windows::{
        Win32::{
            Foundation::{E_NOTIMPL, HANDLE, S_OK},
            Graphics::{
                Direct3D11::{ID3D11DeviceContext, ID3D11Query, ID3D11Texture2D},
                Dxgi::Common::DXGI_FORMAT_NV12,
            },
            Media::MediaFoundation::*,
            System::{
                Com::CoTaskMemFree,
                Threading::WaitForSingleObject,
                Variant::{VARIANT, VT_I4, VT_UI4},
            },
        },
        core::{GUID, Interface, PWSTR, Ref, implement},
    };

    /// Thin dispatcher over native D3D11 NVENC and the asynchronous Media Foundation hardware MFT.
    pub(crate) enum Encoder {
        Nvenc(Box<NvencD3D11Encoder>),
        MediaFoundation(Box<MfEncoder>),
    }

    impl Encoder {
        pub(crate) fn new_nvenc(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
        ) -> Result<Self, WindowsVideoError> {
            NvencD3D11Encoder::new(gpu, config, output)
                .map(|encoder| Self::Nvenc(Box::new(encoder)))
        }

        pub(crate) fn new_mf(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
        ) -> Result<Self, WindowsVideoError> {
            MfEncoder::new(gpu, config, output)
                .map(|encoder| Self::MediaFoundation(Box::new(encoder)))
        }

        pub(crate) fn attach_converter_views(
            &self,
            gpu: &Gpu,
            converter: &Converter,
        ) -> Result<(), WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => nvenc.attach_converter_views(gpu, converter),
                Self::MediaFoundation(mf) => mf.attach_converter_views(gpu, converter),
            }
        }

        pub(crate) fn can_admit(&self) -> bool {
            match self {
                Self::Nvenc(nvenc) => nvenc.can_admit(),
                Self::MediaFoundation(mf) => mf.can_admit(),
            }
        }

        pub(crate) fn can_stage(&self) -> bool {
            match self {
                Self::Nvenc(_) => false,
                Self::MediaFoundation(mf) => mf.can_stage(),
            }
        }

        pub(crate) fn can_flush_staged(&self) -> bool {
            match self {
                Self::Nvenc(_) => false,
                Self::MediaFoundation(mf) => mf.can_flush_staged(),
            }
        }

        pub(crate) fn has_staged(&self) -> bool {
            match self {
                Self::Nvenc(_) => false,
                Self::MediaFoundation(mf) => mf.has_staged(),
            }
        }

        pub(crate) fn staged_pts(&self) -> Option<u64> {
            match self {
                Self::Nvenc(_) => None,
                Self::MediaFoundation(mf) => mf.staged_pts(),
            }
        }

        pub(crate) fn stage_slot(
            &self,
            slot_idx: usize,
            pts_us: u64,
        ) -> Result<(), WindowsVideoError> {
            match self {
                Self::Nvenc(_) => Err(WindowsVideoError::InvalidConfiguration),
                Self::MediaFoundation(mf) => mf.stage_slot(slot_idx, pts_us),
            }
        }

        pub(crate) fn clear_staged(&self) -> bool {
            match self {
                Self::Nvenc(_) => false,
                Self::MediaFoundation(mf) => mf.clear_staged(),
            }
        }

        pub(crate) fn flush_staged(
            &self,
            force_keyframe: bool,
        ) -> Result<Option<u64>, WindowsVideoError> {
            match self {
                Self::Nvenc(_) => Ok(None),
                Self::MediaFoundation(mf) => mf.flush_staged(force_keyframe),
            }
        }

        pub(crate) fn poll(&self) -> Result<(), WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => nvenc.poll(),
                Self::MediaFoundation(mf) => mf.poll(),
            }
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "zero-copy capture frame conversion directly into a pre-allocated encoder NV12 ring slot"
        )]
        pub(crate) fn convert_into_free_slot(
            &self,
            gpu: &Gpu,
            converter: &mut Converter,
            input: &ID3D11Texture2D,
            source: ScreenShareSource,
            mode: DisplayColorMode,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<Option<usize>, WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => nvenc.convert_into_free_slot(
                    gpu,
                    converter,
                    input,
                    source,
                    mode,
                    completion_query,
                ),
                Self::MediaFoundation(mf) => {
                    mf.convert_into_free_slot(gpu, converter, input, source, mode, completion_query)
                }
            }
        }

        pub(crate) fn convert_sdr_into_free_slot(
            &self,
            gpu: &Gpu,
            converter: &Converter,
            input: &ID3D11Texture2D,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<Option<usize>, WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => {
                    nvenc.convert_sdr_into_free_slot(gpu, converter, input, completion_query)
                }
                Self::MediaFoundation(mf) => {
                    mf.convert_sdr_into_free_slot(gpu, converter, input, completion_query)
                }
            }
        }

        pub(crate) fn submit_slot(
            &self,
            slot_idx: usize,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => nvenc.submit_slot(slot_idx, timestamp_us, force_keyframe),
                Self::MediaFoundation(mf) => mf.submit_slot(slot_idx, timestamp_us, force_keyframe),
            }
        }

        pub(crate) fn encode_retained_keyframe(
            &self,
            timestamp_us: u64,
        ) -> Result<bool, WindowsVideoError> {
            match self {
                Self::Nvenc(nvenc) => nvenc.encode_retained_keyframe(timestamp_us),
                Self::MediaFoundation(mf) => mf.encode_retained_keyframe(timestamp_us),
            }
        }

        pub(crate) fn clear_retained(&self) {
            match self {
                Self::Nvenc(nvenc) => nvenc.clear_retained(),
                Self::MediaFoundation(mf) => mf.clear_retained(),
            }
        }

        pub(crate) fn has_retained(&self) -> bool {
            match self {
                Self::Nvenc(nvenc) => nvenc.has_retained(),
                Self::MediaFoundation(mf) => mf.has_retained(),
            }
        }

        pub(crate) fn has_pending(&self) -> bool {
            match self {
                Self::Nvenc(nvenc) => nvenc.has_pending(),
                Self::MediaFoundation(mf) => mf.has_pending(),
            }
        }

        pub(crate) fn wakeup_event(&self) -> Option<HANDLE> {
            match self {
                Self::Nvenc(nvenc) => nvenc.oldest_async_event(),
                Self::MediaFoundation(mf) => mf.wakeup_event(),
            }
        }

        pub(crate) fn is_async_event_driven(&self) -> bool {
            match self {
                Self::Nvenc(nvenc) => nvenc.is_async_enabled(),
                Self::MediaFoundation(mf) => mf.is_async_event_driven(),
            }
        }

        pub(crate) fn mark_poisoned(&self) {
            if let Self::Nvenc(nvenc) = self {
                nvenc.mark_poisoned();
            }
        }
    }

    impl EncoderSession for Encoder {
        type Frame = ID3D11Texture2D;
        type Error = WindowsVideoError;

        fn config(&self) -> EncoderConfig {
            match self {
                Self::Nvenc(nvenc) => nvenc.config(),
                Self::MediaFoundation(mf) => mf.config(),
            }
        }

        fn implementation_id(&self) -> &str {
            match self {
                Self::Nvenc(nvenc) => nvenc.implementation_id(),
                Self::MediaFoundation(mf) => mf.implementation_id(),
            }
        }

        fn set_rate(&mut self, bitrate_bps: u64, fps_millihertz: u32) -> Result<(), Self::Error> {
            match self {
                Self::Nvenc(nvenc) => nvenc.set_rate(bitrate_bps, fps_millihertz),
                Self::MediaFoundation(mf) => mf.set_rate(bitrate_bps, fps_millihertz),
            }
        }

        fn encode(
            &mut self,
            frame: &ID3D11Texture2D,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, Self::Error> {
            match self {
                Self::Nvenc(nvenc) => nvenc.encode(frame, timestamp_us, force_keyframe),
                Self::MediaFoundation(mf) => mf.encode(frame, timestamp_us, force_keyframe),
            }
        }

        fn complete(&self) -> Result<(), Self::Error> {
            match self {
                Self::Nvenc(nvenc) => nvenc.complete(),
                Self::MediaFoundation(mf) => mf.complete(),
            }
        }

        fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
            match self {
                Self::Nvenc(nvenc) => nvenc.timings(),
                Self::MediaFoundation(mf) => mf.timings(),
            }
        }
    }

    /// One pre-allocated NV12 D3D11 surface in the 4-slot Media Foundation ring.
    ///
    /// Field declaration order ensures `output_view` drops before its target `texture`.
    struct MfRingSlot {
        output_view: Option<CachedNv12OutputView>,
        texture: ID3D11Texture2D,
        /// Set `true` before `ProcessInput`, cleared `false` ONLY by `InputReleased`
        /// (`IMFAsyncCallback::Invoke` or `Drop`). Never cleared on `ProcessOutput` or timeout.
        in_use: Arc<AtomicBool>,
    }

    #[derive(Clone, Copy, Debug)]
    struct StagedFrame {
        slot_idx: usize,
        pts_us: u64,
        staged_at: Instant,
    }

    /// Mutable single-thread Media Foundation encoder state (boxed inside `MfEncoder` to keep
    /// stack/enum footprint compact).
    struct MfState {
        ring: Vec<MfRingSlot>,
        slots: MfSlotTracker,
        config: EncoderConfig,
        input_credits: u32,
        has_received_credit: bool,
        staged: Option<StagedFrame>,
        pending: HashMap<i64, Instant>,
        last_output: Option<i64>,
        bitstream: H264,
        av1: Av1Samples,
        epoch: u32,
    }

    impl MfState {
        fn find_free_write_slot(&self) -> Option<usize> {
            self.slots.find_free_write_slot()
        }
    }

    /// Wrapper allowing an MTA-agile `IMFAsyncResult` COM pointer to hand off from Media
    /// Foundation's multithreaded callback queue onto the capture thread for `EndGetEvent`.
    struct SendAsyncResult(IMFAsyncResult);

    // SAFETY: Windows Runtime / Media Foundation runs under RO_INIT_MULTITHREADED (MTA), so
    // IMFAsyncResult COM interface pointers are apartment-agile across MTA threads.
    unsafe impl Send for SendAsyncResult {}

    struct MfEventSlot {
        closed: bool,
        result: Option<SendAsyncResult>,
    }

    struct MfEventState {
        slot: Mutex<MfEventSlot>,
        signal: Arc<Win32Event>,
    }

    /// Lightweight `IMFAsyncCallback` registered with `IMFMediaEventGenerator::BeginGetEvent`.
    ///
    /// Holds ZERO COM pointer to the MFT (`punkState = None` in `BeginGetEvent`), preventing any
    /// COM refcount cycle. Stashes the `IMFAsyncResult` and signals the Win32 auto-reset event so
    /// `EndGetEvent` and `ProcessOutput` run strictly on the capture thread.
    #[implement(IMFAsyncCallback)]
    struct MfEventCallback {
        state: Arc<MfEventState>,
    }

    impl IMFAsyncCallback_Impl for MfEventCallback_Impl {
        fn GetParameters(
            &self,
            pdwflags: *mut u32,
            pdwqueue: *mut u32,
        ) -> windows::core::Result<()> {
            // SAFETY: Media Foundation supplies valid non-null out pointers per
            // `IMFAsyncCallback::GetParameters`; guard defensively against null pointers.
            unsafe {
                if !pdwflags.is_null() {
                    *pdwflags = MFASYNC_FAST_IO_PROCESSING_CALLBACK;
                }
                if !pdwqueue.is_null() {
                    *pdwqueue = MFASYNC_CALLBACK_QUEUE_MULTITHREADED;
                }
            }
            Ok(())
        }

        fn Invoke(&self, pasyncresult: Ref<'_, IMFAsyncResult>) -> windows::core::Result<()> {
            let (dropped_prev, should_signal) = {
                let mut slot = self
                    .state
                    .slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if slot.closed {
                    (None, false)
                } else if let Some(result) = pasyncresult.cloned() {
                    let prev = slot.result.replace(SendAsyncResult(result));
                    (prev, true)
                } else {
                    (None, false)
                }
            };
            drop(dropped_prev);
            if should_signal {
                self.state.signal.signal();
            }
            Ok(())
        }
    }

    struct MfEventPump {
        callback: IMFAsyncCallback,
        state: Arc<MfEventState>,
        armed: Cell<bool>,
    }

    const _: () = assert!(S_OK.0 == 0 && E_NOTIMPL.0 == 0x8000_4001_u32 as i32);

    /// Asynchronous hardware Media Foundation MFT encoder with a 4-slot pre-allocated NV12 ring
    /// and capture-thread-only `BeginGetEvent`/`EndGetEvent` wakeup pump. MF owns accepted input
    /// samples; output is bounded by the shared `EncoderOutput` contract. No synchronous/software
    /// transforms are enumerated.
    ///
    /// Field declaration order is load-bearing: MFT COM interfaces and `event_pump` drop BEFORE
    /// `state` (ring NV12 textures and cached output views), BEFORE `_manager`, and BEFORE
    /// `context`.
    pub(crate) struct MfEncoder {
        transform: IMFTransform,
        activation: IMFActivate,
        events: IMFMediaEventGenerator,
        controls: ICodecAPI,
        event_pump: Option<MfEventPump>,
        state: RefCell<Box<MfState>>,
        _manager: IMFDXGIDeviceManager,
        context: ID3D11DeviceContext,
        configured_fps_millihertz: u32,
        id: String,
        inputs: Arc<AtomicU64>,
        pub output: Arc<EncoderOutput<WindowsVideoError>>,
    }

    pub(crate) fn subtype(codec: VideoCodec) -> Result<GUID, WindowsVideoError> {
        match codec {
            VideoCodec::H264 => Ok(MFVideoFormat_H264),
            VideoCodec::Av1 => Ok(MFVideoFormat_AV1),
            _ => Err(WindowsVideoError::EncoderUnavailable),
        }
    }

    pub(crate) fn hardware_encoders_for(
        subtype: GUID,
    ) -> Result<Vec<IMFActivate>, WindowsVideoError> {
        let output = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: subtype,
        };
        let mut raw = std::ptr::null_mut();
        let mut count = 0;
        // SAFETY: runtime initialized by caller, bounded COM allocation is taken and freed below.
        unsafe {
            MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                None,
                Some(&output),
                &mut raw,
                &mut count,
            )?;
        }
        if raw.is_null() {
            return Ok(Vec::new());
        }
        // SAFETY: MFTEnumEx returned count valid Option<IMFActivate> entries. Take each ref
        // exactly once before freeing the COM array (which itself does not Release entries).
        let result = unsafe { std::slice::from_raw_parts_mut(raw, count as usize) }
            .iter_mut()
            .filter_map(Option::take)
            .collect();
        // SAFETY: allocator specified by MFTEnumEx.
        unsafe {
            CoTaskMemFree(Some(raw.cast()));
        }
        Ok(result)
    }

    impl MfEncoder {
        pub(crate) fn new(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
        ) -> Result<Self, WindowsVideoError> {
            if !config.is_valid() {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let mut failure = WindowsVideoError::EncoderUnavailable;
            for activation in hardware_encoders_for(subtype(config.codec)?)? {
                match Self::open(gpu, config, output.clone(), activation.clone()) {
                    Ok(encoder) => return Ok(encoder),
                    Err(error) => {
                        tracing::debug!(
                            codec = ?config.codec,
                            luid = %gpu.luid,
                            error = %error,
                            "hardware Media Foundation encoder candidate failed; trying next activation"
                        );
                        failure = error;
                        // SAFETY: shutdown the failed instance before trying another hardware MFT.
                        unsafe {
                            let _ = activation.ShutdownObject();
                        }
                    }
                }
            }
            Err(failure)
        }

        fn open(
            gpu: &Gpu,
            config: EncoderConfig,
            output: Arc<EncoderOutput<WindowsVideoError>>,
            activation: IMFActivate,
        ) -> Result<Self, WindowsVideoError> {
            let rate = compute_mf_rate_control(
                config.codec,
                config.bitrate_bps,
                config.fps_millihertz,
                config.fps_millihertz,
            )?;
            let gop_requested = mf_gop_size_frames(config.fps_millihertz);
            let qvs_requested =
                mf_quality_vs_speed(config.codec, config.resolution, config.fps_millihertz);

            // SAFETY: valid hardware activation; all returned interfaces are owned COM references.
            let transform: IMFTransform = unsafe { activation.ActivateObject()? };
            // SAFETY: attributes belong to transform; unlock asynchronous input/output explicitly.
            unsafe {
                let attributes = transform.GetAttributes()?;
                if attributes.GetUINT32(&MF_TRANSFORM_ASYNC)? != 1
                    || attributes.GetUINT32(&MF_SA_D3D11_AWARE)? != 1
                {
                    return Err(WindowsVideoError::EncoderUnavailable);
                }
                attributes.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
                attributes.SetUINT32(&MF_LOW_LATENCY, 1)?;
            }
            let events: IMFMediaEventGenerator = transform.cast()?;
            let controls: ICodecAPI = transform.cast()?;
            let (mut token, mut manager) = (0, None);
            // SAFETY: out pointers and owned D3D device, manager lives as long as encoder.
            unsafe {
                MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
            }
            let manager = manager.ok_or(WindowsVideoError::EncoderUnavailable)?;
            // SAFETY: MF is given a COM manager with multithread-protected device.
            unsafe {
                manager.ResetDevice(&gpu.device, token)?;
                transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)?;
                let encoded = media_type(config, subtype(config.codec)?)?;
                encoded.SetUINT32(&MF_MT_AVG_BITRATE, rate.mean_bitrate)?;
                encoded.SetUINT32(
                    &MF_MT_MPEG2_PROFILE,
                    if config.codec == VideoCodec::H264 {
                        eAVEncH264VProfile_ConstrainedBase.0 as u32
                    } else {
                        eAVEncAV1VProfile_Main_420_8.0 as u32
                    },
                )?;
                transform.SetOutputType(0, &encoded, 0)?;
            }
            // Configure controls after the output type and before the input type. The AMD MFT
            // resets CBR during SetOutputType and resets its internal cadence when these
            // controls follow SetInputType, despite reporting the requested media-type FPS in
            // both cases.
            set(
                &controls,
                &CODECAPI_AVEncCommonRateControlMode,
                VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32),
            )?;
            set(&controls, &CODECAPI_AVLowLatencyMode, VARIANT::from(true))?;
            let b_pictures_control = configure_zero_b_pictures(&controls)?;
            let mean_bitrate = set_u32_clamped(
                &controls,
                &CODECAPI_AVEncCommonMeanBitRate,
                rate.mean_bitrate,
            )?;
            let buffer_size_bytes = set_u32_clamped(
                &controls,
                &CODECAPI_AVEncCommonBufferSize,
                rate.buffer_size_bytes,
            )?;
            let gop_applied = try_set_optional_u32(
                &controls,
                "AVEncMPVGOPSize",
                &CODECAPI_AVEncMPVGOPSize,
                gop_requested,
            );
            let qvs_applied = try_set_optional_u32(
                &controls,
                "AVEncCommonQualityVsSpeed",
                &CODECAPI_AVEncCommonQualityVsSpeed,
                qvs_requested,
            );
            let max_ref_requested =
                mf_max_num_ref_frames(config.codec, config.resolution, config.fps_millihertz);
            let max_ref_applied = max_ref_requested.and_then(|requested| {
                try_set_optional_u32(
                    &controls,
                    "AVEncVideoMaxNumRefFrame",
                    &CODECAPI_AVEncVideoMaxNumRefFrame,
                    requested,
                )
            });
            // SAFETY: input media type and stream start messages on configured owned transform.
            unsafe {
                transform.SetInputType(0, &media_type(config, MFVideoFormat_NV12)?, 0)?;
                if transform.GetOutputStreamInfo(0)?.dwFlags
                    & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32
                    == 0
                {
                    return Err(WindowsVideoError::EncoderUnavailable);
                }
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
            }
            let gop_readback = read_optional_u32(&controls, &CODECAPI_AVEncMPVGOPSize);
            let qvs_readback = read_optional_u32(&controls, &CODECAPI_AVEncCommonQualityVsSpeed);
            let max_ref_readback = read_optional_u32(&controls, &CODECAPI_AVEncVideoMaxNumRefFrame);
            // Pre-allocate the 4-slot NV12 ring before arming BeginGetEvent so any allocation
            // failure exits before an async callback can fire.
            let slots = MfSlotTracker::new();
            let mut ring = Vec::with_capacity(MF_RING_SLOTS);
            for slot_idx in 0..MF_RING_SLOTS {
                let texture = gpu.texture(config.resolution, DXGI_FORMAT_NV12)?;
                let in_use = slots
                    .slot_in_use_flag(slot_idx)
                    .ok_or(WindowsVideoError::InvalidConfiguration)?;
                ring.push(MfRingSlot {
                    output_view: None,
                    texture,
                    in_use,
                });
            }
            let mut name = PWSTR::null();
            let mut length = 0;
            // SAFETY: MF allocates a string; bounded copy followed by matching free.
            let id = unsafe {
                activation.GetAllocatedString(
                    &MFT_FRIENDLY_NAME_Attribute,
                    &mut name,
                    &mut length,
                )?;
                let friendly = String::from_utf16_lossy(std::slice::from_raw_parts(
                    name.0,
                    length.min(180) as usize,
                ));
                CoTaskMemFree(Some(name.0.cast()));
                let codec = if config.codec == VideoCodec::H264 {
                    "h264"
                } else {
                    "av1"
                };
                format!("mf-{codec}:{}:{friendly}", gpu.luid)
            };
            // Arm capture-thread-only BeginGetEvent/EndGetEvent pump as the final fallible step.
            // Falls back cleanly to non-blocking GetEvent polling if an MFT returns E_NOTIMPL.
            let pump_signal = Arc::new(Win32Event::new()?);
            let pump_state = Arc::new(MfEventState {
                slot: Mutex::new(MfEventSlot {
                    closed: false,
                    result: None,
                }),
                signal: pump_signal,
            });
            let callback: IMFAsyncCallback = MfEventCallback {
                state: pump_state.clone(),
            }
            .into();
            // SAFETY: `callback` holds zero COM reference to the MFT (`punkState = None`), and
            // `MfEncoder::drop` closes `pump_state` before `ShutdownObject()`.
            let event_pump = match unsafe { events.BeginGetEvent(&callback, None) } {
                Ok(()) => Some(MfEventPump {
                    callback,
                    state: pump_state,
                    armed: Cell::new(true),
                }),
                Err(error) if error.code() == E_NOTIMPL => {
                    tracing::debug!(
                        id = %id,
                        "hardware MFT returned E_NOTIMPL from BeginGetEvent; falling back to non-blocking GetEvent polling"
                    );
                    None
                }
                Err(error) => return Err(error.into()),
            };
            tracing::info!(
                id = %id,
                codec = ?config.codec,
                width = config.resolution.width(),
                height = config.resolution.height(),
                fps_millihertz = config.fps_millihertz,
                encoder_bps = rate.encoder_bps,
                mean_bitrate,
                buffer_size_bytes,
                b_pictures_control,
                gop_requested,
                gop_applied = ?gop_applied,
                gop_readback = ?gop_readback,
                qvs_requested,
                qvs_applied = ?qvs_applied,
                qvs_readback = ?qvs_readback,
                max_ref_requested = ?max_ref_requested,
                max_ref_applied = ?max_ref_applied,
                max_ref_readback = ?max_ref_readback,
                ring_slots = MF_RING_SLOTS,
                async_event_pump = event_pump.is_some(),
                "opened Media Foundation hardware encoder"
            );
            Ok(Self {
                transform,
                activation,
                events,
                controls,
                event_pump,
                state: RefCell::new(Box::new(MfState {
                    ring,
                    slots,
                    config,
                    input_credits: 0,
                    has_received_credit: false,
                    staged: None,
                    pending: HashMap::new(),
                    last_output: None,
                    bitstream: H264::default(),
                    av1: Av1Samples::default(),
                    epoch: 0,
                })),
                _manager: manager,
                context: gpu.context.clone(),
                configured_fps_millihertz: config.fps_millihertz,
                id,
                inputs: Arc::default(),
                output,
            })
        }

        /// Pre-creates cached `ID3D11VideoProcessorOutputView` state for every NV12 ring slot so
        /// the capture loop performs zero per-frame output view allocations.
        pub(crate) fn attach_converter_views(
            &self,
            gpu: &Gpu,
            converter: &Converter,
        ) -> Result<(), WindowsVideoError> {
            let mut state = self.state.borrow_mut();
            for slot in &mut state.ring {
                slot.output_view = Some(converter.create_nv12_output_view(gpu, &slot.texture)?);
            }
            Ok(())
        }

        pub(crate) fn can_admit(&self) -> bool {
            let state = self.state.borrow();
            state.input_credits > 0
                && self.inputs.load(Ordering::Acquire) < MAX_PENDING_ENCODER_FRAMES as u64
                && self.output.can_admit()
                && state.find_free_write_slot().is_some()
        }

        pub(crate) fn can_stage(&self) -> bool {
            let state = self.state.borrow();
            state.has_received_credit
                && state.input_credits == 0
                && self.inputs.load(Ordering::Acquire) < MAX_PENDING_ENCODER_FRAMES as u64
                && self.output.can_admit()
                && state.slots.has_write_slot_for_stage()
        }

        pub(crate) fn can_flush_staged(&self) -> bool {
            let state = self.state.borrow();
            state.staged.is_some()
                && state.input_credits > 0
                && self.inputs.load(Ordering::Acquire) < MAX_PENDING_ENCODER_FRAMES as u64
                && self.output.can_admit()
        }

        pub(crate) fn has_staged(&self) -> bool {
            let state = self.state.borrow();
            debug_assert_eq!(
                state.slots.staged_slot(),
                state.staged.map(|staged| staged.slot_idx)
            );
            state.slots.staged_slot().is_some()
        }

        pub(crate) fn staged_pts(&self) -> Option<u64> {
            self.state.borrow().staged.map(|staged| staged.pts_us)
        }

        /// Stages a converted NV12 ring slot for immediate handoff once the next
        /// `METransformNeedInput` credit arrives.
        pub(crate) fn stage_slot(
            &self,
            slot_idx: usize,
            pts_us: u64,
        ) -> Result<(), WindowsVideoError> {
            let mut state = self.state.borrow_mut();
            if slot_idx >= state.ring.len()
                || state.ring[slot_idx].in_use.load(Ordering::Acquire)
                || state.slots.retained_slot() == Some(slot_idx)
                || state.staged.is_some()
                || state.slots.staged_slot().is_some()
            {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let timestamp = pts_us
                .checked_mul(10)
                .and_then(|v| i64::try_from(v).ok())
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            if state.last_output.is_some_and(|last| timestamp <= last)
                || state
                    .pending
                    .keys()
                    .any(|&pending_ts| timestamp <= pending_ts)
            {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            state.slots.set_staged(slot_idx);
            state.staged = Some(StagedFrame {
                slot_idx,
                pts_us,
                staged_at: Instant::now(),
            });
            Ok(())
        }

        /// Clears any staged handoff frame, returning `true` iff one was present.
        pub(crate) fn clear_staged(&self) -> bool {
            let mut state = self.state.borrow_mut();
            let had_staged = state.staged.take().is_some();
            let tracker_had_staged = state.slots.clear_staged();
            debug_assert_eq!(had_staged, tracker_had_staged);
            had_staged
        }

        /// Atomically flushes the staged handoff frame into `ProcessInput` under a single
        /// `RefCell::borrow_mut()`, returning its original source `pts_us` when submitted.
        pub(crate) fn flush_staged(
            &self,
            force_keyframe: bool,
        ) -> Result<Option<u64>, WindowsVideoError> {
            let mut state = self.state.borrow_mut();
            if state.staged.is_none()
                || state.input_credits == 0
                || self.inputs.load(Ordering::Acquire) >= MAX_PENDING_ENCODER_FRAMES as u64
                || !self.output.can_admit()
            {
                return Ok(None);
            }
            let staged = state
                .staged
                .take()
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            let taken_slot = state.slots.take_staged();
            debug_assert_eq!(taken_slot, Some(staged.slot_idx));
            if self.submit_slot_locked(
                &mut state,
                staged.slot_idx,
                staged.pts_us,
                force_keyframe,
            )? {
                Ok(Some(staged.pts_us))
            } else {
                Ok(None)
            }
        }

        pub(crate) fn has_pending(&self) -> bool {
            !self.state.borrow().pending.is_empty()
        }

        pub(crate) fn has_retained(&self) -> bool {
            self.state.borrow().slots.has_retained()
        }

        pub(crate) fn clear_retained(&self) {
            self.state.borrow_mut().slots.clear_retained();
        }

        pub(crate) fn wakeup_event(&self) -> Option<HANDLE> {
            self.event_pump
                .as_ref()
                .map(|pump| pump.state.signal.handle())
        }

        pub(crate) fn is_async_event_driven(&self) -> bool {
            self.event_pump.is_some()
        }

        /// Converts `input` directly into a free pre-allocated NV12 ring slot via
        /// [`Converter::convert_into_nv12_async`] (`Flush()` only, zero `gpu.wait()`).
        ///
        /// Returns `Ok(None)` when `input` has a stale pre-`Recreate` DXGI format; returns
        /// `Ok(Some(slot_idx))` ready for [`Self::submit_slot`].
        #[allow(
            clippy::too_many_arguments,
            reason = "zero-copy capture frame conversion directly into a pre-allocated MF NV12 ring slot"
        )]
        pub(crate) fn convert_into_free_slot(
            &self,
            gpu: &Gpu,
            converter: &mut Converter,
            input: &ID3D11Texture2D,
            source: ScreenShareSource,
            mode: DisplayColorMode,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<Option<usize>, WindowsVideoError> {
            let mut state = self.state.borrow_mut();
            let slot_idx = state
                .find_free_write_slot()
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            let slot = &mut state.ring[slot_idx];
            if slot.output_view.is_none() {
                slot.output_view = Some(converter.create_nv12_output_view(gpu, &slot.texture)?);
            }
            let cached_view = slot
                .output_view
                .as_mut()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let converted = converter.convert_into_nv12_async(
                gpu,
                input,
                source,
                mode,
                &slot.texture,
                cached_view,
                completion_query,
            )?;
            if converted {
                Ok(Some(slot_idx))
            } else {
                Ok(None)
            }
        }

        /// Converts an SDR BGRA8 `input` texture directly into a free pre-allocated NV12 ring slot
        /// via [`Converter::convert_sdr_into_nv12_async`] (`Flush()` only, zero `gpu.wait()`).
        ///
        /// Returns `Ok(None)` when `input` is not `DXGI_FORMAT_B8G8R8A8_UNORM`; returns
        /// `Ok(Some(slot_idx))` ready for [`Self::submit_slot`].
        pub(crate) fn convert_sdr_into_free_slot(
            &self,
            gpu: &Gpu,
            converter: &Converter,
            input: &ID3D11Texture2D,
            completion_query: Option<&ID3D11Query>,
        ) -> Result<Option<usize>, WindowsVideoError> {
            let mut state = self.state.borrow_mut();
            let slot_idx = state
                .find_free_write_slot()
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            let slot = &mut state.ring[slot_idx];
            if slot.output_view.is_none() {
                slot.output_view = Some(converter.create_nv12_output_view(gpu, &slot.texture)?);
            }
            let cached_view = slot
                .output_view
                .as_ref()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let converted =
                converter.convert_sdr_into_nv12_async(gpu, input, cached_view, completion_query)?;
            if converted {
                Ok(Some(slot_idx))
            } else {
                Ok(None)
            }
        }

        /// Submits an already-populated NV12 ring slot (`0..MF_RING_SLOTS`) to the MFT.
        pub(crate) fn submit_slot(
            &self,
            slot_idx: usize,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, WindowsVideoError> {
            let mut state = self.state.borrow_mut();
            self.submit_slot_locked(&mut state, slot_idx, timestamp_us, force_keyframe)
        }

        fn submit_slot_locked(
            &self,
            state: &mut MfState,
            slot_idx: usize,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, WindowsVideoError> {
            if state.input_credits == 0
                || self.inputs.load(Ordering::Acquire) >= MAX_PENDING_ENCODER_FRAMES as u64
                || !self.output.can_admit()
            {
                return Ok(false);
            }
            if slot_idx >= state.ring.len()
                || state.ring[slot_idx].in_use.load(Ordering::Acquire)
                || state.slots.staged_slot() == Some(slot_idx)
            {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let timestamp = timestamp_us
                .checked_mul(10)
                .and_then(|v| i64::try_from(v).ok())
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            if state.pending.contains_key(&timestamp) {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            if force_keyframe {
                set(
                    &self.controls,
                    &CODECAPI_AVEncVideoForceKeyFrame,
                    VARIANT::from(1_u32),
                )?;
            }
            let texture = state.ring[slot_idx].texture.clone();
            let slot_in_use = state.ring[slot_idx].in_use.clone();
            let wake_event = self
                .event_pump
                .as_ref()
                .map(|pump| pump.state.signal.clone());
            let sample_duration = 10_000_000_000_i64 / i64::from(state.config.fps_millihertz);
            // SAFETY: `texture` is an owned pre-allocated NV12 ring texture. `slot_in_use` is
            // acquired via `compare_exchange(false, true)` and `self.inputs` is incremented
            // immediately before constructing `InputReleased`, so any failure in `SetAllocator`,
            // `AddBuffer`, `SetSampleTime`, `SetSampleDuration`, or `ProcessInput` drops
            // `released` and automatically rolls back both flags. Once accepted by `ProcessInput`,
            // `slot_in_use` stays `true` until MF invokes or drops `InputReleased`.
            unsafe {
                let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, &texture, 0, false)?;
                let tracked = MFCreateTrackedSample()?;
                let sample: IMFSample = tracked.cast()?;
                if slot_in_use
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_err()
                {
                    return Err(WindowsVideoError::InvalidConfiguration);
                }
                self.inputs.fetch_add(1, Ordering::AcqRel);
                let released: IMFAsyncCallback = InputReleased {
                    slots: self.inputs.clone(),
                    slot_in_use: Some(slot_in_use),
                    wake_event,
                    released: AtomicBool::new(false),
                }
                .into();
                tracked.SetAllocator(&released, None)?;
                sample.AddBuffer(&buffer)?;
                sample.SetSampleTime(timestamp)?;
                sample.SetSampleDuration(sample_duration)?;
                self.transform.ProcessInput(0, &sample, 0)?;
            }
            state.pending.insert(timestamp, Instant::now());
            state.input_credits -= 1;
            state.slots.set_retained(slot_idx);
            self.output.stats.pending.fetch_add(1, Ordering::AcqRel);
            self.output.stats.submitted.fetch_add(1, Ordering::Relaxed);
            Ok(true)
        }

        /// Re-encodes the pinned `retained_slot` as a keyframe for static-desktop PLI recovery.
        ///
        /// Uses zero-copy direct re-submission when the MFT has already released `retained_slot`,
        /// and falls back to a same-device VRAM-to-VRAM `CopyResource` into a disjoint idle ring
        /// slot when a deferred-release MFT (such as NVIDIA's H.264 MFT) retains its COM
        /// reference to the previous completed `IMFSample` until the next `ProcessInput`.
        pub(crate) fn encode_retained_keyframe(
            &self,
            timestamp_us: u64,
        ) -> Result<bool, WindowsVideoError> {
            self.poll()?;
            let mut state = self.state.borrow_mut();
            if state.input_credits == 0
                || self.inputs.load(Ordering::Acquire) >= MAX_PENDING_ENCODER_FRAMES as u64
                || !self.output.can_admit()
            {
                return Ok(false);
            }
            let Some(plan) = state
                .slots
                .plan_retained_submission(state.pending.is_empty())
            else {
                return Ok(false);
            };
            let timestamp = timestamp_us
                .checked_mul(10)
                .and_then(|v| i64::try_from(v).ok())
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            if state.last_output.is_some_and(|last| timestamp <= last)
                || state
                    .pending
                    .keys()
                    .any(|&pending_ts| timestamp <= pending_ts)
            {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let target_slot = match plan {
                RetainedSlotPlan::Direct(idx) => idx,
                RetainedSlotPlan::CopyToFree { src, dst } => {
                    // SAFETY: `src` and `dst` are distinct pre-allocated NV12 textures of
                    // identical dimensions on the same multithread-protected D3D11 device shared
                    // via `IMFDXGIDeviceManager`. `state.pending.is_empty()` guarantees the MFT
                    // has finished encoding `src`, `src` is read-only/immutable, and `dst` is
                    // idle (`!in_use`). `Flush()` ensures the copy is visible before
                    // `ProcessInput`.
                    unsafe {
                        self.context
                            .CopyResource(&state.ring[dst].texture, &state.ring[src].texture);
                        self.context.Flush();
                    }
                    dst
                }
            };
            self.submit_slot_locked(&mut state, target_slot, timestamp_us, true)
        }

        pub(crate) fn poll(&self) -> Result<(), WindowsVideoError> {
            {
                let state = self.state.borrow();
                if state
                    .pending
                    .values()
                    .any(|since| since.elapsed() > Duration::from_secs(2))
                    || state
                        .staged
                        .is_some_and(|staged| staged.staged_at.elapsed() > Duration::from_secs(2))
                {
                    return Err(WindowsVideoError::Timeout);
                }
            }
            if let Some(pump) = &self.event_pump {
                // Bound per-turn work so cancellation and controls remain responsive under load.
                for _ in 0..16 {
                    let pending = pump
                        .state
                        .slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .result
                        .take();
                    let Some(pending) = pending else {
                        break;
                    };
                    pump.armed.set(false);
                    // SAFETY: `EndGetEvent` runs strictly on the capture thread owning `self.events`.
                    let event = unsafe { self.events.EndGetEvent(&pending.0)? };
                    drop(pending);
                    self.handle_media_event(&event)?;
                    if !pump.armed.get() {
                        // SAFETY: re-arm single outstanding `BeginGetEvent` on the capture thread.
                        unsafe {
                            self.events.BeginGetEvent(&pump.callback, None)?;
                        }
                        pump.armed.set(true);
                    }
                }
                let has_more = pump
                    .state
                    .slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .result
                    .is_some();
                if has_more {
                    pump.state.signal.signal();
                }
                return Ok(());
            }

            // Fallback path for hardware MFTs returning E_NOTIMPL from BeginGetEvent.
            for _ in 0..16 {
                // SAFETY: nonblocking event read on owned asynchronous transform.
                let event = match unsafe { self.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                    Ok(event) => event,
                    Err(error) if error.code() == MF_E_NO_EVENTS_AVAILABLE => return Ok(()),
                    Err(error) => return Err(error.into()),
                };
                self.handle_media_event(&event)?;
            }
            Ok(())
        }

        fn handle_media_event(&self, event: &IMFMediaEvent) -> Result<(), WindowsVideoError> {
            // SAFETY: owned event, including its embedded asynchronous error status.
            let kind = unsafe {
                event.GetStatus()?.ok()?;
                event.GetType()?
            };
            if kind == METransformNeedInput.0 as u32 {
                let mut state = self.state.borrow_mut();
                state.has_received_credit = true;
                state.input_credits = state
                    .input_credits
                    .saturating_add(1)
                    .min(MAX_MF_INPUT_CREDITS);
            } else if kind == METransformHaveOutput.0 as u32 {
                self.receive()?;
            }
            Ok(())
        }

        fn receive(&self) -> Result<(), WindowsVideoError> {
            let mut record = MFT_OUTPUT_DATA_BUFFER::default();
            let mut status = 0;
            // SAFETY: hardware transform provides the sample; output COM references are taken even
            // on failure. They cannot be left inside ManuallyDrop fields.
            let result = unsafe {
                self.transform
                    .ProcessOutput(0, std::slice::from_mut(&mut record), &mut status)
            };
            // SAFETY: fields initialized to None and assigned only by ProcessOutput; take once.
            let sample = unsafe { ManuallyDrop::take(&mut record.pSample) };
            // SAFETY: matching ownership for the output event collection.
            unsafe {
                ManuallyDrop::drop(&mut record.pEvents);
            }
            result?;
            let sample = sample.ok_or(WindowsVideoError::EncoderUnavailable)?;
            // SAFETY: valid encoded sample. MF timestamps are 100 ns, not microseconds.
            let timestamp = unsafe { sample.GetSampleTime()? };
            let unit = {
                let mut state = self.state.borrow_mut();
                if state.pending.remove(&timestamp).is_none()
                    || state.last_output.is_some_and(|last| timestamp <= last)
                {
                    return Err(WindowsVideoError::Platform(
                        "encoder reordered or changed timestamps".into(),
                    ));
                }
                self.output.stats.pending.fetch_sub(1, Ordering::AcqRel);
                state.last_output = Some(timestamp);
                let bytes = sample_bytes(&sample)?;
                let codec = state.config.codec;
                let resolution = state.config.resolution;
                let (bytes, kind) = if codec == VideoCodec::H264 {
                    let normalized = state.bitstream.normalize(&bytes)?;
                    state.epoch = state.bitstream.configuration_epoch();
                    normalized
                } else {
                    // SAFETY: the sample attribute is only a hint; the shared AV1 parser verifies
                    // the actual sequence, displayed frame type, dimensions and single-layer
                    // contract.
                    let keyframe = unsafe {
                        sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0
                    };
                    let (bytes, changed) = state
                        .av1
                        .access_unit(&bytes, None, keyframe, resolution)
                        .map_err(|error| WindowsVideoError::Platform(error.to_string()))?;
                    if changed {
                        state.epoch = state
                            .epoch
                            .checked_add(1)
                            .ok_or(WindowsVideoError::InvalidConfiguration)?;
                    }
                    (
                        bytes,
                        if keyframe {
                            EncodedFrameType::Key
                        } else {
                            EncodedFrameType::Delta
                        },
                    )
                };
                if bytes.len() > 8 * 1024 * 1024 {
                    return Err(WindowsVideoError::InvalidConfiguration);
                }
                EncodedAccessUnit::new(
                    codec,
                    bytes,
                    MediaTimestamp::from_micros(timestamp as u64 / 10),
                    kind,
                    resolution,
                    CodecConfigEpoch::new(state.epoch),
                )
                .map_err(|_| WindowsVideoError::InvalidConfiguration)?
            };
            self.output.deliver(unit);
            Ok(())
        }
    }

    impl EncoderSession for MfEncoder {
        type Frame = ID3D11Texture2D;
        type Error = WindowsVideoError;

        fn config(&self) -> EncoderConfig {
            self.state.borrow().config
        }

        fn implementation_id(&self) -> &str {
            &self.id
        }

        fn set_rate(&mut self, bitrate_bps: u64, fps_millihertz: u32) -> Result<(), Self::Error> {
            let codec = self.state.borrow().config.codec;
            // MFT cadence stays negotiated to avoid a stream reset. Scale its per-frame bit
            // budget when source admission changes FPS, retaining the requested bits/second.
            let rate = compute_mf_rate_control(
                codec,
                bitrate_bps,
                fps_millihertz,
                self.configured_fps_millihertz,
            )?;
            set_u32_clamped(
                &self.controls,
                &CODECAPI_AVEncCommonMeanBitRate,
                rate.mean_bitrate,
            )?;
            set_u32_clamped(
                &self.controls,
                &CODECAPI_AVEncCommonBufferSize,
                rate.buffer_size_bytes,
            )?;
            // Cadence belongs to source admission and per-sample timestamps/durations.
            // AVEncVideoOutputFrameRate requests internal frame-rate conversion and is
            // not part of the hardware H.264 MFT contract (AMD returns E_NOTIMPL).
            // Keep the negotiated maximum cadence; never ask the codec to duplicate/drop
            // frames. Dynamic bitrate still goes through the required hardware control.
            let mut state = self.state.borrow_mut();
            state.config.bitrate_bps = bitrate_bps;
            state.config.fps_millihertz = fps_millihertz;
            Ok(())
        }

        fn encode(
            &mut self,
            frame: &ID3D11Texture2D,
            timestamp_us: u64,
            force_keyframe: bool,
        ) -> Result<bool, Self::Error> {
            self.poll()?;
            let mut state = self.state.borrow_mut();
            if state.input_credits == 0
                || self.inputs.load(Ordering::Acquire) >= MAX_PENDING_ENCODER_FRAMES as u64
                || !self.output.can_admit()
            {
                return Ok(false);
            }
            let timestamp = timestamp_us
                .checked_mul(10)
                .and_then(|v| i64::try_from(v).ok())
                .ok_or(WindowsVideoError::InvalidConfiguration)?;
            if state.pending.contains_key(&timestamp) {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            if force_keyframe {
                set(
                    &self.controls,
                    &CODECAPI_AVEncVideoForceKeyFrame,
                    VARIANT::from(1_u32),
                )?;
            }
            let wake_event = self
                .event_pump
                .as_ref()
                .map(|pump| pump.state.signal.clone());
            let sample_duration = 10_000_000_000_i64 / i64::from(state.config.fps_millihertz);
            // SAFETY: sample buffer retains the caller's native texture (`slot_in_use: None`).
            // Neither a timeout nor output backpressure recycles it while the MFT retains a sample.
            unsafe {
                let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, frame, 0, false)?;
                let tracked = MFCreateTrackedSample()?;
                let sample: IMFSample = tracked.cast()?;
                self.inputs.fetch_add(1, Ordering::AcqRel);
                let released: IMFAsyncCallback = InputReleased {
                    slots: self.inputs.clone(),
                    slot_in_use: None,
                    wake_event,
                    released: AtomicBool::new(false),
                }
                .into();
                tracked.SetAllocator(&released, None)?;
                sample.AddBuffer(&buffer)?;
                sample.SetSampleTime(timestamp)?;
                sample.SetSampleDuration(sample_duration)?;
                self.transform.ProcessInput(0, &sample, 0)?;
            }
            state.pending.insert(timestamp, Instant::now());
            state.input_credits -= 1;
            self.output.stats.pending.fetch_add(1, Ordering::AcqRel);
            self.output.stats.submitted.fetch_add(1, Ordering::Relaxed);
            Ok(true)
        }

        fn complete(&self) -> Result<(), Self::Error> {
            // A completion barrier is nonterminal. The low-latency probe requires output
            // without EOS/drain; keep the session reusable for subsequent rate/key requests.
            let deadline = Instant::now() + Duration::from_secs(2);
            while !self.state.borrow().pending.is_empty() {
                self.poll()?;
                if self.state.borrow().pending.is_empty() {
                    break;
                }
                let now = Instant::now();
                if now >= deadline {
                    return Err(WindowsVideoError::Timeout);
                }
                if let Some(handle) = self.wakeup_event() {
                    let remaining_ms = deadline
                        .saturating_duration_since(now)
                        .as_millis()
                        .clamp(1, 10) as u32;
                    // SAFETY: `handle` is owned by `self.event_pump`'s live `Arc<Win32Event>`
                    // for the duration of this bounded wait.
                    unsafe {
                        let _ = WaitForSingleObject(handle, remaining_ms);
                    }
                } else {
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
            Ok(())
        }

        fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
            Default::default()
        }
    }

    // The input budget follows actual sample release, independently of output arrival.
    // A broken MFT retaining samples cannot make the worker allocate unbounded textures or
    // overwrite a ring slot before the MFT releases it.
    #[implement(IMFAsyncCallback)]
    struct InputReleased {
        slots: Arc<AtomicU64>,
        slot_in_use: Option<Arc<AtomicBool>>,
        wake_event: Option<Arc<Win32Event>>,
        released: AtomicBool,
    }

    impl InputReleased {
        fn release(&self) {
            if !self.released.swap(true, Ordering::AcqRel) {
                // Strict memory-ordering invariant: release the ring slot flag BEFORE
                // decrementing the global pending-input counter and BEFORE signaling wakeup.
                if let Some(in_use) = &self.slot_in_use {
                    in_use.store(false, Ordering::Release);
                }
                self.slots.fetch_sub(1, Ordering::AcqRel);
                if let Some(event) = &self.wake_event {
                    event.signal();
                }
            }
        }
    }

    impl Drop for InputReleased {
        fn drop(&mut self) {
            self.release();
        }
    }

    impl IMFAsyncCallback_Impl for InputReleased_Impl {
        fn GetParameters(&self, _: *mut u32, _: *mut u32) -> windows::core::Result<()> {
            Err(E_NOTIMPL.into())
        }
        fn Invoke(&self, _: Ref<'_, IMFAsyncResult>) -> windows::core::Result<()> {
            self.release();
            Ok(())
        }
    }

    impl Drop for MfEncoder {
        fn drop(&mut self) {
            // Close the event-pump barrier and drop any queued IMFAsyncResult BEFORE shutting
            // down the MFT so late callbacks observe `closed == true` and no COM result outlives
            // shutdown.
            if let Some(pump) = &self.event_pump {
                let stale = {
                    let mut slot = pump
                        .state
                        .slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    slot.closed = true;
                    slot.result.take()
                };
                drop(stale);
            }
            // SAFETY: explicitly shuts down the asynchronous MFT before releasing ring textures
            // and the DXGI device manager.
            unsafe {
                let _ = self.activation.ShutdownObject();
            }
            if let Some(pump) = &self.event_pump {
                let trailing = pump
                    .state
                    .slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .result
                    .take();
                drop(trailing);
            }
        }
    }

    pub(super) fn variant_to_u32(value: &VARIANT) -> Option<u32> {
        let vt = value.vt();
        // SAFETY: reads the VARIANT union field matching the verified `vt` discriminant.
        unsafe {
            if vt == VT_UI4 {
                Some(value.Anonymous.Anonymous.Anonymous.ulVal)
            } else if vt == VT_I4 {
                u32::try_from(value.Anonymous.Anonymous.Anonymous.lVal).ok()
            } else {
                None
            }
        }
    }

    fn query_clamped_u32(api: &ICodecAPI, property: &GUID, requested: u32) -> u32 {
        let mut min_v = VARIANT::default();
        let mut max_v = VARIANT::default();
        let mut delta_v = VARIANT::default();
        // SAFETY: `min_v`, `max_v`, and `delta_v` are initialized `VT_EMPTY` VARIANTs passed as
        // COM out-parameters; `VARIANT::drop` invokes `VariantClear` on every exit path.
        let hr = unsafe {
            (Interface::vtable(api).GetParameterRange)(
                api.as_raw(),
                property,
                &mut min_v,
                &mut max_v,
                &mut delta_v,
            )
        };
        if hr != S_OK {
            return requested;
        }
        let (Some(min), Some(max)) = (variant_to_u32(&min_v), variant_to_u32(&max_v)) else {
            return requested;
        };
        // AMD hardware MFTs return a degenerate `min == max` range for `QualityVsSpeed`
        // (e.g. `[100, 100]` on `AMDav1Encoder`, `[50, 50]` on `AMDh264Encoder`) reflecting
        // their current default even though `SetValue` accepts the full `[0, 100]` range.
        // Ignore degenerate or invalid (`min >= max`) ranges so `0` (fastest) is not inverted
        // into `100` (slowest).
        if min >= max {
            return requested;
        }
        let delta = if delta_v.is_empty() {
            0
        } else {
            variant_to_u32(&delta_v).unwrap_or(0)
        };
        clamp_stepped_u32(requested, min, max, delta)
    }

    fn configure_zero_b_pictures(api: &ICodecAPI) -> Result<&'static str, WindowsVideoError> {
        // SAFETY: synchronous `ICodecAPI::IsSupported` check on valid owned COM interface.
        let support = unsafe {
            (Interface::vtable(api).IsSupported)(
                api.as_raw(),
                &CODECAPI_AVEncMPVDefaultBPictureCount,
            )
        };
        match classify_default_b_picture_support(support.0) {
            DefaultBPictureSupport::MustSetZero => {
                let value = VARIANT::from(0_u32);
                // SAFETY: `value` owns its `VT_UI4` payload across synchronous `SetValue`.
                let result = unsafe {
                    (Interface::vtable(api).SetValue)(
                        api.as_raw(),
                        &CODECAPI_AVEncMPVDefaultBPictureCount,
                        &value,
                    )
                };
                if result != S_OK {
                    return Err(WindowsVideoError::Platform(format!(
                        "encoder property {CODECAPI_AVEncMPVDefaultBPictureCount:?}: {result:?}"
                    )));
                }
                Ok("set_zero")
            }
            DefaultBPictureSupport::AllowIfNotPositive => {
                if let Some(count) = read_optional_u32(api, &CODECAPI_AVEncMPVDefaultBPictureCount)
                    && count > 0
                {
                    return Err(WindowsVideoError::Platform(format!(
                        "encoder reported non-zero default B-picture count ({count}) despite E_NOTIMPL"
                    )));
                }
                Ok("not_implemented")
            }
            DefaultBPictureSupport::Reject => Err(WindowsVideoError::Platform(format!(
                "unsupported encoder property {CODECAPI_AVEncMPVDefaultBPictureCount:?}: {support:?}"
            ))),
        }
    }

    fn set(api: &ICodecAPI, property: &GUID, value: VARIANT) -> Result<(), WindowsVideoError> {
        // SAFETY: VARIANT owns its payload and remains live across synchronous property access.
        unsafe {
            // Preserve S_FALSE: the generated Result<()> wrapper also treats "read-only" as
            // success. Only S_OK proves support and an accepted write for required controls.
            let support = (Interface::vtable(api).IsSupported)(api.as_raw(), property);
            if support != S_OK {
                return Err(WindowsVideoError::Platform(format!(
                    "unsupported encoder property {property:?}: {support:?}"
                )));
            }
            let result = (Interface::vtable(api).SetValue)(api.as_raw(), property, &value);
            if result != S_OK {
                return Err(WindowsVideoError::Platform(format!(
                    "encoder property {property:?}: {result:?}"
                )));
            }
        }
        Ok(())
    }

    fn set_u32_clamped(
        api: &ICodecAPI,
        property: &GUID,
        requested: u32,
    ) -> Result<u32, WindowsVideoError> {
        // SAFETY: synchronous `ICodecAPI::IsSupported` check on valid COM interface.
        let support = unsafe { (Interface::vtable(api).IsSupported)(api.as_raw(), property) };
        if support != S_OK {
            return Err(WindowsVideoError::Platform(format!(
                "unsupported encoder property {property:?}: {support:?}"
            )));
        }
        let applied = query_clamped_u32(api, property, requested);
        let value = VARIANT::from(applied);
        // SAFETY: `value` owns its `VT_UI4` payload and remains live across synchronous `SetValue`.
        let result = unsafe { (Interface::vtable(api).SetValue)(api.as_raw(), property, &value) };
        if result != S_OK {
            return Err(WindowsVideoError::Platform(format!(
                "encoder property {property:?}: {result:?}"
            )));
        }
        Ok(applied)
    }

    fn try_set_optional_u32(
        api: &ICodecAPI,
        name: &'static str,
        property: &GUID,
        requested: u32,
    ) -> Option<u32> {
        // SAFETY: synchronous `ICodecAPI::IsSupported` check on valid COM interface.
        let supported = unsafe { (Interface::vtable(api).IsSupported)(api.as_raw(), property) };
        if supported != S_OK {
            tracing::debug!(
                property = name,
                hresult = ?supported,
                requested,
                "optional Media Foundation encoder property not supported"
            );
            return None;
        }
        // SAFETY: synchronous `ICodecAPI::IsModifiable` check on valid COM interface.
        let modifiable = unsafe { (Interface::vtable(api).IsModifiable)(api.as_raw(), property) };
        // AMD and NVIDIA hardware MFTs return `E_NOTIMPL` from `IsModifiable` even for writable
        // controls. Still respect `S_FALSE` (explicitly read-only) and other failing HRESULTs.
        if modifiable != S_OK && modifiable != E_NOTIMPL {
            tracing::debug!(
                property = name,
                hresult = ?modifiable,
                requested,
                "optional Media Foundation encoder property not modifiable"
            );
            return None;
        }
        let applied = query_clamped_u32(api, property, requested);
        let value = VARIANT::from(applied);
        // SAFETY: `value` owns its `VT_UI4` payload and remains live across synchronous `SetValue`.
        let result = unsafe { (Interface::vtable(api).SetValue)(api.as_raw(), property, &value) };
        if result == S_OK {
            Some(applied)
        } else {
            tracing::warn!(
                property = name,
                hresult = ?result,
                requested,
                applied,
                "failed to apply optional Media Foundation encoder property"
            );
            None
        }
    }

    fn read_optional_u32(api: &ICodecAPI, property: &GUID) -> Option<u32> {
        let mut value = VARIANT::default();
        // SAFETY: `value` is an initialized `VT_EMPTY` VARIANT passed as a COM out-parameter;
        // `VARIANT::drop` invokes `VariantClear` on every exit path.
        let hr = unsafe { (Interface::vtable(api).GetValue)(api.as_raw(), property, &mut value) };
        if hr != S_OK {
            return None;
        }
        variant_to_u32(&value)
    }

    fn media_type(config: EncoderConfig, subtype: GUID) -> Result<IMFMediaType, WindowsVideoError> {
        // SAFETY: attributes are exact MF integer/rational layouts and owned by the new type.
        unsafe {
            let media = MFCreateMediaType()?;
            media.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            media.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
            media.SetUINT64(
                &MF_MT_FRAME_SIZE,
                (u64::from(config.resolution.width()) << 32)
                    | u64::from(config.resolution.height()),
            )?;
            media.SetUINT64(&MF_MT_FRAME_RATE, {
                let requested = config.fps_millihertz;
                let (mut numerator, mut denominator) = (requested, 1000);
                while denominator != 0 {
                    (numerator, denominator) = (denominator, numerator % denominator);
                }
                (u64::from(requested / numerator) << 32) | u64::from(1000 / numerator)
            })?;
            media.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1_u64 << 32) | 1)?;
            media.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            media.SetUINT32(&MF_MT_VIDEO_PRIMARIES, 2)?; // MFVideoPrimaries_BT709
            media.SetUINT32(&MF_MT_YUV_MATRIX, 1)?; // MFVideoTransferMatrix_BT709
            media.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, 2)?; // MFNominalRange_16_235
            Ok(media)
        }
    }

    fn sample_bytes(sample: &IMFSample) -> Result<Vec<u8>, WindowsVideoError> {
        // SAFETY: owned contiguous buffer, bounded length before allocation, unlock before return.
        unsafe {
            let buffer = sample.ConvertToContiguousBuffer()?;
            let mut pointer = std::ptr::null_mut();
            let mut length = 0;
            buffer.Lock(&mut pointer, None, Some(&mut length))?;
            let result = if pointer.is_null() || length == 0 || length > 8 * 1024 * 1024 {
                Err(WindowsVideoError::InvalidConfiguration)
            } else {
                Ok(std::slice::from_raw_parts(pointer, length as usize).to_vec())
            };
            buffer.Unlock()?;
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_encoder_preference_parses_auto_nvenc_and_mf() {
        assert_eq!(
            parse_windows_encoder_preference(None),
            WindowsEncoderPreference::Auto
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("")),
            WindowsEncoderPreference::Auto
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("AUTO")),
            WindowsEncoderPreference::Auto
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("nvenc")),
            WindowsEncoderPreference::Nvenc
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("  NVENC  ")),
            WindowsEncoderPreference::Nvenc
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("mf")),
            WindowsEncoderPreference::MediaFoundation
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("MediaFoundation")),
            WindowsEncoderPreference::MediaFoundation
        );
        assert_eq!(
            parse_windows_encoder_preference(Some("unknown")),
            WindowsEncoderPreference::Auto
        );
    }

    #[test]
    fn mf_rate_control_applies_headroom_codec_vbv_cadence_scaling_and_floor() {
        assert_eq!(MAX_MF_INPUT_CREDITS, 8);

        // H.264 20 Mbps @ 60 fps: 5% headroom -> 19 Mbps, 150 ms VBV window.
        let h264_60 = compute_mf_rate_control(VideoCodec::H264, 20_000_000, 60_000, 60_000)
            .expect("valid H.264 60fps rate");
        assert_eq!(h264_60.encoder_bps, 19_000_000);
        assert_eq!(h264_60.mean_bitrate, 19_000_000);
        assert_eq!(h264_60.buffer_size_bytes, 356_250);

        // AV1 20 Mbps @ 60 fps: 5% headroom -> 19 Mbps, 250 ms VBV window.
        let av1_60 = compute_mf_rate_control(VideoCodec::Av1, 20_000_000, 60_000, 60_000)
            .expect("valid AV1 60fps rate");
        assert_eq!(av1_60.encoder_bps, 19_000_000);
        assert_eq!(av1_60.mean_bitrate, 19_000_000);
        assert_eq!(av1_60.buffer_size_bytes, 593_750);

        // Cadence scaling: active 30 fps on 60 fps configured MFT doubles mean_bitrate,
        // while buffer_size_bytes stays derived from unscaled encoder_bps.
        let av1_half = compute_mf_rate_control(VideoCodec::Av1, 20_000_000, 30_000, 60_000)
            .expect("valid AV1 cadence-scaled rate");
        assert_eq!(av1_half.encoder_bps, 19_000_000);
        assert_eq!(av1_half.mean_bitrate, 38_000_000);
        assert_eq!(av1_half.buffer_size_bytes, 593_750);

        let h264_half = compute_mf_rate_control(VideoCodec::H264, 20_000_000, 30_000, 60_000)
            .expect("valid H.264 cadence-scaled rate");
        assert_eq!(h264_half.encoder_bps, 19_000_000);
        assert_eq!(h264_half.mean_bitrate, 38_000_000);
        assert_eq!(h264_half.buffer_size_bytes, 356_250);

        // Low FPS (5 fps): 2 real frames = 400 ms > both 150 ms (H.264) and 250 ms (AV1).
        // 10 Mbps -> 9.5 Mbps encoder_bps; 1 frame @ 5fps = 237_500 B -> 2-frame floor = 475_000 B.
        let h264_5fps = compute_mf_rate_control(VideoCodec::H264, 10_000_000, 5_000, 60_000)
            .expect("valid H.264 5fps rate");
        assert_eq!(h264_5fps.encoder_bps, 9_500_000);
        assert_eq!(h264_5fps.mean_bitrate, 114_000_000);
        assert_eq!(h264_5fps.buffer_size_bytes, 475_000);

        let av1_5fps = compute_mf_rate_control(VideoCodec::Av1, 10_000_000, 5_000, 60_000)
            .expect("valid AV1 5fps rate");
        assert_eq!(av1_5fps.encoder_bps, 9_500_000);
        assert_eq!(av1_5fps.mean_bitrate, 114_000_000);
        assert_eq!(av1_5fps.buffer_size_bytes, 475_000);

        // 10 fps: 2 real frames = 200 ms -> kicks in for H.264 (150 ms) but not AV1 (250 ms).
        let h264_10fps = compute_mf_rate_control(VideoCodec::H264, 10_000_000, 10_000, 60_000)
            .expect("valid H.264 10fps rate");
        assert_eq!(h264_10fps.buffer_size_bytes, 237_500);
        let av1_10fps = compute_mf_rate_control(VideoCodec::Av1, 10_000_000, 10_000, 60_000)
            .expect("valid AV1 10fps rate");
        assert_eq!(av1_10fps.buffer_size_bytes, 296_875);

        // Tiny bitrate clamps safely to >= 1 bps / >= 2 B without underflow.
        let tiny = compute_mf_rate_control(VideoCodec::H264, 1, 60_000, 60_000)
            .expect("minimum valid bitrate");
        assert_eq!(tiny.encoder_bps, 1);
        assert_eq!(tiny.mean_bitrate, 1);
        assert_eq!(tiny.buffer_size_bytes, 2);

        // Extreme cadence scaling clamps mean_bitrate to u32::MAX without overflow.
        let extreme = compute_mf_rate_control(VideoCodec::Av1, 200_000_000, 1_000, 240_000)
            .expect("extreme valid rate");
        assert_eq!(extreme.encoder_bps, 190_000_000);
        assert_eq!(extreme.mean_bitrate, u32::MAX);
        assert_eq!(extreme.buffer_size_bytes, 47_500_000);

        // Invalid bitrate or FPS values fail closed.
        for (bitrate, active_fps, configured_fps) in [
            (0, 60_000, 60_000),
            (200_000_001, 60_000, 60_000),
            (10_000_000, 0, 60_000),
            (10_000_000, 999, 60_000),
            (10_000_000, 240_001, 60_000),
            (10_000_000, 60_000, 0),
            (10_000_000, 60_000, 999),
            (10_000_000, 60_000, 240_001),
        ] {
            assert_eq!(
                compute_mf_rate_control(VideoCodec::Av1, bitrate, active_fps, configured_fps),
                Err(WindowsVideoError::InvalidConfiguration),
                "expected InvalidConfiguration for ({bitrate}, {active_fps}, {configured_fps})"
            );
        }
    }

    #[test]
    fn mf_gop_size_frames_scales_and_clamps() {
        assert_eq!(mf_gop_size_frames(0), 30);
        assert_eq!(mf_gop_size_frames(500), 30);
        assert_eq!(mf_gop_size_frames(1_000), 30);
        assert_eq!(mf_gop_size_frames(30_000), 900);
        assert_eq!(mf_gop_size_frames(59_940), 1_800);
        assert_eq!(mf_gop_size_frames(60_000), 1_800);
        assert_eq!(mf_gop_size_frames(120_000), 3_600);
        assert_eq!(mf_gop_size_frames(240_000), 7_200);
        assert_eq!(mf_gop_size_frames(334_000), 10_000);
        assert_eq!(mf_gop_size_frames(u32::MAX), 10_000);
    }

    #[test]
    fn mf_quality_vs_speed_covers_resolutions_and_framerates() {
        let r1080 = VideoResolution::new(1920, 1080).expect("1080p");
        let r1440 = VideoResolution::new(2560, 1440).expect("1440p");
        let r4k_crop = VideoResolution::new(3840, 2088).expect("3840x2088");
        let r4k = VideoResolution::new(3840, 2160).expect("4K");
        let r5k = VideoResolution::new(5120, 2880).expect("5K");

        // 1080p60: standard tier.
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r1080, 60_000), 50);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r1080, 60_000), 33);

        // 1080p120: mid-tier H.264, speed-first AV1.
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r1080, 120_000), 25);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r1080, 120_000), 0);

        // 1440p60: standard tier H.264, speed-first AV1 (> 1080p).
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r1440, 60_000), 50);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r1440, 60_000), 0);

        // 1440p120: high pixel rate (>= 400M px/s) -> 0 for both codecs.
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r1440, 120_000), 0);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r1440, 120_000), 0);

        // 4K30: mid-tier H.264, speed-first AV1.
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r4k, 30_000), 25);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r4k, 30_000), 0);

        // 3840x2088 @ 50 and 60 fps: high pixel-rate tier -> 0 for both codecs.
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r4k_crop, 50_000), 0);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r4k_crop, 50_000), 0);
        assert_eq!(mf_quality_vs_speed(VideoCodec::H264, r4k_crop, 60_000), 0);
        assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, r4k_crop, 60_000), 0);

        // 4K59.94, 4K60, 5K30, 5K60 -> 0 for both codecs.
        for (res, fps) in [(r4k, 59_940), (r4k, 60_000), (r5k, 30_000), (r5k, 60_000)] {
            assert_eq!(mf_quality_vs_speed(VideoCodec::H264, res, fps), 0);
            assert_eq!(mf_quality_vs_speed(VideoCodec::Av1, res, fps), 0);
        }
    }

    #[test]
    fn clamp_stepped_u32_handles_bounds_steps_and_overflow() {
        // Invalid range (max < min) returns requested unchanged.
        assert_eq!(clamp_stepped_u32(42, 100, 50, 10), 42);

        // Degenerate single-point range (min == max).
        assert_eq!(clamp_stepped_u32(0, 33, 33, 0), 33);
        assert_eq!(clamp_stepped_u32(100, 33, 33, 10), 33);

        // delta == 0 and delta == 1 clamp directly without stepping.
        assert_eq!(clamp_stepped_u32(5, 10, 100, 0), 10);
        assert_eq!(clamp_stepped_u32(55, 10, 100, 0), 55);
        assert_eq!(clamp_stepped_u32(150, 10, 100, 1), 100);

        // Stepped rounding (ties snap to lower).
        assert_eq!(clamp_stepped_u32(0, 0, 100, 10), 0);
        assert_eq!(clamp_stepped_u32(4, 0, 100, 10), 0);
        assert_eq!(clamp_stepped_u32(5, 0, 100, 10), 0);
        assert_eq!(clamp_stepped_u32(6, 0, 100, 10), 10);
        assert_eq!(clamp_stepped_u32(25, 0, 100, 10), 20);
        assert_eq!(clamp_stepped_u32(26, 0, 100, 10), 30);
        assert_eq!(clamp_stepped_u32(100, 0, 100, 10), 100);

        // Non-divisible (max - min): steps are 0, 33, 66, 99.
        assert_eq!(clamp_stepped_u32(16, 0, 100, 33), 0);
        assert_eq!(clamp_stepped_u32(17, 0, 100, 33), 33);
        assert_eq!(clamp_stepped_u32(33, 0, 100, 33), 33);
        assert_eq!(clamp_stepped_u32(49, 0, 100, 33), 33);
        assert_eq!(clamp_stepped_u32(50, 0, 100, 33), 66);
        assert_eq!(clamp_stepped_u32(100, 0, 100, 33), 99);
        assert_eq!(clamp_stepped_u32(120, 0, 100, 33), 99);

        // Non-zero minimum with non-divisible span: steps 5, 15, 25.
        assert_eq!(clamp_stepped_u32(0, 5, 30, 10), 5);
        assert_eq!(clamp_stepped_u32(29, 5, 30, 10), 25);
        assert_eq!(clamp_stepped_u32(30, 5, 30, 10), 25);

        // High u32 boundaries without overflow.
        assert_eq!(
            clamp_stepped_u32(u32::MAX, u32::MAX - 5, u32::MAX, 10),
            u32::MAX - 5
        );
        assert_eq!(clamp_stepped_u32(u32::MAX, 0, u32::MAX, u32::MAX), u32::MAX);
        assert_eq!(
            clamp_stepped_u32(u32::MAX, 0, u32::MAX, 1_000_000_000),
            4_000_000_000
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn encoder_enum_and_mf_encoder_stay_compact() {
        assert!(std::mem::size_of::<imp::Encoder>() <= 32);
        assert!(std::mem::size_of::<imp::MfEncoder>() <= 512);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn variant_to_u32_extracts_vt_ui4_and_non_negative_vt_i4() {
        use windows::Win32::System::Variant::VARIANT;

        assert_eq!(imp::variant_to_u32(&VARIANT::from(0_u32)), Some(0));
        assert_eq!(imp::variant_to_u32(&VARIANT::from(1800_u32)), Some(1800));
        assert_eq!(
            imp::variant_to_u32(&VARIANT::from(u32::MAX)),
            Some(u32::MAX)
        );
        assert_eq!(imp::variant_to_u32(&VARIANT::from(0_i32)), Some(0));
        assert_eq!(imp::variant_to_u32(&VARIANT::from(100_i32)), Some(100));
        assert_eq!(imp::variant_to_u32(&VARIANT::from(-1_i32)), None);
        assert_eq!(imp::variant_to_u32(&VARIANT::default()), None);
        assert_eq!(imp::variant_to_u32(&VARIANT::from(true)), None);
        assert_eq!(imp::variant_to_u32(&VARIANT::from(42_u64)), None);
    }

    #[cfg(target_os = "windows")]
    static MF_GPU_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn default_b_picture_support_classifies_s_ok_e_notimpl_and_rejects_others() {
        assert_eq!(
            classify_default_b_picture_support(0),
            DefaultBPictureSupport::MustSetZero
        );
        assert_eq!(
            classify_default_b_picture_support(0x8000_4001_u32 as i32),
            DefaultBPictureSupport::AllowIfNotPositive
        );
        // S_FALSE, E_FAIL, E_INVALIDARG, DXGI_ERROR_DEVICE_REMOVED all fail closed.
        for rejected in [
            1_i32,
            0x8000_4005_u32 as i32,
            0x8007_0057_u32 as i32,
            0x887A_0005_u32 as i32,
        ] {
            assert_eq!(
                classify_default_b_picture_support(rejected),
                DefaultBPictureSupport::Reject,
                "expected Reject for HRESULT 0x{:08x}",
                rejected as u32
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[allow(
        unsafe_code,
        reason = "audited upload of synthetic BGRA test pixels via D3D11 UpdateSubresource"
    )]
    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_mf_av1_90_frame_gop_backstop_and_capabilities_probe() {
        let _gpu_guard = MF_GPU_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        use crate::{
            gpu::{Converter, Gpu},
            probe_encoder_capabilities,
            runtime::Runtime,
        };
        use std::{
            sync::{Arc, Mutex},
            time::{Duration, Instant},
        };
        use tungstn_media::{
            EncodedFrameType,
            codec::{EncoderOutput, EncoderSession},
            encoded_frame_channel,
        };
        use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

        struct LogCapture {
            lines: Arc<Mutex<Vec<String>>>,
        }

        struct FieldFormatter(String);

        impl tracing::field::Visit for FieldFormatter {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if !self.0.is_empty() {
                    self.0.push(' ');
                }
                self.0.push_str(&format!("{}={value:?}", field.name()));
            }
        }

        impl tracing::Subscriber for LogCapture {
            fn enabled(&self, _metadata: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {
            }
            fn event(&self, event: &tracing::Event<'_>) {
                let mut formatter = FieldFormatter(String::new());
                event.record(&mut formatter);
                self.lines
                    .lock()
                    .expect("log capture lock")
                    .push(formatter.0);
            }
            fn enter(&self, _span: &tracing::span::Id) {}
            fn exit(&self, _span: &tracing::span::Id) {}
        }

        let caps = probe_encoder_capabilities();
        assert!(
            caps.failure.is_none(),
            "probe_encoder_capabilities failed: {:?}",
            caps.failure
        );
        if !caps.detected_hardware.is_empty() {
            assert!(
                !caps.locally_usable_hardware.is_empty(),
                "expected locally usable hardware encoders: {caps:?}"
            );
        }

        let _runtime = Runtime::new().expect("MF runtime");
        let av1_mfts = hardware_encoders_for(subtype(VideoCodec::Av1).expect("av1 subtype"))
            .expect("enum av1");
        if av1_mfts.is_empty() {
            return;
        }

        let gpu = Gpu::new().expect("D3D11 GPU");
        let resolution = VideoResolution::new(640, 360).expect("640x360");
        let (sender, mut receiver) = encoded_frame_channel(8).expect("channel");
        let output = Arc::new(EncoderOutput::new(sender));

        let logs = Arc::new(Mutex::new(Vec::new()));
        let subscriber = LogCapture {
            lines: logs.clone(),
        };
        let mut encoder = tracing::subscriber::with_default(subscriber, || {
            tracing::callsite::rebuild_interest_cache();
            imp::MfEncoder::new(
                &gpu,
                EncoderConfig {
                    codec: VideoCodec::Av1,
                    resolution,
                    bitrate_bps: 4_000_000,
                    fps_millihertz: 60_000,
                },
                output,
            )
            .expect("open AV1 MfEncoder")
        });

        {
            let captured = logs.lock().expect("captured logs");
            let open_log = captured
                .iter()
                .find(|line| line.contains("opened Media Foundation hardware encoder"))
                .expect("expected open info log");
            assert!(open_log.contains("gop_requested=1800"));
            assert!(open_log.contains("qvs_requested=33"));
        }

        // Before poll() harvests METransformNeedInput, credit-gated can_admit() must be false.
        assert!(!encoder.can_admit());

        let converter = Converter::new(&gpu, resolution, resolution).expect("converter");
        let width = resolution.width();
        let height = resolution.height();
        let row_pitch = width * 4;
        let pixel_count = (width * height) as usize;
        let width_usize = width as usize;

        let mut sources = Vec::with_capacity(3);
        for variant in 0..3 {
            let pixels: Vec<u8> = (0..pixel_count)
                .flat_map(|pixel| {
                    [
                        ((pixel % width_usize) / 16 + variant * 40) as u8,
                        ((pixel / width_usize) / 2 + variant * 25) as u8,
                        (140 + variant * 30) as u8,
                        255,
                    ]
                })
                .collect();
            let tex = gpu
                .texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)
                .expect("BGRA texture");
            // SAFETY: `pixels` holds `row_pitch * height` tightly packed BGRA8 bytes covering `tex`.
            unsafe {
                gpu.context
                    .UpdateSubresource(&tex, 0, None, pixels.as_ptr().cast(), row_pitch, 0);
            }
            sources.push(tex);
        }

        let mut units = Vec::with_capacity(90);
        for index in 0_u64..90 {
            let converted = converter
                .convert(&gpu, &sources[(index as usize) % sources.len()])
                .expect("convert frame");
            let pts = 1_000_000 + index * 16_667;
            let deadline = Instant::now() + Duration::from_secs(2);
            while !encoder
                .encode(&converted, pts, index == 0)
                .expect("encode AV1 frame")
            {
                while let Ok(unit) = receiver.try_recv() {
                    units.push(unit);
                }
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for AV1 MfEncoder admission at frame {index}"
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            while let Ok(unit) = receiver.try_recv() {
                units.push(unit);
            }
        }
        encoder.complete().expect("complete 90 AV1 frames");
        while let Ok(unit) = receiver.try_recv() {
            units.push(unit);
        }

        assert_eq!(units.len(), 90, "expected all 90 AV1 frames");
        assert_eq!(units[0].frame_type(), EncodedFrameType::Key);
        let keyframe_count = units
            .iter()
            .filter(|unit| unit.frame_type() == EncodedFrameType::Key)
            .count();
        assert_eq!(
            keyframe_count, 1,
            "expected exactly 1 natural keyframe across 90 frames at 60fps (GOP=1800), got {keyframe_count}"
        );
        for (idx, unit) in units.iter().enumerate() {
            assert_eq!(
                unit.timestamp().as_micros(),
                1_000_000 + idx as u64 * 16_667
            );
        }
    }

    #[test]
    fn mf_slot_tracker_invariants_and_retained_keyframe_safety() {
        const {
            assert!(MF_RING_SLOTS == 4);
            assert!(MF_RING_SLOTS > MAX_PENDING_ENCODER_FRAMES);
        }

        let mut tracker = MfSlotTracker::new();
        assert!(!tracker.has_retained());
        assert_eq!(tracker.retained_slot(), None);
        assert_eq!(tracker.plan_retained_submission(false), None);
        assert_eq!(tracker.plan_retained_submission(true), None);
        assert_eq!(tracker.find_free_write_slot(), Some(0));

        // Exhaustively verify every (in_use_mask, retained_slot) configuration across 4 slots.
        for in_use_mask in 0_u8..(1_u8 << MF_RING_SLOTS) {
            for retained in [None, Some(0), Some(1), Some(2), Some(3)] {
                let mut t = MfSlotTracker::new();
                for idx in 0..MF_RING_SLOTS {
                    let busy = (in_use_mask & (1 << idx)) != 0;
                    t.slot_in_use_flag(idx)
                        .expect("slot flag")
                        .store(busy, Ordering::Release);
                }
                if let Some(r) = retained {
                    t.set_retained(r);
                    assert!(t.has_retained());
                } else {
                    t.clear_retained();
                    assert!(!t.has_retained());
                }
                assert_eq!(t.retained_slot(), retained);

                let free = t.find_free_write_slot();
                if in_use_mask.count_ones() <= 2 {
                    let chosen = free.expect(
                        "4-slot ring must always have a free write slot when <= 2 slots are in_use",
                    );
                    assert!(!t.is_in_use(chosen));
                    assert_ne!(retained, Some(chosen));
                }
                if let Some(chosen) = free {
                    assert!(!t.is_in_use(chosen));
                    assert_ne!(retained, Some(chosen));
                }

                match retained {
                    Some(r) if (in_use_mask & (1 << r)) != 0 => {
                        assert_eq!(
                            t.plan_retained_submission(false),
                            None,
                            "busy retained slot must refuse while MFT still has pending frames"
                        );
                        match t.plan_retained_submission(true) {
                            Some(RetainedSlotPlan::CopyToFree { src, dst }) => {
                                assert_eq!(src, r);
                                assert_ne!(dst, r);
                                assert!(!t.is_in_use(dst));
                            }
                            Some(RetainedSlotPlan::Direct(_)) => {
                                panic!("busy retained slot must never plan Direct reuse");
                            }
                            None => {
                                assert_eq!(
                                    free, None,
                                    "busy retained slot with idle MFT must plan CopyToFree whenever a free write slot exists"
                                );
                            }
                        }
                        if in_use_mask.count_ones() <= 2 {
                            assert!(
                                matches!(
                                    t.plan_retained_submission(true),
                                    Some(RetainedSlotPlan::CopyToFree { .. })
                                ),
                                "with <= 2 busy slots and idle MFT, CopyToFree must always succeed"
                            );
                        }
                    }
                    Some(r) => {
                        assert_eq!(
                            t.plan_retained_submission(false),
                            Some(RetainedSlotPlan::Direct(r))
                        );
                        assert_eq!(
                            t.plan_retained_submission(true),
                            Some(RetainedSlotPlan::Direct(r))
                        );
                    }
                    None => {
                        assert_eq!(t.plan_retained_submission(false), None);
                        assert_eq!(t.plan_retained_submission(true), None);
                    }
                }
            }
        }

        // Direct scenario: 2 in_use (slots 0 & 1) + 1 disjoint retained_slot (slot 2) -> slot 3.
        let f0 = tracker.slot_in_use_flag(0).expect("flag 0");
        let f1 = tracker.slot_in_use_flag(1).expect("flag 1");
        let f2 = tracker.slot_in_use_flag(2).expect("flag 2");
        let f3 = tracker.slot_in_use_flag(3).expect("flag 3");
        f0.store(true, Ordering::Release);
        f1.store(true, Ordering::Release);
        tracker.set_retained(2);
        assert_eq!(tracker.find_free_write_slot(), Some(3));
        assert_eq!(
            tracker.plan_retained_submission(false),
            Some(RetainedSlotPlan::Direct(2))
        );

        // Marking retained slot 2 in_use blocks active-MFT reuse and switches idle-MFT PLI to
        // CopyToFree into free slot 3.
        f2.store(true, Ordering::Release);
        assert_eq!(tracker.plan_retained_submission(false), None);
        assert_eq!(
            tracker.plan_retained_submission(true),
            Some(RetainedSlotPlan::CopyToFree { src: 2, dst: 3 })
        );
        assert_eq!(tracker.find_free_write_slot(), Some(3));

        // Marking slot 3 in_use too leaves zero free write slots for normal writes or CopyToFree.
        f3.store(true, Ordering::Release);
        assert_eq!(tracker.find_free_write_slot(), None);
        assert_eq!(tracker.plan_retained_submission(true), None);

        // Releasing slot 2 (simulating InputReleased) unlocks zero-copy Direct reuse while still
        // keeping slot 2 pinned against normal writes until clear_retained().
        f2.store(false, Ordering::Release);
        assert_eq!(
            tracker.plan_retained_submission(false),
            Some(RetainedSlotPlan::Direct(2))
        );
        assert_eq!(tracker.find_free_write_slot(), None);

        // Clearing retained frees the idle pinned slot for normal writes.
        tracker.clear_retained();
        assert!(!tracker.has_retained());
        assert_eq!(tracker.retained_slot(), None);
        assert_eq!(tracker.plan_retained_submission(true), None);
        assert_eq!(tracker.find_free_write_slot(), Some(2));
    }

    #[test]
    fn mf_slot_tracker_deferred_release_pli_ping_pong_preserves_write_exclusion() {
        // Simulate a deferred-release MFT (e.g. NVIDIA H.264 MFT retaining the last IMFSample
        // until the next ProcessInput): back-to-back PLIs ping-pong across disjoint slots and
        // clear_retained() keeps the still-held slot protected from writes.
        let mut deferred = MfSlotTracker::new();
        let d0 = deferred.slot_in_use_flag(0).expect("d0");
        let d1 = deferred.slot_in_use_flag(1).expect("d1");
        let d2 = deferred.slot_in_use_flag(2).expect("d2");
        d2.store(true, Ordering::Release);
        deferred.set_retained(2);
        assert_eq!(
            deferred.plan_retained_submission(true),
            Some(RetainedSlotPlan::CopyToFree { src: 2, dst: 0 })
        );
        // Submit slot 0; MFT subsequently releases slot 2 while holding slot 0.
        d0.store(true, Ordering::Release);
        deferred.set_retained(0);
        d2.store(false, Ordering::Release);
        assert_eq!(
            deferred.plan_retained_submission(true),
            Some(RetainedSlotPlan::CopyToFree { src: 0, dst: 1 })
        );
        d1.store(true, Ordering::Release);
        deferred.set_retained(1);
        d0.store(false, Ordering::Release);
        // Color-mode switch clears retained_slot while slot 1 is still held by the MFT: slot 1
        // must remain excluded from find_free_write_slot() until InputReleased clears d1.
        deferred.clear_retained();
        assert_eq!(deferred.find_free_write_slot(), Some(0));
        assert!(deferred.is_in_use(1));
        assert_eq!(deferred.plan_retained_submission(true), None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_mf_pipelined_120_frame_sdr_hdr_and_retained_keyframe() {
        let _gpu_guard = MF_GPU_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        use crate::{
            display_color::DisplayColorMode,
            gpu::{Converter, Gpu},
            runtime::Runtime,
        };
        use std::{
            collections::VecDeque,
            num::NonZeroU64,
            sync::Arc,
            time::{Duration, Instant},
        };
        use tungstn_media::{
            EncodedAccessUnit, EncodedFrameReceiver, EncodedFrameType, ScreenShareSource,
            codec::{EncoderOutput, EncoderSession},
            encoded_frame_channel,
        };
        use windows::Win32::{
            Graphics::{
                Direct3D11::ID3D11Query,
                Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT},
            },
            System::Threading::WaitForSingleObject,
        };

        fn drain_encoded(receiver: &mut EncodedFrameReceiver, out: &mut Vec<EncodedAccessUnit>) {
            while let Ok(unit) = receiver.try_recv() {
                out.push(unit);
            }
        }

        fn retire_ready_queries(
            gpu: &Gpu,
            pending: &mut VecDeque<(ID3D11Query, Instant)>,
            pool: &mut Vec<ID3D11Query>,
        ) -> usize {
            let mut retired = 0;
            while let Some((done, elapsed)) = pending.front().map(|(query, submitted_at)| {
                (
                    gpu.poll_event_query(query).expect("poll pending query"),
                    submitted_at.elapsed(),
                )
            }) {
                if done {
                    if let Some((done_query, _)) = pending.pop_front() {
                        pool.push(done_query);
                        retired += 1;
                    }
                } else {
                    assert!(
                        elapsed < Duration::from_secs(1),
                        "GPU conversion query stalled without retiring"
                    );
                    break;
                }
            }
            retired
        }

        fn drain_all_queries(
            gpu: &Gpu,
            pending: &mut VecDeque<(ID3D11Query, Instant)>,
            pool: &mut Vec<ID3D11Query>,
        ) -> usize {
            let mut retired = 0;
            let deadline = Instant::now() + Duration::from_secs(1);
            while !pending.is_empty() {
                retired += retire_ready_queries(gpu, pending, pool);
                if pending.is_empty() {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "timed out draining {} pending GPU queries",
                    pending.len()
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            retired
        }

        #[allow(
            unsafe_code,
            reason = "audited WaitForSingleObject on live encoder wakeup event in GPU test"
        )]
        fn wait_for_mf_step(encoder: &imp::MfEncoder) {
            if let Some(handle) = encoder.wakeup_event() {
                // SAFETY: `handle` is owned by `encoder`'s live event pump during the wait.
                unsafe {
                    let _ = WaitForSingleObject(handle, 2);
                }
            } else {
                std::thread::sleep(Duration::from_millis(1));
            }
        }

        fn wait_for_admission(
            gpu: &Gpu,
            encoder: &imp::MfEncoder,
            receiver: &mut EncodedFrameReceiver,
            encoded: &mut Vec<EncodedAccessUnit>,
            pending: &mut VecDeque<(ID3D11Query, Instant)>,
            pool: &mut Vec<ID3D11Query>,
        ) -> usize {
            let mut retired = 0;
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                encoder.poll().expect("poll MF encoder");
                drain_encoded(receiver, encoded);
                retired += retire_ready_queries(gpu, pending, pool);
                if encoder.can_admit() && pending.len() < 4 {
                    return retired;
                }
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for MF admission (pending_queries={})",
                    pending.len()
                );
                wait_for_mf_step(encoder);
            }
        }

        let _runtime = Runtime::new().expect("MF runtime");
        let gpu = Gpu::new().expect("D3D11 GPU");
        let resolution = VideoResolution::new(640, 360).expect("640x360");
        let bgra_tex = gpu
            .texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)
            .expect("BGRA8 texture");
        let fp16_tex = gpu
            .texture(resolution, DXGI_FORMAT_R16G16B16A16_FLOAT)
            .expect("FP16 texture");
        let source = ScreenShareSource::WindowsDisplay {
            monitor: NonZeroU64::new(1).expect("nonzero"),
            device_name_hash: 0,
        };
        let hdr_mode = DisplayColorMode::Hdr {
            sdr_white_level_milli: 2_500,
            max_luminance_nits: 1_000,
        };

        for codec in [VideoCodec::H264, VideoCodec::Av1] {
            let mfts = hardware_encoders_for(subtype(codec).expect("subtype"))
                .expect("enumerate hardware MFTs");
            if mfts.is_empty() {
                continue;
            }

            let (sender, mut receiver) = encoded_frame_channel(4).expect("channel");
            let output = Arc::new(EncoderOutput::new(sender));
            let mut encoder = imp::MfEncoder::new(
                &gpu,
                EncoderConfig {
                    codec,
                    resolution,
                    bitrate_bps: 2_000_000,
                    fps_millihertz: 60_000,
                },
                output,
            )
            .unwrap_or_else(|err| panic!("open {codec:?} MfEncoder: {err}"));

            let mut converter = Converter::new(&gpu, resolution, resolution).expect("converter");
            encoder
                .attach_converter_views(&gpu, &converter)
                .expect("attach converter views");
            assert_eq!(
                encoder.is_async_event_driven(),
                encoder.wakeup_event().is_some()
            );
            assert!(!encoder.has_retained());
            assert!(!encoder.has_pending());

            assert!(
                encoder
                    .convert_sdr_into_free_slot(&gpu, &converter, &fp16_tex, None)
                    .expect("SDR mismatch check")
                    .is_none()
            );

            let mut query_pool: Vec<ID3D11Query> = Vec::new();
            let mut pending_queries: VecDeque<(ID3D11Query, Instant)> = VecDeque::new();
            let mut encoded_units: Vec<EncodedAccessUnit> = Vec::with_capacity(121);
            let mut retired_queries = 0_usize;
            let mut mode = DisplayColorMode::Sdr;

            for frame_idx in 0_u64..120 {
                if frame_idx == 40 {
                    encoder
                        .set_rate(4_000_000, 60_000)
                        .expect("mid-stream set_rate");
                }
                if frame_idx == 60 {
                    retired_queries += wait_for_admission(
                        &gpu,
                        &encoder,
                        &mut receiver,
                        &mut encoded_units,
                        &mut pending_queries,
                        &mut query_pool,
                    );
                    retired_queries +=
                        drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
                    // Exercise staging a pre-transition SDR frame and clearing it across Sdr -> Hdr
                    // so stale SDR content is never flushed after switching to FP16 HDR.
                    let stale_query = match query_pool.pop() {
                        Some(reused) => reused,
                        None => gpu.create_event_query().expect("create stale stage query"),
                    };
                    let stale_slot = encoder
                        .convert_into_free_slot(
                            &gpu,
                            &mut converter,
                            &bgra_tex,
                            source,
                            DisplayColorMode::Sdr,
                            Some(&stale_query),
                        )
                        .expect("convert staged SDR frame")
                        .expect("matching SDR format");
                    let stale_pts = 1_000_000 + frame_idx * 16_667 - 1;
                    encoder
                        .stage_slot(stale_slot, stale_pts)
                        .expect("stage SDR frame before Sdr -> Hdr");
                    assert!(encoder.has_staged());
                    assert_eq!(encoder.staged_pts(), Some(stale_pts));
                    assert!(
                        encoder.clear_staged(),
                        "Sdr -> Hdr transition must clear staged frame"
                    );
                    assert!(!encoder.has_staged());
                    assert_eq!(encoder.staged_pts(), None);
                    assert!(!encoder.clear_staged());
                    pending_queries.push_back((stale_query, Instant::now()));
                    let drained_stale =
                        drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
                    assert_eq!(drained_stale, 1);

                    converter.set_mode(&gpu, hdr_mode).expect("switch to HDR");
                    encoder.clear_retained();
                    assert!(!encoder.has_retained());
                    mode = hdr_mode;
                }
                if frame_idx == 90 {
                    retired_queries +=
                        drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
                    converter
                        .set_mode(&gpu, DisplayColorMode::Sdr)
                        .expect("switch back to SDR");
                    encoder.clear_retained();
                    assert!(!encoder.has_retained());
                    mode = DisplayColorMode::Sdr;
                }

                retired_queries += wait_for_admission(
                    &gpu,
                    &encoder,
                    &mut receiver,
                    &mut encoded_units,
                    &mut pending_queries,
                    &mut query_pool,
                );

                let query = match query_pool.pop() {
                    Some(reused) => reused,
                    None => gpu.create_event_query().expect("create event query"),
                };
                let input_tex = if mode.uses_fp16() {
                    &fp16_tex
                } else {
                    &bgra_tex
                };
                let slot_idx = encoder
                    .convert_into_free_slot(
                        &gpu,
                        &mut converter,
                        input_tex,
                        source,
                        mode,
                        Some(&query),
                    )
                    .expect("convert into free slot")
                    .expect("matching DXGI format");

                let timestamp_us = 1_000_000 + frame_idx * 16_667;
                assert!(
                    encoder
                        .submit_slot(slot_idx, timestamp_us, frame_idx == 0)
                        .expect("submit slot"),
                    "submit_slot rejected {codec:?} frame {frame_idx} after can_admit"
                );

                if gpu
                    .poll_event_query(&query)
                    .expect("post-submit poll_event_query")
                {
                    query_pool.push(query);
                    retired_queries += 1;
                } else {
                    pending_queries.push_back((query, Instant::now()));
                }

                encoder.poll().expect("post-submit encoder poll");
                drain_encoded(&mut receiver, &mut encoded_units);
                retired_queries +=
                    retire_ready_queries(&gpu, &mut pending_queries, &mut query_pool);
            }

            retired_queries += drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
            assert_eq!(
                retired_queries, 120,
                "all 120 {codec:?} conversion queries must retire"
            );
            encoder
                .complete()
                .unwrap_or_else(|err| panic!("complete 120 {codec:?} pipelined frames: {err}"));
            assert!(!encoder.has_pending());
            drain_encoded(&mut receiver, &mut encoded_units);
            assert_eq!(
                encoded_units.len(),
                120,
                "all 120 {codec:?} frames must be encoded"
            );
            assert_eq!(encoded_units[0].frame_type(), EncodedFrameType::Key);

            assert!(encoder.has_retained());
            // Issue two consecutive static-desktop retained keyframes to exercise both
            // immediate-release Direct reuse (AMD) and deferred-release CopyToFree ping-pong
            // (NVIDIA).
            for retained_idx in 0_u64..2 {
                let retained_ts = 1_000_000 + (120 + retained_idx) * 16_667;
                let retained_deadline = Instant::now() + Duration::from_secs(2);
                loop {
                    if encoder
                        .encode_retained_keyframe(retained_ts)
                        .expect("encode retained keyframe")
                    {
                        break;
                    }
                    drain_encoded(&mut receiver, &mut encoded_units);
                    assert!(
                        Instant::now() < retained_deadline,
                        "timed out waiting for {codec:?} retained keyframe #{retained_idx} admission"
                    );
                    wait_for_mf_step(&encoder);
                }
                encoder.complete().unwrap_or_else(|err| {
                    panic!("complete {codec:?} retained keyframe #{retained_idx}: {err}")
                });
                assert!(!encoder.has_pending());
                drain_encoded(&mut receiver, &mut encoded_units);
                assert_eq!(encoded_units.len(), 121 + retained_idx as usize);
                let retained_unit = encoded_units.last().expect("retained access unit");
                assert_eq!(retained_unit.frame_type(), EncodedFrameType::Key);
                assert_eq!(retained_unit.timestamp().as_micros(), retained_ts);
            }

            for pair in encoded_units.windows(2) {
                assert!(
                    pair[1].timestamp().as_micros() > pair[0].timestamp().as_micros(),
                    "{codec:?} encoded timestamps must strictly increase"
                );
            }
        }
    }

    #[test]
    fn mf_max_num_ref_frames_targets_high_speed_tiers_only() {
        let r1080 = VideoResolution::new(1920, 1080).expect("1080p");
        let r1440 = VideoResolution::new(2560, 1440).expect("1440p");
        let r4k_crop = VideoResolution::new(3840, 2088).expect("3840x2088");
        let r4k = VideoResolution::new(3840, 2160).expect("4K");
        let r5k = VideoResolution::new(5120, 2880).expect("5K");

        // Non-zero QualityVsSpeed tiers keep default DPB reference count.
        assert_eq!(mf_max_num_ref_frames(VideoCodec::H264, r1080, 60_000), None);
        assert_eq!(mf_max_num_ref_frames(VideoCodec::Av1, r1080, 60_000), None);
        assert_eq!(
            mf_max_num_ref_frames(VideoCodec::H264, r1080, 120_000),
            None
        );
        assert_eq!(mf_max_num_ref_frames(VideoCodec::H264, r1440, 60_000), None);
        assert_eq!(mf_max_num_ref_frames(VideoCodec::H264, r4k, 30_000), None);

        // Speed-first (`QualityVsSpeed == 0`) tiers request 1 reference frame.
        for (codec, res, fps) in [
            (VideoCodec::Av1, r1080, 120_000),
            (VideoCodec::Av1, r1440, 60_000),
            (VideoCodec::H264, r1440, 120_000),
            (VideoCodec::Av1, r1440, 120_000),
            (VideoCodec::Av1, r4k, 30_000),
            (VideoCodec::H264, r4k_crop, 50_000),
            (VideoCodec::Av1, r4k_crop, 50_000),
            (VideoCodec::H264, r4k, 60_000),
            (VideoCodec::Av1, r4k, 60_000),
            (VideoCodec::H264, r5k, 30_000),
            (VideoCodec::Av1, r5k, 60_000),
        ] {
            assert_eq!(mf_quality_vs_speed(codec, res, fps), 0);
            assert_eq!(
                mf_max_num_ref_frames(codec, res, fps),
                Some(1),
                "expected Some(1) for {codec:?} {}x{}@{fps}",
                res.width(),
                res.height()
            );
        }
    }

    #[test]
    fn mf_slot_tracker_staged_handoff_exhaustive_invariants() {
        for in_use_mask in 0_u8..(1_u8 << MF_RING_SLOTS) {
            for retained in [None, Some(0), Some(1), Some(2), Some(3)] {
                for staged in [None, Some(0), Some(1), Some(2), Some(3)] {
                    // Valid staged slots are strictly disjoint from `in_use` and `retained`.
                    if let Some(s) = staged
                        && ((in_use_mask & (1 << s)) != 0 || retained == Some(s))
                    {
                        continue;
                    }

                    let mut tracker = MfSlotTracker::new();
                    for idx in 0..MF_RING_SLOTS {
                        let busy = (in_use_mask & (1 << idx)) != 0;
                        tracker
                            .slot_in_use_flag(idx)
                            .expect("slot flag")
                            .store(busy, Ordering::Release);
                    }
                    if let Some(r) = retained {
                        tracker.set_retained(r);
                    }
                    if let Some(s) = staged {
                        tracker.set_staged(s);
                    }

                    assert_eq!(tracker.staged_slot(), staged);
                    let free = tracker.find_free_write_slot();
                    if let Some(chosen) = free {
                        assert!(!tracker.is_in_use(chosen));
                        assert_ne!(retained, Some(chosen));
                        assert_ne!(staged, Some(chosen));
                    }

                    if let Some(s) = staged {
                        // A staged frame always supersedes retained_slot recovery and guarantees a
                        // write slot via latest-wins replacement even when all 4 slots are full.
                        assert!(tracker.has_write_slot_for_stage());
                        assert_eq!(tracker.plan_retained_submission(false), None);
                        assert_eq!(tracker.plan_retained_submission(true), None);

                        // Superseding via clear_staged() must immediately expose a free write slot.
                        assert!(tracker.clear_staged());
                        assert_eq!(tracker.staged_slot(), None);
                        assert!(!tracker.clear_staged());
                        assert!(
                            tracker.find_free_write_slot().is_some(),
                            "clearing staged slot {s} must leave at least one free write slot"
                        );
                    } else {
                        assert_eq!(tracker.has_write_slot_for_stage(), free.is_some());
                        assert!(!tracker.clear_staged());
                    }
                }
            }
        }

        // Canonical 4-slot full-occupancy case: 2 in_use (0, 1) + 1 disjoint retained (2) +
        // 1 staged (3) -> find_free_write_slot() == None, has_write_slot_for_stage() == true,
        // plan_retained_submission(..) == None, and take_staged() frees slot 3 for flush without
        // requiring an extra free write slot.
        let mut tracker = MfSlotTracker::new();
        tracker
            .slot_in_use_flag(0)
            .expect("flag 0")
            .store(true, Ordering::Release);
        tracker
            .slot_in_use_flag(1)
            .expect("flag 1")
            .store(true, Ordering::Release);
        tracker.set_retained(2);
        tracker.set_staged(3);

        assert_eq!(tracker.find_free_write_slot(), None);
        assert!(tracker.has_write_slot_for_stage());
        assert_eq!(tracker.plan_retained_submission(false), None);
        assert_eq!(tracker.plan_retained_submission(true), None);
        assert_eq!(tracker.staged_slot(), Some(3));

        assert_eq!(tracker.take_staged(), Some(3));
        assert_eq!(tracker.staged_slot(), None);
        assert_eq!(
            tracker.plan_retained_submission(false),
            Some(RetainedSlotPlan::Direct(2))
        );
        assert_eq!(tracker.find_free_write_slot(), Some(3));
    }

    #[cfg(target_os = "windows")]
    #[allow(
        unsafe_code,
        reason = "audited D3D11 UpdateSubresource upload and Win32 WaitForSingleObject in 4K60 GPU benchmark test"
    )]
    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_mf_av1_4k60_160hz_cadence_staged_handoff() {
        use crate::{
            display_color::DisplayColorMode,
            gpu::{Converter, Gpu},
            runtime::Runtime,
        };
        use std::{
            collections::{HashMap, HashSet, VecDeque},
            num::NonZeroU64,
            sync::{Arc, Mutex},
            time::{Duration, Instant},
        };
        use tungstn_media::{
            EncodedAccessUnit, EncodedFrameType, ScreenShareSource,
            codec::{EncoderOutput, EncoderSession},
            encoded_frame_channel,
        };
        use windows::Win32::{
            Graphics::{Direct3D11::ID3D11Query, Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM},
            System::Threading::WaitForSingleObject,
        };

        struct LogCapture {
            lines: Arc<Mutex<Vec<String>>>,
        }

        struct FieldFormatter(String);

        impl tracing::field::Visit for FieldFormatter {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if !self.0.is_empty() {
                    self.0.push(' ');
                }
                self.0.push_str(&format!("{}={value:?}", field.name()));
            }
        }

        impl tracing::Subscriber for LogCapture {
            fn enabled(&self, _metadata: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {
            }
            fn event(&self, event: &tracing::Event<'_>) {
                let mut formatter = FieldFormatter(String::new());
                event.record(&mut formatter);
                self.lines
                    .lock()
                    .expect("log capture lock")
                    .push(formatter.0);
            }
            fn enter(&self, _span: &tracing::span::Id) {}
            fn exit(&self, _span: &tracing::span::Id) {}
        }

        fn percentile_ms(samples_us: &mut [u64]) -> (f64, f64, f64) {
            if samples_us.is_empty() {
                return (0.0, 0.0, 0.0);
            }
            samples_us.sort_unstable();
            let p50 = samples_us[samples_us.len() / 2] as f64 / 1000.0;
            let p95_idx = ((samples_us.len() * 95) / 100).min(samples_us.len() - 1);
            let p95 = samples_us[p95_idx] as f64 / 1000.0;
            let max = *samples_us.last().unwrap_or(&0) as f64 / 1000.0;
            (p50, p95, max)
        }

        fn retire_ready_queries(
            gpu: &Gpu,
            pending: &mut VecDeque<(ID3D11Query, Instant)>,
            pool: &mut Vec<ID3D11Query>,
        ) {
            while let Some((done, elapsed)) = pending.front().map(|(query, submitted_at)| {
                (
                    gpu.poll_event_query(query).expect("poll 4K query"),
                    submitted_at.elapsed(),
                )
            }) {
                if done {
                    if let Some((done_query, _)) = pending.pop_front() {
                        pool.push(done_query);
                    }
                } else {
                    assert!(
                        elapsed < Duration::from_secs(2),
                        "4K conversion query stalled without retiring"
                    );
                    break;
                }
            }
        }

        let _gpu_guard = MF_GPU_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _runtime = Runtime::new().expect("MF runtime");
        let av1_mfts = hardware_encoders_for(subtype(VideoCodec::Av1).expect("av1 subtype"))
            .expect("enumerate AV1 hardware MFTs");
        if av1_mfts.is_empty() {
            return;
        }

        let gpu = Gpu::new().expect("D3D11 GPU");
        let resolution = VideoResolution::new(3_840, 2_160).expect("3840x2160");
        let (sender, mut receiver) = encoded_frame_channel(8).expect("channel");
        let output = Arc::new(EncoderOutput::new(sender));

        let logs = Arc::new(Mutex::new(Vec::new()));
        let subscriber = LogCapture {
            lines: logs.clone(),
        };
        let encoder = tracing::subscriber::with_default(subscriber, || {
            tracing::callsite::rebuild_interest_cache();
            imp::MfEncoder::new(
                &gpu,
                EncoderConfig {
                    codec: VideoCodec::Av1,
                    resolution,
                    bitrate_bps: 20_000_000,
                    fps_millihertz: 60_000,
                },
                output,
            )
            .expect("open 4K60 AV1 MfEncoder")
        });

        let open_log = logs
            .lock()
            .expect("captured logs")
            .iter()
            .find(|line| line.contains("opened Media Foundation hardware encoder"))
            .cloned()
            .expect("expected 4K60 open info log");
        assert!(open_log.contains("qvs_requested=0"));
        assert!(open_log.contains("max_ref_requested=Some(1)"));

        let mut converter = Converter::new(&gpu, resolution, resolution).expect("4K converter");
        encoder
            .attach_converter_views(&gpu, &converter)
            .expect("attach 4K converter views");

        // Pre-upload 3 distinct synthetic 4K BGRA8 textures quickly via row-template copies so
        // the encoder processes real changing motion/detail without slow debug per-pixel loops.
        let width = resolution.width() as usize;
        let height = resolution.height() as usize;
        let row_pitch = (width * 4) as u32;
        let mut sources = Vec::with_capacity(3);
        let mut frame_bytes = vec![0_u8; width * height * 4];
        let mut row_template = vec![0_u8; width * 4];
        for variant in 0..3_usize {
            for col in 0..width {
                let off = col * 4;
                row_template[off] = ((col / 16 + variant * 53) & 0xFF) as u8;
                row_template[off + 1] = ((col / 24 + variant * 91) & 0xFF) as u8;
                row_template[off + 2] = ((120 + (col / 32) + variant * 37) & 0xFF) as u8;
                row_template[off + 3] = 255;
            }
            for row in 0..height {
                let shift = ((row / 8 + variant * 19) % 256) * 4;
                let dst = &mut frame_bytes[row * width * 4..(row + 1) * width * 4];
                let split = (width * 4) - shift;
                dst[..split].copy_from_slice(&row_template[shift..]);
                dst[split..].copy_from_slice(&row_template[..shift]);
            }
            let tex = gpu
                .texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)
                .expect("4K BGRA8 source texture");
            // SAFETY: `frame_bytes` holds `row_pitch * height` tightly packed BGRA8 bytes covering
            // the full 3840x2160 texture.
            unsafe {
                gpu.context.UpdateSubresource(
                    &tex,
                    0,
                    None,
                    frame_bytes.as_ptr().cast(),
                    row_pitch,
                    0,
                );
            }
            sources.push(tex);
        }

        // Wait for initial METransformNeedInput credit before starting the 3.0 s real-time run.
        let init_deadline = Instant::now() + Duration::from_secs(2);
        loop {
            encoder.poll().expect("initial poll");
            if encoder.can_admit() {
                break;
            }
            assert!(
                Instant::now() < init_deadline,
                "timed out waiting for initial 4K60 AV1 credit"
            );
            if let Some(handle) = encoder.wakeup_event() {
                // SAFETY: `handle` belongs to `encoder`'s live event pump.
                unsafe {
                    let _ = WaitForSingleObject(handle, 2);
                }
            } else {
                std::thread::sleep(Duration::from_millis(1));
            }
        }

        let source_id = ScreenShareSource::WindowsDisplay {
            monitor: NonZeroU64::new(1).expect("nonzero"),
            device_name_hash: 0,
        };
        let mut query_pool: Vec<ID3D11Query> = Vec::new();
        let mut pending_queries: VecDeque<(ID3D11Query, Instant)> = VecDeque::new();
        let mut encoded_units: Vec<EncodedAccessUnit> = Vec::with_capacity(180);
        let mut submit_times: HashMap<u64, Instant> = HashMap::new();
        let mut encode_times_us: Vec<u64> = Vec::with_capacity(180);
        let mut handoff_waits_us: Vec<u64> = Vec::new();
        let mut staged_at: Option<Instant> = None;
        let mut staged_handoffs = 0_u64;
        let mut superseded_drops = 0_u64;
        let mut pressure_drops = 0_u64;
        let mut valid_source_pts: HashSet<u64> = HashSet::with_capacity(180);

        let drain_outputs = |receiver: &mut tungstn_media::EncodedFrameReceiver,
                             encoded_units: &mut Vec<EncodedAccessUnit>,
                             submit_times: &mut HashMap<u64, Instant>,
                             encode_times_us: &mut Vec<u64>| {
            while let Ok(unit) = receiver.try_recv() {
                let pts = unit.timestamp().as_micros();
                if let Some(submitted) = submit_times.remove(&pts) {
                    encode_times_us.push(submitted.elapsed().as_micros() as u64);
                }
                encoded_units.push(unit);
            }
        };

        let intervals_us = [18_750_u64, 18_750, 12_500];
        let origin = Instant::now();
        let mut arrival_offset_us = 0_u64;

        for frame_idx in 0_usize..180 {
            if frame_idx > 0 {
                arrival_offset_us += intervals_us[(frame_idx - 1) % intervals_us.len()];
            }
            let target = origin + Duration::from_micros(arrival_offset_us);

            // Real-time pacing between 160 Hz -> 60 Hz cadence arrivals, waking immediately on
            // BeginGetEvent completion to flush staged handoffs without delay.
            loop {
                encoder.poll().expect("paced poll");
                drain_outputs(
                    &mut receiver,
                    &mut encoded_units,
                    &mut submit_times,
                    &mut encode_times_us,
                );
                retire_ready_queries(&gpu, &mut pending_queries, &mut query_pool);
                if encoder.can_flush_staged()
                    && let Some(flushed_pts) = encoder
                        .flush_staged(false)
                        .expect("flush staged during wait")
                {
                    let now = Instant::now();
                    submit_times.insert(flushed_pts, now);
                    if let Some(t_stage) = staged_at.take() {
                        handoff_waits_us
                            .push(now.saturating_duration_since(t_stage).as_micros() as u64);
                    }
                    staged_handoffs += 1;
                }
                let now = Instant::now();
                if now >= target {
                    break;
                }
                let remaining = target.saturating_duration_since(now);
                if remaining >= Duration::from_millis(2) {
                    let wait_ms = (remaining.as_millis() as u32).saturating_sub(1).min(2);
                    if let Some(handle) = encoder.wakeup_event() {
                        // SAFETY: `handle` belongs to `encoder`'s live event pump.
                        unsafe {
                            let _ = WaitForSingleObject(handle, wait_ms.max(1));
                        }
                    } else {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                } else {
                    std::hint::spin_loop();
                }
            }

            let pts = 1_000_000 + arrival_offset_us;
            valid_source_pts.insert(pts);
            encoder.poll().expect("arrival poll");
            drain_outputs(
                &mut receiver,
                &mut encoded_units,
                &mut submit_times,
                &mut encode_times_us,
            );
            retire_ready_queries(&gpu, &mut pending_queries, &mut query_pool);

            if encoder.can_flush_staged()
                && let Some(flushed_pts) = encoder
                    .flush_staged(false)
                    .expect("flush staged on arrival")
            {
                let now = Instant::now();
                submit_times.insert(flushed_pts, now);
                if let Some(t_stage) = staged_at.take() {
                    handoff_waits_us
                        .push(now.saturating_duration_since(t_stage).as_micros() as u64);
                }
                staged_handoffs += 1;
            }

            let tex = &sources[frame_idx % sources.len()];
            if !encoder.has_staged() && encoder.can_admit() {
                let query = match query_pool.pop() {
                    Some(reused) => reused,
                    None => gpu.create_event_query().expect("create 4K query"),
                };
                let slot_idx = encoder
                    .convert_into_free_slot(
                        &gpu,
                        &mut converter,
                        tex,
                        source_id,
                        DisplayColorMode::Sdr,
                        Some(&query),
                    )
                    .expect("convert 4K direct")
                    .expect("matching SDR format");
                let submitted = encoder
                    .submit_slot(slot_idx, pts, frame_idx == 0)
                    .expect("submit 4K direct");
                assert!(
                    submitted,
                    "submit_slot rejected frame {frame_idx} after can_admit"
                );
                submit_times.insert(pts, Instant::now());
                if gpu.poll_event_query(&query).expect("kick 4K query") {
                    query_pool.push(query);
                } else {
                    pending_queries.push_back((query, Instant::now()));
                }
            } else if encoder.can_stage() {
                if encoder.clear_staged() {
                    superseded_drops += 1;
                }
                let query = match query_pool.pop() {
                    Some(reused) => reused,
                    None => gpu.create_event_query().expect("create 4K stage query"),
                };
                let slot_idx = encoder
                    .convert_into_free_slot(
                        &gpu,
                        &mut converter,
                        tex,
                        source_id,
                        DisplayColorMode::Sdr,
                        Some(&query),
                    )
                    .expect("convert 4K staged")
                    .expect("matching SDR format");
                encoder.stage_slot(slot_idx, pts).expect("stage 4K frame");
                staged_at = Some(Instant::now());
                if gpu.poll_event_query(&query).expect("kick 4K staged query") {
                    query_pool.push(query);
                } else {
                    pending_queries.push_back((query, Instant::now()));
                }
            } else {
                pressure_drops += 1;
            }
        }

        // Flush any final staged frame before completing the session.
        let tail_deadline = Instant::now() + Duration::from_secs(2);
        while encoder.has_staged() {
            encoder.poll().expect("tail poll");
            drain_outputs(
                &mut receiver,
                &mut encoded_units,
                &mut submit_times,
                &mut encode_times_us,
            );
            if encoder.can_flush_staged()
                && let Some(flushed_pts) = encoder.flush_staged(false).expect("flush final staged")
            {
                let now = Instant::now();
                submit_times.insert(flushed_pts, now);
                if let Some(t_stage) = staged_at.take() {
                    handoff_waits_us
                        .push(now.saturating_duration_since(t_stage).as_micros() as u64);
                }
                staged_handoffs += 1;
                break;
            }
            assert!(
                Instant::now() < tail_deadline,
                "timed out flushing final staged 4K60 frame"
            );
            if let Some(handle) = encoder.wakeup_event() {
                // SAFETY: `handle` belongs to `encoder`'s live event pump.
                unsafe {
                    let _ = WaitForSingleObject(handle, 2);
                }
            } else {
                std::thread::sleep(Duration::from_millis(1));
            }
        }

        encoder.complete().expect("complete 4K60 AV1 run");
        drain_outputs(
            &mut receiver,
            &mut encoded_units,
            &mut submit_times,
            &mut encode_times_us,
        );
        let query_deadline = Instant::now() + Duration::from_secs(2);
        while !pending_queries.is_empty() {
            retire_ready_queries(&gpu, &mut pending_queries, &mut query_pool);
            if pending_queries.is_empty() {
                break;
            }
            assert!(Instant::now() < query_deadline, "4K queries did not drain");
            std::thread::sleep(Duration::from_millis(1));
        }

        let (enc_p50, enc_p95, enc_max) = percentile_ms(&mut encode_times_us);
        let (wait_p50, wait_p95, wait_max) = percentile_ms(&mut handoff_waits_us);
        let keyframe_count = encoded_units
            .iter()
            .filter(|unit| unit.frame_type() == EncodedFrameType::Key)
            .count();

        eprintln!(
            "4K60 AV1 160Hz staged handoff benchmark: encoded={}/180 keyframe_count={} \
             staged_handoffs={} superseded_drops={} pressure_drops={} \
             T_enc_ms(p50={:.2}, p95={:.2}, max={:.2}) \
             handoff_wait_ms(p50={:.2}, p95={:.2}, max={:.2}) open_log=[{}]",
            encoded_units.len(),
            keyframe_count,
            staged_handoffs,
            superseded_drops,
            pressure_drops,
            enc_p50,
            enc_p95,
            enc_max,
            wait_p50,
            wait_p95,
            wait_max,
            open_log,
        );

        assert!(
            encoded_units.len() >= 178,
            "expected >= 178/180 4K60 AV1 frames encoded (>= 59.3 fps), got {}/180 \
             (staged_handoffs={staged_handoffs}, superseded_drops={superseded_drops}, pressure_drops={pressure_drops})",
            encoded_units.len()
        );
        assert_eq!(encoded_units[0].frame_type(), EncodedFrameType::Key);
        assert_eq!(
            keyframe_count, 1,
            "expected exactly 1 keyframe across 180 frames (3.0 s @ GOP=1800), got {keyframe_count}"
        );
        for unit in &encoded_units {
            assert!(
                valid_source_pts.contains(&unit.timestamp().as_micros()),
                "encoded unit timestamp {} must match an original source PTS",
                unit.timestamp().as_micros()
            );
        }
        for pair in encoded_units.windows(2) {
            assert!(
                pair[1].timestamp().as_micros() > pair[0].timestamp().as_micros(),
                "4K60 AV1 timestamps must strictly increase"
            );
        }
    }
}

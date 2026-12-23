//! Portable screen-share runtime state shared by every native platform adapter.

use std::num::{NonZeroU32, NonZeroU64};
use thiserror::Error;

use crate::{VideoAccelerationKind, VideoCodec, VideoCodecImplementationId, VideoResolution};

/// Explicit source identity resolved by a trusted platform picker adapter.
/// The capture backend must revalidate it against a fresh native source inventory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenShareSource {
    SystemPicker,
    Display {
        display_id: NonZeroU32,
    },
    Window {
        window_id: NonZeroU32,
        owner_pid: NonZeroU32,
    },
    WindowsDisplay {
        monitor: NonZeroU64,
        device_name_hash: u64,
    },
    WindowsWindow {
        window: NonZeroU64,
        owner_pid: NonZeroU32,
        process_started: NonZeroU64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenShareCaptureBackend {
    LinuxPortalPipeWire,
    MacScreenCaptureKit,
    WindowsGraphicsCapture,
    Unsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenShareMemoryPath {
    HardwareZeroCopy,
    CpuCopy,
    /// IOSurface-backed capture and native transfer; not proof that the transfer used no CPU.
    NativeSurface,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ScreenSharePipelineMetrics {
    pub capture_arrivals: u64,
    pub admission_skips: u64,
    pub ring_full_drops: u64,
    pub surface_starvation_drops: u64,
    pub conversions_submitted: u64,
    pub conversions_completed: u64,
    pub frames_forwarded: u64,
    pub vpp_fallbacks: u64,
    pub cadence_frames_received: u64,
    pub cadence_buffer_overflow_drops: u64,
    pub cadence_buffer_depth: u64,
    pub cadence_rebuffer_events: u64,
    pub cadence_ticks: u64,
    pub cadence_scheduler_missed_ticks: u64,
    pub ticks_without_frame: u64,
    pub static_suppression_ticks: u64,
    pub frames_submitted: u64,
    pub encode_submit_total_us: u64,
    pub encode_submit_max_us: u64,
    pub encoder_poll_total_us: u64,
    pub encoder_poll_max_us: u64,
    pub deadline_lateness_max_us: u64,
    pub outputs_ready: u64,
    pub outputs_delivered: u64,
    pub delivery_drops: u64,
}

/// Cumulative wall-clock timings, including native/driver waits (not CPU utilization).
/// An over-budget sample exceeded the frame period applied when that work started.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ScreenShareStageTiming {
    pub samples: u64,
    pub total_us: u64,
    pub max_us: u64,
    pub over_budget: u64,
}

/// Optional platform diagnostics. Status callbacks are not all new captured images.
/// Only bounded scalar aggregates cross the process boundary; no native objects or pixels do.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ScreenShareMacosMetrics {
    pub elapsed_us: u64,
    pub complete_frames: u64,
    pub idle_frames: u64,
    pub blank_frames: u64,
    pub suspended_frames: u64,
    pub started_frames: u64,
    pub stopped_frames: u64,
    pub other_frames: u64,
    pub missing_image_frames: u64,
    pub encoder_pending_frames: u64,
    pub applied_fps_millihertz: u32,
    pub capture_queue_depth: u32,
    pub unavailable_display_time_frames: u64,
    /// Intervals include idle/static gaps; over-budget intervals are not inferred drops.
    pub source_interval: ScreenShareStageTiming,
    pub callback_interval: ScreenShareStageTiming,
    /// WindowServer display to callback entry, both measured in the native host-clock domain.
    pub display_to_callback: ScreenShareStageTiming,
    pub capture_lock_wait: ScreenShareStageTiming,
    pub capture_callback: ScreenShareStageTiming,
    pub surface_transfer: ScreenShareStageTiming,
    pub encode_submit: ScreenShareStageTiming,
    pub encode_completion: ScreenShareStageTiming,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenShareRuntimeSnapshot {
    backend: ScreenShareCaptureBackend,
    memory_path: ScreenShareMemoryPath,
    encoder: VideoCodecImplementationId,
    codec: VideoCodec,
    acceleration: VideoAccelerationKind,
    resolution: VideoResolution,
    target_fps: u16,
    requested_bitrate_bps: Option<u64>,
    requested_fps_millihertz: Option<u32>,
    effective_bitrate_bps: u64,
    effective_fps_millihertz: u32,
    actual_fps_millihertz: u32,
    encoded_frames: u64,
    dropped_frames: u64,
    pipeline_metrics: ScreenSharePipelineMetrics,
    macos_metrics: Option<ScreenShareMacosMetrics>,
    fallback_reason: Option<Box<str>>,
}

impl ScreenShareRuntimeSnapshot {
    pub fn new(
        backend: ScreenShareCaptureBackend,
        memory_path: ScreenShareMemoryPath,
        encoder: VideoCodecImplementationId,
        codec: VideoCodec,
        acceleration: VideoAccelerationKind,
        resolution: VideoResolution,
        target_fps: u16,
    ) -> Result<Self, ScreenShareContractError> {
        if target_fps == 0 {
            return Err(ScreenShareContractError::ZeroTargetFps);
        }
        Ok(Self {
            backend,
            memory_path,
            encoder,
            codec,
            acceleration,
            resolution,
            target_fps,
            requested_bitrate_bps: None,
            requested_fps_millihertz: None,
            effective_bitrate_bps: 0,
            effective_fps_millihertz: u32::from(target_fps) * 1_000,
            actual_fps_millihertz: 0,
            encoded_frames: 0,
            dropped_frames: 0,
            pipeline_metrics: ScreenSharePipelineMetrics::default(),
            macos_metrics: None,
            fallback_reason: None,
        })
    }

    pub const fn backend(&self) -> ScreenShareCaptureBackend {
        self.backend
    }

    pub const fn memory_path(&self) -> ScreenShareMemoryPath {
        self.memory_path
    }

    pub fn encoder(&self) -> &VideoCodecImplementationId {
        &self.encoder
    }

    pub const fn codec(&self) -> VideoCodec {
        self.codec
    }

    pub const fn acceleration(&self) -> VideoAccelerationKind {
        self.acceleration
    }

    pub const fn resolution(&self) -> VideoResolution {
        self.resolution
    }

    pub const fn target_fps(&self) -> u16 {
        self.target_fps
    }

    pub const fn requested_bitrate_bps(&self) -> Option<u64> {
        self.requested_bitrate_bps
    }

    pub const fn requested_fps_millihertz(&self) -> Option<u32> {
        self.requested_fps_millihertz
    }

    pub const fn effective_bitrate_bps(&self) -> u64 {
        self.effective_bitrate_bps
    }

    pub const fn effective_fps_millihertz(&self) -> u32 {
        self.effective_fps_millihertz
    }

    pub const fn actual_fps_millihertz(&self) -> u32 {
        self.actual_fps_millihertz
    }

    pub const fn encoded_frames(&self) -> u64 {
        self.encoded_frames
    }

    pub const fn dropped_frames(&self) -> u64 {
        self.dropped_frames
    }

    pub const fn pipeline_metrics(&self) -> ScreenSharePipelineMetrics {
        self.pipeline_metrics
    }

    pub const fn macos_metrics(&self) -> Option<ScreenShareMacosMetrics> {
        self.macos_metrics
    }

    pub fn fallback_reason(&self) -> Option<&str> {
        self.fallback_reason.as_deref()
    }

    pub fn with_statistics(
        mut self,
        actual_fps_millihertz: u32,
        encoded_frames: u64,
        dropped_frames: u64,
    ) -> Self {
        self.actual_fps_millihertz = actual_fps_millihertz;
        self.encoded_frames = encoded_frames;
        self.dropped_frames = dropped_frames;
        self
    }

    pub fn with_rate_control(
        mut self,
        requested_bitrate_bps: Option<u64>,
        requested_fps_millihertz: Option<u32>,
        effective_bitrate_bps: u64,
        effective_fps_millihertz: u32,
    ) -> Self {
        self.requested_bitrate_bps = requested_bitrate_bps;
        self.requested_fps_millihertz = requested_fps_millihertz;
        self.effective_bitrate_bps = effective_bitrate_bps;
        self.effective_fps_millihertz = effective_fps_millihertz;
        self
    }

    pub fn with_pipeline_metrics(mut self, pipeline_metrics: ScreenSharePipelineMetrics) -> Self {
        self.pipeline_metrics = pipeline_metrics;
        self
    }

    pub fn with_macos_metrics(mut self, metrics: Option<ScreenShareMacosMetrics>) -> Self {
        self.macos_metrics = metrics;
        self
    }

    pub fn with_fallback_reason(mut self, fallback_reason: Option<Box<str>>) -> Self {
        self.fallback_reason = fallback_reason;
        self
    }
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum ScreenShareContractError {
    #[error("screen-share target frame rate must be non-zero")]
    ZeroTargetFps,
}

#[cfg(test)]
mod tests {
    use super::{
        ScreenShareCaptureBackend, ScreenShareContractError, ScreenShareMemoryPath,
        ScreenShareRuntimeSnapshot,
    };
    use crate::{VideoAccelerationKind, VideoCodec, VideoCodecImplementationId, VideoResolution};

    #[test]
    fn runtime_snapshot_keeps_effective_plan_separate_from_statistics() {
        let snapshot = ScreenShareRuntimeSnapshot::new(
            ScreenShareCaptureBackend::LinuxPortalPipeWire,
            ScreenShareMemoryPath::HardwareZeroCopy,
            VideoCodecImplementationId::new("vaapi").expect("valid implementation ID"),
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
            VideoResolution::new(3_840, 2_160).expect("valid resolution"),
            60,
        )
        .expect("valid runtime plan")
        .with_rate_control(Some(8_000_000), Some(6_000), 8_000_000, 30_000)
        .with_statistics(59_940, 120, 2);

        assert_eq!(snapshot.requested_bitrate_bps(), Some(8_000_000));
        assert_eq!(snapshot.requested_fps_millihertz(), Some(6_000));
        assert_eq!(snapshot.effective_bitrate_bps(), 8_000_000);
        assert_eq!(snapshot.effective_fps_millihertz(), 30_000);
        assert_eq!(snapshot.actual_fps_millihertz(), 59_940);
        assert_eq!(snapshot.encoded_frames(), 120);
        assert_eq!(snapshot.dropped_frames(), 2);
        assert_eq!(snapshot.fallback_reason(), None);
        assert_eq!(snapshot.macos_metrics(), None);
    }

    #[test]
    fn runtime_snapshot_rejects_zero_target_fps() {
        let result = ScreenShareRuntimeSnapshot::new(
            ScreenShareCaptureBackend::LinuxPortalPipeWire,
            ScreenShareMemoryPath::HardwareZeroCopy,
            VideoCodecImplementationId::new("vaapi").expect("valid implementation ID"),
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
            VideoResolution::new(1_920, 1_080).expect("valid resolution"),
            0,
        );

        assert_eq!(result, Err(ScreenShareContractError::ZeroTargetFps));
    }
}

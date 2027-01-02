use std::num::NonZeroU64;

use thiserror::Error;
use tungstn_media::{
    EncodedAccessUnit, ScreenAudioCandidate, ScreenAudioSourceId, ScreenShareSource,
    VideoAccelerationKind, VideoCodec, VideoResolution,
};

pub const MAX_ENCODED_ACCESS_UNIT_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_CAPTURE_FPS: u16 = 240;
pub(crate) const MAX_CAPTURE_DIMENSION: u32 = 16_384;
pub(crate) const MAX_TARGET_BITRATE_BPS: u64 = 200_000_000;
pub(crate) const MAX_HEARTBEAT_INTERVAL_MS: u32 = 60_000;
pub const SCREEN_AUDIO_SAMPLE_RATE: u32 = tungstn_media::SCREEN_AUDIO_SAMPLE_RATE;
pub const SCREEN_AUDIO_CHANNELS: u32 = tungstn_media::SCREEN_AUDIO_CHANNELS;
pub const SCREEN_AUDIO_SAMPLES_PER_CHANNEL: u32 =
    tungstn_media::SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL;
pub const SCREEN_AUDIO_INTERLEAVED_SAMPLES: usize =
    tungstn_media::SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES;
pub const MAX_SCREEN_AUDIO_CANDIDATES: usize = 256;
const MAX_SCREEN_AUDIO_TARGET_BYTES: usize = 512;

/// Identifies one worker process incarnation. Zero is never valid on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct WorkerGeneration(NonZeroU64);

impl WorkerGeneration {
    pub const INITIAL: Self = Self(NonZeroU64::MIN);

    pub fn new(value: u64) -> Result<Self, WorkerContractError> {
        NonZeroU64::new(value)
            .map(Self)
            .ok_or(WorkerContractError::ZeroWorkerGeneration)
    }

    pub const fn get(self) -> u64 {
        self.0.get()
    }

    pub fn next(self) -> Option<Self> {
        self.get()
            .checked_add(1)
            .and_then(NonZeroU64::new)
            .map(Self)
    }
}

/// Identifies one explicit source-selection/capture attempt inside a worker generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CaptureId(NonZeroU64);

impl CaptureId {
    pub fn new(value: u64) -> Result<Self, WorkerContractError> {
        NonZeroU64::new(value)
            .map(Self)
            .ok_or(WorkerContractError::ZeroCaptureId)
    }

    pub const fn get(self) -> u64 {
        self.0.get()
    }
}

/// Platform-neutral source classes accepted by the system picker.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaptureSourceTypes(u8);

impl CaptureSourceTypes {
    const MONITOR_BIT: u8 = 1;
    const WINDOW_BIT: u8 = 1 << 1;
    const KNOWN_BITS: u8 = Self::MONITOR_BIT | Self::WINDOW_BIT;

    pub const MONITOR: Self = Self(Self::MONITOR_BIT);
    pub const WINDOW: Self = Self(Self::WINDOW_BIT);
    pub const MONITOR_AND_WINDOW: Self = Self(Self::KNOWN_BITS);

    pub fn from_bits(bits: u8) -> Result<Self, WorkerContractError> {
        if bits == 0 || bits & !Self::KNOWN_BITS != 0 {
            return Err(WorkerContractError::InvalidCaptureSourceTypes(bits));
        }
        Ok(Self(bits))
    }

    pub const fn bits(self) -> u8 {
        self.0
    }

    pub const fn includes_monitor(self) -> bool {
        self.0 & Self::MONITOR_BIT != 0
    }

    pub const fn includes_window(self) -> bool {
        self.0 & Self::WINDOW_BIT != 0
    }
}

/// Bounded codec inventory used by capability snapshots.
///
/// A bitset keeps the worker wire shape fixed when multiple codecs are detected while still
/// rejecting unknown future bits at an older room process.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct VideoCodecSet(u8);

impl VideoCodecSet {
    const H264_BIT: u8 = 1;
    const H265_BIT: u8 = 1 << 1;
    const VP8_BIT: u8 = 1 << 2;
    const VP9_BIT: u8 = 1 << 3;
    const AV1_BIT: u8 = 1 << 4;
    const KNOWN_BITS: u8 =
        Self::H264_BIT | Self::H265_BIT | Self::VP8_BIT | Self::VP9_BIT | Self::AV1_BIT;

    pub const EMPTY: Self = Self(0);

    pub fn from_bits(bits: u8) -> Result<Self, WorkerContractError> {
        if bits & !Self::KNOWN_BITS != 0 {
            return Err(WorkerContractError::InvalidVideoCodecSet(bits));
        }
        Ok(Self(bits))
    }

    pub fn from_codecs(codecs: impl IntoIterator<Item = VideoCodec>) -> Self {
        codecs
            .into_iter()
            .fold(Self::EMPTY, |set, codec| set.with(codec))
    }

    pub const fn bits(self) -> u8 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn contains(self, codec: VideoCodec) -> bool {
        self.0 & codec_bit(codec) != 0
    }

    pub const fn contains_all(self, other: Self) -> bool {
        self.0 & other.0 == other.0
    }

    pub const fn with(self, codec: VideoCodec) -> Self {
        Self(self.0 | codec_bit(codec))
    }

    pub fn iter(self) -> impl Iterator<Item = VideoCodec> {
        [
            VideoCodec::H264,
            VideoCodec::H265,
            VideoCodec::Vp8,
            VideoCodec::Vp9,
            VideoCodec::Av1,
        ]
        .into_iter()
        .filter(move |codec| self.contains(*codec))
    }
}

const fn codec_bit(codec: VideoCodec) -> u8 {
    match codec {
        VideoCodec::H264 => VideoCodecSet::H264_BIT,
        VideoCodec::H265 => VideoCodecSet::H265_BIT,
        VideoCodec::Vp8 => VideoCodecSet::VP8_BIT,
        VideoCodec::Vp9 => VideoCodecSet::VP9_BIT,
        VideoCodec::Av1 => VideoCodecSet::AV1_BIT,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerScreenCaptureBackend {
    LinuxPortalPipeWire,
    MacScreenCaptureKit,
    WindowsGraphicsCapture,
    Unsupported,
}

/// Low-rate native capability snapshot. Detection is intentionally separate from publication:
/// a driver may expose AV1 before Tungstn has an AV1 worker-to-LiveKit publisher.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkerMediaCapabilities {
    backend: WorkerScreenCaptureBackend,
    portal_interface_version: Option<u32>,
    source_types: Option<CaptureSourceTypes>,
    detected_hardware_codecs: VideoCodecSet,
    publishable_hardware_codecs: VideoCodecSet,
    publishable_software_codecs: VideoCodecSet,
    e2ee_supported: bool,
}

impl WorkerMediaCapabilities {
    pub fn new(
        backend: WorkerScreenCaptureBackend,
        portal_interface_version: Option<u32>,
        source_types: Option<CaptureSourceTypes>,
        detected_hardware_codecs: VideoCodecSet,
        publishable_hardware_codecs: VideoCodecSet,
        publishable_software_codecs: VideoCodecSet,
        e2ee_supported: bool,
    ) -> Result<Self, WorkerContractError> {
        if !detected_hardware_codecs.contains_all(publishable_hardware_codecs) {
            return Err(WorkerContractError::UndetectedPublishableHardwareCodec);
        }
        Ok(Self {
            backend,
            portal_interface_version,
            source_types,
            detected_hardware_codecs,
            publishable_hardware_codecs,
            publishable_software_codecs,
            e2ee_supported,
        })
    }

    pub const fn backend(self) -> WorkerScreenCaptureBackend {
        self.backend
    }

    pub const fn portal_interface_version(self) -> Option<u32> {
        self.portal_interface_version
    }

    pub const fn source_types(self) -> Option<CaptureSourceTypes> {
        self.source_types
    }

    pub const fn detected_hardware_codecs(self) -> VideoCodecSet {
        self.detected_hardware_codecs
    }

    pub const fn publishable_hardware_codecs(self) -> VideoCodecSet {
        self.publishable_hardware_codecs
    }

    pub const fn publishable_software_codecs(self) -> VideoCodecSet {
        self.publishable_software_codecs
    }

    pub const fn e2ee_supported(self) -> bool {
        self.e2ee_supported
    }

    pub const fn capture_available(self) -> bool {
        self.source_types.is_some()
    }

    /// The picker and a hardware publisher are available. Actual DMA-BUF negotiation remains a
    /// per-source runtime decision and is never promised by this preflight snapshot.
    pub const fn hardware_zero_copy_eligible(self) -> bool {
        matches!(
            self.backend,
            WorkerScreenCaptureBackend::LinuxPortalPipeWire
        ) && self.capture_available()
            && !self.publishable_hardware_codecs.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureCursorMode {
    Hidden,
    Embedded,
    Metadata,
}

/// One validated request for a new native screen-share pipeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenShareRequest {
    capture_id: CaptureId,
    source: ScreenShareSource,
    source_types: CaptureSourceTypes,
    cursor_mode: CaptureCursorMode,
    codec: VideoCodec,
    max_resolution: VideoResolution,
    max_fps: u16,
    target_bitrate_bps: u64,
}

impl ScreenShareRequest {
    #[allow(
        clippy::too_many_arguments,
        reason = "wire request fields are intentionally explicit"
    )]
    pub fn new(
        capture_id: CaptureId,
        source_types: CaptureSourceTypes,
        cursor_mode: CaptureCursorMode,
        codec: VideoCodec,
        max_resolution: VideoResolution,
        max_fps: u16,
        target_bitrate_bps: u64,
    ) -> Result<Self, WorkerContractError> {
        if max_resolution.width() > MAX_CAPTURE_DIMENSION
            || max_resolution.height() > MAX_CAPTURE_DIMENSION
        {
            return Err(WorkerContractError::CaptureDimensionsTooLarge {
                width: max_resolution.width(),
                height: max_resolution.height(),
            });
        }
        if !(1..=MAX_CAPTURE_FPS).contains(&max_fps) {
            return Err(WorkerContractError::InvalidCaptureFps(max_fps));
        }
        if !(1..=MAX_TARGET_BITRATE_BPS).contains(&target_bitrate_bps) {
            return Err(WorkerContractError::InvalidTargetBitrate(
                target_bitrate_bps,
            ));
        }
        Ok(Self {
            capture_id,
            source: ScreenShareSource::SystemPicker,
            source_types,
            cursor_mode,
            codec,
            max_resolution,
            max_fps,
            target_bitrate_bps,
        })
    }

    pub const fn capture_id(self) -> CaptureId {
        self.capture_id
    }

    pub fn with_source(mut self, source: ScreenShareSource) -> Result<Self, WorkerContractError> {
        let valid = match source {
            ScreenShareSource::SystemPicker => true,
            ScreenShareSource::Display { .. } => self.source_types.includes_monitor(),
            ScreenShareSource::Window { owner_pid, .. } => {
                self.source_types.includes_window() && i32::try_from(owner_pid.get()).is_ok()
            }
            ScreenShareSource::WindowsDisplay { monitor, .. } => {
                self.source_types.includes_monitor() && monitor.get() <= i64::MAX as u64
            }
            ScreenShareSource::WindowsWindow { window, .. } => {
                self.source_types.includes_window() && window.get() <= i64::MAX as u64
            }
        };
        if !valid {
            return Err(WorkerContractError::InvalidSelectedSource);
        }
        self.source = source;
        Ok(self)
    }

    pub const fn source(self) -> ScreenShareSource {
        self.source
    }

    pub const fn source_types(self) -> CaptureSourceTypes {
        self.source_types
    }

    pub const fn cursor_mode(self) -> CaptureCursorMode {
        self.cursor_mode
    }

    pub const fn codec(self) -> VideoCodec {
        self.codec
    }

    pub const fn max_resolution(self) -> VideoResolution {
        self.max_resolution
    }

    pub const fn max_fps(self) -> u16 {
        self.max_fps
    }

    pub const fn target_bitrate_bps(self) -> u64 {
        self.target_bitrate_bps
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureStatus {
    Selecting,
    Starting,
    Capturing,
    Stopping,
    Stopped,
    SourceEnded,
}

/// Memory path used by the active native capture pipeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureMemoryPath {
    DmaBuf,
    Cpu,
    IoSurface,
    D3D11,
}

/// Facts queried from the active encoder, never inferred from the worker's operating system.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureEncoderInfo {
    implementation_id: Box<str>,
    codec: VideoCodec,
    acceleration: VideoAccelerationKind,
}

impl CaptureEncoderInfo {
    pub fn new(
        implementation_id: impl Into<Box<str>>,
        codec: VideoCodec,
        acceleration: VideoAccelerationKind,
    ) -> Result<Self, WorkerContractError> {
        let implementation_id = implementation_id.into();
        if implementation_id.is_empty()
            || implementation_id.len() > 256
            || implementation_id.chars().any(char::is_control)
        {
            return Err(WorkerContractError::InvalidEncoderImplementationId);
        }
        Ok(Self {
            implementation_id,
            codec,
            acceleration,
        })
    }

    pub fn implementation_id(&self) -> &str {
        &self.implementation_id
    }
    pub const fn codec(&self) -> VideoCodec {
        self.codec
    }
    pub const fn acceleration(&self) -> VideoAccelerationKind {
        self.acceleration
    }
}

/// Bounded, latest-value diagnostics for one active capture.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CapturePipelineMetrics {
    capture_arrivals: u64,
    admission_skips: u64,
    ring_full_drops: u64,
    surface_starvation_drops: u64,
    conversions_submitted: u64,
    conversions_completed: u64,
    frames_forwarded: u64,
    vpp_fallbacks: u64,
    cadence_frames_received: u64,
    cadence_buffer_overflow_drops: u64,
    cadence_buffer_depth: u64,
    cadence_rebuffer_events: u64,
    cadence_ticks: u64,
    cadence_scheduler_missed_ticks: u64,
    ticks_without_frame: u64,
    static_suppression_ticks: u64,
    frames_submitted: u64,
    encode_submit_total_us: u64,
    encode_submit_max_us: u64,
    encoder_poll_total_us: u64,
    encoder_poll_max_us: u64,
    deadline_lateness_max_us: u64,
    outputs_ready: u64,
    outputs_delivered: u64,
    delivery_drops: u64,
}

impl CapturePipelineMetrics {
    #[allow(
        clippy::too_many_arguments,
        reason = "fixed wire metrics are explicit and preserve their established field order"
    )]
    pub const fn new(
        capture_arrivals: u64,
        admission_skips: u64,
        ring_full_drops: u64,
        surface_starvation_drops: u64,
        conversions_submitted: u64,
        conversions_completed: u64,
        frames_forwarded: u64,
        vpp_fallbacks: u64,
        cadence_frames_received: u64,
        cadence_buffer_overflow_drops: u64,
        cadence_buffer_depth: u64,
        cadence_rebuffer_events: u64,
        cadence_ticks: u64,
        cadence_scheduler_missed_ticks: u64,
        ticks_without_frame: u64,
        static_suppression_ticks: u64,
        frames_submitted: u64,
        encode_submit_total_us: u64,
        encode_submit_max_us: u64,
        encoder_poll_total_us: u64,
        encoder_poll_max_us: u64,
        deadline_lateness_max_us: u64,
        outputs_ready: u64,
        outputs_delivered: u64,
        delivery_drops: u64,
    ) -> Self {
        Self {
            capture_arrivals,
            admission_skips,
            ring_full_drops,
            surface_starvation_drops,
            conversions_submitted,
            conversions_completed,
            frames_forwarded,
            vpp_fallbacks,
            cadence_frames_received,
            cadence_buffer_overflow_drops,
            cadence_buffer_depth,
            cadence_rebuffer_events,
            cadence_ticks,
            cadence_scheduler_missed_ticks,
            ticks_without_frame,
            static_suppression_ticks,
            frames_submitted,
            encode_submit_total_us,
            encode_submit_max_us,
            encoder_poll_total_us,
            encoder_poll_max_us,
            deadline_lateness_max_us,
            outputs_ready,
            outputs_delivered,
            delivery_drops,
        }
    }

    pub const fn capture_arrivals(self) -> u64 {
        self.capture_arrivals
    }

    pub const fn admission_skips(self) -> u64 {
        self.admission_skips
    }

    pub const fn ring_full_drops(self) -> u64 {
        self.ring_full_drops
    }

    pub const fn surface_starvation_drops(self) -> u64 {
        self.surface_starvation_drops
    }

    pub const fn conversions_submitted(self) -> u64 {
        self.conversions_submitted
    }

    pub const fn conversions_completed(self) -> u64 {
        self.conversions_completed
    }

    pub const fn frames_forwarded(self) -> u64 {
        self.frames_forwarded
    }

    pub const fn vpp_fallbacks(self) -> u64 {
        self.vpp_fallbacks
    }

    pub const fn cadence_frames_received(self) -> u64 {
        self.cadence_frames_received
    }

    pub const fn cadence_buffer_overflow_drops(self) -> u64 {
        self.cadence_buffer_overflow_drops
    }

    pub const fn cadence_buffer_depth(self) -> u64 {
        self.cadence_buffer_depth
    }

    pub const fn cadence_rebuffer_events(self) -> u64 {
        self.cadence_rebuffer_events
    }

    pub const fn cadence_ticks(self) -> u64 {
        self.cadence_ticks
    }

    pub const fn cadence_scheduler_missed_ticks(self) -> u64 {
        self.cadence_scheduler_missed_ticks
    }

    pub const fn ticks_without_frame(self) -> u64 {
        self.ticks_without_frame
    }

    pub const fn static_suppression_ticks(self) -> u64 {
        self.static_suppression_ticks
    }

    pub const fn frames_submitted(self) -> u64 {
        self.frames_submitted
    }

    pub const fn encode_submit_total_us(self) -> u64 {
        self.encode_submit_total_us
    }

    pub const fn encode_submit_max_us(self) -> u64 {
        self.encode_submit_max_us
    }

    pub const fn encoder_poll_total_us(self) -> u64 {
        self.encoder_poll_total_us
    }

    pub const fn encoder_poll_max_us(self) -> u64 {
        self.encoder_poll_max_us
    }

    pub const fn deadline_lateness_max_us(self) -> u64 {
        self.deadline_lateness_max_us
    }

    pub const fn outputs_ready(self) -> u64 {
        self.outputs_ready
    }

    pub const fn outputs_delivered(self) -> u64 {
        self.outputs_delivered
    }

    pub const fn delivery_drops(self) -> u64 {
        self.delivery_drops
    }
}

/// Bounded, latest-value diagnostics for one active capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaptureMetrics {
    memory_path: CaptureMemoryPath,
    resolution: VideoResolution,
    actual_fps_millihertz: u32,
    encoded_frames: u64,
    dropped_frames: u64,
    pipeline: CapturePipelineMetrics,
    macos: Option<tungstn_media::ScreenShareMacosMetrics>,
}

impl CaptureMetrics {
    pub const fn new(
        memory_path: CaptureMemoryPath,
        resolution: VideoResolution,
        actual_fps_millihertz: u32,
        encoded_frames: u64,
        dropped_frames: u64,
        pipeline: CapturePipelineMetrics,
    ) -> Self {
        Self {
            memory_path,
            resolution,
            actual_fps_millihertz,
            encoded_frames,
            dropped_frames,
            pipeline,
            macos: None,
        }
    }

    pub const fn memory_path(self) -> CaptureMemoryPath {
        self.memory_path
    }

    pub const fn resolution(self) -> VideoResolution {
        self.resolution
    }

    pub const fn actual_fps_millihertz(self) -> u32 {
        self.actual_fps_millihertz
    }

    pub const fn encoded_frames(self) -> u64 {
        self.encoded_frames
    }

    pub const fn dropped_frames(self) -> u64 {
        self.dropped_frames
    }

    pub const fn pipeline(self) -> CapturePipelineMetrics {
        self.pipeline
    }

    pub const fn macos(self) -> Option<tungstn_media::ScreenShareMacosMetrics> {
        self.macos
    }

    pub const fn with_macos(
        mut self,
        macos: Option<tungstn_media::ScreenShareMacosMetrics>,
    ) -> Self {
        self.macos = macos;
        self
    }
}

/// Sanitized worker failures. Driver and portal implementation strings never cross this boundary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerFaultCode {
    CaptureAlreadyActive,
    CaptureIdMismatch,
    UnsupportedPlatform,
    PortalUnavailable,
    PermissionDenied,
    SelectionCancelled,
    SourceEnded,
    CaptureFailed,
    EncoderUnavailable,
    ScreenAudioCaptureFailed,
    Internal,
}

/// Internal, worker-only resolution of an opaque renderer-facing source ID.
///
/// This descriptor may cross the private room/worker protocol, but is never projected through
/// Electron IPC. Keeping it here lets the LiveKit process remain completely unlinked from
/// PipeWire while preserving generation-bound source selection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerScreenAudioTarget {
    source_id: ScreenAudioSourceId,
    target_object: Box<str>,
    label: Box<str>,
}

impl WorkerScreenAudioTarget {
    pub fn new(
        source_id: ScreenAudioSourceId,
        target_object: impl Into<Box<str>>,
        label: impl Into<Box<str>>,
    ) -> Result<Self, WorkerContractError> {
        let target_object = target_object.into();
        if target_object.is_empty() || target_object.len() > MAX_SCREEN_AUDIO_TARGET_BYTES {
            return Err(WorkerContractError::InvalidScreenAudioTarget);
        }
        let label = label.into();
        if label.trim().is_empty() || label.len() > MAX_SCREEN_AUDIO_TARGET_BYTES {
            return Err(WorkerContractError::InvalidScreenAudioTarget);
        }
        Ok(Self {
            source_id,
            target_object,
            label,
        })
    }

    pub fn source_id(&self) -> &ScreenAudioSourceId {
        &self.source_id
    }

    pub fn target_object(&self) -> &str {
        &self.target_object
    }

    pub fn label(&self) -> &str {
        &self.label
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerScreenAudioInventory {
    generation: u64,
    candidates: Vec<ScreenAudioCandidate>,
    targets: Vec<WorkerScreenAudioTarget>,
}

impl WorkerScreenAudioInventory {
    pub fn new(
        generation: u64,
        candidates: Vec<ScreenAudioCandidate>,
        targets: Vec<WorkerScreenAudioTarget>,
    ) -> Result<Self, WorkerContractError> {
        if generation == 0 {
            return Err(WorkerContractError::ZeroScreenAudioInventoryGeneration);
        }
        if candidates.len() > MAX_SCREEN_AUDIO_CANDIDATES
            || targets.len() > MAX_SCREEN_AUDIO_CANDIDATES
        {
            return Err(WorkerContractError::TooManyScreenAudioCandidates);
        }
        if targets.iter().any(|target| {
            !candidates
                .iter()
                .any(|candidate| candidate.available() && candidate.id() == target.source_id())
        }) {
            return Err(WorkerContractError::UnmatchedScreenAudioTarget);
        }
        Ok(Self {
            generation,
            candidates,
            targets,
        })
    }

    pub const fn generation(&self) -> u64 {
        self.generation
    }

    pub fn candidates(&self) -> &[ScreenAudioCandidate] {
        &self.candidates
    }

    pub fn resolve(&self, source_id: &ScreenAudioSourceId) -> Option<WorkerScreenAudioTarget> {
        self.targets
            .iter()
            .find(|target| target.source_id() == source_id)
            .cloned()
    }

    pub fn into_parts(self) -> (u64, Vec<ScreenAudioCandidate>, Vec<WorkerScreenAudioTarget>) {
        (self.generation, self.candidates, self.targets)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenAudioCaptureStatus {
    Starting,
    Capturing,
    Stopping,
    Stopped,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RoomCommand {
    Hello {
        heartbeat_interval_ms: u32,
    },
    StartScreenShare(ScreenShareRequest),
    StopScreenShare {
        capture_id: CaptureId,
    },
    RequestKeyframe {
        capture_id: CaptureId,
    },
    SetRate {
        capture_id: CaptureId,
        target_bitrate_bps: u64,
        target_framerate_millihertz: u32,
    },
    DiscoverScreenAudio {
        inventory_generation: u64,
    },
    StartScreenAudio {
        capture_id: CaptureId,
        target: WorkerScreenAudioTarget,
    },
    StopScreenAudio {
        capture_id: CaptureId,
    },
    ProbeMediaCapabilities {
        probe_generation: u64,
    },
    Ping {
        nonce: u64,
    },
    Shutdown,
}

impl RoomCommand {
    pub fn hello(heartbeat_interval_ms: u32) -> Result<Self, WorkerContractError> {
        if !(1..=MAX_HEARTBEAT_INTERVAL_MS).contains(&heartbeat_interval_ms) {
            return Err(WorkerContractError::InvalidHeartbeatInterval(
                heartbeat_interval_ms,
            ));
        }
        Ok(Self::Hello {
            heartbeat_interval_ms,
        })
    }

    pub fn set_rate(
        capture_id: CaptureId,
        target_bitrate_bps: u64,
        target_framerate_millihertz: u32,
    ) -> Result<Self, WorkerContractError> {
        if !(1..=MAX_TARGET_BITRATE_BPS).contains(&target_bitrate_bps) {
            return Err(WorkerContractError::InvalidTargetBitrate(
                target_bitrate_bps,
            ));
        }
        let maximum = u32::from(MAX_CAPTURE_FPS) * 1_000;
        if !(1..=maximum).contains(&target_framerate_millihertz) {
            return Err(WorkerContractError::InvalidTargetFramerate(
                target_framerate_millihertz,
            ));
        }
        Ok(Self::SetRate {
            capture_id,
            target_bitrate_bps,
            target_framerate_millihertz,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct RoomCommandEnvelope {
    generation: WorkerGeneration,
    command: RoomCommand,
}

impl RoomCommandEnvelope {
    pub const fn new(generation: WorkerGeneration, command: RoomCommand) -> Self {
        Self {
            generation,
            command,
        }
    }

    pub const fn generation(&self) -> WorkerGeneration {
        self.generation
    }

    pub const fn command(&self) -> &RoomCommand {
        &self.command
    }

    pub fn into_command(self) -> RoomCommand {
        self.command
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum WorkerEvent {
    Ready {
        max_encoded_access_unit_bytes: u32,
    },
    CaptureStatus {
        capture_id: CaptureId,
        status: CaptureStatus,
    },
    CaptureMetrics {
        capture_id: CaptureId,
        // Low-rate diagnostics must not inflate every high-rate encoded-frame queue slot.
        metrics: Box<CaptureMetrics>,
    },
    CaptureEncoder {
        capture_id: CaptureId,
        encoder: CaptureEncoderInfo,
    },
    EncodedAccessUnit {
        capture_id: CaptureId,
        access_unit: EncodedAccessUnit,
    },
    ScreenAudioInventory(WorkerScreenAudioInventory),
    ScreenAudioStatus {
        capture_id: CaptureId,
        status: ScreenAudioCaptureStatus,
    },
    ScreenAudioFrame {
        capture_id: CaptureId,
        sequence: u64,
        capture_timestamp_us: u64,
        samples: Box<[i16]>,
    },
    MediaCapabilities {
        probe_generation: u64,
        capabilities: WorkerMediaCapabilities,
    },
    Pong {
        nonce: u64,
    },
    Fault {
        capture_id: Option<CaptureId>,
        code: WorkerFaultCode,
    },
    Stopped,
}

#[derive(Debug, PartialEq, Eq)]
pub struct WorkerEventEnvelope {
    generation: WorkerGeneration,
    event: WorkerEvent,
}

impl WorkerEventEnvelope {
    pub const fn new(generation: WorkerGeneration, event: WorkerEvent) -> Self {
        Self { generation, event }
    }

    pub const fn generation(&self) -> WorkerGeneration {
        self.generation
    }

    pub const fn event(&self) -> &WorkerEvent {
        &self.event
    }

    pub fn into_event(self) -> WorkerEvent {
        self.event
    }
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum WorkerContractError {
    #[error("selected capture source has an invalid identity or is not an allowed source type")]
    InvalidSelectedSource,
    #[error("encoder implementation ID is empty, oversized, or contains control characters")]
    InvalidEncoderImplementationId,
    #[error("worker generation must be non-zero")]
    ZeroWorkerGeneration,
    #[error("capture ID must be non-zero")]
    ZeroCaptureId,
    #[error("capture source bitset {0:#04x} is empty or contains unknown bits")]
    InvalidCaptureSourceTypes(u8),
    #[error("video codec bitset {0:#04x} contains unknown bits")]
    InvalidVideoCodecSet(u8),
    #[error("a publishable hardware codec was not present in the detected inventory")]
    UndetectedPublishableHardwareCodec,
    #[error("media capability probe generation must be non-zero")]
    ZeroMediaCapabilityProbeGeneration,
    #[error(
        "capture dimensions {width}x{height} exceed the supported {MAX_CAPTURE_DIMENSION}-pixel side"
    )]
    CaptureDimensionsTooLarge { width: u32, height: u32 },
    #[error("capture frame rate {0} is outside 1..={MAX_CAPTURE_FPS}")]
    InvalidCaptureFps(u16),
    #[error("target bitrate {0} is outside 1..={MAX_TARGET_BITRATE_BPS}")]
    InvalidTargetBitrate(u64),
    #[error("target frame rate {0} mHz is outside the supported range")]
    InvalidTargetFramerate(u32),
    #[error("screen-audio inventory generation must be non-zero")]
    ZeroScreenAudioInventoryGeneration,
    #[error("screen-audio inventory exceeds {MAX_SCREEN_AUDIO_CANDIDATES} candidates")]
    TooManyScreenAudioCandidates,
    #[error("screen-audio target descriptor is empty or oversized")]
    InvalidScreenAudioTarget,
    #[error("screen-audio target does not match an available candidate")]
    UnmatchedScreenAudioTarget,
    #[error("heartbeat interval {0} ms is outside 1..={MAX_HEARTBEAT_INTERVAL_MS}")]
    InvalidHeartbeatInterval(u32),
}

#[cfg(test)]
mod tests {
    use tungstn_media::{VideoCodec, VideoResolution};

    use super::{
        CaptureCursorMode, CaptureId, CaptureSourceTypes, MAX_CAPTURE_DIMENSION,
        ScreenShareRequest, VideoCodecSet, WorkerContractError, WorkerGeneration,
        WorkerMediaCapabilities, WorkerScreenCaptureBackend,
    };

    #[test]
    fn generation_capture_and_source_identifiers_are_fail_closed() {
        assert_eq!(
            WorkerGeneration::new(0),
            Err(WorkerContractError::ZeroWorkerGeneration)
        );
        assert_eq!(CaptureId::new(0), Err(WorkerContractError::ZeroCaptureId));
        assert!(matches!(
            CaptureSourceTypes::from_bits(0),
            Err(WorkerContractError::InvalidCaptureSourceTypes(0))
        ));
        assert!(matches!(
            CaptureSourceTypes::from_bits(0x80),
            Err(WorkerContractError::InvalidCaptureSourceTypes(0x80))
        ));
    }

    #[test]
    fn screen_share_requests_bound_resource_dimensions_and_rates() {
        let capture_id = CaptureId::new(1).expect("non-zero capture ID");
        let too_large = VideoResolution::new(MAX_CAPTURE_DIMENSION + 1, 1)
            .expect("portable resolution only rejects zero dimensions");
        assert!(matches!(
            ScreenShareRequest::new(
                capture_id,
                CaptureSourceTypes::MONITOR,
                CaptureCursorMode::Embedded,
                VideoCodec::H264,
                too_large,
                60,
                8_000_000,
            ),
            Err(WorkerContractError::CaptureDimensionsTooLarge { .. })
        ));
    }

    #[test]
    fn capability_snapshots_keep_detection_separate_from_publication() {
        let detected = VideoCodecSet::from_codecs([VideoCodec::H264, VideoCodec::Av1]);
        let publishable = VideoCodecSet::from_codecs([VideoCodec::H264]);
        let snapshot = WorkerMediaCapabilities::new(
            WorkerScreenCaptureBackend::LinuxPortalPipeWire,
            Some(5),
            Some(CaptureSourceTypes::MONITOR_AND_WINDOW),
            detected,
            publishable,
            VideoCodecSet::EMPTY,
            true,
        )
        .expect("publishable hardware codecs are detected");

        assert!(snapshot.capture_available());
        assert!(snapshot.hardware_zero_copy_eligible());
        assert!(
            snapshot
                .detected_hardware_codecs()
                .contains(VideoCodec::Av1)
        );
        assert!(
            !snapshot
                .publishable_hardware_codecs()
                .contains(VideoCodec::Av1)
        );
        assert_eq!(snapshot.detected_hardware_codecs().iter().count(), 2);

        assert!(matches!(
            WorkerMediaCapabilities::new(
                WorkerScreenCaptureBackend::LinuxPortalPipeWire,
                Some(5),
                Some(CaptureSourceTypes::MONITOR),
                VideoCodecSet::EMPTY,
                publishable,
                VideoCodecSet::EMPTY,
                true,
            ),
            Err(WorkerContractError::UndetectedPublishableHardwareCodec)
        ));
    }
}

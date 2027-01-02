use std::{
    any::Any,
    cell::{Cell, RefCell},
    fmt,
    os::fd::OwnedFd,
    panic::{self, AssertUnwindSafe},
    rc::Rc,
    sync::{
        Arc, Once,
        atomic::{AtomicU64, Ordering},
        mpsc as std_mpsc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use libspa as spa;
use pipewire as pw;
use spa::{param::ParamType, pod::Pod, utils::Direction};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tracing::{debug, info, warn};
use tungstn_media::EncodedAccessUnit;

use crate::{
    PortalCaptureError, PortalCaptureRequest, PortalCaptureSession, PortalStream,
    encoder::nvenc::{
        LinuxNvencEncoderError, LinuxNvencEncoderSession,
        cuda::CudaLibrary,
        vulkan_bridge::{VulkanDmaBufInventory, probe_vulkan_dma_buf_modifiers},
    },
};

mod frame;
mod lease;
mod modifiers;
mod nvenc;
mod params;
mod vaapi;

use frame::copy_cpu_frame;
pub use frame::{
    CaptureMemoryType, CaptureRegion, CaptureTransform, CpuVideoFrame, RawPixelFormat,
};
use lease::CapturedFrameLease;
pub use modifiers::{
    DRM_FORMAT_MOD_INVALID, DmaBufFormatModifiers, DmaBufModifier, DmaBufModifierProbeError,
    DmaBufModifierReport, probe_dma_buf_modifiers,
};
pub use nvenc::PipeWireNvencVideoConfig;
use nvenc::{NvencCaptureSink, NvencSinkOutcome};
use params::{
    FormatMemoryPolicy, FormatNegotiation, NegotiatedFormat, buffer_parameters, enum_formats,
    enum_formats_with_explicit_modifiers, enum_shared_memory_formats, parse_negotiated_format,
};
pub use vaapi::{
    PipeWireVaapiAv1Config, PipeWireVaapiH264Config, PipeWireVaapiVideoConfig, PipeWireVideoFrame,
};
use vaapi::{SinkOutcome, VaapiCaptureSink};

const MIN_CAPTURE_DIMENSION: u32 = 1;
const MAX_CAPTURE_DIMENSION: u32 = 16_384;
const MIN_CAPTURE_FPS: u32 = 1;
const MAX_CAPTURE_FPS: u32 = 240;
const MIN_FRAME_QUEUE_CAPACITY: usize = 1;
const MAX_FRAME_QUEUE_CAPACITY: usize = 16;

/// Validated bounds for PipeWire raw-video negotiation and buffering.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PipeWireCaptureOptions {
    max_width: u32,
    max_height: u32,
    max_fps: u32,
    frame_queue_capacity: usize,
}

impl PipeWireCaptureOptions {
    pub fn new(
        max_width: u32,
        max_height: u32,
        max_fps: u32,
        frame_queue_capacity: usize,
    ) -> Result<Self, PipeWireCaptureError> {
        let options = Self {
            max_width,
            max_height,
            max_fps,
            frame_queue_capacity,
        };
        options.validate()?;
        Ok(options)
    }

    pub fn max_width(self) -> u32 {
        self.max_width
    }

    pub fn max_height(self) -> u32 {
        self.max_height
    }

    pub fn max_fps(self) -> u32 {
        self.max_fps
    }

    pub fn frame_queue_capacity(self) -> usize {
        self.frame_queue_capacity
    }

    fn validate(self) -> Result<(), PipeWireCaptureError> {
        if !(MIN_CAPTURE_DIMENSION..=MAX_CAPTURE_DIMENSION).contains(&self.max_width)
            || !(MIN_CAPTURE_DIMENSION..=MAX_CAPTURE_DIMENSION).contains(&self.max_height)
        {
            return Err(PipeWireCaptureError::InvalidCaptureDimensions {
                width: self.max_width,
                height: self.max_height,
                maximum: MAX_CAPTURE_DIMENSION,
            });
        }
        if !(MIN_CAPTURE_FPS..=MAX_CAPTURE_FPS).contains(&self.max_fps) {
            return Err(PipeWireCaptureError::InvalidCaptureFps {
                fps: self.max_fps,
                maximum: MAX_CAPTURE_FPS,
            });
        }
        if !(MIN_FRAME_QUEUE_CAPACITY..=MAX_FRAME_QUEUE_CAPACITY)
            .contains(&self.frame_queue_capacity)
        {
            return Err(PipeWireCaptureError::InvalidFrameQueueCapacity {
                capacity: self.frame_queue_capacity,
                maximum: MAX_FRAME_QUEUE_CAPACITY,
            });
        }
        Ok(())
    }

    fn with_native_source_dimensions(self) -> Self {
        Self {
            max_width: MAX_CAPTURE_DIMENSION,
            max_height: MAX_CAPTURE_DIMENSION,
            ..self
        }
    }
}

impl Default for PipeWireCaptureOptions {
    fn default() -> Self {
        Self {
            max_width: 7_680,
            max_height: 4_320,
            max_fps: 60,
            frame_queue_capacity: 3,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PipeWireCaptureState {
    Connecting,
    Negotiating,
    Paused,
    Streaming,
    Stopping,
    SourceEnded,
    Stopped,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PipeWireCaptureStatus {
    pub state: PipeWireCaptureState,
    pub target_node_id: u32,
    pub target_serial: Option<u64>,
    pub format: Option<RawPixelFormat>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub framerate: Option<(u32, u32)>,
    pub drm_modifier: Option<u64>,
    pub memory_type: Option<CaptureMemoryType>,
    pub dropped_frames: u64,
    pub error: Option<String>,
}

/// Cumulative stage counters for the active hardware video pipeline.
///
/// These counters are intentionally lock-free so observing capture health cannot perturb the
/// PipeWire callback or the independent encoder cadence thread.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PipeWireVideoPipelineMetrics {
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

#[derive(Default)]
struct VideoPipelineCounters {
    capture_arrivals: AtomicU64,
    admission_skips: AtomicU64,
    ring_full_drops: AtomicU64,
    surface_starvation_drops: AtomicU64,
    conversions_submitted: AtomicU64,
    conversions_completed: AtomicU64,
    frames_forwarded: AtomicU64,
    vpp_fallbacks: AtomicU64,
    cadence_frames_received: AtomicU64,
    cadence_buffer_overflow_drops: AtomicU64,
    cadence_buffer_depth: AtomicU64,
    cadence_rebuffer_events: AtomicU64,
    cadence_ticks: AtomicU64,
    cadence_scheduler_missed_ticks: AtomicU64,
    ticks_without_frame: AtomicU64,
    static_suppression_ticks: AtomicU64,
    frames_submitted: AtomicU64,
    encode_submit_total_us: AtomicU64,
    encode_submit_max_us: AtomicU64,
    encoder_poll_total_us: AtomicU64,
    encoder_poll_max_us: AtomicU64,
    deadline_lateness_max_us: AtomicU64,
    outputs_ready: AtomicU64,
    outputs_delivered: AtomicU64,
    delivery_drops: AtomicU64,
}

impl VideoPipelineCounters {
    fn snapshot(&self) -> PipeWireVideoPipelineMetrics {
        PipeWireVideoPipelineMetrics {
            capture_arrivals: self.capture_arrivals.load(Ordering::Relaxed),
            admission_skips: self.admission_skips.load(Ordering::Relaxed),
            ring_full_drops: self.ring_full_drops.load(Ordering::Relaxed),
            surface_starvation_drops: self.surface_starvation_drops.load(Ordering::Relaxed),
            conversions_submitted: self.conversions_submitted.load(Ordering::Relaxed),
            conversions_completed: self.conversions_completed.load(Ordering::Relaxed),
            frames_forwarded: self.frames_forwarded.load(Ordering::Relaxed),
            vpp_fallbacks: self.vpp_fallbacks.load(Ordering::Relaxed),
            cadence_frames_received: self.cadence_frames_received.load(Ordering::Relaxed),
            cadence_buffer_overflow_drops: self
                .cadence_buffer_overflow_drops
                .load(Ordering::Relaxed),
            cadence_buffer_depth: self.cadence_buffer_depth.load(Ordering::Relaxed),
            cadence_rebuffer_events: self.cadence_rebuffer_events.load(Ordering::Relaxed),
            cadence_ticks: self.cadence_ticks.load(Ordering::Relaxed),
            cadence_scheduler_missed_ticks: self
                .cadence_scheduler_missed_ticks
                .load(Ordering::Relaxed),
            ticks_without_frame: self.ticks_without_frame.load(Ordering::Relaxed),
            static_suppression_ticks: self.static_suppression_ticks.load(Ordering::Relaxed),
            frames_submitted: self.frames_submitted.load(Ordering::Relaxed),
            encode_submit_total_us: self.encode_submit_total_us.load(Ordering::Relaxed),
            encode_submit_max_us: self.encode_submit_max_us.load(Ordering::Relaxed),
            encoder_poll_total_us: self.encoder_poll_total_us.load(Ordering::Relaxed),
            encoder_poll_max_us: self.encoder_poll_max_us.load(Ordering::Relaxed),
            deadline_lateness_max_us: self.deadline_lateness_max_us.load(Ordering::Relaxed),
            outputs_ready: self.outputs_ready.load(Ordering::Relaxed),
            outputs_delivered: self.outputs_delivered.load(Ordering::Relaxed),
            delivery_drops: self.delivery_drops.load(Ordering::Relaxed),
        }
    }
}

impl PipeWireCaptureStatus {
    fn connecting(target_node_id: u32) -> Self {
        Self {
            state: PipeWireCaptureState::Connecting,
            target_node_id,
            target_serial: None,
            format: None,
            width: None,
            height: None,
            framerate: None,
            drm_modifier: None,
            memory_type: None,
            dropped_frames: 0,
            error: None,
        }
    }
}

#[derive(Debug, Error)]
pub enum PipeWireCaptureError {
    #[error(transparent)]
    Portal(#[from] PortalCaptureError),
    #[error("capture dimensions {width}x{height} are invalid; each side must be 1..={maximum}")]
    InvalidCaptureDimensions {
        width: u32,
        height: u32,
        maximum: u32,
    },
    #[error("capture frame rate {fps} is invalid; expected 1..={maximum}")]
    InvalidCaptureFps { fps: u32, maximum: u32 },
    #[error("capture frame queue capacity {capacity} is invalid; expected 1..={maximum}")]
    InvalidFrameQueueCapacity { capacity: usize, maximum: usize },
    #[error("failed to spawn the PipeWire capture thread: {0}")]
    ThreadSpawn(#[source] std::io::Error),
    #[error("PipeWire capture startup task failed: {0}")]
    StartupTask(#[source] tokio::task::JoinError),
    #[error("PipeWire capture thread ended before reporting startup")]
    StartupChannelClosed,
    #[error("restricted PipeWire remote does not expose selected node {0}")]
    SourceNodeUnavailable(u32),
    #[error("PipeWire node {node_id} has invalid object.serial value {value:?}")]
    InvalidObjectSerial { node_id: u32, value: String },
    #[error("PipeWire selected unsupported raw format {0}")]
    UnsupportedRawFormat(u32),
    #[error("PipeWire negotiated invalid frame dimensions {width}x{height}")]
    InvalidNegotiatedDimensions { width: u32, height: u32 },
    #[error("PipeWire negotiated frame size exceeds the configured capture bounds")]
    NegotiatedFrameTooLarge,
    #[error("PipeWire capture thread panicked")]
    CaptureThreadPanicked,
    #[error("PipeWire {operation} callback panicked: {detail}")]
    CaptureCallbackPanicked {
        operation: &'static str,
        detail: String,
    },
    #[error("Linux NVENC capture startup requires fallback to VA-API: {detail}")]
    NvencFallbackRequired { detail: String },
    #[error("PipeWire {operation} failed: {detail}")]
    Operation {
        operation: &'static str,
        detail: String,
    },
}

impl PipeWireCaptureError {
    /// Returns `true` when this NVENC startup error should trigger automatic fallback to VA-API.
    pub const fn is_nvenc_fallback_eligible(&self) -> bool {
        matches!(self, Self::NvencFallbackRequired { .. })
    }

    fn operation(operation: &'static str, error: impl fmt::Debug) -> Self {
        Self::Operation {
            operation,
            detail: format!("{error:?}"),
        }
    }

    fn detail(operation: &'static str, detail: impl Into<String>) -> Self {
        Self::Operation {
            operation,
            detail: detail.into(),
        }
    }
}

enum CaptureCommand {
    Stop,
    RequestKeyframe,
    SetRate {
        bitrate_bps: u64,
        framerate: u32,
    },
    SetRateMillihertz {
        bitrate_bps: u64,
        framerate_millihertz: u32,
    },
}

/// Owns one portal session, restricted PipeWire connection, and bounded CPU frame receiver.
pub struct PipeWireCaptureSession {
    core: PipeWireSessionCore,
    frame_rx: mpsc::Receiver<CpuVideoFrame>,
}

struct PipeWireSessionCore {
    portal: Option<PortalCaptureSession>,
    source: PortalStream,
    command_tx: Option<pw::channel::Sender<CaptureCommand>>,
    status_rx: watch::Receiver<PipeWireCaptureStatus>,
    video_pipeline_counters: Option<Arc<VideoPipelineCounters>>,
    capture_thread: Option<JoinHandle<()>>,
}

impl PipeWireCaptureSession {
    pub async fn open(
        request: PortalCaptureRequest,
        options: PipeWireCaptureOptions,
    ) -> Result<Self, PipeWireCaptureError> {
        let portal = PortalCaptureSession::open(request).await?;
        Self::from_portal(portal, options).await
    }

    pub async fn from_portal(
        portal: PortalCaptureSession,
        options: PipeWireCaptureOptions,
    ) -> Result<Self, PipeWireCaptureError> {
        let (frame_tx, frame_rx) = mpsc::channel(options.frame_queue_capacity());
        let core =
            PipeWireSessionCore::start(portal, options, CaptureSinkConfig::Cpu { frame_tx }, None)
                .await?;
        Ok(Self { core, frame_rx })
    }

    pub fn source(&self) -> &PortalStream {
        self.core.source()
    }

    pub fn status(&self) -> PipeWireCaptureStatus {
        self.core.status()
    }

    pub fn subscribe_status(&self) -> watch::Receiver<PipeWireCaptureStatus> {
        self.core.subscribe_status()
    }

    pub async fn recv_frame(&mut self) -> Option<CpuVideoFrame> {
        self.frame_rx.recv().await
    }

    pub fn try_recv_frame(&mut self) -> Result<CpuVideoFrame, mpsc::error::TryRecvError> {
        self.frame_rx.try_recv()
    }

    pub async fn shutdown(&mut self) -> Result<(), PipeWireCaptureError> {
        self.core.shutdown().await
    }
}

impl fmt::Debug for PipeWireCaptureSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PipeWireCaptureSession")
            .field("core", &self.core)
            .finish_non_exhaustive()
    }
}

/// Hardware-preferred PipeWire capture with encoded video or an explicit CPU fallback frame.
pub struct PipeWireVideoCaptureSession {
    core: PipeWireSessionCore,
    frame_rx: mpsc::Receiver<PipeWireVideoFrame>,
}

impl PipeWireVideoCaptureSession {
    pub async fn open(
        request: PortalCaptureRequest,
        options: PipeWireCaptureOptions,
        config: impl Into<PipeWireVaapiVideoConfig>,
    ) -> Result<Self, PipeWireCaptureError> {
        let config = config.into();
        let modifiers = probe_dma_buf_modifiers(config.render_node()).map_err(|error| {
            PipeWireCaptureError::operation("DMA-BUF modifier discovery", error)
        })?;
        if modifiers.formats().is_empty() {
            return Err(PipeWireCaptureError::detail(
                "hardware screen capture",
                "the GPU exposes no DMA-BUF modifiers that the EGL conversion bridge can import as regular textures",
            ));
        }
        let portal = PortalCaptureSession::open(request).await?;
        Self::from_portal(portal, options, config, modifiers).await
    }

    pub async fn from_portal(
        portal: PortalCaptureSession,
        options: PipeWireCaptureOptions,
        config: impl Into<PipeWireVaapiVideoConfig>,
        modifiers: DmaBufModifierReport,
    ) -> Result<Self, PipeWireCaptureError> {
        let config = config.into();
        let options = options.with_native_source_dimensions();
        if modifiers.render_node() != config.render_node() {
            return Err(PipeWireCaptureError::detail(
                "DMA-BUF modifier discovery",
                "modifier report belongs to a different DRM render node",
            ));
        }
        let (frame_tx, frame_rx) = mpsc::channel(options.frame_queue_capacity());
        let sink = CaptureSinkConfig::Vaapi {
            config,
            frame_tx,
            counters: Arc::new(VideoPipelineCounters::default()),
        };
        let core = PipeWireSessionCore::start(
            portal,
            options,
            sink,
            Some(CaptureModifiers::Vaapi(modifiers)),
        )
        .await?;
        Ok(Self { core, frame_rx })
    }

    pub fn source(&self) -> &PortalStream {
        self.core.source()
    }

    pub fn status(&self) -> PipeWireCaptureStatus {
        self.core.status()
    }

    pub fn subscribe_status(&self) -> watch::Receiver<PipeWireCaptureStatus> {
        self.core.subscribe_status()
    }

    pub fn pipeline_metrics(&self) -> PipeWireVideoPipelineMetrics {
        self.core.video_pipeline_metrics()
    }

    pub async fn recv_frame(&mut self) -> Option<PipeWireVideoFrame> {
        self.frame_rx.recv().await
    }

    pub fn try_recv_frame(&mut self) -> Result<PipeWireVideoFrame, mpsc::error::TryRecvError> {
        self.frame_rx.try_recv()
    }

    pub fn request_keyframe(&self) {
        self.core.send_command(CaptureCommand::RequestKeyframe);
    }

    pub fn set_rate(&self, bitrate_bps: u64, framerate: u32) -> Result<(), PipeWireCaptureError> {
        if bitrate_bps == 0 {
            return Err(PipeWireCaptureError::detail(
                "hardware video tuning",
                "bitrate must be non-zero",
            ));
        }
        if !(MIN_CAPTURE_FPS..=MAX_CAPTURE_FPS).contains(&framerate) {
            return Err(PipeWireCaptureError::InvalidCaptureFps {
                fps: framerate,
                maximum: MAX_CAPTURE_FPS,
            });
        }
        self.core.send_command(CaptureCommand::SetRate {
            bitrate_bps,
            framerate,
        });
        Ok(())
    }

    pub async fn shutdown(&mut self) -> Result<(), PipeWireCaptureError> {
        self.core.shutdown().await
    }
}

impl fmt::Debug for PipeWireVideoCaptureSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PipeWireVideoCaptureSession")
            .field("core", &self.core)
            .finish_non_exhaustive()
    }
}

/// Error returned by [`PipeWireNvencVideoCaptureSession::try_from_portal`], preserving the active
/// [`PortalCaptureSession`] when NVENC startup hits a fallback-eligible driver condition
/// (`SessionLimitOrOom`, `DeviceLost`, or `InvalidApiVersion`) so VA-API can start without a
/// second portal picker prompt.
pub enum NvencPortalStartError {
    FallbackToVaapi {
        portal: Box<PortalCaptureSession>,
        error: PipeWireCaptureError,
    },
    Fatal(PipeWireCaptureError),
}

impl fmt::Debug for NvencPortalStartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FallbackToVaapi { error, .. } => f
                .debug_struct("FallbackToVaapi")
                .field("error", error)
                .finish_non_exhaustive(),
            Self::Fatal(error) => f.debug_tuple("Fatal").field(error).finish(),
        }
    }
}

/// Hybrid zero-copy PipeWire-to-NVENC capture session emitting normalized [`EncodedAccessUnit`]s.
///
/// Prefers explicit Vulkan-verified DMA-BUF modifiers (never advertising `DRM_FORMAT_MOD_INVALID`)
/// and transparently falls back to shared memory via one-shot `stream.update_params` renegotiation
/// (zero portal re-prompt) on `nvidia-drm.modeset=0` or cross-GPU hybrid DMA-BUF rejection.
pub struct PipeWireNvencVideoCaptureSession {
    core: PipeWireSessionCore,
    frame_rx: mpsc::Receiver<EncodedAccessUnit>,
}

impl PipeWireNvencVideoCaptureSession {
    /// Preflight NVENC session availability, discover Vulkan DMA-BUF modifiers (non-fatally), open
    /// the XDG ScreenCast portal, and start PipeWire-to-NVENC capture.
    pub async fn open(
        request: PortalCaptureRequest,
        options: PipeWireCaptureOptions,
        config: PipeWireNvencVideoConfig,
    ) -> Result<Self, PipeWireCaptureError> {
        let modifiers =
            tokio::task::spawn_blocking(move || preflight_nvenc_and_discover_modifiers(config))
                .await
                .map_err(PipeWireCaptureError::StartupTask)??;
        let portal = PortalCaptureSession::open(request).await?;
        Self::from_portal_with_modifiers(portal, options, config, modifiers).await
    }

    /// Start PipeWire-to-NVENC capture on an already-opened [`PortalCaptureSession`].
    ///
    /// Checks NVENC session availability before taking the restricted PipeWire remote; on
    /// `SessionLimitOrOom`, `DeviceLost`, or `InvalidApiVersion`, returns the untouched `portal`
    /// inside [`NvencPortalStartError::FallbackToVaapi`] so the caller can switch straight to
    /// VA-API without re-prompting the user.
    pub async fn try_from_portal(
        portal: PortalCaptureSession,
        options: PipeWireCaptureOptions,
        config: PipeWireNvencVideoConfig,
    ) -> Result<Self, NvencPortalStartError> {
        let preflight =
            tokio::task::spawn_blocking(move || preflight_nvenc_and_discover_modifiers(config))
                .await
                .map_err(PipeWireCaptureError::StartupTask);
        let modifiers = match preflight {
            Ok(Ok(modifiers)) => modifiers,
            Ok(Err(error)) if error.is_nvenc_fallback_eligible() => {
                return Err(NvencPortalStartError::FallbackToVaapi {
                    portal: Box::new(portal),
                    error,
                });
            }
            Ok(Err(error)) | Err(error) => {
                let mut portal = portal;
                let _ = portal.close().await;
                return Err(NvencPortalStartError::Fatal(error));
            }
        };
        Self::from_portal_with_modifiers(portal, options, config, modifiers)
            .await
            .map_err(NvencPortalStartError::Fatal)
    }

    async fn from_portal_with_modifiers(
        portal: PortalCaptureSession,
        options: PipeWireCaptureOptions,
        config: PipeWireNvencVideoConfig,
        modifiers: VulkanDmaBufInventory,
    ) -> Result<Self, PipeWireCaptureError> {
        let options = options.with_native_source_dimensions();
        let (frame_tx, frame_rx) = mpsc::channel(options.frame_queue_capacity());
        let sink = CaptureSinkConfig::Nvenc {
            config,
            frame_tx,
            counters: Arc::new(VideoPipelineCounters::default()),
        };
        let core = PipeWireSessionCore::start(
            portal,
            options,
            sink,
            Some(CaptureModifiers::Nvenc(modifiers)),
        )
        .await?;
        Ok(Self { core, frame_rx })
    }

    pub fn source(&self) -> &PortalStream {
        self.core.source()
    }

    pub fn status(&self) -> PipeWireCaptureStatus {
        self.core.status()
    }

    pub fn subscribe_status(&self) -> watch::Receiver<PipeWireCaptureStatus> {
        self.core.subscribe_status()
    }

    pub fn pipeline_metrics(&self) -> PipeWireVideoPipelineMetrics {
        self.core.video_pipeline_metrics()
    }

    pub async fn recv_frame(&mut self) -> Option<EncodedAccessUnit> {
        self.frame_rx.recv().await
    }

    pub fn try_recv_frame(&mut self) -> Result<EncodedAccessUnit, mpsc::error::TryRecvError> {
        self.frame_rx.try_recv()
    }

    pub fn request_keyframe(&self) {
        self.core.send_command(CaptureCommand::RequestKeyframe);
    }

    pub fn set_rate(
        &self,
        bitrate_bps: u64,
        framerate_millihertz: u32,
    ) -> Result<(), PipeWireCaptureError> {
        if bitrate_bps == 0 {
            return Err(PipeWireCaptureError::detail(
                "NVENC video tuning",
                "bitrate must be non-zero",
            ));
        }
        let fps_ceil = framerate_millihertz.div_ceil(1_000);
        if !(MIN_CAPTURE_FPS..=MAX_CAPTURE_FPS).contains(&fps_ceil) {
            return Err(PipeWireCaptureError::InvalidCaptureFps {
                fps: fps_ceil,
                maximum: MAX_CAPTURE_FPS,
            });
        }
        self.core.send_command(CaptureCommand::SetRateMillihertz {
            bitrate_bps,
            framerate_millihertz,
        });
        Ok(())
    }

    pub async fn shutdown(&mut self) -> Result<(), PipeWireCaptureError> {
        self.core.shutdown().await
    }
}

impl fmt::Debug for PipeWireNvencVideoCaptureSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PipeWireNvencVideoCaptureSession")
            .field("core", &self.core)
            .finish_non_exhaustive()
    }
}

fn preflight_nvenc_and_discover_modifiers(
    config: PipeWireNvencVideoConfig,
) -> Result<VulkanDmaBufInventory, PipeWireCaptureError> {
    LinuxNvencEncoderSession::preflight_session_available(config.codec(), config.cuda_ordinal())
        .map_err(map_nvenc_startup_error)?;
    let cuda = CudaLibrary::load()
        .map_err(|error| PipeWireCaptureError::operation("CUDA library load", error))?;
    let ctx = cuda
        .retain_primary_context(config.cuda_ordinal())
        .map_err(|error| PipeWireCaptureError::operation("CUDA context retain", error))?;
    // Non-fatal: returns empty inventory if `nvidia-drm.modeset=0` or Vulkan DMA-BUF extensions
    // are absent, letting PipeWire negotiate SHM cleanly.
    Ok(probe_vulkan_dma_buf_modifiers(ctx.uuid()))
}

fn map_nvenc_startup_error(error: LinuxNvencEncoderError) -> PipeWireCaptureError {
    if error.is_vaapi_fallback_eligible() {
        PipeWireCaptureError::NvencFallbackRequired {
            detail: error.to_string(),
        }
    } else {
        PipeWireCaptureError::operation("Linux NVENC startup", error)
    }
}

enum CaptureModifiers {
    Vaapi(DmaBufModifierReport),
    Nvenc(VulkanDmaBufInventory),
}

enum CaptureSink {
    Cpu {
        frame_tx: mpsc::Sender<CpuVideoFrame>,
    },
    Vaapi(Box<VaapiCaptureSink>),
    Nvenc(Box<NvencCaptureSink>),
}

enum CaptureSinkConfig {
    Cpu {
        frame_tx: mpsc::Sender<CpuVideoFrame>,
    },
    Vaapi {
        config: PipeWireVaapiVideoConfig,
        frame_tx: mpsc::Sender<PipeWireVideoFrame>,
        counters: Arc<VideoPipelineCounters>,
    },
    Nvenc {
        config: PipeWireNvencVideoConfig,
        frame_tx: mpsc::Sender<EncodedAccessUnit>,
        counters: Arc<VideoPipelineCounters>,
    },
}

impl CaptureSinkConfig {
    fn video_pipeline_counters(&self) -> Option<Arc<VideoPipelineCounters>> {
        match self {
            Self::Cpu { .. } => None,
            Self::Vaapi { counters, .. } | Self::Nvenc { counters, .. } => {
                Some(Arc::clone(counters))
            }
        }
    }

    fn into_sink(self, options: PipeWireCaptureOptions) -> CaptureSink {
        match self {
            Self::Cpu { frame_tx } => CaptureSink::Cpu { frame_tx },
            Self::Vaapi {
                config,
                frame_tx,
                counters,
            } => CaptureSink::Vaapi(Box::new(VaapiCaptureSink::new(
                config, options, frame_tx, counters,
            ))),
            Self::Nvenc {
                config,
                frame_tx,
                counters,
            } => CaptureSink::Nvenc(Box::new(NvencCaptureSink::new(
                config, options, frame_tx, counters,
            ))),
        }
    }
}

impl PipeWireSessionCore {
    async fn start(
        mut portal: PortalCaptureSession,
        options: PipeWireCaptureOptions,
        sink: CaptureSinkConfig,
        modifiers: Option<CaptureModifiers>,
    ) -> Result<Self, PipeWireCaptureError> {
        options.validate()?;
        let video_pipeline_counters = sink.video_pipeline_counters();
        let source = portal.stream().clone();
        let remote = portal.take_pipewire_remote()?;
        let target_node_id = source.pipewire_node_id();
        let (command_tx, command_rx) = pw::channel::channel();
        let (status_tx, status_rx) =
            watch::channel(PipeWireCaptureStatus::connecting(target_node_id));
        let (startup_tx, startup_rx) = std_mpsc::channel();

        let thread_source = source.clone();
        let capture_thread = match thread::Builder::new()
            .name("tungstn-pipewire-capture".to_owned())
            .spawn(move || {
                capture_thread_main(CaptureThreadLaunch {
                    remote,
                    source: thread_source,
                    options,
                    command_rx,
                    sink_config: sink,
                    modifiers,
                    status_tx,
                    startup_tx,
                });
            }) {
            Ok(thread) => thread,
            Err(error) => {
                if let Err(close_error) = portal.close().await {
                    warn!(%close_error, "failed to close portal after PipeWire thread spawn failure");
                }
                return Err(PipeWireCaptureError::ThreadSpawn(error));
            }
        };

        let mut core = Self {
            portal: Some(portal),
            source,
            command_tx: Some(command_tx),
            status_rx,
            video_pipeline_counters,
            capture_thread: Some(capture_thread),
        };

        let startup = tokio::task::spawn_blocking(move || startup_rx.recv())
            .await
            .map_err(PipeWireCaptureError::StartupTask)?;
        match startup {
            Ok(Ok(())) => Ok(core),
            Ok(Err(error)) => {
                core.cleanup_failed_start().await;
                Err(error)
            }
            Err(_) => {
                core.cleanup_failed_start().await;
                Err(PipeWireCaptureError::StartupChannelClosed)
            }
        }
    }

    pub(crate) fn source(&self) -> &PortalStream {
        &self.source
    }

    pub(crate) fn status(&self) -> PipeWireCaptureStatus {
        self.status_rx.borrow().clone()
    }

    pub(crate) fn subscribe_status(&self) -> watch::Receiver<PipeWireCaptureStatus> {
        self.status_rx.clone()
    }

    fn video_pipeline_metrics(&self) -> PipeWireVideoPipelineMetrics {
        self.video_pipeline_counters
            .as_ref()
            .map_or_else(PipeWireVideoPipelineMetrics::default, |counters| {
                counters.snapshot()
            })
    }

    async fn shutdown(&mut self) -> Result<(), PipeWireCaptureError> {
        self.request_stop();
        let thread_result = if let Some(capture_thread) = self.capture_thread.take() {
            Some(
                tokio::task::spawn_blocking(move || capture_thread.join())
                    .await
                    .map_err(PipeWireCaptureError::StartupTask)?,
            )
        } else {
            None
        };

        let portal_result = if let Some(portal) = self.portal.as_mut() {
            portal.close().await.map_err(PipeWireCaptureError::Portal)
        } else {
            Ok(())
        };
        self.portal.take();

        if matches!(thread_result, Some(Err(_))) {
            return Err(PipeWireCaptureError::CaptureThreadPanicked);
        }
        portal_result
    }

    async fn cleanup_failed_start(&mut self) {
        if let Err(error) = self.shutdown().await {
            warn!(%error, "failed to clean up unsuccessful PipeWire capture startup");
        }
    }

    fn request_stop(&mut self) {
        if let Some(command_tx) = self.command_tx.take() {
            let _ = command_tx.send(CaptureCommand::Stop);
        }
    }

    fn send_command(&self, command: CaptureCommand) {
        if let Some(command_tx) = &self.command_tx {
            let _ = command_tx.send(command);
        }
    }
}

impl fmt::Debug for PipeWireSessionCore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PipeWireSessionCore")
            .field("source", &self.source)
            .field("status", &self.status())
            .field("running", &self.capture_thread.is_some())
            .finish_non_exhaustive()
    }
}

impl Drop for PipeWireSessionCore {
    fn drop(&mut self) {
        self.request_stop();
    }
}

static PIPEWIRE_INIT: Once = Once::new();

struct CaptureThreadLaunch {
    remote: OwnedFd,
    source: PortalStream,
    options: PipeWireCaptureOptions,
    command_rx: pw::channel::Receiver<CaptureCommand>,
    sink_config: CaptureSinkConfig,
    modifiers: Option<CaptureModifiers>,
    status_tx: watch::Sender<PipeWireCaptureStatus>,
    startup_tx: std_mpsc::Sender<Result<(), PipeWireCaptureError>>,
}

struct CaptureThreadSignals {
    status_tx: watch::Sender<PipeWireCaptureStatus>,
    startup_tx: std_mpsc::Sender<Result<(), PipeWireCaptureError>>,
}

fn capture_thread_main(launch: CaptureThreadLaunch) {
    PIPEWIRE_INIT.call_once(pw::init);
    let CaptureThreadLaunch {
        remote,
        source,
        options,
        command_rx,
        sink_config,
        modifiers,
        status_tx,
        startup_tx,
    } = launch;
    let sink = sink_config.into_sink(options);
    let signals = CaptureThreadSignals {
        status_tx: status_tx.clone(),
        startup_tx: startup_tx.clone(),
    };
    if let Err(error) = run_capture_thread(
        remote, &source, options, command_rx, sink, modifiers, &signals,
    ) {
        set_failed_status(&status_tx, &error);
        let _ = startup_tx.send(Err(error));
    }
}

fn run_capture_thread(
    remote: OwnedFd,
    source: &PortalStream,
    options: PipeWireCaptureOptions,
    command_rx: pw::channel::Receiver<CaptureCommand>,
    sink: CaptureSink,
    modifiers: Option<CaptureModifiers>,
    signals: &CaptureThreadSignals,
) -> Result<(), PipeWireCaptureError> {
    let status_tx = &signals.status_tx;
    let startup_tx = &signals.startup_tx;
    let target_node_id = source.pipewire_node_id();
    let mainloop = pw::main_loop::MainLoopRc::new(None)
        .map_err(|error| PipeWireCaptureError::operation("main-loop creation", error))?;
    let context = pw::context::ContextRc::new(&mainloop, None)
        .map_err(|error| PipeWireCaptureError::operation("context creation", error))?;
    let core = context
        .connect_fd_rc(remote, None)
        .map_err(|error| PipeWireCaptureError::operation("restricted-remote connection", error))?;

    let stopped = Rc::new(Cell::new(false));
    let source_removed = Rc::new(Cell::new(false));
    let runtime_error = Rc::new(RefCell::new(None::<String>));
    let controls = Rc::new(PendingCaptureControls::default());
    let control_loop = mainloop.clone();
    let control_stopped = Rc::clone(&stopped);
    let control_status = status_tx.clone();
    let pending_controls = Rc::clone(&controls);
    let _control_listener = command_rx.attach(mainloop.loop_(), move |command| match command {
        CaptureCommand::Stop => {
            control_stopped.set(true);
            control_status.send_modify(|status| status.state = PipeWireCaptureState::Stopping);
            control_loop.quit();
        }
        CaptureCommand::RequestKeyframe => pending_controls.request_keyframe.set(true),
        CaptureCommand::SetRate {
            bitrate_bps,
            framerate,
        } => pending_controls.rate.set(Some((bitrate_bps, framerate))),
        CaptureCommand::SetRateMillihertz {
            bitrate_bps,
            framerate_millihertz,
        } => pending_controls
            .rate_millihertz
            .set(Some((bitrate_bps, framerate_millihertz))),
    });

    let registry = core
        .get_registry_rc()
        .map_err(|error| PipeWireCaptureError::operation("registry creation", error))?;
    let target_seen = Rc::new(Cell::new(false));
    let target_serial = Rc::new(Cell::new(None::<u64>));
    let invalid_serial = Rc::new(RefCell::new(None::<String>));

    let registry_seen = Rc::clone(&target_seen);
    let registry_serial = Rc::clone(&target_serial);
    let registry_invalid_serial = Rc::clone(&invalid_serial);
    let removal_loop = mainloop.clone();
    let removal_status = status_tx.clone();
    let removal_source = Rc::clone(&source_removed);
    let _registry_listener = registry
        .add_listener_local()
        .global(move |global| {
            if global.id != target_node_id || global.type_ != pw::types::ObjectType::Node {
                return;
            }
            registry_seen.set(true);
            let value = global
                .props
                .as_ref()
                .and_then(|props| props.get(*pw::keys::OBJECT_SERIAL));
            match value {
                Some(value) => match value.parse::<u64>() {
                    Ok(serial) => registry_serial.set(Some(serial)),
                    Err(_) => *registry_invalid_serial.borrow_mut() = Some(value.to_owned()),
                },
                None => registry_serial.set(None),
            }
        })
        .global_remove(move |id| {
            if id == target_node_id {
                removal_source.set(true);
                removal_status.send_modify(|status| {
                    status.state = PipeWireCaptureState::SourceEnded;
                });
                removal_loop.quit();
            }
        })
        .register();

    let roundtrip_done = Rc::new(Cell::new(false));
    let pending = core
        .sync(0)
        .map_err(|error| PipeWireCaptureError::operation("registry synchronization", error))?;
    let done_loop = mainloop.clone();
    let done_flag = Rc::clone(&roundtrip_done);
    let error_loop = mainloop.clone();
    let core_error = Rc::clone(&runtime_error);
    let core_status = status_tx.clone();
    let _core_listener = core
        .add_listener_local()
        .done(move |id, sequence| {
            if id == pw::core::PW_ID_CORE && sequence == pending {
                done_flag.set(true);
                done_loop.quit();
            }
        })
        .error(move |id, sequence, result, message| {
            let detail =
                format!("core error id={id} sequence={sequence} result={result}: {message}");
            warn!(
                id,
                sequence, result, message, "PipeWire core reported an error"
            );
            *core_error.borrow_mut() = Some(detail.clone());
            core_status.send_modify(|status| {
                status.state = PipeWireCaptureState::Failed;
                status.error = Some(detail.clone());
            });
            error_loop.quit();
        })
        .register();

    while !roundtrip_done.get() && !stopped.get() && runtime_error.borrow().is_none() {
        mainloop.run();
    }
    if stopped.get() {
        status_tx.send_modify(|status| status.state = PipeWireCaptureState::Stopped);
        return Ok(());
    }
    if let Some(detail) = runtime_error.borrow_mut().take() {
        return Err(PipeWireCaptureError::detail(
            "restricted-remote registry synchronization",
            detail,
        ));
    }
    if !target_seen.get() || source_removed.get() {
        return Err(PipeWireCaptureError::SourceNodeUnavailable(target_node_id));
    }
    if let Some(value) = invalid_serial.borrow_mut().take() {
        return Err(PipeWireCaptureError::InvalidObjectSerial {
            node_id: target_node_id,
            value,
        });
    }

    let serial = target_serial.get();
    status_tx.send_modify(|status| {
        status.state = PipeWireCaptureState::Negotiating;
        status.target_serial = serial;
    });
    debug!(
        target_node_id,
        target_serial = serial,
        "resolved portal PipeWire target"
    );

    let mut properties = pw::properties::properties! {
        *pw::keys::MEDIA_TYPE => "Video",
        *pw::keys::MEDIA_CATEGORY => "Capture",
        *pw::keys::MEDIA_ROLE => "Screen",
    };
    let connect_target = if let Some(serial) = serial {
        properties.insert(*pw::keys::TARGET_OBJECT, serial.to_string());
        None
    } else {
        warn!(
            target_node_id,
            "PipeWire node has no object.serial; using the session-local node ID"
        );
        Some(target_node_id)
    };
    let stream = pw::stream::StreamBox::new(&core, "tungstn-screen-capture", properties)
        .map_err(|error| PipeWireCaptureError::operation("stream creation", error))?;

    let format_bytes = match modifiers.as_ref() {
        Some(CaptureModifiers::Vaapi(report)) => enum_formats(
            options,
            source.size(),
            Some(report),
            sink.format_memory_policy(),
        )?,
        Some(CaptureModifiers::Nvenc(inventory)) => enum_formats_with_explicit_modifiers(
            options,
            source.size(),
            &inventory.to_explicit_format_offers(),
            sink.format_memory_policy(),
        )?,
        None => enum_formats(options, source.size(), None, sink.format_memory_policy())?,
    };

    let cadence_interval = sink.cadence_interval(options.max_fps());
    let user_data = Rc::new(RefCell::new(CaptureThreadData {
        options,
        source_size: source.size(),
        negotiated: None,
        modifiers,
        shm_renegotiated: false,
        sink,
        status_tx: status_tx.clone(),
        dropped_frames: 0,
        was_active: false,
    }));
    let state_loop = mainloop.clone();
    let state_error = Rc::clone(&runtime_error);
    let state_stopped = Rc::clone(&stopped);
    let format_loop = mainloop.clone();
    let format_error = Rc::clone(&runtime_error);
    let process_loop = mainloop.clone();
    let process_error = Rc::clone(&runtime_error);
    let process_controls = Rc::clone(&controls);
    let _stream_listener = stream
        .add_local_listener_with_user_data(Rc::clone(&user_data))
        .state_changed(move |_stream, data, old, new| {
            let mut data = data.borrow_mut();
            info!(?old, ?new, "PipeWire capture stream changed state");
            match new {
                pw::stream::StreamState::Connecting => {
                    data.status_tx
                        .send_modify(|status| status.state = PipeWireCaptureState::Connecting);
                }
                pw::stream::StreamState::Paused => {
                    data.status_tx
                        .send_modify(|status| status.state = PipeWireCaptureState::Paused);
                }
                pw::stream::StreamState::Streaming => {
                    data.was_active = true;
                    data.status_tx
                        .send_modify(|status| status.state = PipeWireCaptureState::Streaming);
                }
                pw::stream::StreamState::Error(message) => {
                    *state_error.borrow_mut() = Some(message.clone());
                    data.status_tx.send_modify(|status| {
                        status.state = PipeWireCaptureState::Failed;
                        status.error = Some(message.clone());
                    });
                    state_loop.quit();
                }
                pw::stream::StreamState::Unconnected if data.was_active && !state_stopped.get() => {
                    data.status_tx
                        .send_modify(|status| status.state = PipeWireCaptureState::SourceEnded);
                    state_loop.quit();
                }
                pw::stream::StreamState::Unconnected => {}
            }
        })
        .param_changed(move |stream, data, id, param| {
            let mut data = data.borrow_mut();
            if id != ParamType::Format.as_raw() {
                return;
            }
            let Some(param) = param else {
                data.negotiated = None;
                debug!(
                    was_active = data.was_active,
                    "PipeWire cleared the negotiated format; awaiting a replacement format"
                );
                return;
            };
            let result = catch_capture_callback("format negotiation", || {
                negotiate_format(stream, &mut data, param)
            });
            if let Err(error) = result {
                let message = error.to_string();
                *format_error.borrow_mut() = Some(message);
                set_failed_status(&data.status_tx, &error);
                format_loop.quit();
            }
        })
        .process(move |stream, data| {
            let mut data = data.borrow_mut();
            let outcome = catch_capture_callback("frame processing", || {
                Ok(process_next_frame(stream, &mut data, &process_controls))
            });
            match outcome {
                Err(error) | Ok(ProcessOutcome::Fatal(error)) => {
                    let message = error.to_string();
                    *process_error.borrow_mut() = Some(message);
                    set_failed_status(&data.status_tx, &error);
                    process_loop.quit();
                }
                Ok(ProcessOutcome::Continue) => {}
                Ok(ProcessOutcome::ConsumerClosed) => process_loop.quit(),
            }
        })
        .register()
        .map_err(|error| PipeWireCaptureError::operation("stream listener registration", error))?;

    let cadence_loop = mainloop.clone();
    let cadence_error = Rc::clone(&runtime_error);
    let cadence_controls = Rc::clone(&controls);
    let cadence_data = Rc::clone(&user_data);
    let _cadence_timer = cadence_interval.map(|interval| {
        let timer = mainloop.loop_().add_timer(move |_| {
            let outcome = catch_capture_callback("frame cadence tick", || {
                Ok(process_cadence_tick(
                    &mut cadence_data.borrow_mut(),
                    &cadence_controls,
                ))
            });
            match outcome {
                Err(error) | Ok(ProcessOutcome::Fatal(error)) => {
                    let message = error.to_string();
                    *cadence_error.borrow_mut() = Some(message);
                    let data = cadence_data.borrow();
                    set_failed_status(&data.status_tx, &error);
                    cadence_loop.quit();
                }
                Ok(ProcessOutcome::Continue) => {}
                Ok(ProcessOutcome::ConsumerClosed) => cadence_loop.quit(),
            }
        });
        timer.update_timer(Some(interval), Some(interval));
        timer
    });

    let mut params = format_bytes
        .iter()
        .map(|bytes| {
            Pod::from_bytes(bytes).ok_or_else(|| {
                PipeWireCaptureError::detail("format serialization", "invalid SPA pod")
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    stream
        .connect(
            Direction::Input,
            connect_target,
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
            &mut params,
        )
        .map_err(|error| PipeWireCaptureError::operation("stream connection", error))?;
    startup_tx
        .send(Ok(()))
        .map_err(|_| PipeWireCaptureError::StartupChannelClosed)?;

    mainloop.run();
    if let Some(detail) = runtime_error.borrow_mut().take() {
        return Err(PipeWireCaptureError::detail("capture stream", detail));
    }
    if source_removed.get() {
        status_tx.send_modify(|status| status.state = PipeWireCaptureState::SourceEnded);
    } else {
        status_tx.send_modify(|status| status.state = PipeWireCaptureState::Stopped);
    }
    Ok(())
}

struct CaptureThreadData {
    options: PipeWireCaptureOptions,
    source_size: Option<(u32, u32)>,
    negotiated: Option<NegotiatedFormat>,
    modifiers: Option<CaptureModifiers>,
    shm_renegotiated: bool,
    sink: CaptureSink,
    status_tx: watch::Sender<PipeWireCaptureStatus>,
    dropped_frames: u64,
    was_active: bool,
}

#[derive(Default)]
struct PendingCaptureControls {
    request_keyframe: Cell<bool>,
    rate: Cell<Option<(u64, u32)>>,
    rate_millihertz: Cell<Option<(u64, u32)>>,
}

fn negotiate_format(
    stream: &pw::stream::Stream,
    data: &mut CaptureThreadData,
    param: &Pod,
) -> Result<(), PipeWireCaptureError> {
    let negotiated = match parse_negotiated_format(param, data.options)? {
        FormatNegotiation::ModifierFixationPending(candidate) => {
            // `spa_format_video_raw_parse` only reports that this pod contains a modifier choice;
            // its singular modifier field is not a selected value while DONT_FIXATE remains set.
            // The producer owns fixation, but consumers must still answer this provisional Format
            // event with their buffer-memory capabilities. Our DMA-BUF response is layout-neutral,
            // so it is valid for every modifier in the choice without configuring the encoder
            // against a placeholder modifier.
            update_buffer_parameters(stream, candidate)?;
            data.negotiated = None;
            data.status_tx.send_modify(|status| {
                status.state = PipeWireCaptureState::Negotiating;
                status.format = Some(candidate.format);
                status.width = Some(candidate.width);
                status.height = Some(candidate.height);
                status.framerate = Some(candidate.framerate);
                status.drm_modifier = None;
                status.memory_type = None;
            });
            debug!(
                format = ?candidate.format,
                width = candidate.width,
                height = candidate.height,
                "waiting for PipeWire producer to fixate DMA-BUF modifier"
            );
            return Ok(());
        }
        FormatNegotiation::Finalized(negotiated) => negotiated,
    };
    let negotiated = resolve_negotiated_layout(negotiated, data.modifiers.as_ref())?;
    data.sink.configure(negotiated)?;
    update_buffer_parameters(stream, negotiated)?;

    data.negotiated = Some(negotiated);
    data.status_tx.send_modify(|status| {
        status.state = PipeWireCaptureState::Paused;
        status.format = Some(negotiated.format);
        status.width = Some(negotiated.width);
        status.height = Some(negotiated.height);
        status.framerate = Some(negotiated.framerate);
        status.drm_modifier = negotiated.modifier;
    });
    debug!(
        format = ?negotiated.format,
        width = negotiated.width,
        height = negotiated.height,
        framerate_num = negotiated.framerate.0,
        framerate_denom = negotiated.framerate.1,
        drm_modifier = negotiated.modifier,
        "negotiated PipeWire capture format"
    );
    Ok(())
}

fn update_buffer_parameters(
    stream: &pw::stream::Stream,
    format: NegotiatedFormat,
) -> Result<(), PipeWireCaptureError> {
    let parameter_bytes = buffer_parameters(format)?;
    let parameter_pods: Result<Vec<_>, _> = parameter_bytes
        .iter()
        .map(|bytes| {
            Pod::from_bytes(bytes).ok_or_else(|| {
                PipeWireCaptureError::detail("buffer-parameter serialization", "invalid SPA pod")
            })
        })
        .collect();
    let mut parameter_pods = parameter_pods?;
    stream
        .update_params(&mut parameter_pods)
        .map_err(|error| PipeWireCaptureError::operation("buffer-parameter update", error))?;
    Ok(())
}

fn resolve_negotiated_layout(
    mut negotiated: NegotiatedFormat,
    modifiers: Option<&CaptureModifiers>,
) -> Result<NegotiatedFormat, PipeWireCaptureError> {
    let Some(modifier) = negotiated.modifier else {
        negotiated.plane_count = 1;
        return Ok(negotiated);
    };
    let plane_count = match modifiers {
        Some(CaptureModifiers::Vaapi(report)) => report
            .modifiers_for(negotiated.format)
            .and_then(|candidates| {
                candidates
                    .iter()
                    .find(|candidate| candidate.value() == modifier)
            })
            .map(|candidate| candidate.plane_count()),
        Some(CaptureModifiers::Nvenc(inventory)) => {
            inventory.plane_count_for(negotiated.format, modifier)
        }
        None => None,
    }
    .ok_or_else(|| {
        PipeWireCaptureError::detail(
            "DMA-BUF modifier negotiation",
            format!(
                "producer selected unoffered modifier 0x{modifier:016x} for {:?}",
                negotiated.format
            ),
        )
    })?;

    negotiated.plane_count = plane_count;
    Ok(negotiated)
}

enum ProcessOutcome {
    Continue,
    ConsumerClosed,
    Fatal(PipeWireCaptureError),
}

fn catch_capture_callback<T>(
    operation: &'static str,
    callback: impl FnOnce() -> Result<T, PipeWireCaptureError>,
) -> Result<T, PipeWireCaptureError> {
    match panic::catch_unwind(AssertUnwindSafe(callback)) {
        Ok(result) => result,
        Err(payload) => Err(PipeWireCaptureError::CaptureCallbackPanicked {
            operation,
            detail: panic_payload_detail(payload.as_ref()),
        }),
    }
}

fn panic_payload_detail(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|message| (*message).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "non-string panic payload".to_owned())
}

fn process_next_frame(
    stream: &pw::stream::Stream,
    data: &mut CaptureThreadData,
    controls: &PendingCaptureControls,
) -> ProcessOutcome {
    if let Err(error) = apply_pending_capture_controls(&mut data.sink, controls) {
        return ProcessOutcome::Fatal(error);
    }
    let Some(mut buffer) = stream.dequeue_buffer() else {
        return ProcessOutcome::Continue;
    };
    // PipeWire process notifications can be coalesced while GPU conversion or encoding occupies
    // this thread. Drain the input queue and keep only the newest frame, as OBS does, so stale
    // frames cannot accumulate until the portal producer runs out of reusable capture buffers.
    // Assigning the newer buffer drops and requeues the superseded PipeWire buffer immediately.
    let mut superseded_frames = 0_u64;
    while let Some(latest) = stream.dequeue_buffer() {
        buffer = latest;
        superseded_frames = superseded_frames.saturating_add(1);
    }
    if superseded_frames > 0 {
        record_dropped_frames(data, superseded_frames);
    }
    let lease = CapturedFrameLease::new(buffer);
    let Some(negotiated) = data.negotiated else {
        return ProcessOutcome::Continue;
    };

    let outcome = match data.sink.process(lease, negotiated) {
        Ok(outcome) => outcome,
        Err(error) => return ProcessOutcome::Fatal(error),
    };
    if matches!(outcome, DispatchOutcome::RenegotiateSharedMemory) {
        return renegotiate_shared_memory_on_stream(stream, data);
    }
    apply_sink_outcome(data, outcome)
}

fn renegotiate_shared_memory_on_stream(
    stream: &pw::stream::Stream,
    data: &mut CaptureThreadData,
) -> ProcessOutcome {
    if data.shm_renegotiated {
        return ProcessOutcome::Fatal(PipeWireCaptureError::detail(
            "shared-memory renegotiation",
            "DMA-BUF import was rejected again after shared-memory fallback was already requested",
        ));
    }
    data.shm_renegotiated = true;
    data.negotiated = None;
    data.modifiers = None;

    let shm_bytes = match enum_shared_memory_formats(data.options, data.source_size) {
        Ok(bytes) => bytes,
        Err(error) => return ProcessOutcome::Fatal(error),
    };
    let mut shm_pods = match shm_bytes
        .iter()
        .map(|bytes| {
            Pod::from_bytes(bytes).ok_or_else(|| {
                PipeWireCaptureError::detail("SHM renegotiation", "invalid SPA EnumFormat pod")
            })
        })
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(pods) => pods,
        Err(error) => return ProcessOutcome::Fatal(error),
    };

    if let Err(error) = stream.update_params(&mut shm_pods) {
        return ProcessOutcome::Fatal(PipeWireCaptureError::operation(
            "SHM format renegotiation",
            error,
        ));
    }
    data.status_tx.send_modify(|status| {
        status.state = PipeWireCaptureState::Negotiating;
        status.drm_modifier = None;
        status.memory_type = None;
    });
    info!(
        "requested in-place PipeWire shared-memory renegotiation via stream.update_params (zero portal re-prompt)"
    );
    ProcessOutcome::Continue
}

fn process_cadence_tick(
    data: &mut CaptureThreadData,
    controls: &PendingCaptureControls,
) -> ProcessOutcome {
    if let Err(error) = apply_pending_capture_controls(&mut data.sink, controls) {
        return ProcessOutcome::Fatal(error);
    }
    let outcome = match data.sink.tick() {
        Ok(outcome) => outcome,
        Err(error) => return ProcessOutcome::Fatal(error),
    };
    apply_sink_outcome(data, outcome)
}

fn apply_pending_capture_controls(
    sink: &mut CaptureSink,
    controls: &PendingCaptureControls,
) -> Result<(), PipeWireCaptureError> {
    if controls.request_keyframe.replace(false) {
        sink.request_keyframe();
    }
    if let Some((bitrate_bps, framerate)) = controls.rate.take() {
        sink.tune(bitrate_bps, framerate)?;
    }
    if let Some((bitrate_bps, framerate_millihertz)) = controls.rate_millihertz.take() {
        sink.tune_millihertz(bitrate_bps, framerate_millihertz)?;
    }
    Ok(())
}

enum DispatchOutcome {
    Processed(CaptureMemoryType),
    Skipped,
    Dropped,
    RenegotiateSharedMemory,
    ConsumerClosed,
}

impl From<SinkOutcome> for DispatchOutcome {
    fn from(value: SinkOutcome) -> Self {
        match value {
            SinkOutcome::Processed(memory_type) => Self::Processed(memory_type),
            SinkOutcome::Skipped => Self::Skipped,
            SinkOutcome::Dropped => Self::Dropped,
            SinkOutcome::ConsumerClosed => Self::ConsumerClosed,
        }
    }
}

impl From<NvencSinkOutcome> for DispatchOutcome {
    fn from(value: NvencSinkOutcome) -> Self {
        match value {
            NvencSinkOutcome::Processed(memory_type) => Self::Processed(memory_type),
            NvencSinkOutcome::Skipped => Self::Skipped,
            NvencSinkOutcome::Dropped => Self::Dropped,
            NvencSinkOutcome::RenegotiateSharedMemory => Self::RenegotiateSharedMemory,
            NvencSinkOutcome::ConsumerClosed => Self::ConsumerClosed,
        }
    }
}

fn apply_sink_outcome(data: &mut CaptureThreadData, outcome: DispatchOutcome) -> ProcessOutcome {
    match outcome {
        DispatchOutcome::Processed(memory_type) => {
            data.status_tx.send_modify(|status| {
                status.memory_type = Some(memory_type);
            });
            ProcessOutcome::Continue
        }
        DispatchOutcome::Dropped => {
            record_dropped_frames(data, 1);
            ProcessOutcome::Continue
        }
        DispatchOutcome::Skipped | DispatchOutcome::RenegotiateSharedMemory => {
            ProcessOutcome::Continue
        }
        DispatchOutcome::ConsumerClosed => ProcessOutcome::ConsumerClosed,
    }
}

impl CaptureSink {
    fn cadence_interval(&self, maximum_framerate: u32) -> Option<Duration> {
        match self {
            Self::Cpu { .. } => None,
            Self::Vaapi(_) => Some(Duration::from_nanos(
                1_000_000_000_u64.div_ceil(u64::from(maximum_framerate.max(1))),
            )),
            // Lightweight health/control poll for NVENC so static-screen worker faults or
            // receiver closures propagate promptly without adding any capture-to-encode delay.
            Self::Nvenc(_) => Some(Duration::from_millis(50)),
        }
    }

    const fn format_memory_policy(&self) -> FormatMemoryPolicy {
        match self {
            Self::Cpu { .. } => FormatMemoryPolicy::SharedMemoryOnly,
            Self::Vaapi(_) => FormatMemoryPolicy::DmaBufOnly,
            Self::Nvenc(_) => FormatMemoryPolicy::DmaBufPreferredWithShmFallback,
        }
    }

    fn configure(&mut self, negotiated: NegotiatedFormat) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::Cpu { .. } if negotiated.modifier.is_some() => Err(PipeWireCaptureError::detail(
                "DMA-BUF capture",
                "CPU capture session unexpectedly negotiated a DRM modifier",
            )),
            Self::Cpu { .. } => Ok(()),
            Self::Vaapi(sink) => sink.configure(negotiated),
            Self::Nvenc(sink) => sink.configure(negotiated),
        }
    }

    fn process(
        &mut self,
        lease: CapturedFrameLease<'_>,
        negotiated: NegotiatedFormat,
    ) -> Result<DispatchOutcome, PipeWireCaptureError> {
        match self {
            Self::Cpu { frame_tx } => process_cpu_sink(frame_tx, lease, negotiated).map(Into::into),
            Self::Vaapi(sink) => sink.process(lease, negotiated).map(Into::into),
            Self::Nvenc(sink) => sink.process(lease, negotiated).map(Into::into),
        }
    }

    fn tick(&mut self) -> Result<DispatchOutcome, PipeWireCaptureError> {
        match self {
            Self::Cpu { .. } => Ok(DispatchOutcome::Skipped),
            Self::Vaapi(sink) => sink.tick().map(Into::into),
            Self::Nvenc(sink) => sink.tick().map(Into::into),
        }
    }

    fn request_keyframe(&mut self) {
        match self {
            Self::Cpu { .. } => {}
            Self::Vaapi(sink) => sink.request_keyframe(),
            Self::Nvenc(sink) => sink.request_keyframe(),
        }
    }

    fn tune(&mut self, bitrate_bps: u64, framerate: u32) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::Cpu { .. } => Ok(()),
            Self::Vaapi(sink) => sink.tune(bitrate_bps, framerate),
            Self::Nvenc(sink) => sink.tune_millihertz(bitrate_bps, framerate.saturating_mul(1_000)),
        }
    }

    fn tune_millihertz(
        &mut self,
        bitrate_bps: u64,
        framerate_millihertz: u32,
    ) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::Cpu { .. } => Ok(()),
            Self::Vaapi(sink) => sink.tune(bitrate_bps, framerate_millihertz.div_ceil(1_000)),
            Self::Nvenc(sink) => sink.tune_millihertz(bitrate_bps, framerate_millihertz),
        }
    }
}

fn process_cpu_sink(
    frame_tx: &mpsc::Sender<CpuVideoFrame>,
    mut lease: CapturedFrameLease<'_>,
    negotiated: NegotiatedFormat,
) -> Result<SinkOutcome, PipeWireCaptureError> {
    if frame_tx.capacity() == 0 {
        return Ok(SinkOutcome::Dropped);
    }
    let Some(frame) = copy_cpu_frame(lease.buffer_mut(), negotiated)? else {
        return Ok(SinkOutcome::Dropped);
    };
    let memory_type = frame.memory_type;
    match frame_tx.try_send(frame) {
        Ok(()) => Ok(SinkOutcome::Processed(memory_type)),
        Err(mpsc::error::TrySendError::Full(_)) => Ok(SinkOutcome::Dropped),
        Err(mpsc::error::TrySendError::Closed(_)) => Ok(SinkOutcome::ConsumerClosed),
    }
}

fn record_dropped_frames(data: &mut CaptureThreadData, count: u64) {
    data.dropped_frames = data.dropped_frames.saturating_add(count);
    let dropped_frames = data.dropped_frames;
    data.status_tx
        .send_modify(|status| status.dropped_frames = dropped_frames);
}

fn set_failed_status(
    status_tx: &watch::Sender<PipeWireCaptureStatus>,
    error: &PipeWireCaptureError,
) {
    let message = error.to_string();
    status_tx.send_modify(|status| {
        status.state = PipeWireCaptureState::Failed;
        status.error = Some(message.clone());
    });
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn capture_options_enforce_bounded_dimensions_rate_and_queue() {
        assert!(PipeWireCaptureOptions::new(1, 1, 1, 1).is_ok());
        assert!(
            PipeWireCaptureOptions::new(
                MAX_CAPTURE_DIMENSION,
                MAX_CAPTURE_DIMENSION,
                MAX_CAPTURE_FPS,
                MAX_FRAME_QUEUE_CAPACITY,
            )
            .is_ok()
        );
        assert!(PipeWireCaptureOptions::new(0, 1, 60, 3).is_err());
        assert!(PipeWireCaptureOptions::new(1, 1, 0, 3).is_err());
        assert!(PipeWireCaptureOptions::new(1, 1, 60, 0).is_err());
    }

    #[test]
    fn packed_formats_have_a_stable_four_byte_layout() {
        for format in [
            RawPixelFormat::Bgrx,
            RawPixelFormat::Bgra,
            RawPixelFormat::Rgbx,
            RawPixelFormat::Rgba,
        ] {
            assert_eq!(format.bytes_per_pixel(), 4);
        }
    }

    #[test]
    fn enum_formats_and_buffer_parameters_serialize_as_spa_pods() {
        let options = PipeWireCaptureOptions::default();
        let enum_formats = enum_formats(
            options,
            Some((2_560, 1_440)),
            None,
            FormatMemoryPolicy::SharedMemoryOnly,
        )
        .expect("enum formats should serialize");
        assert_eq!(enum_formats.len(), RawPixelFormat::ALL.len());
        assert!(
            enum_formats
                .iter()
                .all(|format| Pod::from_bytes(format).is_some())
        );

        let parameters = buffer_parameters(NegotiatedFormat {
            format: RawPixelFormat::Bgrx,
            width: 2_560,
            height: 1_440,
            framerate: (60, 1),
            max_framerate: (60, 1),
            modifier: None,
            plane_count: 1,
        })
        .expect("buffer parameters should serialize");
        assert_eq!(parameters.len(), 5);
        assert!(
            parameters
                .iter()
                .all(|bytes| Pod::from_bytes(bytes).is_some())
        );
    }

    #[test]
    fn native_video_capture_separates_input_negotiation_from_output_bounds() {
        let requested =
            PipeWireCaptureOptions::new(2_560, 1_440, 60, 3).expect("valid requested bounds");
        let capture = requested.with_native_source_dimensions();
        assert_eq!(capture.max_width(), MAX_CAPTURE_DIMENSION);
        assert_eq!(capture.max_height(), MAX_CAPTURE_DIMENSION);
        assert_eq!(capture.max_fps(), 60);
        assert_eq!(capture.frame_queue_capacity(), 3);
    }

    #[test]
    fn transforms_retain_every_known_pipewire_orientation() {
        assert_eq!(
            CaptureTransform::from_raw(spa::sys::SPA_META_TRANSFORMATION_90),
            CaptureTransform::Rotated90
        );
        assert_eq!(
            CaptureTransform::from_raw(spa::sys::SPA_META_TRANSFORMATION_Flipped270),
            CaptureTransform::Flipped270
        );
        assert_eq!(
            CaptureTransform::from_raw(u32::MAX),
            CaptureTransform::Unknown(u32::MAX)
        );
    }

    #[test]
    fn capture_regions_reject_empty_damage() {
        assert_eq!(CaptureRegion::from_parts(1, 2, 0, 3), None);
        assert_eq!(
            CaptureRegion::from_parts(-1, -2, 3, 4),
            Some(CaptureRegion {
                x: -1,
                y: -2,
                width: 3,
                height: 4,
            })
        );
    }

    #[test]
    fn capture_callback_panics_become_typed_failures() {
        let result =
            catch_capture_callback::<()>("frame processing", || panic!("encoder exploded"));

        assert!(matches!(
            result,
            Err(PipeWireCaptureError::CaptureCallbackPanicked {
                operation: "frame processing",
                detail,
            }) if detail == "encoder exploded"
        ));
    }

    #[test]
    fn modifier_negotiation_rejects_hardware_without_an_approved_inventory() {
        let negotiated = NegotiatedFormat {
            format: RawPixelFormat::Bgra,
            width: 2_560,
            height: 1_440,
            framerate: (60, 1),
            max_framerate: (60, 1),
            modifier: Some(0),
            plane_count: 1,
        };

        let error = resolve_negotiated_layout(negotiated, None)
            .expect_err("an unoffered hardware layout must fail before GPU submission");
        assert!(error.to_string().contains("unoffered modifier"));
    }

    #[tokio::test(flavor = "current_thread")]
    #[ignore = "opens the desktop portal picker and requires a real PipeWire screen source"]
    async fn active_desktop_portal_can_deliver_a_cpu_frame() {
        let mut session = PipeWireCaptureSession::open(
            PortalCaptureRequest::default(),
            PipeWireCaptureOptions::default(),
        )
        .await
        .expect("portal and restricted PipeWire capture should start");
        let frame = tokio::time::timeout(Duration::from_secs(10), session.recv_frame())
            .await
            .expect("the selected source should deliver a frame before the timeout")
            .expect("the frame stream should remain open");
        assert!(frame.width > 0);
        assert!(frame.height > 0);
        assert!(!frame.data.is_empty());
        session
            .shutdown()
            .await
            .expect("capture and portal session should close cleanly");
    }
}

use std::{
    borrow::Borrow as _,
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{self as std_mpsc, Receiver, Sender, TryRecvError},
    },
    thread,
    time::{Duration, Instant},
};
#[cfg(debug_assertions)]
use std::{
    fs::{File, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
};

use tokio::sync::mpsc;
use tungstn_media::{VideoCodec, VideoCodecProfile, VideoResolution};

use crate::{
    VaapiAv1EncoderConfig, VaapiAv1EncoderSession, VaapiAv1Output, VaapiEncoderEntrypoint,
    VaapiH264EncoderConfig, VaapiH264EncoderSession, VaapiH264Output,
    encoder::{
        GpuConversionFence, GpuRgbToNv12Bridge, VaapiInputSurface, VaapiInputSurfacePool,
        VaapiVppBridge, VaapiVppConversion,
    },
};

use super::{
    CaptureMemoryType, CapturedFrameLease, PipeWireCaptureError, PipeWireCaptureOptions,
    VideoPipelineCounters,
    lease::{CapturedFrameDamage, CapturedFrameDisposition},
    params::NegotiatedFormat,
};

#[cfg(debug_assertions)]
const H264_DUMP_PATH_ENV: &str = "TUNGSTN_H264_DUMP_PATH";
#[cfg(debug_assertions)]
const AV1_DUMP_PATH_ENV: &str = "TUNGSTN_AV1_DUMP_PATH";
const VAAPI_VPP_ENV: &str = "TUNGSTN_VAAPI_VPP";
#[cfg(debug_assertions)]
const MAX_DIAGNOSTIC_DUMP_BYTES: u64 = 64 * 1024 * 1024;
const STATIC_REFRESH_INTERVAL_NS: u64 = 500_000_000;
// Subscription changes and decoder recovery request keyframes immediately. This wall-clock
// backstop only covers a lost control request while static-frame suppression is active; keeping
// it short would inject a large 4K intra frame often enough to stall RTP delivery visibly.
const MAX_KEYFRAME_INTERVAL_NS: u64 = 30_000_000_000;
const CONVERSION_RING_SIZE: usize = 3;
const CADENCE_BUFFER_TARGET_MS: u32 = 67;
const CADENCE_BUFFER_CAPACITY_MS: u32 = 100;
const MAX_CADENCE_MESSAGES_PER_ITERATION: usize = 8;
const TELEMETRY_INTERVAL: Duration = Duration::from_secs(5);

/// Configuration for the first hardware-preferred PipeWire-to-H.264 pipeline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PipeWireVaapiH264Config {
    render_node: PathBuf,
    entrypoint: VaapiEncoderEntrypoint,
    profile: VideoCodecProfile,
    bitrate_bps: u64,
    max_output_resolution: VideoResolution,
}

impl PipeWireVaapiH264Config {
    pub fn new(
        render_node: impl Into<PathBuf>,
        entrypoint: VaapiEncoderEntrypoint,
        profile: VideoCodecProfile,
        bitrate_bps: u64,
        max_output_resolution: VideoResolution,
    ) -> Result<Self, PipeWireCaptureError> {
        let render_node = render_node.into();
        if render_node.as_os_str().is_empty() {
            return Err(PipeWireCaptureError::detail(
                "VAAPI capture configuration",
                "DRM render node must not be empty",
            ));
        }
        if !matches!(
            profile,
            VideoCodecProfile::H264ConstrainedBaseline
                | VideoCodecProfile::H264Main
                | VideoCodecProfile::H264High
        ) {
            return Err(PipeWireCaptureError::detail(
                "VAAPI capture configuration",
                format!("profile {profile:?} is not H.264"),
            ));
        }
        if bitrate_bps == 0 {
            return Err(PipeWireCaptureError::detail(
                "VAAPI capture configuration",
                "bitrate must be non-zero",
            ));
        }
        if max_output_resolution.width() < 2 || max_output_resolution.height() < 2 {
            return Err(PipeWireCaptureError::detail(
                "VAAPI capture configuration",
                "maximum output dimensions must each be at least two pixels",
            ));
        }
        Ok(Self {
            render_node,
            entrypoint,
            profile,
            bitrate_bps,
            max_output_resolution,
        })
    }

    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub const fn entrypoint(&self) -> VaapiEncoderEntrypoint {
        self.entrypoint
    }

    pub const fn profile(&self) -> VideoCodecProfile {
        self.profile
    }

    pub const fn bitrate_bps(&self) -> u64 {
        self.bitrate_bps
    }

    pub const fn max_output_resolution(&self) -> VideoResolution {
        self.max_output_resolution
    }
}

/// Configuration for the PipeWire-to-AV1 Profile 0 hardware pipeline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PipeWireVaapiAv1Config {
    render_node: PathBuf,
    entrypoint: VaapiEncoderEntrypoint,
    profile: VideoCodecProfile,
    bitrate_bps: u64,
    max_output_resolution: VideoResolution,
}

impl PipeWireVaapiAv1Config {
    pub fn new(
        render_node: impl Into<PathBuf>,
        entrypoint: VaapiEncoderEntrypoint,
        profile: VideoCodecProfile,
        bitrate_bps: u64,
        max_output_resolution: VideoResolution,
    ) -> Result<Self, PipeWireCaptureError> {
        let render_node = render_node.into();
        validate_capture_configuration(
            &render_node,
            profile == VideoCodecProfile::Av1Profile0,
            profile,
            "AV1 Profile 0",
            bitrate_bps,
            max_output_resolution,
        )?;
        Ok(Self {
            render_node,
            entrypoint,
            profile,
            bitrate_bps,
            max_output_resolution,
        })
    }

    pub fn render_node(&self) -> &Path {
        &self.render_node
    }

    pub const fn entrypoint(&self) -> VaapiEncoderEntrypoint {
        self.entrypoint
    }

    pub const fn profile(&self) -> VideoCodecProfile {
        self.profile
    }

    pub const fn bitrate_bps(&self) -> u64 {
        self.bitrate_bps
    }

    pub const fn max_output_resolution(&self) -> VideoResolution {
        self.max_output_resolution
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PipeWireVaapiVideoConfig {
    H264(PipeWireVaapiH264Config),
    Av1(PipeWireVaapiAv1Config),
}

impl PipeWireVaapiVideoConfig {
    pub const fn codec(&self) -> VideoCodec {
        match self {
            Self::H264(_) => VideoCodec::H264,
            Self::Av1(_) => VideoCodec::Av1,
        }
    }

    pub fn render_node(&self) -> &Path {
        match self {
            Self::H264(config) => config.render_node(),
            Self::Av1(config) => config.render_node(),
        }
    }

    const fn entrypoint(&self) -> VaapiEncoderEntrypoint {
        match self {
            Self::H264(config) => config.entrypoint(),
            Self::Av1(config) => config.entrypoint(),
        }
    }

    const fn profile(&self) -> VideoCodecProfile {
        match self {
            Self::H264(config) => config.profile(),
            Self::Av1(config) => config.profile(),
        }
    }

    const fn max_output_resolution(&self) -> VideoResolution {
        match self {
            Self::H264(config) => config.max_output_resolution(),
            Self::Av1(config) => config.max_output_resolution(),
        }
    }

    fn set_bitrate_bps(&mut self, bitrate_bps: u64) {
        match self {
            Self::H264(config) => config.bitrate_bps = bitrate_bps,
            Self::Av1(config) => config.bitrate_bps = bitrate_bps,
        }
    }
}

impl From<PipeWireVaapiH264Config> for PipeWireVaapiVideoConfig {
    fn from(value: PipeWireVaapiH264Config) -> Self {
        Self::H264(value)
    }
}

impl From<PipeWireVaapiAv1Config> for PipeWireVaapiVideoConfig {
    fn from(value: PipeWireVaapiAv1Config) -> Self {
        Self::Av1(value)
    }
}

fn validate_capture_configuration(
    render_node: &Path,
    profile_is_valid: bool,
    profile: VideoCodecProfile,
    expected_profile: &'static str,
    bitrate_bps: u64,
    max_output_resolution: VideoResolution,
) -> Result<(), PipeWireCaptureError> {
    if render_node.as_os_str().is_empty() {
        return Err(PipeWireCaptureError::detail(
            "VAAPI capture configuration",
            "DRM render node must not be empty",
        ));
    }
    if !profile_is_valid {
        return Err(PipeWireCaptureError::detail(
            "VAAPI capture configuration",
            format!("profile {profile:?} is not {expected_profile}"),
        ));
    }
    if bitrate_bps == 0 {
        return Err(PipeWireCaptureError::detail(
            "VAAPI capture configuration",
            "bitrate must be non-zero",
        ));
    }
    if max_output_resolution.width() < 2 || max_output_resolution.height() < 2 {
        return Err(PipeWireCaptureError::detail(
            "VAAPI capture configuration",
            "maximum output dimensions must each be at least two pixels",
        ));
    }
    Ok(())
}

/// One output from hardware-preferred capture.
#[derive(Debug)]
pub enum PipeWireVideoFrame {
    H264 {
        output: VaapiH264Output,
        codec_config_epoch: u32,
    },
    Av1 {
        output: VaapiAv1Output,
        codec_config_epoch: u32,
    },
}

pub(super) struct VaapiCaptureSink {
    config: PipeWireVaapiVideoConfig,
    options: PipeWireCaptureOptions,
    max_negotiated_fps: u32,
    frame_tx: mpsc::Sender<PipeWireVideoFrame>,
    counters: Arc<VideoPipelineCounters>,
    pipeline: Option<VaapiPipeline>,
    codec_config_epoch: u32,
    has_configuration: bool,
}

impl VaapiCaptureSink {
    pub(super) fn new(
        config: PipeWireVaapiVideoConfig,
        options: PipeWireCaptureOptions,
        frame_tx: mpsc::Sender<PipeWireVideoFrame>,
        counters: Arc<VideoPipelineCounters>,
    ) -> Self {
        Self {
            config,
            options,
            max_negotiated_fps: options.max_fps(),
            frame_tx,
            counters,
            pipeline: None,
            codec_config_epoch: 0,
            has_configuration: false,
        }
    }

    pub(super) fn configure(
        &mut self,
        negotiated: NegotiatedFormat,
    ) -> Result<(), PipeWireCaptureError> {
        if self.has_configuration {
            self.codec_config_epoch = self.codec_config_epoch.saturating_add(1);
        } else {
            self.has_configuration = true;
        }
        let modifier = negotiated.modifier.ok_or_else(|| {
            PipeWireCaptureError::detail(
                "hardware video configuration",
                "VAAPI screen sharing requires a negotiated DMA-BUF modifier",
            )
        })?;
        let (width, height) = bounded_encoder_dimensions(
            negotiated.width,
            negotiated.height,
            self.config.max_output_resolution(),
        )?;
        let framerate = negotiated_fps(negotiated, self.options.max_fps());
        self.max_negotiated_fps = framerate;
        // Tear down any previous pipeline before opening the replacement encoder and EGL context.
        // `VaapiPipeline::drop` and `EglContext::drop` synchronize GL work and unbind the
        // thread-current EGL context; dropping the old pipeline after `GpuRgbToNv12Bridge::open`
        // would delete objects in and detach the replacement context on window resize.
        self.pipeline = None;
        let supply = Arc::new(CadenceSupply::new(framerate));
        let (worker, input_pool) = CadenceWorker::spawn(
            self.config.clone(),
            width,
            height,
            framerate,
            self.codec_config_epoch,
            self.frame_tx.clone(),
            Arc::clone(&self.counters),
        )?;
        let bridge = GpuRgbToNv12Bridge::open(self.config.render_node(), width, height)
            .map_err(|error| PipeWireCaptureError::operation("GPU conversion bridge", error))?;
        let vpp = if vaapi_vpp_is_enabled() {
            match VaapiVppBridge::open(Arc::clone(input_pool.display()), width, height) {
                Ok(vpp) => {
                    tracing::warn!(
                        environment_variable = VAAPI_VPP_ENV,
                        "experimental VAAPI VPP conversion enabled; probing the negotiated DRM-PRIME modifier on first frame"
                    );
                    Some(vpp)
                }
                Err(error) => {
                    tracing::warn!(%error, "VAAPI VPP was requested but is unavailable; using EGL RGB-to-NV12 fallback");
                    None
                }
            }
        } else {
            None
        };
        let conversion_backend = if vpp.is_some() {
            "vaapi-vpp"
        } else {
            "egl-shader"
        };
        let codec = self.config.codec();
        tracing::info!(
            render_node = %self.config.render_node().display(),
            ?codec,
            entrypoint = ?self.config.entrypoint(),
            profile = ?self.config.profile(),
            input_format = ?negotiated.format,
            input_width = negotiated.width,
            input_height = negotiated.height,
            drm_fourcc = format_args!("0x{:08x}", negotiated.format.drm_fourcc()),
            modifier = format_args!("0x{modifier:016x}"),
            output_width = width,
            output_height = height,
            framerate,
            conversion_backend,
            conversion_surfaces = input_pool.surface_count(),
            "configured asynchronous PipeWire-to-GPU-to-VAAPI video pipeline"
        );
        self.pipeline = Some(VaapiPipeline {
            bridge,
            vpp,
            input_pool,
            pending: VecDeque::with_capacity(CONVERSION_RING_SIZE),
            supply,
            source_cadence: SourceCadenceSelector::new(framerate),
            worker,
            counters: Arc::clone(&self.counters),
            telemetry: CaptureTelemetry::new(),
        });
        Ok(())
    }

    pub(super) fn process(
        &mut self,
        mut lease: CapturedFrameLease<'_>,
        negotiated: NegotiatedFormat,
    ) -> Result<SinkOutcome, PipeWireCaptureError> {
        let callback_started = Instant::now();
        if negotiated.modifier.is_none() {
            return Err(PipeWireCaptureError::detail(
                "hardware video frame processing",
                "VAAPI screen sharing received a shared-memory frame",
            ));
        }
        let disposition = lease.disposition();
        let CapturedFrameDisposition::Process {
            timestamp_ns,
            sequence,
        } = disposition
        else {
            return Ok(SinkOutcome::Dropped);
        };
        let damage = lease.damage();
        let Some(pipeline) = self.pipeline.as_mut() else {
            return Err(PipeWireCaptureError::detail(
                "DMA-BUF capture",
                "hardware format was negotiated without a configured encoder pipeline",
            ));
        };
        pipeline.telemetry.capture_arrivals += 1;
        pipeline
            .telemetry
            .observe_source_timing(timestamp_ns, sequence);
        pipeline
            .counters
            .capture_arrivals
            .fetch_add(1, Ordering::Relaxed);
        pipeline.poll_completed_conversions()?;
        pipeline.check_worker_error()?;
        let Some(supply_reservation) = pipeline.supply.try_reserve() else {
            pipeline.telemetry.admission_skips += 1;
            pipeline.telemetry.supply_skips += 1;
            pipeline
                .counters
                .admission_skips
                .fetch_add(1, Ordering::Relaxed);
            pipeline
                .telemetry
                .capture_callback
                .record(callback_started.elapsed());
            pipeline.maybe_log_telemetry();
            return Ok(SinkOutcome::Skipped);
        };
        if pipeline.pending.len() >= CONVERSION_RING_SIZE {
            pipeline.telemetry.ring_full_drops += 1;
            pipeline
                .counters
                .ring_full_drops
                .fetch_add(1, Ordering::Relaxed);
            pipeline
                .telemetry
                .capture_callback
                .record(callback_started.elapsed());
            pipeline.maybe_log_telemetry();
            return Ok(SinkOutcome::Dropped);
        }
        let Some(output_surface) = pipeline.input_pool.acquire() else {
            pipeline.telemetry.surface_starvation_drops += 1;
            pipeline
                .counters
                .surface_starvation_drops
                .fetch_add(1, Ordering::Relaxed);
            pipeline
                .telemetry
                .capture_callback
                .record(callback_started.elapsed());
            pipeline.maybe_log_telemetry();
            return Ok(SinkOutcome::Dropped);
        };
        let Some(source_selection) = pipeline.source_cadence.select(timestamp_ns) else {
            pipeline.telemetry.admission_skips += 1;
            pipeline.telemetry.source_phase_skips += 1;
            pipeline
                .counters
                .admission_skips
                .fetch_add(1, Ordering::Relaxed);
            pipeline
                .telemetry
                .capture_callback
                .record(callback_started.elapsed());
            pipeline.maybe_log_telemetry();
            return Ok(SinkOutcome::Skipped);
        };
        let input = lease.duplicate_packed_dma_buf(negotiated)?;
        let conversion_started = Instant::now();
        let work = match pipeline.submit_conversion(input, output_surface) {
            Ok(work) => work,
            Err(ConversionSubmitError::VppRejected(error)) => {
                drop(lease);
                pipeline.telemetry.vpp_fallbacks += 1;
                pipeline
                    .counters
                    .vpp_fallbacks
                    .fetch_add(1, Ordering::Relaxed);
                pipeline
                    .telemetry
                    .capture_callback
                    .record(callback_started.elapsed());
                pipeline.maybe_log_telemetry();
                tracing::warn!(
                    %error,
                    "VAAPI VPP rejected the negotiated DMA-BUF layout; switched to EGL fallback"
                );
                return Ok(SinkOutcome::Dropped);
            }
            Err(ConversionSubmitError::Egl(error)) => {
                return Err(PipeWireCaptureError::detail(
                    "GPU RGB-to-NV12 conversion",
                    error,
                ));
            }
        };
        pipeline
            .telemetry
            .conversion_submission
            .record(conversion_started.elapsed());
        pipeline.telemetry.conversions_submitted += 1;
        pipeline
            .counters
            .conversions_submitted
            .fetch_add(1, Ordering::Relaxed);
        // Both conversion backends submit before the source is requeued. Completion remains in
        // `work`; neither an EGL fence nor a VPP surface-status probe blocks this callback.
        drop(lease);
        pipeline.pending.push_back(PendingGpuConversion {
            work,
            pipewire_timestamp_ns: timestamp_ns,
            damage,
            submitted_at: Instant::now(),
            _supply_reservation: supply_reservation,
        });
        pipeline
            .telemetry
            .observe_selected_source_timing(timestamp_ns, sequence);
        pipeline
            .telemetry
            .observe_source_phase_selection(source_selection);
        pipeline
            .telemetry
            .capture_callback
            .record(callback_started.elapsed());
        pipeline.maybe_log_telemetry();
        Ok(SinkOutcome::Processed(CaptureMemoryType::DmaBuf))
    }

    pub(super) fn tick(&mut self) -> Result<SinkOutcome, PipeWireCaptureError> {
        let Some(pipeline) = self.pipeline.as_mut() else {
            return Ok(SinkOutcome::Skipped);
        };
        let completed = pipeline.poll_completed_conversions()?;
        pipeline.check_worker_error()?;
        pipeline.maybe_log_telemetry();
        Ok(if completed {
            SinkOutcome::Processed(CaptureMemoryType::DmaBuf)
        } else {
            SinkOutcome::Skipped
        })
    }

    pub(super) fn request_keyframe(&mut self) {
        if let Some(pipeline) = self.pipeline.as_ref() {
            pipeline.worker.request_keyframe();
        }
    }

    pub(super) fn tune(
        &mut self,
        bitrate_bps: u64,
        framerate: u32,
    ) -> Result<(), PipeWireCaptureError> {
        self.config.set_bitrate_bps(bitrate_bps);
        let framerate = framerate.min(self.max_negotiated_fps);
        if let Some(pipeline) = self.pipeline.as_mut() {
            pipeline.supply.set_fps(framerate);
            pipeline.source_cadence.set_fps(framerate);
            pipeline.worker.tune(bitrate_bps, framerate)?;
        }
        Ok(())
    }
}

#[cfg(debug_assertions)]
struct DiagnosticBitstreamDump {
    file: File,
    path: PathBuf,
    bytes_written: u64,
    codec: VideoCodec,
}

#[cfg(debug_assertions)]
impl DiagnosticBitstreamDump {
    fn from_environment(codec: VideoCodec) -> Option<Self> {
        let environment = match codec {
            VideoCodec::H264 => H264_DUMP_PATH_ENV,
            VideoCodec::Av1 => AV1_DUMP_PATH_ENV,
            VideoCodec::H265 | VideoCodec::Vp8 | VideoCodec::Vp9 => return None,
        };
        let path = std::env::var_os(environment).map(PathBuf::from)?;
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(file) => {
                tracing::info!(
                    path = %path.display(),
                    ?codec,
                    maximum_bytes = MAX_DIAGNOSTIC_DUMP_BYTES,
                    "enabled bounded diagnostic encoded-video capture dump"
                );
                Some(Self {
                    file,
                    path,
                    bytes_written: 0,
                    codec,
                })
            }
            Err(error) => {
                tracing::warn!(
                    path = %path.display(),
                    ?codec,
                    %error,
                    "could not create diagnostic encoded-video capture dump"
                );
                None
            }
        }
    }

    /// Returns true when the dump must be closed after this call.
    fn write_access_unit(&mut self, access_unit: &[u8]) -> bool {
        let remaining = MAX_DIAGNOSTIC_DUMP_BYTES.saturating_sub(self.bytes_written);
        let write_length = usize::try_from(remaining)
            .unwrap_or(usize::MAX)
            .min(access_unit.len());
        if let Err(error) = self.file.write_all(&access_unit[..write_length]) {
            tracing::warn!(
                path = %self.path.display(),
                codec = ?self.codec,
                %error,
                "stopped diagnostic encoded-video capture dump after a write failure"
            );
            return true;
        }
        self.bytes_written = self.bytes_written.saturating_add(write_length as u64);
        if self.bytes_written < MAX_DIAGNOSTIC_DUMP_BYTES {
            return false;
        }
        tracing::info!(
            path = %self.path.display(),
            codec = ?self.codec,
            bytes_written = self.bytes_written,
            "closed diagnostic encoded-video capture dump at its size limit"
        );
        true
    }
}

struct VaapiPipeline {
    bridge: GpuRgbToNv12Bridge,
    vpp: Option<VaapiVppBridge>,
    input_pool: VaapiInputSurfacePool,
    pending: VecDeque<PendingGpuConversion>,
    supply: Arc<CadenceSupply>,
    source_cadence: SourceCadenceSelector,
    worker: CadenceWorker,
    counters: Arc<VideoPipelineCounters>,
    telemetry: CaptureTelemetry,
}

struct PendingGpuConversion {
    work: PendingConversionWork,
    pipewire_timestamp_ns: Option<u64>,
    damage: CapturedFrameDamage,
    submitted_at: Instant,
    _supply_reservation: CadenceSupplyReservation,
}

enum PendingConversionWork {
    Egl {
        surface: VaapiInputSurface,
        fence: GpuConversionFence,
    },
    Vpp(VaapiVppConversion),
}

enum ConversionSubmitError {
    VppRejected(String),
    Egl(String),
}

struct CompletedVaapiFrame {
    surface: VaapiInputSurface,
    pipewire_timestamp_ns: Option<u64>,
    damage: CapturedFrameDamage,
    _supply_reservation: CadenceSupplyReservation,
}

struct CadenceFrameBuffer<T = CompletedVaapiFrame> {
    frames: VecDeque<(Instant, T)>,
    target_depth: usize,
    capacity: usize,
    priming: bool,
}

impl<T> CadenceFrameBuffer<T> {
    fn new(framerate: u32) -> Self {
        let (target_depth, capacity) = cadence_buffer_shape(framerate);
        Self {
            frames: VecDeque::with_capacity(capacity),
            target_depth,
            capacity,
            priming: true,
        }
    }

    fn set_fps(&mut self, framerate: u32) -> usize {
        let (target_depth, capacity) = cadence_buffer_shape(framerate);
        if self.target_depth == target_depth && self.capacity == capacity {
            return 0;
        }
        let mut dropped = 0_usize;
        while self.frames.len() > capacity {
            self.frames.pop_front();
            dropped = dropped.saturating_add(1);
        }
        self.frames.reserve(capacity);
        self.target_depth = target_depth;
        self.capacity = capacity;
        dropped
    }

    fn push(&mut self, frame: T) -> bool {
        self.push_at(Instant::now(), frame)
    }

    fn push_at(&mut self, now: Instant, frame: T) -> bool {
        let overflowed = self.frames.len() == self.capacity;
        if overflowed {
            self.frames.pop_front();
        }
        self.frames.push_back((now, frame));
        overflowed
    }

    fn take_ready(&mut self) -> Option<T> {
        self.take_ready_at(Instant::now())
    }

    fn take_ready_at(&mut self, now: Instant) -> Option<T> {
        if self.priming {
            let ready_by_depth = self.frames.len() >= self.target_depth;
            let ready_by_age = self.frames.front().is_some_and(|(enqueued_at, _)| {
                now.saturating_duration_since(*enqueued_at)
                    >= Duration::from_millis(u64::from(CADENCE_BUFFER_TARGET_MS))
            });
            if !ready_by_depth && !ready_by_age {
                return None;
            }
            self.priming = false;
        }
        let frame = self.frames.pop_front().map(|(_, frame)| frame);
        if frame.is_none() {
            self.priming = true;
        }
        frame
    }

    fn len(&self) -> usize {
        self.frames.len()
    }
}

fn cadence_buffer_shape(framerate: u32) -> (usize, usize) {
    let framerate = u64::from(framerate.max(1));
    let target_depth =
        ((framerate * u64::from(CADENCE_BUFFER_TARGET_MS) + 500) / 1_000).max(1) as usize;
    let capacity = (framerate * u64::from(CADENCE_BUFFER_CAPACITY_MS))
        .div_ceil(1_000)
        .max(target_depth as u64) as usize;
    (target_depth, capacity)
}

impl VaapiPipeline {
    fn maybe_log_telemetry(&mut self) {
        self.telemetry
            .maybe_log(self.supply.reserved(), self.supply.target_depth());
    }

    fn submit_conversion(
        &mut self,
        input: crate::DmaBufFrame,
        output: VaapiInputSurface,
    ) -> Result<PendingConversionWork, ConversionSubmitError> {
        if let Some(vpp) = self.vpp.as_ref() {
            return match vpp.submit(input, output) {
                Ok(conversion) => Ok(PendingConversionWork::Vpp(conversion)),
                Err(error) => {
                    self.vpp = None;
                    Err(ConversionSubmitError::VppRejected(error.to_string()))
                }
            };
        }
        let fence = self
            .bridge
            .convert(&input, output.borrow())
            .map_err(|error| ConversionSubmitError::Egl(error.to_string()))?;
        Ok(PendingConversionWork::Egl {
            surface: output,
            fence,
        })
    }

    fn poll_completed_conversions(&mut self) -> Result<bool, PipeWireCaptureError> {
        let mut forwarded = false;
        while let Some(front) = self.pending.front() {
            let is_complete = match &front.work {
                PendingConversionWork::Egl { fence, .. } => {
                    self.bridge.fence_is_complete(fence).map_err(|error| {
                        PipeWireCaptureError::operation("GPU RGB-to-NV12 fence polling", error)
                    })?
                }
                PendingConversionWork::Vpp(conversion) => {
                    conversion.is_complete().map_err(|error| {
                        PipeWireCaptureError::operation("VAAPI VPP completion polling", error)
                    })?
                }
            };
            if !is_complete {
                break;
            }
            let completed = self
                .pending
                .pop_front()
                .expect("pending conversion presence checked above");
            let surface = match completed.work {
                PendingConversionWork::Egl { surface, fence } => {
                    self.bridge.delete_fence(fence);
                    surface
                }
                PendingConversionWork::Vpp(conversion) => conversion.finish().map_err(|error| {
                    PipeWireCaptureError::operation("VAAPI VPP completion", error)
                })?,
            };
            self.telemetry
                .fence_latency
                .record(completed.submitted_at.elapsed());
            self.telemetry.conversions_completed += 1;
            self.counters
                .conversions_completed
                .fetch_add(1, Ordering::Relaxed);
            self.worker.submit_frame(CompletedVaapiFrame {
                surface,
                pipewire_timestamp_ns: completed.pipewire_timestamp_ns,
                damage: completed.damage,
                _supply_reservation: completed._supply_reservation,
            })?;
            self.telemetry.frames_forwarded += 1;
            self.counters
                .frames_forwarded
                .fetch_add(1, Ordering::Relaxed);
            forwarded = true;
        }
        Ok(forwarded)
    }

    fn check_worker_error(&self) -> Result<(), PipeWireCaptureError> {
        self.worker.check_error()
    }
}

impl Drop for VaapiPipeline {
    fn drop(&mut self) {
        self.worker.shutdown();
        if self
            .pending
            .iter()
            .any(|pending| matches!(pending.work, PendingConversionWork::Egl { .. }))
        {
            self.bridge.finish_pending_work();
        }
        while let Some(pending) = self.pending.pop_front() {
            match pending.work {
                PendingConversionWork::Egl { fence, .. } => self.bridge.delete_fence(fence),
                PendingConversionWork::Vpp(conversion) => {
                    if let Err(error) = conversion.finish() {
                        tracing::warn!(%error, "could not synchronize VPP work during teardown");
                    }
                }
            }
        }
    }
}

fn vaapi_vpp_is_enabled() -> bool {
    std::env::var(VAAPI_VPP_ENV).is_ok_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    })
}

enum VaapiEncoderSession {
    H264(Box<VaapiH264EncoderSession>),
    Av1(Box<VaapiAv1EncoderSession>),
}

enum VaapiEncodedOutput {
    H264(VaapiH264Output),
    Av1(VaapiAv1Output),
}

impl VaapiEncodedOutput {
    #[cfg(debug_assertions)]
    fn bitstream(&self) -> &[u8] {
        match self {
            Self::H264(output) => &output.bitstream,
            Self::Av1(output) => &output.bitstream,
        }
    }
}

impl VaapiEncoderSession {
    fn open_for_cadence_worker(
        config: &PipeWireVaapiVideoConfig,
        width: u32,
        height: u32,
        framerate: u32,
    ) -> Result<(Self, VaapiInputSurfacePool), PipeWireCaptureError> {
        match config {
            PipeWireVaapiVideoConfig::H264(config) => {
                let encoder_config = VaapiH264EncoderConfig::new(
                    width,
                    height,
                    framerate,
                    config.bitrate_bps(),
                    config.profile(),
                )
                .map_err(|error| PipeWireCaptureError::operation("H.264 configuration", error))?;
                VaapiH264EncoderSession::open_for_cadence_worker(
                    config.render_node(),
                    config.entrypoint(),
                    encoder_config,
                )
                .map(|(encoder, pool)| (Self::H264(Box::new(encoder)), pool))
                .map_err(|error| PipeWireCaptureError::operation("H.264 session creation", error))
            }
            PipeWireVaapiVideoConfig::Av1(config) => {
                let encoder_config = VaapiAv1EncoderConfig::new(
                    width,
                    height,
                    framerate,
                    config.bitrate_bps(),
                    config.profile(),
                )
                .map_err(|error| PipeWireCaptureError::operation("AV1 configuration", error))?;
                VaapiAv1EncoderSession::open_for_cadence_worker(
                    config.render_node(),
                    config.entrypoint(),
                    encoder_config,
                )
                .map(|(encoder, pool)| (Self::Av1(Box::new(encoder)), pool))
                .map_err(|error| PipeWireCaptureError::operation("AV1 session creation", error))
            }
        }
    }

    fn encode(
        &mut self,
        surface: VaapiInputSurface,
        timestamp_ns: u64,
        force_keyframe: bool,
    ) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::H264(encoder) => encoder
                .encode(surface, timestamp_ns, force_keyframe)
                .map_err(|error| PipeWireCaptureError::operation("H.264 encoding", error)),
            Self::Av1(encoder) => encoder
                .encode(surface, timestamp_ns, force_keyframe)
                .map_err(|error| PipeWireCaptureError::operation("AV1 encoding", error)),
        }
    }

    fn poll(&mut self) -> Result<Option<VaapiEncodedOutput>, PipeWireCaptureError> {
        match self {
            Self::H264(encoder) => encoder
                .poll()
                .map(|output| output.map(VaapiEncodedOutput::H264))
                .map_err(|error| PipeWireCaptureError::operation("H.264 output polling", error)),
            Self::Av1(encoder) => encoder
                .poll()
                .map(|output| output.map(VaapiEncodedOutput::Av1))
                .map_err(|error| PipeWireCaptureError::operation("AV1 output polling", error)),
        }
    }

    fn tune(&mut self, bitrate_bps: u64, framerate: u32) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::H264(encoder) => encoder
                .tune(bitrate_bps, framerate)
                .map_err(|error| PipeWireCaptureError::operation("H.264 tuning", error)),
            Self::Av1(encoder) => encoder
                .tune(bitrate_bps, framerate)
                .map_err(|error| PipeWireCaptureError::operation("AV1 tuning", error)),
        }
    }
}

enum CadenceMessage {
    Frame(CompletedVaapiFrame),
    RequestKeyframe,
    Tune { bitrate_bps: u64, framerate: u32 },
    Shutdown,
}

struct CadenceWorker {
    message_tx: Sender<CadenceMessage>,
    error_rx: Receiver<String>,
    _thread: Option<thread::JoinHandle<()>>,
}

impl CadenceWorker {
    fn spawn(
        config: PipeWireVaapiVideoConfig,
        width: u32,
        height: u32,
        framerate: u32,
        codec_config_epoch: u32,
        frame_tx: mpsc::Sender<PipeWireVideoFrame>,
        counters: Arc<VideoPipelineCounters>,
    ) -> Result<(Self, VaapiInputSurfacePool), PipeWireCaptureError> {
        let (message_tx, message_rx) = std_mpsc::channel();
        let (error_tx, error_rx) = std_mpsc::channel();
        let (startup_tx, startup_rx) = std_mpsc::sync_channel(1);
        let codec = config.codec();
        let worker_thread = thread::Builder::new()
            .name(format!("tungstn-{codec:?}-cadence"))
            .spawn(move || {
                let (encoder, input_pool) = match VaapiEncoderSession::open_for_cadence_worker(
                    &config, width, height, framerate,
                ) {
                    Ok(opened) => opened,
                    Err(error) => {
                        let _ = startup_tx.send(Err(error.to_string()));
                        return;
                    }
                };
                if startup_tx.send(Ok(input_pool)).is_err() {
                    return;
                }
                let mut state = CadenceWorkerState {
                    encoder,
                    frame_buffer: CadenceFrameBuffer::new(framerate),
                    clock: CadenceTimestampClock::new(),
                    selection: FrameSelectionGate::new(framerate),
                    force_keyframe: true,
                    last_keyframe_submission_ns: None,
                    codec_config_epoch,
                    frame_tx,
                    #[cfg(debug_assertions)]
                    diagnostic_dump: DiagnosticBitstreamDump::from_environment(codec),
                    scheduler: ExactCadenceScheduler::new(framerate),
                    counters,
                    telemetry: WorkerTelemetry::new(),
                };
                if let Err(error) = state.run(message_rx) {
                    let _ = error_tx.send(error.to_string());
                }
            })
            .map_err(|error| {
                PipeWireCaptureError::operation("cadence worker thread creation", error)
            })?;
        let input_pool = startup_rx.recv().map_err(|_| {
            PipeWireCaptureError::detail(
                "cadence worker startup",
                "worker ended before reporting encoder initialization",
            )
        })?;
        let input_pool = input_pool.map_err(|detail| {
            PipeWireCaptureError::detail("cadence worker encoder initialization", detail)
        })?;
        Ok((
            Self {
                message_tx,
                error_rx,
                _thread: Some(worker_thread),
            },
            input_pool,
        ))
    }

    fn submit_frame(&self, frame: CompletedVaapiFrame) -> Result<(), PipeWireCaptureError> {
        self.message_tx
            .send(CadenceMessage::Frame(frame))
            .map_err(|_| {
                PipeWireCaptureError::detail(
                    "cadence worker frame submission",
                    "worker stopped accepting completed conversion surfaces",
                )
            })
    }

    fn request_keyframe(&self) {
        let _ = self.message_tx.send(CadenceMessage::RequestKeyframe);
    }

    fn tune(&self, bitrate_bps: u64, framerate: u32) -> Result<(), PipeWireCaptureError> {
        self.message_tx
            .send(CadenceMessage::Tune {
                bitrate_bps,
                framerate,
            })
            .map_err(|_| {
                PipeWireCaptureError::detail(
                    "cadence worker tuning",
                    "worker stopped accepting controls",
                )
            })
    }

    fn check_error(&self) -> Result<(), PipeWireCaptureError> {
        match self.error_rx.try_recv() {
            Ok(detail) => Err(PipeWireCaptureError::detail("cadence worker", detail)),
            Err(TryRecvError::Empty) => Ok(()),
            Err(TryRecvError::Disconnected)
                if self._thread.as_ref().is_some_and(|t| t.is_finished()) =>
            {
                Err(PipeWireCaptureError::detail(
                    "cadence worker",
                    "worker exited unexpectedly",
                ))
            }
            Err(TryRecvError::Disconnected) => Ok(()),
        }
    }

    fn shutdown(&self) {
        let _ = self.message_tx.send(CadenceMessage::Shutdown);
    }
}

impl Drop for CadenceWorker {
    fn drop(&mut self) {
        self.shutdown();
        // Dropping a JoinHandle detaches it. Encoder teardown must never block PipeWire's loop.
        drop(self._thread.take());
    }
}

struct CadenceWorkerState {
    encoder: VaapiEncoderSession,
    frame_buffer: CadenceFrameBuffer,
    clock: CadenceTimestampClock,
    selection: FrameSelectionGate,
    force_keyframe: bool,
    last_keyframe_submission_ns: Option<u64>,
    codec_config_epoch: u32,
    frame_tx: mpsc::Sender<PipeWireVideoFrame>,
    #[cfg(debug_assertions)]
    diagnostic_dump: Option<DiagnosticBitstreamDump>,
    scheduler: ExactCadenceScheduler,
    counters: Arc<VideoPipelineCounters>,
    telemetry: WorkerTelemetry,
}

impl CadenceWorkerState {
    fn run(&mut self, messages: Receiver<CadenceMessage>) -> Result<(), PipeWireCaptureError> {
        loop {
            self.flush_ready_outputs()?;
            if !self.drain_ready_messages(&messages)? {
                return Ok(());
            }
            if let Some((scheduled_timestamp_ns, lateness, missed_ticks)) =
                self.scheduler.take_due_tick()
            {
                self.telemetry.scheduler_missed_ticks = self
                    .telemetry
                    .scheduler_missed_ticks
                    .saturating_add(missed_ticks);
                self.counters
                    .cadence_scheduler_missed_ticks
                    .fetch_add(missed_ticks, Ordering::Relaxed);
                self.tick(scheduled_timestamp_ns, lateness)?;
                continue;
            }
            let timeout = self.scheduler.time_until_next_tick();
            match messages.recv_timeout(timeout) {
                Ok(message) => {
                    if !self.handle_message(message)? {
                        return Ok(());
                    }
                }
                // The next loop iteration services the due cadence tick before reading another
                // frame. A continuously active capture channel must never starve the clock.
                Err(std_mpsc::RecvTimeoutError::Timeout) => {}
                Err(std_mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            }
        }
    }

    fn drain_ready_messages(
        &mut self,
        messages: &Receiver<CadenceMessage>,
    ) -> Result<bool, PipeWireCaptureError> {
        for _ in 0..MAX_CADENCE_MESSAGES_PER_ITERATION {
            match messages.try_recv() {
                Ok(message) => {
                    if !self.handle_message(message)? {
                        return Ok(false);
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return Ok(false),
            }
        }
        Ok(true)
    }

    fn handle_message(&mut self, message: CadenceMessage) -> Result<bool, PipeWireCaptureError> {
        match message {
            CadenceMessage::Frame(frame) => {
                self.telemetry.frames_received += 1;
                self.counters
                    .cadence_frames_received
                    .fetch_add(1, Ordering::Relaxed);
                self.selection.observe(frame.damage);
                if self.frame_buffer.push(frame) {
                    self.telemetry.buffer_overflow_drops += 1;
                    self.counters
                        .cadence_buffer_overflow_drops
                        .fetch_add(1, Ordering::Relaxed);
                }
                self.telemetry.buffer_depth = self.frame_buffer.len() as u64;
                self.counters
                    .cadence_buffer_depth
                    .store(self.frame_buffer.len() as u64, Ordering::Relaxed);
            }
            CadenceMessage::RequestKeyframe => self.force_keyframe = true,
            CadenceMessage::Tune {
                bitrate_bps,
                framerate,
            } => {
                self.encoder.tune(bitrate_bps, framerate)?;
                if self.scheduler.set_fps(framerate) {
                    let dropped = self.frame_buffer.set_fps(framerate) as u64;
                    self.telemetry.buffer_overflow_drops =
                        self.telemetry.buffer_overflow_drops.saturating_add(dropped);
                    self.counters
                        .cadence_buffer_overflow_drops
                        .fetch_add(dropped, Ordering::Relaxed);
                    self.telemetry.buffer_depth = self.frame_buffer.len() as u64;
                    self.counters
                        .cadence_buffer_depth
                        .store(self.frame_buffer.len() as u64, Ordering::Relaxed);
                    self.clock.restart();
                }
            }
            CadenceMessage::Shutdown => return Ok(false),
        }
        Ok(true)
    }

    fn tick(
        &mut self,
        scheduled_timestamp_ns: u64,
        lateness: Duration,
    ) -> Result<(), PipeWireCaptureError> {
        self.telemetry.ticks += 1;
        self.counters.cadence_ticks.fetch_add(1, Ordering::Relaxed);
        self.telemetry.deadline_lateness.record(lateness);
        self.counters
            .deadline_lateness_max_us
            .fetch_max(duration_us(lateness), Ordering::Relaxed);
        let now_ns = self.scheduler.elapsed_ns();
        let was_priming = self.frame_buffer.priming;
        let frame = self.frame_buffer.take_ready();
        self.telemetry.buffer_depth = self.frame_buffer.len() as u64;
        self.counters
            .cadence_buffer_depth
            .store(self.frame_buffer.len() as u64, Ordering::Relaxed);
        if !was_priming && self.frame_buffer.priming {
            self.telemetry.rebuffer_events += 1;
            self.counters
                .cadence_rebuffer_events
                .fetch_add(1, Ordering::Relaxed);
        }
        let Some(frame) = frame else {
            self.telemetry.ticks_without_frame += 1;
            self.counters
                .ticks_without_frame
                .fetch_add(1, Ordering::Relaxed);
            self.telemetry.maybe_log();
            return Ok(());
        };
        if self
            .selection
            .select_scheduled_at(now_ns, scheduled_timestamp_ns, self.force_keyframe)
            .is_none()
        {
            self.telemetry.static_suppression_ticks += 1;
            self.counters
                .static_suppression_ticks
                .fetch_add(1, Ordering::Relaxed);
            self.telemetry.maybe_log();
            return Ok(());
        }
        let timestamp_ns = self
            .clock
            .resolve(frame.pipewire_timestamp_ns, scheduled_timestamp_ns);
        let force_keyframe = std::mem::replace(&mut self.force_keyframe, false)
            || keyframe_is_due(self.last_keyframe_submission_ns, timestamp_ns);
        if force_keyframe {
            self.last_keyframe_submission_ns = Some(timestamp_ns);
        }
        let encode_started = Instant::now();
        self.encoder
            .encode(frame.surface, timestamp_ns, force_keyframe)?;
        let encode_duration = encode_started.elapsed();
        self.telemetry.encode_submission.record(encode_duration);
        let encode_duration_us = duration_us(encode_duration);
        self.counters
            .encode_submit_total_us
            .fetch_add(encode_duration_us, Ordering::Relaxed);
        self.counters
            .encode_submit_max_us
            .fetch_max(encode_duration_us, Ordering::Relaxed);
        self.telemetry.frames_submitted += 1;
        self.counters
            .frames_submitted
            .fetch_add(1, Ordering::Relaxed);
        self.flush_ready_outputs()?;
        self.telemetry.maybe_log();
        Ok(())
    }

    fn flush_ready_outputs(&mut self) -> Result<(), PipeWireCaptureError> {
        loop {
            let poll_started = Instant::now();
            let output = self.encoder.poll()?;
            let poll_duration = poll_started.elapsed();
            self.telemetry.encoder_poll.record(poll_duration);
            let poll_duration_us = duration_us(poll_duration);
            self.counters
                .encoder_poll_total_us
                .fetch_add(poll_duration_us, Ordering::Relaxed);
            self.counters
                .encoder_poll_max_us
                .fetch_max(poll_duration_us, Ordering::Relaxed);
            let Some(output) = output else {
                return Ok(());
            };
            self.telemetry.outputs_ready += 1;
            self.counters.outputs_ready.fetch_add(1, Ordering::Relaxed);
            self.deliver_output(output)?;
        }
    }

    fn deliver_output(&mut self, output: VaapiEncodedOutput) -> Result<(), PipeWireCaptureError> {
        #[cfg(debug_assertions)]
        if self
            .diagnostic_dump
            .as_mut()
            .is_some_and(|dump| dump.write_access_unit(output.bitstream()))
        {
            self.diagnostic_dump = None;
        }
        let frame = match output {
            VaapiEncodedOutput::H264(output) => PipeWireVideoFrame::H264 {
                output,
                codec_config_epoch: self.codec_config_epoch,
            },
            VaapiEncodedOutput::Av1(output) => PipeWireVideoFrame::Av1 {
                output,
                codec_config_epoch: self.codec_config_epoch,
            },
        };
        let delivery_started = Instant::now();
        match self.frame_tx.try_send(frame) {
            Ok(()) => {
                self.telemetry.outputs_delivered += 1;
                self.counters
                    .outputs_delivered
                    .fetch_add(1, Ordering::Relaxed);
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.force_keyframe = true;
                self.telemetry.delivery_drops += 1;
                self.counters.delivery_drops.fetch_add(1, Ordering::Relaxed);
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                return Err(PipeWireCaptureError::detail(
                    "hardware video output delivery",
                    "capture consumer closed",
                ));
            }
        }
        self.telemetry.delivery.record(delivery_started.elapsed());
        Ok(())
    }
}

pub(super) enum SinkOutcome {
    Processed(CaptureMemoryType),
    /// The source frame was intentionally excluded from the configured output cadence.
    Skipped,
    /// A frame selected for delivery could not progress through the pipeline.
    Dropped,
    ConsumerClosed,
}

fn even_dimension(value: u32, name: &'static str) -> Result<u32, PipeWireCaptureError> {
    let even = value & !1;
    (even > 0).then_some(even).ok_or_else(|| {
        PipeWireCaptureError::detail(
            "H.264 configuration",
            format!("negotiated {name} {value} cannot produce a non-zero even surface"),
        )
    })
}

fn bounded_encoder_dimensions(
    source_width: u32,
    source_height: u32,
    maximum: VideoResolution,
) -> Result<(u32, u32), PipeWireCaptureError> {
    let max_width = maximum.width();
    let max_height = maximum.height();
    let (width, height) = if source_width <= max_width && source_height <= max_height {
        (source_width, source_height)
    } else if u64::from(source_height) * u64::from(max_width)
        <= u64::from(max_height) * u64::from(source_width)
    {
        (
            max_width,
            (u64::from(source_height) * u64::from(max_width) / u64::from(source_width)) as u32,
        )
    } else {
        (
            (u64::from(source_width) * u64::from(max_height) / u64::from(source_height)) as u32,
            max_height,
        )
    };
    Ok((
        even_dimension(width, "width")?,
        even_dimension(height, "height")?,
    ))
}

fn negotiated_fps(negotiated: NegotiatedFormat, configured_maximum: u32) -> u32 {
    let (numerator, denominator) = if negotiated.framerate.0 > 0 && negotiated.framerate.1 > 0 {
        negotiated.framerate
    } else if negotiated.max_framerate.0 > 0 && negotiated.max_framerate.1 > 0 {
        negotiated.max_framerate
    } else {
        return configured_maximum;
    };
    numerator.div_ceil(denominator).clamp(1, configured_maximum)
}

/// Bounds conversion work by downstream demand instead of running a second cadence clock.
///
/// Every accepted capture frame owns one reservation from conversion submission until the cadence
/// worker consumes or discards it. An encoder tick therefore opens exactly one future conversion
/// slot. This keeps the asynchronous conversion and cadence queues at a fixed, bounded depth while
/// avoiding phase drift between independent producer and consumer clocks.
struct CadenceSupply {
    target_depth: AtomicUsize,
    reserved: AtomicUsize,
}

impl CadenceSupply {
    fn new(framerate: u32) -> Self {
        Self {
            target_depth: AtomicUsize::new(cadence_buffer_shape(framerate).0),
            reserved: AtomicUsize::new(0),
        }
    }

    fn set_fps(&self, framerate: u32) {
        self.target_depth
            .store(cadence_buffer_shape(framerate).0, Ordering::Release);
    }

    fn try_reserve(self: &Arc<Self>) -> Option<CadenceSupplyReservation> {
        let target_depth = self.target_depth.load(Ordering::Acquire);
        self.reserved
            .try_update(Ordering::AcqRel, Ordering::Acquire, |reserved| {
                (reserved < target_depth).then_some(reserved + 1)
            })
            .ok()?;
        Some(CadenceSupplyReservation {
            supply: Arc::clone(self),
        })
    }

    fn release(&self) {
        let released = self
            .reserved
            .try_update(Ordering::AcqRel, Ordering::Acquire, |reserved| {
                reserved.checked_sub(1)
            });
        debug_assert!(released.is_ok(), "cadence supply reservation underflow");
    }

    fn reserved(&self) -> usize {
        self.reserved.load(Ordering::Acquire)
    }

    fn target_depth(&self) -> usize {
        self.target_depth.load(Ordering::Acquire)
    }
}

struct CadenceSupplyReservation {
    supply: Arc<CadenceSupply>,
}

impl Drop for CadenceSupplyReservation {
    fn drop(&mut self) {
        self.supply.release();
    }
}

/// Selects which capture sample represents each output slot without controlling work capacity.
///
/// PipeWire producers are allowed to deliver variable-rate buffers even when `maxFramerate` is
/// fixed. Mapping their media timestamps onto the nearest exact output slot avoids feeding a
/// regular encoder clock with an irregular "first callback after demand" sequence. `CadenceSupply`
/// remains the sole backpressure authority, so timestamp discontinuities cannot create work.
struct SourceCadenceSelector {
    framerate: u32,
    origin_timestamp_ns: Option<u64>,
    next_slot: u64,
    last_timestamp_ns: Option<u64>,
    repeated_timestamps: u32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SourceCadenceSelection {
    phase_error_ns: Option<i64>,
    skipped_slots: u64,
}

impl SourceCadenceSelector {
    const MAX_REPEATED_TIMESTAMPS_BEFORE_FALLBACK: u32 = 2;

    fn new(framerate: u32) -> Self {
        Self {
            framerate: framerate.max(1),
            origin_timestamp_ns: None,
            next_slot: 0,
            last_timestamp_ns: None,
            repeated_timestamps: 0,
        }
    }

    fn set_fps(&mut self, framerate: u32) -> bool {
        let framerate = framerate.max(1);
        if self.framerate == framerate {
            return false;
        }
        self.framerate = framerate;
        self.reset();
        true
    }

    fn select(&mut self, timestamp_ns: Option<u64>) -> Option<SourceCadenceSelection> {
        let Some(timestamp_ns) = timestamp_ns else {
            // Missing timestamps must not stop a live stream. A demand reservation still bounds
            // this fallback to one accepted frame per consumed output slot.
            if self.origin_timestamp_ns.is_some() {
                self.next_slot = self.next_slot.saturating_add(1);
            }
            self.repeated_timestamps = 0;
            return Some(SourceCadenceSelection::default());
        };

        if let Some(previous_timestamp_ns) = self.last_timestamp_ns {
            match timestamp_ns.cmp(&previous_timestamp_ns) {
                std::cmp::Ordering::Less => return Some(self.anchor(timestamp_ns)),
                std::cmp::Ordering::Equal => {
                    self.repeated_timestamps = self.repeated_timestamps.saturating_add(1);
                    if self.repeated_timestamps <= Self::MAX_REPEATED_TIMESTAMPS_BEFORE_FALLBACK {
                        return None;
                    }
                    // A stalled producer timestamp is not a safe liveness clock. Fall back to
                    // downstream demand until the source timestamp progresses again.
                    self.origin_timestamp_ns = None;
                    self.next_slot = 0;
                    return Some(SourceCadenceSelection::default());
                }
                std::cmp::Ordering::Greater => {}
            }
        }

        self.last_timestamp_ns = Some(timestamp_ns);
        self.repeated_timestamps = 0;
        let Some(origin_timestamp_ns) = self.origin_timestamp_ns else {
            return Some(self.anchor(timestamp_ns));
        };
        let elapsed_ns = timestamp_ns.saturating_sub(origin_timestamp_ns);
        // Round to the nearest output slot, resolving an exact half-frame tie toward the older
        // slot. That preserves exact every-other-frame sampling for a 120 Hz source at 60 fps.
        let nearest_slot = ((u128::from(elapsed_ns) * u128::from(self.framerate)
            + 499_999_999_u128)
            / 1_000_000_000_u128)
            .min(u128::from(u64::MAX)) as u64;
        if nearest_slot < self.next_slot {
            return None;
        }

        let skipped_slots = nearest_slot.saturating_sub(self.next_slot);
        self.next_slot = nearest_slot.saturating_add(1);
        let target_timestamp_ns =
            origin_timestamp_ns.saturating_add(frame_slot_offset_ns(nearest_slot, self.framerate));
        Some(SourceCadenceSelection {
            phase_error_ns: Some(signed_timestamp_difference_ns(
                timestamp_ns,
                target_timestamp_ns,
            )),
            skipped_slots,
        })
    }

    fn anchor(&mut self, timestamp_ns: u64) -> SourceCadenceSelection {
        self.origin_timestamp_ns = Some(timestamp_ns);
        self.next_slot = 1;
        self.last_timestamp_ns = Some(timestamp_ns);
        self.repeated_timestamps = 0;
        SourceCadenceSelection {
            phase_error_ns: Some(0),
            skipped_slots: 0,
        }
    }

    fn reset(&mut self) {
        self.origin_timestamp_ns = None;
        self.next_slot = 0;
        self.last_timestamp_ns = None;
        self.repeated_timestamps = 0;
    }
}

fn signed_timestamp_difference_ns(timestamp_ns: u64, target_timestamp_ns: u64) -> i64 {
    let difference = i128::from(timestamp_ns) - i128::from(target_timestamp_ns);
    difference.clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64
}

struct ExactCadenceScheduler {
    started_at: Instant,
    framerate: u32,
    next_slot: u64,
}

impl ExactCadenceScheduler {
    fn new(framerate: u32) -> Self {
        Self {
            started_at: Instant::now(),
            framerate: framerate.max(1),
            next_slot: 1,
        }
    }

    /// Updates the clock rate and reports whether its time base actually changed.
    fn set_fps(&mut self, framerate: u32) -> bool {
        let framerate = framerate.max(1);
        if self.framerate == framerate {
            return false;
        }
        self.started_at = Instant::now();
        self.framerate = framerate;
        self.next_slot = 1;
        true
    }

    fn time_until_next_tick(&self) -> Duration {
        let deadline = self.started_at
            + Duration::from_nanos(frame_deadline_offset_ns(self.next_slot, self.framerate));
        deadline.saturating_duration_since(Instant::now())
    }

    fn take_due_tick(&mut self) -> Option<(u64, Duration, u64)> {
        self.take_due_tick_at(self.elapsed_ns())
    }

    fn take_due_tick_at(&mut self, elapsed_ns: u64) -> Option<(u64, Duration, u64)> {
        let latest_due_slot = ((u128::from(elapsed_ns) * u128::from(self.framerate))
            / 1_000_000_000_u128)
            .min(u128::from(u64::MAX)) as u64;
        if latest_due_slot < self.next_slot {
            return None;
        }
        // Skip missed deadlines rather than bursting stale submissions after a scheduler stall.
        let selected_slot = latest_due_slot;
        let missed_ticks = selected_slot.saturating_sub(self.next_slot);
        self.next_slot = selected_slot.saturating_add(1);
        let scheduled_timestamp_ns = frame_slot_offset_ns(selected_slot, self.framerate);
        Some((
            scheduled_timestamp_ns,
            Duration::from_nanos(elapsed_ns.saturating_sub(scheduled_timestamp_ns)),
            missed_ticks,
        ))
    }

    fn elapsed_ns(&self) -> u64 {
        self.started_at
            .elapsed()
            .as_nanos()
            .min(u128::from(u64::MAX)) as u64
    }
}

#[derive(Default)]
struct StageTiming {
    samples: u64,
    total_ns: u128,
    max_ns: u64,
}

impl StageTiming {
    fn record(&mut self, duration: Duration) {
        let duration_ns = duration.as_nanos().min(u128::from(u64::MAX)) as u64;
        self.samples = self.samples.saturating_add(1);
        self.total_ns = self.total_ns.saturating_add(u128::from(duration_ns));
        self.max_ns = self.max_ns.max(duration_ns);
    }

    fn average_us(&self) -> u64 {
        if self.samples == 0 {
            return 0;
        }
        (self.total_ns / u128::from(self.samples) / 1_000).min(u128::from(u64::MAX)) as u64
    }

    const fn max_us(&self) -> u64 {
        self.max_ns / 1_000
    }
}

fn duration_us(duration: Duration) -> u64 {
    (duration.as_nanos() / 1_000).min(u128::from(u64::MAX)) as u64
}

struct SourceTimingTelemetry {
    pts_samples: u64,
    pts_progress_ns: u64,
    pts_repeats: u64,
    pts_regressions: u64,
    pts_delta_min_ns: u64,
    pts_delta_max_ns: u64,
    last_pts_ns: Option<u64>,
    sequence_samples: u64,
    sequence_progress: u64,
    sequence_repeats: u64,
    sequence_regressions: u64,
    sequence_max_step: u64,
    sequence_step_one: u64,
    sequence_step_two: u64,
    sequence_step_three_or_more: u64,
    last_sequence: Option<u64>,
}

impl SourceTimingTelemetry {
    fn new() -> Self {
        Self {
            pts_samples: 0,
            pts_progress_ns: 0,
            pts_repeats: 0,
            pts_regressions: 0,
            pts_delta_min_ns: u64::MAX,
            pts_delta_max_ns: 0,
            last_pts_ns: None,
            sequence_samples: 0,
            sequence_progress: 0,
            sequence_repeats: 0,
            sequence_regressions: 0,
            sequence_max_step: 0,
            sequence_step_one: 0,
            sequence_step_two: 0,
            sequence_step_three_or_more: 0,
            last_sequence: None,
        }
    }

    fn observe(&mut self, timestamp_ns: Option<u64>, sequence: Option<u64>) {
        if let Some(timestamp_ns) = timestamp_ns {
            self.pts_samples = self.pts_samples.saturating_add(1);
            if let Some(previous) = self.last_pts_ns {
                match timestamp_ns.cmp(&previous) {
                    std::cmp::Ordering::Greater => {
                        let delta = timestamp_ns - previous;
                        self.pts_progress_ns = self.pts_progress_ns.saturating_add(delta);
                        self.pts_delta_min_ns = self.pts_delta_min_ns.min(delta);
                        self.pts_delta_max_ns = self.pts_delta_max_ns.max(delta);
                    }
                    std::cmp::Ordering::Equal => {
                        self.pts_repeats = self.pts_repeats.saturating_add(1);
                    }
                    std::cmp::Ordering::Less => {
                        self.pts_regressions = self.pts_regressions.saturating_add(1);
                    }
                }
            }
            self.last_pts_ns = Some(timestamp_ns);
        }
        if let Some(sequence) = sequence {
            self.sequence_samples = self.sequence_samples.saturating_add(1);
            if let Some(previous) = self.last_sequence {
                match sequence.cmp(&previous) {
                    std::cmp::Ordering::Greater => {
                        let step = sequence - previous;
                        self.sequence_progress = self.sequence_progress.saturating_add(step);
                        self.sequence_max_step = self.sequence_max_step.max(step);
                        match step {
                            1 => self.sequence_step_one = self.sequence_step_one.saturating_add(1),
                            2 => self.sequence_step_two = self.sequence_step_two.saturating_add(1),
                            _ => {
                                self.sequence_step_three_or_more =
                                    self.sequence_step_three_or_more.saturating_add(1);
                            }
                        }
                    }
                    std::cmp::Ordering::Equal => {
                        self.sequence_repeats = self.sequence_repeats.saturating_add(1);
                    }
                    std::cmp::Ordering::Less => {
                        self.sequence_regressions = self.sequence_regressions.saturating_add(1);
                    }
                }
            }
            self.last_sequence = Some(sequence);
        }
    }

    fn pts_delta_min_ns(&self) -> u64 {
        if self.pts_delta_min_ns == u64::MAX {
            0
        } else {
            self.pts_delta_min_ns
        }
    }
}

struct CaptureTelemetry {
    report_started: Instant,
    capture_arrivals: u64,
    admission_skips: u64,
    supply_skips: u64,
    source_phase_skips: u64,
    source_slots_skipped: u64,
    source_phase_samples: u64,
    source_phase_abs_total_ns: u128,
    source_phase_abs_max_ns: u64,
    ring_full_drops: u64,
    surface_starvation_drops: u64,
    conversions_submitted: u64,
    conversions_completed: u64,
    frames_forwarded: u64,
    vpp_fallbacks: u64,
    source_timing: SourceTimingTelemetry,
    selected_source_timing: SourceTimingTelemetry,
    capture_callback: StageTiming,
    conversion_submission: StageTiming,
    fence_latency: StageTiming,
}

impl CaptureTelemetry {
    fn new() -> Self {
        Self {
            report_started: Instant::now(),
            capture_arrivals: 0,
            admission_skips: 0,
            supply_skips: 0,
            source_phase_skips: 0,
            source_slots_skipped: 0,
            source_phase_samples: 0,
            source_phase_abs_total_ns: 0,
            source_phase_abs_max_ns: 0,
            ring_full_drops: 0,
            surface_starvation_drops: 0,
            conversions_submitted: 0,
            conversions_completed: 0,
            frames_forwarded: 0,
            vpp_fallbacks: 0,
            source_timing: SourceTimingTelemetry::new(),
            selected_source_timing: SourceTimingTelemetry::new(),
            capture_callback: StageTiming::default(),
            conversion_submission: StageTiming::default(),
            fence_latency: StageTiming::default(),
        }
    }

    fn observe_source_timing(&mut self, timestamp_ns: Option<u64>, sequence: Option<u64>) {
        self.source_timing.observe(timestamp_ns, sequence);
    }

    fn observe_selected_source_timing(&mut self, timestamp_ns: Option<u64>, sequence: Option<u64>) {
        self.selected_source_timing.observe(timestamp_ns, sequence);
    }

    fn observe_source_phase_selection(&mut self, selection: SourceCadenceSelection) {
        self.source_slots_skipped = self
            .source_slots_skipped
            .saturating_add(selection.skipped_slots);
        if let Some(phase_error_ns) = selection.phase_error_ns {
            let absolute_error_ns = phase_error_ns.unsigned_abs();
            self.source_phase_samples = self.source_phase_samples.saturating_add(1);
            self.source_phase_abs_total_ns = self
                .source_phase_abs_total_ns
                .saturating_add(u128::from(absolute_error_ns));
            self.source_phase_abs_max_ns = self.source_phase_abs_max_ns.max(absolute_error_ns);
        }
    }

    fn source_phase_abs_average_us(&self) -> u64 {
        if self.source_phase_samples == 0 {
            return 0;
        }
        (self.source_phase_abs_total_ns / u128::from(self.source_phase_samples) / 1_000)
            .min(u128::from(u64::MAX)) as u64
    }

    fn maybe_log(&mut self, supply_reserved: usize, supply_target: usize) {
        if self.report_started.elapsed() < TELEMETRY_INTERVAL {
            return;
        }
        tracing::info!(
            capture_arrivals = self.capture_arrivals,
            admission_skips = self.admission_skips,
            supply_skips = self.supply_skips,
            source_phase_skips = self.source_phase_skips,
            source_slots_skipped = self.source_slots_skipped,
            source_phase_abs_avg_us = self.source_phase_abs_average_us(),
            source_phase_abs_max_us = self.source_phase_abs_max_ns / 1_000,
            ring_full_drops = self.ring_full_drops,
            surface_starvation_drops = self.surface_starvation_drops,
            conversions_submitted = self.conversions_submitted,
            conversions_completed = self.conversions_completed,
            frames_forwarded = self.frames_forwarded,
            vpp_fallbacks = self.vpp_fallbacks,
            supply_reserved,
            supply_target,
            source_pts_samples = self.source_timing.pts_samples,
            source_pts_progress_ns = self.source_timing.pts_progress_ns,
            source_pts_repeats = self.source_timing.pts_repeats,
            source_pts_regressions = self.source_timing.pts_regressions,
            source_pts_delta_min_ns = self.source_timing.pts_delta_min_ns(),
            source_pts_delta_max_ns = self.source_timing.pts_delta_max_ns,
            source_sequence_samples = self.source_timing.sequence_samples,
            source_sequence_progress = self.source_timing.sequence_progress,
            source_sequence_repeats = self.source_timing.sequence_repeats,
            source_sequence_regressions = self.source_timing.sequence_regressions,
            source_sequence_max_step = self.source_timing.sequence_max_step,
            selected_source_pts_samples = self.selected_source_timing.pts_samples,
            selected_source_pts_progress_ns = self.selected_source_timing.pts_progress_ns,
            selected_source_pts_repeats = self.selected_source_timing.pts_repeats,
            selected_source_pts_regressions = self.selected_source_timing.pts_regressions,
            selected_source_pts_delta_min_ns = self.selected_source_timing.pts_delta_min_ns(),
            selected_source_pts_delta_max_ns = self.selected_source_timing.pts_delta_max_ns,
            selected_source_sequence_samples = self.selected_source_timing.sequence_samples,
            selected_source_sequence_progress = self.selected_source_timing.sequence_progress,
            selected_source_sequence_repeats = self.selected_source_timing.sequence_repeats,
            selected_source_sequence_regressions = self.selected_source_timing.sequence_regressions,
            selected_source_sequence_max_step = self.selected_source_timing.sequence_max_step,
            selected_source_sequence_step_one = self.selected_source_timing.sequence_step_one,
            selected_source_sequence_step_two = self.selected_source_timing.sequence_step_two,
            selected_source_sequence_step_three_or_more =
                self.selected_source_timing.sequence_step_three_or_more,
            capture_avg_us = self.capture_callback.average_us(),
            capture_max_us = self.capture_callback.max_us(),
            conversion_submit_avg_us = self.conversion_submission.average_us(),
            conversion_submit_max_us = self.conversion_submission.max_us(),
            fence_latency_avg_us = self.fence_latency.average_us(),
            fence_latency_max_us = self.fence_latency.max_us(),
            "asynchronous capture/conversion cadence telemetry"
        );
        *self = Self::new();
    }
}

struct WorkerTelemetry {
    report_started: Instant,
    frames_received: u64,
    buffer_overflow_drops: u64,
    rebuffer_events: u64,
    buffer_depth: u64,
    ticks: u64,
    scheduler_missed_ticks: u64,
    ticks_without_frame: u64,
    static_suppression_ticks: u64,
    frames_submitted: u64,
    outputs_ready: u64,
    outputs_delivered: u64,
    delivery_drops: u64,
    deadline_lateness: StageTiming,
    encode_submission: StageTiming,
    encoder_poll: StageTiming,
    delivery: StageTiming,
}

impl WorkerTelemetry {
    fn new() -> Self {
        Self {
            report_started: Instant::now(),
            frames_received: 0,
            buffer_overflow_drops: 0,
            rebuffer_events: 0,
            buffer_depth: 0,
            ticks: 0,
            scheduler_missed_ticks: 0,
            ticks_without_frame: 0,
            static_suppression_ticks: 0,
            frames_submitted: 0,
            outputs_ready: 0,
            outputs_delivered: 0,
            delivery_drops: 0,
            deadline_lateness: StageTiming::default(),
            encode_submission: StageTiming::default(),
            encoder_poll: StageTiming::default(),
            delivery: StageTiming::default(),
        }
    }

    fn maybe_log(&mut self) {
        if self.report_started.elapsed() < TELEMETRY_INTERVAL {
            return;
        }
        tracing::info!(
            frames_received = self.frames_received,
            buffer_overflow_drops = self.buffer_overflow_drops,
            rebuffer_events = self.rebuffer_events,
            buffer_depth = self.buffer_depth,
            cadence_ticks = self.ticks,
            scheduler_missed_ticks = self.scheduler_missed_ticks,
            ticks_without_frame = self.ticks_without_frame,
            static_suppression_ticks = self.static_suppression_ticks,
            frames_submitted = self.frames_submitted,
            outputs_ready = self.outputs_ready,
            outputs_delivered = self.outputs_delivered,
            delivery_drops = self.delivery_drops,
            deadline_lateness_avg_us = self.deadline_lateness.average_us(),
            deadline_lateness_max_us = self.deadline_lateness.max_us(),
            encode_submit_avg_us = self.encode_submission.average_us(),
            encode_submit_max_us = self.encode_submission.max_us(),
            encoder_poll_avg_us = self.encoder_poll.average_us(),
            encoder_poll_max_us = self.encoder_poll.max_us(),
            delivery_avg_us = self.delivery.average_us(),
            delivery_max_us = self.delivery.max_us(),
            "independent encoder cadence telemetry"
        );
        *self = Self::new();
    }
}

struct CadenceTimestampClock {
    scheduled_origin_ns: Option<u64>,
    media_origin_ns: Option<u64>,
    last_timestamp_ns: Option<u64>,
}

impl CadenceTimestampClock {
    fn new() -> Self {
        Self {
            scheduled_origin_ns: None,
            media_origin_ns: None,
            last_timestamp_ns: None,
        }
    }

    fn restart(&mut self) {
        self.scheduled_origin_ns = None;
        self.media_origin_ns = None;
    }

    fn resolve(&mut self, pipewire_timestamp_ns: Option<u64>, scheduled_timestamp_ns: u64) -> u64 {
        let scheduled_origin_ns = *self
            .scheduled_origin_ns
            .get_or_insert(scheduled_timestamp_ns);
        let media_origin_ns = *self.media_origin_ns.get_or_insert_with(|| {
            let candidate = pipewire_timestamp_ns.unwrap_or(scheduled_timestamp_ns);
            self.last_timestamp_ns
                .map_or(candidate, |last| candidate.max(last.saturating_add(1)))
        });
        let candidate = media_origin_ns
            .saturating_add(scheduled_timestamp_ns.saturating_sub(scheduled_origin_ns));
        let timestamp = self.last_timestamp_ns.map_or(candidate, |last| {
            if candidate > last {
                candidate
            } else {
                last.saturating_add(1)
            }
        });
        self.last_timestamp_ns = Some(timestamp);
        timestamp
    }
}

struct FrameSelectionGate {
    damage_metadata_trusted: bool,
    pending_damage: bool,
    last_emission_ns: Option<u64>,
}

impl FrameSelectionGate {
    fn new(_framerate: u32) -> Self {
        Self {
            damage_metadata_trusted: false,
            pending_damage: false,
            last_emission_ns: None,
        }
    }

    fn observe(&mut self, damage: CapturedFrameDamage) {
        match damage {
            CapturedFrameDamage::Unavailable => {
                self.damage_metadata_trusted = false;
                self.pending_damage = true;
            }
            CapturedFrameDamage::Unchanged => {}
            CapturedFrameDamage::Changed => {
                self.damage_metadata_trusted = true;
                self.pending_damage = true;
            }
        }
    }

    fn select_scheduled_at(
        &mut self,
        arrival_ns: u64,
        scheduled_timestamp_ns: u64,
        force_keyframe: bool,
    ) -> Option<u64> {
        let static_refresh_due = self.last_emission_ns.is_none_or(|last_emission_ns| {
            arrival_ns.saturating_sub(last_emission_ns) >= STATIC_REFRESH_INTERVAL_NS
        });
        if !force_keyframe
            && self.damage_metadata_trusted
            && !self.pending_damage
            && !static_refresh_due
        {
            return None;
        }
        self.pending_damage = false;
        self.last_emission_ns = Some(arrival_ns);
        Some(scheduled_timestamp_ns)
    }
}

fn frame_slot_offset_ns(slot: u64, framerate: u32) -> u64 {
    ((u128::from(slot) * 1_000_000_000_u128) / u128::from(framerate.max(1)))
        .min(u128::from(u64::MAX)) as u64
}

fn frame_deadline_offset_ns(slot: u64, framerate: u32) -> u64 {
    let framerate = u128::from(framerate.max(1));
    ((u128::from(slot) * 1_000_000_000_u128).saturating_add(framerate - 1) / framerate)
        .min(u128::from(u64::MAX)) as u64
}

fn keyframe_is_due(last_keyframe_ns: Option<u64>, timestamp_ns: u64) -> bool {
    last_keyframe_ns.is_none_or(|last_keyframe_ns| {
        timestamp_ns.saturating_sub(last_keyframe_ns) >= MAX_KEYFRAME_INTERVAL_NS
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observe_and_select_at(
        gate: &mut FrameSelectionGate,
        arrival_ns: u64,
        damage: CapturedFrameDamage,
        force_keyframe: bool,
    ) -> Option<u64> {
        gate.observe(damage);
        gate.select_scheduled_at(arrival_ns, arrival_ns, force_keyframe)
    }

    #[test]
    fn encoder_dimensions_are_even_without_upscaling_capture() {
        let maximum = VideoResolution::new(2_560, 1_440).expect("valid output bounds");
        assert_eq!(
            bounded_encoder_dimensions(1_921, 1_081, maximum).expect("valid"),
            (1_920, 1_080)
        );
        assert_eq!(
            bounded_encoder_dimensions(1_920, 1_080, maximum).expect("valid"),
            (1_920, 1_080)
        );
    }

    #[test]
    fn encoder_dimensions_scale_native_portal_frames_inside_output_bounds() {
        let maximum = VideoResolution::new(2_560, 1_440).expect("valid output bounds");
        assert_eq!(
            bounded_encoder_dimensions(3_840, 2_160, maximum).expect("valid"),
            (2_560, 1_440)
        );
        assert_eq!(
            bounded_encoder_dimensions(3_440, 1_440, maximum).expect("valid"),
            (2_560, 1_070)
        );
        assert_eq!(
            bounded_encoder_dimensions(1_600, 1_200, maximum).expect("valid"),
            (1_600, 1_200)
        );
    }

    #[test]
    fn cadence_clock_uses_scheduled_intervals_and_never_moves_backwards() {
        let mut clock = CadenceTimestampClock::new();
        assert_eq!(clock.resolve(Some(10), 0), 10);
        assert_eq!(clock.resolve(Some(9), 16_666_666), 16_666_676);
        assert_eq!(clock.resolve(Some(11), 33_333_333), 33_333_343);

        clock.restart();
        assert_eq!(clock.resolve(Some(5), 0), 33_333_344);
    }

    #[test]
    fn exact_scheduler_emits_rational_60hz_deadlines() {
        let mut scheduler = ExactCadenceScheduler::new(60);
        assert_eq!(scheduler.take_due_tick_at(0), None);
        assert_eq!(scheduler.take_due_tick_at(16_666_666), None);
        assert_eq!(
            scheduler.take_due_tick_at(16_666_667),
            Some((16_666_666, Duration::from_nanos(1), 0))
        );
        assert_eq!(
            scheduler.take_due_tick_at(33_333_334),
            Some((33_333_333, Duration::from_nanos(1), 0))
        );
    }

    #[test]
    fn exact_scheduler_skips_missed_slots_instead_of_bursting() {
        let mut scheduler = ExactCadenceScheduler::new(60);
        assert_eq!(
            scheduler.take_due_tick_at(500_000_000),
            Some((500_000_000, Duration::ZERO, 29))
        );
        assert_eq!(scheduler.take_due_tick_at(501_000_000), None);
    }

    #[test]
    fn repeated_rate_tuning_does_not_restart_the_cadence_clock() {
        let mut scheduler = ExactCadenceScheduler::new(60);
        assert_eq!(
            scheduler.take_due_tick_at(16_666_667),
            Some((16_666_666, Duration::from_nanos(1), 0))
        );
        assert!(!scheduler.set_fps(60));
        assert_eq!(
            scheduler.take_due_tick_at(33_333_334),
            Some((33_333_333, Duration::from_nanos(1), 0))
        );
        assert!(scheduler.set_fps(30));
        assert_eq!(scheduler.take_due_tick_at(16_666_667), None);
    }

    #[test]
    fn repeated_rate_tuning_does_not_reprime_the_cadence_buffer() {
        let mut buffer = CadenceFrameBuffer::<()>::new(60);
        buffer.priming = false;
        assert_eq!(buffer.set_fps(60), 0);
        assert!(!buffer.priming);

        assert_eq!(buffer.set_fps(30), 0);
        assert!(!buffer.priming);
        assert_eq!(
            (buffer.target_depth, buffer.capacity),
            cadence_buffer_shape(30)
        );
    }

    #[test]
    fn cadence_buffer_releases_sparse_window_frames_after_target_delay() {
        let mut buffer = CadenceFrameBuffer::<u32>::new(60);
        let t0 = Instant::now();
        buffer.push_at(t0, 1);

        assert_eq!(buffer.take_ready_at(t0 + Duration::from_millis(16)), None);
        assert_eq!(buffer.take_ready_at(t0 + Duration::from_millis(66)), None);
        assert_eq!(
            buffer.take_ready_at(t0 + Duration::from_millis(u64::from(CADENCE_BUFFER_TARGET_MS))),
            Some(1)
        );
        assert_eq!(buffer.take_ready_at(t0 + Duration::from_millis(83)), None);
        assert!(buffer.priming);
    }

    #[test]
    fn negotiated_fps_respects_variable_rate_max_framerate_ceiling() {
        let window_60hz = NegotiatedFormat {
            format: crate::RawPixelFormat::Bgra,
            width: 2_512,
            height: 1_341,
            framerate: (0, 1),
            max_framerate: (60, 1),
            modifier: Some(0),
            plane_count: 1,
        };
        assert_eq!(negotiated_fps(window_60hz, 120), 60);
        assert_eq!(negotiated_fps(window_60hz, 60), 60);
        assert_eq!(negotiated_fps(window_60hz, 30), 30);

        let monitor_oversampled = NegotiatedFormat {
            max_framerate: (120, 1),
            ..window_60hz
        };
        assert_eq!(negotiated_fps(monitor_oversampled, 60), 60);

        let missing_ceiling = NegotiatedFormat {
            max_framerate: (0, 0),
            ..window_60hz
        };
        assert_eq!(negotiated_fps(missing_ceiling, 60), 60);
    }

    #[test]
    fn cadence_supply_is_bounded_by_the_playout_reserve() {
        let supply = Arc::new(CadenceSupply::new(60));
        let target = cadence_buffer_shape(60).0;
        let mut reservations = (0..target)
            .map(|_| supply.try_reserve().expect("reserve has capacity"))
            .collect::<VecDeque<_>>();

        assert_eq!(supply.reserved(), target);
        assert!(supply.try_reserve().is_none());

        reservations.pop_front();
        reservations.push_back(supply.try_reserve().expect("consumption opens one slot"));
        assert_eq!(supply.reserved(), target);
        assert!(supply.try_reserve().is_none());
    }

    #[test]
    fn cadence_supply_cannot_drift_from_repeated_consumer_ticks() {
        let supply = Arc::new(CadenceSupply::new(60));
        let target = cadence_buffer_shape(60).0;
        let mut reservations = (0..target)
            .map(|_| supply.try_reserve().expect("reserve has capacity"))
            .collect::<VecDeque<_>>();

        for _ in 0..100_000 {
            reservations.pop_front();
            reservations.push_back(supply.try_reserve().expect("tick opens one slot"));
            assert_eq!(supply.reserved(), target);
        }
    }

    #[test]
    fn cadence_supply_recovers_only_the_consumed_depth() {
        let supply = Arc::new(CadenceSupply::new(60));
        let target = cadence_buffer_shape(60).0;
        let mut reservations = (0..target)
            .map(|_| supply.try_reserve().expect("reserve has capacity"))
            .collect::<Vec<_>>();

        reservations.truncate(target - 2);
        assert_eq!(supply.reserved(), target - 2);
        let recovered = [
            supply
                .try_reserve()
                .expect("first consumed slot is available"),
            supply
                .try_reserve()
                .expect("second consumed slot is available"),
        ];
        assert!(supply.try_reserve().is_none());
        assert_eq!(recovered.len(), 2);
    }

    #[test]
    fn cadence_supply_rate_change_preserves_in_flight_reservations() {
        let supply = Arc::new(CadenceSupply::new(60));
        let mut reservations = (0..cadence_buffer_shape(60).0)
            .map(|_| supply.try_reserve().expect("reserve has capacity"))
            .collect::<Vec<_>>();

        supply.set_fps(30);
        assert_eq!(supply.target_depth(), cadence_buffer_shape(30).0);
        assert!(supply.try_reserve().is_none());
        reservations.truncate(cadence_buffer_shape(30).0 - 1);
        reservations.push(supply.try_reserve().expect("new target has one slot"));
        assert_eq!(supply.reserved(), cadence_buffer_shape(30).0);
    }

    #[test]
    fn source_cadence_selects_exactly_every_other_120hz_frame_at_60fps() {
        let mut selector = SourceCadenceSelector::new(60);
        let selected = (0_u64..=120)
            .filter_map(|source_slot| {
                let timestamp_ns = frame_slot_offset_ns(source_slot, 120);
                selector
                    .select(Some(timestamp_ns))
                    .map(|selection| (source_slot, selection))
            })
            .collect::<Vec<_>>();

        assert_eq!(selected.len(), 61);
        assert!(selected.iter().all(|(source_slot, _)| source_slot % 2 == 0));
        assert!(
            selected
                .iter()
                .all(|(_, selection)| selection.phase_error_ns == Some(0))
        );
    }

    #[test]
    fn source_cadence_bounds_phase_error_for_variable_rate_arrivals() {
        let mut selector = SourceCadenceSelector::new(60);
        let mut timestamp_ns = 0_u64;
        let mut source_index = 0_usize;
        let mut selections = Vec::new();

        while timestamp_ns <= 1_000_000_000 {
            if let Some(selection) = selector.select(Some(timestamp_ns)) {
                selections.push(selection);
            }
            timestamp_ns = timestamp_ns.saturating_add(if source_index.is_multiple_of(2) {
                7_000_000
            } else {
                14_000_000
            });
            source_index += 1;
        }

        assert!((60..=61).contains(&selections.len()));
        assert!(
            selections
                .iter()
                .all(|selection| selection.skipped_slots == 0)
        );
        assert!(selections.iter().all(|selection| {
            selection
                .phase_error_ns
                .is_some_and(|error_ns| error_ns.unsigned_abs() <= 8_333_334)
        }));
    }

    #[test]
    fn source_cadence_falls_back_when_timestamps_are_unusable() {
        let mut selector = SourceCadenceSelector::new(60);

        assert!(selector.select(Some(100)).is_some());
        assert_eq!(selector.select(Some(100)), None);
        assert_eq!(selector.select(Some(100)), None);
        assert_eq!(
            selector.select(Some(100)),
            Some(SourceCadenceSelection::default())
        );
        assert_eq!(
            selector.select(Some(100)),
            Some(SourceCadenceSelection::default())
        );
        assert_eq!(
            selector.select(None),
            Some(SourceCadenceSelection::default())
        );
        assert_eq!(
            selector.select(Some(110)),
            Some(SourceCadenceSelection {
                phase_error_ns: Some(0),
                skipped_slots: 0,
            })
        );
        assert_eq!(
            selector.select(Some(5)),
            Some(SourceCadenceSelection {
                phase_error_ns: Some(0),
                skipped_slots: 0,
            })
        );
    }

    #[test]
    fn source_cadence_rate_change_reanchors_only_when_the_rate_changes() {
        let mut selector = SourceCadenceSelector::new(60);

        assert!(selector.select(Some(1_000)).is_some());
        assert!(!selector.set_fps(60));
        assert_eq!(selector.select(Some(1_000)), None);
        assert!(selector.set_fps(30));
        assert_eq!(
            selector.select(Some(1_000)),
            Some(SourceCadenceSelection {
                phase_error_ns: Some(0),
                skipped_slots: 0,
            })
        );
    }

    #[test]
    fn source_timing_telemetry_exposes_uneven_selected_steps() {
        let mut timing = SourceTimingTelemetry::new();
        timing.observe(Some(100), Some(10));
        timing.observe(Some(110), Some(11));
        timing.observe(Some(130), Some(13));
        timing.observe(Some(160), Some(16));

        assert_eq!(timing.pts_progress_ns, 60);
        assert_eq!(timing.pts_delta_min_ns(), 10);
        assert_eq!(timing.pts_delta_max_ns, 30);
        assert_eq!(timing.sequence_step_one, 1);
        assert_eq!(timing.sequence_step_two, 1);
        assert_eq!(timing.sequence_step_three_or_more, 1);
        assert_eq!(timing.sequence_max_step, 3);
    }

    #[test]
    fn frame_selection_does_not_trust_empty_damage_without_evidence() {
        let mut gate = FrameSelectionGate::new(60);

        assert!(
            observe_and_select_at(&mut gate, 0, CapturedFrameDamage::Unchanged, false).is_some()
        );
        assert!(
            observe_and_select_at(&mut gate, 16_666_667, CapturedFrameDamage::Unchanged, false,)
                .is_some()
        );
    }

    #[test]
    fn frame_selection_idles_after_damage_metadata_is_proven() {
        let mut gate = FrameSelectionGate::new(60);

        assert!(observe_and_select_at(&mut gate, 0, CapturedFrameDamage::Changed, false).is_some());
        assert_eq!(
            observe_and_select_at(&mut gate, 16_666_667, CapturedFrameDamage::Unchanged, false,),
            None
        );
        assert_eq!(
            observe_and_select_at(
                &mut gate,
                499_999_999,
                CapturedFrameDamage::Unchanged,
                false,
            ),
            None
        );
        assert!(
            observe_and_select_at(
                &mut gate,
                516_666_666,
                CapturedFrameDamage::Unchanged,
                false,
            )
            .is_some()
        );
    }

    #[test]
    fn frame_selection_latches_motion_between_output_slots() {
        let mut gate = FrameSelectionGate::new(60);

        assert!(observe_and_select_at(&mut gate, 0, CapturedFrameDamage::Changed, false).is_some());
        gate.observe(CapturedFrameDamage::Changed);
        assert!(
            observe_and_select_at(&mut gate, 16_666_667, CapturedFrameDamage::Unchanged, false,)
                .is_some()
        );
    }

    #[test]
    fn frame_selection_honors_keyframes_and_unavailable_damage() {
        let mut gate = FrameSelectionGate::new(60);

        assert!(observe_and_select_at(&mut gate, 0, CapturedFrameDamage::Changed, false).is_some());
        assert!(
            observe_and_select_at(&mut gate, 16_666_667, CapturedFrameDamage::Unchanged, true,)
                .is_some()
        );
        assert!(
            observe_and_select_at(
                &mut gate,
                33_333_334,
                CapturedFrameDamage::Unavailable,
                false,
            )
            .is_some()
        );
        assert!(
            observe_and_select_at(&mut gate, 50_000_001, CapturedFrameDamage::Unchanged, false,)
                .is_some()
        );
    }

    #[test]
    fn real_time_keyframe_backstop_is_infrequent_but_survives_static_suppression() {
        assert!(keyframe_is_due(None, 10));
        assert!(!keyframe_is_due(Some(10), 30_000_000_009));
        assert!(keyframe_is_due(Some(10), 30_000_000_010));
    }
}

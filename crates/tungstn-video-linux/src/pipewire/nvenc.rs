//! PipeWire capture sink and dedicated encode worker for native Linux NVIDIA NVENC.
//!
//! Architecture:
//! - Advertises `FormatMemoryPolicy::DmaBufPreferredWithShmFallback` (explicit Vulkan modifiers
//!   first, never `DRM_FORMAT_MOD_INVALID`, followed by SHM pods).
//! - Admits Frame 0 immediately through [`SourceFrameAdmission`] with zero 67 ms priming delay.
//! - Uses a 2-slot bounded handoff queue feeding a 2-stage overlapped worker pipeline:
//!   `tungstn-nvenc-prep` runs pure-Vulkan DMA-BUF staging + RGB -> NV12 compute into free slots
//!   of the 4-slot NV12 ring while `tungstn-nvenc-encode` concurrently encodes the previously
//!   prepared slot via CUDA + `!Send` [`LinuxNvencEncoderSession`].
//! - On DMA-BUF frames, waits briefly for Vulkan import + `DMA_BUF_IOCTL_IMPORT_SYNC_FILE` egress
//!   fencing before dropping [`CapturedFrameLease`], and triggers a one-shot
//!   [`NvencSinkOutcome::RenegotiateSharedMemory`] (`stream.update_params`, zero portal re-prompt)
//!   on cross-GPU `DmaBufImportRejected`.
//! - Re-encodes the pinned VRAM `retained_slot` in < 2 ms on static-desktop PLI keyframe requests.

use std::{
    collections::VecDeque,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc as std_mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use tokio::sync::mpsc;
use tracing::{debug, info, warn};
use tungstn_media::{EncodedAccessUnit, EncodedFrameType, VideoCodec, VideoResolution};

use crate::{
    DmaBufFrame,
    encoder::nvenc::{
        LinuxNvencEncoderConfig, LinuxNvencEncoderError, LinuxNvencEncoderSession,
        nvenc_av1_opt_in_enabled,
        vulkan_bridge::{NV12_RING_SLOTS, VulkanRgbToNv12Bridge},
    },
};

use super::{
    CaptureMemoryType, CapturedFrameLease, PipeWireCaptureError, PipeWireCaptureOptions,
    RawPixelFormat, VideoPipelineCounters, copy_cpu_frame, lease::CapturedFrameDisposition,
    params::NegotiatedFormat,
};

/// Bounded 2-slot handoff capacity between PipeWire capture and `tungstn-nvenc-encode`.
const HANDOFF_QUEUE_CAPACITY: usize = 2;

/// First-frame DMA-BUF import ack timeout (allows cold pipeline/import validation).
const FIRST_DMA_BUF_ACK_TIMEOUT: Duration = Duration::from_millis(250);

/// Steady-state DMA-BUF import + sync_file ack timeout (protects PipeWire loop from stalling).
const STEADY_DMA_BUF_ACK_TIMEOUT: Duration = Duration::from_millis(30);

/// Wakeup interval on `tungstn-nvenc-encode` to service static-desktop PLIs and shutdown promptly.
const WORKER_IDLE_WAIT: Duration = Duration::from_millis(25);

/// Bounded wait for `tungstn-nvenc-encode` to finish GPU teardown before detaching on wedged driver.
const WORKER_SHUTDOWN_JOIN_TIMEOUT: Duration = Duration::from_secs(1);

/// Interval for periodic NVENC capture/encode telemetry summaries (matching VA-API `vaapi.rs`).
const TELEMETRY_INTERVAL: Duration = Duration::from_secs(5);

/// Validated configuration for a PipeWire -> Linux NVIDIA NVENC hardware pipeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PipeWireNvencVideoConfig {
    codec: VideoCodec,
    cuda_ordinal: i32,
    bitrate_bps: u64,
    max_output_resolution: VideoResolution,
}

impl PipeWireNvencVideoConfig {
    /// Construct and validate an NVENC PipeWire capture configuration.
    pub fn new(
        codec: VideoCodec,
        cuda_ordinal: i32,
        bitrate_bps: u64,
        max_output_resolution: VideoResolution,
    ) -> Result<Self, PipeWireCaptureError> {
        match codec {
            VideoCodec::H264 => {}
            VideoCodec::Av1 => {
                if !nvenc_av1_opt_in_enabled() {
                    return Err(PipeWireCaptureError::detail(
                        "NVENC capture configuration",
                        "NVENC AV1 requires explicit opt-in via TUNGSTN_NVENC_AV1=1",
                    ));
                }
            }
            other => {
                return Err(PipeWireCaptureError::detail(
                    "NVENC capture configuration",
                    format!("codec {other:?} is not supported by Linux NVENC"),
                ));
            }
        }
        if cuda_ordinal < 0 {
            return Err(PipeWireCaptureError::detail(
                "NVENC capture configuration",
                format!("invalid CUDA ordinal {cuda_ordinal}"),
            ));
        }
        if bitrate_bps == 0 {
            return Err(PipeWireCaptureError::detail(
                "NVENC capture configuration",
                "bitrate must be non-zero",
            ));
        }
        if max_output_resolution.width() < 2 || max_output_resolution.height() < 2 {
            return Err(PipeWireCaptureError::detail(
                "NVENC capture configuration",
                "maximum output dimensions must each be at least two pixels",
            ));
        }
        Ok(Self {
            codec,
            cuda_ordinal,
            bitrate_bps,
            max_output_resolution,
        })
    }

    /// Target hardware codec (`VideoCodec::H264` or opt-in `VideoCodec::Av1`).
    pub const fn codec(self) -> VideoCodec {
        self.codec
    }

    /// CUDA device ordinal selected for NVENC.
    pub const fn cuda_ordinal(self) -> i32 {
        self.cuda_ordinal
    }

    /// Target initial streaming bitrate in bits per second.
    pub const fn bitrate_bps(self) -> u64 {
        self.bitrate_bps
    }

    /// Maximum coded output resolution (aspect-preserving downscale cap).
    pub const fn max_output_resolution(self) -> VideoResolution {
        self.max_output_resolution
    }
}

/// Result of processing one PipeWire frame on the NVENC capture sink.
pub(super) enum NvencSinkOutcome {
    Processed(CaptureMemoryType),
    Skipped,
    Dropped,
    /// Cross-GPU DMA-BUF import was rejected; renegotiate SHM in-place via `stream.update_params`.
    RenegotiateSharedMemory,
    ConsumerClosed,
}

/// Immediate-admission, jitter-tolerant token-bucket source cadence filter (zero 67 ms priming delay).
///
/// Admits Frame 0 on arrival and thins truly oversampled sources (e.g. 90/120/144/240 Hz monitors
/// feeding a 60 fps share) onto the target framerate without falsely dropping catch-up frames on
/// jittery 60 Hz sources (e.g. a 25 ms compositor hiccup followed by an 8 ms catch-up vsync) or
/// 60 fps content snapped onto a 144 Hz compositor vsync grid (`13.89 ms` / `20.83 ms`).
#[derive(Clone, Copy)]
struct SourceFrameAdmission {
    fps_millihertz: u32,
    period_ns: u64,
    early_margin_ns: u64,
    max_bucket_ns: u64,
    idle_reset_ns: u64,
    bucket_ns: u64,
    last_ts_ns: Option<u64>,
    stalled_repeats: u32,
    started_at: Instant,
}

impl SourceFrameAdmission {
    const MAX_REPEATED_TIMESTAMPS: u32 = 2;

    fn new(fps_millihertz: u32) -> Self {
        let clamped = fps_millihertz.clamp(1_000, 240_000);
        let (period_ns, early_margin_ns, max_bucket_ns, idle_reset_ns) =
            Self::timing_for_fps(clamped);
        Self {
            fps_millihertz: clamped,
            period_ns,
            early_margin_ns,
            max_bucket_ns,
            idle_reset_ns,
            bucket_ns: early_margin_ns,
            last_ts_ns: None,
            stalled_repeats: 0,
            started_at: Instant::now(),
        }
    }

    const fn timing_for_fps(fps_millihertz: u32) -> (u64, u64, u64, u64) {
        let fps = fps_millihertz as u64;
        let period_ns = (1_000_000_000_000_u64 + fps / 2) / fps;
        // 45% phase cushion absorbs slight early vsync arrivals (including 13.89 ms 2-vsync
        // intervals on a 144 Hz display and +-1 ns clock rounding on 120 Hz) while still thinning
        // steady 120 Hz (8.33 ms) and 144 Hz (6.94 ms) streams to exact 60.0 fps.
        let early_margin_ns = (period_ns * 45) / 100;
        // Up to 2 frame periods of accumulated credit during active motion lets a 1-2 frame
        // compositor stall catch up on subsequent vsyncs without false admission skips.
        let max_bucket_ns = period_ns.saturating_mul(2).saturating_add(early_margin_ns);
        // Gaps >= 4 periods indicate genuine static/idle periods rather than frame jitter;
        // reset to `early_margin_ns` on resume so oversampled monitors never burst after idle.
        let idle_reset_ns = period_ns.saturating_mul(4);
        (period_ns, early_margin_ns, max_bucket_ns, idle_reset_ns)
    }

    fn set_fps_millihertz(&mut self, fps_millihertz: u32) {
        let clamped = fps_millihertz.clamp(1_000, 240_000);
        if self.fps_millihertz != clamped {
            let (period_ns, early_margin_ns, max_bucket_ns, idle_reset_ns) =
                Self::timing_for_fps(clamped);
            self.fps_millihertz = clamped;
            self.period_ns = period_ns;
            self.early_margin_ns = early_margin_ns;
            self.max_bucket_ns = max_bucket_ns;
            self.idle_reset_ns = idle_reset_ns;
            self.bucket_ns = early_margin_ns;
            self.last_ts_ns = None;
            self.stalled_repeats = 0;
        }
    }

    /// Returns `true` when this source sample should be encoded now.
    fn admit(&mut self, timestamp_ns: Option<u64>, now: Instant) -> bool {
        let effective_ns = timestamp_ns.unwrap_or_else(|| {
            now.saturating_duration_since(self.started_at)
                .as_nanos()
                .min(u128::from(u64::MAX)) as u64
        });

        let Some(prev) = self.last_ts_ns else {
            // Frame 0 is admitted immediately (zero priming delay).
            self.anchor(effective_ns);
            return true;
        };

        match effective_ns.cmp(&prev) {
            std::cmp::Ordering::Less => {
                // Discontinuity / wrap: re-anchor immediately without dropping the frame.
                self.anchor(effective_ns);
                return true;
            }
            std::cmp::Ordering::Equal => {
                self.stalled_repeats = self.stalled_repeats.saturating_add(1);
                if self.stalled_repeats <= Self::MAX_REPEATED_TIMESTAMPS {
                    return false;
                }
                // Stalled producer clock: fall back to immediate admission.
                self.bucket_ns = self.early_margin_ns;
                return true;
            }
            std::cmp::Ordering::Greater => {}
        }

        let delta_ns = effective_ns.saturating_sub(prev);
        self.last_ts_ns = Some(effective_ns);
        self.stalled_repeats = 0;

        if delta_ns >= self.idle_reset_ns {
            // Stream resumed after a static/idle pause: admit immediately without bursting.
            self.bucket_ns = self.early_margin_ns;
            return true;
        }

        self.bucket_ns = self
            .bucket_ns
            .saturating_add(delta_ns)
            .min(self.max_bucket_ns);
        if self.bucket_ns < self.period_ns {
            return false;
        }
        self.bucket_ns = self.bucket_ns.saturating_sub(self.period_ns);
        true
    }

    fn anchor(&mut self, ts_ns: u64) {
        self.bucket_ns = self.early_margin_ns;
        self.last_ts_ns = Some(ts_ns);
        self.stalled_repeats = 0;
    }
}

enum DmaBufPrepAck {
    Ready,
    Rejected(String),
    Fatal(String),
}

enum NvencHandoffFrame {
    DmaBuf {
        frame: DmaBufFrame,
        format: RawPixelFormat,
        timestamp_us: u64,
        ack_tx: std_mpsc::SyncSender<DmaBufPrepAck>,
    },
    Shm {
        data: Box<[u8]>,
        width: u32,
        height: u32,
        stride: usize,
        format: RawPixelFormat,
        timestamp_us: u64,
    },
}

struct PreparedVulkanSlot {
    slot_idx: usize,
    timestamp_us: u64,
    submitted_at: Instant,
}

#[derive(Default)]
struct StageTimingCounters {
    prep_total_us: AtomicU64,
    prep_count: AtomicU64,
    vk_gpu_total_us: AtomicU64,
    vk_gpu_max_us: AtomicU64,
    vk_wait_total_us: AtomicU64,
    nvenc_total_us: AtomicU64,
    nvenc_max_us: AtomicU64,
    nvenc_count: AtomicU64,
    queue_full_drops: AtomicU64,
    ack_timeout_drops: AtomicU64,
}

struct HandoffState {
    pending: VecDeque<NvencHandoffFrame>,
    free_slots: VecDeque<usize>,
    prepared: VecDeque<PreparedVulkanSlot>,
    request_keyframe: bool,
    pending_rate: Option<(u64, u32)>,
    shutdown: bool,
}

impl HandoffState {
    fn new() -> Self {
        Self {
            pending: VecDeque::with_capacity(HANDOFF_QUEUE_CAPACITY),
            free_slots: (0..NV12_RING_SLOTS).collect(),
            prepared: VecDeque::with_capacity(NV12_RING_SLOTS),
            request_keyframe: false,
            pending_rate: None,
            shutdown: false,
        }
    }
}

struct HandoffSync {
    state: Mutex<HandoffState>,
    prep_cvar: Condvar,
    encode_cvar: Condvar,
    stage_timings: StageTimingCounters,
}

impl HandoffSync {
    fn new() -> Self {
        Self {
            state: Mutex::new(HandoffState::new()),
            prep_cvar: Condvar::new(),
            encode_cvar: Condvar::new(),
            stage_timings: StageTimingCounters::default(),
        }
    }

    fn signal_shutdown(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.shutdown = true;
            state.pending.clear();
            self.prep_cvar.notify_all();
            self.encode_cvar.notify_all();
        }
    }
}

struct NvencWorker {
    output_resolution: VideoResolution,
    handoff: Arc<HandoffSync>,
    dma_buf_rejected: Arc<AtomicBool>,
    consumer_closed: Arc<AtomicBool>,
    exited: Arc<(Mutex<bool>, Condvar)>,
    error_rx: std_mpsc::Receiver<String>,
    thread: Option<JoinHandle<()>>,
}

struct WorkerExitGuard(Arc<(Mutex<bool>, Condvar)>);

impl Drop for WorkerExitGuard {
    fn drop(&mut self) {
        if let Ok(mut done) = self.0.0.lock() {
            *done = true;
            self.0.1.notify_all();
        }
    }
}

impl NvencWorker {
    fn spawn(
        config: LinuxNvencEncoderConfig,
        frame_tx: mpsc::Sender<EncodedAccessUnit>,
        counters: Arc<VideoPipelineCounters>,
    ) -> Result<Self, PipeWireCaptureError> {
        let handoff = Arc::new(HandoffSync::new());
        let dma_buf_rejected = Arc::new(AtomicBool::new(false));
        let consumer_closed = Arc::new(AtomicBool::new(false));
        let exited = Arc::new((Mutex::new(false), Condvar::new()));
        let (error_tx, error_rx) = std_mpsc::channel();
        let (startup_tx, startup_rx) =
            std_mpsc::sync_channel::<Result<(), LinuxNvencEncoderError>>(1);

        let worker_handoff = Arc::clone(&handoff);
        let worker_rejected = Arc::clone(&dma_buf_rejected);
        let worker_closed = Arc::clone(&consumer_closed);
        let worker_exited = Arc::clone(&exited);

        let thread = thread::Builder::new()
            .name("tungstn-nvenc-encode".to_owned())
            .spawn(move || {
                // Declared first so it drops last — after `LinuxNvencEncoderSession` completes
                // CUDA/NVENC/Vulkan teardown — preventing driver-destructor segfaults on exit.
                let _exit_guard = WorkerExitGuard(worker_exited);
                let session = match LinuxNvencEncoderSession::open(config) {
                    Ok(session) => {
                        let _ = startup_tx.send(Ok(()));
                        session
                    }
                    Err(error) => {
                        let _ = startup_tx.send(Err(error));
                        return;
                    }
                };
                run_nvenc_encode_loop(
                    session,
                    worker_handoff,
                    worker_rejected,
                    worker_closed,
                    frame_tx,
                    counters,
                    error_tx,
                );
            })
            .map_err(|error| PipeWireCaptureError::operation("NVENC encode thread spawn", error))?;

        match startup_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                output_resolution: config.resolution,
                handoff,
                dma_buf_rejected,
                consumer_closed,
                exited,
                error_rx,
                thread: Some(thread),
            }),
            Ok(Err(error)) => {
                let _ = thread.join();
                if error.is_vaapi_fallback_eligible() {
                    Err(PipeWireCaptureError::NvencFallbackRequired {
                        detail: error.to_string(),
                    })
                } else {
                    Err(PipeWireCaptureError::operation(
                        "Linux NVENC session creation",
                        error,
                    ))
                }
            }
            Err(_) => {
                let _ = thread.join();
                Err(PipeWireCaptureError::detail(
                    "Linux NVENC startup",
                    "tungstn-nvenc-encode thread exited before reporting initialization",
                ))
            }
        }
    }

    fn request_keyframe(&self) {
        if let Ok(mut state) = self.handoff.state.lock() {
            state.request_keyframe = true;
            self.handoff.prep_cvar.notify_one();
            self.handoff.encode_cvar.notify_one();
        }
    }

    fn set_rate(&self, bitrate_bps: u64, fps_millihertz: u32) {
        if let Ok(mut state) = self.handoff.state.lock() {
            state.pending_rate = Some((bitrate_bps, fps_millihertz));
            self.handoff.prep_cvar.notify_one();
            self.handoff.encode_cvar.notify_one();
        }
    }

    fn check_error(&self) -> Result<(), PipeWireCaptureError> {
        match self.error_rx.try_recv() {
            Ok(detail) => Err(PipeWireCaptureError::detail("NVENC encode worker", detail)),
            Err(std_mpsc::TryRecvError::Empty) => Ok(()),
            Err(std_mpsc::TryRecvError::Disconnected)
                if self.thread.as_ref().is_some_and(JoinHandle::is_finished)
                    && !self.consumer_closed.load(Ordering::Acquire) =>
            {
                Err(PipeWireCaptureError::detail(
                    "NVENC encode worker",
                    "tungstn-nvenc-encode exited unexpectedly",
                ))
            }
            Err(std_mpsc::TryRecvError::Disconnected) => Ok(()),
        }
    }

    fn shutdown(&self) {
        self.handoff.signal_shutdown();
    }
}

impl Drop for NvencWorker {
    fn drop(&mut self) {
        self.shutdown();
        if let Some(handle) = self.thread.take() {
            let deadline = Instant::now() + WORKER_SHUTDOWN_JOIN_TIMEOUT;
            let (lock, cvar) = &*self.exited;
            let finished = if let Ok(mut done) = lock.lock() {
                loop {
                    if *done {
                        break true;
                    }
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        break false;
                    };
                    match cvar.wait_timeout(done, remaining) {
                        Ok((guard, _)) => done = guard,
                        Err(_) => break false,
                    }
                }
            } else {
                false
            };
            if finished {
                let _ = handle.join();
            } else {
                warn!(
                    timeout_ms = WORKER_SHUTDOWN_JOIN_TIMEOUT.as_millis() as u64,
                    "tungstn-nvenc-encode did not exit within shutdown timeout; detaching thread"
                );
            }
        }
    }
}

struct EncodeLoopContext<'a> {
    last_pts_us: Option<u64>,
    force_keyframe: bool,
    frame_tx: &'a mpsc::Sender<EncodedAccessUnit>,
    counters: &'a VideoPipelineCounters,
    consumer_closed: &'a AtomicBool,
    error_tx: &'a std_mpsc::Sender<String>,
}

impl EncodeLoopContext<'_> {
    fn deliver(&mut self, au: EncodedAccessUnit, ts_us: u64, elapsed: Duration) -> bool {
        record_encode_timing(self.counters, elapsed);
        self.last_pts_us = Some(self.last_pts_us.map_or(ts_us, |prev| prev.max(ts_us)));
        if au.frame_type() == EncodedFrameType::Key {
            self.force_keyframe = false;
        }
        self.counters.outputs_ready.fetch_add(1, Ordering::Relaxed);
        match self.frame_tx.try_send(au) {
            Ok(()) => {
                self.counters
                    .outputs_delivered
                    .fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.counters.delivery_drops.fetch_add(1, Ordering::Relaxed);
                self.force_keyframe = true;
                true
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.consumer_closed.store(true, Ordering::Release);
                false
            }
        }
    }

    fn apply_rate(
        &self,
        session: &mut LinuxNvencEncoderSession,
        rate_update: Option<(u64, u32)>,
    ) -> bool {
        if let Some((bitrate_bps, fps_millihertz)) = rate_update
            && let Err(err) = session.reconfigure_rate(bitrate_bps, fps_millihertz)
        {
            warn!(%err, bitrate_bps, fps_millihertz, "NVENC dynamic rate reconfigure failed");
            if err.is_fatal_gpu_fault() {
                let _ = self.error_tx.send(err.to_string());
                return false;
            }
        }
        true
    }
}

fn run_vulkan_prep_loop(
    bridge: &mut VulkanRgbToNv12Bridge,
    handoff: &HandoffSync,
    dma_buf_rejected: &AtomicBool,
    counters: &VideoPipelineCounters,
    error_tx: &std_mpsc::Sender<String>,
    bridge_poisoned: &AtomicBool,
) {
    loop {
        let (next_frame, slot_idx) = {
            let Ok(mut state) = handoff.state.lock() else {
                return;
            };
            while !state.shutdown && (state.pending.is_empty() || state.free_slots.is_empty()) {
                let Ok(guard) = handoff.prep_cvar.wait(state) else {
                    return;
                };
                state = guard;
            }
            if state.shutdown {
                return;
            }
            let Some(frame) = state.pending.pop_front() else {
                continue;
            };
            let Some(slot_idx) = state.free_slots.pop_front() else {
                state.pending.push_front(frame);
                continue;
            };
            counters.cadence_buffer_depth.store(
                (state.pending.len() + state.prepared.len()) as u64,
                Ordering::Relaxed,
            );
            (frame, slot_idx)
        };

        counters
            .cadence_frames_received
            .fetch_add(1, Ordering::Relaxed);

        let prep_started = Instant::now();
        let prepared_ts = match next_frame {
            NvencHandoffFrame::DmaBuf {
                frame,
                format,
                timestamp_us,
                ack_tx,
            } => match bridge.convert_dma_buf(slot_idx, &frame, format) {
                Ok(()) => {
                    // Egress sync_file is already imported onto the DMA-BUF; release PipeWire's
                    // `CapturedFrameLease` immediately while Stage 2 encodes the previous frame.
                    let _ = ack_tx.send(DmaBufPrepAck::Ready);
                    drop(frame);
                    Some((timestamp_us, Instant::now()))
                }
                Err(err) if err.is_dma_buf_import_rejected() => {
                    dma_buf_rejected.store(true, Ordering::Release);
                    let _ = ack_tx.send(DmaBufPrepAck::Rejected(err.to_string()));
                    None
                }
                Err(err) => {
                    if err.is_device_lost_or_timeout() {
                        bridge.mark_poisoned();
                        bridge_poisoned.store(true, Ordering::Release);
                    }
                    let detail = err.to_string();
                    let _ = ack_tx.send(DmaBufPrepAck::Fatal(detail.clone()));
                    let _ = error_tx.send(detail);
                    handoff.signal_shutdown();
                    return;
                }
            },
            NvencHandoffFrame::Shm {
                data,
                width,
                height,
                stride,
                format,
                timestamp_us,
            } => match bridge.convert_shm(slot_idx, &data, width, height, stride, format) {
                Ok(()) => Some((timestamp_us, Instant::now())),
                Err(err) => {
                    if err.is_device_lost_or_timeout() {
                        bridge.mark_poisoned();
                        bridge_poisoned.store(true, Ordering::Release);
                    }
                    let _ = error_tx.send(err.to_string());
                    handoff.signal_shutdown();
                    return;
                }
            },
        };

        if let Some((timestamp_us, submitted_at)) = prepared_ts {
            let prep_us = submitted_at
                .saturating_duration_since(prep_started)
                .as_micros()
                .min(u128::from(u64::MAX)) as u64;
            handoff
                .stage_timings
                .prep_total_us
                .fetch_add(prep_us, Ordering::Relaxed);
            handoff
                .stage_timings
                .prep_count
                .fetch_add(1, Ordering::Relaxed);
            if let Ok(mut state) = handoff.state.lock() {
                state.prepared.push_back(PreparedVulkanSlot {
                    slot_idx,
                    timestamp_us,
                    submitted_at,
                });
                handoff.encode_cvar.notify_one();
                counters.cadence_buffer_depth.store(
                    (state.pending.len() + state.prepared.len()) as u64,
                    Ordering::Relaxed,
                );
            }
        } else if let Ok(mut state) = handoff.state.lock() {
            state.free_slots.push_back(slot_idx);
            handoff.prep_cvar.notify_one();
            counters.cadence_buffer_depth.store(
                (state.pending.len() + state.prepared.len()) as u64,
                Ordering::Relaxed,
            );
        }
    }
}

fn run_nvenc_encode_loop(
    mut session: LinuxNvencEncoderSession,
    handoff: Arc<HandoffSync>,
    dma_buf_rejected: Arc<AtomicBool>,
    consumer_closed: Arc<AtomicBool>,
    frame_tx: mpsc::Sender<EncodedAccessUnit>,
    counters: Arc<VideoPipelineCounters>,
    error_tx: std_mpsc::Sender<String>,
) {
    let mut ctx = EncodeLoopContext {
        last_pts_us: None,
        force_keyframe: true,
        frame_tx: &frame_tx,
        counters: &counters,
        consumer_closed: &consumer_closed,
        error_tx: &error_tx,
    };
    let loop_started = Instant::now();

    if let Some(mut bridge) = session.take_vulkan_bridge() {
        let bridge_poisoned = AtomicBool::new(false);
        let prep_handoff = Arc::clone(&handoff);
        let prep_rejected = Arc::clone(&dma_buf_rejected);
        let prep_counters = Arc::clone(&counters);
        let prep_error_tx = error_tx.clone();

        thread::scope(|scope| {
            let prep_res = thread::Builder::new()
                .name("tungstn-nvenc-prep".to_owned())
                .spawn_scoped(scope, || {
                    run_vulkan_prep_loop(
                        &mut bridge,
                        &prep_handoff,
                        &prep_rejected,
                        &prep_counters,
                        &prep_error_tx,
                        &bridge_poisoned,
                    );
                });
            if let Err(err) = prep_res {
                let _ = error_tx.send(format!("failed to spawn tungstn-nvenc-prep: {err}"));
                handoff.signal_shutdown();
                return;
            }

            loop {
                let (prepared, rate_update, keyframe_req, shutdown) = {
                    let Ok(mut state) = handoff.state.lock() else {
                        handoff.signal_shutdown();
                        return;
                    };
                    if !state.shutdown
                        && state.prepared.is_empty()
                        && !state.request_keyframe
                        && state.pending_rate.is_none()
                    {
                        let Ok((guard, _)) =
                            handoff.encode_cvar.wait_timeout(state, WORKER_IDLE_WAIT)
                        else {
                            handoff.signal_shutdown();
                            return;
                        };
                        state = guard;
                    }
                    let shutdown = state.shutdown;
                    let rate = state.pending_rate.take();
                    let kf = state.request_keyframe;
                    if kf {
                        state.request_keyframe = false;
                    }
                    let prepared = state.prepared.pop_front();
                    counters.cadence_buffer_depth.store(
                        (state.pending.len() + state.prepared.len()) as u64,
                        Ordering::Relaxed,
                    );
                    (prepared, rate, kf, shutdown)
                };

                if shutdown {
                    break;
                }
                if keyframe_req {
                    ctx.force_keyframe = true;
                }
                if !ctx.apply_rate(&mut session, rate_update) {
                    handoff.signal_shutdown();
                    break;
                }

                if let Some(PreparedVulkanSlot {
                    slot_idx,
                    timestamp_us,
                    submitted_at,
                }) = prepared
                {
                    let ts_us = monotonic_pts_us(timestamp_us, ctx.last_pts_us);
                    match session.encode_prepared_vulkan_slot_pipelined(
                        slot_idx,
                        ts_us,
                        ctx.force_keyframe,
                    ) {
                        Ok(out) => {
                            let vk_gpu =
                                out.vk_completed_at.saturating_duration_since(submitted_at);
                            let vk_gpu_us = vk_gpu.as_micros().min(u128::from(u64::MAX)) as u64;
                            let vk_wait_us =
                                out.vk_wait.as_micros().min(u128::from(u64::MAX)) as u64;
                            let nvenc_us =
                                out.nvenc_time.as_micros().min(u128::from(u64::MAX)) as u64;
                            handoff
                                .stage_timings
                                .vk_gpu_total_us
                                .fetch_add(vk_gpu_us, Ordering::Relaxed);
                            handoff
                                .stage_timings
                                .vk_gpu_max_us
                                .fetch_max(vk_gpu_us, Ordering::Relaxed);
                            handoff
                                .stage_timings
                                .vk_wait_total_us
                                .fetch_add(vk_wait_us, Ordering::Relaxed);
                            handoff
                                .stage_timings
                                .nvenc_total_us
                                .fetch_add(nvenc_us, Ordering::Relaxed);
                            handoff
                                .stage_timings
                                .nvenc_max_us
                                .fetch_max(nvenc_us, Ordering::Relaxed);
                            handoff
                                .stage_timings
                                .nvenc_count
                                .fetch_add(1, Ordering::Relaxed);

                            if let Some(released) = out.released_slot
                                && let Ok(mut state) = handoff.state.lock()
                            {
                                state.free_slots.push_back(released);
                                handoff.prep_cvar.notify_one();
                            }
                            // Stage 1 (Vulkan DMA+compute) and Stage 2 (NVENC) run concurrently;
                            // throughput is bounded by the slower stage rather than `vk_wait + nvenc`
                            // (which includes inter-frame arrival wait on 60 Hz sources).
                            let pipeline_stage_work = vk_gpu.max(out.nvenc_time);
                            if !ctx.deliver(out.au, ts_us, pipeline_stage_work) {
                                handoff.signal_shutdown();
                                break;
                            }
                        }
                        Err(err) => {
                            let _ = error_tx.send(err.to_string());
                            handoff.signal_shutdown();
                            break;
                        }
                    }
                    continue;
                }

                // Static-screen PLI keyframe recovery (< 2 ms) directly from pinned VRAM retained_slot.
                if ctx.force_keyframe && session.has_retained_frame() {
                    let wall_us =
                        loop_started.elapsed().as_micros().min(u128::from(u64::MAX)) as u64;
                    let ts_us = monotonic_pts_us(wall_us, ctx.last_pts_us);
                    let encode_started = Instant::now();
                    match session.reencode_retained_keyframe(ts_us) {
                        Ok(au) => {
                            if !ctx.deliver(au, ts_us, encode_started.elapsed()) {
                                handoff.signal_shutdown();
                                break;
                            }
                        }
                        Err(err) => {
                            let _ = error_tx.send(err.to_string());
                            handoff.signal_shutdown();
                            break;
                        }
                    }
                }
            }

            handoff.signal_shutdown();
        });

        if bridge_poisoned.load(Ordering::Acquire) {
            session.mark_poisoned();
        }
        session.restore_vulkan_bridge(bridge);
        return;
    }

    // Fallback single-thread loop when Vulkan compute is unavailable (pinned CUDA SHM backend).
    loop {
        let (next_frame, rate_update, keyframe_req, shutdown) = {
            let Ok(mut state) = handoff.state.lock() else {
                return;
            };
            if !state.shutdown
                && state.pending.is_empty()
                && !state.request_keyframe
                && state.pending_rate.is_none()
            {
                let Ok((guard, _)) = handoff.prep_cvar.wait_timeout(state, WORKER_IDLE_WAIT) else {
                    return;
                };
                state = guard;
            }
            let shutdown = state.shutdown;
            let rate = state.pending_rate.take();
            let kf = state.request_keyframe;
            if kf {
                state.request_keyframe = false;
            }
            let frame = state.pending.pop_front();
            counters
                .cadence_buffer_depth
                .store(state.pending.len() as u64, Ordering::Relaxed);
            (frame, rate, kf, shutdown)
        };

        if shutdown {
            return;
        }
        if keyframe_req {
            ctx.force_keyframe = true;
        }
        if !ctx.apply_rate(&mut session, rate_update) {
            return;
        }

        if let Some(frame) = next_frame {
            counters
                .cadence_frames_received
                .fetch_add(1, Ordering::Relaxed);
            match frame {
                NvencHandoffFrame::DmaBuf { ack_tx, .. } => {
                    dma_buf_rejected.store(true, Ordering::Release);
                    let _ = ack_tx.send(DmaBufPrepAck::Rejected(
                        "Vulkan compute bridge is unavailable for DMA-BUF import".to_owned(),
                    ));
                }
                NvencHandoffFrame::Shm {
                    data,
                    width,
                    height,
                    stride,
                    format,
                    timestamp_us,
                } => {
                    let ts_us = monotonic_pts_us(timestamp_us, ctx.last_pts_us);
                    let encode_started = Instant::now();
                    match session.encode_packed_rgb_shm(
                        &data,
                        width,
                        height,
                        stride,
                        format,
                        ts_us,
                        ctx.force_keyframe,
                    ) {
                        Ok(au) => {
                            if !ctx.deliver(au, ts_us, encode_started.elapsed()) {
                                return;
                            }
                        }
                        Err(err) => {
                            let _ = error_tx.send(err.to_string());
                            return;
                        }
                    }
                }
            }
            continue;
        }

        if ctx.force_keyframe && session.has_retained_frame() {
            let wall_us = loop_started.elapsed().as_micros().min(u128::from(u64::MAX)) as u64;
            let ts_us = monotonic_pts_us(wall_us, ctx.last_pts_us);
            let encode_started = Instant::now();
            match session.reencode_retained_keyframe(ts_us) {
                Ok(au) => {
                    if !ctx.deliver(au, ts_us, encode_started.elapsed()) {
                        return;
                    }
                }
                Err(err) => {
                    let _ = error_tx.send(err.to_string());
                    return;
                }
            }
        }
    }
}

fn monotonic_pts_us(candidate_us: u64, last_pts_us: Option<u64>) -> u64 {
    match last_pts_us {
        Some(prev) if candidate_us <= prev => prev.saturating_add(1),
        _ => candidate_us,
    }
}

fn record_encode_timing(counters: &VideoPipelineCounters, elapsed: Duration) {
    let us = elapsed.as_micros().min(u128::from(u64::MAX)) as u64;
    counters.frames_submitted.fetch_add(1, Ordering::Relaxed);
    counters
        .encode_submit_total_us
        .fetch_add(us, Ordering::Relaxed);
    counters
        .encode_submit_max_us
        .fetch_max(us, Ordering::Relaxed);
}

struct NvencTelemetryWindow {
    window_started: Instant,
    capture_arrivals: u64,
    admission_skips: u64,
    ring_full_drops: u64,
    frames_forwarded: u64,
    frames_submitted: u64,
    encode_submit_total_us: u64,
    outputs_delivered: u64,
    delivery_drops: u64,
    prep_total_us: u64,
    prep_count: u64,
    vk_gpu_total_us: u64,
    vk_wait_total_us: u64,
    nvenc_total_us: u64,
    nvenc_count: u64,
    queue_full_drops: u64,
    ack_timeout_drops: u64,
}

impl NvencTelemetryWindow {
    fn new() -> Self {
        Self {
            window_started: Instant::now(),
            capture_arrivals: 0,
            admission_skips: 0,
            ring_full_drops: 0,
            frames_forwarded: 0,
            frames_submitted: 0,
            encode_submit_total_us: 0,
            outputs_delivered: 0,
            delivery_drops: 0,
            prep_total_us: 0,
            prep_count: 0,
            vk_gpu_total_us: 0,
            vk_wait_total_us: 0,
            nvenc_total_us: 0,
            nvenc_count: 0,
            queue_full_drops: 0,
            ack_timeout_drops: 0,
        }
    }

    fn maybe_log(
        &mut self,
        counters: &VideoPipelineCounters,
        stage_timings: &StageTimingCounters,
        active_fps_mhz: u32,
        active_bitrate_bps: u64,
    ) {
        let elapsed = self.window_started.elapsed();
        if elapsed < TELEMETRY_INTERVAL {
            return;
        }
        let snap = counters.snapshot();
        let arrivals = snap.capture_arrivals.saturating_sub(self.capture_arrivals);
        let admission_skips = snap.admission_skips.saturating_sub(self.admission_skips);
        let ring_full_drops = snap.ring_full_drops.saturating_sub(self.ring_full_drops);
        let forwarded = snap.frames_forwarded.saturating_sub(self.frames_forwarded);
        let submitted = snap.frames_submitted.saturating_sub(self.frames_submitted);
        let encode_us = snap
            .encode_submit_total_us
            .saturating_sub(self.encode_submit_total_us);
        let delivered = snap
            .outputs_delivered
            .saturating_sub(self.outputs_delivered);
        let delivery_drops = snap.delivery_drops.saturating_sub(self.delivery_drops);

        let cur_prep_us = stage_timings.prep_total_us.load(Ordering::Relaxed);
        let cur_prep_n = stage_timings.prep_count.load(Ordering::Relaxed);
        let cur_vk_gpu_us = stage_timings.vk_gpu_total_us.load(Ordering::Relaxed);
        let cur_vk_wait_us = stage_timings.vk_wait_total_us.load(Ordering::Relaxed);
        let cur_nvenc_us = stage_timings.nvenc_total_us.load(Ordering::Relaxed);
        let cur_nvenc_n = stage_timings.nvenc_count.load(Ordering::Relaxed);
        let cur_qfull = stage_timings.queue_full_drops.load(Ordering::Relaxed);
        let cur_ackto = stage_timings.ack_timeout_drops.load(Ordering::Relaxed);
        let vk_gpu_max_ms = (stage_timings.vk_gpu_max_us.load(Ordering::Relaxed) as f64) / 1_000.0;
        let nvenc_max_ms = (stage_timings.nvenc_max_us.load(Ordering::Relaxed) as f64) / 1_000.0;

        let prep_us = cur_prep_us.saturating_sub(self.prep_total_us);
        let prep_n = cur_prep_n.saturating_sub(self.prep_count);
        let vk_gpu_us = cur_vk_gpu_us.saturating_sub(self.vk_gpu_total_us);
        let vk_wait_us = cur_vk_wait_us.saturating_sub(self.vk_wait_total_us);
        let nvenc_us = cur_nvenc_us.saturating_sub(self.nvenc_total_us);
        let nvenc_n = cur_nvenc_n.saturating_sub(self.nvenc_count);
        let qfull = cur_qfull.saturating_sub(self.queue_full_drops);
        let ackto = cur_ackto.saturating_sub(self.ack_timeout_drops);

        self.window_started = Instant::now();
        self.capture_arrivals = snap.capture_arrivals;
        self.admission_skips = snap.admission_skips;
        self.ring_full_drops = snap.ring_full_drops;
        self.frames_forwarded = snap.frames_forwarded;
        self.frames_submitted = snap.frames_submitted;
        self.encode_submit_total_us = snap.encode_submit_total_us;
        self.outputs_delivered = snap.outputs_delivered;
        self.delivery_drops = snap.delivery_drops;
        self.prep_total_us = cur_prep_us;
        self.prep_count = cur_prep_n;
        self.vk_gpu_total_us = cur_vk_gpu_us;
        self.vk_wait_total_us = cur_vk_wait_us;
        self.nvenc_total_us = cur_nvenc_us;
        self.nvenc_count = cur_nvenc_n;
        self.queue_full_drops = cur_qfull;
        self.ack_timeout_drops = cur_ackto;

        if arrivals == 0 && submitted == 0 {
            return;
        }
        let secs = elapsed.as_secs_f64().max(0.001);
        let arrival_fps = (arrivals as f64) / secs;
        let delivered_fps = (delivered as f64) / secs;
        let avg_ms = |total_us: u64, n: u64| -> f64 {
            if n > 0 {
                (total_us as f64) / (n as f64) / 1_000.0
            } else {
                0.0
            }
        };
        let encode_avg_ms = avg_ms(encode_us, submitted);
        let encode_max_ms = (snap.encode_submit_max_us as f64) / 1_000.0;
        let prep_avg_ms = avg_ms(prep_us, prep_n);
        let vk_gpu_avg_ms = avg_ms(vk_gpu_us, nvenc_n);
        let vk_wait_avg_ms = avg_ms(vk_wait_us, nvenc_n);
        let nvenc_avg_ms = avg_ms(nvenc_us, nvenc_n);
        info!(
            elapsed_ms = elapsed.as_millis() as u64,
            arrival_fps = format_args!("{arrival_fps:.1}"),
            delivered_fps = format_args!("{delivered_fps:.1}"),
            arrivals,
            admission_skips,
            ring_full_drops,
            queue_full_drops = qfull,
            ack_timeout_drops = ackto,
            forwarded,
            submitted,
            delivered,
            delivery_drops,
            prep_avg_ms = format_args!("{prep_avg_ms:.2}"),
            vk_gpu_avg_ms = format_args!("{vk_gpu_avg_ms:.2}"),
            vk_gpu_max_ms = format_args!("{vk_gpu_max_ms:.2}"),
            vk_wait_avg_ms = format_args!("{vk_wait_avg_ms:.2}"),
            nvenc_avg_ms = format_args!("{nvenc_avg_ms:.2}"),
            nvenc_max_ms = format_args!("{nvenc_max_ms:.2}"),
            encode_avg_ms = format_args!("{encode_avg_ms:.2}"),
            encode_max_ms = format_args!("{encode_max_ms:.2}"),
            queue_depth = snap.cadence_buffer_depth,
            target_fps_mhz = active_fps_mhz,
            bitrate_bps = active_bitrate_bps,
            "Linux NVENC pipeline telemetry"
        );
    }
}

/// PipeWire capture sink feeding the native Linux NVIDIA NVENC pipeline.
pub(super) struct NvencCaptureSink {
    config: PipeWireNvencVideoConfig,
    options: PipeWireCaptureOptions,
    max_negotiated_fps_mhz: u32,
    active_bitrate_bps: u64,
    active_fps_mhz: u32,
    frame_tx: mpsc::Sender<EncodedAccessUnit>,
    counters: Arc<VideoPipelineCounters>,
    admission: SourceFrameAdmission,
    telemetry: NvencTelemetryWindow,
    worker: Option<NvencWorker>,
    session_started: Instant,
    first_pw_ts_ns: Option<u64>,
    dma_buf_verified: bool,
    shm_renegotiated: bool,
}

impl NvencCaptureSink {
    pub(super) fn new(
        config: PipeWireNvencVideoConfig,
        options: PipeWireCaptureOptions,
        frame_tx: mpsc::Sender<EncodedAccessUnit>,
        counters: Arc<VideoPipelineCounters>,
    ) -> Self {
        let initial_fps_mhz = options
            .max_fps()
            .saturating_mul(1_000)
            .clamp(1_000, 240_000);
        Self {
            active_bitrate_bps: config.bitrate_bps(),
            active_fps_mhz: initial_fps_mhz,
            max_negotiated_fps_mhz: initial_fps_mhz,
            config,
            options,
            frame_tx,
            counters,
            admission: SourceFrameAdmission::new(initial_fps_mhz),
            telemetry: NvencTelemetryWindow::new(),
            worker: None,
            session_started: Instant::now(),
            first_pw_ts_ns: None,
            dma_buf_verified: false,
            shm_renegotiated: false,
        }
    }

    pub(super) fn configure(
        &mut self,
        negotiated: NegotiatedFormat,
    ) -> Result<(), PipeWireCaptureError> {
        let (out_width, out_height) = bounded_nvenc_dimensions(
            negotiated.width,
            negotiated.height,
            self.config.max_output_resolution(),
            self.config.codec(),
        )?;
        let out_resolution = VideoResolution::new(out_width, out_height).map_err(|error| {
            PipeWireCaptureError::detail(
                "NVENC output resolution",
                format!("invalid resolution {out_width}x{out_height}: {error}"),
            )
        })?;

        let negotiated_fps = negotiated_fps_mhz(negotiated, self.options.max_fps());
        self.max_negotiated_fps_mhz = negotiated_fps;
        self.active_fps_mhz = self.active_fps_mhz.min(negotiated_fps).max(1_000);
        self.admission.set_fps_millihertz(self.active_fps_mhz);

        if negotiated.modifier.is_none() {
            self.shm_renegotiated = true;
        }

        // Reuse the running NVENC session across in-place DMA-BUF -> SHM renegotiation when the
        // coded output dimensions are unchanged (zero encoder teardown, zero epoch churn).
        if let Some(worker) = self.worker.as_ref()
            && worker.output_resolution == out_resolution
            && worker.check_error().is_ok()
        {
            info!(
                width = out_width,
                height = out_height,
                modifier = ?negotiated.modifier,
                "reusing active Linux NVENC encode worker across PipeWire format update"
            );
            worker.set_rate(self.active_bitrate_bps, self.active_fps_mhz);
            worker.request_keyframe();
            return Ok(());
        }

        // Resolution changed or initial format negotiation: start a fresh `tungstn-nvenc-encode` worker.
        drop(self.worker.take());
        let enc_config = LinuxNvencEncoderConfig::new(
            self.config.codec(),
            self.config.cuda_ordinal(),
            out_resolution,
            self.active_bitrate_bps,
            self.active_fps_mhz,
        )
        .map_err(|error| PipeWireCaptureError::operation("NVENC configuration", error))?;

        let worker = NvencWorker::spawn(
            enc_config,
            self.frame_tx.clone(),
            Arc::clone(&self.counters),
        )?;
        self.worker = Some(worker);
        info!(
            codec = ?self.config.codec(),
            src_width = negotiated.width,
            src_height = negotiated.height,
            out_width,
            out_height,
            modifier = ?negotiated.modifier,
            fps_mhz = self.active_fps_mhz,
            bitrate_bps = self.active_bitrate_bps,
            "configured Linux NVENC PipeWire capture sink"
        );
        Ok(())
    }

    pub(super) fn process(
        &mut self,
        mut lease: CapturedFrameLease<'_>,
        negotiated: NegotiatedFormat,
    ) -> Result<NvencSinkOutcome, PipeWireCaptureError> {
        {
            let Some(worker) = self.worker.as_ref() else {
                return Ok(NvencSinkOutcome::Skipped);
            };
            if worker.consumer_closed.load(Ordering::Acquire) {
                return Ok(NvencSinkOutcome::ConsumerClosed);
            }
            worker.check_error()?;
        }

        self.counters
            .capture_arrivals
            .fetch_add(1, Ordering::Relaxed);

        let timestamp_ns = match lease.disposition() {
            CapturedFrameDisposition::Discard => return Ok(NvencSinkOutcome::Dropped),
            CapturedFrameDisposition::Process { timestamp_ns, .. } => timestamp_ns,
        };

        let now = Instant::now();
        let prev_admission = self.admission;
        if !self.admission.admit(timestamp_ns, now) {
            self.counters
                .admission_skips
                .fetch_add(1, Ordering::Relaxed);
            return Ok(NvencSinkOutcome::Skipped);
        }

        let timestamp_us = self.compute_timestamp_us(timestamp_ns, now);

        if negotiated.modifier.is_some() {
            let dma_buf_rejected_now = self
                .worker
                .as_ref()
                .is_some_and(|w| w.dma_buf_rejected.load(Ordering::Acquire));
            if dma_buf_rejected_now {
                drop(lease);
                return Ok(self.request_shm_renegotiation());
            }

            let Some(worker) = self.worker.as_ref() else {
                return Ok(NvencSinkOutcome::Skipped);
            };
            // Check 2-slot total queue capacity before duplicating FDs so backpressure stays zero-cost
            // and never starves Stage 1's free NV12 ring slots.
            {
                let Ok(state) = worker.handoff.state.lock() else {
                    return Ok(NvencSinkOutcome::Dropped);
                };
                if state.pending.len() + state.prepared.len() >= HANDOFF_QUEUE_CAPACITY {
                    // Roll back admission so a backpressure drop does not also skip the next
                    // arriving frame once a slot frees up.
                    self.admission = prev_admission;
                    self.counters
                        .ring_full_drops
                        .fetch_add(1, Ordering::Relaxed);
                    worker
                        .handoff
                        .stage_timings
                        .queue_full_drops
                        .fetch_add(1, Ordering::Relaxed);
                    return Ok(NvencSinkOutcome::Dropped);
                }
            }

            let dma_buf = lease.duplicate_packed_dma_buf(negotiated)?;
            let (ack_tx, ack_rx) = std_mpsc::sync_channel(1);
            {
                let Ok(mut state) = worker.handoff.state.lock() else {
                    return Ok(NvencSinkOutcome::Dropped);
                };
                state.pending.push_back(NvencHandoffFrame::DmaBuf {
                    frame: dma_buf,
                    format: negotiated.format,
                    timestamp_us,
                    ack_tx,
                });
                self.counters.cadence_buffer_depth.store(
                    (state.pending.len() + state.prepared.len()) as u64,
                    Ordering::Relaxed,
                );
                worker.handoff.prep_cvar.notify_one();
            }

            let ack_timeout = if self.dma_buf_verified {
                STEADY_DMA_BUF_ACK_TIMEOUT
            } else {
                FIRST_DMA_BUF_ACK_TIMEOUT
            };
            match ack_rx.recv_timeout(ack_timeout) {
                Ok(DmaBufPrepAck::Ready) => {
                    // Explicit egress sync_file has already been imported onto the DMA-BUF.
                    drop(lease);
                    self.dma_buf_verified = true;
                    self.counters
                        .conversions_submitted
                        .fetch_add(1, Ordering::Relaxed);
                    self.counters
                        .conversions_completed
                        .fetch_add(1, Ordering::Relaxed);
                    self.counters
                        .frames_forwarded
                        .fetch_add(1, Ordering::Relaxed);
                    Ok(NvencSinkOutcome::Processed(CaptureMemoryType::DmaBuf))
                }
                Ok(DmaBufPrepAck::Rejected(reason)) => {
                    drop(lease);
                    warn!(
                        %reason,
                        "NVIDIA Vulkan rejected PipeWire DMA-BUF import; switching stream to SHM without portal re-prompt"
                    );
                    Ok(self.request_shm_renegotiation())
                }
                Ok(DmaBufPrepAck::Fatal(detail)) => {
                    drop(lease);
                    Err(PipeWireCaptureError::detail(
                        "NVENC DMA-BUF conversion",
                        detail,
                    ))
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => {
                    drop(lease);
                    self.admission = prev_admission;
                    self.counters
                        .ring_full_drops
                        .fetch_add(1, Ordering::Relaxed);
                    worker
                        .handoff
                        .stage_timings
                        .ack_timeout_drops
                        .fetch_add(1, Ordering::Relaxed);
                    Ok(NvencSinkOutcome::Dropped)
                }
                Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    drop(lease);
                    worker.check_error()?;
                    if worker.consumer_closed.load(Ordering::Acquire) {
                        Ok(NvencSinkOutcome::ConsumerClosed)
                    } else {
                        Err(PipeWireCaptureError::detail(
                            "NVENC encode worker",
                            "encode thread closed before acknowledging DMA-BUF submission",
                        ))
                    }
                }
            }
        } else {
            let Some(cpu_frame) = copy_cpu_frame(lease.buffer_mut(), negotiated)? else {
                return Ok(NvencSinkOutcome::Dropped);
            };
            drop(lease);
            let memory_type = cpu_frame.memory_type;
            let Some(worker) = self.worker.as_ref() else {
                return Ok(NvencSinkOutcome::Skipped);
            };
            if let Ok(mut state) = worker.handoff.state.lock() {
                while state.pending.len() >= HANDOFF_QUEUE_CAPACITY {
                    let _ = state.pending.pop_front();
                    self.counters
                        .cadence_buffer_overflow_drops
                        .fetch_add(1, Ordering::Relaxed);
                }
                state.pending.push_back(NvencHandoffFrame::Shm {
                    data: cpu_frame.data,
                    width: cpu_frame.width,
                    height: cpu_frame.height,
                    stride: cpu_frame.stride as usize,
                    format: cpu_frame.format,
                    timestamp_us,
                });
                self.counters.cadence_buffer_depth.store(
                    (state.pending.len() + state.prepared.len()) as u64,
                    Ordering::Relaxed,
                );
                worker.handoff.prep_cvar.notify_one();
            }
            self.counters
                .conversions_submitted
                .fetch_add(1, Ordering::Relaxed);
            self.counters
                .frames_forwarded
                .fetch_add(1, Ordering::Relaxed);
            Ok(NvencSinkOutcome::Processed(memory_type))
        }
    }

    pub(super) fn tick(&mut self) -> Result<NvencSinkOutcome, PipeWireCaptureError> {
        let Some(worker) = self.worker.as_ref() else {
            return Ok(NvencSinkOutcome::Skipped);
        };
        self.telemetry.maybe_log(
            &self.counters,
            &worker.handoff.stage_timings,
            self.active_fps_mhz,
            self.active_bitrate_bps,
        );
        if worker.consumer_closed.load(Ordering::Acquire) {
            return Ok(NvencSinkOutcome::ConsumerClosed);
        }
        worker.check_error()?;
        Ok(NvencSinkOutcome::Skipped)
    }

    pub(super) fn request_keyframe(&mut self) {
        if let Some(worker) = self.worker.as_ref() {
            worker.request_keyframe();
        }
    }

    pub(super) fn tune_millihertz(
        &mut self,
        bitrate_bps: u64,
        framerate_millihertz: u32,
    ) -> Result<(), PipeWireCaptureError> {
        self.active_bitrate_bps = bitrate_bps;
        let clamped_fps_mhz = framerate_millihertz.clamp(1_000, self.max_negotiated_fps_mhz);
        self.active_fps_mhz = clamped_fps_mhz;
        self.admission.set_fps_millihertz(clamped_fps_mhz);
        if let Some(worker) = self.worker.as_ref() {
            worker.set_rate(bitrate_bps, clamped_fps_mhz);
        }
        debug!(
            bitrate_bps,
            fps_mhz = clamped_fps_mhz,
            "updated Linux NVENC capture rate"
        );
        Ok(())
    }

    fn request_shm_renegotiation(&mut self) -> NvencSinkOutcome {
        if self.shm_renegotiated {
            NvencSinkOutcome::Dropped
        } else {
            self.shm_renegotiated = true;
            NvencSinkOutcome::RenegotiateSharedMemory
        }
    }

    fn compute_timestamp_us(&mut self, timestamp_ns: Option<u64>, now: Instant) -> u64 {
        if let Some(ns) = timestamp_ns {
            let origin = *self.first_pw_ts_ns.get_or_insert(ns);
            if ns >= origin {
                return (ns - origin) / 1_000;
            }
            // Backward jump: fall back to monotonic wall time.
            self.first_pw_ts_ns = Some(ns);
        }
        now.saturating_duration_since(self.session_started)
            .as_micros()
            .min(u128::from(u64::MAX)) as u64
    }
}

fn bounded_nvenc_dimensions(
    source_width: u32,
    source_height: u32,
    maximum: VideoResolution,
    codec: VideoCodec,
) -> Result<(u32, u32), PipeWireCaptureError> {
    let max_width = maximum.width();
    let max_height = maximum.height();
    let (raw_w, raw_h) = if source_width <= max_width && source_height <= max_height {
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

    // Match Windows NVENC / MF parity: AV1 aligns down to 16x8 (`!15`, `!7`) when large enough;
    // H.264 aligns down to even (`!1`).
    let (width, height) = if codec == VideoCodec::Av1 && raw_w >= 16 && raw_h >= 8 {
        (raw_w & !15, raw_h & !7)
    } else {
        (raw_w & !1, raw_h & !1)
    };
    if width < 2 || height < 2 {
        return Err(PipeWireCaptureError::detail(
            "NVENC configuration",
            format!(
                "negotiated dimensions {source_width}x{source_height} cannot produce a valid NV12 surface"
            ),
        ));
    }
    Ok((width, height))
}

fn negotiated_fps_mhz(negotiated: NegotiatedFormat, configured_maximum_fps: u32) -> u32 {
    let cap_mhz = configured_maximum_fps
        .saturating_mul(1_000)
        .clamp(1_000, 240_000);
    let (num, den) = if negotiated.framerate.0 > 0 && negotiated.framerate.1 > 0 {
        negotiated.framerate
    } else if negotiated.max_framerate.0 > 0 && negotiated.max_framerate.1 > 0 {
        negotiated.max_framerate
    } else {
        return cap_mhz;
    };
    let mhz = (u64::from(num) * 1_000)
        .div_ceil(u64::from(den))
        .min(u64::from(u32::MAX)) as u32;
    mhz.clamp(1_000, cap_mhz)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_frame_admission_has_zero_priming_delay_and_thins_120hz_to_60fps() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        // Frame 0 at t=0 is admitted immediately (no 67 ms priming delay).
        assert!(admission.admit(Some(0), now));

        // 120 Hz stream (8_333_333 ns interval) thinned to 60 fps admits every 2nd frame.
        let mut admitted = 1_u32;
        for idx in 1..120_u64 {
            let ts_ns = idx * 8_333_333;
            if admission.admit(Some(ts_ns), now) {
                admitted += 1;
            }
        }
        assert!(
            (59..=61).contains(&admitted),
            "expected ~60 admitted frames from 120 Hz stream, got {admitted}"
        );
    }

    #[test]
    fn source_frame_admission_passes_60hz_at_60fps_without_drops() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        let mut admitted = 0_u32;
        for idx in 0..60_u64 {
            let ts_ns = idx * 16_666_667;
            if admission.admit(Some(ts_ns), now) {
                admitted += 1;
            }
        }
        assert_eq!(admitted, 60);
    }

    #[test]
    fn source_frame_admission_tolerates_144hz_vsync_jitter_for_60fps_content() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        // 60 fps content presented on a 144 Hz monitor snaps to alternating 2-vsync (13.89 ms)
        // and 3-vsync (20.83 ms) intervals; even starting on back-to-back 3-vsync intervals must
        // not falsely drop the subsequent 2-vsync frame.
        let pattern_ns = [
            20_833_333_u64,
            20_833_333_u64,
            13_888_889_u64,
            20_833_333_u64,
            13_888_889_u64,
        ];
        let mut ts_ns = 0_u64;
        let mut admitted = 0_u32;
        assert!(admission.admit(Some(ts_ns), now));
        admitted += 1;
        for idx in 0..299_usize {
            ts_ns += pattern_ns[idx % pattern_ns.len()];
            if admission.admit(Some(ts_ns), now) {
                admitted += 1;
            }
        }
        assert_eq!(admitted, 300, "jittery 60 fps on 144 Hz grid must not drop");
    }

    #[test]
    fn source_frame_admission_thins_144hz_constant_stream_to_60fps() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        let mut admitted = 0_u32;
        for idx in 0..1440_u64 {
            let ts_ns = idx * 6_944_444;
            if admission.admit(Some(ts_ns), now) {
                admitted += 1;
            }
        }
        assert!(
            (598..=602).contains(&admitted),
            "expected ~600 admitted frames over 10s of 144 Hz, got {admitted}"
        );
    }

    #[test]
    fn source_frame_admission_rollback_admits_next_frame_after_queue_drop() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        // Frame 0 at t=0 admitted.
        assert!(admission.admit(Some(0), now));
        // Frame 1 at t=16.67ms admitted, then rolled back as if dropped due to queue_full.
        let before_drop = admission;
        assert!(admission.admit(Some(16_666_667), now));
        admission = before_drop;
        // Frame 2 arrives 6.94ms later (t=23.61ms) after a slot opens: must be admitted immediately
        // instead of being falsely skipped by the dropped frame's slot advance.
        assert!(admission.admit(Some(23_611_111), now));
    }

    #[test]
    fn source_frame_admission_passes_jittery_60hz_catchup_without_skips() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        // Simulate KWin hybrid-PRIME 60 Hz delivery jitter: delayed frames (25-35 ms) followed
        // immediately by tight catch-up vsyncs (5-8 ms), averaging <= 60 Hz overall.
        let intervals_ns = [
            25_000_000_u64,
            8_333_334,
            16_666_667,
            35_000_000,
            5_000_000,
            10_000_000,
            16_666_667,
            24_000_000,
            9_333_334,
        ];
        let mut ts_ns = 0_u64;
        assert!(admission.admit(Some(ts_ns), now));
        let mut admitted = 1_u32;
        for cycle in 0..20 {
            for &dt in &intervals_ns {
                ts_ns += dt;
                assert!(
                    admission.admit(Some(ts_ns), now),
                    "jittery 60 Hz catch-up frame must not be skipped (cycle={cycle}, dt={dt})"
                );
                admitted += 1;
            }
        }
        assert_eq!(admitted, 1 + 20 * (intervals_ns.len() as u32));
    }

    #[test]
    fn source_frame_admission_resets_credit_after_idle_without_bursting_144hz() {
        let now = Instant::now();
        let mut admission = SourceFrameAdmission::new(60_000);
        assert!(admission.admit(Some(0), now));
        // Resume after a 2-second static desktop pause on a 144 Hz display: Frame 0 after idle
        // is admitted immediately, but the next 144 Hz vsync 6.94 ms later must be skipped.
        let resume_ns = 2_000_000_000_u64;
        assert!(admission.admit(Some(resume_ns), now));
        assert!(
            !admission.admit(Some(resume_ns + 6_944_444), now),
            "idle resume on 144 Hz must not burst back-to-back 6.94 ms frames"
        );
    }

    #[test]
    fn bounded_nvenc_dimensions_preserves_aspect_and_av1_alignment() {
        let max_1440p = VideoResolution::new(2_560, 1_440).expect("valid 1440p");
        assert_eq!(
            bounded_nvenc_dimensions(3_840, 2_160, max_1440p, VideoCodec::H264).expect("fit"),
            (2_560, 1_440)
        );
        assert_eq!(
            bounded_nvenc_dimensions(1_921, 1_081, max_1440p, VideoCodec::H264).expect("even"),
            (1_920, 1_080)
        );
        assert_eq!(
            bounded_nvenc_dimensions(1_921, 1_081, max_1440p, VideoCodec::Av1).expect("av1 align"),
            (1_920, 1_080)
        );
        assert_eq!(
            bounded_nvenc_dimensions(2_512, 1_341, max_1440p, VideoCodec::Av1).expect("av1 16x8"),
            (2_512, 1_336)
        );
    }
}

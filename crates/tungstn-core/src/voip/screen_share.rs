//! Native screen-share orchestration outside the room's voice-critical actor.
//!
//! The controller owns at most one expendable video-worker generation. The LiveKit room actor
//! owns the publication, while this task owns capture, encoded-frame forwarding, and teardown.

use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use thiserror::Error;
use tokio::{
    net::TcpStream,
    sync::{Mutex, broadcast, watch},
    task::JoinHandle,
    time::Instant as TokioInstant,
};
use tokio_util::sync::CancellationToken;
use tungstn_media::{
    EncodedAccessUnit, EncodedFrameType, ScreenAudioCandidate, ScreenAudioSourceId,
    ScreenShareCaptureBackend, ScreenShareMemoryPath, ScreenSharePipelineMetrics,
    ScreenShareRuntimeSnapshot, VideoCodec, VideoCodecImplementationId, VideoResolution,
};
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use tungstn_media_worker_protocol::WorkerScreenAudioInventory;
use tungstn_media_worker_protocol::{
    CaptureEncoderInfo, CaptureId, CaptureMemoryPath, CaptureMetrics, CapturePipelineMetrics,
    ScreenAudioCaptureStatus, ScreenShareRequest, WorkerFaultCode, WorkerGeneration,
    WorkerMediaCapabilities, WorkerScreenAudioTarget,
};

use super::{
    livekit_media::{LiveKitEncodedSourceError, LiveKitEncodedVideoSource},
    livekit_screen_audio::{LiveKitScreenAudioError, LiveKitScreenAudioSource},
    media_session::{MediaSessionError, MediaSessionHandle, SCREEN_SHARE_TRACK_NAME},
    remote_encoded_video::{
        EncodedVideoBridgeEndpoint, EncodedVideoMessage, FLAG_KEY_FRAME, FLAG_LOCAL_PREVIEW,
        write_message, write_track_ended,
    },
    video_worker::{
        ScreenAudioFrameReceiver, VideoWorkerClient, VideoWorkerCommandError,
        VideoWorkerConfigError, VideoWorkerFailure, VideoWorkerLaunchConfig, VideoWorkerLifecycle,
        VideoWorkerStartError,
    },
};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(2);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const PUBLISHER_CONTROL_POLL_INTERVAL: Duration = Duration::from_millis(25);
const ENCODED_QUEUE_CAPACITY: usize = 8;
const PREVIEW_QUEUE_CAPACITY: usize = 4;
const PREVIEW_RECONNECT_INTERVAL: Duration = Duration::from_secs(1);
const PREVIEW_WRITE_TIMEOUT: Duration = Duration::from_millis(500);
const SCREEN_AUDIO_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES: u64 = 500;
const INITIAL_SILENT_ZERO_OBSERVATION_FRAMES: u64 = 300;
const RATE_DROP_LARGE_PERSISTENCE: Duration = Duration::from_millis(50);
const RATE_DROP_MEDIUM_COOLDOWN: Duration = Duration::from_millis(100);
const RATE_INCREASE_LARGE_COOLDOWN: Duration = Duration::from_millis(75);
const RATE_INCREASE_MEDIUM_COOLDOWN: Duration = Duration::from_millis(200);
const RATE_CEILING_FLUSH_MAX_DELAY: Duration = Duration::from_millis(250);
const RATE_MICRO_JITTER_HOLD: Duration = Duration::from_millis(1_000);
const RATE_DROP_MEDIUM_ABS_BPS: u64 = 250_000;
const RATE_INCREASE_MEDIUM_ABS_BPS: u64 = 500_000;
const KEYFRAME_COALESCE_INTERVAL: Duration = Duration::from_millis(400);
const PREVIEW_KEYFRAME_MIN_INTERVAL: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct PreviewControlState {
    pub(super) enabled: bool,
    pub(super) keyframe_request_seq: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PublisherRateState {
    requested_bitrate_bps: Option<u64>,
    requested_fps_millihertz: Option<u32>,
    effective_bitrate_bps: u64,
    effective_fps_millihertz: u32,
}

impl PublisherRateState {
    fn initial(request: ScreenShareRequest) -> Self {
        Self {
            requested_bitrate_bps: None,
            requested_fps_millihertz: None,
            effective_bitrate_bps: request.target_bitrate_bps(),
            effective_fps_millihertz: u32::from(request.max_fps()) * 1_000,
        }
    }

    fn adapted(
        request: ScreenShareRequest,
        requested_bitrate_bps: u64,
        requested_fps: f64,
    ) -> Result<Self, NativeScreenShareError> {
        let requested_fps_millihertz = fps_to_millihertz(requested_fps)?;
        let maximum_fps_millihertz = u32::from(request.max_fps()) * 1_000;
        Ok(Self {
            requested_bitrate_bps: Some(requested_bitrate_bps),
            requested_fps_millihertz: Some(requested_fps_millihertz),
            effective_bitrate_bps: requested_bitrate_bps.clamp(1, request.target_bitrate_bps()),
            // WebRTC derives this signal from the cadence it observes at its input. A static
            // screen can therefore report 1--2 fps. Feeding that observation back into capture
            // creates a ratchet: capture can never provide enough frames for WebRTC to observe
            // the configured cadence again when motion resumes.
            effective_fps_millihertz: maximum_fps_millihertz,
        })
    }
}

/// Cross-platform rate adaptation filter that masks transient WebRTC probe blips and
/// micro-jitter while preserving fast congestion backoff, fast bandwidth recovery, and
/// immediate FPS updates.
#[derive(Debug)]
struct RateAdaptationFilter {
    configured_max_bitrate_bps: u64,
    applied_bitrate_bps: u64,
    applied_fps_millihertz: u32,
    last_forwarded_at: Instant,
    pending_target: Option<(u64, u32)>,
    pending_drop_since: Option<Instant>,
    last_jitter_target_since: Option<Instant>,
}

impl RateAdaptationFilter {
    fn new(configured_max_bitrate_bps: u64, initial_fps_millihertz: u32, now: Instant) -> Self {
        let configured_max_bitrate_bps = configured_max_bitrate_bps.max(1);
        Self {
            configured_max_bitrate_bps,
            applied_bitrate_bps: configured_max_bitrate_bps,
            applied_fps_millihertz: initial_fps_millihertz,
            last_forwarded_at: now,
            pending_target: None,
            pending_drop_since: None,
            last_jitter_target_since: None,
        }
    }

    fn evaluate(&mut self, incoming: Option<(u64, u32)>, now: Instant) -> Option<(u64, u32)> {
        if let Some((target_bps, target_fps_mhz)) = incoming {
            let target_bps = target_bps.clamp(1, self.configured_max_bitrate_bps);
            if (target_bps, target_fps_mhz)
                == (self.applied_bitrate_bps, self.applied_fps_millihertz)
            {
                self.pending_target = None;
                self.pending_drop_since = None;
                self.last_jitter_target_since = None;
                return None;
            }
            self.pending_target = Some((target_bps, target_fps_mhz));
        }

        let (target_bps, target_fps_mhz) = self.pending_target?;
        if (target_bps, target_fps_mhz) == (self.applied_bitrate_bps, self.applied_fps_millihertz) {
            self.pending_target = None;
            self.pending_drop_since = None;
            self.last_jitter_target_since = None;
            return None;
        }

        if target_fps_mhz != self.applied_fps_millihertz {
            return Some((target_bps, target_fps_mhz));
        }

        let applied = self.applied_bitrate_bps.max(1);
        let since_last_forward = now.saturating_duration_since(self.last_forwarded_at);

        if target_bps < applied {
            let drop_bps = applied - target_bps;
            let is_large_drop =
                u128::from(drop_bps).saturating_mul(100) >= u128::from(applied).saturating_mul(10);
            if is_large_drop {
                self.last_jitter_target_since = None;
                let since = *self.pending_drop_since.get_or_insert(now);
                return (now.saturating_duration_since(since) >= RATE_DROP_LARGE_PERSISTENCE)
                    .then_some((target_bps, target_fps_mhz));
            }
            self.pending_drop_since = None;

            let is_medium_drop = u128::from(drop_bps).saturating_mul(100)
                >= u128::from(applied).saturating_mul(5)
                || drop_bps >= RATE_DROP_MEDIUM_ABS_BPS;
            if is_medium_drop {
                self.last_jitter_target_since = None;
                return (since_last_forward >= RATE_DROP_MEDIUM_COOLDOWN)
                    .then_some((target_bps, target_fps_mhz));
            }
        } else {
            self.pending_drop_since = None;
            let inc_bps = target_bps - applied;
            let is_large_increase =
                u128::from(inc_bps).saturating_mul(100) >= u128::from(applied).saturating_mul(20);
            if is_large_increase {
                self.last_jitter_target_since = None;
                return (since_last_forward >= RATE_INCREASE_LARGE_COOLDOWN)
                    .then_some((target_bps, target_fps_mhz));
            }

            let is_medium_increase = u128::from(inc_bps).saturating_mul(100)
                >= u128::from(applied).saturating_mul(5)
                || inc_bps >= RATE_INCREASE_MEDIUM_ABS_BPS;
            if is_medium_increase {
                self.last_jitter_target_since = None;
                return (since_last_forward >= RATE_INCREASE_MEDIUM_COOLDOWN)
                    .then_some((target_bps, target_fps_mhz));
            }

            if target_bps == self.configured_max_bitrate_bps {
                self.last_jitter_target_since = None;
                return (since_last_forward >= RATE_CEILING_FLUSH_MAX_DELAY)
                    .then_some((target_bps, target_fps_mhz));
            }
        }

        let since = *self.last_jitter_target_since.get_or_insert(now);
        if now.saturating_duration_since(since) >= RATE_MICRO_JITTER_HOLD {
            let drift_bps = applied.abs_diff(target_bps);
            if u128::from(drift_bps).saturating_mul(100) >= u128::from(applied).saturating_mul(2) {
                return Some((target_bps, target_fps_mhz));
            }
        }
        None
    }

    fn record_forwarded(&mut self, bitrate_bps: u64, fps_millihertz: u32, now: Instant) {
        self.applied_bitrate_bps = bitrate_bps;
        self.applied_fps_millihertz = fps_millihertz;
        self.last_forwarded_at = now;
        self.pending_target = None;
        self.pending_drop_since = None;
        self.last_jitter_target_since = None;
    }

    #[cfg(test)]
    fn step(&mut self, incoming: Option<(u64, u32)>, now: Instant) -> Option<(u64, u32)> {
        let forwarded = self.evaluate(incoming, now)?;
        self.record_forwarded(forwarded.0, forwarded.1, now);
        Some(forwarded)
    }
}

#[derive(Debug, Default)]
struct KeyframeCoalescer {
    last_forwarded_at: Option<Instant>,
    pending: bool,
}

impl KeyframeCoalescer {
    const fn new() -> Self {
        Self {
            last_forwarded_at: None,
            pending: false,
        }
    }

    fn can_fire_now(&self, now: Instant) -> bool {
        self.last_forwarded_at
            .is_none_or(|last| now.saturating_duration_since(last) >= KEYFRAME_COALESCE_INTERVAL)
    }

    fn take_due(&mut self, now: Instant, requested: bool) -> bool {
        if requested {
            self.pending = true;
        }
        if !self.pending {
            return false;
        }
        if self.can_fire_now(now) {
            self.pending = false;
            self.last_forwarded_at = Some(now);
            true
        } else {
            false
        }
    }
}

/// Rate-limits and cancels local-preview-originated keyframe requests so toggling local preview
/// never causes IDR storms or disrupts remote viewers.
///
/// When the Windows zero-decode native local preview path is active (`native_preview_active ==
/// true`), preview resume never touches the encoder (0 remote IDRs). On macOS, Linux, or Windows
/// Tier 2 encoded preview fallback, requests are bounded to at most once every
/// `PREVIEW_KEYFRAME_MIN_INTERVAL` (3 s), share the publisher's 400 ms `KeyframeCoalescer` with
/// remote PLIs, and are cancelled by either disabling preview or observing a natural/remote-PLI
/// keyframe.
#[derive(Debug, Default)]
struct PreviewKeyframeGuard {
    last_seen_seq: u64,
    enabled: bool,
    last_native_active: bool,
    preview_keyframe_pending: bool,
    last_preview_keyframe_forwarded: Option<Instant>,
}

impl PreviewKeyframeGuard {
    const fn new() -> Self {
        Self {
            last_seen_seq: 0,
            enabled: false,
            last_native_active: false,
            preview_keyframe_pending: false,
            last_preview_keyframe_forwarded: None,
        }
    }

    fn on_preview_state(&mut self, state: PreviewControlState, native_preview_active: bool) {
        self.enabled = state.enabled;
        self.last_native_active = native_preview_active;
        if !state.enabled {
            self.last_seen_seq = state.keyframe_request_seq;
            self.preview_keyframe_pending = false;
            return;
        }
        if state.keyframe_request_seq > self.last_seen_seq {
            self.last_seen_seq = state.keyframe_request_seq;
            if !native_preview_active {
                self.preview_keyframe_pending = true;
            }
        }
    }

    fn on_native_preview_active_changed(&mut self, active: bool) {
        let was_active = self.last_native_active;
        self.last_native_active = active;
        if active {
            self.preview_keyframe_pending = false;
        } else if was_active && self.enabled {
            self.preview_keyframe_pending = true;
        }
    }

    fn on_encoded_frame(&mut self, frame_type: EncodedFrameType) {
        if self.enabled && frame_type == EncodedFrameType::Key {
            self.preview_keyframe_pending = false;
        }
    }

    fn take_due(
        &mut self,
        now: Instant,
        native_preview_active: bool,
        coalescer: &mut KeyframeCoalescer,
    ) -> bool {
        if native_preview_active || !self.enabled || !self.preview_keyframe_pending {
            return false;
        }
        let min_interval_elapsed = self.last_preview_keyframe_forwarded.is_none_or(|last| {
            now.saturating_duration_since(last) >= PREVIEW_KEYFRAME_MIN_INTERVAL
        });
        if !min_interval_elapsed || !coalescer.can_fire_now(now) {
            return false;
        }
        if coalescer.take_due(now, true) {
            self.preview_keyframe_pending = false;
            self.last_preview_keyframe_forwarded = Some(now);
            true
        } else {
            false
        }
    }
}

struct ActiveVideoPublisher {
    request: ScreenShareRequest,
    source: LiveKitEncodedVideoSource,
    rate: PublisherRateState,
    rate_filter: RateAdaptationFilter,
    keyframe_coalescer: KeyframeCoalescer,
}

impl ActiveVideoPublisher {
    fn new(request: ScreenShareRequest, source: LiveKitEncodedVideoSource) -> Self {
        let rate = PublisherRateState::initial(request);
        let rate_filter = RateAdaptationFilter::new(
            request.target_bitrate_bps(),
            rate.effective_fps_millihertz,
            Instant::now(),
        );
        Self {
            request,
            source,
            rate,
            rate_filter,
            keyframe_coalescer: KeyframeCoalescer::new(),
        }
    }
}

#[derive(Debug)]
pub(crate) struct NativeScreenShareController {
    state: Mutex<ControllerState>,
    next_operation_id: AtomicU64,
    next_worker_generation: AtomicU64,
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    next_audio_inventory_generation: AtomicU64,
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    audio_inventory: Mutex<Option<WorkerScreenAudioInventory>>,
}

impl Default for NativeScreenShareController {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Default)]
enum ControllerState {
    #[default]
    Idle,
    Running {
        operation_id: u64,
        phase: ScreenSharePhase,
        cancellation: CancellationToken,
        preview_enabled: watch::Sender<PreviewControlState>,
        task: JoinHandle<Result<(), NativeScreenShareError>>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScreenSharePhase {
    Starting,
    Publishing,
}

impl NativeScreenShareController {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(ControllerState::Idle),
            next_operation_id: AtomicU64::new(1),
            next_worker_generation: AtomicU64::new(1),
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            next_audio_inventory_generation: AtomicU64::new(1),
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            audio_inventory: Mutex::new(None),
        }
    }

    #[cfg_attr(
        not(any(target_os = "linux", target_os = "macos", target_os = "windows")),
        expect(
            clippy::unused_async,
            reason = "Linux, macOS, and Windows await worker discovery and inventory locking; other platforms preserve the same async controller API"
        )
    )]
    pub(crate) async fn screen_audio_candidates(
        &self,
    ) -> Result<Vec<ScreenAudioCandidate>, NativeScreenShareError> {
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        {
            let generation = next_nonzero(&self.next_audio_inventory_generation)
                .ok_or(NativeScreenShareError::GenerationExhausted)?;
            let launch = self.next_worker_launch()?;
            let (worker, _frames, _screen_audio_frames) = VideoWorkerClient::spawn(launch).await?;
            let discovery = worker.discover_screen_audio(generation).await;
            let shutdown = worker.shutdown().await;
            let inventory = discovery.map_err(NativeScreenShareError::WorkerCommand)?;
            shutdown.map_err(NativeScreenShareError::WorkerCommand)?;
            let mut active_inventory = self.audio_inventory.lock().await;
            if let Some(active) = active_inventory.as_ref()
                && active.generation() > generation
            {
                return Ok(active.candidates().to_vec());
            }
            let candidates = inventory.candidates().to_vec();
            *active_inventory = Some(inventory);
            Ok(candidates)
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            Ok(Vec::new())
        }
    }

    pub(crate) async fn start(
        &self,
        media: MediaSessionHandle,
        request: ScreenShareRequest,
        audio_source_id: Option<ScreenAudioSourceId>,
    ) -> Result<(), NativeScreenShareError> {
        self.reap_finished().await;

        let audio_target = self.resolve_audio_target(audio_source_id.as_ref()).await?;

        let operation_id = next_nonzero(&self.next_operation_id)
            .ok_or(NativeScreenShareError::GenerationExhausted)?;
        let launch = self.next_worker_launch()?;
        let worker_generation = launch.generation();
        let pipeline = ScreenSharePipelineConfig {
            launch,
            request,
            stream: format!("tungstn-screen-share-{}", worker_generation.get()),
            audio_target,
        };
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let (preview_enabled, preview_enabled_rx) = watch::channel(PreviewControlState::default());
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        {
            let mut state = self.state.lock().await;
            if !matches!(*state, ControllerState::Idle) {
                return Err(NativeScreenShareError::AlreadyActive);
            }
            let task = tokio::spawn(supervise_screen_share(
                media,
                pipeline,
                preview_enabled_rx,
                task_cancellation,
                ready_tx,
            ));
            *state = ControllerState::Running {
                operation_id,
                phase: ScreenSharePhase::Starting,
                cancellation,
                preview_enabled,
                task,
            };
        }

        let ready = ready_rx
            .await
            .unwrap_or(Err(NativeScreenShareError::PipelineStopped));
        match ready {
            Ok(()) => {
                let mut state = self.state.lock().await;
                match &mut *state {
                    ControllerState::Running {
                        operation_id: active_operation,
                        phase,
                        ..
                    } if *active_operation == operation_id => {
                        *phase = ScreenSharePhase::Publishing;
                        Ok(())
                    }
                    ControllerState::Idle | ControllerState::Running { .. } => {
                        Err(NativeScreenShareError::Cancelled)
                    }
                }
            }
            Err(error) => {
                self.reap_operation(operation_id).await;
                Err(error)
            }
        }
    }

    pub(crate) async fn set_preview_enabled(
        &self,
        enabled: bool,
    ) -> Result<(), NativeScreenShareError> {
        let state = self.state.lock().await;
        match &*state {
            ControllerState::Running {
                preview_enabled, ..
            } => {
                if enabled {
                    preview_enabled.send_modify(|control| {
                        control.enabled = true;
                        control.keyframe_request_seq =
                            control.keyframe_request_seq.saturating_add(1);
                    });
                } else {
                    preview_enabled.send_if_modified(|control| {
                        if control.enabled {
                            control.enabled = false;
                            true
                        } else {
                            false
                        }
                    });
                }
                Ok(())
            }
            ControllerState::Idle if !enabled => Ok(()),
            ControllerState::Idle => Err(NativeScreenShareError::NotActive),
        }
    }

    #[cfg_attr(
        not(any(target_os = "linux", target_os = "macos", target_os = "windows")),
        expect(
            clippy::unused_async,
            reason = "Linux, macOS, and Windows await the audio inventory lock; other platforms preserve the same async resolution API"
        )
    )]
    async fn resolve_audio_target(
        &self,
        source_id: Option<&ScreenAudioSourceId>,
    ) -> Result<Option<WorkerScreenAudioTarget>, NativeScreenShareError> {
        let Some(source_id) = source_id else {
            return Ok(None);
        };
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        {
            self.audio_inventory
                .lock()
                .await
                .as_ref()
                .and_then(|inventory| inventory.resolve(source_id))
                .map(Some)
                .ok_or(NativeScreenShareError::ScreenAudioSourceExpired)
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            let _ = source_id;
            Err(NativeScreenShareError::ScreenAudioUnsupported)
        }
    }

    fn next_worker_launch(&self) -> Result<VideoWorkerLaunchConfig, NativeScreenShareError> {
        let worker_generation = WorkerGeneration::new(
            next_nonzero(&self.next_worker_generation)
                .ok_or(NativeScreenShareError::GenerationExhausted)?,
        )
        .map_err(|_| NativeScreenShareError::GenerationExhausted)?;
        worker_launch(worker_generation)
    }

    pub(crate) async fn stop(&self) -> Result<(), NativeScreenShareError> {
        let running = {
            let mut state = self.state.lock().await;
            match std::mem::take(&mut *state) {
                ControllerState::Idle => return Ok(()),
                ControllerState::Running {
                    cancellation, task, ..
                } => (cancellation, task),
            }
        };

        running.0.cancel();
        match running.1.await {
            Ok(Ok(())) | Ok(Err(NativeScreenShareError::Cancelled)) => Ok(()),
            Ok(Err(error)) => Err(error),
            Err(error) => Err(NativeScreenShareError::TaskFailed(error.to_string())),
        }
    }

    async fn reap_finished(&self) {
        let finished = {
            let mut state = self.state.lock().await;
            match &*state {
                ControllerState::Running { task, .. } if task.is_finished() => {
                    match std::mem::take(&mut *state) {
                        ControllerState::Running { task, .. } => Some(task),
                        ControllerState::Idle => None,
                    }
                }
                ControllerState::Idle | ControllerState::Running { .. } => None,
            }
        };
        if let Some(task) = finished {
            let _ = task.await;
        }
    }

    async fn reap_operation(&self, operation_id: u64) {
        let task = {
            let mut state = self.state.lock().await;
            let matches_operation = matches!(
                &*state,
                ControllerState::Running {
                    operation_id: active_operation,
                    ..
                } if *active_operation == operation_id
            );
            if !matches_operation {
                return;
            }
            match std::mem::take(&mut *state) {
                ControllerState::Running { task, .. } => Some(task),
                ControllerState::Idle => None,
            }
        };
        if let Some(task) = task {
            let _ = task.await;
        }
    }
}

pub(crate) async fn probe_native_screen_share_capabilities()
-> Result<WorkerMediaCapabilities, NativeScreenShareError> {
    let launch = worker_launch(WorkerGeneration::INITIAL)?;
    let (worker, _frames, _screen_audio_frames) = VideoWorkerClient::spawn(launch).await?;
    let probe = worker.probe_media_capabilities(1).await;
    let shutdown = worker.shutdown().await;
    let capabilities = probe.map_err(NativeScreenShareError::WorkerCommand)?;
    shutdown.map_err(NativeScreenShareError::WorkerCommand)?;
    Ok(capabilities)
}

fn worker_launch(
    generation: WorkerGeneration,
) -> Result<VideoWorkerLaunchConfig, NativeScreenShareError> {
    VideoWorkerLaunchConfig::new(
        resolve_video_worker_executable()?,
        generation,
        HEARTBEAT_INTERVAL,
        STARTUP_TIMEOUT,
        ENCODED_QUEUE_CAPACITY,
    )
    .map_err(NativeScreenShareError::WorkerConfig)
}

impl Drop for NativeScreenShareController {
    fn drop(&mut self) {
        if let ControllerState::Running { cancellation, .. } = self.state.get_mut() {
            cancellation.cancel();
        }
    }
}

/// Lock-free clock telemetry handle storing the latest observed encoded video frame's
/// `source_pts_us`. `0` indicates that no video frame has been observed yet.
#[derive(Clone, Debug, Default)]
struct LatestVideoPtsUs(Arc<AtomicU64>);

impl LatestVideoPtsUs {
    fn new() -> Self {
        Self(Arc::new(AtomicU64::new(0)))
    }

    fn record(&self, source_pts_us: u64) {
        if source_pts_us != 0 {
            self.0.store(source_pts_us, Ordering::Relaxed);
        }
    }

    fn load(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AvOffsetReport {
    audio_frames: u64,
    sampled_pairs: u64,
    last_video_pts_us: u64,
    last_audio_ts_us: u64,
    last_offset_us: i64,
    min_offset_us: i64,
    max_offset_us: i64,
    non_monotonic_audio_timestamps: u64,
}

impl AvOffsetReport {
    fn last_offset_ms(self) -> f64 {
        self.last_offset_us as f64 / 1_000.0
    }
}

/// Pure-Rust rate-limited tracker for signed `(video_pts_us - audio_ts_us)` capture timestamp
/// offsets and audio capture timestamp monotonicity.
#[derive(Debug)]
struct AvOffsetTelemetry {
    log_interval_frames: u64,
    total_audio_frames: u64,
    window_audio_frames: u64,
    window_sampled_pairs: u64,
    last_audio_ts_us: Option<u64>,
    last_sampled_video_pts_us: u64,
    last_sampled_audio_ts_us: u64,
    last_offset_us: i64,
    min_offset_us: i64,
    max_offset_us: i64,
    window_non_monotonic_audio_timestamps: u64,
}

impl AvOffsetTelemetry {
    const fn new(log_interval_frames: u64) -> Self {
        let interval = if log_interval_frames == 0 {
            1
        } else {
            log_interval_frames
        };
        Self {
            log_interval_frames: interval,
            total_audio_frames: 0,
            window_audio_frames: 0,
            window_sampled_pairs: 0,
            last_audio_ts_us: None,
            last_sampled_video_pts_us: 0,
            last_sampled_audio_ts_us: 0,
            last_offset_us: 0,
            min_offset_us: 0,
            max_offset_us: 0,
            window_non_monotonic_audio_timestamps: 0,
        }
    }

    fn observe(&mut self, video_pts_us: u64, audio_ts_us: u64) -> Option<AvOffsetReport> {
        self.total_audio_frames = self.total_audio_frames.saturating_add(1);
        self.window_audio_frames = self.window_audio_frames.saturating_add(1);

        if audio_ts_us != 0 {
            if let Some(previous) = self.last_audio_ts_us
                && audio_ts_us <= previous
            {
                self.window_non_monotonic_audio_timestamps =
                    self.window_non_monotonic_audio_timestamps.saturating_add(1);
            }
            self.last_audio_ts_us = Some(audio_ts_us);
        }

        if video_pts_us != 0 && audio_ts_us != 0 {
            let delta = i128::from(video_pts_us) - i128::from(audio_ts_us);
            let offset_us = i64::try_from(delta).unwrap_or_else(|_| {
                if delta.is_negative() {
                    i64::MIN
                } else {
                    i64::MAX
                }
            });
            if self.window_sampled_pairs == 0 {
                self.min_offset_us = offset_us;
                self.max_offset_us = offset_us;
            } else {
                self.min_offset_us = self.min_offset_us.min(offset_us);
                self.max_offset_us = self.max_offset_us.max(offset_us);
            }
            self.last_sampled_video_pts_us = video_pts_us;
            self.last_sampled_audio_ts_us = audio_ts_us;
            self.last_offset_us = offset_us;
            self.window_sampled_pairs = self.window_sampled_pairs.saturating_add(1);
        }

        if self.window_audio_frames < self.log_interval_frames {
            return None;
        }

        let report = (self.window_sampled_pairs > 0).then_some(AvOffsetReport {
            audio_frames: self.total_audio_frames,
            sampled_pairs: self.window_sampled_pairs,
            last_video_pts_us: self.last_sampled_video_pts_us,
            last_audio_ts_us: self.last_sampled_audio_ts_us,
            last_offset_us: self.last_offset_us,
            min_offset_us: self.min_offset_us,
            max_offset_us: self.max_offset_us,
            non_monotonic_audio_timestamps: self.window_non_monotonic_audio_timestamps,
        });

        self.window_audio_frames = 0;
        self.window_sampled_pairs = 0;
        self.min_offset_us = 0;
        self.max_offset_us = 0;
        self.window_non_monotonic_audio_timestamps = 0;

        report
    }
}

/// One-shot observer that flags sustained exact-zero PCM from capture start, disarming
/// permanently as soon as any audible sample arrives or the startup hint is logged once.
#[derive(Debug)]
struct InitialSilenceObserver {
    threshold_frames: u64,
    consecutive_zero_frames: u64,
    done: bool,
}

impl InitialSilenceObserver {
    const fn new(threshold_frames: u64) -> Self {
        let threshold = if threshold_frames == 0 {
            1
        } else {
            threshold_frames
        };
        Self {
            threshold_frames: threshold,
            consecutive_zero_frames: 0,
            done: false,
        }
    }

    fn observe(&mut self, samples: &[i16]) -> bool {
        if self.done {
            return false;
        }
        if samples.iter().any(|&sample| sample != 0) {
            self.done = true;
            return false;
        }
        self.consecutive_zero_frames = self.consecutive_zero_frames.saturating_add(1);
        if self.consecutive_zero_frames >= self.threshold_frames {
            self.done = true;
            true
        } else {
            false
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum ScreenAudioPumpExit {
    Cancelled,
    Failed(NativeScreenShareError),
    Panicked(String),
}

#[derive(Clone, Debug, PartialEq)]
enum ScreenAudioFaultReason {
    WorkerFault(WorkerFaultCode),
    PumpExited(ScreenAudioPumpExit),
}

enum ScreenAudioSink {
    LiveKit(LiveKitScreenAudioSource),
    #[cfg(test)]
    Test(Arc<tests::TestScreenAudioSink>),
}

impl ScreenAudioSink {
    async fn capture(&self, samples: &[i16]) -> Result<(), LiveKitScreenAudioError> {
        match self {
            Self::LiveKit(source) => source.capture(samples).await,
            #[cfg(test)]
            Self::Test(sink) => sink.capture(samples).await,
        }
    }

    fn clear_buffer(&self) {
        match self {
            Self::LiveKit(source) => source.clear_buffer(),
            #[cfg(test)]
            Self::Test(sink) => sink.clear_buffer(),
        }
    }
}

/// Lifecycle-owned handle for the dedicated single-owner screen-audio pump task.
///
/// The spawned coordinator retains the pump's `JoinHandle`, guaranteeing cancellation-safe
/// abort-and-join shutdown and cached exit observation even if a caller cancels mid-drain.
struct ScreenAudioPumpHandle {
    shutdown_cancel: CancellationToken,
    exit_rx: watch::Receiver<Option<ScreenAudioPumpExit>>,
}

impl ScreenAudioPumpHandle {
    fn spawn(
        frames: ScreenAudioFrameReceiver,
        source: LiveKitScreenAudioSource,
        latest_video_pts: LatestVideoPtsUs,
    ) -> Self {
        Self::spawn_with_sink(
            frames,
            ScreenAudioSink::LiveKit(source),
            latest_video_pts,
            SCREEN_AUDIO_SHUTDOWN_TIMEOUT,
        )
    }

    fn spawn_with_sink(
        frames: ScreenAudioFrameReceiver,
        sink: ScreenAudioSink,
        latest_video_pts: LatestVideoPtsUs,
        shutdown_timeout: Duration,
    ) -> Self {
        let pump_cancellation = CancellationToken::new();
        let shutdown_cancel = CancellationToken::new();
        let coordinator_shutdown = shutdown_cancel.clone();
        let (exit_tx, exit_rx) = watch::channel(None);

        // Dedicated single-owner sequential Tokio task (never `spawn_blocking`): WebRTC's
        // `WebRtcAudioSendStream::OnData` enforces `RaceCheckerScope`, while `QUEUE_SIZE_MS = 0`
        // posts directly to `encoder_queue_` in ~10-30 us without blocking the runtime.
        let pump_task = tokio::spawn(run_screen_audio_pump(
            frames,
            sink,
            latest_video_pts,
            pump_cancellation.clone(),
        ));

        tokio::spawn(async move {
            let mut pump_task = pump_task;
            let exit = tokio::select! {
                biased;
                result = &mut pump_task => map_screen_audio_join(result),
                () = coordinator_shutdown.cancelled() => {
                    pump_cancellation.cancel();
                    match tokio::time::timeout(shutdown_timeout, &mut pump_task).await {
                        Ok(result) => map_screen_audio_join(result),
                        Err(_) => {
                            pump_task.abort();
                            let _ = pump_task.await;
                            ScreenAudioPumpExit::Cancelled
                        }
                    }
                }
            };
            let _ = exit_tx.send(Some(exit));
        });

        Self {
            shutdown_cancel,
            exit_rx,
        }
    }

    async fn wait_exited(&mut self) -> ScreenAudioPumpExit {
        match self.exit_rx.wait_for(Option::is_some).await {
            Ok(guard) => guard
                .as_ref()
                .cloned()
                .unwrap_or(ScreenAudioPumpExit::Failed(
                    NativeScreenShareError::ScreenAudioStopped,
                )),
            Err(_) => ScreenAudioPumpExit::Failed(NativeScreenShareError::ScreenAudioStopped),
        }
    }

    async fn shutdown(mut self) -> ScreenAudioPumpExit {
        self.shutdown_cancel.cancel();
        self.wait_exited().await
    }
}

impl Drop for ScreenAudioPumpHandle {
    fn drop(&mut self) {
        self.shutdown_cancel.cancel();
    }
}

fn map_screen_audio_join(
    result: Result<ScreenAudioPumpExit, tokio::task::JoinError>,
) -> ScreenAudioPumpExit {
    match result {
        Ok(exit) => exit,
        Err(error) if error.is_cancelled() => ScreenAudioPumpExit::Cancelled,
        Err(error) => ScreenAudioPumpExit::Panicked(error.to_string()),
    }
}

async fn run_screen_audio_pump(
    mut frames: ScreenAudioFrameReceiver,
    sink: ScreenAudioSink,
    latest_video_pts: LatestVideoPtsUs,
    cancellation: CancellationToken,
) -> ScreenAudioPumpExit {
    let mut continuity = ScreenAudioContinuity::new();
    let mut av_offset = AvOffsetTelemetry::new(AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES);
    let mut initial_silence = InitialSilenceObserver::new(INITIAL_SILENT_ZERO_OBSERVATION_FRAMES);
    let exit = loop {
        let next_frame = tokio::select! {
            biased;
            () = cancellation.cancelled() => break ScreenAudioPumpExit::Cancelled,
            frame = frames.recv() => frame,
        };
        let Some(frame) = next_frame else {
            break ScreenAudioPumpExit::Failed(NativeScreenShareError::ScreenAudioStopped);
        };
        if let Err(error) = continuity.accept(frame.sequence()) {
            break ScreenAudioPumpExit::Failed(error);
        }
        if initial_silence.observe(frame.samples()) {
            #[cfg(target_os = "macos")]
            tracing::info!(
                silent_frames = INITIAL_SILENT_ZERO_OBSERVATION_FRAMES,
                "macOS screen-share audio has delivered sustained digital silence since capture start; if the target is playing audio, check System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only"
            );
            #[cfg(not(target_os = "macos"))]
            tracing::debug!(
                silent_frames = INITIAL_SILENT_ZERO_OBSERVATION_FRAMES,
                "native screen-share audio has delivered sustained digital silence since capture start"
            );
        }
        if let Some(report) =
            av_offset.observe(latest_video_pts.load(), frame.capture_timestamp_us())
        {
            if report.non_monotonic_audio_timestamps > 0 {
                tracing::warn!(
                    audio_frames = report.audio_frames,
                    sampled_pairs = report.sampled_pairs,
                    video_pts_us = report.last_video_pts_us,
                    audio_ts_us = report.last_audio_ts_us,
                    offset_ms = report.last_offset_ms(),
                    last_offset_us = report.last_offset_us,
                    min_offset_us = report.min_offset_us,
                    max_offset_us = report.max_offset_us,
                    monotonic = false,
                    non_monotonic_audio_timestamps = report.non_monotonic_audio_timestamps,
                    "screen-share A/V capture timestamp offset telemetry (non-monotonic audio timestamps observed)"
                );
            } else {
                tracing::debug!(
                    audio_frames = report.audio_frames,
                    sampled_pairs = report.sampled_pairs,
                    video_pts_us = report.last_video_pts_us,
                    audio_ts_us = report.last_audio_ts_us,
                    offset_ms = report.last_offset_ms(),
                    last_offset_us = report.last_offset_us,
                    min_offset_us = report.min_offset_us,
                    max_offset_us = report.max_offset_us,
                    monotonic = true,
                    "screen-share A/V capture timestamp offset telemetry"
                );
            }
        }
        // Keep `sink.capture(...)` outside any `select!` so an in-flight capture call is never
        // cancelled mid-flight and every frame runs sequentially under this single owner.
        if let Err(error) = sink.capture(frame.samples()).await {
            break ScreenAudioPumpExit::Failed(error.into());
        }
    };
    drop(frames);
    sink.clear_buffer();
    exit
}

struct ScreenSharePipelineConfig {
    launch: VideoWorkerLaunchConfig,
    request: ScreenShareRequest,
    stream: String,
    audio_target: Option<WorkerScreenAudioTarget>,
}

#[derive(Debug)]
struct ScreenAudioContinuity {
    next_sequence: u64,
}

impl ScreenAudioContinuity {
    const fn new() -> Self {
        Self { next_sequence: 1 }
    }

    fn accept(&mut self, actual: u64) -> Result<(), NativeScreenShareError> {
        if actual != self.next_sequence {
            return Err(NativeScreenShareError::ScreenAudioDiscontinuity {
                expected: self.next_sequence,
                actual,
            });
        }
        self.next_sequence = self
            .next_sequence
            .checked_add(1)
            .ok_or(NativeScreenShareError::ScreenAudioSequenceExhausted)?;
        Ok(())
    }
}

async fn supervise_screen_share(
    media: MediaSessionHandle,
    pipeline: ScreenSharePipelineConfig,
    preview_enabled: watch::Receiver<PreviewControlState>,
    cancellation: CancellationToken,
    ready: tokio::sync::oneshot::Sender<Result<(), NativeScreenShareError>>,
) -> Result<(), NativeScreenShareError> {
    let cleanup_media = media.clone();
    let pipeline = tokio::spawn(run_screen_share(
        media,
        pipeline,
        preview_enabled,
        cancellation,
        ready,
    ));
    join_pipeline_with_failsafe_cleanup(pipeline, async move {
        cleanup_media
            .unpublish_screen_share()
            .await
            .map_err(NativeScreenShareError::Media)
    })
    .await
}

async fn join_pipeline_with_failsafe_cleanup<C>(
    pipeline: JoinHandle<Result<(), NativeScreenShareError>>,
    failsafe_cleanup: C,
) -> Result<(), NativeScreenShareError>
where
    C: Future<Output = Result<(), NativeScreenShareError>>,
{
    let result = match pipeline.await {
        Ok(result) => result,
        Err(error) => Err(NativeScreenShareError::TaskFailed(error.to_string())),
    };
    if let Err(error) = &result
        && !matches!(error, NativeScreenShareError::Cancelled)
    {
        tracing::warn!(%error, "native screen-share pipeline stopped with error");
    }

    // This deliberately duplicates the normal pipeline cleanup. The room actor's grouped
    // unpublish is idempotent, so this catches task panics/aborts after Rust has dropped the
    // capture owners but before their async teardown could run.
    let failsafe_cleanup = failsafe_cleanup.await;
    if let Err(error) = &failsafe_cleanup {
        tracing::warn!(%error, "fail-safe screen-share group unpublish failed");
    }
    combine_pipeline_and_cleanup(result, failsafe_cleanup)
}

async fn run_screen_share(
    media: MediaSessionHandle,
    pipeline: ScreenSharePipelineConfig,
    mut preview_enabled: watch::Receiver<PreviewControlState>,
    cancellation: CancellationToken,
    ready: tokio::sync::oneshot::Sender<Result<(), NativeScreenShareError>>,
) -> Result<(), NativeScreenShareError> {
    let ScreenSharePipelineConfig {
        launch,
        request,
        stream,
        audio_target,
    } = pipeline;
    let (native_preview_active_tx, mut native_preview_active_rx) = watch::channel(false);

    #[cfg(target_os = "windows")]
    let (windows_preview_bootstrap, mut windows_preview_relay) =
        match super::local_preview_windows::prepare(
            preview_enabled.clone(),
            native_preview_active_tx.clone(),
        ) {
            Some((bootstrap, relay)) => (Some(bootstrap), Some(relay)),
            None => (None, None),
        };
    // Keep the sender alive for the duration of `run_screen_share` so receivers never observe
    // premature channel closure on non-Windows platforms or after a Windows fallback.
    let _native_preview_active_tx = native_preview_active_tx;

    #[cfg(target_os = "windows")]
    let spawn_result =
        VideoWorkerClient::spawn_with_windows_preview(launch, windows_preview_bootstrap).await;
    #[cfg(not(target_os = "windows"))]
    let spawn_result = VideoWorkerClient::spawn(launch).await;

    let (worker, mut frames, screen_audio_frames) = match spawn_result {
        Ok(worker) => worker,
        Err(error) => {
            #[cfg(target_os = "windows")]
            if let Some(relay) = windows_preview_relay.take() {
                relay.shutdown().await;
            }
            let error = NativeScreenShareError::WorkerStart(error);
            let _ = ready.send(Err(error.clone()));
            return Err(error);
        }
    };

    let mut ready = Some(ready);
    let mut published = false;
    let mut screen_audio = None;
    let result = async {
        worker.start_screen_share(request).await?;
        let first = wait_for_first_keyframe(&worker, &mut frames, request, &cancellation).await?;
        let latest_video_pts = LatestVideoPtsUs::new();
        latest_video_pts.record(first.timestamp().as_micros());
        let source = LiveKitEncodedVideoSource::new(first.resolution());
        media
            .publish_screen_share(
                source.clone(),
                request.codec(),
                request.target_bitrate_bps(),
                request.max_fps(),
                stream.clone(),
            )
            .await?;
        #[cfg(target_os = "windows")]
        if let Some(relay) = windows_preview_relay.as_mut() {
            let _ = relay.wait_initial_ready(Duration::from_millis(300)).await;
        }

        let (preview_tx, preview_rx) = broadcast::channel(PREVIEW_QUEUE_CAPACITY);
        let preview_cancellation = CancellationToken::new();
        let preview_task = tokio::spawn(run_local_preview(
            // A LiveKit publication SID can rotate during reconnect while this capture task
            // continues. The local preview is the capture track itself, so key its frame stream
            // by the stable track name that is also projected to the renderer.
            SCREEN_SHARE_TRACK_NAME.to_owned(),
            request.codec(),
            preview_rx,
            preview_enabled.clone(),
            native_preview_active_rx.clone(),
            preview_cancellation.clone(),
        ));
        let mut publisher = ActiveVideoPublisher::new(request, source);
        published = true;
        let audio_spec = audio_target.map(|target| ScreenAudioStartSpec {
            capture_id: request.capture_id(),
            target,
            stream,
            latest_video_pts: latest_video_pts.clone(),
        });
        screen_audio = start_screen_audio(
            audio_spec,
            &worker,
            screen_audio_frames,
            &media,
            &cancellation,
        )
        .await?;
        let worker_snapshot = worker.snapshot();
        media
            .update_screen_share_runtime(screen_share_runtime(
                request,
                first.resolution(),
                worker_snapshot.capture_metrics(),
                worker_snapshot.capture_encoder(),
                worker_snapshot.dropped_encoded_access_units(),
                publisher.rate,
            )?)
            .await?;
        publisher.source.capture(&first)?;
        let _ = preview_tx.send(first.clone());
        forward_publisher_controls(&worker, &mut publisher).await?;
        if let Some(ready) = ready.take() {
            let _ = ready.send(Ok(()));
        }

        let pump_result = ScreenSharePump {
            media: &media,
            worker: &worker,
            frames: &mut frames,
            publisher: &mut publisher,
            screen_audio: &mut screen_audio,
            latest_video_pts: &latest_video_pts,
            preview_tx: &preview_tx,
            preview_enabled: &mut preview_enabled,
            native_preview_active: &mut native_preview_active_rx,
            cancellation: &cancellation,
        }
        .run()
        .await;
        preview_cancellation.cancel();
        let preview_result = preview_task
            .await
            .map_err(|error| NativeScreenShareError::TaskFailed(error.to_string()))?;
        pump_result?;
        preview_result
    }
    .await;

    let cleanup = cleanup_pipeline(
        &media,
        &worker,
        request.capture_id(),
        &mut screen_audio,
        published,
    )
    .await;
    #[cfg(target_os = "windows")]
    if let Some(relay) = windows_preview_relay.take() {
        relay.shutdown().await;
    }
    if let Err(error) = &cleanup {
        tracing::warn!(%error, "native screen-share pipeline cleanup was incomplete");
    }
    let result = combine_pipeline_and_cleanup(result, cleanup);
    if let Some(ready) = ready {
        let _ = ready.send(Err(result
            .as_ref()
            .err()
            .cloned()
            .unwrap_or(NativeScreenShareError::PipelineStopped)));
    }
    result
}

struct ScreenAudioStartSpec {
    capture_id: CaptureId,
    target: WorkerScreenAudioTarget,
    stream: String,
    latest_video_pts: LatestVideoPtsUs,
}

async fn start_screen_audio(
    spec: Option<ScreenAudioStartSpec>,
    worker: &VideoWorkerClient,
    frames: ScreenAudioFrameReceiver,
    media: &MediaSessionHandle,
    cancellation: &CancellationToken,
) -> Result<Option<ScreenAudioPumpHandle>, NativeScreenShareError> {
    let Some(ScreenAudioStartSpec {
        capture_id,
        target,
        stream,
        latest_video_pts,
    }) = spec
    else {
        return Ok(None);
    };
    let source = LiveKitScreenAudioSource::new();
    tokio::select! {
        biased;
        () = cancellation.cancelled() => return Err(NativeScreenShareError::Cancelled),
        publication = media.publish_screen_share_audio(source.clone(), stream) => {
            publication.map_err(NativeScreenShareError::Media)?;
        }
    }
    tokio::select! {
        biased;
        () = cancellation.cancelled() => return Err(NativeScreenShareError::Cancelled),
        result = worker.start_screen_audio(capture_id, target) => result?,
    }
    Ok(Some(ScreenAudioPumpHandle::spawn(
        frames,
        source,
        latest_video_pts,
    )))
}

async fn wait_for_first_keyframe(
    worker: &VideoWorkerClient,
    frames: &mut tungstn_media::EncodedFrameReceiver,
    request: ScreenShareRequest,
    cancellation: &CancellationToken,
) -> Result<EncodedAccessUnit, NativeScreenShareError> {
    let mut snapshots = worker.subscribe();
    loop {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(NativeScreenShareError::Cancelled),
            frame = frames.recv() => {
                let frame = frame.ok_or(NativeScreenShareError::PipelineStopped)?;
                validate_access_unit(&frame, request.codec())?;
                if frame.frame_type() == EncodedFrameType::Key {
                    return Ok(frame);
                }
                worker.request_keyframe(request.capture_id()).await?;
            }
            changed = snapshots.changed() => {
                changed.map_err(|_| NativeScreenShareError::PipelineStopped)?;
                if let Some(error) = worker_snapshot_error(&snapshots.borrow_and_update()) {
                    return Err(error);
                }
            }
        }
    }
}

fn screen_share_runtime(
    request: ScreenShareRequest,
    resolution: VideoResolution,
    metrics: Option<CaptureMetrics>,
    encoder_info: Option<&CaptureEncoderInfo>,
    transport_dropped_frames: u64,
    publisher_rate: PublisherRateState,
) -> Result<Option<ScreenShareRuntimeSnapshot>, NativeScreenShareError> {
    let (Some(metrics), Some(encoder_info)) = (metrics, encoder_info) else {
        return Ok(None);
    };
    if encoder_info.codec() != request.codec() {
        return Err(NativeScreenShareError::RuntimeContract(
            "active encoder codec mismatch".into(),
        ));
    }
    let memory_path = match metrics.memory_path() {
        CaptureMemoryPath::DmaBuf => ScreenShareMemoryPath::HardwareZeroCopy,
        CaptureMemoryPath::IoSurface | CaptureMemoryPath::D3D11 => {
            ScreenShareMemoryPath::NativeSurface
        }
        CaptureMemoryPath::Cpu => ScreenShareMemoryPath::CpuCopy,
    };
    let encoder = VideoCodecImplementationId::new(encoder_info.implementation_id())
        .map_err(|error| NativeScreenShareError::RuntimeContract(error.to_string()))?;
    let snapshot = ScreenShareRuntimeSnapshot::new(
        native_capture_backend(),
        memory_path,
        encoder,
        request.codec(),
        encoder_info.acceleration(),
        resolution,
        request.max_fps(),
    )
    .map_err(|error| NativeScreenShareError::RuntimeContract(error.to_string()))?
    .with_rate_control(
        publisher_rate.requested_bitrate_bps,
        publisher_rate.requested_fps_millihertz,
        publisher_rate.effective_bitrate_bps,
        publisher_rate.effective_fps_millihertz,
    );
    Ok(Some(
        snapshot
            .with_statistics(
                metrics.actual_fps_millihertz(),
                metrics.encoded_frames(),
                metrics
                    .dropped_frames()
                    .saturating_add(transport_dropped_frames),
            )
            .with_pipeline_metrics(screen_share_pipeline_metrics(metrics.pipeline()))
            .with_macos_metrics(metrics.macos()),
    ))
}

fn screen_share_pipeline_metrics(metrics: CapturePipelineMetrics) -> ScreenSharePipelineMetrics {
    ScreenSharePipelineMetrics {
        capture_arrivals: metrics.capture_arrivals(),
        admission_skips: metrics.admission_skips(),
        ring_full_drops: metrics.ring_full_drops(),
        surface_starvation_drops: metrics.surface_starvation_drops(),
        conversions_submitted: metrics.conversions_submitted(),
        conversions_completed: metrics.conversions_completed(),
        frames_forwarded: metrics.frames_forwarded(),
        vpp_fallbacks: metrics.vpp_fallbacks(),
        cadence_frames_received: metrics.cadence_frames_received(),
        cadence_buffer_overflow_drops: metrics.cadence_buffer_overflow_drops(),
        cadence_buffer_depth: metrics.cadence_buffer_depth(),
        cadence_rebuffer_events: metrics.cadence_rebuffer_events(),
        cadence_ticks: metrics.cadence_ticks(),
        cadence_scheduler_missed_ticks: metrics.cadence_scheduler_missed_ticks(),
        ticks_without_frame: metrics.ticks_without_frame(),
        static_suppression_ticks: metrics.static_suppression_ticks(),
        frames_submitted: metrics.frames_submitted(),
        encode_submit_total_us: metrics.encode_submit_total_us(),
        encode_submit_max_us: metrics.encode_submit_max_us(),
        encoder_poll_total_us: metrics.encoder_poll_total_us(),
        encoder_poll_max_us: metrics.encoder_poll_max_us(),
        deadline_lateness_max_us: metrics.deadline_lateness_max_us(),
        outputs_ready: metrics.outputs_ready(),
        outputs_delivered: metrics.outputs_delivered(),
        delivery_drops: metrics.delivery_drops(),
    }
}

async fn wait_watch_changed<T>(
    receiver: &mut watch::Receiver<T>,
    closed: &mut bool,
) -> Result<(), watch::error::RecvError> {
    if *closed {
        return std::future::pending().await;
    }
    match receiver.changed().await {
        Ok(()) => Ok(()),
        Err(error) => {
            *closed = true;
            Err(error)
        }
    }
}

async fn run_local_preview(
    frame_source_id: String,
    codec: VideoCodec,
    mut frames: broadcast::Receiver<EncodedAccessUnit>,
    mut enabled: watch::Receiver<PreviewControlState>,
    mut native_preview_active: watch::Receiver<bool>,
    cancellation: CancellationToken,
) -> Result<(), NativeScreenShareError> {
    let endpoint = EncodedVideoBridgeEndpoint::from_environment();
    let mut stream: Option<TcpStream> = None;
    let mut next_connect_attempt = TokioInstant::now();
    let mut waiting_for_keyframe = true;
    let mut native_active_closed = false;
    let mut encoded_preview_allowed =
        enabled.borrow_and_update().enabled && !*native_preview_active.borrow_and_update();

    loop {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => {
                if let Some(stream) = stream.as_mut() {
                    end_local_preview(stream, &frame_source_id).await;
                }
                return Ok(());
            }
            changed = enabled.changed() => {
                if changed.is_err() {
                    if let Some(stream) = stream.as_mut() {
                        end_local_preview(stream, &frame_source_id).await;
                    }
                    return Ok(());
                }
                let next_allowed =
                    enabled.borrow_and_update().enabled && !*native_preview_active.borrow();
                if next_allowed && !encoded_preview_allowed {
                    waiting_for_keyframe = true;
                    next_connect_attempt = TokioInstant::now();
                } else if !next_allowed && encoded_preview_allowed {
                    if let Some(stream) = stream.as_mut() {
                        end_local_preview(stream, &frame_source_id).await;
                    }
                    stream = None;
                    waiting_for_keyframe = true;
                }
                encoded_preview_allowed = next_allowed;
            }
            changed = wait_watch_changed(&mut native_preview_active, &mut native_active_closed) => {
                if changed.is_ok() {
                    let next_allowed =
                        enabled.borrow().enabled && !*native_preview_active.borrow_and_update();
                    if next_allowed && !encoded_preview_allowed {
                        waiting_for_keyframe = true;
                        next_connect_attempt = TokioInstant::now();
                    } else if !next_allowed && encoded_preview_allowed {
                        if let Some(stream) = stream.as_mut() {
                            end_local_preview(stream, &frame_source_id).await;
                        }
                        stream = None;
                        waiting_for_keyframe = true;
                    }
                    encoded_preview_allowed = next_allowed;
                }
            }
            received = frames.recv() => {
                let frame = match received {
                    Ok(frame) => frame,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        waiting_for_keyframe = true;
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                };
                if !encoded_preview_allowed {
                    continue;
                }
                let key_frame = frame.frame_type() == EncodedFrameType::Key;
                if waiting_for_keyframe && !key_frame {
                    continue;
                }
                let Some(endpoint) = endpoint.as_ref() else {
                    continue;
                };
                if stream.is_none() && TokioInstant::now() >= next_connect_attempt {
                    match endpoint.connect().await {
                        Ok(connected) => stream = Some(connected),
                        Err(_) => {
                            next_connect_attempt = TokioInstant::now() + PREVIEW_RECONNECT_INTERVAL;
                            continue;
                        }
                    }
                }
                let Some(active_stream) = stream.as_mut() else {
                    continue;
                };
                let timestamp = ((u128::from(frame.timestamp().as_micros()) * 90_000)
                    / 1_000_000) as u32;
                let flags = FLAG_LOCAL_PREVIEW | if key_frame { FLAG_KEY_FRAME } else { 0 };
                let message = EncodedVideoMessage {
                    track_sid: &frame_source_id,
                    mime_type: video_mime_type(codec),
                    timestamp,
                    ssrc: 0,
                    flags,
                    data: frame.payload(),
                };
                let write_failed = match tokio::time::timeout(
                    PREVIEW_WRITE_TIMEOUT,
                    write_message(active_stream, message),
                )
                .await
                {
                    Ok(Ok(())) => false,
                    Ok(Err(_)) | Err(_) => true,
                };
                if write_failed {
                    stream = None;
                    waiting_for_keyframe = true;
                    next_connect_attempt = TokioInstant::now() + PREVIEW_RECONNECT_INTERVAL;
                } else if key_frame {
                    waiting_for_keyframe = false;
                }
            }
        }
    }
}

async fn end_local_preview(stream: &mut TcpStream, track_sid: &str) {
    let _ = tokio::time::timeout(
        PREVIEW_WRITE_TIMEOUT,
        write_track_ended(stream, track_sid, FLAG_LOCAL_PREVIEW),
    )
    .await;
}

const fn video_mime_type(codec: VideoCodec) -> &'static str {
    match codec {
        VideoCodec::H264 => "video/H264",
        VideoCodec::H265 => "video/H265",
        VideoCodec::Vp8 => "video/VP8",
        VideoCodec::Vp9 => "video/VP9",
        VideoCodec::Av1 => "video/AV1",
    }
}

#[cfg(target_os = "linux")]
const fn native_capture_backend() -> ScreenShareCaptureBackend {
    ScreenShareCaptureBackend::LinuxPortalPipeWire
}

#[cfg(target_os = "macos")]
const fn native_capture_backend() -> ScreenShareCaptureBackend {
    ScreenShareCaptureBackend::MacScreenCaptureKit
}

#[cfg(target_os = "windows")]
const fn native_capture_backend() -> ScreenShareCaptureBackend {
    ScreenShareCaptureBackend::WindowsGraphicsCapture
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
const fn native_capture_backend() -> ScreenShareCaptureBackend {
    ScreenShareCaptureBackend::Unsupported
}

struct ScreenSharePump<'a> {
    media: &'a MediaSessionHandle,
    worker: &'a VideoWorkerClient,
    frames: &'a mut tungstn_media::EncodedFrameReceiver,
    publisher: &'a mut ActiveVideoPublisher,
    screen_audio: &'a mut Option<ScreenAudioPumpHandle>,
    latest_video_pts: &'a LatestVideoPtsUs,
    preview_tx: &'a broadcast::Sender<EncodedAccessUnit>,
    preview_enabled: &'a mut watch::Receiver<PreviewControlState>,
    native_preview_active: &'a mut watch::Receiver<bool>,
    cancellation: &'a CancellationToken,
}

impl ScreenSharePump<'_> {
    async fn run(self) -> Result<(), NativeScreenShareError> {
        let Self {
            media,
            worker,
            frames,
            publisher,
            screen_audio,
            latest_video_pts,
            preview_tx,
            preview_enabled,
            native_preview_active,
            cancellation,
        } = self;
        let mut snapshots = worker.subscribe();
        let mut publisher_controls = tokio::time::interval(PUBLISHER_CONTROL_POLL_INTERVAL);
        let mut keyframe_request_sequence = 0_u64;
        let mut pending_keyframe = None;
        let mut preview_keyframe_guard = PreviewKeyframeGuard::new();
        let mut native_active_closed = false;
        publisher_controls.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let initial_native_active = *native_preview_active.borrow_and_update();
        let initial_preview_state = *preview_enabled.borrow_and_update();
        preview_keyframe_guard.on_preview_state(initial_preview_state, initial_native_active);
        if preview_keyframe_guard.take_due(
            Instant::now(),
            initial_native_active,
            &mut publisher.keyframe_coalescer,
        ) {
            worker
                .request_keyframe(publisher.request.capture_id())
                .await?;
            keyframe_request_sequence = keyframe_request_sequence.saturating_add(1);
            pending_keyframe = Some((keyframe_request_sequence, Instant::now()));
        }

        let initial_audio_fault = snapshots.borrow().screen_audio_fault();
        if let Some(fault) = initial_audio_fault
            && screen_audio.is_some()
        {
            detach_faulted_screen_audio(
                media,
                worker,
                publisher.request.capture_id(),
                screen_audio,
                ScreenAudioFaultReason::WorkerFault(fault),
            )
            .await;
        }

        loop {
            tokio::select! {
                biased;
                () = cancellation.cancelled() => return Err(NativeScreenShareError::Cancelled),
                changed = preview_enabled.changed() => {
                    changed.map_err(|_| NativeScreenShareError::PipelineStopped)?;
                    let state = *preview_enabled.borrow_and_update();
                    let native_active = *native_preview_active.borrow();
                    preview_keyframe_guard.on_preview_state(state, native_active);
                    if preview_keyframe_guard.take_due(
                        Instant::now(),
                        native_active,
                        &mut publisher.keyframe_coalescer,
                    ) {
                        worker.request_keyframe(publisher.request.capture_id()).await?;
                        keyframe_request_sequence = keyframe_request_sequence.saturating_add(1);
                        pending_keyframe = Some((keyframe_request_sequence, Instant::now()));
                    }
                }
                changed = wait_watch_changed(native_preview_active, &mut native_active_closed) => {
                    if changed.is_ok() {
                        let native_active = *native_preview_active.borrow_and_update();
                        preview_keyframe_guard.on_native_preview_active_changed(native_active);
                        if preview_keyframe_guard.take_due(
                            Instant::now(),
                            native_active,
                            &mut publisher.keyframe_coalescer,
                        ) {
                            worker.request_keyframe(publisher.request.capture_id()).await?;
                            keyframe_request_sequence = keyframe_request_sequence.saturating_add(1);
                            pending_keyframe = Some((keyframe_request_sequence, Instant::now()));
                        }
                    }
                }
                _ = publisher_controls.tick() => {
                    let now = Instant::now();
                    let mut forwarded = forward_publisher_controls_at(worker, publisher, now).await?;
                    if preview_keyframe_guard.take_due(
                        now,
                        *native_preview_active.borrow(),
                        &mut publisher.keyframe_coalescer,
                    ) {
                        worker.request_keyframe(publisher.request.capture_id()).await?;
                        forwarded = true;
                    }
                    if forwarded {
                        keyframe_request_sequence = keyframe_request_sequence.saturating_add(1);
                        pending_keyframe = Some((keyframe_request_sequence, now));
                    }
                }
                changed = snapshots.changed() => {
                    changed.map_err(|_| NativeScreenShareError::PipelineStopped)?;
                    let snapshot = snapshots.borrow_and_update().clone();
                    if let Some(error) = worker_snapshot_error(&snapshot) {
                        return Err(error);
                    }
                    if let Some(fault) = snapshot.screen_audio_fault()
                        && screen_audio.is_some()
                    {
                        detach_faulted_screen_audio(
                            media,
                            worker,
                            publisher.request.capture_id(),
                            screen_audio,
                            ScreenAudioFaultReason::WorkerFault(fault),
                        )
                        .await;
                    }
                    if let Some(metrics) = snapshot.capture_metrics() {
                        media.update_screen_share_runtime(screen_share_runtime(
                            publisher.request,
                            metrics.resolution(),
                            Some(metrics),
                            snapshot.capture_encoder(),
                            snapshot.dropped_encoded_access_units(),
                            publisher.rate,
                        )?).await?;
                    }
                }
                frame = frames.recv() => {
                    let frame = frame.ok_or(NativeScreenShareError::PipelineStopped)?;
                    validate_access_unit(&frame, publisher.request.codec())?;
                    latest_video_pts.record(frame.timestamp().as_micros());
                    preview_keyframe_guard.on_encoded_frame(frame.frame_type());
                    publisher.source.capture(&frame)?;
                    let _ = preview_tx.send(frame.clone());
                    if frame.frame_type() == EncodedFrameType::Key
                        && let Some((request_sequence, requested_at)) = pending_keyframe.take()
                    {
                        tracing::debug!(
                            capture_id = ?publisher.request.capture_id(),
                            request_sequence,
                            response_latency_ms = requested_at.elapsed().as_millis(),
                            payload_bytes = frame.payload().len(),
                            width = frame.resolution().width(),
                            height = frame.resolution().height(),
                            codec_config_epoch = frame.codec_config_epoch().get(),
                            "submitted requested screen-share keyframe to LiveKit"
                        );
                    }
                }
                exit = wait_screen_audio_exit(screen_audio) => {
                    let reason = match (worker.snapshot().screen_audio_fault(), &exit) {
                        (
                            Some(fault),
                            ScreenAudioPumpExit::Failed(
                                NativeScreenShareError::ScreenAudioStopped,
                            ),
                        ) => ScreenAudioFaultReason::WorkerFault(fault),
                        _ => ScreenAudioFaultReason::PumpExited(exit),
                    };
                    detach_faulted_screen_audio(
                        media,
                        worker,
                        publisher.request.capture_id(),
                        screen_audio,
                        reason,
                    )
                    .await;
                }
            }
        }
    }
}

async fn wait_screen_audio_exit(active: &mut Option<ScreenAudioPumpHandle>) -> ScreenAudioPumpExit {
    let Some(active) = active.as_mut() else {
        return std::future::pending().await;
    };
    active.wait_exited().await
}

async fn detach_faulted_screen_audio(
    media: &MediaSessionHandle,
    worker: &VideoWorkerClient,
    capture_id: CaptureId,
    screen_audio: &mut Option<ScreenAudioPumpHandle>,
    reason: ScreenAudioFaultReason,
) {
    let Some(active) = screen_audio.take() else {
        return;
    };
    active.shutdown().await;
    let unpublish_result = media.unpublish_screen_share_audio().await;
    let worker_stop_result = if worker_screen_audio_active(worker, capture_id) {
        worker.stop_screen_audio(capture_id).await
    } else {
        Ok(())
    };
    tracing::warn!(
        capture_id = capture_id.get(),
        ?reason,
        unpublish_error = ?unpublish_result.err(),
        worker_stop_error = ?worker_stop_result.err(),
        "native screen-share audio stopped; keeping video share active"
    );
}

async fn forward_publisher_controls(
    worker: &VideoWorkerClient,
    publisher: &mut ActiveVideoPublisher,
) -> Result<bool, NativeScreenShareError> {
    forward_publisher_controls_at(worker, publisher, Instant::now()).await
}

async fn forward_publisher_controls_at(
    worker: &VideoWorkerClient,
    publisher: &mut ActiveVideoPublisher,
    now: Instant,
) -> Result<bool, NativeScreenShareError> {
    let capture_id = publisher.request.capture_id();
    let controls = publisher.source.take_control_requests();
    let mut forwarded_keyframe = false;
    if publisher
        .keyframe_coalescer
        .take_due(now, controls.force_keyframe())
    {
        tracing::debug!(
            ?capture_id,
            "honoring LiveKit screen-share keyframe request"
        );
        worker.request_keyframe(capture_id).await?;
        forwarded_keyframe = true;
    } else if controls.force_keyframe() {
        tracing::debug!(
            ?capture_id,
            coalesce_ms = KEYFRAME_COALESCE_INTERVAL.as_millis(),
            "deferring LiveKit screen-share keyframe request until cooldown elapses"
        );
    }
    let incoming_target = if let Some(rate) = controls.rate_control() {
        let adapted = PublisherRateState::adapted(
            publisher.request,
            rate.target_bitrate_bps(),
            rate.target_framerate_fps(),
        )?;
        publisher.rate.requested_bitrate_bps = adapted.requested_bitrate_bps;
        publisher.rate.requested_fps_millihertz = adapted.requested_fps_millihertz;
        tracing::debug!(
            ?capture_id,
            requested_bitrate_bps = rate.target_bitrate_bps(),
            requested_framerate_fps = rate.target_framerate_fps(),
            clamped_target_bitrate_bps = adapted.effective_bitrate_bps,
            applied_bitrate_bps = publisher.rate.effective_bitrate_bps,
            effective_framerate_fps = f64::from(adapted.effective_fps_millihertz) / 1_000.0,
            "received LiveKit screen-share rate signal"
        );
        Some((
            adapted.effective_bitrate_bps,
            adapted.effective_fps_millihertz,
        ))
    } else {
        None
    };

    if let Some((applied_bitrate_bps, applied_fps_millihertz)) =
        publisher.rate_filter.evaluate(incoming_target, now)
    {
        worker
            .set_rate(capture_id, applied_bitrate_bps, applied_fps_millihertz)
            .await?;
        publisher
            .rate_filter
            .record_forwarded(applied_bitrate_bps, applied_fps_millihertz, now);
        publisher.rate.effective_bitrate_bps = applied_bitrate_bps;
        publisher.rate.effective_fps_millihertz = applied_fps_millihertz;
        tracing::debug!(
            ?capture_id,
            applied_bitrate_bps,
            applied_framerate_fps = f64::from(applied_fps_millihertz) / 1_000.0,
            "forwarded adapted screen-share rate to video worker"
        );
    }
    Ok(forwarded_keyframe)
}

async fn cleanup_pipeline(
    media: &MediaSessionHandle,
    worker: &VideoWorkerClient,
    capture_id: CaptureId,
    screen_audio: &mut Option<ScreenAudioPumpHandle>,
    published: bool,
) -> Result<(), NativeScreenShareError> {
    let mut first_error = None;

    // Stop and reap the dedicated local audio pump before unpublishing tracks so no frame
    // capture races with LiveKit teardown.
    if let Some(active) = screen_audio.take() {
        active.shutdown().await;
    }

    // Remove the network-visible video/audio group before asking the expendable worker to
    // release platform capture resources. A wedged platform driver must never leave an inert
    // LiveKit publication behind for receivers to subscribe to.
    if published && let Err(error) = media.unpublish_screen_share().await {
        first_error = Some(NativeScreenShareError::Media(error));
    }
    if worker_screen_audio_active(worker, capture_id)
        && let Err(error) = worker.stop_screen_audio(capture_id).await
    {
        first_error.get_or_insert(NativeScreenShareError::WorkerCommand(error));
    }
    if worker.snapshot().active_capture() == Some(capture_id)
        && let Err(error) = worker.stop_screen_share(capture_id).await
    {
        first_error.get_or_insert(NativeScreenShareError::WorkerCommand(error));
    }
    if let Err(error) = worker.shutdown().await {
        first_error.get_or_insert(NativeScreenShareError::WorkerCommand(error));
    }
    first_error.map_or(Ok(()), Err)
}

fn worker_screen_audio_active(worker: &VideoWorkerClient, capture_id: CaptureId) -> bool {
    let snapshot = worker.snapshot();
    snapshot.active_capture() == Some(capture_id)
        && matches!(
            snapshot.screen_audio_status(),
            Some((
                active_id,
                ScreenAudioCaptureStatus::Starting | ScreenAudioCaptureStatus::Capturing,
            )) if active_id == capture_id
        )
}

fn combine_pipeline_and_cleanup(
    pipeline: Result<(), NativeScreenShareError>,
    cleanup: Result<(), NativeScreenShareError>,
) -> Result<(), NativeScreenShareError> {
    match (pipeline, cleanup) {
        (Err(error), _) | (Ok(()), Err(error)) => Err(error),
        (Ok(()), Ok(())) => Ok(()),
    }
}

fn validate_access_unit(
    access_unit: &EncodedAccessUnit,
    expected_codec: VideoCodec,
) -> Result<(), NativeScreenShareError> {
    if access_unit.codec() != expected_codec {
        return Err(NativeScreenShareError::UnexpectedCodec);
    }
    Ok(())
}

fn worker_snapshot_error(
    snapshot: &super::video_worker::VideoWorkerSnapshot,
) -> Option<NativeScreenShareError> {
    if let Some(failure) = snapshot.failure() {
        return Some(NativeScreenShareError::WorkerFailed(failure));
    }
    if let Some(fault) = snapshot.last_fault() {
        return Some(NativeScreenShareError::WorkerFault(fault));
    }
    match snapshot.lifecycle() {
        VideoWorkerLifecycle::SourceEnded => Some(NativeScreenShareError::SourceEnded),
        VideoWorkerLifecycle::Stopped | VideoWorkerLifecycle::Failed => {
            Some(NativeScreenShareError::PipelineStopped)
        }
        VideoWorkerLifecycle::Starting
        | VideoWorkerLifecycle::Idle
        | VideoWorkerLifecycle::Selecting
        | VideoWorkerLifecycle::StartingCapture
        | VideoWorkerLifecycle::Capturing
        | VideoWorkerLifecycle::StoppingCapture
        | VideoWorkerLifecycle::Stopping => None,
    }
}

fn fps_to_millihertz(fps: f64) -> Result<u32, NativeScreenShareError> {
    let millihertz = fps * 1_000.0;
    if !millihertz.is_finite() || millihertz < 1.0 || millihertz > f64::from(u32::MAX) {
        return Err(NativeScreenShareError::InvalidRateControl);
    }
    Ok(millihertz.round() as u32)
}

fn resolve_video_worker_executable() -> Result<PathBuf, NativeScreenShareError> {
    let current = std::env::current_exe()
        .map_err(|error| NativeScreenShareError::WorkerPath(error.to_string()))?;
    resolve_video_worker_sibling(&current)
}

fn resolve_video_worker_sibling(
    current_executable: &Path,
) -> Result<PathBuf, NativeScreenShareError> {
    let directory = current_executable.parent().ok_or_else(|| {
        NativeScreenShareError::WorkerPath("sidecar executable has no parent".into())
    })?;
    let name = if cfg!(windows) {
        "tungstn-video-worker.exe"
    } else {
        "tungstn-video-worker"
    };
    Ok(directory.join(name))
}

fn next_nonzero(counter: &AtomicU64) -> Option<u64> {
    counter
        .try_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            current.checked_add(1)
        })
        .ok()
        .filter(|value| *value != 0)
}

fn screen_share_fault_description(fault: &WorkerFaultCode) -> &'static str {
    match fault {
        WorkerFaultCode::PermissionDenied => {
            "Screen recording permission was denied. Allow screen recording for Tungstn and its native capture helper in system settings, then try again."
        }
        WorkerFaultCode::SelectionCancelled => "Screen selection was cancelled.",
        WorkerFaultCode::SourceEnded => {
            "The selected screen or window is no longer available. Refresh sources and select it again."
        }
        WorkerFaultCode::EncoderUnavailable => {
            "Hardware encoding is unavailable or busy for this codec and configuration. Choose a supported codec or lower the quality limits."
        }
        WorkerFaultCode::UnsupportedPlatform => {
            "Native screen capture is not supported on this system."
        }
        WorkerFaultCode::PortalUnavailable => "The desktop screen-capture portal is unavailable.",
        WorkerFaultCode::CaptureAlreadyActive => {
            "A screen share is already active. Stop it before starting another."
        }
        WorkerFaultCode::CaptureIdMismatch => {
            "The screen-share operation expired. Select the source again."
        }
        WorkerFaultCode::ScreenAudioCaptureFailed => {
            "Screen audio capture failed. Try video-only sharing."
        }
        WorkerFaultCode::CaptureFailed | WorkerFaultCode::Internal => {
            "Native screen capture failed. Select the source again; voice remains connected."
        }
    }
}

#[derive(Clone, Debug, Error, PartialEq)]
pub(crate) enum NativeScreenShareError {
    #[error("a native screen share is already active")]
    AlreadyActive,
    #[error("no native screen share is active")]
    NotActive,
    #[error("native screen-share start was cancelled")]
    Cancelled,
    #[error("native screen-share generation counter was exhausted")]
    GenerationExhausted,
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    #[error("the selected native screen-audio source expired; refresh the source list")]
    ScreenAudioSourceExpired,
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    #[error("native screen-audio capture is unsupported on this platform")]
    ScreenAudioUnsupported,
    #[error("native screen-audio capture stopped unexpectedly")]
    ScreenAudioStopped,
    #[error(
        "native screen-audio continuity failed: expected frame {expected}, received frame {actual}"
    )]
    ScreenAudioDiscontinuity { expected: u64, actual: u64 },
    #[error("native screen-audio frame sequence was exhausted")]
    ScreenAudioSequenceExhausted,
    #[error("failed to resolve native video-worker path: {0}")]
    WorkerPath(String),
    #[error("invalid native video-worker launch configuration: {0}")]
    WorkerConfig(#[from] VideoWorkerConfigError),
    #[error("failed to start native video worker: {0}")]
    WorkerStart(#[from] VideoWorkerStartError),
    #[error("native video-worker command failed: {0}")]
    WorkerCommand(#[from] VideoWorkerCommandError),
    #[error("native video worker failed: {0:?}")]
    WorkerFailed(VideoWorkerFailure),
    #[error("{}", screen_share_fault_description(.0))]
    WorkerFault(WorkerFaultCode),
    #[error("native screen-share source ended")]
    SourceEnded,
    #[error("native screen-share pipeline stopped unexpectedly")]
    PipelineStopped,
    #[error("invalid native screen-share runtime state: {0}")]
    RuntimeContract(String),
    #[error("native screen-share worker returned an unexpected codec")]
    UnexpectedCodec,
    #[error("LiveKit returned an invalid native video rate-control request")]
    InvalidRateControl,
    #[error("LiveKit rejected native screen-share media: {0}")]
    LiveKitSource(#[from] LiveKitEncodedSourceError),
    #[error("LiveKit rejected native screen-share audio: {0}")]
    LiveKitScreenAudio(#[from] LiveKitScreenAudioError),
    #[error("native LiveKit screen-share operation failed: {0}")]
    Media(#[from] MediaSessionError),
    #[error("native screen-share task failed: {0}")]
    TaskFailed(String),
}

#[cfg(test)]
mod tests {
    use std::{
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use tokio::sync::{Notify, broadcast, mpsc, watch};
    use tokio_util::sync::CancellationToken;
    use tungstn_media::{
        CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp,
        ScreenShareCaptureBackend, ScreenShareMemoryPath, ScreenShareRuntimeSnapshot,
        VideoAccelerationKind, VideoCodec, VideoCodecImplementationId, VideoResolution,
        encoded_frame_channel,
    };
    #[cfg(target_os = "macos")]
    use tungstn_media::{ScreenAudioCandidate, ScreenAudioSourceId, ScreenAudioSourceKind};
    use tungstn_media_worker_protocol::{
        CaptureCursorMode, CaptureEncoderInfo, CaptureId, CaptureMemoryPath, CaptureMetrics,
        CapturePipelineMetrics, CaptureSourceTypes, ScreenShareRequest, WorkerFaultCode,
    };
    #[cfg(target_os = "macos")]
    use tungstn_media_worker_protocol::{
        WorkerContractError, WorkerScreenAudioInventory, WorkerScreenAudioTarget,
    };

    use super::{
        AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES, ActiveVideoPublisher, AvOffsetReport,
        AvOffsetTelemetry, ControllerState, InitialSilenceObserver, KEYFRAME_COALESCE_INTERVAL,
        KeyframeCoalescer, LatestVideoPtsUs, NativeScreenShareController, NativeScreenShareError,
        PREVIEW_KEYFRAME_MIN_INTERVAL, PreviewControlState, PreviewKeyframeGuard,
        PublisherRateState, RateAdaptationFilter, ScreenAudioContinuity, ScreenAudioPumpExit,
        ScreenAudioPumpHandle, ScreenAudioSink, ScreenSharePhase, ScreenSharePump,
        combine_pipeline_and_cleanup, fps_to_millihertz, join_pipeline_with_failsafe_cleanup,
        resolve_video_worker_sibling, wait_screen_audio_exit, worker_snapshot_error,
    };
    use crate::voip::{
        livekit_media::LiveKitEncodedVideoSource,
        livekit_screen_audio::{LiveKitScreenAudioError, LiveKitScreenAudioSource},
        media_session::{MediaSessionHandle, TestScreenShareEvent},
        video_worker::{ScreenAudioFrame, VideoWorkerClient},
    };

    enum TestSinkBehavior {
        Delay(Duration),
        BlockUntilNotified(Arc<Notify>),
        FailOnFrame {
            frame_index: usize,
            error: LiveKitScreenAudioError,
        },
    }

    pub(super) struct TestScreenAudioSink {
        behavior: TestSinkBehavior,
        in_flight: AtomicBool,
        overlap_detected: AtomicBool,
        cancelled_in_flight: AtomicBool,
        captured_frames: AtomicUsize,
        clear_buffer_calls: AtomicUsize,
        entered_capture: Notify,
        dropped_in_flight: Notify,
    }

    impl TestScreenAudioSink {
        fn with_delay(delay: Duration) -> Arc<Self> {
            Arc::new(Self {
                behavior: TestSinkBehavior::Delay(delay),
                in_flight: AtomicBool::new(false),
                overlap_detected: AtomicBool::new(false),
                cancelled_in_flight: AtomicBool::new(false),
                captured_frames: AtomicUsize::new(0),
                clear_buffer_calls: AtomicUsize::new(0),
                entered_capture: Notify::new(),
                dropped_in_flight: Notify::new(),
            })
        }

        fn blocking(release: Arc<Notify>) -> Arc<Self> {
            Arc::new(Self {
                behavior: TestSinkBehavior::BlockUntilNotified(release),
                in_flight: AtomicBool::new(false),
                overlap_detected: AtomicBool::new(false),
                cancelled_in_flight: AtomicBool::new(false),
                captured_frames: AtomicUsize::new(0),
                clear_buffer_calls: AtomicUsize::new(0),
                entered_capture: Notify::new(),
                dropped_in_flight: Notify::new(),
            })
        }

        fn failing_on(frame_index: usize, error: LiveKitScreenAudioError) -> Arc<Self> {
            Arc::new(Self {
                behavior: TestSinkBehavior::FailOnFrame { frame_index, error },
                in_flight: AtomicBool::new(false),
                overlap_detected: AtomicBool::new(false),
                cancelled_in_flight: AtomicBool::new(false),
                captured_frames: AtomicUsize::new(0),
                clear_buffer_calls: AtomicUsize::new(0),
                entered_capture: Notify::new(),
                dropped_in_flight: Notify::new(),
            })
        }

        pub(super) async fn capture(
            &self,
            _samples: &[i16],
        ) -> Result<(), LiveKitScreenAudioError> {
            if self.in_flight.swap(true, Ordering::SeqCst) {
                self.overlap_detected.store(true, Ordering::SeqCst);
            }
            struct InFlightGuard<'a> {
                sink: &'a TestScreenAudioSink,
                completed: bool,
            }
            impl Drop for InFlightGuard<'_> {
                fn drop(&mut self) {
                    self.sink.in_flight.store(false, Ordering::SeqCst);
                    if !self.completed {
                        self.sink.cancelled_in_flight.store(true, Ordering::SeqCst);
                        self.sink.dropped_in_flight.notify_waiters();
                    }
                }
            }
            let mut guard = InFlightGuard {
                sink: self,
                completed: false,
            };
            self.entered_capture.notify_waiters();
            let result = match &self.behavior {
                TestSinkBehavior::Delay(delay) => {
                    tokio::time::sleep(*delay).await;
                    Ok(())
                }
                TestSinkBehavior::BlockUntilNotified(release) => {
                    release.notified().await;
                    Ok(())
                }
                TestSinkBehavior::FailOnFrame { frame_index, error } => {
                    let current = self.captured_frames.load(Ordering::SeqCst) + 1;
                    if current == *frame_index {
                        Err(error.clone())
                    } else {
                        Ok(())
                    }
                }
            };
            guard.completed = true;
            if result.is_ok() {
                self.captured_frames.fetch_add(1, Ordering::SeqCst);
            }
            result
        }

        pub(super) fn clear_buffer(&self) {
            self.clear_buffer_calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn test_audio_frame(sequence: u64) -> ScreenAudioFrame {
        ScreenAudioFrame::for_test(sequence, vec![0_i16; 960].into_boxed_slice())
    }

    fn test_video_frame(timestamp_us: u64) -> EncodedAccessUnit {
        EncodedAccessUnit::new(
            VideoCodec::H264,
            vec![0x00, 0x00, 0x00, 0x01, 0x65].into(),
            MediaTimestamp::from_micros(timestamp_us),
            EncodedFrameType::Key,
            VideoResolution::new(2_560, 1_440).expect("valid resolution"),
            CodecConfigEpoch::INITIAL,
        )
        .expect("valid video access unit")
    }

    fn screen_share_request(max_fps: u16) -> ScreenShareRequest {
        ScreenShareRequest::new(
            CaptureId::new(1).expect("non-zero capture ID"),
            CaptureSourceTypes::MONITOR_AND_WINDOW,
            CaptureCursorMode::Embedded,
            VideoCodec::H264,
            VideoResolution::new(2_560, 1_440).expect("valid resolution"),
            max_fps,
            50_000_000,
        )
        .expect("valid screen-share request")
    }

    #[test]
    fn worker_is_resolved_beside_the_native_sidecar() {
        let sidecar = if cfg!(windows) {
            Path::new(r"C:\Tungstn\resources\tungstn-node.exe")
        } else {
            Path::new("/opt/tungstn/resources/tungstn-node")
        };
        let worker = resolve_video_worker_sibling(sidecar).expect("worker sibling");

        assert_eq!(
            worker.file_name().and_then(|name| name.to_str()),
            Some(if cfg!(windows) {
                "tungstn-video-worker.exe"
            } else {
                "tungstn-video-worker"
            })
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn packaged_worker_is_inside_the_signed_node_bundle() {
        let worker = resolve_video_worker_sibling(Path::new("/Applications/Tungstn.app/Contents/Resources/Tungstn Node.app/Contents/MacOS/tungstn-node")).expect("sibling");
        assert_eq!(
            worker,
            Path::new(
                "/Applications/Tungstn.app/Contents/Resources/Tungstn Node.app/Contents/MacOS/tungstn-video-worker"
            )
        );
    }

    #[test]
    fn native_runtime_waits_for_actual_encoder_and_memory_facts() {
        let request = screen_share_request(60);
        let rate = PublisherRateState::initial(request);
        assert!(
            super::screen_share_runtime(request, request.max_resolution(), None, None, 0, rate)
                .expect("pending metadata")
                .is_none()
        );
    }

    #[test]
    fn native_permission_failure_is_actionable_without_exposing_capture_details() {
        let error = NativeScreenShareError::WorkerFault(
            tungstn_media_worker_protocol::WorkerFaultCode::PermissionDenied,
        );
        assert!(error.to_string().contains("system settings"));
        assert!(!error.to_string().contains("PermissionDenied"));
    }

    #[test]
    fn livekit_observed_framerate_is_stored_as_millihertz() {
        assert_eq!(fps_to_millihertz(59.94), Ok(59_940));
        assert!(fps_to_millihertz(0.0).is_err());
        assert!(fps_to_millihertz(f64::NAN).is_err());
    }

    #[test]
    fn screen_audio_continuity_accepts_only_ordered_ten_millisecond_frames() {
        let mut continuity = ScreenAudioContinuity::new();
        assert_eq!(continuity.accept(1), Ok(()));
        assert_eq!(continuity.accept(2), Ok(()));
        assert_eq!(
            continuity.accept(4),
            Err(NativeScreenShareError::ScreenAudioDiscontinuity {
                expected: 3,
                actual: 4,
            })
        );
    }

    #[test]
    fn publisher_rate_control_does_not_feed_static_cadence_back_into_capture() {
        let request = screen_share_request(60);
        let adapted =
            PublisherRateState::adapted(request, 8_000_000, 1.5).expect("valid rate request");

        assert_eq!(adapted.requested_bitrate_bps, Some(8_000_000));
        assert_eq!(adapted.requested_fps_millihertz, Some(1_500));
        assert_eq!(adapted.effective_bitrate_bps, 8_000_000);
        assert_eq!(adapted.effective_fps_millihertz, 60_000);
    }

    #[test]
    fn publisher_rate_control_does_not_feed_motion_cadence_back_into_capture() {
        let request = screen_share_request(60);
        let adapted =
            PublisherRateState::adapted(request, 20_000_000, 30.0).expect("valid rate request");

        assert_eq!(adapted.requested_fps_millihertz, Some(30_000));
        assert_eq!(adapted.effective_fps_millihertz, 60_000);
    }

    #[test]
    fn publisher_rate_control_never_exceeds_user_limits() {
        let request = screen_share_request(15);
        let adapted =
            PublisherRateState::adapted(request, 80_000_000, 120.0).expect("valid rate request");

        assert_eq!(adapted.effective_bitrate_bps, 50_000_000);
        assert_eq!(adapted.effective_fps_millihertz, 15_000);
    }

    #[tokio::test]
    async fn preview_enablement_is_scoped_to_the_active_screen_share() {
        let controller = NativeScreenShareController::new();
        assert_eq!(
            controller.set_preview_enabled(true).await,
            Err(NativeScreenShareError::NotActive)
        );

        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let (preview_enabled, mut preview_enabled_rx) =
            watch::channel(PreviewControlState::default());
        let task = tokio::spawn(async move {
            task_cancellation.cancelled().await;
            Err(NativeScreenShareError::Cancelled)
        });
        *controller.state.lock().await = ControllerState::Running {
            operation_id: 1,
            phase: ScreenSharePhase::Publishing,
            cancellation,
            preview_enabled,
            task,
        };

        // Calling set_preview_enabled(false) when already false must be a no-op (send_if_modified).
        controller
            .set_preview_enabled(false)
            .await
            .expect("redundant disable is a no-op");
        assert!(
            !preview_enabled_rx.has_changed().expect("watch open"),
            "redundant disable must not notify receivers"
        );

        controller
            .set_preview_enabled(true)
            .await
            .expect("active preview can be enabled");
        preview_enabled_rx
            .changed()
            .await
            .expect("preview receiver remains active");
        assert_eq!(
            *preview_enabled_rx.borrow_and_update(),
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 1,
            }
        );

        // Repeated enable increments keyframe_request_seq even while already enabled.
        controller
            .set_preview_enabled(true)
            .await
            .expect("re-enable increments seq");
        preview_enabled_rx
            .changed()
            .await
            .expect("preview receiver remains active");
        assert_eq!(
            *preview_enabled_rx.borrow_and_update(),
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 2,
            }
        );

        controller
            .set_preview_enabled(false)
            .await
            .expect("disable notifies once");
        preview_enabled_rx
            .changed()
            .await
            .expect("preview receiver remains active");
        assert_eq!(
            *preview_enabled_rx.borrow_and_update(),
            PreviewControlState {
                enabled: false,
                keyframe_request_seq: 2,
            }
        );
        controller
            .set_preview_enabled(false)
            .await
            .expect("second disable is a no-op");
        assert!(!preview_enabled_rx.has_changed().expect("watch open"));

        controller
            .stop()
            .await
            .expect("preview owner stops cleanly");
        assert_eq!(controller.set_preview_enabled(false).await, Ok(()));
    }

    #[test]
    fn pipeline_failure_remains_primary_after_best_effort_cleanup() {
        assert_eq!(
            combine_pipeline_and_cleanup(
                Err(NativeScreenShareError::SourceEnded),
                Err(NativeScreenShareError::PipelineStopped),
            ),
            Err(NativeScreenShareError::SourceEnded)
        );
        assert_eq!(
            combine_pipeline_and_cleanup(Ok(()), Err(NativeScreenShareError::PipelineStopped),),
            Err(NativeScreenShareError::PipelineStopped)
        );
    }

    #[tokio::test]
    async fn video_worker_failure_always_runs_grouped_media_failsafe() {
        let cleanup_called = Arc::new(AtomicBool::new(false));
        let cleanup_observer = Arc::clone(&cleanup_called);
        let pipeline = tokio::spawn(async {
            Err(NativeScreenShareError::WorkerFailed(
                super::VideoWorkerFailure::PeerExited,
            ))
        });

        let result = join_pipeline_with_failsafe_cleanup(pipeline, async move {
            cleanup_observer.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await;

        assert_eq!(
            result,
            Err(NativeScreenShareError::WorkerFailed(
                super::VideoWorkerFailure::PeerExited,
            ))
        );
        assert!(cleanup_called.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn dedicated_screen_audio_pump_survives_concurrent_select_ticks_and_reaps_on_shutdown() {
        let (audio_tx, audio_rx) = mpsc::channel(20);
        let sink = TestScreenAudioSink::with_delay(Duration::from_millis(5));
        let mut active = Some(ScreenAudioPumpHandle::spawn_with_sink(
            audio_rx,
            ScreenAudioSink::Test(Arc::clone(&sink)),
            LatestVideoPtsUs::new(),
            Duration::from_secs(1),
        ));

        for sequence in 1..=10 {
            audio_tx
                .send(test_audio_frame(sequence))
                .await
                .expect("audio frame should enqueue");
        }

        // Mirror `ScreenSharePump::run`'s high-frequency biased `select!` ticks while the
        // dedicated audio pump processes pending captures concurrently.
        let mut control_ticks = tokio::time::interval(Duration::from_millis(1));
        let mut ticks_observed = 0_usize;
        while sink.captured_frames.load(Ordering::SeqCst) < 10 {
            tokio::select! {
                biased;
                _ = control_ticks.tick() => {
                    ticks_observed += 1;
                }
                exit = wait_screen_audio_exit(&mut active) => {
                    panic!("dedicated audio pump must not exit during concurrent ticks: {exit:?}");
                }
            }
        }
        assert!(ticks_observed > 0);
        assert_eq!(sink.captured_frames.load(Ordering::SeqCst), 10);
        assert!(!sink.overlap_detected.load(Ordering::SeqCst));
        assert!(!sink.cancelled_in_flight.load(Ordering::SeqCst));

        // Clean shutdown cancels, flushes via `clear_buffer()`, and reaps the pump task.
        let exit = active.take().expect("pump handle active").shutdown().await;
        assert_eq!(exit, ScreenAudioPumpExit::Cancelled);
        assert_eq!(sink.clear_buffer_calls.load(Ordering::SeqCst), 1);
        assert!(!sink.cancelled_in_flight.load(Ordering::SeqCst));

        // Abort-and-join timeout path cleanly aborts and reaps a stuck sink with zero leaks.
        let release = Arc::new(Notify::new());
        let stuck_sink = TestScreenAudioSink::blocking(release);
        let (stuck_tx, stuck_rx) = mpsc::channel(4);
        let stuck_handle = ScreenAudioPumpHandle::spawn_with_sink(
            stuck_rx,
            ScreenAudioSink::Test(Arc::clone(&stuck_sink)),
            LatestVideoPtsUs::new(),
            Duration::from_millis(40),
        );
        let entered = stuck_sink.entered_capture.notified();
        stuck_tx
            .send(test_audio_frame(1))
            .await
            .expect("stuck test frame should enqueue");
        entered.await;

        let exit = tokio::time::timeout(Duration::from_secs(1), stuck_handle.shutdown())
            .await
            .expect("abort-and-join shutdown must complete promptly");
        assert_eq!(exit, ScreenAudioPumpExit::Cancelled);
        assert!(stuck_sink.cancelled_in_flight.load(Ordering::SeqCst));
        assert!(!stuck_sink.in_flight.load(Ordering::SeqCst));
    }

    enum AudioFaultScenario {
        PumpCaptureFailure,
        WorkerFaultAndClose,
    }

    async fn assert_audio_fault_preserves_video(scenario: AudioFaultScenario) {
        let request = screen_share_request(60);
        let capture_id = request.capture_id();
        let (session_id, stream, sink, video_timestamp_us, expect_worker_stop_command) =
            match scenario {
                AudioFaultScenario::PumpCaptureFailure => (
                    "audio-pump-fault",
                    "tungstn-screen-share-1",
                    TestScreenAudioSink::failing_on(
                        1,
                        LiveKitScreenAudioError::Capture("injected capture failure".into()),
                    ),
                    16_666,
                    true,
                ),
                AudioFaultScenario::WorkerFaultAndClose => (
                    "audio-worker-overflow",
                    "tungstn-screen-share-2",
                    TestScreenAudioSink::with_delay(Duration::from_millis(1)),
                    33_333,
                    false,
                ),
            };
        let runtime = ScreenShareRuntimeSnapshot::new(
            ScreenShareCaptureBackend::MacScreenCaptureKit,
            ScreenShareMemoryPath::NativeSurface,
            VideoCodecImplementationId::new("videotoolbox").expect("valid implementation"),
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
            request.max_resolution(),
            request.max_fps(),
        )
        .expect("valid runtime snapshot");
        let (media, _event_tx, screen_share_log) =
            MediaSessionHandle::spawn_connected_screen_share_test(session_id);
        let video_source = LiveKitEncodedVideoSource::new(request.max_resolution());
        media
            .publish_screen_share(
                video_source.clone(),
                request.codec(),
                request.target_bitrate_bps(),
                request.max_fps(),
                stream.to_owned(),
            )
            .await
            .expect("video published");
        media
            .update_screen_share_runtime(Some(runtime.clone()))
            .await
            .expect("runtime updated");
        media
            .publish_screen_share_audio(LiveKitScreenAudioSource::new(), stream.to_owned())
            .await
            .expect("audio published");

        let (worker, worker_controller) =
            VideoWorkerClient::for_screen_share_test(capture_id, true);
        let (video_tx, mut video_rx) = encoded_frame_channel(8).expect("video channel");
        let (audio_tx, audio_rx) = mpsc::channel(20);
        let latest_video_pts = LatestVideoPtsUs::new();
        let mut screen_audio = Some(ScreenAudioPumpHandle::spawn_with_sink(
            audio_rx,
            ScreenAudioSink::Test(sink),
            latest_video_pts.clone(),
            Duration::from_secs(1),
        ));
        let (preview_tx, mut preview_rx) = broadcast::channel(8);
        let (_preview_enabled_tx, mut preview_enabled_rx) =
            watch::channel(PreviewControlState::default());
        let (_native_preview_active_tx, mut native_preview_active_rx) = watch::channel(false);
        let cancellation = CancellationToken::new();
        let pump_cancellation = cancellation.clone();
        let pump_media = media.clone();
        let pump_worker = worker.clone();
        let pump_video_pts = latest_video_pts.clone();
        let mut publisher = ActiveVideoPublisher::new(request, video_source);
        let pump_task = tokio::spawn(async move {
            ScreenSharePump {
                media: &pump_media,
                worker: &pump_worker,
                frames: &mut video_rx,
                publisher: &mut publisher,
                screen_audio: &mut screen_audio,
                latest_video_pts: &pump_video_pts,
                preview_tx: &preview_tx,
                preview_enabled: &mut preview_enabled_rx,
                native_preview_active: &mut native_preview_active_rx,
                cancellation: &pump_cancellation,
            }
            .run()
            .await
        });

        match scenario {
            AudioFaultScenario::PumpCaptureFailure => {
                audio_tx
                    .try_send(test_audio_frame(1))
                    .expect("audio frame enqueued");
            }
            AudioFaultScenario::WorkerFaultAndClose => {
                worker_controller
                    .report_screen_audio_fault(WorkerFaultCode::ScreenAudioCaptureFailed);
                drop(audio_tx);
                assert_eq!(worker_snapshot_error(&worker.snapshot()), None);
            }
        }

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let events = screen_share_log.lock().expect("log").clone();
                if events.contains(&TestScreenShareEvent::AudioUnpublished) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("audio fault must unpublish ScreenshareAudio promptly");

        assert!(!pump_task.is_finished());
        assert_eq!(media.snapshot().screen_share(), Some(&runtime));
        assert_eq!(
            *screen_share_log.lock().expect("log"),
            vec![
                TestScreenShareEvent::VideoPublished,
                TestScreenShareEvent::AudioPublished,
                TestScreenShareEvent::AudioUnpublished,
            ]
        );
        if expect_worker_stop_command {
            assert_eq!(
                worker_controller.stop_screen_audio_calls(),
                vec![capture_id]
            );
        }

        let _ = video_tx.try_send(test_video_frame(video_timestamp_us));
        let forwarded = tokio::time::timeout(Duration::from_secs(1), preview_rx.recv())
            .await
            .expect("video frame must continue flowing after audio fault")
            .expect("preview channel open");
        assert_eq!(forwarded.timestamp().as_micros(), video_timestamp_us);
        assert_eq!(latest_video_pts.load(), video_timestamp_us);

        cancellation.cancel();
        assert_eq!(
            pump_task.await.expect("pump task joined"),
            Err(NativeScreenShareError::Cancelled)
        );
        media.shutdown().await.expect("media shutdown");
    }

    #[tokio::test]
    async fn screen_audio_fault_and_overflow_keep_video_pump_alive_and_unpublish_audio_only() {
        assert_audio_fault_preserves_video(AudioFaultScenario::PumpCaptureFailure).await;
        assert_audio_fault_preserves_video(AudioFaultScenario::WorkerFaultAndClose).await;
    }

    #[test]
    fn av_offset_telemetry_tracks_signed_offsets_and_rate_limits_reports() {
        let mut telemetry = AvOffsetTelemetry::new(AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES);

        for index in 1..AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES {
            let audio_ts_us = 1_000_000 + index * 10_000;
            // Alternate positive (+25 ms) and negative (-15 ms) offsets inside the 5 s window.
            let video_pts_us = if index % 2 == 0 {
                audio_ts_us + 25_000
            } else {
                audio_ts_us - 15_000
            };
            assert_eq!(telemetry.observe(video_pts_us, audio_ts_us), None);
        }

        let final_audio_ts = 1_000_000 + AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES * 10_000;
        let final_video_pts = final_audio_ts + 12_500;
        let first_report = telemetry
            .observe(final_video_pts, final_audio_ts)
            .expect("500th audio frame must emit telemetry report");
        assert_eq!(
            first_report,
            AvOffsetReport {
                audio_frames: AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES,
                sampled_pairs: AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES,
                last_video_pts_us: final_video_pts,
                last_audio_ts_us: final_audio_ts,
                last_offset_us: 12_500,
                min_offset_us: -15_000,
                max_offset_us: 25_000,
                non_monotonic_audio_timestamps: 0,
            }
        );
        assert!((first_report.last_offset_ms() - 12.5).abs() < f64::EPSILON);

        // Next window resets min/max/sampled_pairs and emits again only after another full interval.
        for offset in 1..AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES {
            let audio_ts_us = final_audio_ts + offset * 10_000;
            assert_eq!(telemetry.observe(audio_ts_us - 8_250, audio_ts_us), None);
        }
        let second_audio_ts = final_audio_ts + AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES * 10_000;
        let second_report = telemetry
            .observe(second_audio_ts - 8_250, second_audio_ts)
            .expect("second interval boundary must emit telemetry report");
        assert_eq!(
            second_report.audio_frames,
            AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES * 2
        );
        assert_eq!(
            second_report.sampled_pairs,
            AV_OFFSET_TELEMETRY_LOG_INTERVAL_FRAMES
        );
        assert_eq!(second_report.last_offset_us, -8_250);
        assert_eq!(second_report.min_offset_us, -8_250);
        assert_eq!(second_report.max_offset_us, -8_250);
        assert!((second_report.last_offset_ms() + 8.25).abs() < f64::EPSILON);
    }

    #[test]
    fn av_offset_telemetry_ignores_uninitialized_zero_timestamps_and_detects_non_monotonic_audio() {
        let mut telemetry = AvOffsetTelemetry::new(4);

        // Uninitialized zero video PTS or zero audio timestamps never emit a bogus report.
        assert_eq!(telemetry.observe(0, 10_000), None);
        assert_eq!(telemetry.observe(0, 20_000), None);
        assert_eq!(telemetry.observe(50_000, 0), None);
        assert_eq!(telemetry.observe(0, 0), None);

        // Mix uninitialized video PTS, valid pairs, duplicate timestamp, and backward jump.
        assert_eq!(telemetry.observe(0, 30_000), None);
        assert_eq!(telemetry.observe(45_000, 40_000), None); // +5_000 us
        assert_eq!(telemetry.observe(35_000, 40_000), None); // -5_000 us, duplicate ts
        let report = telemetry
            .observe(30_000, 35_000) // -5_000 us, backward jump
            .expect("window with valid pairs must emit report");
        assert_eq!(
            report,
            AvOffsetReport {
                audio_frames: 8,
                sampled_pairs: 3,
                last_video_pts_us: 30_000,
                last_audio_ts_us: 35_000,
                last_offset_us: -5_000,
                min_offset_us: -5_000,
                max_offset_us: 5_000,
                non_monotonic_audio_timestamps: 2,
            }
        );
    }

    #[test]
    fn initial_silence_observer_flags_startup_zeros_once_and_disarms_on_signal() {
        let silent = [0_i16; 960];
        let mut audible = [0_i16; 960];
        audible[42] = 1;

        let mut silent_observer = InitialSilenceObserver::new(3);
        assert!(!silent_observer.observe(&silent));
        assert!(!silent_observer.observe(&silent));
        assert!(silent_observer.observe(&silent));
        assert!(!silent_observer.observe(&silent));

        let mut audible_observer = InitialSilenceObserver::new(3);
        assert!(!audible_observer.observe(&silent));
        assert!(!audible_observer.observe(&audible));
        assert!(!audible_observer.observe(&silent));
        assert!(!audible_observer.observe(&silent));
        assert!(!audible_observer.observe(&silent));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_runtime_and_audio_target_gates_enforce_14_2_policy() {
        let request = screen_share_request(60);
        let rate = PublisherRateState::initial(request);
        let metrics = CaptureMetrics::new(
            CaptureMemoryPath::IoSurface,
            request.max_resolution(),
            60_000,
            120,
            0,
            CapturePipelineMetrics::default(),
        );
        let encoder = CaptureEncoderInfo::new(
            "videotoolbox",
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
        )
        .expect("valid encoder info");
        let snapshot = super::screen_share_runtime(
            request,
            request.max_resolution(),
            Some(metrics),
            Some(&encoder),
            0,
            rate,
        )
        .expect("runtime snapshot")
        .expect("macos runtime metadata present");
        assert_eq!(
            snapshot.backend(),
            ScreenShareCaptureBackend::MacScreenCaptureKit
        );
        assert_eq!(snapshot.memory_path(), ScreenShareMemoryPath::NativeSurface);

        let controller = NativeScreenShareController::new();
        let system_id = ScreenAudioSourceId::new("macos:system").expect("valid system ID");
        let app_id =
            ScreenAudioSourceId::new("macos:app:18353:1734271234567890").expect("valid app ID");
        let stale_id = ScreenAudioSourceId::new("macos:app:99999:1").expect("valid stale ID");

        // Video-only start works without an audio inventory; selecting a source before discovery
        // fails with `ScreenAudioSourceExpired` (proving macOS native screen audio is enabled).
        assert_eq!(controller.resolve_audio_target(None).await, Ok(None));
        assert_eq!(
            controller.resolve_audio_target(Some(&system_id)).await,
            Err(NativeScreenShareError::ScreenAudioSourceExpired)
        );

        // macOS 12.3-14.1 fail-closed policy: single unavailable SystemOutput candidate, no targets.
        let unsupported_candidate = ScreenAudioCandidate::new(
            system_id.clone(),
            ScreenAudioSourceKind::SystemOutput,
            "System audio (excluding Tungstn)",
        )
        .expect("valid candidate")
        .unavailable("Source audio requires macOS 14.2 or later.");
        let bogus_target = WorkerScreenAudioTarget::new(
            system_id.clone(),
            r#"{"v":1,"m":"sys","own":74927,"ost":1734271000111222,"pkg":false}"#,
            "System audio (excluding Tungstn)",
        )
        .expect("valid wire target");
        assert_eq!(
            WorkerScreenAudioInventory::new(
                1,
                vec![unsupported_candidate.clone()],
                vec![bogus_target],
            ),
            Err(WorkerContractError::UnmatchedScreenAudioTarget)
        );

        let unsupported_inventory =
            WorkerScreenAudioInventory::new(1, vec![unsupported_candidate], Vec::new())
                .expect("valid macOS < 14.2 fail-closed inventory");
        *controller.audio_inventory.lock().await = Some(unsupported_inventory);
        assert_eq!(
            controller.resolve_audio_target(Some(&system_id)).await,
            Err(NativeScreenShareError::ScreenAudioSourceExpired)
        );
        assert_eq!(controller.resolve_audio_target(None).await, Ok(None));

        // macOS 14.2+ policy: available SystemOutput and Application candidates resolve cleanly.
        let system_candidate = ScreenAudioCandidate::new(
            system_id.clone(),
            ScreenAudioSourceKind::SystemOutput,
            "System audio (excluding Tungstn)",
        )
        .expect("valid system candidate");
        let app_candidate = ScreenAudioCandidate::new(
            app_id.clone(),
            ScreenAudioSourceKind::Application,
            "Discord",
        )
        .expect("valid app candidate");
        let system_target = WorkerScreenAudioTarget::new(
            system_id.clone(),
            r#"{"v":1,"m":"sys","own":74927,"ost":1734271000111222,"root":4092,"rst":1734270999000111,"pkg":false}"#,
            "System audio (excluding Tungstn)",
        )
        .expect("valid system target");
        let app_target = WorkerScreenAudioTarget::new(
            app_id.clone(),
            r#"{"v":1,"m":"app","pid":18353,"st":1734271234567890,"bid":"com.hnc.Discord","own":74927,"ost":1734271000111222}"#,
            "Discord",
        )
        .expect("valid app target");
        let supported_inventory = WorkerScreenAudioInventory::new(
            2,
            vec![system_candidate, app_candidate],
            vec![system_target.clone(), app_target.clone()],
        )
        .expect("valid macOS 14.2+ inventory");
        *controller.audio_inventory.lock().await = Some(supported_inventory);

        assert_eq!(
            controller.resolve_audio_target(Some(&system_id)).await,
            Ok(Some(system_target))
        );
        assert_eq!(
            controller.resolve_audio_target(Some(&app_id)).await,
            Ok(Some(app_target))
        );
        assert_eq!(
            controller.resolve_audio_target(Some(&stale_id)).await,
            Err(NativeScreenShareError::ScreenAudioSourceExpired)
        );
    }

    #[tokio::test]
    async fn screen_share_pump_propagates_mid_stream_resolution_updates_to_runtime_and_preview() {
        let request = screen_share_request(60);
        let capture_id = request.capture_id();
        let initial_res = VideoResolution::new(1280, 720).expect("initial resolution");
        let resized_res = VideoResolution::new(1600, 900).expect("resized resolution");
        let (media, _event_tx, _screen_share_log) =
            MediaSessionHandle::spawn_connected_screen_share_test("resize-runtime-test");
        let video_source = LiveKitEncodedVideoSource::new(initial_res);
        media
            .publish_screen_share(
                video_source.clone(),
                request.codec(),
                request.target_bitrate_bps(),
                request.max_fps(),
                "tungstn-screen-share-resize".to_owned(),
            )
            .await
            .expect("video published");

        let (worker, worker_controller) =
            VideoWorkerClient::for_screen_share_test(capture_id, false);
        let (video_tx, mut video_rx) = encoded_frame_channel(8).expect("video channel");
        let latest_video_pts = LatestVideoPtsUs::new();
        let mut screen_audio = None;
        let (preview_tx, mut preview_rx) = broadcast::channel(8);
        let (_preview_enabled_tx, mut preview_enabled_rx) =
            watch::channel(PreviewControlState::default());
        let (_native_preview_active_tx, mut native_preview_active_rx) = watch::channel(false);
        let cancellation = CancellationToken::new();
        let pump_cancellation = cancellation.clone();
        let pump_media = media.clone();
        let pump_worker = worker.clone();
        let pump_video_pts = latest_video_pts.clone();
        let mut publisher = ActiveVideoPublisher::new(request, video_source);
        let pump_task = tokio::spawn(async move {
            ScreenSharePump {
                media: &pump_media,
                worker: &pump_worker,
                frames: &mut video_rx,
                publisher: &mut publisher,
                screen_audio: &mut screen_audio,
                latest_video_pts: &pump_video_pts,
                preview_tx: &preview_tx,
                preview_enabled: &mut preview_enabled_rx,
                native_preview_active: &mut native_preview_active_rx,
                cancellation: &pump_cancellation,
            }
            .run()
            .await
        });

        let encoder = CaptureEncoderInfo::new(
            "videotoolbox",
            VideoCodec::H264,
            VideoAccelerationKind::Hardware,
        )
        .expect("encoder");
        let resized_metrics = CaptureMetrics::new(
            CaptureMemoryPath::IoSurface,
            resized_res,
            60_000,
            42,
            0,
            CapturePipelineMetrics::default(),
        );
        worker_controller.report_capture_metrics(encoder, resized_metrics);

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if media
                    .snapshot()
                    .screen_share()
                    .is_some_and(|runtime| runtime.resolution() == resized_res)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("screen-share runtime snapshot must update to resized resolution");

        let resized_frame = EncodedAccessUnit::new(
            VideoCodec::H264,
            vec![0x00, 0x00, 0x00, 0x01, 0x65].into(),
            MediaTimestamp::from_micros(50_000),
            EncodedFrameType::Key,
            resized_res,
            CodecConfigEpoch::new(1),
        )
        .expect("resized keyframe");
        let _ = video_tx.try_send(resized_frame);
        let forwarded = tokio::time::timeout(Duration::from_secs(1), preview_rx.recv())
            .await
            .expect("resized frame forwarded to preview")
            .expect("preview open");
        assert_eq!(forwarded.resolution(), resized_res);
        assert_eq!(forwarded.codec_config_epoch(), CodecConfigEpoch::new(1));

        cancellation.cancel();
        assert_eq!(
            pump_task.await.expect("pump joined"),
            Err(NativeScreenShareError::Cancelled)
        );
        media.shutdown().await.expect("media shutdown");
    }

    #[test]
    fn rate_adaptation_filter_masks_brief_drop_blips_and_forwards_persisted_drops() {
        let t0 = Instant::now();
        let mut filter = RateAdaptationFilter::new(50_000_000, 60_000, t0);

        // Stale-probe blip: 40% drop arrives, lasts 25 ms, then recovers before 50 ms -> masked.
        let t1 = t0 + Duration::from_secs(2);
        assert_eq!(filter.step(Some((30_000_000, 60_000)), t1), None);
        assert_eq!(filter.step(None, t1 + Duration::from_millis(25)), None);
        assert_eq!(
            filter.step(Some((50_000_000, 60_000)), t1 + Duration::from_millis(40)),
            None
        );
        assert_eq!(filter.step(None, t1 + Duration::from_millis(100)), None);

        // Real congestion drop (>= 10%): persists 50 ms across None polls -> forwarded.
        let t2 = t1 + Duration::from_secs(1);
        assert_eq!(filter.step(Some((40_000_000, 60_000)), t2), None);
        assert_eq!(filter.step(None, t2 + Duration::from_millis(25)), None);
        assert_eq!(
            filter.step(None, t2 + Duration::from_millis(50)),
            Some((40_000_000, 60_000))
        );
        assert_eq!(filter.applied_bitrate_bps, 40_000_000);
    }

    #[test]
    fn rate_adaptation_filter_enforces_drop_and_increase_cooldowns_and_ceiling_flush() {
        let t0 = Instant::now();
        let mut filter = RateAdaptationFilter::new(50_000_000, 60_000, t0);

        // Medium drop (5%..10% or >= 250 kbps): 100 ms cooldown from last_forwarded_at.
        assert_eq!(
            filter.step(Some((46_500_000, 60_000)), t0 + Duration::from_millis(50)),
            None
        );
        assert_eq!(filter.step(None, t0 + Duration::from_millis(75)), None);
        assert_eq!(
            filter.step(None, t0 + Duration::from_millis(100)),
            Some((46_500_000, 60_000))
        );

        // Large drop to 20 Mbps (persisted 50 ms).
        let t_drop = t0 + Duration::from_millis(125);
        assert_eq!(filter.step(Some((20_000_000, 60_000)), t_drop), None);
        assert_eq!(
            filter.step(None, t_drop + Duration::from_millis(50)),
            Some((20_000_000, 60_000))
        );
        let t_at_20m = t_drop + Duration::from_millis(50);

        // >= 20% increase: 75 ms fast-path cooldown.
        assert_eq!(
            filter.step(
                Some((30_000_000, 60_000)),
                t_at_20m + Duration::from_millis(50)
            ),
            None
        );
        assert_eq!(
            filter.step(None, t_at_20m + Duration::from_millis(75)),
            Some((30_000_000, 60_000))
        );
        let t_at_30m = t_at_20m + Duration::from_millis(75);

        // 5%..20% increase (or >= 500 kbps): 200 ms cooldown.
        assert_eq!(
            filter.step(
                Some((33_000_000, 60_000)),
                t_at_30m + Duration::from_millis(100)
            ),
            None
        );
        assert_eq!(
            filter.step(None, t_at_30m + Duration::from_millis(175)),
            None
        );
        assert_eq!(
            filter.step(None, t_at_30m + Duration::from_millis(200)),
            Some((33_000_000, 60_000))
        );

        // Ceiling flush: target == configured_max with small delta (< 5% and < 500 kbps)
        // flushes within 250 ms instead of stalling in micro-jitter suppression.
        let t_near_max = t_at_30m + Duration::from_secs(1);
        assert_eq!(
            filter.step(Some((49_700_000, 60_000)), t_near_max),
            Some((49_700_000, 60_000))
        );
        assert_eq!(
            filter.step(
                Some((50_000_000, 60_000)),
                t_near_max + Duration::from_millis(100)
            ),
            None
        );
        assert_eq!(
            filter.step(None, t_near_max + Duration::from_millis(225)),
            None
        );
        assert_eq!(
            filter.step(None, t_near_max + Duration::from_millis(250)),
            Some((50_000_000, 60_000))
        );
    }

    #[test]
    fn rate_adaptation_filter_suppresses_micro_jitter_and_forwards_fps_immediately() {
        let t0 = Instant::now();
        let mut filter = RateAdaptationFilter::new(10_000_000, 60_000, t0);

        // < 2% drift (< 250 kbps drop) stays suppressed even past 1000 ms.
        let t1 = t0 + Duration::from_secs(2);
        assert_eq!(filter.step(Some((9_900_000, 60_000)), t1), None);
        assert_eq!(filter.step(None, t1 + Duration::from_millis(1_500)), None);

        // Return to applied clears the jitter timer.
        assert_eq!(
            filter.step(
                Some((10_000_000, 60_000)),
                t1 + Duration::from_millis(1_600)
            ),
            None
        );

        // 2%..5% drift (< 250 kbps drop, e.g. -220 kbps = -2.2% at 10 Mbps):
        // suppressed for 1000 ms, then flushed once at 1000 ms.
        let t2 = t1 + Duration::from_secs(2);
        assert_eq!(filter.step(Some((9_780_000, 60_000)), t2), None);
        assert_eq!(filter.step(None, t2 + Duration::from_millis(975)), None);
        assert_eq!(
            filter.step(None, t2 + Duration::from_millis(1_000)),
            Some((9_780_000, 60_000))
        );
        assert_eq!(filter.step(None, t2 + Duration::from_millis(1_025)), None);

        // FPS change forwards immediately with zero cooldown wait.
        let t3 = t2 + Duration::from_millis(1_010);
        assert_eq!(
            filter.step(Some((9_780_000, 30_000)), t3),
            Some((9_780_000, 30_000))
        );
    }

    #[test]
    fn keyframe_coalescer_forwards_first_request_and_defers_trailing_edge_within_400ms() {
        let t0 = Instant::now();
        let mut coalescer = KeyframeCoalescer::new();

        // Idle polls with no request do nothing.
        assert!(!coalescer.take_due(t0, false));

        // First request forwards immediately on the leading edge.
        assert!(coalescer.take_due(t0, true));
        assert!(!coalescer.take_due(t0 + Duration::from_millis(25), false));

        // Request at t = 100 ms (e.g. late subscriber join) is suppressed during cooldown
        // and recorded as pending; additional requests within 400 ms coalesce into it.
        assert!(!coalescer.take_due(t0 + Duration::from_millis(100), true));
        assert!(!coalescer.take_due(t0 + Duration::from_millis(200), true));
        assert!(!coalescer.take_due(t0 + Duration::from_millis(399), false));

        // At t = 400 ms the single coalesced trailing-edge request flushes automatically
        // even with no new incoming force_keyframe signal.
        let t1 = t0 + Duration::from_millis(400);
        assert!(coalescer.take_due(t1, false));
        // Subsequent idle polls do not refire.
        assert!(!coalescer.take_due(t1 + Duration::from_millis(25), false));
        assert!(!coalescer.take_due(t1 + Duration::from_millis(500), false));

        // A new request after cooldown has elapsed forwards immediately again.
        let t2 = t1 + Duration::from_millis(500);
        assert!(coalescer.take_due(t2, true));
        assert!(!coalescer.take_due(t2 + Duration::from_millis(100), true));
        assert!(coalescer.take_due(t2 + Duration::from_millis(400), false));
    }

    #[test]
    fn preview_keyframe_guard_first_resume_immediate_and_five_rapid_toggles_capped() {
        let t0 = Instant::now();
        let mut guard = PreviewKeyframeGuard::new();
        let mut coalescer = KeyframeCoalescer::new();

        // First resume fires immediately on the leading edge.
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 1,
            },
            false,
        );
        assert!(guard.take_due(t0, false, &mut coalescer));
        assert!(!guard.take_due(t0 + Duration::from_millis(25), false, &mut coalescer));

        // 5 rapid toggles (off/on cycles across 200 ms): max 1 immediate (already fired) + 1 at 3 s.
        let mut forwarded_during_burst = 0_u32;
        for step in 2..=6_u64 {
            let off_t = t0 + Duration::from_millis((step - 1) * 40);
            guard.on_preview_state(
                PreviewControlState {
                    enabled: false,
                    keyframe_request_seq: step - 1,
                },
                false,
            );
            assert!(!guard.take_due(off_t, false, &mut coalescer));

            let on_t = off_t + Duration::from_millis(20);
            guard.on_preview_state(
                PreviewControlState {
                    enabled: true,
                    keyframe_request_seq: step,
                },
                false,
            );
            if guard.take_due(on_t, false, &mut coalescer) {
                forwarded_during_burst += 1;
            }
        }
        assert_eq!(forwarded_during_burst, 0);

        // No firing before the full 3 s minimum interval elapses.
        assert!(!guard.take_due(
            t0 + PREVIEW_KEYFRAME_MIN_INTERVAL - Duration::from_millis(1),
            false,
            &mut coalescer,
        ));
        // Exactly 1 trailing-edge keyframe fires at t0 + 3 s.
        assert!(guard.take_due(t0 + PREVIEW_KEYFRAME_MIN_INTERVAL, false, &mut coalescer,));
        // Subsequent ticks do not refire.
        assert!(!guard.take_due(
            t0 + PREVIEW_KEYFRAME_MIN_INTERVAL + Duration::from_secs(5),
            false,
            &mut coalescer,
        ));
    }

    #[test]
    fn preview_keyframe_guard_disable_and_natural_idr_cancel_pending() {
        let t0 = Instant::now();
        let mut guard = PreviewKeyframeGuard::new();
        let mut coalescer = KeyframeCoalescer::new();

        // Trigger initial immediate keyframe so subsequent requests wait for the 3 s interval.
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 1,
            },
            false,
        );
        assert!(guard.take_due(t0, false, &mut coalescer));

        // Scenario A: disable cancels pending request.
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 2,
            },
            false,
        );
        assert!(!guard.take_due(t0 + Duration::from_millis(500), false, &mut coalescer));
        guard.on_preview_state(
            PreviewControlState {
                enabled: false,
                keyframe_request_seq: 2,
            },
            false,
        );
        assert!(!guard.take_due(
            t0 + PREVIEW_KEYFRAME_MIN_INTERVAL + Duration::from_secs(1),
            false,
            &mut coalescer,
        ));

        // Scenario B: natural / remote-PLI IDR arriving while enabled cancels pending request.
        let t1 = t0 + Duration::from_secs(10);
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 3,
            },
            false,
        );
        assert!(guard.take_due(t1, false, &mut coalescer));

        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 4,
            },
            false,
        );
        assert!(!guard.take_due(t1 + Duration::from_millis(500), false, &mut coalescer));
        // Delta frames do not cancel pending; Key frame while enabled does.
        guard.on_encoded_frame(EncodedFrameType::Delta);
        guard.on_encoded_frame(EncodedFrameType::Key);
        assert!(!guard.take_due(
            t1 + PREVIEW_KEYFRAME_MIN_INTERVAL + Duration::from_secs(1),
            false,
            &mut coalescer,
        ));
    }

    #[test]
    fn preview_keyframe_guard_shares_400ms_coalescer_with_remote_pli() {
        let t0 = Instant::now();
        let mut guard = PreviewKeyframeGuard::new();
        let mut coalescer = KeyframeCoalescer::new();

        // Remote PLI fires at t0 -> global 400 ms coalescer blocks preview until t0 + 400 ms.
        assert!(coalescer.take_due(t0, true));
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 1,
            },
            false,
        );
        assert!(!guard.take_due(t0 + Duration::from_millis(100), false, &mut coalescer));
        assert!(!guard.take_due(
            t0 + KEYFRAME_COALESCE_INTERVAL - Duration::from_millis(1),
            false,
            &mut coalescer,
        ));
        // At t0 + 400 ms preview fires and updates the shared coalescer timestamp.
        let t_preview = t0 + KEYFRAME_COALESCE_INTERVAL;
        assert!(guard.take_due(t_preview, false, &mut coalescer));

        // A remote PLI arriving 100 ms after preview's IDR is coalesced until t_preview + 400 ms.
        assert!(!coalescer.take_due(t_preview + Duration::from_millis(100), true));
        assert!(coalescer.take_due(t_preview + KEYFRAME_COALESCE_INTERVAL, false));

        // Verify disabling preview while deferred behind remote PLI's 400 ms cooldown does NOT
        // poison `coalescer.pending` into firing a spurious IDR after 400 ms.
        let t2 = t0 + Duration::from_secs(10);
        assert!(coalescer.take_due(t2, true));
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 2,
            },
            false,
        );
        assert!(!guard.take_due(t2 + Duration::from_millis(100), false, &mut coalescer));
        guard.on_preview_state(
            PreviewControlState {
                enabled: false,
                keyframe_request_seq: 2,
            },
            false,
        );
        assert!(!coalescer.take_due(t2 + KEYFRAME_COALESCE_INTERVAL, false));
        assert!(!guard.take_due(t2 + KEYFRAME_COALESCE_INTERVAL, false, &mut coalescer));
    }

    #[test]
    fn preview_keyframe_guard_emits_zero_idrs_when_native_preview_active_and_arms_on_fallback() {
        let t0 = Instant::now();
        let mut guard = PreviewKeyframeGuard::new();
        let mut coalescer = KeyframeCoalescer::new();

        // Native preview active: toggling preview repeatedly emits 0 encoder IDRs.
        for seq in 1..=5_u64 {
            let t = t0 + Duration::from_secs(seq * 4);
            guard.on_preview_state(
                PreviewControlState {
                    enabled: true,
                    keyframe_request_seq: seq,
                },
                true,
            );
            assert!(!guard.take_due(t, true, &mut coalescer));
            guard.on_preview_state(
                PreviewControlState {
                    enabled: false,
                    keyframe_request_seq: seq,
                },
                true,
            );
            assert!(!guard.take_due(t + Duration::from_millis(50), true, &mut coalescer));
        }

        // Falling back while disabled emits 0 IDRs.
        let t_fallback_disabled = t0 + Duration::from_secs(30);
        guard.on_native_preview_active_changed(false);
        assert!(!guard.take_due(t_fallback_disabled, false, &mut coalescer));

        // Re-activate native preview, enable preview, then drop native preview (true -> false):
        // must immediately arm and emit 1 coalesced keyframe for Tier 2 encoded fallback!
        let t_fallback_enabled = t0 + Duration::from_secs(35);
        guard.on_native_preview_active_changed(true);
        guard.on_preview_state(
            PreviewControlState {
                enabled: true,
                keyframe_request_seq: 6,
            },
            true,
        );
        assert!(!guard.take_due(t_fallback_enabled, true, &mut coalescer));
        guard.on_native_preview_active_changed(false);
        assert!(guard.take_due(t_fallback_enabled, false, &mut coalescer));
        assert!(!guard.take_due(
            t_fallback_enabled + Duration::from_millis(25),
            false,
            &mut coalescer,
        ));
        // A redundant false -> false notification must NOT re-arm a keyframe request.
        guard.on_native_preview_active_changed(false);
        assert!(!guard.take_due(
            t_fallback_enabled + PREVIEW_KEYFRAME_MIN_INTERVAL + Duration::from_secs(1),
            false,
            &mut coalescer,
        ));
    }
}

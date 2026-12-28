//! Stable room-process supervision for one expendable native video-worker generation.
//!
//! This module owns process, heartbeat, and bounded encoded-access-unit transport. Worker failure
//! is projected as video state and never returned through the room actor's control flow.

use std::{
    path::{Path, PathBuf},
    pin::Pin,
    process::Stdio,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use thiserror::Error;
use tokio::{
    io::AsyncWrite,
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
    time::{Instant, timeout, timeout_at},
};
use tokio_util::{
    codec::{FramedRead, FramedWrite},
    sync::CancellationToken,
};
use tungstn_media::{
    EncodedFrameReceiver, EncodedFrameSender, FrameEnqueueOutcome, encoded_frame_channel,
};
use tungstn_media_worker_protocol::{
    CaptureEncoderInfo, CaptureId, CaptureMetrics, CaptureStatus, RoomCommand, RoomCommandEnvelope,
    RoomWorkerCodec, ScreenAudioCaptureStatus, ScreenShareRequest, WorkerEvent, WorkerFaultCode,
    WorkerGeneration, WorkerMediaCapabilities, WorkerScreenAudioInventory, WorkerScreenAudioTarget,
    WorkerWireError,
};

const COMMAND_CAPACITY: usize = 16;
const MAX_ENCODED_QUEUE_CAPACITY: usize = 64;
const SCREEN_AUDIO_QUEUE_CAPACITY: usize = 20;
const SCREEN_AUDIO_STANDING_BACKLOG_THRESHOLD: usize = 5;
const SCREEN_AUDIO_STANDING_BACKLOG_DURATION: Duration = Duration::from_secs(1);
const SCREEN_AUDIO_STANDING_BACKLOG_WARN_INTERVAL: Duration = Duration::from_secs(5);
const MAX_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
const MAX_STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
const MISSED_HEARTBEATS_BEFORE_FAILURE: u32 = 3;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const SCREEN_AUDIO_OPERATION_TIMEOUT: Duration = Duration::from_secs(10);
const MEDIA_CAPABILITY_OPERATION_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub struct ScreenAudioFrame {
    sequence: u64,
    capture_timestamp_us: u64,
    samples: Box<[i16]>,
}

impl ScreenAudioFrame {
    #[cfg(test)]
    pub(super) fn for_test(sequence: u64, samples: Box<[i16]>) -> Self {
        Self {
            sequence,
            capture_timestamp_us: sequence.saturating_mul(10_000),
            samples,
        }
    }

    pub const fn sequence(&self) -> u64 {
        self.sequence
    }

    pub const fn capture_timestamp_us(&self) -> u64 {
        self.capture_timestamp_us
    }

    pub fn samples(&self) -> &[i16] {
        &self.samples
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct StandingBacklogAlert {
    depth: usize,
    duration: Duration,
}

#[derive(Debug, Default)]
struct ScreenAudioBacklogTracker {
    backlog_started_at: Option<Instant>,
    last_warned_at: Option<Instant>,
}

impl ScreenAudioBacklogTracker {
    fn reset(&mut self) {
        self.backlog_started_at = None;
        self.last_warned_at = None;
    }

    fn observe(&mut self, depth: usize, now: Instant) -> Option<StandingBacklogAlert> {
        if depth <= SCREEN_AUDIO_STANDING_BACKLOG_THRESHOLD {
            self.reset();
            return None;
        }
        let started_at = *self.backlog_started_at.get_or_insert(now);
        let duration = now.saturating_duration_since(started_at);
        if duration <= SCREEN_AUDIO_STANDING_BACKLOG_DURATION {
            return None;
        }
        let should_warn = self.last_warned_at.is_none_or(|last| {
            now.saturating_duration_since(last) >= SCREEN_AUDIO_STANDING_BACKLOG_WARN_INTERVAL
        });
        if should_warn {
            self.last_warned_at = Some(now);
            Some(StandingBacklogAlert { depth, duration })
        } else {
            None
        }
    }
}

struct ScreenAudioSupervisorState {
    tx: Option<mpsc::Sender<ScreenAudioFrame>>,
    backlog: ScreenAudioBacklogTracker,
}

impl ScreenAudioSupervisorState {
    fn new(tx: mpsc::Sender<ScreenAudioFrame>) -> Self {
        Self {
            tx: Some(tx),
            backlog: ScreenAudioBacklogTracker::default(),
        }
    }

    fn halt(&mut self) {
        self.tx = None;
        self.backlog.reset();
    }
}

pub type ScreenAudioFrameReceiver = mpsc::Receiver<ScreenAudioFrame>;

#[derive(Clone, Debug)]
pub struct VideoWorkerLaunchConfig {
    executable: PathBuf,
    generation: WorkerGeneration,
    heartbeat_interval: Duration,
    startup_timeout: Duration,
    encoded_queue_capacity: usize,
}

impl VideoWorkerLaunchConfig {
    pub fn new(
        executable: PathBuf,
        generation: WorkerGeneration,
        heartbeat_interval: Duration,
        startup_timeout: Duration,
        encoded_queue_capacity: usize,
    ) -> Result<Self, VideoWorkerConfigError> {
        if executable.as_os_str().is_empty() {
            return Err(VideoWorkerConfigError::EmptyExecutable);
        }
        let heartbeat_millis = heartbeat_interval.as_millis();
        if heartbeat_millis == 0
            || heartbeat_interval > MAX_HEARTBEAT_INTERVAL
            || heartbeat_millis > u128::from(u32::MAX)
        {
            return Err(VideoWorkerConfigError::InvalidHeartbeatInterval);
        }
        if startup_timeout.is_zero() || startup_timeout > MAX_STARTUP_TIMEOUT {
            return Err(VideoWorkerConfigError::InvalidStartupTimeout);
        }
        if !(1..=MAX_ENCODED_QUEUE_CAPACITY).contains(&encoded_queue_capacity) {
            return Err(VideoWorkerConfigError::InvalidEncodedQueueCapacity(
                encoded_queue_capacity,
            ));
        }
        Ok(Self {
            executable,
            generation,
            heartbeat_interval,
            startup_timeout,
            encoded_queue_capacity,
        })
    }

    pub fn executable(&self) -> &Path {
        &self.executable
    }

    pub const fn generation(&self) -> WorkerGeneration {
        self.generation
    }

    pub const fn heartbeat_interval(&self) -> Duration {
        self.heartbeat_interval
    }

    pub const fn startup_timeout(&self) -> Duration {
        self.startup_timeout
    }

    pub const fn encoded_queue_capacity(&self) -> usize {
        self.encoded_queue_capacity
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoWorkerLifecycle {
    Starting,
    Idle,
    Selecting,
    StartingCapture,
    Capturing,
    StoppingCapture,
    SourceEnded,
    Stopping,
    Stopped,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoWorkerFailure {
    SpawnFailed,
    HandshakeFailed,
    ProtocolViolation,
    HeartbeatTimeout,
    PeerExited,
    TransportFailed,
    ShutdownTimeout,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VideoWorkerSnapshot {
    generation: WorkerGeneration,
    lifecycle: VideoWorkerLifecycle,
    process_id: Option<u32>,
    active_capture: Option<CaptureId>,
    last_fault: Option<WorkerFaultCode>,
    failure: Option<VideoWorkerFailure>,
    dropped_encoded_access_units: u64,
    capture_metrics: Option<CaptureMetrics>,
    capture_encoder: Option<CaptureEncoderInfo>,
    screen_audio_inventory: Option<WorkerScreenAudioInventory>,
    screen_audio_status: Option<(CaptureId, ScreenAudioCaptureStatus)>,
    screen_audio_fault: Option<WorkerFaultCode>,
    pending_media_capability_probe: Option<u64>,
    media_capabilities: Option<(u64, WorkerMediaCapabilities)>,
}

impl VideoWorkerSnapshot {
    fn starting(generation: WorkerGeneration) -> Self {
        Self {
            generation,
            lifecycle: VideoWorkerLifecycle::Starting,
            process_id: None,
            active_capture: None,
            last_fault: None,
            failure: None,
            dropped_encoded_access_units: 0,
            capture_metrics: None,
            capture_encoder: None,
            screen_audio_inventory: None,
            screen_audio_status: None,
            screen_audio_fault: None,
            pending_media_capability_probe: None,
            media_capabilities: None,
        }
    }

    pub const fn generation(&self) -> WorkerGeneration {
        self.generation
    }

    pub const fn lifecycle(&self) -> VideoWorkerLifecycle {
        self.lifecycle
    }

    pub const fn process_id(&self) -> Option<u32> {
        self.process_id
    }

    pub const fn active_capture(&self) -> Option<CaptureId> {
        self.active_capture
    }

    pub const fn last_fault(&self) -> Option<WorkerFaultCode> {
        self.last_fault
    }

    pub const fn failure(&self) -> Option<VideoWorkerFailure> {
        self.failure
    }

    pub const fn dropped_encoded_access_units(&self) -> u64 {
        self.dropped_encoded_access_units
    }

    pub const fn capture_metrics(&self) -> Option<CaptureMetrics> {
        self.capture_metrics
    }

    pub fn capture_encoder(&self) -> Option<&CaptureEncoderInfo> {
        self.capture_encoder.as_ref()
    }

    pub fn screen_audio_inventory(&self) -> Option<&WorkerScreenAudioInventory> {
        self.screen_audio_inventory.as_ref()
    }

    pub const fn screen_audio_status(&self) -> Option<(CaptureId, ScreenAudioCaptureStatus)> {
        self.screen_audio_status
    }

    pub const fn screen_audio_fault(&self) -> Option<WorkerFaultCode> {
        self.screen_audio_fault
    }

    pub const fn media_capabilities(&self) -> Option<(u64, WorkerMediaCapabilities)> {
        self.media_capabilities
    }
}

#[derive(Clone, Debug)]
pub struct VideoWorkerClient {
    inner: Arc<VideoWorkerClientInner>,
}

#[derive(Debug)]
struct VideoWorkerClientInner {
    generation: WorkerGeneration,
    command_tx: mpsc::Sender<SupervisorCommand>,
    snapshot_rx: watch::Receiver<VideoWorkerSnapshot>,
    cancellation: CancellationToken,
    shutdown_gate: tokio::sync::Mutex<()>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl Drop for VideoWorkerClientInner {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

impl VideoWorkerClient {
    pub async fn spawn(
        config: VideoWorkerLaunchConfig,
    ) -> Result<(Self, EncodedFrameReceiver, ScreenAudioFrameReceiver), VideoWorkerStartError> {
        #[cfg(target_os = "windows")]
        {
            Self::spawn_with_windows_preview(config, None).await
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self::spawn_inner(config).await
        }
    }

    #[cfg(target_os = "windows")]
    pub(super) async fn spawn_with_windows_preview(
        config: VideoWorkerLaunchConfig,
        preview: Option<super::local_preview_windows::WindowsPreviewBootstrap>,
    ) -> Result<(Self, EncodedFrameReceiver, ScreenAudioFrameReceiver), VideoWorkerStartError> {
        Self::spawn_inner(config, preview).await
    }

    async fn spawn_inner(
        config: VideoWorkerLaunchConfig,
        #[cfg(target_os = "windows")] preview: Option<
            super::local_preview_windows::WindowsPreviewBootstrap,
        >,
    ) -> Result<(Self, EncodedFrameReceiver, ScreenAudioFrameReceiver), VideoWorkerStartError> {
        let generation = config.generation();
        let (frame_tx, frame_rx) = encoded_frame_channel(config.encoded_queue_capacity())
            .map_err(|_| VideoWorkerStartError::InvalidConfiguration)?;
        let (command_tx, command_rx) = mpsc::channel(COMMAND_CAPACITY);
        let (screen_audio_tx, screen_audio_rx) = mpsc::channel(SCREEN_AUDIO_QUEUE_CAPACITY);
        let (snapshot_tx, snapshot_rx) = watch::channel(VideoWorkerSnapshot::starting(generation));
        let (ready_tx, ready_rx) = oneshot::channel();
        let cancellation = CancellationToken::new();
        let actor_cancellation = cancellation.clone();
        let task = tokio::spawn(run_supervisor(
            config,
            #[cfg(target_os = "windows")]
            preview,
            command_rx,
            actor_cancellation,
            frame_tx,
            screen_audio_tx,
            snapshot_tx,
            ready_tx,
        ));
        let client = Self {
            inner: Arc::new(VideoWorkerClientInner {
                generation,
                command_tx,
                snapshot_rx,
                cancellation,
                shutdown_gate: tokio::sync::Mutex::new(()),
                task: Mutex::new(Some(task)),
            }),
        };

        match ready_rx.await {
            Ok(Ok(())) => Ok((client, frame_rx, screen_audio_rx)),
            Ok(Err(error)) => {
                client.await_task().await;
                Err(error)
            }
            Err(_) => {
                client.await_task().await;
                Err(VideoWorkerStartError::SupervisorStopped)
            }
        }
    }

    pub fn generation(&self) -> WorkerGeneration {
        self.inner.generation
    }

    pub fn snapshot(&self) -> VideoWorkerSnapshot {
        self.inner.snapshot_rx.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<VideoWorkerSnapshot> {
        self.inner.snapshot_rx.clone()
    }

    pub async fn start_screen_share(
        &self,
        request: ScreenShareRequest,
    ) -> Result<(), VideoWorkerCommandError> {
        self.request(|reply| SupervisorCommand::StartScreenShare { request, reply })
            .await
    }

    pub async fn stop_screen_share(
        &self,
        capture_id: CaptureId,
    ) -> Result<(), VideoWorkerCommandError> {
        self.request(|reply| SupervisorCommand::StopScreenShare { capture_id, reply })
            .await
    }

    pub async fn request_keyframe(
        &self,
        capture_id: CaptureId,
    ) -> Result<(), VideoWorkerCommandError> {
        self.request(|reply| SupervisorCommand::RequestKeyframe { capture_id, reply })
            .await
    }

    pub async fn set_rate(
        &self,
        capture_id: CaptureId,
        target_bitrate_bps: u64,
        target_framerate_millihertz: u32,
    ) -> Result<(), VideoWorkerCommandError> {
        RoomCommand::set_rate(capture_id, target_bitrate_bps, target_framerate_millihertz)
            .map_err(|_| VideoWorkerCommandError::InvalidControl)?;
        self.request(|reply| SupervisorCommand::SetRate {
            capture_id,
            target_bitrate_bps,
            target_framerate_millihertz,
            reply,
        })
        .await
    }

    pub async fn discover_screen_audio(
        &self,
        inventory_generation: u64,
    ) -> Result<WorkerScreenAudioInventory, VideoWorkerCommandError> {
        if inventory_generation == 0 {
            return Err(VideoWorkerCommandError::InvalidControl);
        }
        let mut snapshot_rx = self.subscribe();
        self.request(|reply| SupervisorCommand::DiscoverScreenAudio {
            inventory_generation,
            reply,
        })
        .await?;
        timeout(SCREEN_AUDIO_OPERATION_TIMEOUT, async {
            loop {
                let snapshot = snapshot_rx.borrow_and_update().clone();
                if let Some(inventory) = snapshot.screen_audio_inventory()
                    && inventory.generation() == inventory_generation
                {
                    return Ok(inventory.clone());
                }
                if let Some(code) = snapshot.screen_audio_fault().or(snapshot.last_fault()) {
                    return Err(VideoWorkerCommandError::WorkerFault(code));
                }
                if snapshot.failure().is_some()
                    || matches!(
                        snapshot.lifecycle(),
                        VideoWorkerLifecycle::Failed
                            | VideoWorkerLifecycle::Stopped
                            | VideoWorkerLifecycle::Stopping
                    )
                {
                    return Err(VideoWorkerCommandError::Unavailable);
                }
                snapshot_rx
                    .changed()
                    .await
                    .map_err(|_| VideoWorkerCommandError::Unavailable)?;
            }
        })
        .await
        .map_err(|_| VideoWorkerCommandError::OperationTimedOut)?
    }

    pub async fn probe_media_capabilities(
        &self,
        probe_generation: u64,
    ) -> Result<WorkerMediaCapabilities, VideoWorkerCommandError> {
        if probe_generation == 0 {
            return Err(VideoWorkerCommandError::InvalidControl);
        }
        let mut snapshot_rx = self.subscribe();
        self.request(|reply| SupervisorCommand::ProbeMediaCapabilities {
            probe_generation,
            reply,
        })
        .await?;
        timeout(MEDIA_CAPABILITY_OPERATION_TIMEOUT, async {
            loop {
                let snapshot = snapshot_rx.borrow_and_update().clone();
                if let Some((generation, capabilities)) = snapshot.media_capabilities()
                    && generation == probe_generation
                {
                    return Ok(capabilities);
                }
                if let Some(code) = snapshot.last_fault() {
                    return Err(VideoWorkerCommandError::WorkerFault(code));
                }
                if snapshot.failure().is_some()
                    || matches!(
                        snapshot.lifecycle(),
                        VideoWorkerLifecycle::Failed
                            | VideoWorkerLifecycle::Stopped
                            | VideoWorkerLifecycle::Stopping
                    )
                {
                    return Err(VideoWorkerCommandError::Unavailable);
                }
                snapshot_rx
                    .changed()
                    .await
                    .map_err(|_| VideoWorkerCommandError::Unavailable)?;
            }
        })
        .await
        .map_err(|_| VideoWorkerCommandError::OperationTimedOut)?
    }

    pub async fn start_screen_audio(
        &self,
        capture_id: CaptureId,
        target: WorkerScreenAudioTarget,
    ) -> Result<(), VideoWorkerCommandError> {
        let mut snapshot_rx = self.subscribe();
        self.request(|reply| SupervisorCommand::StartScreenAudio {
            capture_id,
            target,
            reply,
        })
        .await?;
        timeout(SCREEN_AUDIO_OPERATION_TIMEOUT, async {
            loop {
                let snapshot = snapshot_rx.borrow_and_update().clone();
                if snapshot.screen_audio_status()
                    == Some((capture_id, ScreenAudioCaptureStatus::Capturing))
                {
                    return Ok(());
                }
                if let Some(code) = snapshot.screen_audio_fault().or(snapshot.last_fault()) {
                    return Err(VideoWorkerCommandError::WorkerFault(code));
                }
                if snapshot.failure().is_some() || snapshot.active_capture() != Some(capture_id) {
                    return Err(VideoWorkerCommandError::Unavailable);
                }
                snapshot_rx
                    .changed()
                    .await
                    .map_err(|_| VideoWorkerCommandError::Unavailable)?;
            }
        })
        .await
        .map_err(|_| VideoWorkerCommandError::OperationTimedOut)?
    }

    pub async fn stop_screen_audio(
        &self,
        capture_id: CaptureId,
    ) -> Result<(), VideoWorkerCommandError> {
        self.request(|reply| SupervisorCommand::StopScreenAudio { capture_id, reply })
            .await
    }

    pub async fn shutdown(&self) -> Result<(), VideoWorkerCommandError> {
        let _shutdown_guard = self.inner.shutdown_gate.lock().await;
        if self.snapshot().lifecycle() == VideoWorkerLifecycle::Stopped {
            self.await_task().await;
            return Ok(());
        }
        let result = self
            .request(|reply| SupervisorCommand::Shutdown { reply })
            .await;
        self.await_task().await;
        result
    }

    async fn request(
        &self,
        build: impl FnOnce(oneshot::Sender<Result<(), VideoWorkerCommandError>>) -> SupervisorCommand,
    ) -> Result<(), VideoWorkerCommandError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.inner
            .command_tx
            .send(build(reply_tx))
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable)?;
        reply_rx
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable)?
    }

    async fn await_task(&self) {
        let task = self.inner.task.lock().take();
        if let Some(task) = task {
            let _ = task.await;
        }
    }

    #[cfg(test)]
    pub(super) fn for_screen_share_test(
        capture_id: CaptureId,
        audio_active: bool,
    ) -> (Self, TestVideoWorkerController) {
        let generation = WorkerGeneration::INITIAL;
        let mut initial = VideoWorkerSnapshot::starting(generation);
        initial.lifecycle = VideoWorkerLifecycle::Capturing;
        initial.active_capture = Some(capture_id);
        if audio_active {
            initial.screen_audio_status = Some((capture_id, ScreenAudioCaptureStatus::Capturing));
        }
        let (command_tx, mut command_rx) = mpsc::channel::<SupervisorCommand>(COMMAND_CAPACITY);
        let (snapshot_tx, snapshot_rx) = watch::channel(initial);
        let stop_screen_audio_calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded_stops = Arc::clone(&stop_screen_audio_calls);
        let command_snapshot_tx = snapshot_tx.clone();
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    () = task_cancellation.cancelled() => break,
                    command = command_rx.recv() => {
                        let Some(command) = command else {
                            break;
                        };
                        match command {
                            SupervisorCommand::StopScreenAudio { capture_id, reply } => {
                                recorded_stops
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                                    .push(capture_id);
                                command_snapshot_tx.send_modify(|snapshot| {
                                    snapshot.screen_audio_status = None;
                                });
                                let _ = reply.send(Ok(()));
                            }
                            SupervisorCommand::StartScreenShare { reply, .. }
                            | SupervisorCommand::StopScreenShare { reply, .. }
                            | SupervisorCommand::RequestKeyframe { reply, .. }
                            | SupervisorCommand::SetRate { reply, .. }
                            | SupervisorCommand::DiscoverScreenAudio { reply, .. }
                            | SupervisorCommand::StartScreenAudio { reply, .. }
                            | SupervisorCommand::ProbeMediaCapabilities { reply, .. }
                            | SupervisorCommand::Shutdown { reply } => {
                                let _ = reply.send(Ok(()));
                            }
                        }
                    }
                }
            }
        });
        let client = Self {
            inner: Arc::new(VideoWorkerClientInner {
                generation,
                command_tx,
                snapshot_rx,
                cancellation,
                shutdown_gate: tokio::sync::Mutex::new(()),
                task: Mutex::new(Some(task)),
            }),
        };
        let controller = TestVideoWorkerController {
            snapshot_tx,
            stop_screen_audio_calls,
        };
        (client, controller)
    }
}

#[cfg(test)]
pub(super) struct TestVideoWorkerController {
    snapshot_tx: watch::Sender<VideoWorkerSnapshot>,
    stop_screen_audio_calls: Arc<std::sync::Mutex<Vec<CaptureId>>>,
}

#[cfg(test)]
impl TestVideoWorkerController {
    pub(super) fn report_screen_audio_fault(&self, code: WorkerFaultCode) {
        self.snapshot_tx.send_modify(|snapshot| {
            snapshot.screen_audio_fault = Some(code);
            snapshot.screen_audio_status = None;
        });
    }

    pub(super) fn report_capture_metrics(
        &self,
        encoder: CaptureEncoderInfo,
        metrics: CaptureMetrics,
    ) {
        self.snapshot_tx.send_modify(|snapshot| {
            snapshot.capture_encoder = Some(encoder);
            snapshot.capture_metrics = Some(metrics);
        });
    }

    pub(super) fn stop_screen_audio_calls(&self) -> Vec<CaptureId> {
        self.stop_screen_audio_calls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

enum SupervisorCommand {
    StartScreenShare {
        request: ScreenShareRequest,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    StopScreenShare {
        capture_id: CaptureId,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    RequestKeyframe {
        capture_id: CaptureId,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    SetRate {
        capture_id: CaptureId,
        target_bitrate_bps: u64,
        target_framerate_millihertz: u32,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    DiscoverScreenAudio {
        inventory_generation: u64,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    StartScreenAudio {
        capture_id: CaptureId,
        target: WorkerScreenAudioTarget,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    StopScreenAudio {
        capture_id: CaptureId,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    ProbeMediaCapabilities {
        probe_generation: u64,
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
    Shutdown {
        reply: oneshot::Sender<Result<(), VideoWorkerCommandError>>,
    },
}

#[allow(
    clippy::too_many_arguments,
    reason = "supervisor actor receives explicit process, channel, snapshot, and Windows preview bootstrap owners"
)]
async fn run_supervisor(
    config: VideoWorkerLaunchConfig,
    #[cfg(target_os = "windows")] preview: Option<
        super::local_preview_windows::WindowsPreviewBootstrap,
    >,
    commands: mpsc::Receiver<SupervisorCommand>,
    cancellation: CancellationToken,
    frame_tx: EncodedFrameSender,
    screen_audio_tx: mpsc::Sender<ScreenAudioFrame>,
    snapshot_tx: watch::Sender<VideoWorkerSnapshot>,
    ready_tx: oneshot::Sender<Result<(), VideoWorkerStartError>>,
) {
    let mut screen_audio = ScreenAudioSupervisorState::new(screen_audio_tx);
    let exit = launch_and_run(
        &config,
        #[cfg(target_os = "windows")]
        preview,
        commands,
        cancellation,
        &frame_tx,
        &mut screen_audio,
        &snapshot_tx,
        ready_tx,
    )
    .await;
    snapshot_tx.send_modify(|snapshot| match exit {
        SupervisorExit::Stopped => {
            snapshot.lifecycle = VideoWorkerLifecycle::Stopped;
            snapshot.active_capture = None;
            snapshot.screen_audio_status = None;
            snapshot.pending_media_capability_probe = None;
            snapshot.process_id = None;
        }
        SupervisorExit::Failed(failure) => {
            snapshot.lifecycle = VideoWorkerLifecycle::Failed;
            snapshot.failure = Some(failure);
            snapshot.active_capture = None;
            snapshot.screen_audio_status = None;
            snapshot.pending_media_capability_probe = None;
            snapshot.process_id = None;
        }
    });
}

struct StartedWorker {
    child: Child,
    writer: WorkerWriter,
    reader: WorkerReader,
    #[cfg(target_os = "windows")]
    _job: tungstn_media_presentation_protocol::windows_transport::ProcessJob,
}

async fn start_worker_session(
    config: &VideoWorkerLaunchConfig,
    #[cfg(target_os = "windows")] preview: Option<
        super::local_preview_windows::WindowsPreviewBootstrap,
    >,
    snapshot_tx: &watch::Sender<VideoWorkerSnapshot>,
) -> Result<StartedWorker, VideoWorkerStartError> {
    let (mut child, mut writer, mut reader) = launch_worker(
        config,
        #[cfg(target_os = "windows")]
        preview,
    )
    .await?;
    snapshot_tx.send_modify(|snapshot| snapshot.process_id = child.id());

    #[cfg(target_os = "windows")]
    let _job = match child
        .id()
        .ok_or_else(|| std::io::Error::other("video worker exited"))
        .and_then(tungstn_media_presentation_protocol::windows_transport::ProcessJob::attach_pid)
    {
        Ok(job) => job,
        Err(error) => {
            tracing::warn!(%error, "failed to bind video worker lifetime to its owner");
            kill_and_reap(&mut child).await;
            return Err(VideoWorkerStartError::SpawnFailed);
        }
    };

    if let Err(error) = perform_handshake(config, &mut writer, &mut reader).await {
        kill_and_reap(&mut child).await;
        return Err(error);
    }

    Ok(StartedWorker {
        child,
        writer,
        reader,
        #[cfg(target_os = "windows")]
        _job,
    })
}

#[allow(
    clippy::too_many_arguments,
    reason = "worker lifecycle runner explicitly threads launch config, preview bootstrap, and channel state"
)]
async fn launch_and_run(
    config: &VideoWorkerLaunchConfig,
    #[cfg(target_os = "windows")] preview: Option<
        super::local_preview_windows::WindowsPreviewBootstrap,
    >,
    mut commands: mpsc::Receiver<SupervisorCommand>,
    cancellation: CancellationToken,
    frame_tx: &EncodedFrameSender,
    screen_audio: &mut ScreenAudioSupervisorState,
    snapshot_tx: &watch::Sender<VideoWorkerSnapshot>,
    ready_tx: oneshot::Sender<Result<(), VideoWorkerStartError>>,
) -> SupervisorExit {
    let StartedWorker {
        mut child,
        mut writer,
        mut reader,
        #[cfg(target_os = "windows")]
        _job,
    } = match start_worker_session(
        config,
        #[cfg(target_os = "windows")]
        preview,
        snapshot_tx,
    )
    .await
    {
        Ok(started) => started,
        Err(error) => {
            let failure = error.failure();
            let _ = ready_tx.send(Err(error));
            return SupervisorExit::Failed(failure);
        }
    };
    snapshot_tx.send_modify(|snapshot| snapshot.lifecycle = VideoWorkerLifecycle::Idle);
    if ready_tx.send(Ok(())).is_err() {
        let _ = stop_worker(config.generation(), &mut writer, &mut reader, &mut child).await;
        return SupervisorExit::Stopped;
    }

    let mut heartbeat = tokio::time::interval_at(
        Instant::now() + config.heartbeat_interval(),
        config.heartbeat_interval(),
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_ping = 0_u64;
    let mut last_pong = 0_u64;
    let mut missed_heartbeats = 0_u32;

    loop {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => {
                return stop_or_fail(config.generation(), &mut writer, &mut reader, &mut child).await;
            }
            command = commands.recv() => {
                let Some(command) = command else {
                    return stop_or_fail(config.generation(), &mut writer, &mut reader, &mut child).await;
                };
                if let Some(exit) = handle_supervisor_command(
                    command,
                    config.generation(),
                    &mut writer,
                    &mut reader,
                    &mut child,
                    snapshot_tx,
                ).await {
                    return exit;
                }
            }
            event = reader.next() => {
                let envelope = match event {
                    Some(Ok(envelope)) => envelope,
                    Some(Err(error)) => {
                        tracing::warn!(%error, "video worker protocol read failed");
                        kill_and_reap(&mut child).await;
                        return SupervisorExit::Failed(VideoWorkerFailure::ProtocolViolation);
                    }
                    None => {
                        let _ = child.wait().await;
                        return SupervisorExit::Failed(VideoWorkerFailure::PeerExited);
                    }
                };
                if envelope.generation() != config.generation() {
                    kill_and_reap(&mut child).await;
                    return SupervisorExit::Failed(VideoWorkerFailure::ProtocolViolation);
                }
                if let Err(failure) = handle_worker_event(
                    envelope.into_event(),
                    config.generation(),
                    &mut writer,
                    frame_tx,
                    screen_audio,
                    snapshot_tx,
                    last_ping,
                    &mut last_pong,
                ).await {
                    kill_and_reap(&mut child).await;
                    return SupervisorExit::Failed(failure);
                }
            }
            status = child.wait() => {
                if let Err(error) = status {
                    tracing::warn!(%error, "failed to reap exited video worker");
                }
                return SupervisorExit::Failed(VideoWorkerFailure::PeerExited);
            }
            _ = heartbeat.tick() => {
                if last_pong < last_ping {
                    missed_heartbeats = missed_heartbeats.saturating_add(1);
                    if missed_heartbeats >= MISSED_HEARTBEATS_BEFORE_FAILURE {
                        kill_and_reap(&mut child).await;
                        return SupervisorExit::Failed(VideoWorkerFailure::HeartbeatTimeout);
                    }
                } else {
                    missed_heartbeats = 0;
                }
                last_ping = last_ping.wrapping_add(1);
                if last_ping == 0 {
                    last_ping = 1;
                }
                if send_room_command(
                    &mut writer,
                    config.generation(),
                    RoomCommand::Ping { nonce: last_ping },
                ).await.is_err() {
                    kill_and_reap(&mut child).await;
                    return SupervisorExit::Failed(VideoWorkerFailure::TransportFailed);
                }
            }
        }
    }
}

enum WorkerOutput {
    Child(ChildStdin),
    #[cfg(test)]
    Duplex(tokio::io::DuplexStream),
}

impl AsyncWrite for WorkerOutput {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Child(stdin) => Pin::new(stdin).poll_write(cx, buf),
            #[cfg(test)]
            Self::Duplex(stream) => Pin::new(stream).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Child(stdin) => Pin::new(stdin).poll_flush(cx),
            #[cfg(test)]
            Self::Duplex(stream) => Pin::new(stream).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Child(stdin) => Pin::new(stdin).poll_shutdown(cx),
            #[cfg(test)]
            Self::Duplex(stream) => Pin::new(stream).poll_shutdown(cx),
        }
    }
}

type WorkerWriter = FramedWrite<WorkerOutput, RoomWorkerCodec>;
type WorkerReader = FramedRead<ChildStdout, RoomWorkerCodec>;

#[cfg_attr(
    not(target_os = "windows"),
    allow(
        clippy::unused_async,
        reason = "Windows writes the 24-byte local preview stdin prefix asynchronously before protocol framing starts"
    )
)]
async fn launch_worker(
    config: &VideoWorkerLaunchConfig,
    #[cfg(target_os = "windows")] preview: Option<
        super::local_preview_windows::WindowsPreviewBootstrap,
    >,
) -> Result<(Child, WorkerWriter, WorkerReader), VideoWorkerStartError> {
    let mut command = Command::new(config.executable());
    crate::worker_environment::configure(
        command.as_std_mut(),
        crate::worker_environment::WorkerRole::Capture,
    );
    // The worker speaks framed stdio; it must not create a console during GUI startup.
    #[cfg(target_os = "windows")]
    {
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        if let Some(preview) = preview.as_ref() {
            command.args([
                "--preview-pipe",
                &preview.pipe_path,
                "--preview-owner",
                &preview.owner_pid.to_string(),
            ]);
        }
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            tracing::warn!(%error, "failed to spawn video worker");
            VideoWorkerStartError::SpawnFailed
        })?;
    #[cfg(target_os = "windows")]
    let mut stdin = child
        .stdin
        .take()
        .ok_or(VideoWorkerStartError::MissingProcessPipe)?;
    #[cfg(not(target_os = "windows"))]
    let stdin = child
        .stdin
        .take()
        .ok_or(VideoWorkerStartError::MissingProcessPipe)?;
    let stdout = child
        .stdout
        .take()
        .ok_or(VideoWorkerStartError::MissingProcessPipe)?;

    #[cfg(target_os = "windows")]
    if let Some(preview) = preview {
        if let Some(child_pid) = child.id() {
            let _ = preview.child_pid_tx.send(child_pid);
        }
        use tokio::io::AsyncWriteExt;
        if let Err(error) = stdin.write_all(preview.stdin_prefix.as_ref()).await {
            tracing::warn!(
                %error,
                "failed to write Windows local preview bootstrap prefix to video worker stdin"
            );
            kill_and_reap(&mut child).await;
            return Err(VideoWorkerStartError::HandshakeFailed);
        }
        if let Err(error) = stdin.flush().await {
            tracing::warn!(
                %error,
                "failed to flush Windows local preview bootstrap prefix to video worker stdin"
            );
            kill_and_reap(&mut child).await;
            return Err(VideoWorkerStartError::HandshakeFailed);
        }
    }

    Ok((
        child,
        FramedWrite::new(WorkerOutput::Child(stdin), RoomWorkerCodec),
        FramedRead::new(stdout, RoomWorkerCodec),
    ))
}

async fn perform_handshake(
    config: &VideoWorkerLaunchConfig,
    writer: &mut WorkerWriter,
    reader: &mut WorkerReader,
) -> Result<(), VideoWorkerStartError> {
    let heartbeat_millis = u32::try_from(config.heartbeat_interval().as_millis())
        .map_err(|_| VideoWorkerStartError::InvalidConfiguration)?;
    let hello = RoomCommand::hello(heartbeat_millis)
        .map_err(|_| VideoWorkerStartError::InvalidConfiguration)?;
    send_room_command(writer, config.generation(), hello)
        .await
        .map_err(|_| VideoWorkerStartError::HandshakeFailed)?;

    let envelope = timeout(config.startup_timeout(), reader.next())
        .await
        .map_err(|_| VideoWorkerStartError::HandshakeTimeout)?
        .ok_or(VideoWorkerStartError::PeerExitedDuringHandshake)?
        .map_err(|_| VideoWorkerStartError::HandshakeFailed)?;
    if envelope.generation() != config.generation()
        || !matches!(envelope.event(), WorkerEvent::Ready { .. })
    {
        return Err(VideoWorkerStartError::HandshakeFailed);
    }
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "the actor command boundary makes every mutable process owner explicit"
)]
async fn handle_supervisor_command(
    command: SupervisorCommand,
    generation: WorkerGeneration,
    writer: &mut WorkerWriter,
    reader: &mut WorkerReader,
    child: &mut Child,
    snapshot_tx: &watch::Sender<VideoWorkerSnapshot>,
) -> Option<SupervisorExit> {
    let active_capture = snapshot_tx.borrow().active_capture;
    match command {
        SupervisorCommand::StartScreenShare { request, reply } => {
            if active_capture.is_some() {
                let _ = reply.send(Err(VideoWorkerCommandError::CaptureAlreadyActive));
                return None;
            }
            let result =
                send_room_command(writer, generation, RoomCommand::StartScreenShare(request))
                    .await
                    .map_err(|_| VideoWorkerCommandError::Unavailable);
            if result.is_ok() {
                snapshot_tx.send_modify(|snapshot| {
                    snapshot.lifecycle = VideoWorkerLifecycle::Selecting;
                    snapshot.active_capture = Some(request.capture_id());
                    snapshot.last_fault = None;
                    snapshot.screen_audio_status = None;
                    snapshot.screen_audio_fault = None;
                    snapshot.capture_metrics = None;
                    snapshot.capture_encoder = None;
                });
            }
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::StopScreenShare { capture_id, reply } => {
            let result = validate_active_capture(active_capture, capture_id).map(|()| {
                snapshot_tx.send_modify(|snapshot| {
                    snapshot.lifecycle = VideoWorkerLifecycle::StoppingCapture;
                });
            });
            if let Err(error) = result {
                let _ = reply.send(Err(error));
                return None;
            }
            let result = send_room_command(
                writer,
                generation,
                RoomCommand::StopScreenShare { capture_id },
            )
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::RequestKeyframe { capture_id, reply } => {
            if let Err(error) = validate_active_capture(active_capture, capture_id) {
                let _ = reply.send(Err(error));
                return None;
            }
            let result = send_room_command(
                writer,
                generation,
                RoomCommand::RequestKeyframe { capture_id },
            )
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::SetRate {
            capture_id,
            target_bitrate_bps,
            target_framerate_millihertz,
            reply,
        } => {
            if let Err(error) = validate_active_capture(active_capture, capture_id) {
                let _ = reply.send(Err(error));
                return None;
            }
            let room_command = match RoomCommand::set_rate(
                capture_id,
                target_bitrate_bps,
                target_framerate_millihertz,
            ) {
                Ok(command) => command,
                Err(_) => {
                    let _ = reply.send(Err(VideoWorkerCommandError::InvalidControl));
                    return None;
                }
            };
            let result = send_room_command(writer, generation, room_command)
                .await
                .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::DiscoverScreenAudio {
            inventory_generation,
            reply,
        } => {
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_inventory = None;
                snapshot.last_fault = None;
                snapshot.screen_audio_fault = None;
            });
            let result = send_room_command(
                writer,
                generation,
                RoomCommand::DiscoverScreenAudio {
                    inventory_generation,
                },
            )
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::StartScreenAudio {
            capture_id,
            target,
            reply,
        } => {
            if let Err(error) = validate_active_capture(active_capture, capture_id) {
                let _ = reply.send(Err(error));
                return None;
            }
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_status =
                    Some((capture_id, ScreenAudioCaptureStatus::Starting));
                snapshot.screen_audio_fault = None;
            });
            let result = send_room_command(
                writer,
                generation,
                RoomCommand::StartScreenAudio { capture_id, target },
            )
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::StopScreenAudio { capture_id, reply } => {
            if let Err(error) = validate_active_capture(active_capture, capture_id) {
                let _ = reply.send(Err(error));
                return None;
            }
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_status =
                    Some((capture_id, ScreenAudioCaptureStatus::Stopping));
            });
            let result = send_room_command(
                writer,
                generation,
                RoomCommand::StopScreenAudio { capture_id },
            )
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::ProbeMediaCapabilities {
            probe_generation,
            reply,
        } => {
            snapshot_tx.send_modify(|snapshot| {
                snapshot.pending_media_capability_probe = Some(probe_generation);
                snapshot.media_capabilities = None;
                snapshot.last_fault = None;
            });
            let result = send_room_command(
                writer,
                generation,
                RoomCommand::ProbeMediaCapabilities { probe_generation },
            )
            .await
            .map_err(|_| VideoWorkerCommandError::Unavailable);
            let failed = result.is_err();
            let _ = reply.send(result);
            failed.then_some(SupervisorExit::Failed(VideoWorkerFailure::TransportFailed))
        }
        SupervisorCommand::Shutdown { reply } => {
            snapshot_tx.send_modify(|snapshot| snapshot.lifecycle = VideoWorkerLifecycle::Stopping);
            let stopped = stop_worker(generation, writer, reader, child).await;
            let result = stopped
                .then_some(())
                .ok_or(VideoWorkerCommandError::ShutdownFailed);
            let _ = reply.send(result);
            Some(if stopped {
                SupervisorExit::Stopped
            } else {
                SupervisorExit::Failed(VideoWorkerFailure::ShutdownTimeout)
            })
        }
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "event validation explicitly receives every generation-bound state owner"
)]
async fn handle_worker_event(
    event: WorkerEvent,
    generation: WorkerGeneration,
    writer: &mut WorkerWriter,
    frame_tx: &EncodedFrameSender,
    screen_audio: &mut ScreenAudioSupervisorState,
    snapshot_tx: &watch::Sender<VideoWorkerSnapshot>,
    last_ping: u64,
    last_pong: &mut u64,
) -> Result<(), VideoWorkerFailure> {
    match event {
        WorkerEvent::Ready { .. } | WorkerEvent::Stopped => {
            return Err(VideoWorkerFailure::ProtocolViolation);
        }
        WorkerEvent::CaptureStatus { capture_id, status } => {
            if snapshot_tx.borrow().active_capture != Some(capture_id) {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            snapshot_tx.send_modify(|snapshot| match status {
                CaptureStatus::Selecting => snapshot.lifecycle = VideoWorkerLifecycle::Selecting,
                CaptureStatus::Starting => {
                    snapshot.lifecycle = VideoWorkerLifecycle::StartingCapture;
                }
                CaptureStatus::Capturing => snapshot.lifecycle = VideoWorkerLifecycle::Capturing,
                CaptureStatus::Stopping => {
                    snapshot.lifecycle = VideoWorkerLifecycle::StoppingCapture;
                }
                CaptureStatus::Stopped => {
                    snapshot.lifecycle = VideoWorkerLifecycle::Idle;
                    snapshot.active_capture = None;
                }
                CaptureStatus::SourceEnded => {
                    snapshot.lifecycle = VideoWorkerLifecycle::SourceEnded;
                    snapshot.active_capture = None;
                    snapshot.last_fault = Some(WorkerFaultCode::SourceEnded);
                }
            });
        }
        WorkerEvent::CaptureEncoder {
            capture_id,
            encoder,
        } => {
            if snapshot_tx.borrow().active_capture != Some(capture_id) {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            snapshot_tx.send_modify(|snapshot| snapshot.capture_encoder = Some(encoder));
        }
        WorkerEvent::CaptureMetrics {
            capture_id,
            metrics,
        } => {
            if snapshot_tx.borrow().active_capture != Some(capture_id) {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            snapshot_tx.send_modify(|snapshot| snapshot.capture_metrics = Some(*metrics));
        }
        WorkerEvent::EncodedAccessUnit {
            capture_id,
            access_unit,
        } => {
            if snapshot_tx.borrow().active_capture != Some(capture_id) {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            match frame_tx.try_send(access_unit) {
                FrameEnqueueOutcome::Enqueued | FrameEnqueueOutcome::DroppedAwaitingKeyframe => {}
                FrameEnqueueOutcome::DroppedBackpressure => {
                    snapshot_tx.send_modify(|snapshot| {
                        snapshot.dropped_encoded_access_units =
                            snapshot.dropped_encoded_access_units.saturating_add(1);
                    });
                }
                FrameEnqueueOutcome::Closed => {
                    snapshot_tx.send_modify(|snapshot| {
                        snapshot.lifecycle = VideoWorkerLifecycle::StoppingCapture;
                    });
                    send_room_command(
                        writer,
                        generation,
                        RoomCommand::StopScreenShare { capture_id },
                    )
                    .await
                    .map_err(|_| VideoWorkerFailure::TransportFailed)?;
                }
            }
            if frame_tx.take_keyframe_request() {
                send_room_command(
                    writer,
                    generation,
                    RoomCommand::RequestKeyframe { capture_id },
                )
                .await
                .map_err(|_| VideoWorkerFailure::TransportFailed)?;
            }
        }
        WorkerEvent::ScreenAudioInventory(inventory) => {
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_inventory = Some(inventory);
            });
        }
        WorkerEvent::ScreenAudioStatus { capture_id, status } => {
            let snapshot = snapshot_tx.borrow();
            let active_video_matches = snapshot.active_capture == Some(capture_id);
            let known_audio_matches = snapshot
                .screen_audio_status
                .is_some_and(|(active_id, _)| active_id == capture_id);
            if (!active_video_matches && !known_audio_matches)
                || (!active_video_matches && status != ScreenAudioCaptureStatus::Stopped)
            {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            drop(snapshot);
            if status == ScreenAudioCaptureStatus::Stopped && known_audio_matches {
                screen_audio.halt();
            }
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_status = match status {
                    ScreenAudioCaptureStatus::Stopped => None,
                    ScreenAudioCaptureStatus::Starting
                    | ScreenAudioCaptureStatus::Capturing
                    | ScreenAudioCaptureStatus::Stopping => Some((capture_id, status)),
                };
            });
        }
        WorkerEvent::ScreenAudioFrame {
            capture_id,
            sequence,
            capture_timestamp_us,
            samples,
        } => {
            handle_screen_audio_frame(
                capture_id,
                sequence,
                capture_timestamp_us,
                samples,
                generation,
                writer,
                screen_audio,
                snapshot_tx,
            )
            .await?;
        }
        WorkerEvent::MediaCapabilities {
            probe_generation,
            capabilities,
        } => {
            if snapshot_tx.borrow().pending_media_capability_probe != Some(probe_generation) {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            snapshot_tx.send_modify(|snapshot| {
                snapshot.pending_media_capability_probe = None;
                snapshot.media_capabilities = Some((probe_generation, capabilities));
            });
        }
        WorkerEvent::Pong { nonce } => {
            if nonce == 0 || nonce > last_ping || nonce <= *last_pong {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            *last_pong = nonce;
        }
        WorkerEvent::Fault { capture_id, code } => {
            handle_worker_fault(capture_id, code, screen_audio, snapshot_tx)?;
        }
    }
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "screen-audio frame routing carries sequence, timestamp, and worker supervisor owners"
)]
async fn handle_screen_audio_frame(
    capture_id: CaptureId,
    sequence: u64,
    capture_timestamp_us: u64,
    samples: Box<[i16]>,
    generation: WorkerGeneration,
    writer: &mut WorkerWriter,
    screen_audio: &mut ScreenAudioSupervisorState,
    snapshot_tx: &watch::Sender<VideoWorkerSnapshot>,
) -> Result<(), VideoWorkerFailure> {
    let accept_frame = {
        let snapshot = snapshot_tx.borrow();
        if snapshot.active_capture != Some(capture_id) {
            return Err(VideoWorkerFailure::ProtocolViolation);
        }
        match snapshot.screen_audio_status {
            Some((active_id, ScreenAudioCaptureStatus::Capturing)) if active_id == capture_id => {
                true
            }
            // Trailing in-flight frames emitted before the worker observes `StopScreenAudio` are
            // discarded quietly so stopping audio never triggers a fatal protocol violation.
            Some((active_id, ScreenAudioCaptureStatus::Stopping)) if active_id == capture_id => {
                false
            }
            _ => return Err(VideoWorkerFailure::ProtocolViolation),
        }
    };
    if !accept_frame {
        return Ok(());
    }

    let Some(tx) = screen_audio.tx.as_ref() else {
        return Ok(());
    };
    match tx.try_send(ScreenAudioFrame {
        sequence,
        capture_timestamp_us,
        samples,
    }) {
        Ok(()) => {
            let standing_depth = SCREEN_AUDIO_QUEUE_CAPACITY.saturating_sub(tx.capacity());
            if let Some(alert) = screen_audio.backlog.observe(standing_depth, Instant::now()) {
                tracing::warn!(
                    capture_id = capture_id.get(),
                    standing_depth = alert.depth,
                    queue_capacity = SCREEN_AUDIO_QUEUE_CAPACITY,
                    standing_duration_ms = alert.duration.as_millis(),
                    "screen-audio queue has sustained standing backlog"
                );
            }
            Ok(())
        }
        Err(mpsc::error::TrySendError::Full(_)) => {
            tracing::warn!(
                capture_id = capture_id.get(),
                sequence,
                queue_capacity = SCREEN_AUDIO_QUEUE_CAPACITY,
                "screen-audio queue overflowed; stopping screen audio while preserving active video"
            );
            screen_audio.halt();
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_status =
                    Some((capture_id, ScreenAudioCaptureStatus::Stopping));
                snapshot.screen_audio_fault = Some(WorkerFaultCode::ScreenAudioCaptureFailed);
            });
            send_room_command(
                writer,
                generation,
                RoomCommand::StopScreenAudio { capture_id },
            )
            .await
            .map_err(|_| VideoWorkerFailure::TransportFailed)
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            tracing::warn!(
                capture_id = capture_id.get(),
                sequence,
                "screen-audio consumer closed; stopping screen audio while preserving active video"
            );
            screen_audio.halt();
            snapshot_tx.send_modify(|snapshot| {
                snapshot.screen_audio_status =
                    Some((capture_id, ScreenAudioCaptureStatus::Stopping));
            });
            send_room_command(
                writer,
                generation,
                RoomCommand::StopScreenAudio { capture_id },
            )
            .await
            .map_err(|_| VideoWorkerFailure::TransportFailed)
        }
    }
}

fn handle_worker_fault(
    capture_id: Option<CaptureId>,
    code: WorkerFaultCode,
    screen_audio: &mut ScreenAudioSupervisorState,
    snapshot_tx: &watch::Sender<VideoWorkerSnapshot>,
) -> Result<(), VideoWorkerFailure> {
    if code == WorkerFaultCode::ScreenAudioCaptureFailed {
        let known_audio_matches = if let Some(capture_id) = capture_id {
            let snapshot = snapshot_tx.borrow();
            let active_video_matches = snapshot.active_capture == Some(capture_id);
            let known_audio_matches = snapshot
                .screen_audio_status
                .is_some_and(|(active_id, _)| active_id == capture_id);
            if !active_video_matches && !known_audio_matches {
                return Err(VideoWorkerFailure::ProtocolViolation);
            }
            known_audio_matches
        } else {
            false
        };
        if capture_id.is_some() {
            screen_audio.halt();
        }
        snapshot_tx.send_modify(|snapshot| {
            snapshot.screen_audio_fault = Some(code);
            if let Some(capture_id) = capture_id
                && known_audio_matches
            {
                snapshot.screen_audio_status =
                    Some((capture_id, ScreenAudioCaptureStatus::Stopping));
            }
        });
        return Ok(());
    }

    if let Some(capture_id) = capture_id
        && snapshot_tx.borrow().active_capture != Some(capture_id)
    {
        return Err(VideoWorkerFailure::ProtocolViolation);
    }
    snapshot_tx.send_modify(|snapshot| snapshot.last_fault = Some(code));
    Ok(())
}

fn validate_active_capture(
    active_capture: Option<CaptureId>,
    capture_id: CaptureId,
) -> Result<(), VideoWorkerCommandError> {
    match active_capture {
        Some(active) if active == capture_id => Ok(()),
        Some(_) | None => Err(VideoWorkerCommandError::CaptureIdMismatch),
    }
}

async fn send_room_command(
    writer: &mut WorkerWriter,
    generation: WorkerGeneration,
    command: RoomCommand,
) -> Result<(), WorkerWireError> {
    writer
        .send(RoomCommandEnvelope::new(generation, command))
        .await
}

async fn stop_or_fail(
    generation: WorkerGeneration,
    writer: &mut WorkerWriter,
    reader: &mut WorkerReader,
    child: &mut Child,
) -> SupervisorExit {
    if stop_worker(generation, writer, reader, child).await {
        SupervisorExit::Stopped
    } else {
        SupervisorExit::Failed(VideoWorkerFailure::ShutdownTimeout)
    }
}

async fn stop_worker(
    generation: WorkerGeneration,
    writer: &mut WorkerWriter,
    reader: &mut WorkerReader,
    child: &mut Child,
) -> bool {
    let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
    let graceful = async {
        send_room_command(writer, generation, RoomCommand::Shutdown)
            .await
            .map_err(|_| ())?;
        loop {
            let envelope = reader.next().await.ok_or(())?.map_err(|_| ())?;
            if envelope.generation() != generation {
                return Err(());
            }
            if matches!(envelope.event(), WorkerEvent::Stopped) {
                break;
            }
        }
        let status = child.wait().await.map_err(|_| ())?;
        status.success().then_some(()).ok_or(())
    };
    if matches!(timeout_at(deadline, graceful).await, Ok(Ok(()))) {
        true
    } else {
        kill_and_reap(child).await;
        false
    }
}

async fn kill_and_reap(child: &mut Child) {
    if let Err(error) = child.kill().await
        && error.kind() != std::io::ErrorKind::InvalidInput
    {
        tracing::warn!(%error, "failed to terminate video worker");
    }
    let _ = child.wait().await;
}

enum SupervisorExit {
    Stopped,
    Failed(VideoWorkerFailure),
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum VideoWorkerConfigError {
    #[error("video-worker executable path must not be empty")]
    EmptyExecutable,
    #[error("video-worker heartbeat interval is outside the supported range")]
    InvalidHeartbeatInterval,
    #[error("video-worker startup timeout is outside the supported range")]
    InvalidStartupTimeout,
    #[error("encoded access-unit queue capacity {0} is outside 1..={MAX_ENCODED_QUEUE_CAPACITY}")]
    InvalidEncodedQueueCapacity(usize),
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum VideoWorkerStartError {
    #[error("video-worker launch configuration is invalid")]
    InvalidConfiguration,
    #[error("video-worker process could not be spawned")]
    SpawnFailed,
    #[error("video-worker process did not expose its private pipes")]
    MissingProcessPipe,
    #[error("video-worker handshake timed out")]
    HandshakeTimeout,
    #[error("video-worker exited during handshake")]
    PeerExitedDuringHandshake,
    #[error("video-worker handshake violated the protocol")]
    HandshakeFailed,
    #[error("video-worker supervisor stopped before reporting readiness")]
    SupervisorStopped,
}

impl VideoWorkerStartError {
    const fn failure(self) -> VideoWorkerFailure {
        match self {
            Self::SpawnFailed | Self::MissingProcessPipe => VideoWorkerFailure::SpawnFailed,
            Self::InvalidConfiguration
            | Self::HandshakeTimeout
            | Self::PeerExitedDuringHandshake
            | Self::HandshakeFailed
            | Self::SupervisorStopped => VideoWorkerFailure::HandshakeFailed,
        }
    }
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum VideoWorkerCommandError {
    #[error("video-worker generation is unavailable")]
    Unavailable,
    #[error("a screen capture is already active in this worker generation")]
    CaptureAlreadyActive,
    #[error("screen-capture ID does not match the active worker capture")]
    CaptureIdMismatch,
    #[error("video-worker control values are invalid")]
    InvalidControl,
    #[error("video-worker reported a native media fault: {0:?}")]
    WorkerFault(WorkerFaultCode),
    #[error("video-worker media operation timed out")]
    OperationTimedOut,
    #[error("video-worker did not complete structured shutdown")]
    ShutdownFailed,
}

#[cfg(test)]
mod tests {
    use std::{path::PathBuf, time::Duration};

    use futures_util::StreamExt;
    use tokio::{
        io::duplex,
        sync::{mpsc, watch},
        time::Instant,
    };
    use tokio_util::codec::{FramedRead, FramedWrite};
    use tungstn_media::{
        CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp, VideoCodec,
        VideoResolution, encoded_frame_channel,
    };
    use tungstn_media_worker_protocol::{
        CaptureId, RoomCommand, RoomWorkerCodec, ScreenAudioCaptureStatus, WorkerEvent,
        WorkerFaultCode, WorkerGeneration, WorkerRoomCodec,
    };

    use super::{
        SCREEN_AUDIO_QUEUE_CAPACITY, SCREEN_AUDIO_STANDING_BACKLOG_WARN_INTERVAL,
        ScreenAudioBacklogTracker, ScreenAudioSupervisorState, StandingBacklogAlert,
        VideoWorkerConfigError, VideoWorkerLaunchConfig, VideoWorkerLifecycle, VideoWorkerSnapshot,
        WorkerOutput, handle_worker_event,
    };

    fn test_video_access_unit(timestamp_us: u64) -> EncodedAccessUnit {
        EncodedAccessUnit::new(
            VideoCodec::H264,
            vec![0x00, 0x00, 0x00, 0x01, 0x65].into(),
            MediaTimestamp::from_micros(timestamp_us),
            EncodedFrameType::Key,
            VideoResolution::new(1_280, 720).expect("valid resolution"),
            CodecConfigEpoch::INITIAL,
        )
        .expect("valid test access unit")
    }

    fn test_audio_samples() -> Box<[i16]> {
        vec![0_i16; 960].into_boxed_slice()
    }

    #[test]
    fn launch_configuration_bounds_process_and_queue_resources() {
        let generation = WorkerGeneration::INITIAL;
        assert_eq!(
            VideoWorkerLaunchConfig::new(
                PathBuf::new(),
                generation,
                Duration::from_secs(2),
                Duration::from_secs(10),
                3,
            )
            .expect_err("empty executable must fail"),
            VideoWorkerConfigError::EmptyExecutable
        );
        assert!(
            VideoWorkerLaunchConfig::new(
                PathBuf::from("worker"),
                generation,
                Duration::from_secs(2),
                Duration::from_secs(10),
                3,
            )
            .is_ok()
        );
    }

    #[test]
    fn screen_audio_queue_capacity_remains_twenty_frames() {
        assert_eq!(SCREEN_AUDIO_QUEUE_CAPACITY, 20);
    }

    #[test]
    fn standing_backlog_detector_triggers_after_one_second_and_resets_when_drained() {
        let mut tracker = ScreenAudioBacklogTracker::default();
        let start = Instant::now();

        // Depth at or below 5 frames never triggers even over long intervals.
        assert_eq!(tracker.observe(5, start), None);
        assert_eq!(tracker.observe(5, start + Duration::from_secs(5)), None);

        // Depth > 5 starts the continuous window; must not trigger at <= 1 s.
        let spike_start = start + Duration::from_secs(6);
        assert_eq!(tracker.observe(6, spike_start), None);
        assert_eq!(
            tracker.observe(8, spike_start + Duration::from_millis(500)),
            None
        );
        assert_eq!(
            tracker.observe(7, spike_start + Duration::from_secs(1)),
            None
        );

        // Continuously > 5 for > 1 s triggers an alert reporting current depth and duration.
        let first_alert = tracker.observe(9, spike_start + Duration::from_millis(1_010));
        assert_eq!(
            first_alert,
            Some(StandingBacklogAlert {
                depth: 9,
                duration: Duration::from_millis(1_010),
            })
        );

        // Subsequent 10 ms frames are rate-limited until the warn interval elapses.
        assert_eq!(
            tracker.observe(9, spike_start + Duration::from_millis(1_020)),
            None
        );
        let repeat_time = spike_start
            + Duration::from_millis(1_010)
            + SCREEN_AUDIO_STANDING_BACKLOG_WARN_INTERVAL;
        assert_eq!(
            tracker.observe(10, repeat_time),
            Some(StandingBacklogAlert {
                depth: 10,
                duration: repeat_time.saturating_duration_since(spike_start),
            })
        );

        // Draining back to <= 5 resets the tracker so a later spike needs a full > 1 s window.
        let drained_at = repeat_time + Duration::from_millis(20);
        assert_eq!(tracker.observe(5, drained_at), None);
        let second_spike = drained_at + Duration::from_millis(10);
        assert_eq!(tracker.observe(8, second_spike), None);
        assert_eq!(
            tracker.observe(8, second_spike + Duration::from_secs(1)),
            None
        );
        assert_eq!(
            tracker.observe(8, second_spike + Duration::from_millis(1_050)),
            Some(StandingBacklogAlert {
                depth: 8,
                duration: Duration::from_millis(1_050),
            })
        );
    }

    #[tokio::test]
    async fn screen_audio_queue_overflow_stops_only_audio_and_preserves_video() {
        let generation = WorkerGeneration::INITIAL;
        let capture_id = CaptureId::new(3).expect("non-zero capture ID");
        let (frame_tx, mut frame_rx) = encoded_frame_channel(8).expect("valid video channel");
        let (screen_audio_tx, mut screen_audio_rx) = mpsc::channel(SCREEN_AUDIO_QUEUE_CAPACITY);
        let mut screen_audio = ScreenAudioSupervisorState::new(screen_audio_tx);
        let mut initial = VideoWorkerSnapshot::starting(generation);
        initial.lifecycle = VideoWorkerLifecycle::Capturing;
        initial.active_capture = Some(capture_id);
        initial.screen_audio_status = Some((capture_id, ScreenAudioCaptureStatus::Capturing));
        let (snapshot_tx, snapshot_rx) = watch::channel(initial);
        let (room_writer, worker_reader) = duplex(4_096);
        let mut writer = FramedWrite::new(WorkerOutput::Duplex(room_writer), RoomWorkerCodec);
        let mut worker_commands = FramedRead::new(worker_reader, WorkerRoomCodec);
        let mut last_pong = 0_u64;

        // Fill the bounded 20-frame screen-audio queue without draining it.
        for sequence in 1..=(SCREEN_AUDIO_QUEUE_CAPACITY as u64) {
            handle_worker_event(
                WorkerEvent::ScreenAudioFrame {
                    capture_id,
                    sequence,
                    capture_timestamp_us: sequence * 10_000,
                    samples: test_audio_samples(),
                },
                generation,
                &mut writer,
                &frame_tx,
                &mut screen_audio,
                &snapshot_tx,
                0,
                &mut last_pong,
            )
            .await
            .expect("queued audio frame should succeed");
        }

        // The 21st frame overflows the audio queue: must NOT fail the worker or video.
        handle_worker_event(
            WorkerEvent::ScreenAudioFrame {
                capture_id,
                sequence: (SCREEN_AUDIO_QUEUE_CAPACITY as u64) + 1,
                capture_timestamp_us: ((SCREEN_AUDIO_QUEUE_CAPACITY as u64) + 1) * 10_000,
                samples: test_audio_samples(),
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("screen-audio overflow must not fail the worker");

        let snapshot = snapshot_rx.borrow().clone();
        assert_eq!(snapshot.lifecycle(), VideoWorkerLifecycle::Capturing);
        assert_eq!(snapshot.active_capture(), Some(capture_id));
        assert_eq!(snapshot.last_fault(), None);
        assert_eq!(
            snapshot.screen_audio_fault(),
            Some(WorkerFaultCode::ScreenAudioCaptureFailed)
        );
        assert_eq!(
            snapshot.screen_audio_status(),
            Some((capture_id, ScreenAudioCaptureStatus::Stopping))
        );

        let command = worker_commands
            .next()
            .await
            .expect("worker must receive StopScreenAudio")
            .expect("command should decode");
        assert!(matches!(
            command.command(),
            RoomCommand::StopScreenAudio { capture_id: id } if *id == capture_id
        ));

        // Trailing in-flight audio frames emitted before the worker processes StopScreenAudio
        // must be discarded quietly without protocol errors.
        handle_worker_event(
            WorkerEvent::ScreenAudioFrame {
                capture_id,
                sequence: (SCREEN_AUDIO_QUEUE_CAPACITY as u64) + 2,
                capture_timestamp_us: ((SCREEN_AUDIO_QUEUE_CAPACITY as u64) + 2) * 10_000,
                samples: test_audio_samples(),
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("trailing frame during Stopping must be ignored");

        // Video frames continue flowing uninterrupted.
        handle_worker_event(
            WorkerEvent::EncodedAccessUnit {
                capture_id,
                access_unit: test_video_access_unit(16_666),
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("video frame must continue flowing after audio overflow");
        let video_frame = frame_rx
            .recv()
            .await
            .expect("video frame must be delivered");
        assert_eq!(video_frame.timestamp().as_micros(), 16_666);

        // Worker confirms audio stopped while video stays Capturing.
        handle_worker_event(
            WorkerEvent::ScreenAudioStatus {
                capture_id,
                status: ScreenAudioCaptureStatus::Stopped,
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("audio stop confirmation should succeed");
        assert_eq!(snapshot_rx.borrow().screen_audio_status(), None);
        assert_eq!(snapshot_rx.borrow().active_capture(), Some(capture_id));

        // Draining the buffered audio frames ends cleanly with channel closure.
        for expected_seq in 1..=(SCREEN_AUDIO_QUEUE_CAPACITY as u64) {
            let frame = screen_audio_rx
                .recv()
                .await
                .expect("buffered audio frame should drain");
            assert_eq!(frame.sequence(), expected_seq);
        }
        assert!(screen_audio_rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn screen_audio_fault_does_not_fail_active_video_capture() {
        let generation = WorkerGeneration::INITIAL;
        let capture_id = CaptureId::new(5).expect("non-zero capture ID");
        let (frame_tx, mut frame_rx) = encoded_frame_channel(8).expect("valid video channel");
        let (screen_audio_tx, mut screen_audio_rx) = mpsc::channel(SCREEN_AUDIO_QUEUE_CAPACITY);
        let mut screen_audio = ScreenAudioSupervisorState::new(screen_audio_tx);
        let mut initial = VideoWorkerSnapshot::starting(generation);
        initial.lifecycle = VideoWorkerLifecycle::Capturing;
        initial.active_capture = Some(capture_id);
        initial.screen_audio_status = Some((capture_id, ScreenAudioCaptureStatus::Capturing));
        let (snapshot_tx, snapshot_rx) = watch::channel(initial);
        let (room_writer, _worker_reader) = duplex(4_096);
        let mut writer = FramedWrite::new(WorkerOutput::Duplex(room_writer), RoomWorkerCodec);
        let mut last_pong = 0_u64;

        handle_worker_event(
            WorkerEvent::Fault {
                capture_id: Some(capture_id),
                code: WorkerFaultCode::ScreenAudioCaptureFailed,
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("audio-scoped fault must not fail worker");

        handle_worker_event(
            WorkerEvent::ScreenAudioStatus {
                capture_id,
                status: ScreenAudioCaptureStatus::Stopped,
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("stopped audio status after fault should succeed");

        let snapshot = snapshot_rx.borrow().clone();
        assert_eq!(snapshot.lifecycle(), VideoWorkerLifecycle::Capturing);
        assert_eq!(snapshot.active_capture(), Some(capture_id));
        assert_eq!(snapshot.last_fault(), None);
        assert_eq!(
            snapshot.screen_audio_fault(),
            Some(WorkerFaultCode::ScreenAudioCaptureFailed)
        );
        assert_eq!(snapshot.screen_audio_status(), None);
        assert!(screen_audio_rx.recv().await.is_none());

        // Active video frames continue delivering normally.
        handle_worker_event(
            WorkerEvent::EncodedAccessUnit {
                capture_id,
                access_unit: test_video_access_unit(33_333),
            },
            generation,
            &mut writer,
            &frame_tx,
            &mut screen_audio,
            &snapshot_tx,
            0,
            &mut last_pong,
        )
        .await
        .expect("video must keep running after audio fault");
        let video_frame = frame_rx
            .recv()
            .await
            .expect("video frame must be delivered");
        assert_eq!(video_frame.timestamp().as_micros(), 33_333);
    }
}

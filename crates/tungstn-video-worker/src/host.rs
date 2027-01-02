use std::{sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use thiserror::Error;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::mpsc,
    time::{Instant, timeout_at},
};
use tokio_util::codec::{FramedRead, FramedWrite};
use tungstn_media_worker_protocol::{
    CaptureId, CaptureStatus, MAX_ENCODED_ACCESS_UNIT_BYTES, RoomCommand, ScreenAudioCaptureStatus,
    WorkerEvent, WorkerEventEnvelope, WorkerFaultCode, WorkerGeneration, WorkerRoomCodec,
    WorkerWireError,
};

use crate::capture::{
    CapturePlatform, CaptureTaskCompletion, CaptureTaskEvent, CaptureTaskHandle,
    NativeCapturePlatform, probe_native_media_capabilities,
};
use crate::screen_audio::{self, ScreenAudioTaskEvent, ScreenAudioTaskHandle};

const CAPTURE_EVENT_CAPACITY: usize = 16;
const SCREEN_AUDIO_EVENT_CAPACITY: usize = 20;
const HEARTBEAT_MISSES_BEFORE_EXIT: u32 = 3;
const CAPTURE_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg_attr(
    all(target_os = "windows", not(test)),
    expect(
        dead_code,
        reason = "used by cross-platform unit tests and non-Windows entrypoints"
    )
)]
pub(crate) async fn run<R, W>(reader: R, writer: W) -> Result<(), WorkerHostError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    run_with_platform(reader, writer, Arc::new(NativeCapturePlatform::default())).await
}

#[cfg(target_os = "windows")]
pub(crate) async fn run_with_local_preview<R, W>(
    reader: R,
    writer: W,
    local_preview: Option<tungstn_video_windows::WindowsLocalPreviewChannel>,
) -> Result<(), WorkerHostError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    run_with_platform(
        reader,
        writer,
        Arc::new(NativeCapturePlatform::with_local_preview(local_preview)),
    )
    .await
}

async fn run_with_platform<R, W>(
    reader: R,
    writer: W,
    platform: Arc<dyn CapturePlatform>,
) -> Result<(), WorkerHostError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut commands = FramedRead::new(reader, WorkerRoomCodec);
    let mut events = FramedWrite::new(writer, WorkerRoomCodec);
    let hello = commands
        .next()
        .await
        .ok_or(WorkerHostError::PeerClosedBeforeHandshake)??;
    let generation = hello.generation();
    let heartbeat_interval = match hello.into_command() {
        RoomCommand::Hello {
            heartbeat_interval_ms,
        } => Duration::from_millis(u64::from(heartbeat_interval_ms)),
        _ => return Err(WorkerHostError::ExpectedHello),
    };
    send_event(
        &mut events,
        generation,
        WorkerEvent::Ready {
            max_encoded_access_unit_bytes: MAX_ENCODED_ACCESS_UNIT_BYTES as u32,
        },
    )
    .await?;

    let heartbeat_timeout = heartbeat_interval * HEARTBEAT_MISSES_BEFORE_EXIT;
    let mut heartbeat_deadline = Instant::now() + heartbeat_timeout;
    let (capture_event_tx, mut capture_event_rx) = mpsc::channel(CAPTURE_EVENT_CAPACITY);
    let (screen_audio_event_tx, mut screen_audio_event_rx) =
        mpsc::channel(SCREEN_AUDIO_EVENT_CAPACITY);
    let mut active_capture: Option<CaptureTaskHandle> = None;
    let mut active_screen_audio: Option<ScreenAudioTaskHandle> = None;

    loop {
        tokio::select! {
            command = commands.next() => {
                let Some(command) = command else {
                    cleanup_screen_audio(
                        &mut active_screen_audio,
                        &mut screen_audio_event_rx,
                    ).await;
                    cleanup_capture(&mut active_capture, &mut capture_event_rx).await;
                    return Ok(());
                };
                let command = command?;
                if command.generation() != generation {
                    cleanup_screen_audio(
                        &mut active_screen_audio,
                        &mut screen_audio_event_rx,
                    ).await;
                    cleanup_capture(&mut active_capture, &mut capture_event_rx).await;
                    return Err(WorkerHostError::GenerationMismatch {
                        expected: generation,
                        received: command.generation(),
                    });
                }
                let command_context = CommandContext {
                    generation,
                    platform: &platform,
                    capture_event_tx: &capture_event_tx,
                    screen_audio_event_tx: &screen_audio_event_tx,
                    active_capture: &mut active_capture,
                    active_screen_audio: &mut active_screen_audio,
                    events: &mut events,
                    heartbeat_deadline: &mut heartbeat_deadline,
                    heartbeat_timeout,
                };
                if handle_command(command.into_command(), command_context).await?
                    == CommandOutcome::Shutdown
                {
                    drain_screen_audio(
                        &mut active_screen_audio,
                        &mut screen_audio_event_rx,
                        &mut events,
                        generation,
                    ).await?;
                    drain_capture(
                        &mut active_capture,
                        &mut active_screen_audio,
                        &mut capture_event_rx,
                        &mut events,
                        generation,
                    ).await?;
                    send_event(&mut events, generation, WorkerEvent::Stopped).await?;
                    return Ok(());
                }
            }
            capture_event = capture_event_rx.recv() => {
                let Some(capture_event) = capture_event else {
                    return Err(WorkerHostError::CaptureEventChannelClosed);
                };
                handle_capture_event(
                    capture_event,
                    &mut active_capture,
                    &mut active_screen_audio,
                    &mut events,
                    generation,
                ).await?;
            }
            screen_audio_event = screen_audio_event_rx.recv() => {
                let Some((capture_id, screen_audio_event)) = screen_audio_event else {
                    return Err(WorkerHostError::ScreenAudioEventChannelClosed);
                };
                handle_screen_audio_event(
                    capture_id,
                    screen_audio_event,
                    &mut active_screen_audio,
                    &mut events,
                    generation,
                ).await?;
            }
            () = tokio::time::sleep_until(heartbeat_deadline) => {
                cleanup_screen_audio(
                    &mut active_screen_audio,
                    &mut screen_audio_event_rx,
                ).await;
                cleanup_capture(&mut active_capture, &mut capture_event_rx).await;
                return Err(WorkerHostError::HeartbeatTimeout);
            }
        }
    }
}

struct CommandContext<'a, W> {
    generation: WorkerGeneration,
    platform: &'a Arc<dyn CapturePlatform>,
    capture_event_tx: &'a mpsc::Sender<CaptureTaskEvent>,
    screen_audio_event_tx: &'a mpsc::Sender<(CaptureId, ScreenAudioTaskEvent)>,
    active_capture: &'a mut Option<CaptureTaskHandle>,
    active_screen_audio: &'a mut Option<ScreenAudioTaskHandle>,
    events: &'a mut FramedWrite<W, WorkerRoomCodec>,
    heartbeat_deadline: &'a mut Instant,
    heartbeat_timeout: Duration,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommandOutcome {
    Continue,
    Shutdown,
}

async fn handle_command<W>(
    command: RoomCommand,
    context: CommandContext<'_, W>,
) -> Result<CommandOutcome, WorkerHostError>
where
    W: AsyncWrite + Unpin,
{
    let CommandContext {
        generation,
        platform,
        capture_event_tx,
        screen_audio_event_tx,
        active_capture,
        active_screen_audio,
        events,
        heartbeat_deadline,
        heartbeat_timeout,
    } = context;
    match command {
        RoomCommand::Hello { .. } => return Err(WorkerHostError::UnexpectedHello),
        RoomCommand::StartScreenShare(request) => {
            if let Some(active) = active_capture.as_ref() {
                send_fault(
                    events,
                    generation,
                    Some(request.capture_id()),
                    WorkerFaultCode::CaptureAlreadyActive,
                )
                .await?;
                tracing::debug!(
                    active_capture_id = active.capture_id().get(),
                    rejected_capture_id = request.capture_id().get(),
                    "rejected overlapping capture request",
                );
            } else {
                *active_capture = Some(CaptureTaskHandle::spawn(
                    platform.clone(),
                    generation,
                    request,
                    capture_event_tx.clone(),
                ));
            }
        }
        RoomCommand::StopScreenShare { capture_id } => {
            if let Some(active) = matching_capture(active_capture, capture_id) {
                if let Some(audio) = matching_screen_audio(active_screen_audio, capture_id) {
                    audio.cancel();
                }
                send_event(
                    events,
                    generation,
                    WorkerEvent::CaptureStatus {
                        capture_id,
                        status: CaptureStatus::Stopping,
                    },
                )
                .await?;
                active.cancel();
            } else {
                send_fault(
                    events,
                    generation,
                    Some(capture_id),
                    WorkerFaultCode::CaptureIdMismatch,
                )
                .await?;
            }
        }
        RoomCommand::RequestKeyframe { capture_id } => {
            let accepted = matching_capture(active_capture, capture_id)
                .is_some_and(CaptureTaskHandle::request_keyframe);
            if !accepted {
                let code = if matching_capture(active_capture, capture_id).is_some() {
                    WorkerFaultCode::EncoderUnavailable
                } else {
                    WorkerFaultCode::CaptureIdMismatch
                };
                send_fault(events, generation, Some(capture_id), code).await?;
            }
        }
        RoomCommand::SetRate {
            capture_id,
            target_bitrate_bps,
            target_framerate_millihertz,
        } => {
            let accepted = matching_capture(active_capture, capture_id).is_some_and(|active| {
                active.set_rate(target_bitrate_bps, target_framerate_millihertz)
            });
            if !accepted {
                let code = if matching_capture(active_capture, capture_id).is_some() {
                    WorkerFaultCode::EncoderUnavailable
                } else {
                    WorkerFaultCode::CaptureIdMismatch
                };
                send_fault(events, generation, Some(capture_id), code).await?;
            }
        }
        RoomCommand::DiscoverScreenAudio {
            inventory_generation,
        } => match screen_audio::discover(inventory_generation).await {
            Ok(inventory) => {
                send_event(
                    events,
                    generation,
                    WorkerEvent::ScreenAudioInventory(inventory),
                )
                .await?;
            }
            Err(error) => {
                tracing::warn!(?error, "screen-audio discovery failed");
                send_fault(
                    events,
                    generation,
                    None,
                    WorkerFaultCode::ScreenAudioCaptureFailed,
                )
                .await?;
            }
        },
        RoomCommand::StartScreenAudio { capture_id, target } => {
            if matching_capture(active_capture, capture_id).is_none()
                || active_screen_audio.is_some()
            {
                send_fault(
                    events,
                    generation,
                    Some(capture_id),
                    WorkerFaultCode::CaptureIdMismatch,
                )
                .await?;
            } else {
                *active_screen_audio = Some(ScreenAudioTaskHandle::spawn(
                    capture_id,
                    target,
                    screen_audio_event_tx.clone(),
                ));
            }
        }
        RoomCommand::StopScreenAudio { capture_id } => {
            let status =
                if let Some(active) = matching_screen_audio(active_screen_audio, capture_id) {
                    active.cancel();
                    ScreenAudioCaptureStatus::Stopping
                } else {
                    ScreenAudioCaptureStatus::Stopped
                };
            send_event(
                events,
                generation,
                WorkerEvent::ScreenAudioStatus { capture_id, status },
            )
            .await?;
        }
        RoomCommand::ProbeMediaCapabilities { probe_generation } => {
            let capabilities = probe_native_media_capabilities().await;
            send_event(
                events,
                generation,
                WorkerEvent::MediaCapabilities {
                    probe_generation,
                    capabilities,
                },
            )
            .await?;
        }
        RoomCommand::Ping { nonce } => {
            *heartbeat_deadline = Instant::now() + heartbeat_timeout;
            send_event(events, generation, WorkerEvent::Pong { nonce }).await?;
        }
        RoomCommand::Shutdown => return Ok(CommandOutcome::Shutdown),
    }
    Ok(CommandOutcome::Continue)
}

fn matching_capture(
    active_capture: &Option<CaptureTaskHandle>,
    capture_id: CaptureId,
) -> Option<&CaptureTaskHandle> {
    active_capture
        .as_ref()
        .filter(|active| active.capture_id() == capture_id)
}

fn matching_screen_audio(
    active_screen_audio: &Option<ScreenAudioTaskHandle>,
    capture_id: CaptureId,
) -> Option<&ScreenAudioTaskHandle> {
    active_screen_audio
        .as_ref()
        .filter(|active| active.capture_id() == capture_id)
}

async fn handle_screen_audio_event<W>(
    capture_id: CaptureId,
    event: ScreenAudioTaskEvent,
    active_screen_audio: &mut Option<ScreenAudioTaskHandle>,
    events: &mut FramedWrite<W, WorkerRoomCodec>,
    generation: WorkerGeneration,
) -> Result<(), WorkerHostError>
where
    W: AsyncWrite + Unpin,
{
    if matching_screen_audio(active_screen_audio, capture_id).is_none() {
        return Ok(());
    }
    match event {
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        ScreenAudioTaskEvent::Status(status) => {
            send_event(
                events,
                generation,
                WorkerEvent::ScreenAudioStatus { capture_id, status },
            )
            .await?;
            if status == ScreenAudioCaptureStatus::Stopped
                && let Some(active) = active_screen_audio.take()
            {
                active.join().await;
            }
        }
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        ScreenAudioTaskEvent::Frame {
            sequence,
            capture_timestamp_us,
            samples,
        } => {
            send_event(
                events,
                generation,
                WorkerEvent::ScreenAudioFrame {
                    capture_id,
                    sequence,
                    capture_timestamp_us,
                    samples,
                },
            )
            .await?;
        }
        ScreenAudioTaskEvent::Fault => {
            if let Some(active) = active_screen_audio.take() {
                active.join().await;
            }
            send_fault(
                events,
                generation,
                Some(capture_id),
                WorkerFaultCode::ScreenAudioCaptureFailed,
            )
            .await?;
            send_event(
                events,
                generation,
                WorkerEvent::ScreenAudioStatus {
                    capture_id,
                    status: ScreenAudioCaptureStatus::Stopped,
                },
            )
            .await?;
        }
    }
    Ok(())
}

async fn handle_capture_event<W>(
    capture_event: CaptureTaskEvent,
    active_capture: &mut Option<CaptureTaskHandle>,
    active_screen_audio: &mut Option<ScreenAudioTaskHandle>,
    events: &mut FramedWrite<W, WorkerRoomCodec>,
    generation: WorkerGeneration,
) -> Result<(), WorkerHostError>
where
    W: AsyncWrite + Unpin,
{
    match capture_event {
        CaptureTaskEvent::Protocol(envelope) => {
            if envelope.generation() != generation {
                return Err(WorkerHostError::InternalGenerationMismatch);
            }
            let terminal_capture = match envelope.event() {
                WorkerEvent::CaptureStatus {
                    capture_id,
                    status: CaptureStatus::Stopped | CaptureStatus::SourceEnded,
                } => Some(*capture_id),
                WorkerEvent::Fault {
                    capture_id: Some(capture_id),
                    ..
                } => Some(*capture_id),
                _ => None,
            };
            if let Some(capture_id) = terminal_capture
                && let Some(audio) = matching_screen_audio(active_screen_audio, capture_id)
            {
                audio.cancel();
            }
            events.send(envelope).await?;
            if terminal_capture
                .is_some_and(|capture_id| matching_capture(active_capture, capture_id).is_some())
            {
                active_capture.take();
            }
        }
        CaptureTaskEvent::Finished {
            capture_id,
            completion,
        } => {
            if matching_capture(active_capture, capture_id).is_none() {
                return Ok(());
            }
            active_capture.take();
            match completion {
                CaptureTaskCompletion::Completed => {}
                CaptureTaskCompletion::Panicked => {
                    send_fault(
                        events,
                        generation,
                        Some(capture_id),
                        tungstn_media_worker_protocol::WorkerFaultCode::Internal,
                    )
                    .await?;
                    return Err(WorkerHostError::CaptureTaskPanicked);
                }
                CaptureTaskCompletion::Aborted => {
                    return Err(WorkerHostError::CaptureTaskAborted);
                }
            }
        }
    }
    Ok(())
}

async fn drain_screen_audio<W>(
    active_screen_audio: &mut Option<ScreenAudioTaskHandle>,
    screen_audio_event_rx: &mut mpsc::Receiver<(CaptureId, ScreenAudioTaskEvent)>,
    events: &mut FramedWrite<W, WorkerRoomCodec>,
    generation: WorkerGeneration,
) -> Result<(), WorkerHostError>
where
    W: AsyncWrite + Unpin,
{
    let Some(active) = active_screen_audio.take() else {
        return Ok(());
    };
    let capture_id = active.capture_id();
    send_event(
        events,
        generation,
        WorkerEvent::ScreenAudioStatus {
            capture_id,
            status: ScreenAudioCaptureStatus::Stopping,
        },
    )
    .await?;
    screen_audio_event_rx.close();
    active.join().await;
    send_event(
        events,
        generation,
        WorkerEvent::ScreenAudioStatus {
            capture_id,
            status: ScreenAudioCaptureStatus::Stopped,
        },
    )
    .await?;
    Ok(())
}

async fn cleanup_screen_audio(
    active_screen_audio: &mut Option<ScreenAudioTaskHandle>,
    screen_audio_event_rx: &mut mpsc::Receiver<(CaptureId, ScreenAudioTaskEvent)>,
) {
    screen_audio_event_rx.close();
    if let Some(active) = active_screen_audio.take() {
        active.join().await;
    }
}

async fn drain_capture<W>(
    active_capture: &mut Option<CaptureTaskHandle>,
    active_screen_audio: &mut Option<ScreenAudioTaskHandle>,
    capture_event_rx: &mut mpsc::Receiver<CaptureTaskEvent>,
    events: &mut FramedWrite<W, WorkerRoomCodec>,
    generation: WorkerGeneration,
) -> Result<(), WorkerHostError>
where
    W: AsyncWrite + Unpin,
{
    let Some(active) = active_capture.as_ref() else {
        return Ok(());
    };
    let capture_id = active.capture_id();
    send_event(
        events,
        generation,
        WorkerEvent::CaptureStatus {
            capture_id,
            status: CaptureStatus::Stopping,
        },
    )
    .await?;
    active.cancel();

    let deadline = Instant::now() + CAPTURE_SHUTDOWN_TIMEOUT;
    loop {
        let next = timeout_at(deadline, capture_event_rx.recv()).await;
        let Some(capture_event) = next.map_err(|_| {
            if let Some(active) = active_capture.as_ref() {
                active.abort();
            }
            WorkerHostError::CaptureShutdownTimeout
        })?
        else {
            return Err(WorkerHostError::CaptureEventChannelClosed);
        };
        let finished = matches!(
            capture_event,
            CaptureTaskEvent::Finished {
                capture_id: finished_id,
                ..
            } if finished_id == capture_id
        );
        handle_capture_event(
            capture_event,
            active_capture,
            active_screen_audio,
            events,
            generation,
        )
        .await?;
        if finished {
            return Ok(());
        }
    }
}

async fn cleanup_capture(
    active_capture: &mut Option<CaptureTaskHandle>,
    capture_event_rx: &mut mpsc::Receiver<CaptureTaskEvent>,
) {
    let Some(active) = active_capture.as_ref() else {
        return;
    };
    let capture_id = active.capture_id();
    active.cancel();
    let deadline = Instant::now() + CAPTURE_SHUTDOWN_TIMEOUT;
    loop {
        match timeout_at(deadline, capture_event_rx.recv()).await {
            Ok(Some(CaptureTaskEvent::Finished {
                capture_id: finished_id,
                ..
            })) if finished_id == capture_id => {
                active_capture.take();
                return;
            }
            Ok(Some(CaptureTaskEvent::Protocol(_)))
            | Ok(Some(CaptureTaskEvent::Finished { .. })) => {}
            Ok(None) => return,
            Err(_) => {
                if let Some(active) = active_capture.take() {
                    active.abort();
                }
                return;
            }
        }
    }
}

async fn send_event<W>(
    events: &mut FramedWrite<W, WorkerRoomCodec>,
    generation: WorkerGeneration,
    event: WorkerEvent,
) -> Result<(), WorkerWireError>
where
    W: AsyncWrite + Unpin,
{
    events
        .send(WorkerEventEnvelope::new(generation, event))
        .await
}

async fn send_fault<W>(
    events: &mut FramedWrite<W, WorkerRoomCodec>,
    generation: WorkerGeneration,
    capture_id: Option<CaptureId>,
    code: tungstn_media_worker_protocol::WorkerFaultCode,
) -> Result<(), WorkerWireError>
where
    W: AsyncWrite + Unpin,
{
    send_event(events, generation, WorkerEvent::Fault { capture_id, code }).await
}

#[derive(Debug, Error)]
pub(crate) enum WorkerHostError {
    #[error(transparent)]
    Wire(#[from] WorkerWireError),
    #[error("room process closed the worker channel before the hello command")]
    PeerClosedBeforeHandshake,
    #[error("the first room-process command was not hello")]
    ExpectedHello,
    #[error("hello may only be sent once per worker process")]
    UnexpectedHello,
    #[error("worker generation mismatch: expected {expected:?}, received {received:?}")]
    GenerationMismatch {
        expected: WorkerGeneration,
        received: WorkerGeneration,
    },
    #[error("an internal capture event used the wrong worker generation")]
    InternalGenerationMismatch,
    #[error("room-process heartbeat timed out")]
    HeartbeatTimeout,
    #[error("capture event channel closed while the worker host was active")]
    CaptureEventChannelClosed,
    #[error("screen-audio event channel closed while the worker host was active")]
    ScreenAudioEventChannelClosed,
    #[error("capture task panicked")]
    CaptureTaskPanicked,
    #[error("capture task was aborted outside structured shutdown")]
    CaptureTaskAborted,
    #[error("capture task did not finish within the structured shutdown deadline")]
    CaptureShutdownTimeout,
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use futures_util::{SinkExt, StreamExt};
    use tokio::{io::duplex, sync::mpsc};
    use tokio_util::codec::{FramedRead, FramedWrite};
    use tokio_util::sync::CancellationToken;
    use tungstn_media::{ScreenAudioSourceId, VideoCodec, VideoResolution};
    use tungstn_media_worker_protocol::{
        CaptureCursorMode, CaptureId, CaptureSourceTypes, CaptureStatus, RoomCommand,
        RoomCommandEnvelope, RoomWorkerCodec, ScreenAudioCaptureStatus, ScreenShareRequest,
        WorkerEvent, WorkerEventEnvelope, WorkerFaultCode, WorkerGeneration, WorkerRoomCodec,
        WorkerScreenAudioTarget,
    };

    use crate::{
        capture::{
            CaptureControl, CaptureFuture, CapturePlatform, CaptureTaskEvent, CaptureTaskHandle,
        },
        screen_audio::{ScreenAudioTaskEvent, ScreenAudioTaskHandle},
    };

    use super::{
        SCREEN_AUDIO_EVENT_CAPACITY, WorkerHostError, cleanup_capture, handle_screen_audio_event,
        run, run_with_platform,
    };

    /// Exercise capture lifecycles and report the controls delivered to the platform boundary.
    #[derive(Debug)]
    struct DeterministicCapturePlatform {
        observed_controls: mpsc::Sender<CaptureControl>,
    }

    impl CapturePlatform for DeterministicCapturePlatform {
        fn run_capture(
            &self,
            generation: WorkerGeneration,
            request: ScreenShareRequest,
            cancellation: CancellationToken,
            mut control_rx: mpsc::Receiver<CaptureControl>,
            event_tx: mpsc::Sender<CaptureTaskEvent>,
        ) -> CaptureFuture {
            let observed_controls = self.observed_controls.clone();
            Box::pin(async move {
                for status in [
                    CaptureStatus::Selecting,
                    CaptureStatus::Starting,
                    CaptureStatus::Capturing,
                ] {
                    if event_tx
                        .send(CaptureTaskEvent::Protocol(WorkerEventEnvelope::new(
                            generation,
                            WorkerEvent::CaptureStatus {
                                capture_id: request.capture_id(),
                                status,
                            },
                        )))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                loop {
                    tokio::select! {
                        () = cancellation.cancelled() => break,
                        control = control_rx.recv() => {
                            let Some(control) = control else {
                                return;
                            };
                            if observed_controls.send(control).await.is_err() {
                                return;
                            }
                        }
                    }
                }
                let _ = event_tx
                    .send(CaptureTaskEvent::Protocol(WorkerEventEnvelope::new(
                        generation,
                        WorkerEvent::CaptureStatus {
                            capture_id: request.capture_id(),
                            status: CaptureStatus::Stopped,
                        },
                    )))
                    .await;
            })
        }
    }

    #[tokio::test]
    async fn handshake_heartbeat_and_structured_shutdown_are_generation_bound() {
        let (room_commands, worker_commands) = duplex(4_096);
        let (worker_events, room_events) = duplex(4_096);
        let worker = tokio::spawn(run(worker_commands, worker_events));
        let generation = WorkerGeneration::new(9).expect("non-zero generation");
        let mut commands = FramedWrite::new(room_commands, RoomWorkerCodec);
        let mut events = FramedRead::new(room_events, RoomWorkerCodec);

        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::hello(1_000).expect("valid heartbeat"),
            ))
            .await
            .expect("hello should send");
        let ready = events
            .next()
            .await
            .expect("worker should reply")
            .expect("ready should decode");
        assert_eq!(ready.generation(), generation);
        assert!(matches!(ready.event(), WorkerEvent::Ready { .. }));

        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::Ping { nonce: 77 },
            ))
            .await
            .expect("ping should send");
        let pong = events
            .next()
            .await
            .expect("worker should reply")
            .expect("pong should decode");
        assert!(matches!(pong.event(), WorkerEvent::Pong { nonce: 77 }));

        commands
            .send(RoomCommandEnvelope::new(generation, RoomCommand::Shutdown))
            .await
            .expect("shutdown should send");
        let stopped = events
            .next()
            .await
            .expect("worker should reply")
            .expect("stopped should decode");
        assert!(matches!(stopped.event(), WorkerEvent::Stopped));
        worker
            .await
            .expect("worker task should not panic")
            .expect("worker should stop cleanly");
    }

    #[tokio::test]
    async fn stale_generation_terminates_the_worker_generation() {
        let (room_commands, worker_commands) = duplex(4_096);
        let (worker_events, room_events) = duplex(4_096);
        let worker = tokio::spawn(run(worker_commands, worker_events));
        let generation = WorkerGeneration::new(4).expect("non-zero generation");
        let stale = WorkerGeneration::new(5).expect("non-zero generation");
        let mut commands = FramedWrite::new(room_commands, RoomWorkerCodec);
        let mut events = FramedRead::new(room_events, RoomWorkerCodec);

        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::hello(1_000).expect("valid heartbeat"),
            ))
            .await
            .expect("hello should send");
        events
            .next()
            .await
            .expect("worker should reply")
            .expect("ready should decode");
        commands
            .send(RoomCommandEnvelope::new(
                stale,
                RoomCommand::Ping { nonce: 1 },
            ))
            .await
            .expect("stale command should reach the worker");

        let error = worker
            .await
            .expect("worker task should not panic")
            .expect_err("stale generation must terminate the worker");
        assert!(matches!(error, WorkerHostError::GenerationMismatch { .. }));
    }

    #[tokio::test]
    async fn deterministic_platform_preserves_rate_units_across_capture_lifecycles() {
        let (room_commands, worker_commands) = duplex(4_096);
        let (worker_events, room_events) = duplex(4_096);
        let (observed_controls, mut controls) = mpsc::channel(2);
        let worker = tokio::spawn(run_with_platform(
            worker_commands,
            worker_events,
            Arc::new(DeterministicCapturePlatform { observed_controls }),
        ));
        let generation = WorkerGeneration::new(12).expect("non-zero generation");
        let mut commands = FramedWrite::new(room_commands, RoomWorkerCodec);
        let mut events = FramedRead::new(room_events, RoomWorkerCodec);

        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::hello(1_000).expect("valid heartbeat"),
            ))
            .await
            .expect("hello should send");
        let ready = events
            .next()
            .await
            .expect("worker should reply")
            .expect("ready should decode");
        assert!(matches!(ready.event(), WorkerEvent::Ready { .. }));

        for (capture_number, framerate_millihertz) in
            (1..=32).zip([60_000, 30_000, 59_940, 1_000].into_iter().cycle())
        {
            let capture_id = CaptureId::new(capture_number).expect("non-zero capture ID");
            let request = ScreenShareRequest::new(
                capture_id,
                CaptureSourceTypes::MONITOR_AND_WINDOW,
                CaptureCursorMode::Embedded,
                VideoCodec::H264,
                VideoResolution::new(1_920, 1_080).expect("valid resolution"),
                60,
                8_000_000,
            )
            .expect("valid capture request");
            commands
                .send(RoomCommandEnvelope::new(
                    generation,
                    RoomCommand::StartScreenShare(request),
                ))
                .await
                .expect("start should send");
            for expected in [
                CaptureStatus::Selecting,
                CaptureStatus::Starting,
                CaptureStatus::Capturing,
            ] {
                let status = events
                    .next()
                    .await
                    .expect("worker should report capture status")
                    .expect("capture status should decode");
                assert!(matches!(
                    status.event(),
                    WorkerEvent::CaptureStatus {
                        capture_id: received_id,
                        status: received_status,
                    } if *received_id == capture_id && *received_status == expected
                ));
            }

            commands
                .send(RoomCommandEnvelope::new(
                    generation,
                    RoomCommand::RequestKeyframe { capture_id },
                ))
                .await
                .expect("keyframe request should send");
            commands
                .send(RoomCommandEnvelope::new(
                    generation,
                    RoomCommand::set_rate(capture_id, 6_000_000, framerate_millihertz)
                        .expect("valid rate request"),
                ))
                .await
                .expect("rate request should send");

            let keyframe = tokio::time::timeout(Duration::from_secs(1), controls.recv())
                .await
                .expect("keyframe control should arrive promptly")
                .expect("capture should receive the keyframe control");
            assert!(matches!(keyframe, CaptureControl::RequestKeyframe));
            let rate = tokio::time::timeout(Duration::from_secs(1), controls.recv())
                .await
                .expect("rate control should arrive promptly")
                .expect("capture should receive the rate control");
            let CaptureControl::SetRate {
                bitrate_bps,
                framerate_millihertz: received_framerate_millihertz,
            } = rate
            else {
                panic!("expected a rate control, received {rate:?}");
            };
            assert_eq!(bitrate_bps, 6_000_000);
            assert_eq!(received_framerate_millihertz, framerate_millihertz);

            commands
                .send(RoomCommandEnvelope::new(
                    generation,
                    RoomCommand::StopScreenShare { capture_id },
                ))
                .await
                .expect("stop should send");
            for expected in [CaptureStatus::Stopping, CaptureStatus::Stopped] {
                let status = events
                    .next()
                    .await
                    .expect("worker should report stop status")
                    .expect("stop status should decode");
                assert!(matches!(
                    status.event(),
                    WorkerEvent::CaptureStatus {
                        capture_id: received_id,
                        status: received_status,
                    } if *received_id == capture_id && *received_status == expected
                ));
            }
        }

        commands
            .send(RoomCommandEnvelope::new(generation, RoomCommand::Shutdown))
            .await
            .expect("shutdown should send");
        let stopped = events
            .next()
            .await
            .expect("worker should reply")
            .expect("stopped should decode");
        assert!(matches!(stopped.event(), WorkerEvent::Stopped));
        worker
            .await
            .expect("worker task should not panic")
            .expect("worker should stop cleanly");
    }

    #[test]
    fn screen_audio_event_capacity_is_bounded_to_twenty_frames() {
        assert_eq!(SCREEN_AUDIO_EVENT_CAPACITY, 20);
    }

    #[tokio::test]
    async fn screen_audio_fault_keeps_active_video_capture_running() {
        let generation = WorkerGeneration::new(21).expect("non-zero generation");
        let capture_id = CaptureId::new(7).expect("non-zero capture ID");
        let (observed_controls, mut controls) = mpsc::channel(4);
        let platform: Arc<dyn CapturePlatform> =
            Arc::new(DeterministicCapturePlatform { observed_controls });
        let (capture_event_tx, mut capture_event_rx) = mpsc::channel(8);
        let request = ScreenShareRequest::new(
            capture_id,
            CaptureSourceTypes::MONITOR_AND_WINDOW,
            CaptureCursorMode::Embedded,
            VideoCodec::H264,
            VideoResolution::new(1_920, 1_080).expect("valid resolution"),
            60,
            8_000_000,
        )
        .expect("valid capture request");
        let mut active_capture = Some(CaptureTaskHandle::spawn(
            platform,
            generation,
            request,
            capture_event_tx,
        ));

        for expected in [
            CaptureStatus::Selecting,
            CaptureStatus::Starting,
            CaptureStatus::Capturing,
        ] {
            let event = capture_event_rx
                .recv()
                .await
                .expect("video capture should emit startup status");
            assert!(matches!(
                event,
                CaptureTaskEvent::Protocol(envelope)
                    if matches!(
                        envelope.event(),
                        WorkerEvent::CaptureStatus {
                            capture_id: id,
                            status,
                        } if *id == capture_id && *status == expected
                    )
            ));
        }

        // Dropping the receiver immediately causes the platform audio task to exit before touching
        // any OS backend while still giving the host a real handle bound to `capture_id`.
        let (closed_audio_tx, closed_audio_rx) = mpsc::channel(1);
        drop(closed_audio_rx);
        let target = WorkerScreenAudioTarget::new(
            ScreenAudioSourceId::new("test-audio-source").expect("valid source ID"),
            "test-object",
            "Test Audio",
        )
        .expect("valid target");
        let mut active_screen_audio = Some(ScreenAudioTaskHandle::spawn(
            capture_id,
            target,
            closed_audio_tx,
        ));

        let (worker_events, room_events) = duplex(4_096);
        let mut events = FramedWrite::new(worker_events, WorkerRoomCodec);
        let mut room_events = FramedRead::new(room_events, RoomWorkerCodec);

        handle_screen_audio_event(
            capture_id,
            ScreenAudioTaskEvent::Fault,
            &mut active_screen_audio,
            &mut events,
            generation,
        )
        .await
        .expect("audio fault must not fail worker host");

        assert!(active_screen_audio.is_none());

        let fault_event = room_events
            .next()
            .await
            .expect("worker should emit audio fault")
            .expect("fault event should decode");
        assert!(matches!(
            fault_event.event(),
            WorkerEvent::Fault {
                capture_id: Some(id),
                code: WorkerFaultCode::ScreenAudioCaptureFailed,
            } if *id == capture_id
        ));

        let status_event = room_events
            .next()
            .await
            .expect("worker should emit stopped audio status")
            .expect("status event should decode");
        assert!(matches!(
            status_event.event(),
            WorkerEvent::ScreenAudioStatus {
                capture_id: id,
                status: ScreenAudioCaptureStatus::Stopped,
            } if *id == capture_id
        ));

        // Active video capture must remain completely uninterrupted and responsive to controls.
        assert!(capture_event_rx.try_recv().is_err());
        assert!(
            active_capture
                .as_ref()
                .expect("video capture must remain active")
                .request_keyframe()
        );
        let control = tokio::time::timeout(Duration::from_secs(1), controls.recv())
            .await
            .expect("video capture should receive keyframe control after audio fault")
            .expect("control channel must stay open");
        assert!(matches!(control, CaptureControl::RequestKeyframe));

        cleanup_capture(&mut active_capture, &mut capture_event_rx).await;
        assert!(active_capture.is_none());
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    #[tokio::test]
    async fn screen_audio_status_and_frames_forward_over_ipc() {
        let generation = WorkerGeneration::new(22).expect("non-zero generation");
        let capture_id = CaptureId::new(11).expect("non-zero capture ID");
        let stale_capture_id = CaptureId::new(12).expect("non-zero capture ID");

        let (closed_audio_tx, closed_audio_rx) = mpsc::channel(1);
        drop(closed_audio_rx);
        let target = WorkerScreenAudioTarget::new(
            ScreenAudioSourceId::new("macos:system").expect("valid source ID"),
            r#"{"v":1,"m":"sys","own":100,"ost":200,"pkg":false}"#,
            "System audio (excluding Tungstn)",
        )
        .expect("valid target");
        let mut active_screen_audio = Some(ScreenAudioTaskHandle::spawn(
            capture_id,
            target,
            closed_audio_tx,
        ));

        let (worker_events, room_events) = duplex(16_384);
        let mut events = FramedWrite::new(worker_events, WorkerRoomCodec);
        let mut room_events = FramedRead::new(room_events, RoomWorkerCodec);

        // Stale capture IDs must be ignored without writing to the IPC pipe.
        handle_screen_audio_event(
            stale_capture_id,
            ScreenAudioTaskEvent::Status(ScreenAudioCaptureStatus::Capturing),
            &mut active_screen_audio,
            &mut events,
            generation,
        )
        .await
        .expect("stale event must be ignored");
        assert!(active_screen_audio.is_some());

        handle_screen_audio_event(
            capture_id,
            ScreenAudioTaskEvent::Status(ScreenAudioCaptureStatus::Starting),
            &mut active_screen_audio,
            &mut events,
            generation,
        )
        .await
        .expect("starting status should forward");
        assert!(active_screen_audio.is_some());

        handle_screen_audio_event(
            capture_id,
            ScreenAudioTaskEvent::Status(ScreenAudioCaptureStatus::Capturing),
            &mut active_screen_audio,
            &mut events,
            generation,
        )
        .await
        .expect("capturing status should forward");
        assert!(active_screen_audio.is_some());

        let expected_samples: Box<[i16]> = (0..960_i16)
            .map(|index| if index % 2 == 0 { 1_024 } else { -1_024 })
            .collect();
        let expected_timestamp_us = 98_765_432_u64;
        handle_screen_audio_event(
            capture_id,
            ScreenAudioTaskEvent::Frame {
                sequence: 1,
                capture_timestamp_us: expected_timestamp_us,
                samples: expected_samples.clone(),
            },
            &mut active_screen_audio,
            &mut events,
            generation,
        )
        .await
        .expect("audio frame should forward");
        assert!(active_screen_audio.is_some());

        handle_screen_audio_event(
            capture_id,
            ScreenAudioTaskEvent::Status(ScreenAudioCaptureStatus::Stopped),
            &mut active_screen_audio,
            &mut events,
            generation,
        )
        .await
        .expect("stopped status should forward");
        assert!(active_screen_audio.is_none());

        for expected_status in [
            ScreenAudioCaptureStatus::Starting,
            ScreenAudioCaptureStatus::Capturing,
        ] {
            let decoded = room_events
                .next()
                .await
                .expect("status event should arrive")
                .expect("status event should decode");
            assert_eq!(decoded.generation(), generation);
            assert!(matches!(
                decoded.event(),
                WorkerEvent::ScreenAudioStatus {
                    capture_id: id,
                    status,
                } if *id == capture_id && *status == expected_status
            ));
        }

        let frame_event = room_events
            .next()
            .await
            .expect("frame event should arrive")
            .expect("frame event should decode");
        assert_eq!(frame_event.generation(), generation);
        match frame_event.event() {
            WorkerEvent::ScreenAudioFrame {
                capture_id: id,
                sequence,
                capture_timestamp_us,
                samples,
            } => {
                assert_eq!(*id, capture_id);
                assert_eq!(*sequence, 1);
                assert_eq!(*capture_timestamp_us, expected_timestamp_us);
                assert_eq!(samples.as_ref(), expected_samples.as_ref());
            }
            other => panic!("expected ScreenAudioFrame, received {other:?}"),
        }

        let stopped_event = room_events
            .next()
            .await
            .expect("stopped event should arrive")
            .expect("stopped event should decode");
        assert_eq!(stopped_event.generation(), generation);
        assert!(matches!(
            stopped_event.event(),
            WorkerEvent::ScreenAudioStatus {
                capture_id: id,
                status: ScreenAudioCaptureStatus::Stopped,
            } if *id == capture_id
        ));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_discover_screen_audio_command_returns_inventory_over_ipc() {
        let (room_commands, worker_commands) = duplex(8_192);
        let (worker_events, room_events) = duplex(65_536);
        let worker = tokio::spawn(run(worker_commands, worker_events));
        let generation = WorkerGeneration::new(23).expect("non-zero generation");
        let mut commands = FramedWrite::new(room_commands, RoomWorkerCodec);
        let mut events = FramedRead::new(room_events, RoomWorkerCodec);

        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::hello(1_000).expect("valid heartbeat"),
            ))
            .await
            .expect("hello should send");
        let ready = events
            .next()
            .await
            .expect("worker should reply")
            .expect("ready should decode");
        assert!(matches!(ready.event(), WorkerEvent::Ready { .. }));

        commands
            .send(RoomCommandEnvelope::new(
                generation,
                RoomCommand::DiscoverScreenAudio {
                    inventory_generation: 3,
                },
            ))
            .await
            .expect("discover should send");
        let discovered = events
            .next()
            .await
            .expect("worker should reply with inventory")
            .expect("inventory should decode");
        match discovered.event() {
            WorkerEvent::ScreenAudioInventory(inventory) => {
                assert_eq!(inventory.generation(), 3);
                assert!(
                    !inventory.candidates().is_empty(),
                    "macOS discovery must return at least the SystemOutput candidate"
                );
                assert_eq!(inventory.candidates()[0].id().as_str(), "macos:system");
            }
            other => panic!("expected ScreenAudioInventory, received {other:?}"),
        }

        commands
            .send(RoomCommandEnvelope::new(generation, RoomCommand::Shutdown))
            .await
            .expect("shutdown should send");
        let stopped = events
            .next()
            .await
            .expect("worker should reply")
            .expect("stopped should decode");
        assert!(matches!(stopped.event(), WorkerEvent::Stopped));
        worker
            .await
            .expect("worker task should not panic")
            .expect("worker should stop cleanly");
    }
}

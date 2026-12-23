//! The macOS implementation of the existing capture control seam.

use super::{CaptureControl, CaptureTaskEvent, emit, emit_fault, emit_status};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tungstn_media::VideoAccelerationKind;
use tungstn_media_worker_protocol::{
    CaptureCursorMode, CaptureEncoderInfo, CaptureMemoryPath, CaptureMetrics,
    CapturePipelineMetrics, CaptureStatus, ScreenShareRequest, WorkerEvent, WorkerFaultCode,
    WorkerGeneration,
};
use tungstn_video_macos::{
    MacCaptureError, MacCaptureOptions, MacCaptureSession, MacCaptureSnapshot,
};

pub(super) async fn run_native_capture(
    generation: WorkerGeneration,
    request: ScreenShareRequest,
    cancellation: CancellationToken,
    mut controls: mpsc::Receiver<CaptureControl>,
    events: mpsc::Sender<CaptureTaskEvent>,
) {
    let id = request.capture_id();
    let uses_system_picker = request.source() == tungstn_media::ScreenShareSource::SystemPicker;
    let initial_status = if uses_system_picker {
        CaptureStatus::Selecting
    } else {
        CaptureStatus::Starting
    };
    if !emit_status(&events, generation, id, initial_status).await {
        return;
    }
    let options = MacCaptureOptions {
        source: request.source(),
        codec: request.codec(),
        max_resolution: request.max_resolution(),
        max_fps: request.max_fps(),
        bitrate_bps: request.target_bitrate_bps(),
        shows_cursor: request.cursor_mode() != CaptureCursorMode::Hidden,
    };
    let (session, mut frames) = match MacCaptureSession::start(options) {
        Ok(session) => session,
        Err(error) => {
            let _ = emit_fault(&events, generation, id, fault(&error)).await;
            let _ = emit_status(&events, generation, id, CaptureStatus::Stopped).await;
            return;
        }
    };
    let mut snapshots = session.subscribe();
    let mut progress = SnapshotProgress {
        starting_announced: !uses_system_picker,
        encoder_announced: false,
    };
    let mut capturing = false;
    let initial = snapshots.borrow_and_update().clone();
    let mut active = handle_snapshot(&initial, generation, request, &events, &mut progress).await;
    while active {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => break,
            changed = snapshots.changed() => {
                let snapshot = snapshots.borrow_and_update().clone();
                if !handle_snapshot(&snapshot, generation, request, &events, &mut progress).await
                    || changed.is_err()
                {
                    break;
                }
            }
            control = controls.recv() => match control {
                Some(CaptureControl::RequestKeyframe) => session.request_keyframe(),
                Some(CaptureControl::SetRate { bitrate_bps, framerate_millihertz }) => session.set_rate(bitrate_bps, framerate_millihertz),
                None => break,
            },
            frame = frames.recv() => {
                let Some(access_unit) = frame else { break; };
                if !capturing {
                    if !emit_status(&events, generation, id, CaptureStatus::Capturing).await { break; }
                    capturing = true;
                }
                if !emit(&events, generation, WorkerEvent::EncodedAccessUnit { capture_id: id, access_unit }).await { break; }
            }
        }
        active = true;
    }
    let _ = emit_status(&events, generation, id, CaptureStatus::Stopping).await;
    session.shutdown().await;
    let _ = emit_status(&events, generation, id, CaptureStatus::Stopped).await;
}

struct SnapshotProgress {
    starting_announced: bool,
    encoder_announced: bool,
}

async fn handle_snapshot(
    snapshot: &MacCaptureSnapshot,
    generation: WorkerGeneration,
    request: ScreenShareRequest,
    events: &mpsc::Sender<CaptureTaskEvent>,
    progress: &mut SnapshotProgress,
) -> bool {
    let id = request.capture_id();
    if let Some(error) = snapshot.error.as_ref() {
        let _ = emit_fault(events, generation, id, fault(error)).await;
        return false;
    }
    if !progress.starting_announced && !snapshot.selecting && !snapshot.stopped {
        if !emit_status(events, generation, id, CaptureStatus::Starting).await {
            return false;
        }
        progress.starting_announced = true;
    }
    if !progress.encoder_announced
        && let Some(implementation) = snapshot.encoder_id.as_ref()
    {
        let encoder = match CaptureEncoderInfo::new(
            implementation.as_str(),
            request.codec(),
            VideoAccelerationKind::Hardware,
        ) {
            Ok(encoder) => encoder,
            Err(_) => {
                let _ =
                    emit_fault(events, generation, id, WorkerFaultCode::EncoderUnavailable).await;
                return false;
            }
        };
        if !emit(
            events,
            generation,
            WorkerEvent::CaptureEncoder {
                capture_id: id,
                encoder,
            },
        )
        .await
        {
            return false;
        }
        progress.encoder_announced = true;
    }
    if let Some(metrics) = capture_metrics(snapshot)
        && !emit(
            events,
            generation,
            WorkerEvent::CaptureMetrics {
                capture_id: id,
                metrics: Box::new(metrics),
            },
        )
        .await
    {
        return false;
    }
    !snapshot.stopped
}

fn fault(error: &MacCaptureError) -> WorkerFaultCode {
    match error {
        MacCaptureError::PermissionDenied => WorkerFaultCode::PermissionDenied,
        MacCaptureError::SourceUnavailable => WorkerFaultCode::SourceEnded,
        MacCaptureError::EncoderUnavailable => WorkerFaultCode::EncoderUnavailable,
        MacCaptureError::UnsupportedSystem => WorkerFaultCode::UnsupportedPlatform,
        MacCaptureError::Cancelled => WorkerFaultCode::SelectionCancelled,
        _ => WorkerFaultCode::CaptureFailed,
    }
}

fn capture_metrics(snapshot: &MacCaptureSnapshot) -> Option<CaptureMetrics> {
    Some(
        CaptureMetrics::new(
            CaptureMemoryPath::IoSurface,
            snapshot.resolution?,
            snapshot.actual_fps_millihertz,
            snapshot.encoded,
            snapshot.dropped,
            CapturePipelineMetrics::new(
                snapshot.capture_arrivals,
                snapshot
                    .admission_skips
                    .saturating_add(snapshot.encoder_pressure_drops),
                0,
                snapshot.surface_drops,
                snapshot.conversions,
                snapshot.conversions,
                snapshot.delivered,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                snapshot.submitted,
                snapshot.macos.encode_submit.total_us,
                snapshot.macos.encode_submit.max_us,
                0,
                0,
                0,
                snapshot.encoded,
                snapshot.delivered,
                snapshot.dropped,
            ),
        )
        .with_macos(Some(snapshot.macos)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_media::{ScreenShareMacosMetrics, ScreenShareStageTiming, VideoResolution};

    #[test]
    fn macos_metrics_keep_status_callbacks_separate_from_encoded_frames() {
        let snapshot = MacCaptureSnapshot {
            resolution: Some(VideoResolution::new(1728, 1116).expect("valid resolution")),
            capture_arrivals: 60,
            encoded: 2,
            submitted: 2,
            macos: ScreenShareMacosMetrics {
                complete_frames: 2,
                idle_frames: 58,
                applied_fps_millihertz: 60_000,
                encode_submit: ScreenShareStageTiming {
                    samples: 2,
                    total_us: 600,
                    max_us: 400,
                    over_budget: 0,
                },
                ..ScreenShareMacosMetrics::default()
            },
            ..MacCaptureSnapshot::default()
        };
        let metrics = capture_metrics(&snapshot).expect("active resolution");
        assert_eq!(metrics.macos(), Some(snapshot.macos));
        assert_eq!(metrics.pipeline().capture_arrivals(), 60);
        assert_eq!(metrics.encoded_frames(), 2);
        assert_eq!(metrics.pipeline().encode_submit_total_us(), 600);
        assert_eq!(metrics.pipeline().encode_submit_max_us(), 400);
        assert_eq!(metrics.dropped_frames(), 0);
    }

    #[tokio::test]
    async fn system_picker_snapshot_transitions_from_selecting_to_starting_and_maps_cancel() {
        use tungstn_media::{ScreenShareSource, VideoCodec, VideoResolution};
        use tungstn_media_worker_protocol::{
            CaptureCursorMode, CaptureId, CaptureSourceTypes, ScreenShareRequest,
        };

        let generation = WorkerGeneration::new(3).expect("generation");
        let request = ScreenShareRequest::new(
            CaptureId::new(1).expect("capture id"),
            CaptureSourceTypes::MONITOR_AND_WINDOW,
            CaptureCursorMode::Embedded,
            VideoCodec::H264,
            VideoResolution::new(1920, 1080).expect("res"),
            60,
            6_000_000,
        )
        .expect("request")
        .with_source(ScreenShareSource::SystemPicker)
        .expect("system picker");
        let (tx, mut rx) = mpsc::channel(8);
        let mut progress = SnapshotProgress {
            starting_announced: false,
            encoder_announced: false,
        };

        // While selecting, stay active without announcing Starting yet.
        let selecting = MacCaptureSnapshot {
            selecting: true,
            ..MacCaptureSnapshot::default()
        };
        assert!(handle_snapshot(&selecting, generation, request, &tx, &mut progress).await);
        assert!(!progress.starting_announced);
        assert!(rx.try_recv().is_err());

        // Transitioning out of selecting announces CaptureStatus::Starting once.
        let starting = MacCaptureSnapshot {
            selecting: false,
            ..MacCaptureSnapshot::default()
        };
        assert!(handle_snapshot(&starting, generation, request, &tx, &mut progress).await);
        assert!(progress.starting_announced);
        let Some(CaptureTaskEvent::Protocol(envelope)) = rx.recv().await else {
            panic!("expected Starting status event");
        };
        assert!(matches!(
            envelope.event(),
            WorkerEvent::CaptureStatus {
                status: CaptureStatus::Starting,
                ..
            }
        ));

        // User cancellation emits SelectionCancelled and stops the loop.
        let cancelled = MacCaptureSnapshot {
            selecting: false,
            stopped: true,
            error: Some(MacCaptureError::Cancelled),
            ..MacCaptureSnapshot::default()
        };
        assert!(!handle_snapshot(&cancelled, generation, request, &tx, &mut progress).await);
        let Some(CaptureTaskEvent::Protocol(envelope)) = rx.recv().await else {
            panic!("expected SelectionCancelled fault event");
        };
        assert!(matches!(
            envelope.event(),
            WorkerEvent::Fault {
                code: WorkerFaultCode::SelectionCancelled,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn snapshot_resolution_change_emits_updated_capture_metrics() {
        use tungstn_media::{ScreenShareSource, VideoCodec, VideoResolution};
        use tungstn_media_worker_protocol::{
            CaptureCursorMode, CaptureId, CaptureSourceTypes, ScreenShareRequest,
        };

        let generation = WorkerGeneration::new(4).expect("generation");
        let initial_res = VideoResolution::new(1280, 720).expect("initial res");
        let resized_res = VideoResolution::new(1600, 900).expect("resized res");
        let request = ScreenShareRequest::new(
            CaptureId::new(2).expect("capture id"),
            CaptureSourceTypes::MONITOR_AND_WINDOW,
            CaptureCursorMode::Embedded,
            VideoCodec::H264,
            VideoResolution::new(1920, 1080).expect("max res"),
            60,
            6_000_000,
        )
        .expect("request")
        .with_source(ScreenShareSource::SystemPicker)
        .expect("system picker");
        let (tx, mut rx) = mpsc::channel(8);
        let mut progress = SnapshotProgress {
            starting_announced: true,
            encoder_announced: true,
        };

        let initial = MacCaptureSnapshot {
            started: true,
            resolution: Some(initial_res),
            ..MacCaptureSnapshot::default()
        };
        assert!(handle_snapshot(&initial, generation, request, &tx, &mut progress).await);
        let Some(CaptureTaskEvent::Protocol(first_event)) = rx.recv().await else {
            panic!("expected initial metrics event");
        };
        let WorkerEvent::CaptureMetrics { metrics, .. } = first_event.event() else {
            panic!("expected CaptureMetrics");
        };
        assert_eq!(metrics.resolution(), initial_res);

        let resized = MacCaptureSnapshot {
            started: true,
            resolution: Some(resized_res),
            ..MacCaptureSnapshot::default()
        };
        assert!(handle_snapshot(&resized, generation, request, &tx, &mut progress).await);
        let Some(CaptureTaskEvent::Protocol(second_event)) = rx.recv().await else {
            panic!("expected resized metrics event");
        };
        let WorkerEvent::CaptureMetrics { metrics, .. } = second_event.event() else {
            panic!("expected CaptureMetrics");
        };
        assert_eq!(metrics.resolution(), resized_res);
    }
}

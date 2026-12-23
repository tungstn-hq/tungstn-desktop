//! The Windows implementation of the existing capture control seam.

use super::{CaptureControl, CaptureTaskEvent, emit, emit_fault, emit_status};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tungstn_media::VideoAccelerationKind;
use tungstn_media_worker_protocol::{
    CaptureCursorMode, CaptureEncoderInfo, CaptureMemoryPath, CaptureMetrics,
    CapturePipelineMetrics, CaptureStatus, ScreenShareRequest, WorkerEvent, WorkerFaultCode,
    WorkerGeneration,
};
use tungstn_video_windows::{
    WindowsCaptureOptions, WindowsCaptureSession, WindowsCaptureSnapshot, WindowsVideoError,
};

pub(super) async fn run_native_capture(
    generation: WorkerGeneration,
    request: ScreenShareRequest,
    cancellation: CancellationToken,
    mut controls: mpsc::Receiver<CaptureControl>,
    events: mpsc::Sender<CaptureTaskEvent>,
) {
    let id = request.capture_id();
    if !emit_status(&events, generation, id, CaptureStatus::Starting).await {
        return;
    }
    let options = WindowsCaptureOptions {
        source: request.source(),
        codec: request.codec(),
        max_resolution: request.max_resolution(),
        max_fps: request.max_fps(),
        bitrate_bps: request.target_bitrate_bps(),
        shows_cursor: request.cursor_mode() != CaptureCursorMode::Hidden,
    };
    let (session, mut frames) = match WindowsCaptureSession::start(options) {
        Ok(session) => session,
        Err(error) => {
            let _ = emit_fault(&events, generation, id, fault(&error)).await;
            let _ = emit_status(&events, generation, id, CaptureStatus::Stopped).await;
            return;
        }
    };
    let mut snapshots = session.subscribe();
    let mut encoder_announced = false;
    let mut capturing = false;
    loop {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => break,
            changed = snapshots.changed() => {
                if changed.is_err() { break; }
                let snapshot = snapshots.borrow_and_update().clone();
                if let Some(error) = snapshot.error.as_ref() {
                    let _ = emit_fault(&events, generation, id, fault(error)).await;
                    break;
                }
                if !encoder_announced && let Some(implementation) = snapshot.encoder_id.as_ref() {
                    let encoder = match CaptureEncoderInfo::new(implementation.as_str(), request.codec(), VideoAccelerationKind::Hardware) {
                        Ok(encoder) => encoder,
                        Err(_) => { let _ = emit_fault(&events, generation, id, WorkerFaultCode::EncoderUnavailable).await; break; }
                    };
                    if !emit(&events, generation, WorkerEvent::CaptureEncoder { capture_id: id, encoder }).await { break; }
                    encoder_announced = true;
                }
                if let Some(metrics) = capture_metrics(&snapshot)
                    && !emit(&events, generation, WorkerEvent::CaptureMetrics { capture_id: id, metrics: Box::new(metrics) }).await { break; }
                if snapshot.stopped { break; }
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
    }
    let _ = emit_status(&events, generation, id, CaptureStatus::Stopping).await;
    session.shutdown().await;
    let _ = emit_status(&events, generation, id, CaptureStatus::Stopped).await;
}

fn fault(error: &WindowsVideoError) -> WorkerFaultCode {
    match error {
        WindowsVideoError::PermissionDenied => WorkerFaultCode::PermissionDenied,
        WindowsVideoError::SourceUnavailable => WorkerFaultCode::SourceEnded,
        WindowsVideoError::EncoderUnavailable => WorkerFaultCode::EncoderUnavailable,
        WindowsVideoError::UnsupportedSystem => WorkerFaultCode::UnsupportedPlatform,
        _ => WorkerFaultCode::CaptureFailed,
    }
}

fn capture_metrics(snapshot: &WindowsCaptureSnapshot) -> Option<CaptureMetrics> {
    Some(CaptureMetrics::new(
        CaptureMemoryPath::D3D11,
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
            0,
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
            snapshot.encoder_submit.total_us,
            snapshot.encoder_submit.max_us,
            snapshot.encoder_poll.total_us,
            snapshot.encoder_poll.max_us,
            0,
            snapshot.encoded,
            snapshot.delivered,
            snapshot.delivery_drops,
        ),
    ))
}

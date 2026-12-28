//! The Windows implementation of the existing capture control seam.

use super::{CaptureControl, CaptureTaskEvent, emit, emit_fault, emit_status};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tungstn_media::{VideoAccelerationKind, VideoCodec};
use tungstn_media_worker_protocol::{
    CaptureCursorMode, CaptureEncoderInfo, CaptureId, CaptureMemoryPath, CaptureMetrics,
    CapturePipelineMetrics, CaptureStatus, ScreenShareRequest, WorkerEvent, WorkerFaultCode,
    WorkerGeneration,
};
use tungstn_video_windows::{
    WindowsCaptureOptions, WindowsCaptureSession, WindowsCaptureSnapshot,
    WindowsLocalPreviewChannel, WindowsVideoError,
};

pub(super) async fn run_native_capture(
    generation: WorkerGeneration,
    request: ScreenShareRequest,
    cancellation: CancellationToken,
    mut controls: mpsc::Receiver<CaptureControl>,
    events: mpsc::Sender<CaptureTaskEvent>,
    local_preview: Option<WindowsLocalPreviewChannel>,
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
    let (session, mut frames) =
        match WindowsCaptureSession::start_with_local_preview(options, local_preview) {
            Ok(session) => session,
            Err(error) => {
                let code = fault(&error);
                log_capture_error(id, "native Windows capture startup failed", &error, code);
                let _ = emit_fault(&events, generation, id, code).await;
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
                    let code = fault(error);
                    log_capture_error(id, "native Windows capture stopped with error", error, code);
                    let _ = emit_fault(&events, generation, id, code).await;
                    break;
                }
                if !encoder_announced && let Some(implementation) = snapshot.encoder_id.as_ref() {
                    let encoder = match CaptureEncoderInfo::new(
                        implementation.as_str(),
                        request.codec(),
                        VideoAccelerationKind::Hardware,
                    ) {
                        Ok(encoder) => encoder,
                        Err(_) => {
                            log_invalid_encoder_metadata(
                                id,
                                implementation.as_str(),
                                request.codec(),
                            );
                            let _ = emit_fault(
                                &events,
                                generation,
                                id,
                                WorkerFaultCode::EncoderUnavailable,
                            )
                            .await;
                            break;
                        }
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

fn log_capture_error(
    capture_id: CaptureId,
    stage: &'static str,
    error: &WindowsVideoError,
    code: WorkerFaultCode,
) {
    if matches!(error, WindowsVideoError::SourceUnavailable) {
        tracing::warn!(
            capture_id = capture_id.get(),
            fault = ?code,
            error = %error,
            error_kind = ?error,
            "{stage}"
        );
    } else {
        tracing::error!(
            capture_id = capture_id.get(),
            fault = ?code,
            error = %error,
            error_kind = ?error,
            "{stage}"
        );
    }
}

fn log_invalid_encoder_metadata(capture_id: CaptureId, implementation: &str, codec: VideoCodec) {
    tracing::warn!(
        capture_id = capture_id.get(),
        implementation,
        codec = ?codec,
        "native Windows capture reported invalid encoder metadata"
    );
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
            snapshot.admission_skips,
            snapshot.encoder_pressure_drops,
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{self, Write},
        sync::{Arc, Mutex},
    };
    use tracing_subscriber::fmt::MakeWriter;

    #[derive(Clone, Default)]
    struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

    struct CapturedWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for CapturedWriter {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            self.0.lock().expect("capture tracing output").write(buffer)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl<'writer> MakeWriter<'writer> for CapturedLogs {
        type Writer = CapturedWriter;

        fn make_writer(&'writer self) -> Self::Writer {
            CapturedWriter(self.0.clone())
        }
    }

    fn capture_logs(action: impl FnOnce()) -> String {
        let logs = CapturedLogs::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_target(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(logs.clone())
            .finish();
        tracing::subscriber::with_default(subscriber, action);
        String::from_utf8(logs.0.lock().expect("read captured tracing output").clone())
            .expect("tracing output is UTF-8")
    }

    #[test]
    fn fault_maps_every_windows_video_error_variant() {
        let cases = [
            (
                WindowsVideoError::PermissionDenied,
                WorkerFaultCode::PermissionDenied,
            ),
            (
                WindowsVideoError::SourceUnavailable,
                WorkerFaultCode::SourceEnded,
            ),
            (
                WindowsVideoError::EncoderUnavailable,
                WorkerFaultCode::EncoderUnavailable,
            ),
            (
                WindowsVideoError::UnsupportedSystem,
                WorkerFaultCode::UnsupportedPlatform,
            ),
            (
                WindowsVideoError::DeviceLost,
                WorkerFaultCode::CaptureFailed,
            ),
            (
                WindowsVideoError::UnsupportedHdr,
                WorkerFaultCode::CaptureFailed,
            ),
            (
                WindowsVideoError::InvalidConfiguration,
                WorkerFaultCode::CaptureFailed,
            ),
            (WindowsVideoError::Timeout, WorkerFaultCode::CaptureFailed),
            (
                WindowsVideoError::Platform("DXGI_ERROR_INVALID_CALL".to_owned()),
                WorkerFaultCode::CaptureFailed,
            ),
        ];

        for (error, expected) in cases {
            assert_eq!(fault(&error), expected, "unexpected fault for {error:?}");
        }
    }

    #[test]
    fn log_capture_error_emits_error_with_underlying_error_and_fault_code() {
        let capture_id = CaptureId::new(42).expect("non-zero capture id");
        let error = WindowsVideoError::Platform("E_FAIL: shader compilation failed".to_owned());
        let code = fault(&error);

        let output = capture_logs(|| {
            log_capture_error(
                capture_id,
                "native Windows capture startup failed",
                &error,
                code,
            );
        });

        assert!(output.contains("ERROR"), "expected ERROR log: {output}");
        assert!(
            output.contains("native Windows capture startup failed"),
            "missing stage message: {output}"
        );
        assert!(
            output.contains("capture_id=42"),
            "missing capture_id field: {output}"
        );
        assert!(
            output.contains("fault=CaptureFailed"),
            "missing fault field: {output}"
        );
        assert!(
            output.contains("E_FAIL: shader compilation failed"),
            "missing underlying error text: {output}"
        );
        assert!(
            output.contains("Platform("),
            "missing error_kind debug field: {output}"
        );
    }

    #[test]
    fn log_capture_error_emits_warn_for_source_unavailable() {
        let capture_id = CaptureId::new(9).expect("non-zero capture id");
        let error = WindowsVideoError::SourceUnavailable;
        let code = fault(&error);

        let output = capture_logs(|| {
            log_capture_error(
                capture_id,
                "native Windows capture stopped with error",
                &error,
                code,
            );
        });

        assert!(output.contains("WARN"), "expected WARN log: {output}");
        assert!(
            !output.contains("ERROR"),
            "SourceUnavailable should log at WARN, not ERROR: {output}"
        );
        assert!(
            output.contains("native Windows capture stopped with error"),
            "missing stage message: {output}"
        );
        assert!(
            output.contains("capture_id=9"),
            "missing capture_id field: {output}"
        );
        assert!(
            output.contains("fault=SourceEnded"),
            "missing fault field: {output}"
        );
        assert!(
            output.contains(&error.to_string()),
            "missing Display error text: {output}"
        );
        assert!(
            output.contains("SourceUnavailable"),
            "missing error_kind debug field: {output}"
        );
    }

    #[test]
    fn log_invalid_encoder_metadata_emits_warn_with_implementation_and_codec() {
        let capture_id = CaptureId::new(11).expect("non-zero capture id");

        let output = capture_logs(|| {
            log_invalid_encoder_metadata(capture_id, "bad\nid", VideoCodec::H264);
        });

        assert!(output.contains("WARN"), "expected WARN log: {output}");
        assert!(
            output.contains("native Windows capture reported invalid encoder metadata"),
            "missing message: {output}"
        );
        assert!(
            output.contains("capture_id=11"),
            "missing capture_id field: {output}"
        );
        assert!(
            output.contains("codec=H264"),
            "missing codec field: {output}"
        );
    }

    #[test]
    fn capture_metrics_separates_admission_skips_from_encoder_pressure_drops() {
        assert!(capture_metrics(&WindowsCaptureSnapshot::default()).is_none());

        let resolution = tungstn_media::VideoResolution::new(3840, 2160).expect("4k");
        let snapshot = WindowsCaptureSnapshot {
            resolution: Some(resolution),
            actual_fps_millihertz: 60_000,
            capture_arrivals: 500,
            admission_skips: 140,
            encoder_pressure_drops: 7,
            conversions: 353,
            submitted: 353,
            encoded: 350,
            delivered: 349,
            delivery_drops: 1,
            dropped: 8,
            ..Default::default()
        };
        let metrics = capture_metrics(&snapshot).expect("metrics with resolution");
        let pipeline = metrics.pipeline();
        assert_eq!(pipeline.capture_arrivals(), 500);
        assert_eq!(pipeline.admission_skips(), 140);
        assert_eq!(pipeline.ring_full_drops(), 7);
        assert_eq!(pipeline.conversions_submitted(), 353);
        assert_eq!(pipeline.conversions_completed(), 353);
        assert_eq!(pipeline.frames_submitted(), 353);
        assert_eq!(pipeline.outputs_ready(), 350);
        assert_eq!(pipeline.outputs_delivered(), 349);
        assert_eq!(pipeline.delivery_drops(), 1);
    }
}

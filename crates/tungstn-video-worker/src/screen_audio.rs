use tokio::{sync::mpsc, task::JoinHandle};
use tokio_util::sync::CancellationToken;
#[cfg(target_os = "linux")]
use tungstn_audio_linux::{
    PipeWireScreenAudioInventory as NativeScreenAudioInventory, ScreenAudioCaptureSession,
    ScreenAudioCaptureTarget,
};
#[cfg(target_os = "macos")]
use tungstn_audio_macos::{
    MacosScreenAudioInventory as NativeScreenAudioInventory, ScreenAudioCaptureSession,
    ScreenAudioCaptureTarget,
};
#[cfg(target_os = "windows")]
use tungstn_audio_windows::{
    ScreenAudioCaptureSession, ScreenAudioCaptureTarget,
    WindowsScreenAudioInventory as NativeScreenAudioInventory,
};
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use tungstn_media_worker_protocol::ScreenAudioCaptureStatus;
use tungstn_media_worker_protocol::{
    CaptureId, WorkerScreenAudioInventory, WorkerScreenAudioTarget,
};

#[derive(Debug)]
pub(crate) enum ScreenAudioTaskEvent {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    Status(ScreenAudioCaptureStatus),
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    Frame {
        sequence: u64,
        capture_timestamp_us: u64,
        samples: Box<[i16]>,
    },
    Fault,
}

pub(crate) struct ScreenAudioTaskHandle {
    capture_id: CaptureId,
    cancellation: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl ScreenAudioTaskHandle {
    pub(crate) fn spawn(
        capture_id: CaptureId,
        target: WorkerScreenAudioTarget,
        events: mpsc::Sender<(CaptureId, ScreenAudioTaskEvent)>,
    ) -> Self {
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let task_events = events.clone();
        let task = tokio::spawn(async move {
            let pipeline = tokio::spawn(run_capture(capture_id, target, task_cancellation, events));
            if pipeline.await.is_err() {
                let _ = task_events
                    .send((capture_id, ScreenAudioTaskEvent::Fault))
                    .await;
            }
        });
        Self {
            capture_id,
            cancellation,
            task: Some(task),
        }
    }

    pub(crate) const fn capture_id(&self) -> CaptureId {
        self.capture_id
    }

    pub(crate) fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub(crate) async fn join(mut self) {
        self.cancellation.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for ScreenAudioTaskHandle {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub(crate) async fn discover(
    generation: u64,
) -> Result<WorkerScreenAudioInventory, ScreenAudioWorkerError> {
    let inventory =
        tokio::task::spawn_blocking(move || NativeScreenAudioInventory::discover(generation))
            .await
            .map_err(|_| ScreenAudioWorkerError::InventoryTask)?
            .map_err(|_| ScreenAudioWorkerError::Inventory)?;
    let targets = inventory
        .available_targets()
        .map(|(source_id, target)| {
            WorkerScreenAudioTarget::new(source_id.clone(), target.target_object(), target.label())
                .map_err(|_| ScreenAudioWorkerError::Inventory)
        })
        .collect::<Result<Vec<_>, _>>()?;
    WorkerScreenAudioInventory::new(generation, inventory.candidates().to_vec(), targets)
        .map_err(|_| ScreenAudioWorkerError::Inventory)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
#[allow(
    clippy::unused_async,
    reason = "preserve the async platform discovery contract on unsupported audio backends"
)]
pub(crate) async fn discover(
    _generation: u64,
) -> Result<WorkerScreenAudioInventory, ScreenAudioWorkerError> {
    Err(ScreenAudioWorkerError::Inventory)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
async fn run_capture(
    capture_id: CaptureId,
    target: WorkerScreenAudioTarget,
    cancellation: CancellationToken,
    events: mpsc::Sender<(CaptureId, ScreenAudioTaskEvent)>,
) {
    if send_status(&events, capture_id, ScreenAudioCaptureStatus::Starting)
        .await
        .is_err()
    {
        return;
    }
    let Some(native_target) = ScreenAudioCaptureTarget::new(target.target_object(), target.label())
    else {
        let _ = events.send((capture_id, ScreenAudioTaskEvent::Fault)).await;
        return;
    };
    let mut capture = tokio::select! {
        biased;
        () = cancellation.cancelled() => {
            let _ = send_status(
                &events,
                capture_id,
                ScreenAudioCaptureStatus::Stopped,
            ).await;
            return;
        },
        capture = ScreenAudioCaptureSession::start(native_target) => match capture {
            Ok(capture) => capture,
            Err(_) => {
                let _ = events.send((capture_id, ScreenAudioTaskEvent::Fault)).await;
                return;
            }
        }
    };
    if send_status(&events, capture_id, ScreenAudioCaptureStatus::Capturing)
        .await
        .is_err()
    {
        let _ = capture.stop().await;
        return;
    }

    let mut failed = false;
    loop {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => break,
            frame = capture.recv() => {
                let Some(frame) = frame else {
                    failed = true;
                    break;
                };
                #[cfg(target_os = "macos")]
                if capture.take_silent_zero_permission_hint() {
                    tracing::warn!(
                        capture_id = capture_id.get(),
                        target_label = target.label(),
                        "macOS screen-audio tap received sustained digital silence while audio is active; check System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only"
                    );
                }
                let (sequence, capture_timestamp_us, samples) = frame.into_parts();
                if events.send((capture_id, ScreenAudioTaskEvent::Frame {
                    sequence,
                    capture_timestamp_us,
                    samples,
                }))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    }
    if capture.stop().await.is_err() {
        failed = true;
    }
    let event = if failed {
        ScreenAudioTaskEvent::Fault
    } else {
        ScreenAudioTaskEvent::Status(ScreenAudioCaptureStatus::Stopped)
    };
    let _ = events.send((capture_id, event)).await;
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
async fn run_capture(
    capture_id: CaptureId,
    _target: WorkerScreenAudioTarget,
    _cancellation: CancellationToken,
    events: mpsc::Sender<(CaptureId, ScreenAudioTaskEvent)>,
) {
    let _ = events.send((capture_id, ScreenAudioTaskEvent::Fault)).await;
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
async fn send_status(
    events: &mpsc::Sender<(CaptureId, ScreenAudioTaskEvent)>,
    capture_id: CaptureId,
    status: ScreenAudioCaptureStatus,
) -> Result<(), ()> {
    events
        .send((capture_id, ScreenAudioTaskEvent::Status(status)))
        .await
        .map_err(|_| ())
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum ScreenAudioWorkerError {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    InventoryTask,
    Inventory,
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use tungstn_audio_macos::{
        ScreenAudioCaptureTarget, UNSUPPORTED_MACOS_REASON, is_macos_14_2_or_later,
    };
    use tungstn_media::ScreenAudioSourceKind;

    use super::{ScreenAudioWorkerError, discover};

    #[tokio::test]
    async fn macos_discovery_returns_valid_worker_inventory() {
        let inventory = discover(7).await.expect("macOS screen-audio discovery");
        assert_eq!(inventory.generation(), 7);
        assert!(
            !inventory.candidates().is_empty(),
            "macOS discovery must expose at least the SystemOutput candidate"
        );

        let system = &inventory.candidates()[0];
        assert_eq!(system.id().as_str(), "macos:system");
        assert_eq!(system.kind(), ScreenAudioSourceKind::SystemOutput);

        if is_macos_14_2_or_later() {
            assert!(system.available());
            let target = inventory
                .resolve(system.id())
                .expect("macOS 14.2+ SystemOutput candidate must resolve to a capture target");
            assert!(
                ScreenAudioCaptureTarget::new(target.target_object(), target.label()).is_some(),
                "resolved worker target must validate against macOS target schema"
            );
        } else {
            assert!(!system.available());
            assert_eq!(system.unavailable_reason(), Some(UNSUPPORTED_MACOS_REASON));
            assert!(inventory.resolve(system.id()).is_none());
        }
    }

    #[tokio::test]
    async fn macos_discovery_rejects_zero_generation() {
        assert!(matches!(
            discover(0).await,
            Err(ScreenAudioWorkerError::Inventory)
        ));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use tungstn_audio_linux::{SYSTEM_AUDIO_LABEL, ScreenAudioCaptureTarget};
    use tungstn_media::ScreenAudioSourceKind;

    use super::{ScreenAudioWorkerError, discover};

    #[tokio::test]
    async fn linux_discovery_rejects_zero_generation() {
        assert!(matches!(
            discover(0).await,
            Err(ScreenAudioWorkerError::Inventory)
        ));
    }

    #[tokio::test]
    #[ignore = "requires a running PipeWire user session"]
    async fn linux_discovery_returns_valid_worker_inventory() {
        let inventory = discover(7).await.expect("Linux screen-audio discovery");
        assert_eq!(inventory.generation(), 7);
        assert!(
            !inventory.candidates().is_empty(),
            "Linux discovery must expose at least the SystemOutput candidate"
        );

        let system = &inventory.candidates()[0];
        assert_eq!(system.id().as_str(), "pw-7-system");
        assert_eq!(system.kind(), ScreenAudioSourceKind::SystemOutput);
        assert_eq!(system.label(), SYSTEM_AUDIO_LABEL);
        assert!(!system.suggested());

        if system.available() {
            let target = inventory
                .resolve(system.id())
                .expect("available Linux SystemOutput candidate must resolve to a capture target");
            assert!(
                ScreenAudioCaptureTarget::new(target.target_object(), target.label()).is_some(),
                "resolved worker target must validate against Linux target schema"
            );
        } else {
            assert!(system.unavailable_reason().is_some());
            assert!(inventory.resolve(system.id()).is_none());
        }
    }
}

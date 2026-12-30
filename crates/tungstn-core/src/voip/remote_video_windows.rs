//! SDK decoded receive through bounded, immutable Windows mappings or shared D3D textures.
//! CPU conversion runs off the voice/decoder callback; only native decoder surfaces report GPU use.
use super::remote_video_decoder_windows::WorkerFrame;
use super::remote_video_telemetry::PresentationTelemetry;
use livekit::webrtc::native::external_video_decoder::NativeDecodedFrame;
use livekit::webrtc::video_frame::{BoxVideoFrame, VideoBuffer};
use std::{
    collections::{HashMap, VecDeque},
    env, io,
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_PROTOCOL_VERSION,
    leases::LeaseBudget,
    windows::{Color, Frame, MAX_CPU_PIXELS, Release, i420_size},
    windows_transport::{self as transport, Connection, Pixels},
};

#[derive(Clone, Default)]
pub(super) struct NativeRemoteVideoPresenter {
    endpoint: Option<(String, u32, [u8; 16])>,
}
impl NativeRemoteVideoPresenter {
    pub(super) fn from_environment() -> Self {
        let endpoint = env::var("TUNGSTN_PRESENTATION_PIPE")
            .ok()
            .zip(
                env::var("TUNGSTN_PRESENTATION_PID")
                    .ok()
                    .and_then(|pid| pid.parse().ok()),
            )
            .zip(crate::desktop_bootstrap::presentation_nonce())
            .map(|((path, pid), nonce)| (path, pid, nonce));
        Self { endpoint }
    }
    pub(super) fn worker(&self, track: String) -> NativeRemoteVideoPresentationWorker {
        let Some((path, pid, nonce)) = self.endpoint.clone() else {
            let result = NativeRemoteVideoPresentationWorker::default();
            result
                .diagnostics
                .update(|data| data.failure = Some("transport_unavailable".into()));
            return result;
        };
        let wakeup = match transport::Wakeup::new() {
            Ok(wakeup) => wakeup,
            Err(error) => {
                tracing::warn!(%error, "Windows presentation wakeup unavailable");
                let result = NativeRemoteVideoPresentationWorker::default();
                result
                    .diagnostics
                    .update(|data| data.failure = Some("transport_unavailable".into()));
                return result;
            }
        };
        let shared = Arc::new(Shared {
            diagnostics: PresentationTelemetry::default(),
            queue: Mutex::default(),
            wakeup,
        });
        let mut result = NativeRemoteVideoPresentationWorker {
            diagnostics: shared.diagnostics.clone(),
            inner: None,
        };
        let worker = shared.clone();
        match thread::Builder::new()
            .name("windows-video-present".into())
            .spawn(move || run(worker, path, pid, nonce, track))
        {
            Ok(thread) => {
                result.inner = Some(Arc::new(Worker {
                    shared,
                    thread: Mutex::new(Some(thread)),
                }))
            }
            Err(error) => {
                result
                    .diagnostics
                    .update(|data| data.failure = Some("worker_unavailable".into()));
                tracing::warn!(%error, "Windows presentation worker could not start");
            }
        }
        result
    }
}

#[derive(Default)]
struct Queue {
    closed: bool,
    frames: VecDeque<Queued>,
}
struct Shared {
    diagnostics: PresentationTelemetry,
    queue: Mutex<Queue>,
    wakeup: transport::Wakeup,
}
struct Queued {
    frame: BoxVideoFrame,
    clock_us: i64,
    monotonic_us: i64,
    epoch_us: i64,
}
struct Worker {
    shared: Arc<Shared>,
    thread: Mutex<Option<thread::JoinHandle<()>>>,
}
#[derive(Clone, Default)]
pub(super) struct NativeRemoteVideoPresentationWorker {
    diagnostics: PresentationTelemetry,
    inner: Option<Arc<Worker>>,
}
impl NativeRemoteVideoPresentationWorker {
    pub(super) fn diagnostics(&self) -> PresentationTelemetry {
        self.diagnostics.clone()
    }
    pub(super) fn submit(&self, frame: BoxVideoFrame) {
        self.diagnostics.update(|data| data.arrivals += 1);
        let Some(inner) = &self.inner else {
            return;
        };
        let queued = Queued {
            frame,
            clock_us: livekit::webrtc::native::time_micros(),
            monotonic_us: transport::monotonic_us(),
            epoch_us: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |time| time.as_micros().try_into().unwrap_or(i64::MAX)),
        };
        {
            let mut queue = inner
                .shared
                .queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if queue.closed {
                return;
            }
            if queue.frames.len() >= 2 {
                queue.frames.pop_front();
                self.diagnostics.update(|data| data.dropped += 1);
            }
            queue.frames.push_back(queued);
        }
        inner.shared.wakeup.signal();
    }
    pub(super) fn close(&self) {
        if let Some(inner) = &self.inner {
            inner.close();
        }
    }
}
impl Worker {
    fn close(&self) {
        {
            let mut queue = self
                .shared
                .queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            queue.closed = true;
            queue.frames.clear();
        }
        self.shared.wakeup.signal();
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.close();
        if let Some(thread) = self
            .thread
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            let _ = thread.join();
        }
    }
}
fn budget() -> &'static Mutex<LeaseBudget> {
    static BUDGET: OnceLock<Mutex<LeaseBudget>> = OnceLock::new();
    BUDGET.get_or_init(Mutex::default)
}
struct Reservation {
    generation: u64,
    token: u64,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        budget()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .release(self.generation, self.token);
    }
}
struct Exported {
    _pixels: Option<Pixels>,
    native: Option<Arc<dyn NativeDecodedFrame>>,
    _reservation: Reservation,
    diagnostics: PresentationTelemetry,
    size: u64,
    sent: Instant,
}
impl Drop for Exported {
    fn drop(&mut self) {
        self.diagnostics.update(|data| {
            data.live_leases = data.live_leases.saturating_sub(1);
            data.live_bytes = data.live_bytes.saturating_sub(self.size);
        });
    }
}

fn run(shared: Arc<Shared>, path: String, pid: u32, nonce: [u8; 16], track: String) {
    let generation = || {
        u64::from_le_bytes(
            uuid::Uuid::new_v4().as_bytes()[..8]
                .try_into()
                .expect("eight bytes"),
        )
        .max(1)
    };
    let mut epoch = generation();
    let mut token = 0_u64;
    let mut connection: Option<Connection> = None;
    let mut exported: HashMap<u64, Exported> = HashMap::new();
    let mut retry_at = Instant::now();
    loop {
        let queued = {
            let mut queue = shared
                .queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if queue.closed {
                break;
            }
            let newest = queue.frames.pop_back();
            shared
                .diagnostics
                .update(|data| data.dropped += queue.frames.len() as u64);
            queue.frames.clear();
            newest
        };
        if let Some(pipe) = &connection {
            let mut disconnected = false;
            loop {
                match pipe.receive::<Release>() {
                    Ok(release) if release.valid(&nonce) && release.generation == epoch => {
                        if let Some(frame) = exported.remove(&release.token) {
                            let native = frame
                                .native
                                .as_ref()
                                .and_then(|v| v.as_any().downcast_ref::<WorkerFrame>());
                            if release.import_failed {
                                shared.diagnostics.update(|data| {
                                    data.import_failures += 1;
                                    data.failure = Some("import_failed".into());
                                });
                                if let Some(native) = native {
                                    native.import_failed();
                                }
                            } else if release.import_succeeded {
                                shared.diagnostics.update(|data| {
                                    data.import_device = release.import_device.clone();
                                    data.failure = None;
                                });
                            }
                        }
                    }
                    Ok(_) => {
                        disconnected = true;
                        break;
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => {
                        disconnected = true;
                        break;
                    }
                }
            }
            if disconnected
                || exported
                    .values()
                    .any(|frame| frame.sent.elapsed() > Duration::from_secs(5))
            {
                // Every export is an independent immutable allocation, never a recycled
                // decoder reference surface. The addon's duplicate NT handle and Electron's
                // imported resource keep GPU allocations alive after producer/worker exit.
                // The addon retains its global budget until allReferencesReleased.
                for frame in exported.values() {
                    if let Some(native) = frame
                        .native
                        .as_ref()
                        .and_then(|v| v.as_any().downcast_ref::<WorkerFrame>())
                    {
                        native.import_failed();
                    }
                }
                connection = None;
                exported.clear();
                epoch = generation();
                retry_at = Instant::now() + Duration::from_secs(1);
                shared.diagnostics.update(|data| {
                    data.transport_failures += 1;
                    data.failure = Some("release_timeout_or_disconnect".into());
                });
            }
        }
        let Some(queued) = queued else {
            if let Some(pipe) = &connection {
                if let Ok(read_ev) = pipe.read_event() {
                    let _ = transport::wait_many(
                        &[shared.wakeup.as_handle(), read_ev],
                        Duration::from_millis(50),
                    );
                } else {
                    let _ = transport::wait_many(
                        &[shared.wakeup.as_handle()],
                        Duration::from_millis(50),
                    );
                }
            } else {
                let timeout = retry_at
                    .checked_duration_since(Instant::now())
                    .filter(|remaining| !remaining.is_zero())
                    .map_or(Duration::from_millis(50), |remaining| {
                        remaining.min(Duration::from_millis(50))
                    });
                let _ = transport::wait_many(&[shared.wakeup.as_handle()], timeout);
            }
            continue;
        };
        if Instant::now() < retry_at {
            continue;
        }
        if connection.is_none() {
            match Connection::connect(&path, pid) {
                Ok(pipe) => connection = Some(pipe),
                Err(error) => {
                    shared.diagnostics.update(|data| {
                        data.transport_failures += 1;
                        data.failure = Some("transport_unavailable".into());
                    });
                    tracing::debug!(%error, "Windows presentation unavailable; retrying");
                    retry_at = Instant::now() + Duration::from_secs(1);
                    continue;
                }
            }
        }
        let Some(next) = token.checked_add(1) else {
            break;
        };
        token = next;
        let width = queued.frame.buffer.width();
        let height = queued.frame.buffer.height();
        if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_CPU_PIXELS {
            shared.diagnostics.update(|data| {
                data.preparation_failures += 1;
                data.failure = Some("cpu_resolution_budget".into());
            });
            continue;
        }
        let native = queued
            .frame
            .buffer
            .as_native()
            .and_then(|buffer| buffer.external_frame());
        let worker = native
            .as_ref()
            .and_then(|owner| owner.as_any().downcast_ref::<WorkerFrame>());
        if worker.is_some_and(|frame| !frame.valid()) {
            continue;
        }
        let size = worker.map_or_else(|| i420_size(width, height), |frame| frame.descriptor.size);
        if !budget()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .reserve(epoch, token, &track, size)
        {
            shared.diagnostics.update(|data| data.dropped += 1);
            continue;
        }
        let reservation = Reservation {
            generation: epoch,
            token,
        };
        let started = Instant::now();
        let pixels = match if worker.is_none() {
            pack_i420_pixels(&queued.frame).map(Some)
        } else {
            Ok(None)
        } {
            Ok(pixels) => pixels,
            Err(error) => {
                shared.diagnostics.update(|data| {
                    data.preparation_failures += 1;
                    data.failure = Some("preparation_failed".into());
                });
                tracing::debug!(%error, "Windows CPU frame preparation failed");
                continue;
            }
        };
        let cpu_readback = worker.is_none() && queued.frame.buffer.as_native().is_some();
        let texture = worker
            .and_then(|frame| frame.descriptor.texture.clone())
            .map(|mut texture| {
                texture.nt_handle = worker.expect("native frame").handle();
                texture
            });
        let frame = Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce,
            generation: epoch,
            token,
            track_id: track.clone(),
            width,
            height,
            rotation: queued.frame.rotation as u32,
            color: worker.map_or_else(Color::default, |frame| frame.descriptor.color.clone()),
            preparation_us: worker.map_or_else(
                || started.elapsed().as_micros().try_into().unwrap_or(u32::MAX),
                |frame| frame.descriptor.preparation_us,
            ),
            cpu_readback,
            webrtc_deadline_us: queued.frame.timestamp_us,
            webrtc_clock_us: queued.clock_us,
            decode_monotonic_us: queued.monotonic_us,
            decode_epoch_us: queued.epoch_us,
            mapping_handle: pixels.as_ref().map_or(0, Pixels::handle),
            texture,
            size,
        };
        if frame.validate(&nonce).is_ok()
            && connection
                .as_ref()
                .is_some_and(|pipe| pipe.send(&frame).is_ok())
        {
            let preparation_path = if let Some(worker_frame) = worker {
                if worker_frame
                    .descriptor
                    .texture
                    .as_ref()
                    .is_some_and(|texture| texture.cpu_upload)
                {
                    "cpu-upload"
                } else {
                    "gpu-conversion"
                }
            } else if cpu_readback {
                "cpu-readback"
            } else {
                "cpu-frame"
            };
            shared.diagnostics.update(|data| {
                data.submitted += 1;
                data.live_leases += 1;
                data.live_bytes += size;
                data.preparation_path = Some(preparation_path.into());
                data.failure = None;
            });
            exported.insert(
                token,
                Exported {
                    _pixels: pixels,
                    native,
                    _reservation: reservation,
                    diagnostics: shared.diagnostics.clone(),
                    size,
                    sent: Instant::now(),
                },
            );
        } else {
            shared.diagnostics.update(|data| {
                data.transport_failures += 1;
                data.failure = Some("transport_unavailable".into());
            });
        }
    }
}

fn pack_i420_pixels(frame: &BoxVideoFrame) -> io::Result<Pixels> {
    let converted_i420 = frame
        .buffer
        .as_i420()
        .is_none()
        .then(|| frame.buffer.to_i420());
    let source = frame
        .buffer
        .as_i420()
        .or(converted_i420.as_ref())
        .ok_or_else(|| io::Error::other("decoded frame could not be converted to I420"))?;
    if source.width() != frame.buffer.width() || source.height() != frame.buffer.height() {
        return Err(io::Error::other("decoded conversion changed dimensions"));
    }
    let (y, u, v) = source.data();
    let (ys, us, vs) = source.strides();
    Pixels::from_i420_planes(
        source.width(),
        source.height(),
        y,
        ys as usize,
        u,
        us as usize,
        v,
        vs as usize,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use livekit::webrtc::video_frame::{BoxVideoBuffer, I420Buffer, VideoFrame, VideoRotation};
    use tungstn_media_presentation_protocol::windows_transport::Listener;

    #[test]
    fn pack_i420_pixels_borrows_i420_buffer_directly_into_read_only_mapping() {
        let mut buffer = I420Buffer::with_strides(6, 4, 16, 8, 8);
        let (y, u, v) = buffer.data_mut();
        for row in 0..4 {
            for col in 0..6 {
                y[row * 16 + col] = (10 + row * 6 + col) as u8;
            }
        }
        for row in 0..2 {
            for col in 0..3 {
                u[row * 8 + col] = (100 + row * 3 + col) as u8;
                v[row * 8 + col] = (200 + row * 3 + col) as u8;
            }
        }
        let boxed: BoxVideoBuffer = Box::new(buffer);
        let frame = VideoFrame::new(VideoRotation::VideoRotation0, boxed);
        let pixels = pack_i420_pixels(&frame).expect("pack I420 directly into Pixels");

        let path = format!(
            r"\\.\pipe\tungstn-present-core-i420-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        let listener = Listener::new(&path, true).expect("listener");
        let _client = Connection::connect(&path, std::process::id()).expect("client");
        let server = listener
            .accept()
            .unwrap_or_else(|(_, error)| panic!("accept failed: {error}"));
        let actual = server
            .read_pixels(pixels.handle(), i420_size(6, 4))
            .expect("read packed I420 pixels");
        let mut expected = Vec::with_capacity(i420_size(6, 4) as usize);
        expected.extend(10_u8..34);
        expected.extend(100_u8..106);
        expected.extend(200_u8..206);
        assert_eq!(actual, expected);
    }

    #[test]
    fn worker_wakes_immediately_on_frame_submission_and_release() {
        let path = format!(
            r"\\.\pipe\tungstn-present-core-wakeup-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        let mut listener = Listener::new(&path, true).expect("listener");
        let nonce = [0x33; 16];
        let presenter = NativeRemoteVideoPresenter {
            endpoint: Some((path, std::process::id(), nonce)),
        };
        let worker = presenter.worker("track-wakeup".into());

        let frame = VideoFrame::new(
            VideoRotation::VideoRotation0,
            Box::new(I420Buffer::new(4, 4)) as BoxVideoBuffer,
        );
        let started = Instant::now();
        worker.submit(frame);

        let accept_ev = listener.accept_event().expect("accept event");
        assert_eq!(
            transport::wait_many(&[accept_ev], Duration::from_secs(2)).expect("accept wait"),
            Some(0)
        );
        let server = listener
            .accept()
            .unwrap_or_else(|(_, error)| panic!("accept failed: {error}"));
        let read_ev = server.read_event().expect("read event");
        assert_eq!(
            transport::wait_many(&[read_ev], Duration::from_secs(2)).expect("frame wait"),
            Some(0)
        );
        let received: Frame = server.receive().expect("frame received");
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(received.width, 4);
        assert_eq!(received.height, 4);

        // Send release with import_succeeded + import_device and verify worker records diagnostics
        // and reclaims the live lease promptly without waiting 5s.
        let release_started = Instant::now();
        let mut release = received.release();
        release.import_succeeded = true;
        release.import_device = Some("pci:10de:2520".into());
        server.send(&release).expect("send release");
        while worker.diagnostics().snapshot().live_leases > 0 {
            assert!(
                release_started.elapsed() < Duration::from_secs(1),
                "worker did not reclaim release promptly via read_event wakeup"
            );
            thread::sleep(Duration::from_millis(2));
        }
        let diag = worker.diagnostics().snapshot();
        assert_eq!(diag.import_device.as_deref(), Some("pci:10de:2520"));
        assert_eq!(diag.import_failures, 0);

        // Submit a second frame and verify import_failed increments import_failures.
        let frame2 = VideoFrame::new(
            VideoRotation::VideoRotation0,
            Box::new(I420Buffer::new(4, 4)) as BoxVideoBuffer,
        );
        worker.submit(frame2);
        let read_ev2 = server.read_event().expect("read event 2");
        assert_eq!(
            transport::wait_many(&[read_ev2], Duration::from_secs(2)).expect("frame 2 wait"),
            Some(0)
        );
        let received2: Frame = server.receive().expect("frame 2 received");
        let mut failed_release = received2.release();
        failed_release.import_failed = true;
        server.send(&failed_release).expect("send failed release");
        let fail_started = Instant::now();
        while worker.diagnostics().snapshot().import_failures == 0 {
            assert!(
                fail_started.elapsed() < Duration::from_secs(1),
                "worker did not record import_failed promptly"
            );
            thread::sleep(Duration::from_millis(2));
        }
        let diag2 = worker.diagnostics().snapshot();
        assert_eq!(diag2.import_failures, 1);
        assert_eq!(diag2.failure.as_deref(), Some("import_failed"));

        worker.close();
    }
}

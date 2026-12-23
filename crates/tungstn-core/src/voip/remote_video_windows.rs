//! SDK decoded receive through bounded, immutable Windows mappings or shared D3D textures.
//! CPU conversion runs off the voice/decoder callback; only native decoder surfaces report GPU use.
use super::remote_video_decoder_windows::WorkerFrame;
use super::remote_video_telemetry::PresentationTelemetry;
use livekit::webrtc::native::external_video_decoder::NativeDecodedFrame;
use livekit::webrtc::video_frame::{BoxVideoFrame, VideoBuffer};
use std::{
    collections::{HashMap, VecDeque},
    env, io,
    sync::{Arc, Condvar, Mutex, OnceLock},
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
        let shared = Arc::new(Shared::default());
        let mut result = NativeRemoteVideoPresentationWorker {
            diagnostics: shared.diagnostics.clone(),
            inner: None,
        };
        let Some((path, pid, nonce)) = self.endpoint.clone() else {
            result
                .diagnostics
                .update(|data| data.failure = Some("transport_unavailable".into()));
            return result;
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
#[derive(Default)]
struct Shared {
    diagnostics: PresentationTelemetry,
    queue: Mutex<Queue>,
    ready: Condvar,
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
        inner.shared.ready.notify_one();
    }
    pub(super) fn close(&self) {
        if let Some(inner) = &self.inner {
            inner.close();
        }
    }
}
impl Worker {
    fn close(&self) {
        let mut queue = self
            .shared
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        queue.closed = true;
        queue.frames.clear();
        self.shared.ready.notify_one();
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
            if queue.frames.is_empty() {
                queue = shared
                    .ready
                    .wait_timeout(queue, Duration::from_millis(5))
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .0;
            }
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
                        if let Some(frame) = exported.remove(&release.token)
                            && release.import_failed
                            && let Some(native) = frame
                                .native
                                .as_ref()
                                .and_then(|v| v.as_any().downcast_ref::<WorkerFrame>())
                        {
                            native.import_failed();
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
            pack_i420(&queued.frame)
                .and_then(|bytes| Pixels::new(&bytes))
                .map(Some)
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
            shared.diagnostics.update(|data| {
                data.submitted += 1;
                data.live_leases += 1;
                data.live_bytes += size;
                data.preparation_path = Some(
                    if worker.is_some() {
                        "gpu-conversion"
                    } else if cpu_readback {
                        "cpu-readback"
                    } else {
                        "cpu-frame"
                    }
                    .into(),
                );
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

fn pack_i420(frame: &BoxVideoFrame) -> io::Result<Vec<u8>> {
    let source = frame.buffer.to_i420();
    if source.width() != frame.buffer.width() || source.height() != frame.buffer.height() {
        return Err(io::Error::other("decoded conversion changed dimensions"));
    }
    let width = source.width() as usize;
    let height = source.height() as usize;
    let (y, u, v) = source.data();
    let (ys, us, vs) = source.strides();
    let mut bytes = Vec::with_capacity(i420_size(source.width(), source.height()) as usize);
    for (data, stride, columns, rows) in [
        (y, ys, width, height),
        (u, us, width.div_ceil(2), height.div_ceil(2)),
        (v, vs, width.div_ceil(2), height.div_ceil(2)),
    ] {
        let stride = stride as usize;
        if stride < columns {
            return Err(io::Error::other("invalid decoded plane stride"));
        }
        for row in 0..rows {
            let start = row * stride;
            bytes.extend_from_slice(
                data.get(start..start + columns)
                    .ok_or_else(|| io::Error::other("short decoded plane"))?,
            );
        }
    }
    Ok(bytes)
}

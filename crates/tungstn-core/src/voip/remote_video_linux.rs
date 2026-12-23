//! Linux decoded-frame presentation. Conversion and IPC run off the room/decoder task.
//!
//! The compatibility path copies software I420 into an immutable memfd. It never reports
//! hardware decode or zero-copy. Native worker frames keep their AVFrame lease through the
//! SDK and Electron release loop without calling ToI420().

use std::{
    collections::{HashMap, VecDeque},
    env, io,
    os::fd::{AsFd, OwnedFd},
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use super::{
    remote_video_decoder::{SdkUploader, WorkerFrame},
    remote_video_diagnostics::PresentationTelemetry,
};
use livekit::webrtc::{
    native::external_video_decoder::NativeDecodedFrame,
    video_frame::{BoxVideoFrame, VideoBuffer},
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_PROTOCOL_VERSION,
    leases::LeaseBudget,
    linux::{Color, Frame, MAX_CPU_PIXELS, Preparation, Release, Surface, i420_size},
    transport,
};

const MAX_PENDING: usize = 2;
const RELEASE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Default)]
pub(super) struct NativeRemoteVideoPresenter {
    endpoint: Option<(PathBuf, [u8; 16])>,
}

impl NativeRemoteVideoPresenter {
    pub(super) fn from_environment() -> Self {
        let endpoint = env::var_os("TUNGSTN_PRESENTATION_SOCKET")
            .zip(crate::desktop_bootstrap::presentation_nonce())
            .map(|(path, nonce)| (PathBuf::from(path), nonce));
        Self { endpoint }
    }

    pub(super) fn worker(&self, track_id: String) -> NativeRemoteVideoPresentationWorker {
        let Some((path, nonce)) = self.endpoint.clone() else {
            let worker = NativeRemoteVideoPresentationWorker::default();
            worker
                .diagnostics
                .update(|data| data.failure = Some("transport_unavailable".into()));
            return worker;
        };
        let wakeup = match transport::Wakeup::new() {
            Ok(wakeup) => wakeup,
            Err(error) => {
                tracing::warn!(%error, "Linux presentation wakeup unavailable");
                let worker = NativeRemoteVideoPresentationWorker::default();
                worker
                    .diagnostics
                    .update(|data| data.failure = Some("transport_unavailable".into()));
                return worker;
            }
        };
        let shared = Arc::new(Shared {
            diagnostics: PresentationTelemetry::default(),
            queue: Mutex::default(),
            wakeup,
        });
        let worker = Arc::clone(&shared);
        match thread::Builder::new()
            .name("linux-video-present".into())
            .spawn(move || run(worker, path, nonce, track_id))
        {
            Ok(thread) => NativeRemoteVideoPresentationWorker {
                diagnostics: shared.diagnostics.clone(),
                inner: Some(Arc::new(Worker {
                    shared,
                    thread: Mutex::new(Some(thread)),
                })),
            },
            Err(error) => {
                tracing::warn!(%error, "Linux presentation worker could not start");
                NativeRemoteVideoPresentationWorker::default()
            }
        }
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
                .map_or(0, |time| {
                    i64::try_from(time.as_micros()).unwrap_or(i64::MAX)
                }),
        };
        let mut queue = inner
            .shared
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if queue.closed {
            return;
        }
        if queue.frames.len() >= MAX_PENDING {
            self.diagnostics.update(|data| data.dropped += 1);
            queue.frames.pop_front();
        }
        queue.frames.push_back(queued);
        drop(queue);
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
        let mut queue = self
            .shared
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        queue.closed = true;
        queue.frames.clear();
        drop(queue);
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

fn global_budget() -> &'static Mutex<LeaseBudget> {
    static BUDGET: OnceLock<Mutex<LeaseBudget>> = OnceLock::new();
    BUDGET.get_or_init(Mutex::default)
}

struct Reservation {
    generation: u64,
    token: u64,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        global_budget()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .release(self.generation, self.token);
    }
}
struct Exported {
    diagnostics: PresentationTelemetry,
    bytes: u64,
    _reservation: Reservation,
    _fds: Vec<OwnedFd>,
    owner: Option<Arc<dyn NativeDecodedFrame>>,
    sent: Instant,
}

impl Drop for Exported {
    fn drop(&mut self) {
        self.diagnostics.update(|data| {
            data.live_leases = data.live_leases.saturating_sub(1);
            data.live_fds = data.live_fds.saturating_sub(self._fds.len() as u64);
            data.live_bytes = data.live_bytes.saturating_sub(self.bytes);
        });
    }
}

fn run(shared: Arc<Shared>, path: PathBuf, nonce: [u8; 16], track: String) {
    let mut generation = new_generation();
    let mut token = 0_u64;
    let mut socket = None;
    let mut exported: HashMap<u64, Exported> = HashMap::new();
    let mut retry_at = Instant::now();
    let mut reported_error = false;
    let mut uploader = SdkUploader::default();
    loop {
        shared.wakeup.drain();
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
        if let Some(fd) = &socket {
            let failed = drain_releases(fd, &nonce, generation, &mut exported).is_err();
            if failed
                || exported
                    .values()
                    .any(|frame| frame.sent.elapsed() > RELEASE_TIMEOUT)
            {
                if let Some(socket) = socket.take() {
                    retire(socket, nonce, generation, std::mem::take(&mut exported));
                }
                shared.diagnostics.update(|data| {
                    data.transport_failures += 1;
                    data.failure = Some("release_timeout_or_disconnect".into());
                });
                generation = new_generation();
                retry_at = Instant::now() + Duration::from_secs(1);
            }
        }
        if let Err(error) = uploader.poll() {
            shared.diagnostics.update(|data| {
                data.preparation_failures += 1;
                data.failure = Some("upload_unavailable".into());
            });
            tracing::debug!(%error, "SDK upload unavailable; retaining CPU presentation");
        }
        let Some(queued) = queued else {
            if let Some(fd) = &socket {
                let _ = transport::wait_readable_many(&[shared.wakeup.as_fd(), fd.as_fd()], 50);
            } else {
                let timeout_ms =
                    retry_at
                        .checked_duration_since(Instant::now())
                        .map_or(5, |remaining| {
                            i64::try_from(remaining.as_millis())
                                .unwrap_or(5)
                                .clamp(1, 5)
                        });
                let _ = transport::wait_readable_many(&[shared.wakeup.as_fd()], timeout_ms);
            }
            continue;
        };
        if Instant::now() < retry_at {
            continue;
        }
        if socket.is_none() {
            match transport::connect(&path) {
                Ok(fd) => {
                    socket = Some(fd);
                    reported_error = false;
                }
                Err(error) => {
                    shared.diagnostics.update(|data| {
                        data.transport_failures += 1;
                        data.failure = Some("transport_unavailable".into());
                    });
                    if !reported_error {
                        tracing::warn!(%error, track, "Linux presentation unavailable; retrying");
                        reported_error = true;
                    }
                    retry_at = Instant::now() + Duration::from_secs(1);
                    continue;
                }
            }
        }
        let Some(next) = token.checked_add(1) else {
            break;
        };
        token = next;
        let mut native = queued
            .frame
            .buffer
            .as_native()
            .and_then(|buffer| buffer.external_frame());
        let worker_frame = native
            .as_ref()
            .and_then(|owner| owner.as_any().downcast_ref::<WorkerFrame>());
        if worker_frame.is_some_and(|frame| !frame.valid()) {
            continue;
        }
        let Ok(mut size) = allocation_size(&queued, worker_frame) else {
            continue;
        };
        // Reserve before copying software pixels, including when retired GPU leases have
        // exhausted the global budget. Failed preparation returns the reservation by RAII.
        if !global_budget()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .reserve(generation, token, &track, size)
        {
            shared.diagnostics.update(|data| data.dropped += 1);
            continue;
        }
        let reservation = Reservation { generation, token };
        let result = prepare(&queued, worker_frame, &track, nonce, generation, token);
        let (mut frame, mut fds) = match result {
            Ok(result) => result,
            Err(error) => {
                shared.diagnostics.update(|data| {
                    data.preparation_failures += 1;
                    data.failure = Some("preparation_failed".into());
                });
                if !reported_error {
                    tracing::warn!(%error, track, "Linux presentation preparation failed");
                    reported_error = true;
                }
                continue;
            }
        };
        if worker_frame.is_none() {
            match prepare_upload(&mut uploader, &frame, &fds) {
                Ok(Some(uploaded)) => {
                    frame = uploaded.frame;
                    fds = uploaded.fds;
                    size = uploaded.bytes;
                    native = Some(uploaded.owner);
                }
                Ok(None) => {}
                Err(error) => {
                    shared
                        .diagnostics
                        .update(|data| data.preparation_failures += 1);
                    tracing::debug!(%error, "SDK upload failed; retaining CPU presentation");
                }
            }
        }
        if frame.validate(&nonce, fds.len()) != Ok(size) {
            continue;
        }
        let rights = fds.iter().map(AsFd::as_fd).collect::<Vec<_>>();
        if let Some(fd) = &socket
            && transport::send(fd, &frame, &rights).is_ok()
        {
            shared.diagnostics.update(|data| {
                data.submitted += 1;
                data.live_leases += 1;
                data.live_fds += fds.len() as u64;
                data.live_bytes += size;
                data.preparation_path = Some(
                    match frame.preparation {
                        Preparation::Direct => "direct",
                        Preparation::GpuConversion => "gpu-conversion",
                        Preparation::CpuUpload => "cpu-upload",
                        Preparation::CpuReadback => "cpu-readback",
                        Preparation::CpuFrame => "cpu-frame",
                    }
                    .into(),
                );
                data.failure = None;
            });
            exported.insert(
                token,
                Exported {
                    diagnostics: shared.diagnostics.clone(),
                    bytes: size,
                    _reservation: reservation,
                    _fds: fds,
                    owner: native,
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
    if let Some(socket) = socket {
        retire(socket, nonce, generation, exported);
    }
}

fn allocation_size(queued: &Queued, native: Option<&WorkerFrame>) -> Result<u64, &'static str> {
    if let Some(native) = native {
        return native
            .descriptor
            .validate(&native.descriptor.nonce, native.fds.len());
    }
    let width = queued.frame.buffer.width();
    let height = queued.frame.buffer.height();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_CPU_PIXELS {
        return Err("CPU presentation resolution budget exceeded");
    }
    Ok(i420_size(width, height))
}

fn drain_releases(
    socket: &OwnedFd,
    nonce: &[u8; 16],
    generation: u64,
    exported: &mut HashMap<u64, Exported>,
) -> io::Result<()> {
    loop {
        match transport::receive::<Release>(socket) {
            Ok((release, rights)) if rights.is_empty() && release.valid(nonce) => {
                if release.generation == generation {
                    release_export(exported, &release);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
            Err(error) => return Err(error),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid presentation release",
                ));
            }
        }
    }
}

struct PreparedUpload {
    frame: Frame,
    fds: Vec<OwnedFd>,
    owner: Arc<dyn NativeDecodedFrame>,
    bytes: u64,
}

fn prepare_upload(
    uploader: &mut SdkUploader,
    source: &Frame,
    pixels: &[OwnedFd],
) -> Result<Option<PreparedUpload>, String> {
    let Some(owner) = uploader.upload(source, pixels)? else {
        return Ok(None);
    };
    let mut frame = owner.descriptor.clone();
    let bytes = frame
        .validate(&frame.nonce, owner.fds.len())
        .map_err(str::to_owned)?;
    let fds = owner
        .fds
        .iter()
        .map(OwnedFd::try_clone)
        .collect::<io::Result<Vec<_>>>()
        .map_err(|error| error.to_string())?;
    // Preserve presentation identity. Worker release still uses the owner's private token.
    frame.nonce = source.nonce;
    frame.generation = source.generation;
    frame.token = source.token;
    frame.track_id.clone_from(&source.track_id);
    frame.preparation_us = frame.preparation_us.saturating_add(source.preparation_us);
    if !global_budget()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .resize(source.generation, source.token, bytes)
    {
        return Ok(None);
    }
    Ok(Some(PreparedUpload {
        frame,
        fds,
        owner,
        bytes,
    }))
}

fn prepare(
    queued: &Queued,
    native: Option<&WorkerFrame>,
    track: &str,
    nonce: [u8; 16],
    generation: u64,
    token: u64,
) -> io::Result<(Frame, Vec<OwnedFd>)> {
    let (mut frame, fds) = if let Some(native) = native {
        let fds = native
            .fds
            .iter()
            .map(OwnedFd::try_clone)
            .collect::<io::Result<Vec<_>>>()?;
        (native.descriptor.clone(), fds)
    } else {
        let width = queued.frame.buffer.width();
        let height = queued.frame.buffer.height();
        if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_CPU_PIXELS {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "CPU presentation resolution budget exceeded",
            ));
        }
        let started = Instant::now();
        let pixels = transport::sealed_pixels(&pack_i420(&queued.frame)?)?;
        (
            Frame {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce,
                generation,
                token,
                track_id: track.into(),
                width,
                height,
                visible: [0, 0, width, height],
                rotation: queued.frame.rotation as u32,
                color: Color::default(),
                source_pixel_format: tungstn_media_presentation_protocol::linux::DRM_I420,
                preparation: Preparation::CpuFrame,
                preparation_us: u32::try_from(started.elapsed().as_micros()).unwrap_or(u32::MAX),
                webrtc_deadline_us: 0,
                webrtc_clock_us: 0,
                decode_monotonic_us: 0,
                decode_epoch_us: 0,
                surface: Surface::CpuI420 {
                    size: i420_size(width, height),
                },
            },
            vec![pixels.into()],
        )
    };
    frame.nonce = nonce;
    frame.generation = generation;
    frame.token = token;
    frame.track_id = track.into();
    frame.rotation = queued.frame.rotation as u32;
    frame.webrtc_deadline_us = queued.frame.timestamp_us;
    frame.webrtc_clock_us = queued.clock_us;
    frame.decode_monotonic_us = queued.monotonic_us;
    frame.decode_epoch_us = queued.epoch_us;
    Ok((frame, fds))
}

struct Retired {
    socket: OwnedFd,
    nonce: [u8; 16],
    generation: u64,
    frames: HashMap<u64, Exported>,
    disconnected: bool,
}

#[derive(Default)]
struct RetirementQueue {
    frames: Mutex<Vec<Retired>>,
    ready: Condvar,
}

fn retired() -> &'static Arc<RetirementQueue> {
    static RETIRED: OnceLock<Arc<RetirementQueue>> = OnceLock::new();
    RETIRED.get_or_init(|| {
        let queue = Arc::new(RetirementQueue::default());
        let worker = Arc::clone(&queue);
        if let Err(error) = thread::Builder::new()
            .name("linux-video-release".into())
            .spawn(move || {
                let mut frames = worker
                    .frames
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                loop {
                    reap_retired(&mut frames);
                    // Late GPU acknowledgments must drain even after the last watched track
                    // has closed. Disconnected allocations remain charged, without polling
                    // dead sockets or pretending that a timeout proves GPU completion.
                    frames = if frames.iter().any(|entry| !entry.disconnected) {
                        worker
                            .ready
                            .wait_timeout(frames, Duration::from_millis(20))
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .0
                    } else {
                        worker
                            .ready
                            .wait(frames)
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                    };
                }
            })
        {
            tracing::error!(%error, "Linux presentation release worker could not start");
        }
        queue
    })
}
fn retire(socket: OwnedFd, nonce: [u8; 16], generation: u64, frames: HashMap<u64, Exported>) {
    if frames.is_empty() {
        return;
    }
    // All retained allocations still count against the global budget. Never turn a timeout,
    // unsubscribe or receiver replacement into permission to recycle decoder surfaces.
    let queue = retired();
    queue
        .frames
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push(Retired {
            socket,
            nonce,
            generation,
            frames,
            disconnected: false,
        });
    queue.ready.notify_one();
}
fn release_export(frames: &mut HashMap<u64, Exported>, release: &Release) {
    if let Some(frame) = frames.remove(&release.token) {
        let native = frame
            .owner
            .as_ref()
            .and_then(|owner| owner.as_any().downcast_ref::<WorkerFrame>());
        if release.import_failed {
            frame.diagnostics.update(|data| {
                data.import_failures += 1;
                data.failure = Some("import_failed".into());
            });
            if let Some(native) = native {
                native.request_cpu_output();
            }
        } else if release.import_succeeded {
            frame.diagnostics.update(|data| {
                data.import_device = release.import_device.clone();
                data.failure = None;
            });
            if let Some(native) = native {
                native.import_succeeded();
            }
        }
    }
}

fn reap_retired(frames: &mut Vec<Retired>) {
    frames.retain_mut(|retired| {
        while !retired.disconnected {
            match transport::receive::<Release>(&retired.socket) {
                Ok((release, rights)) => {
                    if !rights.is_empty() || !release.valid(&retired.nonce) {
                        retired.disconnected = true;
                    } else if release.generation == retired.generation {
                        release_export(&mut retired.frames, &release);
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                _ => retired.disconnected = true,
            }
        }
        !retired.frames.is_empty()
    });
}

fn new_generation() -> u64 {
    let bytes = uuid::Uuid::new_v4().into_bytes();
    u64::from_le_bytes(bytes[..8].try_into().expect("eight UUID bytes")).max(1)
}

fn pack_i420(frame: &BoxVideoFrame) -> io::Result<Vec<u8>> {
    let source = frame.buffer.to_i420();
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
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid decoded plane stride",
            ));
        }
        for row in 0..rows {
            let start = row * stride;
            let Some(source) = data.get(start..start + columns) else {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "short decoded plane",
                ));
            };
            bytes.extend_from_slice(source);
        }
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct RetainedOwner(std::sync::mpsc::Sender<()>);
    impl NativeDecodedFrame for RetainedOwner {
        fn dimensions(&self) -> (u32, u32) {
            (2, 2)
        }
        fn to_i420(&self) -> Option<Vec<u8>> {
            None
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }
    impl Drop for RetainedOwner {
        fn drop(&mut self) {
            let _ = self.0.send(());
        }
    }

    #[test]
    fn late_releases_drain_after_last_watch_without_recycling_stale_generations() {
        let directory = tempfile::tempdir().expect("worker fixture setup or response failed");
        let path = directory.path().join("frames.sock");
        let listener = transport::listen(&path).expect("worker fixture setup or response failed");
        let track = format!("retirement-test-{}", uuid::Uuid::new_v4());
        for cycle in 0..50 {
            let client =
                transport::connect(&path).expect("worker fixture setup or response failed");
            let server =
                transport::accept(&listener).expect("worker fixture setup or response failed");
            let generation = new_generation();
            let token = 1;
            assert!(
                global_budget()
                    .lock()
                    .expect("worker fixture setup or response failed")
                    .reserve(generation, token, &track, 1)
            );
            let (dropped, observed) = std::sync::mpsc::channel();
            let diagnostics = PresentationTelemetry::default();
            diagnostics.update(|data| {
                data.live_leases = 1;
                data.live_bytes = 1;
            });
            let mut frames = HashMap::new();
            frames.insert(
                token,
                Exported {
                    diagnostics: diagnostics.clone(),
                    bytes: 1,
                    _reservation: Reservation { generation, token },
                    _fds: vec![],
                    owner: Some(Arc::new(RetainedOwner(dropped))),
                    sent: Instant::now(),
                },
            );
            // There is no active presentation worker to poll this socket after retirement.
            retire(client, [1; 16], generation, frames);
            let release = Release {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: [1; 16],
                generation,
                token,
                import_failed: false,
                import_succeeded: false,
                import_device: None,
            };
            if cycle == 0 {
                transport::send(
                    &server,
                    &Release {
                        generation: generation.wrapping_add(1),
                        ..release.clone()
                    },
                    &[],
                )
                .expect("worker fixture setup or response failed");
                assert!(observed.recv_timeout(Duration::from_millis(40)).is_err());
            }
            transport::send(&server, &release, &[])
                .expect("worker fixture setup or response failed");
            observed
                .recv_timeout(Duration::from_secs(2))
                .expect("late GPU release was stranded after unwatch");
            assert_eq!(diagnostics.snapshot().live_leases, 0);
            assert_eq!(diagnostics.snapshot().live_bytes, 0);
        }
    }

    #[test]
    fn rejected_import_is_not_a_successful_device_pair_or_a_leaked_lease() {
        let diagnostics = PresentationTelemetry::default();
        diagnostics.update(|data| {
            data.live_leases = 1;
            data.live_bytes = 8;
        });
        let mut frames = HashMap::from([(
            1,
            Exported {
                diagnostics: diagnostics.clone(),
                bytes: 8,
                _reservation: Reservation {
                    generation: 99,
                    token: 1,
                },
                _fds: vec![],
                owner: None,
                sent: Instant::now(),
            },
        )]);
        let release = Release {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: [1; 16],
            generation: 99,
            token: 1,
            import_failed: true,
            import_succeeded: false,
            import_device: None,
        };
        release_export(&mut frames, &release);
        release_export(&mut frames, &release);
        let stats = diagnostics.snapshot();
        assert_eq!(stats.import_failures, 1);
        assert_eq!(stats.failure.as_deref(), Some("import_failed"));
        assert_eq!((stats.live_leases, stats.live_bytes), (0, 0));
        assert_eq!(stats.import_device, None);
        assert!(
            !Release {
                import_succeeded: true,
                ..release
            }
            .valid(&[1; 16])
        );
    }

    #[test]
    fn event_driven_presentation_worker_wakes_immediately_for_frames_and_releases() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("frames.sock");
        let listener = transport::listen(&path).expect("listen");
        let nonce = [7_u8; 16];
        let presenter = NativeRemoteVideoPresenter {
            endpoint: Some((path, nonce)),
        };
        let worker = presenter.worker(format!("wakeup-test-{}", uuid::Uuid::new_v4()));
        // Let the worker enter its idle wait before sending the first frame.
        thread::sleep(Duration::from_millis(15));

        let submit_started = Instant::now();
        worker.submit(livekit::webrtc::video_frame::VideoFrame {
            rotation: livekit::webrtc::video_frame::VideoRotation::VideoRotation0,
            timestamp_us: 1_000,
            frame_metadata: Default::default(),
            buffer: Box::new(livekit::webrtc::video_frame::I420Buffer::new(2, 2)),
        });

        let deadline = Instant::now() + Duration::from_secs(2);
        let server = loop {
            match transport::accept(&listener) {
                Ok(socket) => break socket,
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    transport::wait_readable(&listener, 5).expect("poll listener");
                }
                error => panic!("presentation worker did not connect: {error:?}"),
            }
        };

        let mut server_opt = Some(server);
        let read_frame = |server: &OwnedFd| -> Frame {
            let wait_deadline = Instant::now() + Duration::from_secs(2);
            loop {
                match transport::receive::<Frame>(server) {
                    Ok((frame, _fds)) => return frame,
                    Err(error)
                        if error.kind() == io::ErrorKind::WouldBlock
                            && Instant::now() < wait_deadline =>
                    {
                        transport::wait_readable(server, 5).expect("poll server");
                    }
                    error => panic!("missing presentation frame: {error:?}"),
                }
            }
        };

        let server = server_opt.take().expect("server socket");
        let first = read_frame(&server);
        assert!(submit_started.elapsed() < Duration::from_secs(1));

        // Let the worker go idle on [wakeup, socket] and verify socket-readable Release ACK
        // wakes immediately rather than waiting for the 50 ms safety timeout or a 5 ms poll.
        thread::sleep(Duration::from_millis(15));
        let ack_started = Instant::now();
        transport::send(&server, &first.release(), &[]).expect("send release");
        while worker.diagnostics().snapshot().live_leases != 0 {
            assert!(
                ack_started.elapsed() < Duration::from_millis(40),
                "release ACK was not processed promptly: {:?}",
                ack_started.elapsed()
            );
            thread::sleep(Duration::from_micros(200));
        }

        // Measure 20 consecutive frame -> receive -> release round trips to verify no
        // 5 ms polling sleep quantization on the active path.
        let round_trips_started = Instant::now();
        for index in 0..20_i64 {
            worker.submit(livekit::webrtc::video_frame::VideoFrame {
                rotation: livekit::webrtc::video_frame::VideoRotation::VideoRotation0,
                timestamp_us: 2_000 + index * 16_667,
                frame_metadata: Default::default(),
                buffer: Box::new(livekit::webrtc::video_frame::I420Buffer::new(2, 2)),
            });
            let frame = read_frame(&server);
            transport::send(&server, &frame.release(), &[]).expect("send release");
            let wait_release = Instant::now();
            while worker.diagnostics().snapshot().live_leases != 0 {
                assert!(wait_release.elapsed() < Duration::from_secs(1));
                thread::sleep(Duration::from_micros(100));
            }
        }
        assert!(
            round_trips_started.elapsed() < Duration::from_millis(90),
            "20 submit/release round trips took {:?} (expected well below 5ms sleep quantization)",
            round_trips_started.elapsed()
        );
        worker.close();
    }
}

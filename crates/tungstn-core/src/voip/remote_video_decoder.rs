//! Worker-backed SDK decoder. The sidecar never loads the worker's FFmpeg libraries.

use std::{
    any::Any,
    collections::{HashMap, VecDeque},
    io,
    os::fd::{AsFd, OwnedFd},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex, Once,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use livekit::webrtc::native::external_video_decoder::{
    self as sdk, DecodedCallback, ExternalVideoDecoder, NativeDecodedFrame,
    ffi::{ExternalDecodeStatus, ExternalDecoderConfig, ExternalDecoderInfo, ExternalEncodedInput},
};
use tungstn_media_presentation_protocol::{
    decode::{self, Event, Operation, Request, Response},
    linux::Frame,
    transport,
};

use super::remote_video_diagnostics::DecoderTelemetry;

mod devices;
mod upload;
pub(super) use upload::SdkUploader;

const MAX_QUEUED_BYTES: usize = decode::MAX_PENDING_BYTES as usize;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) fn install() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        let Some(binary) = worker_binary() else {
            tracing::warn!("native decode worker unavailable; retaining SDK software decoders");
            return;
        };
        let _ = sdk::install_external_decoder_factory(Arc::new(move |codec| {
            let codec = match codec {
                "H264" => "h264",
                "AV1" => "av1",
                _ => return None,
            };
            let state = Arc::new(State::new(DecoderTelemetry::new()).ok()?);
            Some(Box::new(WorkerDecoder {
                binary: binary.clone(),
                codec: codec.into(),
                running: None,
                callback: None,
                candidates: Arc::new(Mutex::new(devices::candidates(codec))),
                retry_at: Instant::now(),
                retries: 0,
                state,
            }))
        }));
    });
}

fn worker_binary() -> Option<PathBuf> {
    let binary = std::env::current_exe()
        .ok()?
        .parent()?
        .join("tungstn-video-decode-worker");
    binary.is_file().then_some(binary)
}

#[derive(Default)]
struct Queue {
    inputs: VecDeque<ExternalEncodedInput>,
    bytes: usize,
    releases: VecDeque<u64>,
}
struct State {
    diagnostics: Arc<DecoderTelemetry>,
    closed: AtomicBool,
    failed: AtomicBool,
    hardware: AtomicBool,
    cpu_output: AtomicBool,
    queue: Mutex<Queue>,
    backend: Mutex<String>,
    wakeup: transport::Wakeup,
}

impl State {
    fn new(diagnostics: Arc<DecoderTelemetry>) -> io::Result<Self> {
        Ok(Self {
            diagnostics,
            closed: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            hardware: AtomicBool::new(false),
            cpu_output: AtomicBool::new(false),
            queue: Mutex::default(),
            backend: Mutex::default(),
            wakeup: transport::Wakeup::new()?,
        })
    }
}

/// A frame's FDs and worker lease survive every SDK callback and renderer queue.
pub(super) struct WorkerFrame {
    pub descriptor: Frame,
    pub fds: Vec<OwnedFd>,
    state: Arc<State>,
}
impl WorkerFrame {
    pub(super) fn import_succeeded(&self) {
        let backend = self
            .state
            .backend
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((backend, device)) = backend.split_once(' ') {
            devices::record_import(backend, device);
        }
    }
    pub(super) fn request_cpu_output(&self) {
        self.state.cpu_output.store(true, Ordering::Release);
        self.state.wakeup.signal();
        self.state
            .diagnostics
            .update(|data| data.fallback_reason = Some("import_failed".into()));
    }
    pub(super) fn valid(&self) -> bool {
        !self.state.closed.load(Ordering::Acquire) && !self.state.failed.load(Ordering::Acquire)
    }
}
impl NativeDecodedFrame for WorkerFrame {
    fn dimensions(&self) -> (u32, u32) {
        (self.descriptor.width, self.descriptor.height)
    }
    fn to_i420(&self) -> Option<Vec<u8>> {
        let tungstn_media_presentation_protocol::linux::Surface::CpuI420 { size } =
            self.descriptor.surface
        else {
            return None;
        };
        transport::read_pixels(self.fds.first()?.try_clone().ok()?, size).ok()
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
}
impl Drop for WorkerFrame {
    fn drop(&mut self) {
        self.state
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .releases
            .push_back(self.descriptor.token);
        self.state.wakeup.signal();
    }
}

struct WorkerDecoder {
    binary: PathBuf,
    codec: String,
    running: Option<JoinHandle<()>>,
    callback: Option<DecodedCallback>,
    candidates: Arc<Mutex<VecDeque<devices::Candidate>>>,
    retry_at: Instant,
    retries: u32,
    state: Arc<State>,
}
impl ExternalVideoDecoder for WorkerDecoder {
    fn configure(&mut self, _config: ExternalDecoderConfig, callback: DecodedCallback) -> bool {
        self.release();
        let diagnostics = Arc::clone(&self.state.diagnostics);
        diagnostics.update(|data| {
            data.id = format!("{}:{}", diagnostics.name(), data.restarts);
            data.failed = false;
            data.waiting_for_keyframe = true;
            data.hardware_decoding = None;
            data.live_leases = 0;
            data.live_fds = 0;
            data.live_bytes = 0;
        });
        let Ok(state) = State::new(diagnostics) else {
            return false;
        };
        self.state = Arc::new(state);
        let binary = self.binary.clone();
        let codec = self.codec.clone();
        self.callback = Some(callback.clone());
        let candidates = Arc::clone(&self.candidates);
        let state = Arc::clone(&self.state);
        let (ready, initialized) = std::sync::mpsc::sync_channel(1);
        let thread = thread::Builder::new().name("native-video-decoder".into()).spawn(move || {
            let result = start(&binary, &codec, &state, &candidates);
            let _ = ready.send(result.is_ok());
            match result {
                Ok(mut process) => {
                    if let Err(error) = process.run(&state, callback) { tracing::warn!(%error, codec, "native decoder failed; SDK software fallback requested"); }
                }
                Err(error) => tracing::debug!(%error, codec, "native decoder unavailable"),
            }
            state.failed.store(true, Ordering::Release);
            state.diagnostics.update(|data| {
                data.live_leases = 0; data.live_fds = 0; data.live_bytes = 0;
            });
            if !state.closed.load(Ordering::Acquire) {
                state.diagnostics.update(|data| {
                    data.failed = true;
                    data.waiting_for_keyframe = true;
                });
            }
        });
        let Ok(thread) = thread else {
            return false;
        };
        self.running = Some(thread);
        let initialized = initialized
            .recv_timeout(Duration::from_secs(4))
            .unwrap_or(false);
        if !initialized {
            self.release();
        }
        initialized
    }

    fn decode(&mut self, input: ExternalEncodedInput) -> ExternalDecodeStatus {
        if self.state.failed.load(Ordering::Acquire) {
            // Device creation precedes bitstream profile negotiation. A rejected profile or
            // lost device must try the remaining hardware candidates before software.
            if self
                .candidates
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_empty()
            {
                return ExternalDecodeStatus::Fallback;
            }
            if !input.keyframe || Instant::now() < self.retry_at {
                return ExternalDecodeStatus::NeedKeyframe;
            }
            self.retries = self.retries.saturating_add(1);
            self.retry_at =
                Instant::now() + Duration::from_millis((250_u64 << self.retries.min(3)).min(2_000));
            self.state.diagnostics.update(|data| {
                data.restarts += 1;
                data.fallback_reason = Some("decode_device_failed".into());
            });
            let Some(callback) = self.callback.clone() else {
                return ExternalDecodeStatus::Fallback;
            };
            if !self.configure(
                ExternalDecoderConfig {
                    max_width: 4096,
                    max_height: 4096,
                    cores: 2,
                },
                callback,
            ) {
                return ExternalDecodeStatus::Fallback;
            }
        }
        if self.state.closed.load(Ordering::Acquire)
            || input.data.is_empty()
            || input.data.len() > decode::MAX_INPUT_BYTES as usize
        {
            return ExternalDecodeStatus::Fallback;
        }
        let mut queue = self
            .state
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if queue.inputs.len() >= decode::MAX_PENDING_INPUTS
            || input.data.len() > MAX_QUEUED_BYTES.saturating_sub(queue.bytes)
        {
            // Reference-dependent input overflow invalidates the entire decoder generation.
            self.state.failed.store(true, Ordering::Release);
            drop(queue);
            self.state.wakeup.signal();
            self.state.diagnostics.update(|data| {
                data.failed = true;
                data.waiting_for_keyframe = true;
                data.fallback_reason = Some("input_budget_exceeded".into());
            });
            return ExternalDecodeStatus::NeedKeyframe;
        }
        queue.bytes += input.data.len();
        queue.inputs.push_back(input);
        drop(queue);
        self.state.wakeup.signal();
        ExternalDecodeStatus::Accepted
    }

    fn release(&mut self) {
        self.state.closed.store(true, Ordering::Release);
        self.state.wakeup.signal();
        if let Some(thread) = self.running.take() {
            let _ = thread.join();
        }
    }

    fn info(&self) -> ExternalDecoderInfo {
        ExternalDecoderInfo {
            name: self.state.diagnostics.name(),
            hardware: self.state.hardware.load(Ordering::Acquire),
        }
    }
}
impl Drop for WorkerDecoder {
    fn drop(&mut self) {
        self.release();
    }
}

struct Process {
    child: Child,
    _directory: tempfile::TempDir,
    socket: OwnedFd,
    nonce: [u8; 16],
    generation: u64,
    next_request: u64,
}
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn start(
    binary: &Path,
    codec: &str,
    state: &State,
    candidates: &Mutex<VecDeque<devices::Candidate>>,
) -> Result<Process, String> {
    loop {
        let Some(devices::Candidate { backend, device }) = candidates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pop_front()
        else {
            break;
        };
        if state.closed.load(Ordering::Acquire) {
            return Err("decoder cancelled".into());
        }
        match Process::launch(binary, codec, &backend, &device, state) {
            Ok(process) => {
                *state
                    .backend
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    format!("{backend} {device}");
                state.diagnostics.update(|data| {
                    data.backend = Some(backend.clone());
                    data.device = (!device.is_empty()).then(|| device.clone());
                    if backend == "software" && data.fallback_reason.is_none() {
                        data.fallback_reason = Some("hardware_unavailable".into());
                    }
                });
                return Ok(process);
            }
            Err(error) => {
                tracing::debug!(%error, backend, device, codec, "decoder candidate unavailable")
            }
        }
    }
    Err("no decoder initialized; use SDK software fallback".into())
}

impl Process {
    fn launch(
        binary: &Path,
        codec: &str,
        backend: &str,
        device: &str,
        state: &State,
    ) -> Result<Self, String> {
        let mut process = Self::connect(binary, state)?;
        let id = process.send(
            Operation::Configure {
                codec: codec.into(),
                backend: backend.into(),
                device: device.into(),
                cpu_output: false,
                upload_device: (backend == "software")
                    .then(|| {
                        devices::candidates(codec)
                            .into_iter()
                            .find(|candidate| candidate.backend == "vaapi")
                            .map(|candidate| candidate.device)
                    })
                    .flatten(),
            },
            &[],
        )?;
        match process.wait(state, id)?.event {
            Event::Configured { .. } => Ok(process),
            Event::Error { message, .. } => Err(message),
            _ => Err("unexpected decoder initialization response".into()),
        }
    }

    fn connect(binary: &Path, state: &State) -> Result<Self, String> {
        let directory = tempfile::Builder::new()
            .prefix("tungstn-decode-")
            .tempdir()
            .map_err(|error| error.to_string())?;
        let path = directory.path().join("decoder.sock");
        let listener = transport::listen(&path).map_err(|error| error.to_string())?;
        let nonce = *uuid::Uuid::new_v4().as_bytes();
        let mut command = Command::new(binary);
        crate::worker_environment::configure(
            &mut command,
            crate::worker_environment::WorkerRole::Decode,
        );
        let mut child = command
            .arg("--socket")
            .arg(&path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|error| error.to_string())?;
        if let Err(error) =
            io::Write::write_all(&mut child.stdin.take().expect("piped worker stdin"), &nonce)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error.to_string());
        }
        let started = Instant::now();
        let socket = loop {
            match transport::accept_child(&listener, child.id()) {
                Ok(socket) => break socket,
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::PermissionDenied
                    ) && started.elapsed() < RESPONSE_TIMEOUT
                        && !state.closed.load(Ordering::Acquire) =>
                {
                    thread::sleep(Duration::from_millis(2))
                }
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error.to_string());
                }
            }
        };
        Ok(Self {
            child,
            _directory: directory,
            socket,
            nonce,
            generation: 1,
            next_request: 0,
        })
    }

    fn send(
        &mut self,
        operation: Operation,
        fds: &[std::os::fd::BorrowedFd<'_>],
    ) -> Result<u64, String> {
        self.next_request = self
            .next_request
            .checked_add(1)
            .ok_or("request identity exhausted")?;
        transport::send(
            &self.socket,
            &Request {
                version: decode::VERSION,
                nonce: self.nonce,
                generation: self.generation,
                request_id: self.next_request,
                operation,
            },
            fds,
        )
        .map_err(|error| error.to_string())?;
        Ok(self.next_request)
    }

    fn receive(&self) -> io::Result<(Response, Vec<OwnedFd>)> {
        let (response, fds) = transport::receive::<Response>(&self.socket)?;
        if response.version != decode::VERSION
            || !tungstn_media_presentation_protocol::nonce_matches(&response.nonce, &self.nonce)
            || response.generation != self.generation
            || response.request_id == 0
            || response.request_id > self.next_request
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid decoder response identity",
            ));
        }
        Ok((response, fds))
    }

    fn wait(&self, state: &State, request_id: u64) -> Result<Response, String> {
        let started = Instant::now();
        loop {
            state.wakeup.drain();
            if state.closed.load(Ordering::Acquire) || started.elapsed() > RESPONSE_TIMEOUT {
                return Err("decoder request cancelled or timed out".into());
            }
            match self.receive() {
                Ok((response, fds)) if response.request_id == request_id && fds.is_empty() => {
                    if let Event::Diagnostics { stats } = response.event {
                        state.diagnostics.worker_sample(stats);
                    } else {
                        return Ok(response);
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let _ = transport::wait_readable_many(
                        &[self.socket.as_fd(), state.wakeup.as_fd()],
                        5,
                    );
                }
                _ => return Err("unexpected decoder response".into()),
            }
        }
    }

    fn run(&mut self, state: &Arc<State>, callback: DecodedCallback) -> Result<(), String> {
        let mut awaiting = None::<(u64, Instant)>;
        let mut cpu_output = false;
        let mut inputs = HashMap::new();
        let mut last_token = 0;
        loop {
            state.wakeup.drain();
            if state.closed.load(Ordering::Acquire) || state.failed.load(Ordering::Acquire) {
                break;
            }
            if awaiting.is_some_and(|(_, sent)| sent.elapsed() > RESPONSE_TIMEOUT) {
                return Err("decoder input timed out".into());
            }
            loop {
                match self.receive() {
                    Ok((response, fds)) => match response.event {
                        Event::Diagnostics { stats } if fds.is_empty() => {
                            state.diagnostics.worker_sample(stats)
                        }
                        Event::Output {
                            input_id,
                            rtp_timestamp,
                            hardware_decoded,
                            frame,
                        } => {
                            frame
                                .validate(&self.nonce, fds.len())
                                .map_err(str::to_owned)?;
                            if inputs.remove(&input_id) != Some(rtp_timestamp)
                                || frame.generation != self.generation
                                || frame.token <= last_token
                            {
                                return Err("stale or unassociated decoder output".into());
                            }
                            last_token = frame.token;
                            state.hardware.store(hardware_decoded, Ordering::Release);
                            callback.decoded(
                                Arc::new(WorkerFrame {
                                    descriptor: frame,
                                    fds,
                                    state: Arc::clone(state),
                                }),
                                rtp_timestamp,
                            );
                        }
                        Event::Accepted if fds.is_empty() => {
                            if awaiting.is_some_and(|(id, _)| id == response.request_id) {
                                awaiting = None;
                            }
                        }
                        Event::Dropped { input_id } if fds.is_empty() => {
                            if inputs.remove(&input_id).is_none() {
                                return Err("unknown dropped input".into());
                            }
                        }
                        Event::Error { message, .. } => return Err(message),
                        _ => return Err("unexpected worker event".into()),
                    },
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) => return Err(error.to_string()),
                }
            }
            let (releases, input) = {
                let mut queue = state
                    .queue
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let releases = std::mem::take(&mut queue.releases);
                let input = if awaiting.is_none() {
                    queue.inputs.pop_front()
                } else {
                    None
                };
                if let Some(input) = &input {
                    queue.bytes -= input.data.len();
                }
                (releases, input)
            };
            for token in releases {
                self.send(Operation::Release { token }, &[])?;
            }
            if !cpu_output && state.cpu_output.load(Ordering::Acquire) {
                self.send(Operation::SetCpuOutput, &[])?;
                cpu_output = true;
            }
            if let Some(input) = input {
                if inputs.len() >= decode::MAX_PENDING_INPUTS {
                    return Err("decoder output association budget exceeded".into());
                }
                let packet =
                    transport::sealed_pixels(&input.data).map_err(|error| error.to_string())?;
                let id = self.send(
                    Operation::Input {
                        size: input.data.len() as u64,
                        rtp_timestamp: input.rtp_timestamp,
                        keyframe: input.keyframe,
                    },
                    &[packet.as_fd()],
                )?;
                inputs.insert(id, input.rtp_timestamp);
                awaiting = Some((id, Instant::now()));
            }
            let has_sendable_work = {
                let queue = state
                    .queue
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                !queue.releases.is_empty()
                    || (awaiting.is_none() && !queue.inputs.is_empty())
                    || (!cpu_output && state.cpu_output.load(Ordering::Acquire))
            };
            if has_sendable_work
                || state.closed.load(Ordering::Acquire)
                || state.failed.load(Ordering::Acquire)
            {
                continue;
            }
            let _ = transport::wait_readable_many(&[self.socket.as_fd(), state.wakeup.as_fd()], 50);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION,
        linux::{Color, DRM_I420, Preparation, Surface},
    };

    #[test]
    fn worker_frame_drop_and_cpu_fallback_signal_decoder_wakeup_immediately() {
        let state = Arc::new(State::new(DecoderTelemetry::new()).expect("state"));
        let frame = WorkerFrame {
            descriptor: Frame {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: [1; 16],
                generation: 1,
                token: 42,
                track_id: "decoder".into(),
                width: 2,
                height: 2,
                visible: [0, 0, 2, 2],
                rotation: 0,
                color: Color::default(),
                source_pixel_format: DRM_I420,
                preparation: Preparation::CpuFrame,
                preparation_us: 0,
                webrtc_deadline_us: 0,
                webrtc_clock_us: 0,
                decode_monotonic_us: 0,
                decode_epoch_us: 0,
                surface: Surface::CpuI420 { size: 6 },
            },
            fds: Vec::new(),
            state: Arc::clone(&state),
        };

        let watcher = Arc::clone(&state);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = thread::spawn(move || {
            transport::wait_readable_many(&[watcher.wakeup.as_fd()], 500).expect("wait wakeup");
            let _ = tx.send(Instant::now());
        });
        thread::sleep(Duration::from_millis(15));
        let sent = Instant::now();
        frame.request_cpu_output();
        let woken = rx.recv().expect("wakeup time");
        waiter.join().expect("waiter");
        assert!(woken.saturating_duration_since(sent) < Duration::from_millis(40));
        state.wakeup.drain();

        let watcher = Arc::clone(&state);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = thread::spawn(move || {
            transport::wait_readable_many(&[watcher.wakeup.as_fd()], 500).expect("wait wakeup");
            let _ = tx.send(Instant::now());
        });
        thread::sleep(Duration::from_millis(15));
        let sent = Instant::now();
        drop(frame);
        let woken = rx.recv().expect("wakeup time");
        waiter.join().expect("waiter");
        assert!(woken.saturating_duration_since(sent) < Duration::from_millis(40));
        assert_eq!(
            state.queue.lock().expect("queue").releases.pop_front(),
            Some(42)
        );
    }

    #[test]
    fn process_wait_drains_wakeup_without_busy_spinning_after_frame_drop() {
        let dir = tempfile::tempdir().expect("tempdir");
        let socket_path = dir.path().join("decoder.sock");
        let listener = transport::listen(&socket_path).expect("listen");
        let client = transport::connect(&socket_path).expect("connect");
        let server = transport::accept(&listener).expect("accept");

        let state = Arc::new(State::new(DecoderTelemetry::new()).expect("state"));
        // Simulate WorkerFrame::drop() having signaled state.wakeup before Process::wait()
        // (as happens in UploadSession::release()).
        state.wakeup.signal();

        let nonce = [9_u8; 16];
        let process = Process {
            child: std::process::Command::new("/bin/true")
                .spawn()
                .expect("child"),
            _directory: dir,
            socket: client,
            nonce,
            generation: 1,
            next_request: 7,
        };

        let responder = thread::spawn(move || {
            thread::sleep(Duration::from_millis(45));
            transport::send(
                &server,
                &Response {
                    version: decode::VERSION,
                    nonce,
                    generation: 1,
                    request_id: 7,
                    event: Event::Accepted,
                },
                &[],
            )
            .expect("send accepted");
        });

        let cpu_before = rustix::time::clock_gettime(rustix::time::ClockId::ThreadCPUTime);
        let response = process.wait(&state, 7).expect("wait accepted");
        let cpu_after = rustix::time::clock_gettime(rustix::time::ClockId::ThreadCPUTime);
        responder.join().expect("responder");

        assert!(matches!(response.event, Event::Accepted));
        let cpu_us = (cpu_after.tv_sec - cpu_before.tv_sec) * 1_000_000
            + (cpu_after.tv_nsec - cpu_before.tv_nsec) / 1_000;
        assert!(
            cpu_us < 10_000,
            "Process::wait() busy-spun after signaled wakeup: thread CPU time was {cpu_us} us"
        );
    }
}

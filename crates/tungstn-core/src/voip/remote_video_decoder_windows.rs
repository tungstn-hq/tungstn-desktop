//! SDK callback adapter; codecs and D3D devices live only in a supervised worker.
use super::remote_video_diagnostics::DecoderTelemetry;
use livekit::webrtc::native::external_video_decoder::{
    self as sdk, DecodedCallback, ExternalVideoDecoder, NativeDecodedFrame,
    ffi::{ExternalDecodeStatus, ExternalDecoderConfig, ExternalDecoderInfo, ExternalEncodedInput},
};
use std::{
    any::Any,
    collections::HashMap,
    io,
    os::windows::{
        io::{AsHandle, AsRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Once,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tungstn_media_presentation_protocol::{
    decode::MAX_PENDING_INPUTS,
    windows::{Frame, FrameSequence},
    windows_decode::{
        self as protocol, Event, MAX_TARGET_GPU_DEVICE_LEN, Operation, Request, Response,
    },
    windows_transport::{self as transport, Connection, Listener, Pixels, ProcessJob},
};

const TIMEOUT: Duration = Duration::from_secs(2);
const WAIT_SLICE: Duration = Duration::from_millis(50);
const DECODE_BACKPRESSURE_DEPTH: usize = 4;
const DECODE_BACKPRESSURE_TIMEOUT: Duration = Duration::from_millis(500);

fn map_external_codec(codec: &str) -> Option<&'static str> {
    if codec.eq_ignore_ascii_case("H264") {
        Some("h264")
    } else if codec.eq_ignore_ascii_case("AV1") {
        Some("av1")
    } else if codec.eq_ignore_ascii_case("VP9") {
        Some("vp9")
    } else if codec.eq_ignore_ascii_case("H265") || codec.eq_ignore_ascii_case("HEVC") {
        Some("hevc")
    } else {
        None
    }
}

pub(super) fn install() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        let Some(binary) = std::env::current_exe()
            .ok()
            .and_then(|path| {
                path.parent()
                    .map(|p| p.join("tungstn-video-decode-worker.exe"))
            })
            .filter(|path| path.is_file())
        else {
            tracing::warn!("Windows decode worker missing; SDK compatibility decoding retained");
            return;
        };
        let _ = sdk::install_external_decoder_factory(Arc::new(move |codec| {
            let codec = map_external_codec(codec)?;
            let state = Arc::new(State::new(DecoderTelemetry::new()).ok()?);
            Some(Box::new(WorkerDecoder {
                runtime: WorkerRuntime {
                    binary: binary.clone(),
                    codec: codec.into(),
                    running: None,
                    callback: None,
                    state,
                },
                controller: protocol::DecodeController::new(Instant::now()),
            }) as Box<dyn ExternalVideoDecoder>)
        }));
    });
}

struct State {
    decode: Arc<protocol::DecodeGeneration<ExternalEncodedInput>>,
    hardware: AtomicBool,
    diagnostics: Arc<DecoderTelemetry>,
    wakeup: transport::Wakeup,
}

impl State {
    fn new(diagnostics: Arc<DecoderTelemetry>) -> io::Result<Self> {
        Ok(Self {
            decode: Arc::new(protocol::DecodeGeneration::new()),
            hardware: AtomicBool::new(false),
            diagnostics,
            wakeup: transport::Wakeup::new()?,
        })
    }
}

pub(super) struct WorkerFrame {
    pub descriptor: Frame,
    pub texture: OwnedHandle,
    state: Arc<State>,
}

impl WorkerFrame {
    pub(super) fn valid(&self) -> bool {
        self.state.decode.is_valid()
    }

    pub(super) fn import_failed(&self) {
        self.state.decode.mark_import_failed();
        self.state.wakeup.signal();
        self.state
            .diagnostics
            .update(|data| data.fallback_reason = Some("gpu_import_failed".into()));
    }

    pub(super) fn handle(&self) -> u64 {
        self.texture.as_raw_handle() as usize as u64
    }
}

impl NativeDecodedFrame for WorkerFrame {
    fn dimensions(&self) -> (u32, u32) {
        (self.descriptor.width, self.descriptor.height)
    }

    fn to_i420(&self) -> Option<Vec<u8>> {
        None
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

impl Drop for WorkerFrame {
    fn drop(&mut self) {
        self.state.decode.enqueue_release(self.descriptor.token);
        self.state.wakeup.signal();
        self.state.diagnostics.update(|data| {
            data.live_leases = data.live_leases.saturating_sub(1);
            data.live_fds = data.live_fds.saturating_sub(1);
            data.live_bytes = data.live_bytes.saturating_sub(self.descriptor.size);
        });
    }
}

struct WorkerRuntime {
    binary: PathBuf,
    codec: String,
    running: Option<JoinHandle<()>>,
    callback: Option<DecodedCallback>,
    state: Arc<State>,
}

impl WorkerRuntime {
    fn configure(&mut self, callback: DecodedCallback) -> bool {
        self.release();
        self.callback = Some(callback.clone());
        let Ok(next_state) = State::new(self.state.diagnostics.clone()) else {
            return false;
        };
        self.state = Arc::new(next_state);
        self.state.diagnostics.update(|data| {
            data.failed = false;
            data.waiting_for_keyframe = true;
            data.hardware_decoding = None;
        });
        let state = self.state.clone();
        let binary = self.binary.clone();
        let codec = self.codec.clone();
        let (ready, initialized) = std::sync::mpsc::sync_channel(1);
        let spawned = thread::Builder::new()
            .name("windows-video-decode".into())
            .spawn(move || {
                let result = Process::connect(&binary, &codec, &state);
                let _ = ready.send(result.is_ok());
                let result = result.and_then(|mut process| process.run(&state, callback));
                if let Err(error) = result {
                    tracing::warn!(%error, codec, "Windows native decode failed; requesting SDK fallback");
                }
                state.decode.fail();
                state.wakeup.signal();
                if !state.decode.is_closed() {
                    state.diagnostics.update(|data| {
                        data.failed = true;
                        data.waiting_for_keyframe = true;
                        data.decode_failures += 1;
                        data.fallback_reason
                            .get_or_insert_with(|| "native_decode_failed".into());
                    });
                }
            });
        let Ok(thread) = spawned else {
            return false;
        };
        self.running = Some(thread);
        let success = initialized
            .recv_timeout(Duration::from_secs(4))
            .unwrap_or(false);
        if !success {
            self.release();
        }
        success
    }

    fn release(&mut self) {
        self.state.decode.close();
        self.state.wakeup.signal();
        if let Some(thread) = self.running.take() {
            let _ = thread.join();
        }
    }
}

struct WorkerDecoder {
    runtime: WorkerRuntime,
    controller: protocol::DecodeController,
}

impl ExternalVideoDecoder for WorkerDecoder {
    fn configure(&mut self, _: ExternalDecoderConfig, callback: DecodedCallback) -> bool {
        self.runtime.configure(callback)
    }

    fn decode(&mut self, input: ExternalEncodedInput) -> ExternalDecodeStatus {
        let byte_len = input.data.len();
        let keyframe = input.keyframe;
        let generation = self.runtime.state.decode.clone();
        if generation.is_valid() {
            generation.wait_for_capacity(
                DECODE_BACKPRESSURE_DEPTH,
                byte_len,
                DECODE_BACKPRESSURE_TIMEOUT,
            );
        }
        match self.controller.decode(
            &generation,
            input,
            byte_len,
            keyframe,
            Instant::now(),
            || {
                self.runtime
                    .state
                    .diagnostics
                    .update(|data| data.restarts += 1);
                let callback = self.runtime.callback.clone()?;
                self.runtime
                    .configure(callback)
                    .then(|| self.runtime.state.decode.clone())
            },
        ) {
            protocol::DecodeDecision::Accepted => {
                self.runtime.state.wakeup.signal();
                ExternalDecodeStatus::Accepted
            }
            protocol::DecodeDecision::NeedKeyframe { budget_exceeded } => {
                if budget_exceeded {
                    self.runtime.state.wakeup.signal();
                    self.runtime.state.diagnostics.update(|data| {
                        data.failed = true;
                        data.waiting_for_keyframe = true;
                        data.fallback_reason = Some("input_budget_exceeded".into());
                    });
                }
                ExternalDecodeStatus::NeedKeyframe
            }
            protocol::DecodeDecision::Fallback => ExternalDecodeStatus::Fallback,
        }
    }

    fn release(&mut self) {
        self.runtime.release();
    }

    fn info(&self) -> ExternalDecoderInfo {
        ExternalDecoderInfo {
            name: self.runtime.state.diagnostics.name(),
            hardware: self.runtime.state.hardware.load(Ordering::Acquire),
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
    _job: Option<ProcessJob>,
    pipe: Option<Connection>,
    nonce: [u8; 16],
    next: u64,
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn target_gpu_device_from_env() -> Option<String> {
    std::env::var("TUNGSTN_PRESENTATION_GPU_DEVICE")
        .ok()
        .filter(|value| {
            !value.trim().is_empty() && value.len() <= MAX_TARGET_GPU_DEVICE_LEN && value.is_ascii()
        })
}

impl Process {
    fn connect(binary: &Path, codec: &str, state: &State) -> Result<Self, String> {
        let nonce = *uuid::Uuid::new_v4().as_bytes();
        let path = format!(r"\\.\pipe\tungstn-present-decode-{}", uuid::Uuid::new_v4());
        let listener = Listener::new(&path, true).map_err(|e| e.to_string())?;
        let mut command = Command::new(binary);
        crate::worker_environment::configure(
            &mut command,
            crate::worker_environment::WorkerRole::Decode,
        );
        let child = command
            .args(["--pipe", &path, "--owner", &std::process::id().to_string()])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut process = Self {
            child,
            _job: None,
            pipe: None,
            nonce,
            next: 0,
        };
        process._job =
            Some(ProcessJob::attach(process.child.as_handle()).map_err(|e| e.to_string())?);
        io::Write::write_all(
            &mut process.child.stdin.take().expect("piped worker stdin"),
            &nonce,
        )
        .map_err(|error| error.to_string())?;

        process.accept_worker(listener, state)?;
        let id = process.send(Operation::Configure {
            codec: codec.into(),
            target_gpu_device: target_gpu_device_from_env(),
        })?;
        process.wait_configured(id, state)?;
        Ok(process)
    }

    fn accept_worker(&mut self, mut listener: Listener, state: &State) -> Result<(), String> {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            match listener.accept() {
                Ok(pipe) if pipe.peer_pid() == self.child.id() => {
                    self.pipe = Some(pipe);
                    return Ok(());
                }
                Ok(_) => return Err("unexpected decoder process connected".into()),
                Err((mut again, error))
                    if error.kind() == io::ErrorKind::WouldBlock && !state.decode.is_closed() =>
                {
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        return Err(error.to_string());
                    };
                    if remaining.is_zero() {
                        return Err(error.to_string());
                    }
                    let accept_ev = again.accept_event().map_err(|e| e.to_string())?;
                    let _ = transport::wait_many(
                        &[state.wakeup.as_handle(), accept_ev],
                        remaining.min(WAIT_SLICE),
                    );
                    listener = again;
                }
                Err((_, error)) => return Err(error.to_string()),
            }
        }
    }

    fn wait_configured(&self, id: u64, state: &State) -> Result<(), String> {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if state.decode.is_closed() {
                return Err("decoder configuration cancelled".into());
            }
            match self.receive()? {
                Some(Response {
                    request_id,
                    event:
                        Event::Configured {
                            adapter_luid,
                            backend,
                            decode_device,
                        },
                    ..
                }) if request_id == id => {
                    let device = decode_device
                        .map(|value| {
                            value
                                .trim()
                                .chars()
                                .filter(|c| c.is_ascii() && !c.is_ascii_control())
                                .take(protocol::MAX_DECODE_DEVICE_LEN)
                                .collect::<String>()
                        })
                        .filter(|value| !value.trim().is_empty())
                        .unwrap_or(adapter_luid);
                    state.diagnostics.update(|data| {
                        data.backend = Some(backend);
                        data.device = Some(device);
                    });
                    return Ok(());
                }
                Some(Response {
                    event: Event::Error { message },
                    ..
                }) => return Err(message),
                Some(_) => return Err("unexpected decoder configuration response".into()),
                None => {
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        return Err("decoder configuration timed out".into());
                    };
                    if remaining.is_zero() {
                        return Err("decoder configuration timed out".into());
                    }
                    let read_ev = self
                        .pipe
                        .as_ref()
                        .ok_or("missing decoder connection")?
                        .read_event()
                        .map_err(|e| e.to_string())?;
                    let _ = transport::wait_many(
                        &[state.wakeup.as_handle(), read_ev],
                        remaining.min(WAIT_SLICE),
                    );
                }
            }
        }
    }

    fn send(&mut self, operation: Operation) -> Result<u64, String> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or("decoder identity exhausted")?;
        self.pipe
            .as_ref()
            .ok_or("missing decoder connection")?
            .send(&Request {
                version: protocol::VERSION,
                nonce: self.nonce,
                generation: 1,
                request_id: self.next,
                operation,
            })
            .map_err(|e| e.to_string())?;
        Ok(self.next)
    }

    fn receive(&self) -> Result<Option<Response>, String> {
        match self
            .pipe
            .as_ref()
            .ok_or("missing decoder connection")?
            .receive::<Response>()
        {
            Ok(response)
                if response.version == protocol::VERSION
                    && tungstn_media_presentation_protocol::nonce_matches(
                        &response.nonce,
                        &self.nonce,
                    )
                    && response.generation == 1
                    && response.request_id > 0
                    && response.request_id <= self.next =>
            {
                Ok(Some(response))
            }
            Ok(_) => Err("invalid decoder response identity".into()),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn handle_response(
        &self,
        response: Response,
        state: &Arc<State>,
        callback: &DecodedCallback,
        sequence: &mut FrameSequence,
        awaiting_accept: &mut Option<(u64, Pixels, Instant)>,
        in_flight_inputs: &mut HashMap<u64, (u32, usize)>,
    ) -> Result<(), String> {
        match response.event {
            Event::Output {
                input_id,
                rtp_timestamp,
                frame,
            } => {
                let (expected_rtp, byte_len) = in_flight_inputs
                    .remove(&input_id)
                    .ok_or("unassociated decoder output")?;
                if rtp_timestamp != expected_rtp {
                    return Err("decoder association mismatch".into());
                }
                state.decode.complete(byte_len);
                sequence
                    .observe(&frame, &self.nonce)
                    .map_err(str::to_owned)?;
                let texture = frame
                    .texture
                    .as_ref()
                    .ok_or("expected GPU decoder output")?;
                let texture = self
                    .pipe
                    .as_ref()
                    .ok_or("missing decoder connection")?
                    .duplicate_texture(texture.nt_handle)
                    .map_err(|e| e.to_string())?;
                state.hardware.store(true, Ordering::Release);
                state.diagnostics.update(|data| {
                    data.hardware_decoding = Some(true);
                    data.decoded += 1;
                    data.outputs += 1;
                    data.live_leases += 1;
                    data.live_fds += 1;
                    data.live_bytes += frame.size;
                });
                callback.decoded(
                    Arc::new(WorkerFrame {
                        descriptor: *frame,
                        texture,
                        state: state.clone(),
                    }),
                    rtp_timestamp,
                );
                Ok(())
            }
            Event::Dropped { input_id } => {
                let (_, byte_len) = in_flight_inputs
                    .remove(&input_id)
                    .ok_or("unknown dropped decoder input")?;
                state.decode.complete(byte_len);
                state.diagnostics.update(|data| data.dropped += 1);
                Ok(())
            }
            Event::Accepted => {
                let (expected_id, _pixels, _sent) = awaiting_accept
                    .take()
                    .ok_or("unexpected decoder acceptance")?;
                if expected_id != response.request_id {
                    return Err("decoder acceptance mismatch".into());
                }
                Ok(())
            }
            Event::Error { message } => Err(message),
            Event::Configured { .. } => Err("unexpected decoder response".into()),
        }
    }

    fn run(&mut self, state: &Arc<State>, callback: DecodedCallback) -> Result<(), String> {
        let mut sequence = FrameSequence::default();
        let mut awaiting_accept = None::<(u64, Pixels, Instant)>;
        let mut in_flight_inputs = HashMap::<u64, (u32, usize)>::new();
        let mut needs_key = true;
        while state.decode.is_valid() {
            if awaiting_accept
                .as_ref()
                .is_some_and(|(_, _, sent)| sent.elapsed() > TIMEOUT)
            {
                return Err("decoder input timed out".into());
            }
            while let Some(response) = self.receive()? {
                self.handle_response(
                    response,
                    state,
                    &callback,
                    &mut sequence,
                    &mut awaiting_accept,
                    &mut in_flight_inputs,
                )?;
            }
            let (releases, input) = state.decode.poll_worker_work(awaiting_accept.is_some());
            for token in releases {
                self.send(Operation::Release { token })?;
            }
            if let Some(input) = input {
                if needs_key && !input.keyframe {
                    return Err("decoder first input was not a keyframe".into());
                }
                needs_key = false;
                if in_flight_inputs.len() >= MAX_PENDING_INPUTS {
                    return Err("decoder output association budget exceeded".into());
                }
                let byte_len = input.data.len();
                let packet = Pixels::new(&input.data).map_err(|e| e.to_string())?;
                let id = self.send(Operation::Input {
                    mapping: packet.handle(),
                    size: byte_len as u64,
                    rtp_timestamp: input.rtp_timestamp,
                    keyframe: input.keyframe,
                })?;
                in_flight_inputs.insert(id, (input.rtp_timestamp, byte_len));
                state.diagnostics.update(|data| {
                    data.inputs += 1;
                    data.waiting_for_keyframe = false;
                });
                awaiting_accept = Some((id, packet, Instant::now()));
            }
            if !state.decode.is_valid() || state.decode.has_worker_work(awaiting_accept.is_some()) {
                continue;
            }
            let read_ev = self
                .pipe
                .as_ref()
                .ok_or("missing decoder connection")?
                .read_event()
                .map_err(|e| e.to_string())?;
            let _ = transport::wait_many(&[state.wakeup.as_handle(), read_ev], WAIT_SLICE);
        }
        if state.decode.is_closed() {
            let _ = self.send(Operation::Close);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION,
        windows::{Color, DXGI_BGRA8, DXGI_NV12, SharedTexture},
    };

    fn test_frame(state: Arc<State>, token: u64) -> WorkerFrame {
        let exe = std::env::current_exe().expect("current exe path");
        let file = std::fs::File::open(exe).expect("open read-only handle for test frame");
        let handle = OwnedHandle::from(file);
        WorkerFrame {
            descriptor: Frame {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: [5; 16],
                generation: 1,
                token,
                track_id: "decoder".into(),
                width: 4,
                height: 4,
                rotation: 0,
                color: Color {
                    primaries: 1,
                    transfer: 13,
                    matrix: 0,
                    full_range: Some(true),
                },
                preparation_us: 10,
                cpu_readback: false,
                webrtc_deadline_us: 0,
                webrtc_clock_us: 0,
                decode_monotonic_us: 0,
                decode_epoch_us: 0,
                mapping_handle: 0,
                size: 4 * 4 * 4,
                texture: Some(SharedTexture {
                    nt_handle: handle.as_raw_handle() as usize as u64,
                    dxgi_format: DXGI_BGRA8,
                    source_format: DXGI_NV12,
                    adapter_luid: "00000000000123de".into(),
                    subresource: 0,
                    cpu_upload: false,
                }),
            },
            texture: handle,
            state,
        }
    }

    #[test]
    fn worker_frame_drop_and_import_failure_signal_wakeup_immediately() {
        // Test import_failed() wakes waiter immediately and marks generation import-failed.
        let state = Arc::new(State::new(DecoderTelemetry::new()).expect("state"));
        let frame = test_frame(Arc::clone(&state), 7);
        let watcher = Arc::clone(&state);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = thread::spawn(move || {
            let result =
                transport::wait_many(&[watcher.wakeup.as_handle()], Duration::from_millis(500))
                    .expect("wait wakeup");
            let _ = tx.send((result, Instant::now()));
        });
        thread::sleep(Duration::from_millis(15));
        let sent = Instant::now();
        frame.import_failed();
        let (idx, woken) = rx.recv().expect("wakeup event");
        waiter.join().expect("waiter");
        assert_eq!(idx, Some(0));
        assert!(woken.saturating_duration_since(sent) < Duration::from_millis(100));
        assert!(state.decode.is_import_failed());
        assert!(!frame.valid());
        drop(frame);

        // Test WorkerFrame::drop() enqueues lease release and wakes waiter immediately.
        let state = Arc::new(State::new(DecoderTelemetry::new()).expect("state"));
        let frame = test_frame(Arc::clone(&state), 42);
        let watcher = Arc::clone(&state);
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = thread::spawn(move || {
            let result =
                transport::wait_many(&[watcher.wakeup.as_handle()], Duration::from_millis(500))
                    .expect("wait wakeup");
            let _ = tx.send((result, Instant::now()));
        });
        thread::sleep(Duration::from_millis(15));
        let sent = Instant::now();
        drop(frame);
        let (idx, woken) = rx.recv().expect("wakeup event");
        waiter.join().expect("waiter");
        assert_eq!(idx, Some(0));
        assert!(woken.saturating_duration_since(sent) < Duration::from_millis(100));
        let (mut releases, _) = state.decode.poll_worker_work(true);
        assert_eq!(releases.pop_front(), Some(42));
    }

    #[test]
    fn maps_supported_external_sdp_codecs_to_worker_names() {
        assert_eq!(map_external_codec("H264"), Some("h264"));
        assert_eq!(map_external_codec("h264"), Some("h264"));
        assert_eq!(map_external_codec("AV1"), Some("av1"));
        assert_eq!(map_external_codec("av1"), Some("av1"));
        assert_eq!(map_external_codec("VP9"), Some("vp9"));
        assert_eq!(map_external_codec("vp9"), Some("vp9"));
        assert_eq!(map_external_codec("H265"), Some("hevc"));
        assert_eq!(map_external_codec("h265"), Some("hevc"));
        assert_eq!(map_external_codec("HEVC"), Some("hevc"));
        assert_eq!(map_external_codec("hevc"), Some("hevc"));
        assert_eq!(map_external_codec("VP8"), None);
        assert_eq!(map_external_codec(""), None);
        assert_eq!(map_external_codec("MPEG2"), None);
    }
}

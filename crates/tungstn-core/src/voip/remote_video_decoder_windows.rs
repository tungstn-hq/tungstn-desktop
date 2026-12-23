//! SDK callback adapter; codecs and D3D devices live only in a supervised worker.
use super::remote_video_diagnostics::DecoderTelemetry;
use livekit::webrtc::native::external_video_decoder::{
    self as sdk, DecodedCallback, ExternalVideoDecoder, NativeDecodedFrame,
    ffi::{ExternalDecodeStatus, ExternalDecoderConfig, ExternalDecoderInfo, ExternalEncodedInput},
};
use std::{
    any::Any,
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
    windows::{Frame, FrameSequence},
    windows_decode::{self as protocol, Event, Operation, Request, Response},
    windows_transport::{Connection, Listener, Pixels, ProcessJob},
};
const TIMEOUT: Duration = Duration::from_secs(2);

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
            (codec == "H264").then(|| {
                Box::new(WorkerDecoder {
                    runtime: WorkerRuntime {
                        binary: binary.clone(),
                        running: None,
                        callback: None,
                        state: Arc::new(State::new(DecoderTelemetry::new())),
                    },
                    controller: protocol::DecodeController::new(Instant::now()),
                }) as Box<dyn ExternalVideoDecoder>
            })
        }));
    });
}
struct State {
    decode: Arc<protocol::DecodeGeneration<ExternalEncodedInput>>,
    hardware: AtomicBool,
    diagnostics: Arc<DecoderTelemetry>,
}
impl State {
    fn new(diagnostics: Arc<DecoderTelemetry>) -> Self {
        Self {
            decode: Arc::new(protocol::DecodeGeneration::new()),
            hardware: AtomicBool::new(false),
            diagnostics,
        }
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
        self.state.diagnostics.update(|data| {
            data.live_leases = data.live_leases.saturating_sub(1);
            data.live_fds = data.live_fds.saturating_sub(1);
            data.live_bytes = data.live_bytes.saturating_sub(self.descriptor.size);
        });
    }
}
struct WorkerRuntime {
    binary: PathBuf,
    running: Option<JoinHandle<()>>,
    callback: Option<DecodedCallback>,
    state: Arc<State>,
}
impl WorkerRuntime {
    fn configure(&mut self, callback: DecodedCallback) -> bool {
        self.release();
        self.callback = Some(callback.clone());
        self.state = Arc::new(State::new(self.state.diagnostics.clone()));
        self.state.diagnostics.update(|data| {
            data.failed = false;
            data.waiting_for_keyframe = true;
            data.hardware_decoding = None;
        });
        let state = self.state.clone();
        let binary = self.binary.clone();
        let (ready, initialized) = std::sync::mpsc::sync_channel(1);
        let spawned = thread::Builder::new().name("windows-video-decode".into()).spawn(move || {
            let result = Process::connect(&binary, &state);
            let _ = ready.send(result.is_ok());
            let result = result.and_then(|mut process| process.run(&state, callback));
            if let Err(error) = result { tracing::debug!(%error, "Windows native decode failed; requesting SDK fallback"); }
            state.decode.fail();
            if !state.decode.is_closed() {
                state.diagnostics.update(|data| { data.failed = true; data.waiting_for_keyframe = true;
                    data.decode_failures += 1; data.fallback_reason.get_or_insert_with(|| "native_decode_failed".into()); });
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
            protocol::DecodeDecision::Accepted => ExternalDecodeStatus::Accepted,
            protocol::DecodeDecision::NeedKeyframe { budget_exceeded } => {
                if budget_exceeded {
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
impl Process {
    fn connect(binary: &Path, state: &State) -> Result<Self, String> {
        let nonce = *uuid::Uuid::new_v4().as_bytes();
        let path = format!(r"\\.\pipe\tungstn-present-decode-{}", uuid::Uuid::new_v4());
        let mut listener = Listener::new(&path, true).map_err(|e| e.to_string())?;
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
        let deadline = Instant::now() + TIMEOUT;
        loop {
            match listener.accept() {
                Ok(pipe) if pipe.peer_pid() == process.child.id() => {
                    process.pipe = Some(pipe);
                    break;
                }
                Ok(_) => return Err("unexpected decoder process connected".into()),
                Err((again, error))
                    if error.kind() == io::ErrorKind::WouldBlock
                        && Instant::now() < deadline
                        && !state.decode.is_closed() =>
                {
                    listener = again;
                    thread::sleep(Duration::from_millis(2));
                }
                Err((_, error)) => return Err(error.to_string()),
            }
        }
        let id = process.send(Operation::Configure)?;
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if Instant::now() > deadline || state.decode.is_closed() {
                return Err("decoder configuration cancelled/timed out".into());
            }
            match process.receive()? {
                Some(Response {
                    request_id,
                    event: Event::Configured { adapter_luid },
                    ..
                }) if request_id == id => {
                    state.diagnostics.update(|data| {
                        data.backend = Some("mf-d3d11".into());
                        data.device = Some(adapter_luid);
                    });
                    return Ok(process);
                }
                Some(Response {
                    event: Event::Error { message },
                    ..
                }) => return Err(message),
                Some(_) => return Err("unexpected decoder configuration response".into()),
                None => thread::sleep(Duration::from_millis(2)),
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
    fn run(&mut self, state: &Arc<State>, callback: DecodedCallback) -> Result<(), String> {
        let mut sequence = FrameSequence::default();
        let mut awaiting = None::<(u64, u32, Pixels, Instant, bool, usize)>;
        let mut needs_key = true;
        while state.decode.is_valid() {
            if awaiting.as_ref().is_some_and(|v| v.3.elapsed() > TIMEOUT) {
                return Err("decoder input timed out".into());
            }
            while let Some(response) = self.receive()? {
                match response.event {
                    Event::Output {
                        input_id,
                        rtp_timestamp,
                        frame,
                    } => {
                        let wait = awaiting.as_mut().ok_or("unassociated decoder output")?;
                        if input_id != wait.0
                            || response.request_id != wait.0
                            || rtp_timestamp != wait.1
                            || wait.4
                        {
                            return Err("decoder association mismatch".into());
                        }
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
                        wait.4 = true;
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
                    }
                    Event::Complete => {
                        let wait = awaiting.take().ok_or("unexpected decoder completion")?;
                        if wait.0 != response.request_id {
                            return Err("decoder completion mismatch".into());
                        }
                        state.decode.complete(wait.5);
                        if !wait.4 {
                            state.diagnostics.update(|data| data.dropped += 1);
                        }
                    }
                    Event::Error { message } => return Err(message),
                    _ => return Err("unexpected decoder response".into()),
                }
            }
            let (releases, input) = state.decode.poll_worker_work(awaiting.is_some());
            for token in releases {
                self.send(Operation::Release { token })?;
            }
            if let Some(input) = input {
                if needs_key && !input.keyframe {
                    return Err("decoder first input was not a keyframe".into());
                }
                needs_key = false;
                let packet = Pixels::new(&input.data).map_err(|e| e.to_string())?;
                let id = self.send(Operation::Input {
                    mapping: packet.handle(),
                    size: input.data.len() as u64,
                    rtp_timestamp: input.rtp_timestamp,
                    keyframe: input.keyframe,
                })?;
                state.diagnostics.update(|data| {
                    data.inputs += 1;
                    data.waiting_for_keyframe = false;
                });
                awaiting = Some((
                    id,
                    input.rtp_timestamp,
                    packet,
                    Instant::now(),
                    false,
                    input.data.len(),
                ));
            }
            thread::sleep(Duration::from_millis(2));
        }
        Ok(())
    }
}

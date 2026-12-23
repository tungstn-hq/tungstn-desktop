//! Handle reception only: no codec, GPU driver, LiveKit, or room dependency.

mod wire;

use std::{
    collections::HashMap,
    io,
    os::fd::{AsFd, OwnedFd},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
};

use napi::{
    Error, Result, Status,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use tungstn_media_presentation_protocol::{
    leases::LeaseBudget,
    linux::{Frame, Release, parse_nonce},
    transport,
};

use wire::LinuxPresentationFrame;

type Callback =
    ThreadsafeFunction<LinuxPresentationFrame, (), LinuxPresentationFrame, Status, false, true>;

struct Lease {
    _fds: Vec<OwnedFd>,
    release: Release,
    socket: Arc<OwnedFd>,
    released: bool,
}

#[derive(Default)]
struct Leases {
    budget: LeaseBudget,
    held: HashMap<String, Lease>,
}

struct State {
    nonce: [u8; 16],
    closed: AtomicBool,
    listener: OwnedFd,
    wakeup: transport::Wakeup,
    leases: Mutex<Leases>,
}

#[napi]
pub struct LinuxPresentationReceiver {
    state: Arc<State>,
    directory: tempfile::TempDir,
    thread: Mutex<Option<JoinHandle<()>>>,
}

fn failure(error: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

#[napi]
impl LinuxPresentationReceiver {
    #[napi(constructor)]
    pub fn new(nonce_hex: String) -> Result<Self> {
        let nonce = parse_nonce(&nonce_hex).map_err(failure)?;
        let base = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        // tempfile creates an unpredictable directory with mode 0700, including under /tmp.
        let directory = tempfile::Builder::new()
            .prefix("tungstn-present-")
            .tempdir_in(base)
            .map_err(failure)?;
        let listener = transport::listen(&directory.path().join("frames.sock")).map_err(failure)?;
        let wakeup = transport::Wakeup::new().map_err(failure)?;
        Ok(Self {
            state: Arc::new(State {
                nonce,
                closed: AtomicBool::new(false),
                listener,
                wakeup,
                leases: Mutex::default(),
            }),
            directory,
            thread: Mutex::new(None),
        })
    }

    #[napi(getter)]
    pub fn socket_path(&self) -> String {
        self.directory
            .path()
            .join("frames.sock")
            .to_string_lossy()
            .into_owned()
    }

    #[napi]
    pub fn start(&self, callback: Callback) -> Result<()> {
        let mut slot = self.thread.lock().map_err(failure)?;
        if slot.is_some() || self.state.closed.load(Ordering::Acquire) {
            return Err(failure("receiver already started or closed"));
        }
        let state = Arc::clone(&self.state);
        *slot = Some(
            thread::Builder::new()
                .name("linux-presentation".into())
                .spawn(move || receive_loop(state, callback))
                .map_err(failure)?,
        );
        Ok(())
    }

    #[napi]
    pub fn release(&self, frame_token: String) -> Result<()> {
        // Tokens include the receiver generation. Duplicate/late acknowledgments are harmless.
        let mut marked = false;
        if let Some(lease) = self
            .state
            .leases
            .lock()
            .map_err(failure)?
            .held
            .get_mut(&frame_token)
        {
            lease.released = true;
            marked = true;
        }
        if self.state.closed.load(Ordering::Acquire) {
            let _ = flush_releases(&self.state);
        } else if marked {
            self.state.wakeup.signal();
        }
        Ok(())
    }

    #[napi]
    pub fn confirm_import(&self, frame_token: String, device: Option<String>) -> Result<()> {
        if let Some(lease) = self
            .state
            .leases
            .lock()
            .map_err(failure)?
            .held
            .get_mut(&frame_token)
        {
            lease.release.import_succeeded = true;
            lease.release.import_device = device.filter(|name| name.len() <= 128);
        }
        Ok(())
    }

    #[napi]
    pub fn reject_import(&self, frame_token: String) -> Result<()> {
        let mut marked = false;
        if let Some(lease) = self
            .state
            .leases
            .lock()
            .map_err(failure)?
            .held
            .get_mut(&frame_token)
        {
            lease.release.import_failed = true;
            lease.release.import_succeeded = false;
            lease.release.import_device = None;
            lease.released = true;
            marked = true;
        }
        if self.state.closed.load(Ordering::Acquire) {
            let _ = flush_releases(&self.state);
        } else if marked {
            self.state.wakeup.signal();
        }
        Ok(())
    }

    #[napi]
    pub fn close(&self) -> Result<()> {
        self.state.closed.store(true, Ordering::Release);
        self.state.wakeup.signal();
        if let Some(thread) = self.thread.lock().map_err(failure)?.take() {
            let _ = thread.join();
        }
        // Do not acknowledge GPU consumption on close. The producer must retire unreleased
        // surfaces on disconnect. The receiver's FDs remain alive until the object is dropped.
        Ok(())
    }
}

impl Drop for LinuxPresentationReceiver {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn receive_loop(state: Arc<State>, callback: Callback) {
    let mut connections: Vec<Arc<OwnedFd>> = Vec::new();
    loop {
        state.wakeup.drain();
        if state.closed.load(Ordering::Acquire) {
            break;
        }
        while connections.len() < 12 {
            match transport::accept(&state.listener) {
                Ok(socket) => connections.push(Arc::new(socket)),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = flush_releases(&state);
        connections.retain(|socket| {
            loop {
                if state.closed.load(Ordering::Acquire) {
                    break true;
                }
                match transport::receive::<Frame>(socket) {
                    Ok((frame, fds)) => {
                        if receive_frame(&state, &callback, Arc::clone(socket), frame, fds).is_err()
                        {
                            break false;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break true,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break false,
                }
            }
        });
        let retry_releases = flush_releases(&state);
        if state.closed.load(Ordering::Acquire) {
            break;
        }
        let mut wait_fds = Vec::with_capacity(connections.len() + 2);
        wait_fds.push(state.wakeup.as_fd());
        if connections.len() < 12 {
            wait_fds.push(state.listener.as_fd());
        }
        for socket in &connections {
            wait_fds.push(socket.as_fd());
        }
        let timeout_ms = if retry_releases { 2 } else { 50 };
        let _ = transport::wait_readable_many(&wait_fds, timeout_ms);
    }
    let _ = flush_releases(&state);
}

fn flush_releases(state: &State) -> bool {
    let mut leases = state
        .leases
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Leases { budget, held } = &mut *leases;
    let mut retry_needed = false;
    held.retain(|_, lease| {
        if !lease.released {
            return true;
        }
        match transport::send(&lease.socket, &lease.release, &[]) {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                retry_needed = true;
                true
            }
            _ => {
                budget.release(lease.release.generation, lease.release.token);
                false
            }
        }
    });
    retry_needed
}

fn receive_frame(
    state: &State,
    callback: &Callback,
    socket: Arc<OwnedFd>,
    frame: Frame,
    fds: Vec<OwnedFd>,
) -> Result<()> {
    let bytes = frame.validate(&state.nonce, fds.len()).map_err(failure)?;
    let key = format!("{}:{}", frame.generation, frame.token);
    let mut leases = state.leases.lock().map_err(failure)?;
    if leases.held.contains_key(&key) {
        return Err(failure("duplicate presentation token"));
    }
    if !leases
        .budget
        .reserve(frame.generation, frame.token, &frame.track_id, bytes)
    {
        // Reject before allocating/copying pixels. If a release cannot be sent, disconnect;
        // the sender then retires that connection's pending work.
        transport::send(&socket, &frame.release(), &[]).map_err(failure)?;
        return Ok(());
    }
    let received = transport::monotonic_us();
    let (output, held_fds) = match wire::project(&frame, fds, received) {
        Ok(output) => output,
        Err(error) => {
            leases.budget.release(frame.generation, frame.token);
            let mut rejected = frame.release();
            rejected.import_failed = true;
            // No import happened. Tell the producer to use its compatibility route instead
            // of stranding a lease on a connection that we never handed to Electron.
            transport::send(&socket, &rejected, &[]).map_err(failure)?;
            eprintln!("[native-video] Linux surface projection failed: {error}");
            return Ok(());
        }
    };
    leases.held.insert(
        key.clone(),
        Lease {
            _fds: held_fds,
            release: frame.release(),
            socket,
            released: false,
        },
    );
    drop(leases);
    if callback.call(output, ThreadsafeFunctionCallMode::NonBlocking) != Status::Ok
        && let Some(lease) = state.leases.lock().map_err(failure)?.held.get_mut(&key)
    {
        lease.released = true;
    }
    Ok(())
}

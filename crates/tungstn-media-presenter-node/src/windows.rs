//! Windows presentation ownership only. No room, codec or capture state lives in the addon.
mod wire;

use napi::{
    Error, Result, Status,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use std::{
    collections::HashMap,
    io,
    os::windows::io::OwnedHandle,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread::{self, JoinHandle},
};
use tungstn_media_presentation_protocol::{
    leases::LeaseBudget,
    windows::{Frame, FrameSequence, Release, parse_nonce},
    windows_transport::{self as transport, Connection, Listener},
};
use wire::WindowsPresentationFrame;

type Callback =
    ThreadsafeFunction<WindowsPresentationFrame, (), WindowsPresentationFrame, Status, false, true>;
struct Lease {
    _texture: Option<OwnedHandle>,
    connection: Arc<Connection>,
    release: Release,
    released: bool,
}
#[derive(Default)]
struct Leases {
    budget: LeaseBudget,
    held: HashMap<String, Lease>,
}
struct State {
    nonce: [u8; 16],
    expected_pid: AtomicU32,
    closed: AtomicBool,
    leases: Mutex<Leases>,
}

#[napi]
pub struct WindowsPresentationReceiver {
    state: Arc<State>,
    pipe_path: String,
    listener: Mutex<Option<Listener>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}
fn failure(error: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

#[napi]
impl WindowsPresentationReceiver {
    #[napi(constructor)]
    pub fn new(nonce_hex: String) -> Result<Self> {
        let nonce = parse_nonce(&nonce_hex).map_err(failure)?;
        let pipe_path = format!(
            r"\\.\pipe\tungstn-present-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        let listener = Listener::new(&pipe_path, true).map_err(failure)?;
        Ok(Self {
            state: Arc::new(State {
                nonce,
                expected_pid: AtomicU32::new(0),
                closed: AtomicBool::new(false),
                leases: Mutex::default(),
            }),
            pipe_path,
            listener: Mutex::new(Some(listener)),
            thread: Mutex::new(None),
        })
    }
    #[napi]
    pub fn set_expected_pid(&self, pid: u32) {
        self.state.expected_pid.store(pid, Ordering::Release);
    }

    #[napi(getter)]
    pub fn pipe_path(&self) -> String {
        self.pipe_path.clone()
    }
    #[napi]
    pub fn start(&self, callback: Callback) -> Result<()> {
        let mut slot = self.thread.lock().map_err(failure)?;
        if slot.is_some() || self.state.closed.load(Ordering::Acquire) {
            return Err(failure("receiver already started or closed"));
        }
        let listener = self
            .listener
            .lock()
            .map_err(failure)?
            .take()
            .ok_or_else(|| failure("listener already consumed"))?;
        let state = self.state.clone();
        let path = self.pipe_path.clone();
        *slot = Some(
            thread::Builder::new()
                .name("windows-presentation".into())
                .spawn(move || receive_loop(state, path, listener, callback))
                .map_err(failure)?,
        );
        Ok(())
    }
    #[napi]
    pub fn release(&self, frame_token: String) -> Result<()> {
        if let Some(lease) = self
            .state
            .leases
            .lock()
            .map_err(failure)?
            .held
            .get_mut(&frame_token)
        {
            lease.released = true;
        }
        if self.state.closed.load(Ordering::Acquire) {
            flush_releases(&self.state);
        }
        Ok(())
    }
    #[napi]
    pub fn reject_import(&self, frame_token: String) -> Result<()> {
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
        }
        if self.state.closed.load(Ordering::Acquire) {
            flush_releases(&self.state);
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
            lease.release.import_device = device.filter(|id| id.len() <= 128 && id.is_ascii());
        }
        Ok(())
    }
    #[napi]
    pub fn close(&self) -> Result<()> {
        self.state.closed.store(true, Ordering::Release);
        self.listener.lock().map_err(failure)?.take();
        if let Some(thread) = self.thread.lock().map_err(failure)?.take() {
            let _ = thread.join();
        }
        Ok(())
    }
}
impl Drop for WindowsPresentationReceiver {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn receive_loop(state: Arc<State>, path: String, first: Listener, callback: Callback) {
    let mut listener = Some(first);
    let mut connections: Vec<(Arc<Connection>, FrameSequence)> = Vec::new();
    while !state.closed.load(Ordering::Acquire) {
        if connections.len() < 12 {
            if listener.is_none() {
                listener = Listener::new(&path, false).ok();
            }
            if let Some(pending) = listener.take() {
                match pending.accept() {
                    Ok(connection)
                        if connection.peer_pid() == state.expected_pid.load(Ordering::Acquire) =>
                    {
                        connections.push((Arc::new(connection), FrameSequence::default()))
                    }
                    Err((pending, error)) if error.kind() == io::ErrorKind::WouldBlock => {
                        listener = Some(pending)
                    }
                    Ok(_) | Err(_) => {}
                }
            }
        }
        flush_releases(&state);
        connections.retain_mut(|(connection, sequence)| {
            connection.peer_pid() == state.expected_pid.load(Ordering::Acquire)
                && match connection.receive::<Frame>() {
                    Ok(frame) => {
                        sequence.observe(&frame, &state.nonce).is_ok()
                            && receive_frame(&state, &callback, connection.clone(), frame).is_ok()
                    }
                    Err(error) => error.kind() == io::ErrorKind::WouldBlock,
                }
        });
        thread::sleep(std::time::Duration::from_millis(2));
    }
    flush_releases(&state);
}

fn flush_releases(state: &State) {
    let mut leases = state
        .leases
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Leases { budget, held } = &mut *leases;
    held.retain(|_, lease| {
        if !lease.released {
            return true;
        }
        match lease.connection.send(&lease.release) {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => true,
            _ => {
                budget.release(lease.release.generation, lease.release.token);
                false
            }
        }
    });
}

fn receive_frame(
    state: &State,
    callback: &Callback,
    connection: Arc<Connection>,
    frame: Frame,
) -> Result<()> {
    let size = frame.validate(&state.nonce).map_err(failure)?;
    let key = format!("{}:{}", frame.generation, frame.token);
    let mut leases = state.leases.lock().map_err(failure)?;
    if leases.held.contains_key(&key) {
        return Err(failure("duplicate frame identity"));
    }
    if !leases
        .budget
        .reserve(frame.generation, frame.token, &frame.track_id, size)
    {
        connection.send(&frame.release()).map_err(failure)?;
        return Ok(());
    }
    let imported = if let Some(texture) = &frame.texture {
        connection
            .duplicate_texture(texture.nt_handle)
            .map(|handle| (None, Some(handle)))
    } else {
        connection
            .read_pixels(frame.mapping_handle, size)
            .map(|pixels| (Some(pixels), None))
    };
    let (pixels, texture) = match imported {
        Ok(imported) => imported,
        Err(error) => {
            leases.budget.release(frame.generation, frame.token);
            connection.send(&frame.release()).map_err(failure)?;
            return Err(failure(error));
        }
    };
    let output = wire::project(&frame, pixels, texture.as_ref(), transport::monotonic_us());
    leases.held.insert(
        key.clone(),
        Lease {
            _texture: texture,
            connection,
            release: frame.release(),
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

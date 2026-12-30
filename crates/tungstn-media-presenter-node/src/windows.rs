//! Windows presentation ownership only. No room, codec or capture state lives in the addon.
mod wire;

use napi::{
    Error, Result, Status,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    os::windows::io::{BorrowedHandle, OwnedHandle},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use tungstn_media_presentation_protocol::{
    leases::LeaseBudget,
    windows::{Frame, FrameSequence, Release, parse_nonce},
    windows_transport::{self as transport, Connection, Listener},
};
use wire::WindowsPresentationFrame;

const MAX_PENDING_REJECTS: usize = 32;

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
    in_flight: HashSet<String>,
    pending_rejects: VecDeque<(Arc<Connection>, Release)>,
}
struct State {
    nonce: [u8; 16],
    expected_pid: AtomicU32,
    closed: AtomicBool,
    wakeup: transport::Wakeup,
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
        let wakeup = transport::Wakeup::new().map_err(failure)?;
        Ok(Self {
            state: Arc::new(State {
                nonce,
                expected_pid: AtomicU32::new(0),
                closed: AtomicBool::new(false),
                wakeup,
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
        self.state.wakeup.signal();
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
        self.state.wakeup.signal();
        if self.state.closed.load(Ordering::Acquire) {
            let _ = flush_releases(&self.state);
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
        self.state.wakeup.signal();
        if self.state.closed.load(Ordering::Acquire) {
            let _ = flush_releases(&self.state);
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
        self.state.wakeup.signal();
        self.listener.lock().map_err(failure)?.take();
        if let Some(thread) = self.thread.lock().map_err(failure)?.take() {
            let _ = thread.join();
        }
        let _ = flush_releases(&self.state);
        self.state
            .leases
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pending_rejects
            .clear();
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
        let _ = flush_releases(&state);
        let expected_pid = state.expected_pid.load(Ordering::Acquire);
        connections.retain_mut(|(connection, sequence)| {
            if connection.peer_pid() != expected_pid {
                return false;
            }
            for _ in 0..16 {
                match connection.receive::<Frame>() {
                    Ok(frame) => {
                        if sequence.observe(&frame, &state.nonce).is_err()
                            || receive_frame(&state, &callback, connection.clone(), frame).is_err()
                        {
                            return false;
                        }
                        let _ = flush_releases(&state);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                    Err(_) => return false,
                }
            }
            true
        });
        let retry_releases = flush_releases(&state);

        if connections.len() < 12 {
            if listener.is_none() {
                listener = Listener::new(&path, false).ok();
            }
            if let Some(pending) = listener.as_mut()
                && pending.accept_event().is_err()
            {
                listener = None;
            }
        }
        let mut handles: Vec<BorrowedHandle<'_>> = Vec::with_capacity(2 + connections.len());
        handles.push(state.wakeup.as_handle());
        if connections.len() < 12
            && let Some(pending) = listener.as_mut()
            && let Ok(accept_ev) = pending.accept_event()
        {
            handles.push(accept_ev);
        }
        for (connection, _) in &connections {
            if let Ok(read_ev) = connection.read_event() {
                handles.push(read_ev);
            }
        }
        let timeout = if retry_releases {
            Duration::from_millis(2)
        } else {
            Duration::from_millis(100)
        };
        let _ = transport::wait_many(&handles, timeout);
    }
    let _ = flush_releases(&state);
    state
        .leases
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .pending_rejects
        .clear();
}

fn flush_releases(state: &State) -> bool {
    let mut leases = state
        .leases
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Leases {
        budget,
        held,
        in_flight: _,
        pending_rejects,
    } = &mut *leases;
    let mut retry_needed = false;
    pending_rejects.retain(|(connection, release)| match connection.send(release) {
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            retry_needed = true;
            true
        }
        _ => false,
    });
    held.retain(|_, lease| {
        if !lease.released {
            return true;
        }
        match lease.connection.send(&lease.release) {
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

fn reject_over_budget(
    leases: &mut Leases,
    connection: Arc<Connection>,
    release: Release,
) -> Result<()> {
    match connection.send(&release) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            if leases.pending_rejects.len() < MAX_PENDING_REJECTS {
                leases.pending_rejects.push_back((connection, release));
                Ok(())
            } else {
                Err(failure("pending over-budget release queue full"))
            }
        }
        Err(error) => Err(failure(error)),
    }
}

fn receive_frame(
    state: &State,
    callback: &Callback,
    connection: Arc<Connection>,
    frame: Frame,
) -> Result<()> {
    receive_frame_with(state, connection, frame, |output| {
        callback.call(output, ThreadsafeFunctionCallMode::NonBlocking)
    })
}

fn receive_frame_with(
    state: &State,
    connection: Arc<Connection>,
    frame: Frame,
    deliver: impl FnOnce(WindowsPresentationFrame) -> Status,
) -> Result<()> {
    let size = frame.validate(&state.nonce).map_err(failure)?;
    let key = format!("{}:{}", frame.generation, frame.token);
    {
        let mut leases = state.leases.lock().map_err(failure)?;
        if leases.held.contains_key(&key) || leases.in_flight.contains(&key) {
            return Err(failure("duplicate frame identity"));
        }
        if !leases
            .budget
            .reserve(frame.generation, frame.token, &frame.track_id, size)
        {
            return reject_over_budget(&mut leases, connection, frame.release());
        }
        leases.in_flight.insert(key.clone());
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
    let (output, texture) = match imported {
        Ok((pixels, texture)) => {
            let output = wire::project(&frame, pixels, texture.as_ref(), transport::monotonic_us());
            (output, texture)
        }
        Err(error) => {
            let mut leases = state.leases.lock().map_err(failure)?;
            leases.in_flight.remove(&key);
            leases.budget.release(frame.generation, frame.token);
            let _ = reject_over_budget(&mut leases, connection, frame.release());
            return Err(failure(error));
        }
    };
    {
        let mut leases = state.leases.lock().map_err(failure)?;
        leases.in_flight.remove(&key);
        leases.held.insert(
            key.clone(),
            Lease {
                _texture: texture,
                connection,
                release: frame.release(),
                released: false,
            },
        );
    }
    if deliver(output) != Status::Ok {
        {
            let mut leases = state.leases.lock().map_err(failure)?;
            if let Some(lease) = leases.held.get_mut(&key) {
                lease.released = true;
            }
        }
        state.wakeup.signal();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION, windows::MAX_RECORD_BYTES,
    };

    fn test_pipe_pair() -> (Connection, Arc<Connection>) {
        let path = format!(
            r"\\.\pipe\tungstn-present-node-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        );
        let listener = Listener::new(&path, true).expect("listener");
        let client = Connection::connect(&path, std::process::id()).expect("client");
        let server = listener
            .accept()
            .unwrap_or_else(|(_, error)| panic!("accept failed: {error}"));
        (client, Arc::new(server))
    }

    fn make_release(token: u64) -> Release {
        Release {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: [0x55; 16],
            generation: 1,
            token,
            import_failed: false,
            import_succeeded: false,
            import_device: None,
        }
    }

    fn saturate_send(conn: &Connection) -> usize {
        let filler = "B".repeat(MAX_RECORD_BYTES - 16);
        let mut sent = 0;
        for _ in 0..32 {
            match conn.send(&filler) {
                Ok(()) => sent += 1,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return sent,
                Err(error) => panic!("unexpected send error while saturating pipe: {error}"),
            }
        }
        panic!("expected pipe buffer to saturate with WouldBlock");
    }

    #[test]
    fn over_budget_reject_queues_on_would_block_avoids_hol_blocking_and_enforces_cap() {
        let state = State {
            nonce: [0x55; 16],
            expected_pid: AtomicU32::new(std::process::id()),
            closed: AtomicBool::new(false),
            wakeup: transport::Wakeup::new().expect("wakeup"),
            leases: Mutex::default(),
        };

        let (stalled_peer, stalled_server) = test_pipe_pair();
        let (healthy_peer, healthy_server) = test_pipe_pair();
        let filler_count = saturate_send(&stalled_server);

        // Over-budget reject on a backpressured pipe queues instead of tearing down the pipe.
        {
            let mut leases = state.leases.lock().expect("leases lock");
            reject_over_budget(&mut leases, Arc::clone(&stalled_server), make_release(101))
                .expect("WouldBlock should queue over-budget reject");
            // Push a healthy peer's pending reject behind the stalled one to verify no HOL block.
            leases
                .pending_rejects
                .push_back((Arc::clone(&healthy_server), make_release(202)));
            assert_eq!(leases.pending_rejects.len(), 2);
        }

        // First flush delivers the healthy peer's reject while retaining the stalled peer's reject.
        assert!(flush_releases(&state));
        let healthy_rel: Release = healthy_peer.receive().expect("healthy reject delivered");
        assert_eq!(healthy_rel.token, 202);
        assert_eq!(state.leases.lock().expect("lock").pending_rejects.len(), 1);

        // Drain the stalled peer's pipe buffer -> next flush delivers the queued reject.
        for _ in 0..filler_count {
            let _: String = stalled_peer.receive().expect("drain filler");
        }
        assert!(!flush_releases(&state));
        assert!(
            state
                .leases
                .lock()
                .expect("lock")
                .pending_rejects
                .is_empty()
        );
        let stalled_rel: Release = stalled_peer
            .receive()
            .expect("stalled reject delivered after drain");
        assert_eq!(stalled_rel.token, 101);

        // Saturate again and verify MAX_PENDING_REJECTS cap fails closed on overflow.
        let _ = saturate_send(&stalled_server);
        let mut leases = state.leases.lock().expect("leases lock");
        for idx in 0..MAX_PENDING_REJECTS {
            reject_over_budget(
                &mut leases,
                Arc::clone(&stalled_server),
                make_release(1_000 + idx as u64),
            )
            .expect("reject within cap should queue");
        }
        assert_eq!(leases.pending_rejects.len(), MAX_PENDING_REJECTS);
        assert!(
            reject_over_budget(
                &mut leases,
                Arc::clone(&stalled_server),
                make_release(9_999)
            )
            .is_err(),
            "exceeding MAX_PENDING_REJECTS must fail closed"
        );
    }

    fn make_cpu_frame(token: u64, mapping_handle: u64, width: u32, height: u32) -> Frame {
        Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: [0x55; 16],
            generation: 1,
            token,
            track_id: "track-a".into(),
            width,
            height,
            rotation: 0,
            color: tungstn_media_presentation_protocol::windows::Color::default(),
            preparation_us: 10,
            cpu_readback: false,
            webrtc_deadline_us: 20_000,
            webrtc_clock_us: 10_000,
            decode_monotonic_us: 5_000,
            decode_epoch_us: 0,
            mapping_handle,
            size: tungstn_media_presentation_protocol::windows::i420_size(width, height),
            texture: None,
        }
    }

    #[test]
    fn receive_frame_rejects_in_flight_duplicates_and_releases_on_error_or_callback_failure() {
        let state = State {
            nonce: [0x55; 16],
            expected_pid: AtomicU32::new(std::process::id()),
            closed: AtomicBool::new(false),
            wakeup: transport::Wakeup::new().expect("wakeup"),
            leases: Mutex::default(),
        };
        let (peer, server) = test_pipe_pair();
        let pixels = transport::Pixels::new(&[1_u8, 2, 3, 4, 128, 129]).expect("pixels");

        // 1. Key already present in `in_flight` must be rejected as duplicate without touching budget.
        state
            .leases
            .lock()
            .expect("lock")
            .in_flight
            .insert("1:1".into());
        let dup_err = receive_frame_with(
            &state,
            Arc::clone(&server),
            make_cpu_frame(1, pixels.handle(), 2, 2),
            |_| panic!("deliver must not run for in-flight duplicate"),
        )
        .expect_err("in-flight duplicate must fail");
        assert!(dup_err.reason.contains("duplicate"));
        assert_eq!(state.leases.lock().expect("lock").budget.live(), (0, 0));
        state.leases.lock().expect("lock").in_flight.remove("1:1");

        // 2. Import failure clears `in_flight`, releases budget, and sends/queues Release.
        let invalid_handle = 1_u64;
        assert!(
            receive_frame_with(
                &state,
                Arc::clone(&server),
                make_cpu_frame(2, invalid_handle, 2, 2),
                |_| panic!("deliver must not run on import failure"),
            )
            .is_err()
        );
        {
            let leases = state.leases.lock().expect("lock");
            assert!(leases.in_flight.is_empty());
            assert!(leases.held.is_empty());
            assert_eq!(leases.budget.live(), (0, 0));
        }
        let import_err_rel: Release = peer.receive().expect("release sent after import failure");
        assert_eq!(import_err_rel.token, 2);

        // 3. Callback returning non-Ok marks lease released, signals wakeup, and flushes cleanly.
        assert_eq!(
            transport::wait_many(&[state.wakeup.as_handle()], Duration::ZERO).expect("wakeup idle"),
            None
        );
        let mut delivered_bytes = Vec::new();
        receive_frame_with(
            &state,
            Arc::clone(&server),
            make_cpu_frame(3, pixels.handle(), 2, 2),
            |output| {
                // `state.leases` must NOT be held during callback delivery.
                let leases = state.leases.lock().expect("leases unlocked during deliver");
                assert!(leases.in_flight.is_empty());
                assert!(leases.held.contains_key("1:3"));
                delivered_bytes = output.pixels.expect("cpu pixels").to_vec();
                Status::GenericFailure
            },
        )
        .expect("callback non-Ok still returns Ok and marks lease released");
        assert_eq!(delivered_bytes, [1, 2, 3, 4, 128, 129]);
        assert_eq!(
            transport::wait_many(&[state.wakeup.as_handle()], Duration::ZERO)
                .expect("wakeup signaled on callback failure"),
            Some(0)
        );
        assert!(
            state
                .leases
                .lock()
                .expect("lock")
                .held
                .get("1:3")
                .expect("lease present")
                .released
        );
        assert!(!flush_releases(&state));
        let callback_err_rel: Release =
            peer.receive().expect("release flushed after callback fail");
        assert_eq!(callback_err_rel.token, 3);
        assert_eq!(state.leases.lock().expect("lock").budget.live(), (0, 0));

        // 4. Over-budget frame (4th lease on same track) sends Release and leaves `in_flight` clean.
        for token in 10..=12 {
            receive_frame_with(
                &state,
                Arc::clone(&server),
                make_cpu_frame(token, pixels.handle(), 2, 2),
                |_| Status::Ok,
            )
            .expect("within per-track lease limit");
        }
        receive_frame_with(
            &state,
            Arc::clone(&server),
            make_cpu_frame(13, pixels.handle(), 2, 2),
            |_| panic!("over-budget frame must not be delivered"),
        )
        .expect("over-budget rejection handled without pipe teardown");
        let over_budget_rel: Release = peer.receive().expect("over-budget release sent");
        assert_eq!(over_budget_rel.token, 13);
        {
            let leases = state.leases.lock().expect("lock");
            assert!(leases.in_flight.is_empty());
            assert_eq!(leases.held.len(), 3);
        }
    }
}

//! Two-hop Windows local preview relay preserving `WindowsPresentationReceiver`'s single-PID
//! trust boundary.
//!
//! `tungstn-node` creates a private owner-only named pipe (`D:P(A;;GA;;;OW)` +
//! `PIPE_REJECT_REMOTE_CLIENTS`) before spawning `tungstn-video-worker`, passes the 16-byte
//! `preview_nonce` over `stdin` (`TGPREV01` + nonce, zero secrets in CLI args or env vars),
//! verifies the connecting peer PID matches the spawned child, duplicates kernel handles
//! (`DuplicateHandle`, ~5 us, zero pixel bytes copied in `tungstn-node`), re-stamps Electron's
//! master `presentation_nonce` + relay generation/token, and forwards frames and releases between
//! `tungstn-video-worker` and Electron's `TUNGSTN_PRESENTATION_PIPE`.

use std::{
    collections::{HashMap, VecDeque},
    env, io,
    os::windows::io::{AsRawHandle, OwnedHandle},
    sync::Arc,
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;
use tungstn_media_presentation_protocol::{
    PRESENTATION_NONCE_SIZE, PRESENTATION_PROTOCOL_VERSION,
    windows::{Frame, FrameSequence, Release},
    windows_preview::{
        MAX_LOCAL_PREVIEW_LEASES, MAX_TARGET_GPU_DEVICE_LEN, PREVIEW_STDIN_MAGIC,
        PREVIEW_STDIN_PREFIX_LEN, PreviewControl,
    },
    windows_transport::{Connection, Listener, Wakeup, wait_many},
};
use zeroize::Zeroizing;

use super::{media_session::SCREEN_SHARE_TRACK_NAME, screen_share::PreviewControlState};

const CHILD_PID_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const WORKER_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const ELECTRON_CONNECT_RETRIES: usize = 10;
const ELECTRON_CONNECT_RETRY_DELAY: Duration = Duration::from_millis(25);
const CONTROL_SEND_TIMEOUT: Duration = Duration::from_secs(2);
const LEASE_RELEASE_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(2);
const MAX_PENDING_CONTROLS: usize = 16;
const MAX_DRAIN_PER_TICK: usize = 16;

/// Bootstrap parameters handed to `video_worker::launch_worker` for spawning
/// `tungstn-video-worker` with its private local preview pipe.
pub(super) struct WindowsPreviewBootstrap {
    pub(super) pipe_path: String,
    pub(super) owner_pid: u32,
    pub(super) stdin_prefix: Zeroizing<[u8; PREVIEW_STDIN_PREFIX_LEN]>,
    pub(super) child_pid_tx: oneshot::Sender<u32>,
}

/// Lifecycle owner for the background local preview relay thread.
pub(super) struct WindowsLocalPreviewRelay {
    cancellation: CancellationToken,
    wakeup: Arc<Wakeup>,
    initial_ready_rx: Option<oneshot::Receiver<bool>>,
    thread: Option<JoinHandle<()>>,
}

impl WindowsLocalPreviewRelay {
    /// Waits up to `timeout` for the relay to finish its initial worker + Electron pipe setup so
    /// `run_local_preview` and `PreviewKeyframeGuard` observe settled `native_preview_active`
    /// state before starting.
    pub(super) async fn wait_initial_ready(&mut self, timeout: Duration) -> bool {
        let Some(rx) = self.initial_ready_rx.take() else {
            return false;
        };
        matches!(tokio::time::timeout(timeout, rx).await, Ok(Ok(true)))
    }

    pub(super) async fn shutdown(mut self) {
        self.cancellation.cancel();
        self.wakeup.signal();
        if let Some(thread) = self.thread.take() {
            let _ = tokio::task::spawn_blocking(move || thread.join()).await;
        }
    }
}

impl Drop for WindowsLocalPreviewRelay {
    fn drop(&mut self) {
        self.cancellation.cancel();
        self.wakeup.signal();
    }
}

/// Prepares a per-worker owner-only local preview listener and spawns the relay thread if
/// Electron's native presentation endpoint is configured and not explicitly disabled via
/// `TUNGSTN_WINDOWS_LOCAL_PREVIEW=off|encoded`.
pub(super) fn prepare(
    preview_enabled_rx: watch::Receiver<PreviewControlState>,
    native_preview_active_tx: watch::Sender<bool>,
) -> Option<(WindowsPreviewBootstrap, WindowsLocalPreviewRelay)> {
    if is_native_preview_disabled_by_env() {
        tracing::info!(
            "Windows native local preview disabled via TUNGSTN_WINDOWS_LOCAL_PREVIEW; using encoded preview fallback"
        );
        return None;
    }

    let electron_pipe = env::var("TUNGSTN_PRESENTATION_PIPE").ok()?;
    let electron_pid = env::var("TUNGSTN_PRESENTATION_PID")
        .ok()
        .and_then(|raw| raw.parse::<u32>().ok())
        .filter(|&pid| pid != 0)?;
    let electron_nonce = crate::desktop_bootstrap::presentation_nonce()?;
    let target_gpu_device = env::var("TUNGSTN_PRESENTATION_GPU_DEVICE")
        .ok()
        .filter(|device| device.len() <= MAX_TARGET_GPU_DEVICE_LEN && device.is_ascii());

    prepare_with_endpoint(
        electron_pipe,
        electron_pid,
        electron_nonce,
        target_gpu_device,
        preview_enabled_rx,
        native_preview_active_tx,
    )
}

fn is_native_preview_disabled_by_env() -> bool {
    env::var("TUNGSTN_WINDOWS_LOCAL_PREVIEW")
        .ok()
        .is_some_and(|raw| matches!(raw.trim().to_ascii_lowercase().as_str(), "off" | "encoded"))
}

fn prepare_with_endpoint(
    electron_pipe: String,
    electron_pid: u32,
    electron_nonce: [u8; PRESENTATION_NONCE_SIZE],
    target_gpu_device: Option<String>,
    preview_enabled_rx: watch::Receiver<PreviewControlState>,
    native_preview_active_tx: watch::Sender<bool>,
) -> Option<(WindowsPreviewBootstrap, WindowsLocalPreviewRelay)> {
    let mut preview_nonce = Zeroizing::new([0_u8; PRESENTATION_NONCE_SIZE]);
    if aws_lc_rs::rand::fill(preview_nonce.as_mut()).is_err() {
        tracing::warn!("failed to generate cryptographic nonce for Windows local preview pipe");
        return None;
    }

    let owner_pid = std::process::id();
    let pipe_path = format!(
        r"\\.\pipe\tungstn-present-preview-{owner_pid}-{}",
        uuid::Uuid::new_v4()
    );
    let listener = match Listener::new(&pipe_path, true) {
        Ok(listener) => listener,
        Err(error) => {
            tracing::warn!(%error, "failed to create owner-only Windows local preview listener");
            return None;
        }
    };
    let wakeup = match Wakeup::new() {
        Ok(wakeup) => Arc::new(wakeup),
        Err(error) => {
            tracing::warn!(%error, "failed to create wakeup event for Windows local preview relay");
            return None;
        }
    };

    let mut stdin_prefix = Zeroizing::new([0_u8; PREVIEW_STDIN_PREFIX_LEN]);
    stdin_prefix[..PREVIEW_STDIN_MAGIC.len()].copy_from_slice(PREVIEW_STDIN_MAGIC);
    stdin_prefix[PREVIEW_STDIN_MAGIC.len()..].copy_from_slice(preview_nonce.as_ref());

    let (child_pid_tx, child_pid_rx) = oneshot::channel();
    let (initial_ready_tx, initial_ready_rx) = oneshot::channel();
    let cancellation = CancellationToken::new();
    let relay_cancellation = cancellation.clone();
    let relay_wakeup = Arc::clone(&wakeup);
    let notify_enabled_rx = preview_enabled_rx.clone();
    let electron_nonce = Zeroizing::new(electron_nonce);

    let thread = match thread::Builder::new()
        .name("windows-local-preview-relay".into())
        .spawn(move || {
            run_relay(RelayConfig {
                listener,
                child_pid_rx,
                worker_nonce: preview_nonce,
                electron_pipe,
                electron_pid,
                electron_nonce,
                target_gpu_device,
                preview_enabled_rx,
                native_preview_active_tx,
                initial_ready_tx,
                cancellation: relay_cancellation,
                wakeup: relay_wakeup,
            });
        }) {
        Ok(thread) => thread,
        Err(error) => {
            tracing::warn!(%error, "failed to spawn Windows local preview relay thread");
            return None;
        }
    };

    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let mut notify_enabled_rx = notify_enabled_rx;
        let notify_cancellation = cancellation.clone();
        let notify_wakeup = Arc::clone(&wakeup);
        handle.spawn(async move {
            loop {
                tokio::select! {
                    () = notify_cancellation.cancelled() => {
                        notify_wakeup.signal();
                        break;
                    }
                    changed = notify_enabled_rx.changed() => {
                        notify_wakeup.signal();
                        if changed.is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }

    Some((
        WindowsPreviewBootstrap {
            pipe_path,
            owner_pid,
            stdin_prefix,
            child_pid_tx,
        },
        WindowsLocalPreviewRelay {
            cancellation,
            wakeup,
            initial_ready_rx: Some(initial_ready_rx),
            thread: Some(thread),
        },
    ))
}

struct RelayConfig {
    listener: Listener,
    child_pid_rx: oneshot::Receiver<u32>,
    worker_nonce: Zeroizing<[u8; PRESENTATION_NONCE_SIZE]>,
    electron_pipe: String,
    electron_pid: u32,
    electron_nonce: Zeroizing<[u8; PRESENTATION_NONCE_SIZE]>,
    target_gpu_device: Option<String>,
    preview_enabled_rx: watch::Receiver<PreviewControlState>,
    native_preview_active_tx: watch::Sender<bool>,
    initial_ready_tx: oneshot::Sender<bool>,
    cancellation: CancellationToken,
    wakeup: Arc<Wakeup>,
}

struct InitialReadySignal(Option<oneshot::Sender<bool>>);

impl InitialReadySignal {
    fn signal(&mut self, ready: bool) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(ready);
        }
    }
}

impl Drop for InitialReadySignal {
    fn drop(&mut self) {
        self.signal(false);
    }
}

struct RelayedLease {
    _duplicated_handle: OwnedHandle,
    worker_generation: u64,
    worker_token: u64,
    sent_at: Instant,
}

struct ActiveGuard<'a> {
    tx: &'a watch::Sender<bool>,
    cancellation: &'a CancellationToken,
}

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.cancellation.cancel();
        self.tx.send_if_modified(|active| {
            if *active {
                *active = false;
                true
            } else {
                false
            }
        });
    }
}

fn random_nonzero_u64() -> u64 {
    let mut bytes = [0_u8; 8];
    if aws_lc_rs::rand::fill(&mut bytes).is_ok() {
        u64::from_le_bytes(bytes).max(1)
    } else {
        u64::from_le_bytes(
            uuid::Uuid::new_v4().as_bytes()[..8]
                .try_into()
                .expect("uuid has 16 bytes"),
        )
        .max(1)
    }
}

fn wait_for_child_pid(
    mut rx: oneshot::Receiver<u32>,
    cancellation: &CancellationToken,
    wakeup: &Wakeup,
) -> Option<u32> {
    let deadline = Instant::now() + CHILD_PID_WAIT_TIMEOUT;
    loop {
        if cancellation.is_cancelled() {
            return None;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match rx.try_recv() {
            Ok(pid) if pid != 0 => return Some(pid),
            Ok(_) | Err(oneshot::error::TryRecvError::Closed) => return None,
            Err(oneshot::error::TryRecvError::Empty) => {
                let _ = wait_many(&[wakeup.as_handle()], remaining.min(IDLE_POLL_INTERVAL));
            }
        }
    }
}

fn accept_worker_connection(
    mut listener: Listener,
    expected_pid: u32,
    cancellation: &CancellationToken,
    wakeup: &Wakeup,
) -> Option<Connection> {
    let deadline = Instant::now() + WORKER_CONNECT_TIMEOUT;
    loop {
        if cancellation.is_cancelled() {
            return None;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match listener.accept() {
            Ok(connection) if connection.peer_pid() == expected_pid => return Some(connection),
            Ok(unexpected) => {
                tracing::warn!(
                    expected_pid,
                    actual_pid = unexpected.peer_pid(),
                    "rejected unexpected process on Windows local preview pipe"
                );
                return None;
            }
            Err((mut again, error)) if error.kind() == io::ErrorKind::WouldBlock => {
                let wait_result = match again.accept_event() {
                    Ok(accept_ev) => wait_many(
                        &[accept_ev, wakeup.as_handle()],
                        remaining.min(Duration::from_millis(50)),
                    ),
                    Err(error) => {
                        tracing::warn!(%error, "Windows local preview pipe accept_event failed");
                        return None;
                    }
                };
                if let Err(error) = wait_result {
                    tracing::warn!(%error, "Windows local preview pipe accept wait failed");
                    return None;
                }
                listener = again;
            }
            Err((_, error)) => {
                tracing::warn!(%error, "Windows local preview pipe accept failed");
                return None;
            }
        }
    }
}

fn connect_electron_pipe(
    path: &str,
    pid: u32,
    cancellation: &CancellationToken,
    wakeup: &Wakeup,
) -> Option<Connection> {
    for attempt in 0..ELECTRON_CONNECT_RETRIES {
        if cancellation.is_cancelled() {
            return None;
        }
        match Connection::connect(path, pid) {
            Ok(connection) => return Some(connection),
            Err(error) if attempt + 1 < ELECTRON_CONNECT_RETRIES => {
                tracing::debug!(
                    %error,
                    attempt = attempt + 1,
                    "Electron presentation pipe momentarily unavailable for local preview; retrying"
                );
                let _ = wait_many(&[wakeup.as_handle()], ELECTRON_CONNECT_RETRY_DELAY);
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    "failed to connect Electron presentation pipe for local preview; falling back to encoded preview"
                );
                return None;
            }
        }
    }
    None
}

fn flush_pending_controls(
    worker_pipe: &Connection,
    pending: &mut VecDeque<(PreviewControl, Instant)>,
) -> Result<bool, io::Error> {
    let mut sent_any = false;
    while let Some((control, queued_at)) = pending.front() {
        match worker_pipe.send(control) {
            Ok(()) => {
                pending.pop_front();
                sent_any = true;
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if queued_at.elapsed() >= CONTROL_SEND_TIMEOUT {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "worker preview pipe control write timed out",
                    ));
                }
                break;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(sent_any)
}

fn enqueue_control(
    pending: &mut VecDeque<(PreviewControl, Instant)>,
    control: PreviewControl,
) -> Result<(), &'static str> {
    if pending.len() >= MAX_PENDING_CONTROLS {
        return Err("pending local preview control queue overflowed");
    }
    pending.push_back((control, Instant::now()));
    Ok(())
}

struct RelaySession {
    worker_pipe: Connection,
    electron_pipe: Connection,
    worker_nonce: Zeroizing<[u8; PRESENTATION_NONCE_SIZE]>,
    electron_nonce: Zeroizing<[u8; PRESENTATION_NONCE_SIZE]>,
    relay_generation: u64,
    next_relay_token: u64,
    worker_sequence: FrameSequence,
    leases: HashMap<u64, RelayedLease>,
    pending_controls: VecDeque<(PreviewControl, Instant)>,
    preview_enabled_rx: watch::Receiver<PreviewControlState>,
    last_enabled: bool,
}

impl RelaySession {
    fn sync_preview_enabled(&mut self) -> Result<bool, ()> {
        if !self.preview_enabled_rx.has_changed().unwrap_or(false) {
            return Ok(false);
        }
        let enabled = self.preview_enabled_rx.borrow_and_update().enabled;
        if enabled == self.last_enabled {
            return Ok(false);
        }
        self.last_enabled = enabled;
        enqueue_control(
            &mut self.pending_controls,
            PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: *self.worker_nonce,
                enabled,
            },
        )
        .map_err(|_| ())?;
        Ok(true)
    }

    fn flush_controls(&mut self) -> Result<bool, ()> {
        flush_pending_controls(&self.worker_pipe, &mut self.pending_controls).map_err(|error| {
            tracing::debug!(%error, "worker local preview pipe closed while flushing controls");
        })
    }

    fn drain_electron_releases(&mut self) -> Result<bool, ()> {
        let mut did_work = false;
        for _ in 0..MAX_DRAIN_PER_TICK {
            match self.electron_pipe.receive::<Release>() {
                Ok(release)
                    if release.valid(&self.electron_nonce)
                        && release.generation == self.relay_generation =>
                {
                    did_work = true;
                    if let Some(relayed) = self.leases.remove(&release.token) {
                        let worker_release = Release {
                            version: PRESENTATION_PROTOCOL_VERSION,
                            nonce: *self.worker_nonce,
                            generation: relayed.worker_generation,
                            token: relayed.worker_token,
                            import_failed: release.import_failed,
                            import_succeeded: release.import_succeeded,
                            import_device: release.import_device,
                        };
                        // Drop duplicated handle before releasing the worker's lease.
                        drop(relayed._duplicated_handle);
                        enqueue_control(
                            &mut self.pending_controls,
                            PreviewControl::Release {
                                release: worker_release,
                            },
                        )
                        .map_err(|_| ())?;
                    }
                }
                Ok(_) => {
                    tracing::warn!(
                        "received invalid Release from Electron presentation pipe; disabling native local preview"
                    );
                    return Err(());
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(did_work),
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "Electron presentation pipe closed; falling back to encoded local preview"
                    );
                    return Err(());
                }
            }
        }
        Ok(did_work)
    }

    fn drain_worker_frames(&mut self) -> Result<bool, ()> {
        let mut did_work = false;
        for _ in 0..MAX_DRAIN_PER_TICK {
            match self.worker_pipe.receive::<Frame>() {
                Ok(frame) => {
                    did_work = true;
                    self.relay_one_worker_frame(frame)?;
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(did_work),
                Err(error) => {
                    tracing::debug!(
                        %error,
                        "worker local preview pipe closed; disabling native local preview"
                    );
                    return Err(());
                }
            }
        }
        Ok(did_work)
    }

    fn relay_one_worker_frame(&mut self, mut frame: Frame) -> Result<(), ()> {
        if let Err(reason) = self.worker_sequence.observe(&frame, &self.worker_nonce) {
            tracing::warn!(
                reason,
                "worker local preview frame failed sequence/nonce validation"
            );
            return Err(());
        }
        if frame.track_id != SCREEN_SHARE_TRACK_NAME {
            tracing::warn!(
                track_id = %frame.track_id,
                "worker local preview frame used unexpected track_id"
            );
            return Err(());
        }
        let worker_generation = frame.generation;
        let worker_token = frame.token;
        let worker_release = frame.release();

        if self.leases.len() >= MAX_LOCAL_PREVIEW_LEASES {
            return enqueue_control(
                &mut self.pending_controls,
                PreviewControl::Release {
                    release: worker_release,
                },
            )
            .map_err(|_| ());
        }

        let Some(duplicated) = self.duplicate_frame_handle(&mut frame) else {
            return enqueue_control(
                &mut self.pending_controls,
                PreviewControl::Release {
                    release: worker_release,
                },
            )
            .map_err(|_| ());
        };

        let Some(relay_token) = self.next_relay_token.checked_add(1) else {
            drop(duplicated);
            return Err(());
        };
        self.next_relay_token = relay_token;
        frame.nonce = *self.electron_nonce;
        frame.generation = self.relay_generation;
        frame.token = relay_token;

        if let Err(reason) = frame.validate(&self.electron_nonce) {
            tracing::warn!(
                reason,
                "relayed local preview frame failed Electron contract validation"
            );
            drop(duplicated);
            return enqueue_control(
                &mut self.pending_controls,
                PreviewControl::Release {
                    release: worker_release,
                },
            )
            .map_err(|_| ());
        }

        match self.electron_pipe.send(&frame) {
            Ok(()) => {
                self.leases.insert(
                    relay_token,
                    RelayedLease {
                        _duplicated_handle: duplicated,
                        worker_generation,
                        worker_token,
                        sent_at: Instant::now(),
                    },
                );
                Ok(())
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                drop(duplicated);
                enqueue_control(
                    &mut self.pending_controls,
                    PreviewControl::Release {
                        release: worker_release,
                    },
                )
                .map_err(|_| ())
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    "failed to forward local preview frame to Electron; falling back to encoded preview"
                );
                drop(duplicated);
                Err(())
            }
        }
    }

    fn duplicate_frame_handle(&self, frame: &mut Frame) -> Option<OwnedHandle> {
        if let Some(texture) = frame.texture.as_mut() {
            match self.worker_pipe.duplicate_texture(texture.nt_handle) {
                Ok(handle) => {
                    texture.nt_handle = handle.as_raw_handle() as usize as u64;
                    Some(handle)
                }
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "failed to duplicate worker local preview texture handle"
                    );
                    None
                }
            }
        } else {
            match self.worker_pipe.duplicate_mapping(frame.mapping_handle) {
                Ok(handle) => {
                    frame.mapping_handle = handle.as_raw_handle() as usize as u64;
                    Some(handle)
                }
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "failed to duplicate worker local preview mapping handle"
                    );
                    None
                }
            }
        }
    }

    fn has_stale_lease(&self) -> bool {
        self.leases
            .values()
            .any(|lease| lease.sent_at.elapsed() > LEASE_RELEASE_TIMEOUT)
    }

    fn next_stale_lease_timeout(&self) -> Duration {
        let mut timeout = Duration::from_millis(100);
        let now = Instant::now();
        for lease in self.leases.values() {
            let remaining =
                LEASE_RELEASE_TIMEOUT.saturating_sub(now.saturating_duration_since(lease.sent_at));
            if remaining < timeout {
                timeout = remaining;
            }
        }
        timeout
    }
}

fn run_relay(mut config: RelayConfig) {
    let _active_guard = ActiveGuard {
        tx: &config.native_preview_active_tx,
        cancellation: &config.cancellation,
    };
    let mut initial_ready = InitialReadySignal(Some(config.initial_ready_tx));

    let Some(child_pid) =
        wait_for_child_pid(config.child_pid_rx, &config.cancellation, &config.wakeup)
    else {
        return;
    };
    let Some(worker_pipe) = accept_worker_connection(
        config.listener,
        child_pid,
        &config.cancellation,
        &config.wakeup,
    ) else {
        return;
    };

    let last_enabled = config.preview_enabled_rx.borrow_and_update().enabled;
    let mut pending_controls = VecDeque::new();
    let configure = PreviewControl::Configure {
        version: PRESENTATION_PROTOCOL_VERSION,
        nonce: *config.worker_nonce,
        target_gpu_device: config.target_gpu_device.take(),
        enabled: last_enabled,
    };
    if enqueue_control(&mut pending_controls, configure).is_err()
        || flush_pending_controls(&worker_pipe, &mut pending_controls).is_err()
    {
        return;
    }

    let Some(electron_pipe) = connect_electron_pipe(
        &config.electron_pipe,
        config.electron_pid,
        &config.cancellation,
        &config.wakeup,
    ) else {
        return;
    };

    let relay_generation = random_nonzero_u64();
    let mut session = RelaySession {
        worker_pipe,
        electron_pipe,
        worker_nonce: config.worker_nonce,
        electron_nonce: config.electron_nonce,
        relay_generation,
        next_relay_token: 0,
        worker_sequence: FrameSequence::default(),
        leases: HashMap::new(),
        pending_controls,
        preview_enabled_rx: config.preview_enabled_rx,
        last_enabled,
    };

    config.native_preview_active_tx.send_replace(true);
    initial_ready.signal(true);
    tracing::info!(
        worker_pid = child_pid,
        relay_generation,
        "Windows native zero-decode local preview relay active"
    );

    while !config.cancellation.is_cancelled() {
        let Ok(enabled_changed) = session.sync_preview_enabled() else {
            break;
        };
        let Ok(flushed_pre) = session.flush_controls() else {
            break;
        };
        let Ok(releases_handled) = session.drain_electron_releases() else {
            break;
        };
        let Ok(frames_handled) = session.drain_worker_frames() else {
            break;
        };
        let Ok(flushed_post) = session.flush_controls() else {
            break;
        };
        if session.has_stale_lease() {
            tracing::warn!(
                "Electron local preview lease release timed out; falling back to encoded preview"
            );
            break;
        }
        if !(enabled_changed || flushed_pre || releases_handled || frames_handled || flushed_post) {
            let Ok(worker_ev) = session.worker_pipe.read_event() else {
                break;
            };
            let Ok(electron_ev) = session.electron_pipe.read_event() else {
                break;
            };
            let timeout = if !session.pending_controls.is_empty() {
                Duration::from_millis(2).min(session.next_stale_lease_timeout())
            } else {
                session.next_stale_lease_timeout()
            };
            if let Err(error) = wait_many(
                &[config.wakeup.as_handle(), worker_ev, electron_ev],
                timeout,
            ) {
                tracing::warn!(%error, "Windows local preview relay wait failed");
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tungstn_media_presentation_protocol::{
        windows::{Color, i420_size},
        windows_transport::{Pixels, monotonic_us},
    };

    fn recv_blocking<T: serde::de::DeserializeOwned>(conn: &Connection, timeout: Duration) -> T {
        let deadline = Instant::now() + timeout;
        loop {
            match conn.receive::<T>() {
                Ok(value) => return value,
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "timed out receiving message");
                    thread::sleep(Duration::from_millis(2));
                }
                Err(err) => panic!("pipe receive error: {err}"),
            }
        }
    }

    #[tokio::test]
    async fn two_hop_relay_duplicates_mapping_restamps_nonce_and_forwards_import_failed() {
        let electron_nonce = [0xEE_u8; 16];
        let electron_path = format!(
            r"\\.\pipe\tungstn-present-electron-relay-test-{}",
            uuid::Uuid::new_v4()
        );
        let electron_listener = Listener::new(&electron_path, true).expect("electron listener");

        let (preview_enabled_tx, preview_enabled_rx) =
            watch::channel(PreviewControlState::default());
        let (native_active_tx, mut native_active_rx) = watch::channel(false);

        let (bootstrap, mut relay) = prepare_with_endpoint(
            electron_path,
            std::process::id(),
            electron_nonce,
            Some("pci:1002:1638".into()),
            preview_enabled_rx,
            native_active_tx,
        )
        .expect("relay prepared");

        // Verify stdin bootstrap prefix layout (magic + 16-byte nonce).
        assert_eq!(&bootstrap.stdin_prefix[..8], PREVIEW_STDIN_MAGIC);
        let mut worker_nonce = [0_u8; 16];
        worker_nonce.copy_from_slice(&bootstrap.stdin_prefix[8..]);

        // Notify relay of worker PID (our own PID in-process) and connect as mock worker.
        bootstrap
            .child_pid_tx
            .send(std::process::id())
            .expect("send worker pid");
        let worker_conn =
            Connection::connect(&bootstrap.pipe_path, bootstrap.owner_pid).expect("worker connect");

        // Receive Configure on worker pipe.
        let configure: PreviewControl = recv_blocking(&worker_conn, Duration::from_secs(2));
        assert_eq!(configure.validate(&worker_nonce), Ok(()));
        assert_eq!(
            configure,
            PreviewControl::Configure {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: worker_nonce,
                target_gpu_device: Some("pci:1002:1638".into()),
                enabled: false,
            }
        );

        // Accept relay connection on mock Electron listener.
        let mut listener = electron_listener;
        let electron_conn = loop {
            match listener.accept() {
                Ok(conn) => break conn,
                Err((again, err)) if err.kind() == io::ErrorKind::WouldBlock => {
                    listener = again;
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
                Err((_, err)) => panic!("electron accept failed: {err}"),
            }
        };

        // Relay must signal initial readiness and mark native_preview_active = true once both hops connect.
        assert!(relay.wait_initial_ready(Duration::from_secs(2)).await);
        assert!(*native_active_rx.borrow_and_update());

        // Enabling preview must send SetEnabled { enabled: true } to worker.
        preview_enabled_tx.send_modify(|s| {
            s.enabled = true;
            s.keyframe_request_seq += 1;
        });
        let enabled_ctrl: PreviewControl = recv_blocking(&worker_conn, Duration::from_secs(2));
        assert_eq!(
            enabled_ctrl,
            PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: worker_nonce,
                enabled: true,
            }
        );

        // Send a CPU_I420 frame from mock worker -> verify Electron gets re-stamped frame and
        // exact bytes via duplicated read-only mapping even after worker drops its `Pixels`.
        let width = 8_u32;
        let height = 4_u32;
        let payload: Vec<u8> = (0..i420_size(width, height) as usize)
            .map(|i| (i.wrapping_mul(13).wrapping_add(7)) as u8)
            .collect();
        let worker_pixels = Pixels::new(&payload).expect("worker pixels");
        let worker_frame = Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: worker_nonce,
            generation: 1,
            token: 1,
            track_id: SCREEN_SHARE_TRACK_NAME.to_owned(),
            width,
            height,
            rotation: 0,
            color: Color {
                primaries: 1,
                transfer: 1,
                matrix: 1,
                full_range: Some(false),
            },
            preparation_us: 420,
            cpu_readback: true,
            webrtc_deadline_us: 0,
            webrtc_clock_us: 0,
            decode_monotonic_us: monotonic_us(),
            decode_epoch_us: 0,
            mapping_handle: worker_pixels.handle(),
            size: i420_size(width, height),
            texture: None,
        };
        worker_conn.send(&worker_frame).expect("send worker frame");

        let electron_frame: Frame = recv_blocking(&electron_conn, Duration::from_secs(2));
        assert_eq!(
            electron_frame.validate(&electron_nonce),
            Ok(i420_size(width, height))
        );
        assert_eq!(electron_frame.track_id, SCREEN_SHARE_TRACK_NAME);
        assert_eq!(electron_frame.nonce, electron_nonce);
        // Drop worker's mapping BEFORE Electron reads -> proves relay holds its own duplicate!
        drop(worker_pixels);
        let received_bytes = electron_conn
            .read_pixels(electron_frame.mapping_handle, electron_frame.size)
            .expect("electron reads duplicated mapping");
        assert_eq!(received_bytes, payload);

        // Send Release { import_failed: true } from Electron -> worker must receive translated
        // Release with original worker generation/token/nonce and import_failed == true!
        electron_conn
            .send(&Release {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: electron_nonce,
                generation: electron_frame.generation,
                token: electron_frame.token,
                import_failed: true,
                import_succeeded: false,
                import_device: None,
            })
            .expect("send electron release");
        let worker_release: PreviewControl = recv_blocking(&worker_conn, Duration::from_secs(2));
        assert_eq!(
            worker_release,
            PreviewControl::Release {
                release: Release {
                    version: PRESENTATION_PROTOCOL_VERSION,
                    nonce: worker_nonce,
                    generation: 1,
                    token: 1,
                    import_failed: true,
                    import_succeeded: false,
                    import_device: None,
                },
            }
        );

        // Dropping worker pipe must automatically flip native_preview_active back to false.
        drop(worker_conn);
        tokio::time::timeout(Duration::from_secs(2), async {
            while *native_active_rx.borrow_and_update() {
                native_active_rx.changed().await.expect("active watch open");
            }
        })
        .await
        .expect("native_preview_active should flip false after worker EOF");

        relay.shutdown().await;
    }

    #[tokio::test]
    async fn relays_three_concurrent_leases_rejects_fourth_and_wakes_fast_on_control_and_cancel() {
        let electron_nonce = [0xCC_u8; 16];
        let electron_path = format!(
            r"\\.\pipe\tungstn-present-electron-relay-3lease-{}",
            uuid::Uuid::new_v4()
        );
        let electron_listener = Listener::new(&electron_path, true).expect("electron listener");

        let (preview_enabled_tx, preview_enabled_rx) =
            watch::channel(PreviewControlState::default());
        let (native_active_tx, _native_active_rx) = watch::channel(false);

        let (bootstrap, mut relay) = prepare_with_endpoint(
            electron_path,
            std::process::id(),
            electron_nonce,
            None,
            preview_enabled_rx,
            native_active_tx,
        )
        .expect("relay prepared");

        let mut worker_nonce = [0_u8; 16];
        worker_nonce.copy_from_slice(&bootstrap.stdin_prefix[8..]);
        bootstrap
            .child_pid_tx
            .send(std::process::id())
            .expect("send worker pid");
        let worker_conn =
            Connection::connect(&bootstrap.pipe_path, bootstrap.owner_pid).expect("worker connect");

        let _configure: PreviewControl = recv_blocking(&worker_conn, Duration::from_secs(2));
        let mut listener = electron_listener;
        let electron_conn = loop {
            match listener.accept() {
                Ok(conn) => break conn,
                Err((again, err)) if err.kind() == io::ErrorKind::WouldBlock => {
                    listener = again;
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
                Err((_, err)) => panic!("electron accept failed: {err}"),
            }
        };
        assert!(relay.wait_initial_ready(Duration::from_secs(2)).await);

        // Let the relay settle into its 100 ms idle wait, then toggle preview_enabled and verify
        // event-driven wakeup delivers SetEnabled well below the 100 ms idle timeout.
        // Wait in `spawn_blocking` so the current-thread Tokio test runtime stays free to poll the
        // spawned `preview_enabled_rx` wakeup notifier task.
        tokio::time::sleep(Duration::from_millis(15)).await;
        let worker_conn = Arc::new(worker_conn);
        let toggle_started = Instant::now();
        preview_enabled_tx.send_modify(|s| {
            s.enabled = true;
            s.keyframe_request_seq += 1;
        });
        let wait_worker = Arc::clone(&worker_conn);
        let ctrl: PreviewControl = tokio::task::spawn_blocking(move || {
            let worker_ev = wait_worker.read_event().expect("worker read_event");
            assert_eq!(
                wait_many(&[worker_ev], Duration::from_secs(2)).expect("wait for SetEnabled"),
                Some(0)
            );
            wait_worker.receive().expect("receive SetEnabled")
        })
        .await
        .expect("spawn_blocking SetEnabled receive");
        assert!(
            matches!(ctrl, PreviewControl::SetEnabled { enabled: true, .. }),
            "expected SetEnabled(true), got {ctrl:?}"
        );
        assert!(
            toggle_started.elapsed() < Duration::from_millis(50),
            "SetEnabled wakeup should bypass 100 ms idle timeout (took {:?})",
            toggle_started.elapsed()
        );

        let width = 8_u32;
        let height = 4_u32;
        let frame_size = i420_size(width, height);
        let make_frame = |token: u64, pixels: &Pixels| Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: worker_nonce,
            generation: 1,
            token,
            track_id: SCREEN_SHARE_TRACK_NAME.to_owned(),
            width,
            height,
            rotation: 0,
            color: Color {
                primaries: 1,
                transfer: 1,
                matrix: 1,
                full_range: Some(false),
            },
            preparation_us: 100,
            cpu_readback: true,
            webrtc_deadline_us: 0,
            webrtc_clock_us: 0,
            decode_monotonic_us: monotonic_us(),
            decode_epoch_us: 0,
            mapping_handle: pixels.handle(),
            size: frame_size,
            texture: None,
        };

        // Relay MAX_LOCAL_PREVIEW_LEASES (3) concurrent frames without releasing any of them.
        assert_eq!(MAX_LOCAL_PREVIEW_LEASES, 3);
        let mut held_electron_frames = Vec::new();
        for token in 1..=3_u64 {
            let payload = vec![token as u8; frame_size as usize];
            let pixels = Pixels::new(&payload).expect("worker pixels");
            worker_conn
                .send(&make_frame(token, &pixels))
                .expect("send worker frame");
            let forwarded: Frame = recv_blocking(&electron_conn, Duration::from_secs(2));
            drop(pixels);
            assert_eq!(
                electron_conn
                    .read_pixels(forwarded.mapping_handle, forwarded.size)
                    .expect("electron read duplicated pixels"),
                payload
            );
            held_electron_frames.push(forwarded);
        }
        assert_eq!(held_electron_frames.len(), 3);

        // Sending a 4th frame while all 3 leases are held must immediately bounce back a
        // PreviewControl::Release to the worker and NOT forward to Electron.
        let fourth_pixels = Pixels::new(&vec![4_u8; frame_size as usize]).expect("4th pixels");
        worker_conn
            .send(&make_frame(4, &fourth_pixels))
            .expect("send 4th worker frame");
        let rejected_release: PreviewControl = recv_blocking(&worker_conn, Duration::from_secs(2));
        assert_eq!(
            rejected_release,
            PreviewControl::Release {
                release: Release {
                    version: PRESENTATION_PROTOCOL_VERSION,
                    nonce: worker_nonce,
                    generation: 1,
                    token: 4,
                    import_failed: false,
                    import_succeeded: false,
                    import_device: None,
                },
            }
        );
        assert_eq!(
            electron_conn
                .receive::<Frame>()
                .expect_err("4th frame must not reach Electron while 3 leases are held")
                .kind(),
            io::ErrorKind::WouldBlock
        );
        drop(fourth_pixels);

        // Releasing 1 of the 3 Electron leases frees a slot for token 5.
        let first_electron = &held_electron_frames[0];
        electron_conn
            .send(&Release {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: electron_nonce,
                generation: first_electron.generation,
                token: first_electron.token,
                import_failed: false,
                import_succeeded: true,
                import_device: None,
            })
            .expect("release first lease");
        let released_first: PreviewControl = recv_blocking(&worker_conn, Duration::from_secs(2));
        assert_eq!(
            released_first,
            PreviewControl::Release {
                release: Release {
                    version: PRESENTATION_PROTOCOL_VERSION,
                    nonce: worker_nonce,
                    generation: 1,
                    token: 1,
                    import_failed: false,
                    import_succeeded: true,
                    import_device: None,
                },
            }
        );

        let fifth_pixels = Pixels::new(&vec![5_u8; frame_size as usize]).expect("5th pixels");
        worker_conn
            .send(&make_frame(5, &fifth_pixels))
            .expect("send 5th worker frame");
        let forwarded_fifth: Frame = recv_blocking(&electron_conn, Duration::from_secs(2));
        drop(fifth_pixels);
        assert_eq!(
            electron_conn
                .read_pixels(forwarded_fifth.mapping_handle, forwarded_fifth.size)
                .expect("read 5th pixels"),
            vec![5_u8; frame_size as usize]
        );

        // Verify cancellation wakeup terminates the idle relay thread well below the 100 ms wait.
        tokio::time::sleep(Duration::from_millis(15)).await;
        let shutdown_started = Instant::now();
        relay.shutdown().await;
        assert!(
            shutdown_started.elapsed() < Duration::from_millis(50),
            "relay shutdown wakeup should bypass 100 ms idle timeout (took {:?})",
            shutdown_started.elapsed()
        );
    }
}

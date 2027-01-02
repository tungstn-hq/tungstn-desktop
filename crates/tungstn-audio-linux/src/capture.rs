//! Native Linux PipeWire capture engine for safe `SystemOutput` (8-ch F32LE explicit
//! `link-factory` graph routing) and single-`Application` (stereo F32LE `TARGET_OBJECT`) modes.

use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap, HashSet},
    env,
    io::Cursor,
    rc::Rc,
    sync::mpsc as std_mpsc,
    thread,
    time::Duration,
};

use libspa::{
    buffer::meta::MetaHeader,
    param::{
        ParamType,
        audio::{AudioFormat, AudioInfoRaw, MAX_CHANNELS},
        format::{MediaSubtype, MediaType},
        format_utils,
    },
    pod::{Object, Pod, Value, serialize::PodSerializer},
    utils::Direction,
};
use pipewire::{self as pw, node::NodeChangeMask, proxy::ProxyT};
use thiserror::Error;
use tokio::sync::mpsc;
use tracing::{debug, warn};

use crate::{
    graph::{
        BoundClient, BoundDefaultMetadata, BoundNode, BoundProxyRegistry, DEFAULT_METADATA_NAME,
        GraphState, NodeEligibility, RetiredProxyIds, SystemCapturePreflightFailure,
        classify_node_eligibility, compute_sink_taint, evaluate_system_capture_preflight,
        plan_system_capture_links,
    },
    mix::{
        SYSTEM_CAPTURE_CHANNELS, SurroundDownmixMode, TpdfDither, convert_stereo_f32_bytes_to_i16,
        downmix_8ch_bytes_to_stereo_i16,
    },
    procfs::{
        ENV_PULSE_SERVER, LiveProcfsReader, ProcessTreeError, ProcfsReader, TungstnProcessTree,
        is_process_alive, is_running_in_flatpak, resolve_live_tungstn_process_tree,
    },
    stream_processor::{LinuxStreamProcessor, monotonic_now_us, select_capture_timestamp_us},
    target::{ScreenAudioCaptureTarget, TargetIdentity},
};

pub const SCREEN_AUDIO_SAMPLE_RATE: u32 = tungstn_media::SCREEN_AUDIO_SAMPLE_RATE;
pub const SCREEN_AUDIO_CHANNELS: u32 = tungstn_media::SCREEN_AUDIO_CHANNELS;
pub const SCREEN_AUDIO_FRAME_SAMPLES: u32 = tungstn_media::SCREEN_AUDIO_FRAME_SAMPLES_PER_CHANNEL;
const INTERLEAVED_SAMPLES_PER_FRAME: usize = tungstn_media::SCREEN_AUDIO_FRAME_INTERLEAVED_SAMPLES;
const PCM_QUEUE_CAPACITY: usize = 20;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
const TIMER_TICK_INTERVAL: Duration = Duration::from_millis(5);
const LIVENESS_CHECK_EVERY_N_TICKS: u32 = 100; // 100 * 5 ms = 500 ms

const ERRNO_EPERM: i32 = -1;
const ERRNO_EACCES: i32 = -13;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScreenAudioPcmFrame {
    sequence: u64,
    capture_timestamp_us: u64,
    samples: Box<[i16]>,
}

impl ScreenAudioPcmFrame {
    pub(crate) fn from_parts(
        sequence: u64,
        capture_timestamp_us: u64,
        samples: Box<[i16]>,
    ) -> Self {
        Self {
            sequence,
            capture_timestamp_us,
            samples,
        }
    }

    pub const fn sequence(&self) -> u64 {
        self.sequence
    }

    pub const fn capture_timestamp_us(&self) -> u64 {
        self.capture_timestamp_us
    }

    pub fn samples(&self) -> &[i16] {
        &self.samples
    }

    pub const fn sample_rate(&self) -> u32 {
        SCREEN_AUDIO_SAMPLE_RATE
    }

    pub const fn channels(&self) -> u32 {
        SCREEN_AUDIO_CHANNELS
    }

    pub const fn samples_per_channel(&self) -> u32 {
        SCREEN_AUDIO_FRAME_SAMPLES
    }

    pub fn into_samples(self) -> Box<[i16]> {
        self.samples
    }

    pub fn into_parts(self) -> (u64, u64, Box<[i16]>) {
        (self.sequence, self.capture_timestamp_us, self.samples)
    }
}

pub struct ScreenAudioCaptureSession {
    command_tx: Option<pw::channel::Sender<CaptureCommand>>,
    frames: mpsc::Receiver<ScreenAudioPcmFrame>,
    capture_thread: Option<thread::JoinHandle<()>>,
}

impl ScreenAudioCaptureSession {
    pub async fn start(target: ScreenAudioCaptureTarget) -> Result<Self, ScreenAudioCaptureError> {
        pw::init();
        let (command_tx, command_rx) = pw::channel::channel();
        let (frame_tx, frame_rx) = mpsc::channel(PCM_QUEUE_CAPACITY);
        let (startup_tx, startup_rx) = std_mpsc::channel();
        let capture_thread = thread::Builder::new()
            .name("tungstn-pipewire-screen-audio".to_owned())
            .spawn(move || {
                let startup_error = startup_tx.clone();
                if let Err(error) = run_capture_thread(target, command_rx, frame_tx, startup_tx) {
                    warn!(%error, "native PipeWire screen-audio capture stopped");
                    let _ = startup_error.send(Err(error));
                }
            })
            .map_err(ScreenAudioCaptureError::ThreadSpawn)?;

        let mut session = Self {
            command_tx: Some(command_tx),
            frames: frame_rx,
            capture_thread: Some(capture_thread),
        };
        let startup = match tokio::time::timeout(
            STARTUP_TIMEOUT,
            tokio::task::spawn_blocking(move || startup_rx.recv()),
        )
        .await
        {
            Ok(startup) => startup.map_err(ScreenAudioCaptureError::StartupTask)?,
            Err(_) => {
                session.stop().await?;
                return Err(ScreenAudioCaptureError::StartupTimedOut);
            }
        };
        match startup {
            Ok(Ok(())) => Ok(session),
            Ok(Err(error)) => {
                let _ = session.stop().await;
                Err(error)
            }
            Err(_) => {
                let _ = session.stop().await;
                Err(ScreenAudioCaptureError::StartupChannelClosed)
            }
        }
    }

    pub async fn recv(&mut self) -> Option<ScreenAudioPcmFrame> {
        self.frames.recv().await
    }

    pub async fn stop(&mut self) -> Result<(), ScreenAudioCaptureError> {
        if let Some(command_tx) = self.command_tx.take() {
            let _ = command_tx.send(CaptureCommand::Stop);
        }
        if let Some(capture_thread) = self.capture_thread.take() {
            tokio::task::spawn_blocking(move || capture_thread.join())
                .await
                .map_err(ScreenAudioCaptureError::ShutdownTask)?
                .map_err(|_| ScreenAudioCaptureError::ThreadPanicked)?;
        }
        self.frames.close();
        Ok(())
    }
}

impl Drop for ScreenAudioCaptureSession {
    fn drop(&mut self) {
        if let Some(command_tx) = self.command_tx.take() {
            let _ = command_tx.send(CaptureCommand::Stop);
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum CaptureCommand {
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProcessOutcome {
    Continue,
    ConsumerClosed,
}

type StartupSenderCell = Rc<RefCell<Option<std_mpsc::Sender<Result<(), ScreenAudioCaptureError>>>>>;

struct ManagedLink {
    proxy_id: u32,
    proxy_listener: Option<pw::proxy::ProxyListener>,
    proxy: pw::link::Link,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ManagedLinkErrorTarget {
    Active((u32, u32)),
    Retired,
}

struct ManagedLinkStore {
    links: HashMap<(u32, u32), ManagedLink>,
    /// Maps client-local `proxy_id` -> `(src_port_id, dst_port_id)`. Never uses server global IDs.
    proxy_to_key: HashMap<u32, (u32, u32)>,
    retired_link_proxy_ids: RetiredProxyIds,
    pending_removals: Vec<(u32, u32)>,
    /// Quarantined `(src_port_id, dst_port_id)` pairs that failed with non-permission errors,
    /// preventing infinite recreate loops while the port remains in the registry.
    failed_links: HashSet<(u32, u32)>,
}

impl ManagedLinkStore {
    fn new() -> Self {
        Self {
            links: HashMap::new(),
            proxy_to_key: HashMap::new(),
            retired_link_proxy_ids: RetiredProxyIds::default(),
            pending_removals: Vec::new(),
            failed_links: HashSet::new(),
        }
    }

    fn classify_error_proxy(&self, proxy_id: u32) -> Option<ManagedLinkErrorTarget> {
        if let Some(&key) = self.proxy_to_key.get(&proxy_id) {
            return Some(ManagedLinkErrorTarget::Active(key));
        }
        if self.retired_link_proxy_ids.contains(proxy_id) {
            return Some(ManagedLinkErrorTarget::Retired);
        }
        None
    }

    fn quarantine_link(&mut self, key: (u32, u32)) {
        self.failed_links.insert(key);
        self.pending_removals.push(key);
    }

    fn is_quarantined(&self, key: (u32, u32)) -> bool {
        self.failed_links.contains(&key)
    }

    fn clear_quarantine_for_port(&mut self, port_id: u32) {
        self.failed_links
            .retain(|&(src_port, dst_port)| src_port != port_id && dst_port != port_id);
    }

    fn clear_quarantine_for_ports(&mut self, port_ids: &[u32]) {
        if port_ids.is_empty() || self.failed_links.is_empty() {
            return;
        }
        self.failed_links.retain(|&(src_port, dst_port)| {
            !port_ids.contains(&src_port) && !port_ids.contains(&dst_port)
        });
    }

    /// Destroy a managed link strictly by dropping its non-lingering proxy (`pw_proxy_destroy`),
    /// never calling `core.destroy_object(...)`, so already-removed server links never provoke
    /// `core.error(id=0, res=-2, "unknown resource ... op:7")`.
    fn destroy_link(&mut self, key: (u32, u32)) {
        let Some(mut link) = self.links.remove(&key) else {
            return;
        };
        self.proxy_to_key.remove(&link.proxy_id);
        self.retired_link_proxy_ids.push(link.proxy_id);
        drop(link.proxy_listener.take());
        drop(link.proxy);
    }

    fn drain_pending_removals(&mut self) {
        let removals: Vec<(u32, u32)> = std::mem::take(&mut self.pending_removals);
        for key in removals {
            self.destroy_link(key);
        }
    }

    fn destroy_all(&mut self) {
        let keys: Vec<(u32, u32)> = self.links.keys().copied().collect();
        for key in keys {
            self.destroy_link(key);
        }
        self.proxy_to_key.clear();
        self.pending_removals.clear();
        self.failed_links.clear();
    }
}

/// Pure validation helper matching a parsed wire target against the live process tree.
pub(crate) fn verify_capture_process_tree(
    target: &TargetIdentity,
    live_tree: Result<TungstnProcessTree, ProcessTreeError>,
    reader: &impl ProcfsReader,
) -> Result<TungstnProcessTree, ScreenAudioCaptureError> {
    let mut tree =
        live_tree.map_err(|err| ScreenAudioCaptureError::UnverifiedProcessTree(err.to_string()))?;

    if tree.owner != target.owner() || !is_process_alive(target.owner(), tree.self_uid, reader) {
        return Err(ScreenAudioCaptureError::OwnerExpired);
    }

    if let Some(expected_root) = target.root() {
        let matches_live = tree
            .root
            .is_some_and(|live_root| live_root.process == expected_root);
        if !matches_live || !is_process_alive(expected_root, tree.self_uid, reader) {
            return Err(ScreenAudioCaptureError::OwnerExpired);
        }
    }

    match (target.instance_tag(), tree.instance_id.as_deref()) {
        (Some(target_tag), Some(env_tag)) if target_tag != env_tag => {
            return Err(ScreenAudioCaptureError::UnverifiedProcessTree(
                "TUNGSTN_AUDIO_INSTANCE_ID does not match capture target".to_owned(),
            ));
        }
        (Some(target_tag), None) => {
            tree.instance_id = Some(target_tag.to_owned());
        }
        _ => {}
    }

    Ok(tree)
}

fn run_capture_thread(
    target: ScreenAudioCaptureTarget,
    command_rx: pw::channel::Receiver<CaptureCommand>,
    frame_tx: mpsc::Sender<ScreenAudioPcmFrame>,
    startup_tx: std_mpsc::Sender<Result<(), ScreenAudioCaptureError>>,
) -> Result<(), ScreenAudioCaptureError> {
    let tree = verify_capture_process_tree(
        target.identity(),
        resolve_live_tungstn_process_tree(),
        &LiveProcfsReader,
    )?;

    match target.identity().clone() {
        TargetIdentity::System { .. } => run_system_capture(tree, command_rx, frame_tx, startup_tx),
        TargetIdentity::App { target_object, .. } => run_app_capture(
            target_object,
            target.label().to_owned(),
            tree,
            command_rx,
            frame_tx,
            startup_tx,
        ),
    }
}

fn connect_pipewire_session() -> Result<
    (
        pw::main_loop::MainLoopRc,
        pw::context::ContextRc,
        pw::core::CoreRc,
        pw::registry::RegistryRc,
    ),
    ScreenAudioCaptureError,
> {
    let mainloop = pw::main_loop::MainLoopRc::new(None)
        .map_err(|error| ScreenAudioCaptureError::operation("main-loop creation", error))?;
    let context = pw::context::ContextRc::new(&mainloop, None)
        .map_err(|error| ScreenAudioCaptureError::operation("context creation", error))?;
    // Connect with standard client identity — never MEDIA_CATEGORY => "Manager".
    let core_props = pw::properties::properties! {
        *pw::keys::APP_NAME => "Tungstn",
        *pw::keys::APP_ID => "chat.tungstn",
    };
    let core = context
        .connect_rc(Some(core_props))
        .map_err(|error| ScreenAudioCaptureError::operation("PipeWire connection", error))?;
    let registry = core
        .get_registry_rc()
        .map_err(|error| ScreenAudioCaptureError::operation("registry creation", error))?;
    Ok((mainloop, context, core, registry))
}

fn run_initial_two_sync(
    mainloop: &pw::main_loop::MainLoopRc,
    core: &pw::core::CoreRc,
    bound_proxies: &Rc<RefCell<BoundProxyRegistry>>,
    stopped: &Rc<Cell<bool>>,
    runtime_error: &Rc<RefCell<Option<ScreenAudioCaptureError>>>,
) -> Result<(), ScreenAudioCaptureError> {
    let complete = Rc::new(Cell::new(false));
    let sync1 = core
        .sync(0)
        .map_err(|error| ScreenAudioCaptureError::operation("registry synchronization", error))?;
    let sync2 = Rc::new(Cell::new(None));

    let core_for_done = core.clone();
    let complete_for_done = Rc::clone(&complete);
    let sync2_for_done = Rc::clone(&sync2);
    let loop_for_done = mainloop.clone();

    let proxies_for_err = Rc::clone(bound_proxies);
    let err_for_cb = Rc::clone(runtime_error);
    let loop_for_err = mainloop.clone();

    let sync_listener = core
        .add_listener_local()
        .done(move |id, sequence| {
            if id != pw::core::PW_ID_CORE {
                return;
            }
            if sequence == sync1 {
                // Always run a second sync barrier so all bound Client::info, Node::info, and
                // Metadata::property events complete before evaluating preflight/targets.
                if let Ok(second) = core_for_done.sync(0) {
                    sync2_for_done.set(Some(second));
                    return;
                }
                complete_for_done.set(true);
                loop_for_done.quit();
            } else if sync2_for_done.get() == Some(sequence) {
                complete_for_done.set(true);
                loop_for_done.quit();
            }
        })
        .error(move |id, _sequence, result, message| {
            if proxies_for_err.borrow().is_nonfatal_proxy_error(id) {
                debug!(
                    id,
                    result, message, "non-fatal PipeWire bound proxy error during initial sync"
                );
                return;
            }
            *err_for_cb.borrow_mut() = Some(ScreenAudioCaptureError::PipeWire {
                operation: "registry synchronization",
                detail: format!("core error {result}: {message}"),
            });
            loop_for_err.quit();
        })
        .register();

    while !complete.get() && !stopped.get() && runtime_error.borrow().is_none() {
        mainloop.run();
    }
    drop(sync_listener);

    if let Some(error) = runtime_error.borrow_mut().take() {
        return Err(error);
    }
    Ok(())
}

struct SystemStreamData {
    format: AudioInfoRaw,
    dither: TpdfDither,
    scratch_i16: Vec<i16>,
    surround_mode: Rc<Cell<SurroundDownmixMode>>,
    processor: Rc<RefCell<LinuxStreamProcessor>>,
    frames: mpsc::Sender<ScreenAudioPcmFrame>,
    startup_completed: Rc<Cell<bool>>,
    was_connected: bool,
}

fn run_system_capture(
    tree: TungstnProcessTree,
    command_rx: pw::channel::Receiver<CaptureCommand>,
    frame_tx: mpsc::Sender<ScreenAudioPcmFrame>,
    startup_tx: std_mpsc::Sender<Result<(), ScreenAudioCaptureError>>,
) -> Result<(), ScreenAudioCaptureError> {
    let (mainloop, _context, core, registry) = connect_pipewire_session()?;

    let stopped = Rc::new(Cell::new(false));
    let runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>> = Rc::new(RefCell::new(None));
    let startup_cell: StartupSenderCell = Rc::new(RefCell::new(Some(startup_tx)));
    let startup_completed = Rc::new(Cell::new(false));

    let command_listener = command_rx.attach(mainloop.loop_(), {
        let stopped = Rc::clone(&stopped);
        let mainloop = mainloop.clone();
        move |command| match command {
            CaptureCommand::Stop => {
                stopped.set(true);
                mainloop.quit();
            }
        }
    });

    let graph = Rc::new(RefCell::new(GraphState::default()));
    let bound_proxies = Rc::new(RefCell::new(BoundProxyRegistry::default()));
    let managed_links = Rc::new(RefCell::new(ManagedLinkStore::new()));
    let reconcile_dirty = Rc::new(Cell::new(false));
    let (reconcile_tx, reconcile_rx) = pw::channel::channel::<()>();

    let registry_listener = attach_system_registry_listener(
        &registry,
        Rc::clone(&graph),
        Rc::clone(&bound_proxies),
        Rc::clone(&managed_links),
        Rc::clone(&reconcile_dirty),
        reconcile_tx.clone(),
    );

    run_initial_two_sync(&mainloop, &core, &bound_proxies, &stopped, &runtime_error)?;
    if stopped.get() {
        drop(registry_listener);
        bound_proxies.borrow_mut().clear();
        drop(command_listener);
        return Ok(());
    }

    let is_flatpak = is_running_in_flatpak();
    let pulse_server = env::var(ENV_PULSE_SERVER).ok();
    let link_factory_name = {
        let snapshot = graph.borrow();
        match evaluate_system_capture_preflight(
            &snapshot,
            Some(&tree),
            is_flatpak,
            pulse_server.as_deref(),
        ) {
            Ok(ok) => ok.link_factory_name,
            Err(failure) => {
                drop(registry_listener);
                bound_proxies.borrow_mut().clear();
                drop(command_listener);
                return Err(map_preflight_failure(failure));
            }
        }
    };

    let surround_mode = Rc::new(Cell::new(SurroundDownmixMode::SingleSurroundPair));
    let stream_node_id = Rc::new(Cell::new(pw::constants::ID_ANY));
    let stream_ready = Rc::new(Cell::new(false));
    let processor = Rc::new(RefCell::new(LinuxStreamProcessor::new_standby(
        monotonic_now_us(),
    )));

    let core_listener = attach_system_core_listener(
        &core,
        Rc::clone(&managed_links),
        Rc::clone(&bound_proxies),
        Rc::clone(&reconcile_dirty),
        reconcile_tx.clone(),
        Rc::clone(&runtime_error),
        Rc::clone(&startup_cell),
        mainloop.clone(),
    );

    let properties = pw::properties::properties! {
        *pw::keys::MEDIA_TYPE => "Audio",
        *pw::keys::MEDIA_CATEGORY => "Capture",
        *pw::keys::MEDIA_ROLE => "Screen",
        *pw::keys::APP_NAME => "Tungstn",
        *pw::keys::APP_ID => "chat.tungstn",
        *pw::keys::NODE_NAME => "tungstn.screen-audio.system-capture",
        *pw::keys::NODE_AUTOCONNECT => "false",
        *pw::keys::NODE_PASSIVE => "true",
        *pw::keys::STREAM_MONITOR => "true",
        *pw::keys::NODE_DONT_RECONNECT => "true",
        *pw::keys::NODE_LATENCY => "480/48000",
        *pw::keys::AUDIO_CHANNELS => "8",
        "audio.position" => "FL,FR,FC,LFE,RL,RR,SL,SR",
        *pw::keys::STREAM_DONT_REMIX => "true",
    };
    let stream = pw::stream::StreamBox::new(&core, "tungstn-screen-audio-system", properties)
        .map_err(|error| ScreenAudioCaptureError::operation("stream creation", error))?;

    let stream_data = SystemStreamData {
        format: AudioInfoRaw::new(),
        dither: TpdfDither::new(),
        scratch_i16: Vec::with_capacity(INTERLEAVED_SAMPLES_PER_FRAME * 2),
        surround_mode: Rc::clone(&surround_mode),
        processor: Rc::clone(&processor),
        frames: frame_tx.clone(),
        startup_completed: Rc::clone(&startup_completed),
        was_connected: false,
    };

    let stream_listener = attach_system_stream_listener(
        &stream,
        stream_data,
        &core,
        Rc::clone(&stream_node_id),
        Rc::clone(&stream_ready),
        Rc::clone(&reconcile_dirty),
        reconcile_tx.clone(),
        Rc::clone(&stopped),
        Rc::clone(&runtime_error),
        Rc::clone(&startup_cell),
        mainloop.clone(),
    )?;

    let reconcile_listener = reconcile_rx.attach(mainloop.loop_(), {
        let core = core.clone();
        let tree = tree.clone();
        let graph = Rc::clone(&graph);
        let managed_links = Rc::clone(&managed_links);
        let surround_mode = Rc::clone(&surround_mode);
        let stream_node_id = Rc::clone(&stream_node_id);
        let stream_ready = Rc::clone(&stream_ready);
        let startup_completed = Rc::clone(&startup_completed);
        let reconcile_dirty = Rc::clone(&reconcile_dirty);
        let reconcile_tx = reconcile_tx.clone();
        let stopped = Rc::clone(&stopped);
        let runtime_error = Rc::clone(&runtime_error);
        let startup_cell = Rc::clone(&startup_cell);
        let mainloop = mainloop.clone();
        move |()| {
            reconcile_dirty.set(false);
            if stopped.get() || runtime_error.borrow().is_some() {
                return;
            }
            reconcile_system_links(
                &core,
                &tree,
                &link_factory_name,
                &graph,
                &managed_links,
                &surround_mode,
                &stream_node_id,
                &stream_ready,
                &startup_completed,
                &reconcile_dirty,
                &reconcile_tx,
                &runtime_error,
                &startup_cell,
                &mainloop,
            );
        }
    });

    // Create timer unarmed — never emit silence frames before startup completes!
    let timer = attach_pacing_and_liveness_timer(
        mainloop.loop_(),
        Rc::clone(&processor),
        frame_tx,
        tree.owner,
        tree.root.map(|r| r.process),
        tree.self_uid,
        Rc::clone(&stopped),
        Rc::clone(&runtime_error),
        mainloop.clone(),
    );

    let format_bytes = audio_format_param_8ch_f32()?;
    let mut params =
        [
            Pod::from_bytes(&format_bytes).ok_or_else(|| ScreenAudioCaptureError::PipeWire {
                operation: "format serialization",
                detail: "serialized 8-channel audio format was not a valid SPA pod".to_owned(),
            })?,
        ];
    // Omit StreamFlags::AUTOCONNECT and StreamFlags::RT_PROCESS.
    stream
        .connect(
            Direction::Input,
            None,
            pw::stream::StreamFlags::MAP_BUFFERS | pw::stream::StreamFlags::DONT_RECONNECT,
            &mut params,
        )
        .map_err(|error| ScreenAudioCaptureError::operation("stream connection", error))?;

    // Phase 1: wait for 8-channel stream ports + initial reconcile with timer unarmed.
    while !startup_completed.get()
        && !stopped.get()
        && runtime_error.borrow().is_none()
        && startup_cell.borrow().is_some()
    {
        mainloop.run();
    }

    // Phase 2: anchor standby clock, signal startup Ok, arm 5 ms timer, and run capture loop.
    if startup_completed.get() && !stopped.get() && runtime_error.borrow().is_none() {
        {
            let mut proc = processor.borrow_mut();
            proc.reanchor_standby(monotonic_now_us());
            if stream.state() == pw::stream::StreamState::Streaming {
                proc.mark_awaiting_rejoin();
            }
        }
        if let Some(startup_tx) = startup_cell.borrow_mut().take() {
            let _ = startup_tx.send(Ok(()));
        }
        let _ = timer.update_timer(Some(TIMER_TICK_INTERVAL), Some(TIMER_TICK_INTERVAL));
        if reconcile_dirty.get() {
            let _ = reconcile_tx.send(());
        }
        mainloop.run();
    }

    // Deterministic teardown: disarm timer, drop every managed link proxy, disconnect stream,
    // and drop all listeners/bound proxies before core/context/mainloop.
    let _ = timer.update_timer(None, None);
    managed_links.borrow_mut().destroy_all();
    let _ = stream.disconnect();
    drop(timer);
    drop(reconcile_listener);
    drop(stream_listener);
    drop(stream);
    drop(registry_listener);
    bound_proxies.borrow_mut().clear();
    drop(core_listener);
    drop(command_listener);

    if stopped.get() {
        return Ok(());
    }
    if let Some(error) = runtime_error.borrow_mut().take() {
        return Err(error);
    }
    Ok(())
}

fn attach_system_registry_listener(
    registry: &pw::registry::RegistryRc,
    graph: Rc<RefCell<GraphState>>,
    bound_proxies: Rc<RefCell<BoundProxyRegistry>>,
    managed_links: Rc<RefCell<ManagedLinkStore>>,
    reconcile_dirty: Rc<Cell<bool>>,
    reconcile_tx: pw::channel::Sender<()>,
) -> pw::registry::Listener {
    let registry_for_bind = registry.clone();
    let graph_for_add = Rc::clone(&graph);
    let proxies_for_add = Rc::clone(&bound_proxies);
    let links_for_add = Rc::clone(&managed_links);
    let dirty_for_add = Rc::clone(&reconcile_dirty);
    let tx_for_add = reconcile_tx.clone();

    let graph_for_rm = graph;
    let proxies_for_rm = bound_proxies;
    let links_for_rm = managed_links;
    let dirty_for_rm = reconcile_dirty;
    let tx_for_rm = reconcile_tx;

    registry
        .add_listener_local()
        .global(move |global| {
            let changed = graph_for_add.borrow_mut().insert_global(global);
            bind_system_global(
                &registry_for_bind,
                global,
                &graph_for_add,
                &proxies_for_add,
                &links_for_add,
                &dirty_for_add,
                &tx_for_add,
            );
            if changed {
                schedule_reconcile(&dirty_for_add, &tx_for_add);
            }
        })
        .global_remove(move |id| {
            let removed_graph = graph_for_rm.borrow_mut().remove_global(id);
            let removed_meta = proxies_for_rm.borrow_mut().remove_global(id);
            if removed_meta {
                graph_for_rm.borrow_mut().clear_default_sink_metadata();
            }
            links_for_rm.borrow_mut().clear_quarantine_for_port(id);
            if removed_graph || removed_meta {
                schedule_reconcile(&dirty_for_rm, &tx_for_rm);
            }
        })
        .register()
}

fn bind_system_global(
    registry: &pw::registry::RegistryRc,
    global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    graph: &Rc<RefCell<GraphState>>,
    bound_proxies: &Rc<RefCell<BoundProxyRegistry>>,
    managed_links: &Rc<RefCell<ManagedLinkStore>>,
    reconcile_dirty: &Rc<Cell<bool>>,
    reconcile_tx: &pw::channel::Sender<()>,
) {
    match global.type_ {
        pw::types::ObjectType::Metadata
            if global.props.and_then(|props| props.get("metadata.name"))
                == Some(DEFAULT_METADATA_NAME)
                && !bound_proxies.borrow().has_metadata() =>
        {
            match registry.bind::<pw::metadata::Metadata, _>(global) {
                Ok(metadata) => {
                    let graph_meta = Rc::clone(graph);
                    let dirty_meta = Rc::clone(reconcile_dirty);
                    let tx_meta = reconcile_tx.clone();
                    let listener = metadata
                        .add_listener_local()
                        .property(move |subject, key, _type, value| {
                            graph_meta
                                .borrow_mut()
                                .default_metadata
                                .update(subject, key, value);
                            schedule_reconcile(&dirty_meta, &tx_meta);
                            0
                        })
                        .register();
                    bound_proxies
                        .borrow_mut()
                        .set_metadata(BoundDefaultMetadata::new(global.id, metadata, listener));
                }
                Err(error) => {
                    warn!(%error, "failed to bind PipeWire default metadata");
                }
            }
        }
        pw::types::ObjectType::Client => match registry.bind::<pw::client::Client, _>(global) {
            Ok(client) => {
                let client_id = global.id;
                let graph_client = Rc::clone(graph);
                let dirty_client = Rc::clone(reconcile_dirty);
                let tx_client = reconcile_tx.clone();
                let listener = client
                    .add_listener_local()
                    .info(move |info| {
                        let props_changed = (info.as_raw().change_mask
                            & pw::client::ClientChangeMask::PROPS.bits())
                            != 0;
                        if graph_client.borrow_mut().merge_client_info(
                            client_id,
                            info.props(),
                            props_changed,
                        ) {
                            schedule_reconcile(&dirty_client, &tx_client);
                        }
                    })
                    .register();
                bound_proxies
                    .borrow_mut()
                    .insert_client(client_id, BoundClient::new(client, listener));
            }
            Err(error) => {
                debug!(%error, id = global.id, "failed to bind PipeWire client");
            }
        },
        pw::types::ObjectType::Node => match registry.bind::<pw::node::Node, _>(global) {
            Ok(node) => {
                let node_id = global.id;
                let graph_node = Rc::clone(graph);
                let links_node = Rc::clone(managed_links);
                let dirty_node = Rc::clone(reconcile_dirty);
                let tx_node = reconcile_tx.clone();
                let listener = node
                    .add_listener_local()
                    .info(move |info| {
                        let change_mask = info.change_mask();
                        let props_changed = change_mask.contains(NodeChangeMask::PROPS);
                        let updated = graph_node.borrow_mut().merge_node_info(
                            node_id,
                            info.props(),
                            props_changed,
                        );
                        if change_mask.intersects(
                            NodeChangeMask::PROPS
                                | NodeChangeMask::PARAMS
                                | NodeChangeMask::OUTPUT_PORTS,
                        ) {
                            let port_ids = graph_node.borrow().port_ids_for_node(node_id);
                            links_node
                                .borrow_mut()
                                .clear_quarantine_for_ports(&port_ids);
                        }
                        if updated {
                            schedule_reconcile(&dirty_node, &tx_node);
                        }
                    })
                    .register();
                bound_proxies
                    .borrow_mut()
                    .insert_node(node_id, BoundNode::new(node, listener));
            }
            Err(error) => {
                debug!(%error, id = global.id, "failed to bind PipeWire node");
            }
        },
        _ => {}
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "core error discrimination needs access to managed link map, bound proxies, and loop state"
)]
fn attach_system_core_listener(
    core: &pw::core::CoreRc,
    managed_links: Rc<RefCell<ManagedLinkStore>>,
    bound_proxies: Rc<RefCell<BoundProxyRegistry>>,
    reconcile_dirty: Rc<Cell<bool>>,
    reconcile_tx: pw::channel::Sender<()>,
    runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    startup_cell: StartupSenderCell,
    mainloop: pw::main_loop::MainLoopRc,
) -> pw::core::Listener {
    core.add_listener_local()
        .error(move |id, _sequence, result, message| {
            let link_target = managed_links.borrow().classify_error_proxy(id);
            match link_target {
                Some(ManagedLinkErrorTarget::Active(key)) => {
                    if is_permission_denied_errno(result) {
                        let error = ScreenAudioCaptureError::PermissionDenied(format!(
                            "PipeWire denied link creation ({result}): {message}"
                        ));
                        fail_session(&runtime_error, &startup_cell, &mainloop, error);
                    } else {
                        debug!(
                            id,
                            result,
                            message,
                            src_port = key.0,
                            dst_port = key.1,
                            "transient PipeWire managed-link core error; quarantining link"
                        );
                        managed_links.borrow_mut().quarantine_link(key);
                        schedule_reconcile(&reconcile_dirty, &reconcile_tx);
                    }
                    return;
                }
                Some(ManagedLinkErrorTarget::Retired) => {
                    if is_permission_denied_errno(result) {
                        let error = ScreenAudioCaptureError::PermissionDenied(format!(
                            "PipeWire denied retired link ({result}): {message}"
                        ));
                        fail_session(&runtime_error, &startup_cell, &mainloop, error);
                    } else {
                        debug!(
                            id,
                            result, message, "ignoring late non-fatal error on retired link proxy"
                        );
                    }
                    return;
                }
                None => {}
            }
            if bound_proxies.borrow().is_nonfatal_proxy_error(id) {
                debug!(
                    id,
                    result, message, "ignoring non-fatal PipeWire bound proxy error"
                );
                return;
            }
            let error = ScreenAudioCaptureError::PipeWire {
                operation: "core",
                detail: format!("core error on id {id} ({result}): {message}"),
            };
            fail_session(&runtime_error, &startup_cell, &mainloop, error);
        })
        .register()
}

#[allow(
    clippy::too_many_arguments,
    reason = "stream listener bridges PipeWire state, format negotiation, and PCM processing"
)]
fn attach_system_stream_listener(
    stream: &pw::stream::StreamBox<'_>,
    user_data: SystemStreamData,
    core: &pw::core::CoreRc,
    stream_node_id: Rc<Cell<u32>>,
    stream_ready: Rc<Cell<bool>>,
    reconcile_dirty: Rc<Cell<bool>>,
    reconcile_tx: pw::channel::Sender<()>,
    stopped: Rc<Cell<bool>>,
    runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    startup_cell: StartupSenderCell,
    mainloop: pw::main_loop::MainLoopRc,
) -> Result<pw::stream::StreamListener<SystemStreamData>, ScreenAudioCaptureError> {
    let core_for_state = core.clone();
    let node_id_for_state = stream_node_id;
    let ready_for_state = stream_ready;
    let dirty_for_state = reconcile_dirty;
    let tx_for_state = reconcile_tx;
    let stopped_for_state = stopped;
    let err_for_state = Rc::clone(&runtime_error);
    let startup_for_state = Rc::clone(&startup_cell);
    let loop_for_state = mainloop.clone();

    let err_for_fmt = Rc::clone(&runtime_error);
    let startup_for_fmt = startup_cell;
    let loop_for_fmt = mainloop.clone();

    let err_for_proc = runtime_error;
    let loop_for_proc = mainloop;

    stream
        .add_local_listener_with_user_data(user_data)
        .state_changed(move |stream, data, old, new| {
            let current_id = stream.node_id();
            if current_id != pw::constants::ID_ANY && node_id_for_state.get() != current_id {
                node_id_for_state.set(current_id);
                let _ = core_for_state.sync(0);
            }
            match new {
                pw::stream::StreamState::Paused => {
                    data.was_connected = true;
                    ready_for_state.set(true);
                    if data.startup_completed.get() && old == pw::stream::StreamState::Streaming {
                        match data
                            .processor
                            .borrow_mut()
                            .enter_standby(monotonic_now_us())
                        {
                            Ok(frames) => match deliver_frame_batch(&data.frames, frames) {
                                Ok(ProcessOutcome::Continue) => {}
                                Ok(ProcessOutcome::ConsumerClosed) => {
                                    loop_for_state.quit();
                                    return;
                                }
                                Err(error) => {
                                    *err_for_state.borrow_mut() = Some(error);
                                    loop_for_state.quit();
                                    return;
                                }
                            },
                            Err(error) => {
                                *err_for_state.borrow_mut() = Some(error);
                                loop_for_state.quit();
                                return;
                            }
                        }
                    }
                    schedule_reconcile(&dirty_for_state, &tx_for_state);
                }
                pw::stream::StreamState::Streaming => {
                    data.was_connected = true;
                    ready_for_state.set(true);
                    if data.startup_completed.get() {
                        data.processor.borrow_mut().mark_awaiting_rejoin();
                    }
                    schedule_reconcile(&dirty_for_state, &tx_for_state);
                }
                pw::stream::StreamState::Error(message) => {
                    let error = ScreenAudioCaptureError::PipeWire {
                        operation: "capture stream",
                        detail: message,
                    };
                    fail_session(&err_for_state, &startup_for_state, &loop_for_state, error);
                }
                pw::stream::StreamState::Unconnected
                    if data.was_connected && !stopped_for_state.get() =>
                {
                    let error = ScreenAudioCaptureError::PipeWire {
                        operation: "capture stream",
                        detail: "system audio capture stream disconnected unexpectedly".to_owned(),
                    };
                    fail_session(&err_for_state, &startup_for_state, &loop_for_state, error);
                }
                pw::stream::StreamState::Unconnected | pw::stream::StreamState::Connecting => {}
            }
        })
        .param_changed(move |_stream, data, id, param| {
            if id != ParamType::Format.as_raw() {
                return;
            }
            let Some(param) = param else {
                if !data.startup_completed.get() {
                    return;
                }
                // Non-fatal in System mode: cleanly enter StandbySilence with fade-out tail.
                match data
                    .processor
                    .borrow_mut()
                    .enter_standby(monotonic_now_us())
                {
                    Ok(frames) => match deliver_frame_batch(&data.frames, frames) {
                        Ok(ProcessOutcome::Continue) => {}
                        Ok(ProcessOutcome::ConsumerClosed) => loop_for_fmt.quit(),
                        Err(error) => {
                            *err_for_fmt.borrow_mut() = Some(error);
                            loop_for_fmt.quit();
                        }
                    },
                    Err(error) => {
                        *err_for_fmt.borrow_mut() = Some(error);
                        loop_for_fmt.quit();
                    }
                }
                return;
            };
            if let Err(error) =
                negotiate_f32_format(&mut data.format, param, SYSTEM_CAPTURE_CHANNELS as u32)
            {
                fail_session(&err_for_fmt, &startup_for_fmt, &loop_for_fmt, error);
            }
        })
        .process(
            move |stream, data| match process_system_buffer(stream, data) {
                Ok(ProcessOutcome::Continue) => {}
                Ok(ProcessOutcome::ConsumerClosed) => loop_for_proc.quit(),
                Err(error) => {
                    *err_for_proc.borrow_mut() = Some(error);
                    loop_for_proc.quit();
                }
            },
        )
        .register()
        .map_err(|error| ScreenAudioCaptureError::operation("listener registration", error))
}

#[allow(
    clippy::too_many_arguments,
    reason = "reconciler synchronizes graph plan, managed links, surround mode, and startup readiness"
)]
fn reconcile_system_links(
    core: &pw::core::CoreRc,
    tree: &TungstnProcessTree,
    link_factory_name: &str,
    graph: &Rc<RefCell<GraphState>>,
    managed_links: &Rc<RefCell<ManagedLinkStore>>,
    surround_mode: &Rc<Cell<SurroundDownmixMode>>,
    stream_node_id: &Rc<Cell<u32>>,
    stream_ready: &Rc<Cell<bool>>,
    startup_completed: &Rc<Cell<bool>>,
    reconcile_dirty: &Rc<Cell<bool>>,
    reconcile_tx: &pw::channel::Sender<()>,
    runtime_error: &Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    startup_cell: &StartupSenderCell,
    mainloop: &pw::main_loop::MainLoopRc,
) {
    managed_links.borrow_mut().drain_pending_removals();

    let our_node_id = stream_node_id.get();
    if our_node_id == pw::constants::ID_ANY {
        return;
    }

    let (our_slot_ports, plan) = {
        let snapshot = graph.borrow();
        let Some(slot_ports) = snapshot.find_node_input_slot_ports(our_node_id) else {
            return;
        };
        let plan = plan_system_capture_links(&snapshot, tree, Some(our_node_id), &LiveProcfsReader);
        (slot_ports, plan)
    };

    surround_mode.set(plan.surround_mode);

    let mut desired: BTreeMap<(u32, u32), u32> = BTreeMap::new();
    for planned in plan.links {
        let dst_port_id = our_slot_ports[planned.dst_slot.index()];
        desired.insert((planned.src_port_id, dst_port_id), planned.src_node_id);
    }

    // Tear down stale links first by dropping their non-lingering proxies.
    let stale_keys: Vec<(u32, u32)> = managed_links
        .borrow()
        .links
        .keys()
        .copied()
        .filter(|key| !desired.contains_key(key))
        .collect();
    for key in stale_keys {
        managed_links.borrow_mut().destroy_link(key);
    }

    // Create newly planned links, skipping persistently failing quarantined pairs.
    for ((src_port_id, dst_port_id), src_node_id) in desired {
        let key = (src_port_id, dst_port_id);
        {
            let store = managed_links.borrow();
            if store.links.contains_key(&key) || store.is_quarantined(key) {
                continue;
            }
        }
        let props = pw::properties::properties! {
            *pw::keys::LINK_OUTPUT_NODE => src_node_id.to_string(),
            *pw::keys::LINK_OUTPUT_PORT => src_port_id.to_string(),
            *pw::keys::LINK_INPUT_NODE => our_node_id.to_string(),
            *pw::keys::LINK_INPUT_PORT => dst_port_id.to_string(),
        };
        match core.create_object::<pw::link::Link>(link_factory_name, &props) {
            Ok(link_proxy) => {
                let proxy_id = link_proxy.upcast_ref().id();
                let listener = attach_managed_link_proxy_listener(
                    &link_proxy,
                    key,
                    Rc::clone(managed_links),
                    Rc::clone(reconcile_dirty),
                    reconcile_tx.clone(),
                    Rc::clone(runtime_error),
                    Rc::clone(startup_cell),
                    mainloop.clone(),
                );
                let mut store = managed_links.borrow_mut();
                store.proxy_to_key.insert(proxy_id, key);
                store.links.insert(
                    key,
                    ManagedLink {
                        proxy_id,
                        proxy_listener: Some(listener),
                        proxy: link_proxy,
                    },
                );
            }
            Err(error) => {
                debug!(
                    %error,
                    src_node_id,
                    src_port_id,
                    dst_port_id,
                    "failed to instantiate PipeWire link proxy; quarantining pair"
                );
                managed_links.borrow_mut().failed_links.insert(key);
            }
        }
    }

    // Transition out of Phase 1 startup once stream reached Paused|Streaming and all 8 input
    // ports exist so Phase 2 anchors the standby clock, signals startup Ok, and arms the timer.
    if stream_ready.get() && !startup_completed.replace(true) {
        mainloop.quit();
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "link proxy listener discriminates permission denial from transient port disappearance"
)]
fn attach_managed_link_proxy_listener(
    link_proxy: &pw::link::Link,
    key: (u32, u32),
    managed_links: Rc<RefCell<ManagedLinkStore>>,
    reconcile_dirty: Rc<Cell<bool>>,
    reconcile_tx: pw::channel::Sender<()>,
    runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    startup_cell: StartupSenderCell,
    mainloop: pw::main_loop::MainLoopRc,
) -> pw::proxy::ProxyListener {
    let links_for_removed = Rc::clone(&managed_links);
    let dirty_for_removed = Rc::clone(&reconcile_dirty);
    let tx_for_removed = reconcile_tx.clone();

    link_proxy
        .upcast_ref()
        .add_listener_local()
        .removed(move || {
            links_for_removed.borrow_mut().pending_removals.push(key);
            schedule_reconcile(&dirty_for_removed, &tx_for_removed);
        })
        .error(move |_seq, result, message| {
            if is_permission_denied_errno(result) {
                let error = ScreenAudioCaptureError::PermissionDenied(format!(
                    "PipeWire denied managed link ({result}): {message}"
                ));
                fail_session(&runtime_error, &startup_cell, &mainloop, error);
            } else {
                debug!(
                    result,
                    message,
                    src_port = key.0,
                    dst_port = key.1,
                    "transient PipeWire link proxy error; quarantining single link"
                );
                managed_links.borrow_mut().quarantine_link(key);
                schedule_reconcile(&reconcile_dirty, &reconcile_tx);
            }
        })
        .register()
}

struct AppStreamData {
    format: AudioInfoRaw,
    dither: TpdfDither,
    scratch_i16: Vec<i16>,
    processor: Rc<RefCell<LinuxStreamProcessor>>,
    frames: mpsc::Sender<ScreenAudioPcmFrame>,
    startup_completed: Rc<Cell<bool>>,
    was_connected: bool,
}

fn run_app_capture(
    target_object: String,
    target_label: String,
    tree: TungstnProcessTree,
    command_rx: pw::channel::Receiver<CaptureCommand>,
    frame_tx: mpsc::Sender<ScreenAudioPcmFrame>,
    startup_tx: std_mpsc::Sender<Result<(), ScreenAudioCaptureError>>,
) -> Result<(), ScreenAudioCaptureError> {
    let (mainloop, _context, core, registry) = connect_pipewire_session()?;

    let stopped = Rc::new(Cell::new(false));
    let runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>> = Rc::new(RefCell::new(None));
    let startup_cell: StartupSenderCell = Rc::new(RefCell::new(Some(startup_tx)));
    let startup_completed = Rc::new(Cell::new(false));

    let command_listener = command_rx.attach(mainloop.loop_(), {
        let stopped = Rc::clone(&stopped);
        let mainloop = mainloop.clone();
        move |command| match command {
            CaptureCommand::Stop => {
                stopped.set(true);
                mainloop.quit();
            }
        }
    });

    let graph = Rc::new(RefCell::new(GraphState::default()));
    let bound_proxies = Rc::new(RefCell::new(BoundProxyRegistry::default()));
    let target_node_id = Rc::new(Cell::new(None::<u32>));

    let registry_listener = attach_app_registry_listener(
        &registry,
        Rc::clone(&graph),
        Rc::clone(&bound_proxies),
        Rc::clone(&target_node_id),
        Rc::clone(&stopped),
        Rc::clone(&runtime_error),
        Rc::clone(&startup_cell),
        mainloop.clone(),
    );

    run_initial_two_sync(&mainloop, &core, &bound_proxies, &stopped, &runtime_error)?;
    if stopped.get() {
        drop(registry_listener);
        bound_proxies.borrow_mut().clear();
        drop(command_listener);
        return Ok(());
    }

    // Validate the target node against Tungstn exclusion + taint before connecting.
    let resolved_node_id = {
        let snapshot = graph.borrow();
        let Some(node) = snapshot
            .nodes
            .values()
            .find(|node| node.matches_target_object(&target_object))
        else {
            drop(snapshot);
            drop(registry_listener);
            bound_proxies.borrow_mut().clear();
            drop(command_listener);
            return Err(ScreenAudioCaptureError::TargetUnavailable(target_label));
        };
        let taint = compute_sink_taint(&snapshot, tree.self_uid, None, &LiveProcfsReader);
        match classify_node_eligibility(node, &snapshot, &taint, &tree, None, &LiveProcfsReader) {
            NodeEligibility::Eligible => node.id,
            NodeEligibility::Excluded(reason) if reason.is_tungstn_own_audio() => {
                drop(snapshot);
                drop(registry_listener);
                bound_proxies.borrow_mut().clear();
                drop(command_listener);
                return Err(ScreenAudioCaptureError::OwnProcess);
            }
            NodeEligibility::Excluded(_) => {
                drop(snapshot);
                drop(registry_listener);
                bound_proxies.borrow_mut().clear();
                drop(command_listener);
                return Err(ScreenAudioCaptureError::TargetUnavailable(target_label));
            }
        }
    };
    target_node_id.set(Some(resolved_node_id));

    let core_listener = core
        .add_listener_local()
        .error({
            let proxies = Rc::clone(&bound_proxies);
            let runtime_error = Rc::clone(&runtime_error);
            let startup_cell = Rc::clone(&startup_cell);
            let mainloop = mainloop.clone();
            move |id, _seq, result, message| {
                if proxies.borrow().is_nonfatal_proxy_error(id) {
                    debug!(
                        id,
                        result, message, "ignoring non-fatal PipeWire bound proxy error"
                    );
                    return;
                }
                let error = ScreenAudioCaptureError::PipeWire {
                    operation: "core",
                    detail: format!("core error on id {id} ({result}): {message}"),
                };
                fail_session(&runtime_error, &startup_cell, &mainloop, error);
            }
        })
        .register();

    let mut properties = pw::properties::properties! {
        *pw::keys::MEDIA_TYPE => "Audio",
        *pw::keys::MEDIA_CATEGORY => "Capture",
        *pw::keys::MEDIA_ROLE => "Screen",
        *pw::keys::APP_NAME => "Tungstn",
        *pw::keys::APP_ID => "chat.tungstn",
        *pw::keys::NODE_NAME => "tungstn.screen-audio.capture",
        *pw::keys::NODE_PASSIVE => "true",
        *pw::keys::STREAM_MONITOR => "true",
        *pw::keys::NODE_DONT_RECONNECT => "true",
        *pw::keys::NODE_LATENCY => "480/48000",
    };
    properties.insert(*pw::keys::TARGET_OBJECT, target_object);
    let stream = pw::stream::StreamBox::new(&core, "tungstn-screen-audio-capture", properties)
        .map_err(|error| ScreenAudioCaptureError::operation("stream creation", error))?;

    let processor = Rc::new(RefCell::new(LinuxStreamProcessor::new_standby(
        monotonic_now_us(),
    )));
    let stream_data = AppStreamData {
        format: AudioInfoRaw::new(),
        dither: TpdfDither::new(),
        scratch_i16: Vec::with_capacity(INTERLEAVED_SAMPLES_PER_FRAME * 2),
        processor: Rc::clone(&processor),
        frames: frame_tx.clone(),
        startup_completed: Rc::clone(&startup_completed),
        was_connected: false,
    };

    let stream_listener = attach_app_stream_listener(
        &stream,
        stream_data,
        Rc::clone(&stopped),
        Rc::clone(&runtime_error),
        Rc::clone(&startup_cell),
        mainloop.clone(),
    )?;

    // Create timer unarmed until startup completes.
    let timer = attach_pacing_and_liveness_timer(
        mainloop.loop_(),
        Rc::clone(&processor),
        frame_tx,
        tree.owner,
        tree.root.map(|r| r.process),
        tree.self_uid,
        Rc::clone(&stopped),
        Rc::clone(&runtime_error),
        mainloop.clone(),
    );

    let format_bytes = audio_format_param_stereo_f32()?;
    let mut params =
        [
            Pod::from_bytes(&format_bytes).ok_or_else(|| ScreenAudioCaptureError::PipeWire {
                operation: "format serialization",
                detail: "serialized stereo audio format was not a valid SPA pod".to_owned(),
            })?,
        ];
    // App mode uses AUTOCONNECT + TARGET_OBJECT (works even under Perm.RX) and omits RT_PROCESS.
    stream
        .connect(
            Direction::Input,
            None,
            pw::stream::StreamFlags::AUTOCONNECT
                | pw::stream::StreamFlags::MAP_BUFFERS
                | pw::stream::StreamFlags::DONT_RECONNECT,
            &mut params,
        )
        .map_err(|error| ScreenAudioCaptureError::operation("stream connection", error))?;

    // Phase 1: wait for Paused|Streaming with timer unarmed.
    while !startup_completed.get()
        && !stopped.get()
        && runtime_error.borrow().is_none()
        && startup_cell.borrow().is_some()
    {
        mainloop.run();
    }

    // Phase 2: anchor standby clock, signal startup Ok, arm 5 ms timer, and run capture loop.
    if startup_completed.get() && !stopped.get() && runtime_error.borrow().is_none() {
        {
            let mut proc = processor.borrow_mut();
            proc.reanchor_standby(monotonic_now_us());
            if stream.state() == pw::stream::StreamState::Streaming {
                proc.mark_awaiting_rejoin();
            }
        }
        if let Some(startup_tx) = startup_cell.borrow_mut().take() {
            let _ = startup_tx.send(Ok(()));
        }
        let _ = timer.update_timer(Some(TIMER_TICK_INTERVAL), Some(TIMER_TICK_INTERVAL));
        mainloop.run();
    }

    let _ = timer.update_timer(None, None);
    let _ = stream.disconnect();
    drop(timer);
    drop(stream_listener);
    drop(stream);
    drop(registry_listener);
    bound_proxies.borrow_mut().clear();
    drop(core_listener);
    drop(command_listener);

    if stopped.get() {
        return Ok(());
    }
    if let Some(error) = runtime_error.borrow_mut().take() {
        return Err(error);
    }
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "registry listener binds Client/Node/Metadata proxies and monitors target node removal"
)]
fn attach_app_registry_listener(
    registry: &pw::registry::RegistryRc,
    graph: Rc<RefCell<GraphState>>,
    bound_proxies: Rc<RefCell<BoundProxyRegistry>>,
    target_node_id: Rc<Cell<Option<u32>>>,
    stopped: Rc<Cell<bool>>,
    runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    startup_cell: StartupSenderCell,
    mainloop: pw::main_loop::MainLoopRc,
) -> pw::registry::Listener {
    let registry_for_bind = registry.clone();
    let graph_for_add = Rc::clone(&graph);
    let proxies_for_add = Rc::clone(&bound_proxies);

    registry
        .add_listener_local()
        .global(move |global| {
            graph_for_add.borrow_mut().insert_global(global);
            bind_app_global(&registry_for_bind, global, &graph_for_add, &proxies_for_add);
        })
        .global_remove(move |id| {
            graph.borrow_mut().remove_global(id);
            if bound_proxies.borrow_mut().remove_global(id) {
                graph.borrow_mut().clear_default_sink_metadata();
            }
            if target_node_id.get() == Some(id) && !stopped.get() {
                let error = ScreenAudioCaptureError::TargetUnavailable(
                    "selected audio source ended or was replaced".to_owned(),
                );
                fail_session(&runtime_error, &startup_cell, &mainloop, error);
            }
        })
        .register()
}

fn bind_app_global(
    registry: &pw::registry::RegistryRc,
    global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    graph: &Rc<RefCell<GraphState>>,
    bound_proxies: &Rc<RefCell<BoundProxyRegistry>>,
) {
    match global.type_ {
        pw::types::ObjectType::Client => match registry.bind::<pw::client::Client, _>(global) {
            Ok(client) => {
                let client_id = global.id;
                let graph_client = Rc::clone(graph);
                let listener = client
                    .add_listener_local()
                    .info(move |info| {
                        let props_changed = (info.as_raw().change_mask
                            & pw::client::ClientChangeMask::PROPS.bits())
                            != 0;
                        graph_client.borrow_mut().merge_client_info(
                            client_id,
                            info.props(),
                            props_changed,
                        );
                    })
                    .register();
                bound_proxies
                    .borrow_mut()
                    .insert_client(client_id, BoundClient::new(client, listener));
            }
            Err(error) => {
                debug!(%error, id = global.id, "failed to bind PipeWire client");
            }
        },
        pw::types::ObjectType::Node => match registry.bind::<pw::node::Node, _>(global) {
            Ok(node) => {
                let node_id = global.id;
                let graph_node = Rc::clone(graph);
                let listener = node
                    .add_listener_local()
                    .info(move |info| {
                        let props_changed = info.change_mask().contains(NodeChangeMask::PROPS);
                        graph_node.borrow_mut().merge_node_info(
                            node_id,
                            info.props(),
                            props_changed,
                        );
                    })
                    .register();
                bound_proxies
                    .borrow_mut()
                    .insert_node(node_id, BoundNode::new(node, listener));
            }
            Err(error) => {
                debug!(%error, id = global.id, "failed to bind PipeWire node");
            }
        },
        _ => {}
    }
}

fn attach_app_stream_listener(
    stream: &pw::stream::StreamBox<'_>,
    user_data: AppStreamData,
    stopped: Rc<Cell<bool>>,
    runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    startup_cell: StartupSenderCell,
    mainloop: pw::main_loop::MainLoopRc,
) -> Result<pw::stream::StreamListener<AppStreamData>, ScreenAudioCaptureError> {
    let err_for_state = Rc::clone(&runtime_error);
    let startup_for_state = Rc::clone(&startup_cell);
    let loop_for_state = mainloop.clone();

    let err_for_fmt = Rc::clone(&runtime_error);
    let startup_for_fmt = startup_cell;
    let loop_for_fmt = mainloop.clone();

    let err_for_proc = runtime_error;
    let loop_for_proc = mainloop;

    stream
        .add_local_listener_with_user_data(user_data)
        .state_changed(move |_stream, data, old, new| match new {
            pw::stream::StreamState::Paused => {
                data.was_connected = true;
                if !data.startup_completed.replace(true) {
                    loop_for_state.quit();
                    return;
                }
                if old == pw::stream::StreamState::Streaming {
                    match data
                        .processor
                        .borrow_mut()
                        .enter_standby(monotonic_now_us())
                    {
                        Ok(frames) => match deliver_frame_batch(&data.frames, frames) {
                            Ok(ProcessOutcome::Continue) => {}
                            Ok(ProcessOutcome::ConsumerClosed) => {
                                loop_for_state.quit();
                            }
                            Err(error) => {
                                *err_for_state.borrow_mut() = Some(error);
                                loop_for_state.quit();
                            }
                        },
                        Err(error) => {
                            *err_for_state.borrow_mut() = Some(error);
                            loop_for_state.quit();
                        }
                    }
                }
            }
            pw::stream::StreamState::Streaming => {
                data.was_connected = true;
                if !data.startup_completed.replace(true) {
                    loop_for_state.quit();
                    return;
                }
                data.processor.borrow_mut().mark_awaiting_rejoin();
            }
            pw::stream::StreamState::Error(message) => {
                let error = ScreenAudioCaptureError::PipeWire {
                    operation: "capture stream",
                    detail: message,
                };
                fail_session(&err_for_state, &startup_for_state, &loop_for_state, error);
            }
            pw::stream::StreamState::Unconnected if data.was_connected && !stopped.get() => {
                let error = ScreenAudioCaptureError::TargetUnavailable(
                    "selected audio source ended".to_owned(),
                );
                fail_session(&err_for_state, &startup_for_state, &loop_for_state, error);
            }
            pw::stream::StreamState::Unconnected | pw::stream::StreamState::Connecting => {}
        })
        .param_changed(move |_stream, data, id, param| {
            if id != ParamType::Format.as_raw() {
                return;
            }
            let Some(param) = param else {
                if !data.startup_completed.get() {
                    return;
                }
                // Non-fatal while target node remains in registry: enter standby silence cleanly.
                match data
                    .processor
                    .borrow_mut()
                    .enter_standby(monotonic_now_us())
                {
                    Ok(frames) => match deliver_frame_batch(&data.frames, frames) {
                        Ok(ProcessOutcome::Continue) => {}
                        Ok(ProcessOutcome::ConsumerClosed) => loop_for_fmt.quit(),
                        Err(error) => {
                            *err_for_fmt.borrow_mut() = Some(error);
                            loop_for_fmt.quit();
                        }
                    },
                    Err(error) => {
                        *err_for_fmt.borrow_mut() = Some(error);
                        loop_for_fmt.quit();
                    }
                }
                return;
            };
            if let Err(error) = negotiate_f32_format(&mut data.format, param, SCREEN_AUDIO_CHANNELS)
            {
                fail_session(&err_for_fmt, &startup_for_fmt, &loop_for_fmt, error);
            }
        })
        .process(move |stream, data| match process_app_buffer(stream, data) {
            Ok(ProcessOutcome::Continue) => {}
            Ok(ProcessOutcome::ConsumerClosed) => loop_for_proc.quit(),
            Err(error) => {
                *err_for_proc.borrow_mut() = Some(error);
                loop_for_proc.quit();
            }
        })
        .register()
        .map_err(|error| ScreenAudioCaptureError::operation("listener registration", error))
}

#[allow(
    clippy::too_many_arguments,
    reason = "timer owns silence-bridge pacing, stall watchdog, and 500 ms process liveness verification"
)]
fn attach_pacing_and_liveness_timer<'l>(
    pw_loop: &'l pw::loop_::Loop,
    processor: Rc<RefCell<LinuxStreamProcessor>>,
    frames: mpsc::Sender<ScreenAudioPcmFrame>,
    owner: crate::procfs::ProcessIdentity,
    root: Option<crate::procfs::ProcessIdentity>,
    self_uid: u32,
    stopped: Rc<Cell<bool>>,
    runtime_error: Rc<RefCell<Option<ScreenAudioCaptureError>>>,
    mainloop: pw::main_loop::MainLoopRc,
) -> pw::loop_::TimerSource<'l> {
    let ticks = Cell::new(0_u32);
    pw_loop.add_timer(move |_expirations| {
        if stopped.get() || runtime_error.borrow().is_some() {
            return;
        }
        let now_us = monotonic_now_us();
        match processor.borrow_mut().poll_timer(now_us) {
            Ok(batch) => match deliver_frame_batch(&frames, batch) {
                Ok(ProcessOutcome::Continue) => {}
                Ok(ProcessOutcome::ConsumerClosed) => {
                    mainloop.quit();
                    return;
                }
                Err(error) => {
                    *runtime_error.borrow_mut() = Some(error);
                    mainloop.quit();
                    return;
                }
            },
            Err(error) => {
                *runtime_error.borrow_mut() = Some(error);
                mainloop.quit();
                return;
            }
        }

        let next_tick = ticks.get().wrapping_add(1);
        ticks.set(next_tick);
        if next_tick.is_multiple_of(LIVENESS_CHECK_EVERY_N_TICKS) {
            let reader = LiveProcfsReader;
            let owner_alive = is_process_alive(owner, self_uid, &reader);
            let root_alive = root.is_none_or(|r| is_process_alive(r, self_uid, &reader));
            if !owner_alive || !root_alive {
                *runtime_error.borrow_mut() = Some(ScreenAudioCaptureError::OwnerExpired);
                mainloop.quit();
            }
        }
    })
}

fn schedule_reconcile(dirty: &Cell<bool>, tx: &pw::channel::Sender<()>) {
    if !dirty.replace(true) {
        let _ = tx.send(());
    }
}

fn is_permission_denied_errno(result: i32) -> bool {
    result == ERRNO_EACCES || result == ERRNO_EPERM
}

fn fail_session(
    runtime_error: &RefCell<Option<ScreenAudioCaptureError>>,
    startup_cell: &RefCell<Option<std_mpsc::Sender<Result<(), ScreenAudioCaptureError>>>>,
    mainloop: &pw::main_loop::MainLoopRc,
    error: ScreenAudioCaptureError,
) {
    if let Some(startup_tx) = startup_cell.borrow_mut().take() {
        let _ = startup_tx.send(Err(error));
    } else if runtime_error.borrow().is_none() {
        *runtime_error.borrow_mut() = Some(error);
    }
    mainloop.quit();
}

fn map_preflight_failure(failure: SystemCapturePreflightFailure) -> ScreenAudioCaptureError {
    match failure {
        SystemCapturePreflightFailure::RestrictedPermissions => {
            ScreenAudioCaptureError::PermissionDenied(failure.reason().to_owned())
        }
        SystemCapturePreflightFailure::UnverifiedProcessTree => {
            ScreenAudioCaptureError::UnverifiedProcessTree(failure.reason().to_owned())
        }
        SystemCapturePreflightFailure::RemoteAudioServer => {
            ScreenAudioCaptureError::RemoteAudioServer(failure.reason().to_owned())
        }
    }
}

fn audio_format_param_8ch_f32() -> Result<Vec<u8>, ScreenAudioCaptureError> {
    let mut audio_info = AudioInfoRaw::new();
    audio_info.set_format(AudioFormat::F32LE);
    audio_info.set_rate(SCREEN_AUDIO_SAMPLE_RATE);
    audio_info.set_channels(SYSTEM_CAPTURE_CHANNELS as u32);
    let mut positions = [0_u32; MAX_CHANNELS];
    positions[0] = libspa::sys::SPA_AUDIO_CHANNEL_FL;
    positions[1] = libspa::sys::SPA_AUDIO_CHANNEL_FR;
    positions[2] = libspa::sys::SPA_AUDIO_CHANNEL_FC;
    positions[3] = libspa::sys::SPA_AUDIO_CHANNEL_LFE;
    positions[4] = libspa::sys::SPA_AUDIO_CHANNEL_RL;
    positions[5] = libspa::sys::SPA_AUDIO_CHANNEL_RR;
    positions[6] = libspa::sys::SPA_AUDIO_CHANNEL_SL;
    positions[7] = libspa::sys::SPA_AUDIO_CHANNEL_SR;
    audio_info.set_position(positions);
    serialize_audio_info(audio_info)
}

fn audio_format_param_stereo_f32() -> Result<Vec<u8>, ScreenAudioCaptureError> {
    let mut audio_info = AudioInfoRaw::new();
    audio_info.set_format(AudioFormat::F32LE);
    audio_info.set_rate(SCREEN_AUDIO_SAMPLE_RATE);
    audio_info.set_channels(SCREEN_AUDIO_CHANNELS);
    let mut positions = [0_u32; MAX_CHANNELS];
    positions[0] = libspa::sys::SPA_AUDIO_CHANNEL_FL;
    positions[1] = libspa::sys::SPA_AUDIO_CHANNEL_FR;
    audio_info.set_position(positions);
    serialize_audio_info(audio_info)
}

fn serialize_audio_info(audio_info: AudioInfoRaw) -> Result<Vec<u8>, ScreenAudioCaptureError> {
    let object = Object {
        type_: libspa::utils::SpaTypes::ObjectParamFormat.as_raw(),
        id: ParamType::EnumFormat.as_raw(),
        properties: audio_info.into(),
    };
    PodSerializer::serialize(Cursor::new(Vec::new()), &Value::Object(object))
        .map(|serialized| serialized.0.into_inner())
        .map_err(|error| ScreenAudioCaptureError::operation("format serialization", error))
}

fn negotiate_f32_format(
    target: &mut AudioInfoRaw,
    param: &Pod,
    expected_channels: u32,
) -> Result<(), ScreenAudioCaptureError> {
    let (media_type, media_subtype) = format_utils::parse_format(param)
        .map_err(|error| ScreenAudioCaptureError::operation("format parsing", error))?;
    if media_type != MediaType::Audio || media_subtype != MediaSubtype::Raw {
        return Err(ScreenAudioCaptureError::UnsupportedFormat(
            "selected source did not negotiate raw audio".to_owned(),
        ));
    }
    target
        .parse(param)
        .map_err(|error| ScreenAudioCaptureError::operation("raw audio parsing", error))?;
    if target.format() != AudioFormat::F32LE
        || target.rate() != SCREEN_AUDIO_SAMPLE_RATE
        || target.channels() != expected_channels
    {
        return Err(ScreenAudioCaptureError::UnsupportedFormat(format!(
            "expected F32LE {SCREEN_AUDIO_SAMPLE_RATE} Hz {expected_channels} channels, got {:?} {} Hz {} channels",
            target.format(),
            target.rate(),
            target.channels()
        )));
    }
    Ok(())
}

fn extract_buffer_bytes<'a>(
    buffer: &'a mut pw::buffer::Buffer<'_>,
) -> Result<Option<&'a [u8]>, ScreenAudioCaptureError> {
    let Some(plane) = buffer.datas_mut().first_mut() else {
        return Ok(None);
    };
    let offset = plane.chunk().offset() as usize;
    let size = plane.chunk().size() as usize;
    if size == 0 {
        return Ok(None);
    }
    let Some(mapped) = plane.data() else {
        return Err(ScreenAudioCaptureError::MissingMappedData);
    };
    let end = offset
        .checked_add(size)
        .filter(|end| *end <= mapped.len())
        .ok_or(ScreenAudioCaptureError::InvalidBufferRange {
            offset,
            size,
            mapped: mapped.len(),
        })?;
    Ok(Some(&mapped[offset..end]))
}

fn buffer_capture_timestamp_us(
    stream: &pw::stream::Stream,
    buffer: &pw::buffer::Buffer<'_>,
    now_us: u64,
) -> u64 {
    let pts_ns = buffer.find_meta::<MetaHeader>().map(MetaHeader::pts);
    let stream_now_ns = stream.time().ok().map(|time| time.now());
    select_capture_timestamp_us(pts_ns, stream_now_ns, now_us)
}

fn process_system_buffer(
    stream: &pw::stream::Stream,
    data: &mut SystemStreamData,
) -> Result<ProcessOutcome, ScreenAudioCaptureError> {
    let Some(mut buffer) = stream.dequeue_buffer() else {
        return Ok(ProcessOutcome::Continue);
    };
    // Do not deliver PCM into frame_tx before Phase 1 startup completes.
    if !data.startup_completed.get() {
        return Ok(ProcessOutcome::Continue);
    }
    let now_us = monotonic_now_us();
    let capture_ts_us = buffer_capture_timestamp_us(stream, &buffer, now_us);
    let Some(bytes) = extract_buffer_bytes(&mut buffer)? else {
        return Ok(ProcessOutcome::Continue);
    };
    downmix_8ch_bytes_to_stereo_i16(
        bytes,
        data.surround_mode.get(),
        &mut data.dither,
        &mut data.scratch_i16,
    )
    .map_err(ScreenAudioCaptureError::MisalignedPcm)?;

    let frames =
        data.processor
            .borrow_mut()
            .push_live_pcm(&mut data.scratch_i16, capture_ts_us, now_us)?;
    deliver_frame_batch(&data.frames, frames)
}

fn process_app_buffer(
    stream: &pw::stream::Stream,
    data: &mut AppStreamData,
) -> Result<ProcessOutcome, ScreenAudioCaptureError> {
    let Some(mut buffer) = stream.dequeue_buffer() else {
        return Ok(ProcessOutcome::Continue);
    };
    // Do not deliver PCM into frame_tx before Phase 1 startup completes.
    if !data.startup_completed.get() {
        return Ok(ProcessOutcome::Continue);
    }
    let now_us = monotonic_now_us();
    let capture_ts_us = buffer_capture_timestamp_us(stream, &buffer, now_us);
    let Some(bytes) = extract_buffer_bytes(&mut buffer)? else {
        return Ok(ProcessOutcome::Continue);
    };
    convert_stereo_f32_bytes_to_i16(bytes, &mut data.dither, &mut data.scratch_i16)
        .map_err(ScreenAudioCaptureError::MisalignedPcm)?;

    let frames =
        data.processor
            .borrow_mut()
            .push_live_pcm(&mut data.scratch_i16, capture_ts_us, now_us)?;
    deliver_frame_batch(&data.frames, frames)
}

fn deliver_frame(
    frames: &mpsc::Sender<ScreenAudioPcmFrame>,
    frame: ScreenAudioPcmFrame,
) -> Result<ProcessOutcome, ScreenAudioCaptureError> {
    match frames.try_send(frame) {
        Ok(()) => Ok(ProcessOutcome::Continue),
        Err(mpsc::error::TrySendError::Full(_)) => {
            Err(ScreenAudioCaptureError::ConsumerBackpressure)
        }
        Err(mpsc::error::TrySendError::Closed(_)) => Ok(ProcessOutcome::ConsumerClosed),
    }
}

fn deliver_frame_batch(
    frames: &mpsc::Sender<ScreenAudioPcmFrame>,
    batch: Vec<ScreenAudioPcmFrame>,
) -> Result<ProcessOutcome, ScreenAudioCaptureError> {
    for frame in batch {
        if deliver_frame(frames, frame)? == ProcessOutcome::ConsumerClosed {
            return Ok(ProcessOutcome::ConsumerClosed);
        }
    }
    Ok(ProcessOutcome::Continue)
}

#[derive(Debug, Error)]
pub enum ScreenAudioCaptureError {
    #[error("failed to spawn PipeWire screen-audio thread: {0}")]
    ThreadSpawn(#[source] std::io::Error),
    #[error("PipeWire screen-audio startup task failed: {0}")]
    StartupTask(#[source] tokio::task::JoinError),
    #[error("PipeWire screen-audio shutdown task failed: {0}")]
    ShutdownTask(#[source] tokio::task::JoinError),
    #[error("PipeWire screen-audio startup channel closed")]
    StartupChannelClosed,
    #[error("PipeWire screen-audio startup timed out")]
    StartupTimedOut,
    #[error("selected PipeWire screen-audio source is unavailable: {0}")]
    TargetUnavailable(String),
    #[error("PipeWire screen-audio thread panicked")]
    ThreadPanicked,
    #[error("PipeWire {operation} failed: {detail}")]
    PipeWire {
        operation: &'static str,
        detail: String,
    },
    #[error("unsupported PipeWire screen-audio format: {0}")]
    UnsupportedFormat(String),
    #[error("PipeWire screen-audio buffer did not contain mapped data")]
    MissingMappedData,
    #[error(
        "PipeWire screen-audio buffer range is invalid: offset={offset}, size={size}, mapped={mapped}"
    )]
    InvalidBufferRange {
        offset: usize,
        size: usize,
        mapped: usize,
    },
    #[error("PipeWire screen-audio PCM byte count {0} is not aligned to sample frame size")]
    MisalignedPcm(usize),
    #[error("native screen-audio consumer could not keep pace with PipeWire capture")]
    ConsumerBackpressure,
    #[error("native screen-audio frame sequence was exhausted")]
    SequenceExhausted,
    #[error("PipeWire denied audio routing permissions: {0}")]
    PermissionDenied(String),
    #[error("selected PipeWire audio source belongs to Tungstn and cannot be captured")]
    OwnProcess,
    #[error("owning Tungstn process exited or was replaced")]
    OwnerExpired,
    #[error("could not verify Tungstn process tree for echo exclusion: {0}")]
    UnverifiedProcessTree(String),
    #[error("remote audio server is not supported for safe system audio capture: {0}")]
    RemoteAudioServer(String),
}

impl ScreenAudioCaptureError {
    fn operation(operation: &'static str, error: impl std::fmt::Display) -> Self {
        Self::PipeWire {
            operation,
            detail: error.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use libspa::{
        param::audio::{AudioFormat, AudioInfoRaw},
        pod::Pod,
    };
    use tokio::sync::mpsc;

    use super::{
        ERRNO_EACCES, ERRNO_EPERM, INTERLEAVED_SAMPLES_PER_FRAME, ManagedLinkErrorTarget,
        ManagedLinkStore, ProcessOutcome, ScreenAudioCaptureError, ScreenAudioCaptureSession,
        ScreenAudioPcmFrame, audio_format_param_8ch_f32, audio_format_param_stereo_f32,
        deliver_frame, is_permission_denied_errno, negotiate_f32_format,
        verify_capture_process_tree,
    };
    use crate::{
        inventory::PipeWireScreenAudioInventory,
        procfs::{
            ExeIdentity, ProcessIdentity, RootProcessIdentity, TungstnProcessTree,
            test_support::FakeProcfs,
        },
        target::TargetIdentity,
    };

    fn pcm_frame(sequence: u64, capture_timestamp_us: u64) -> ScreenAudioPcmFrame {
        ScreenAudioPcmFrame {
            sequence,
            capture_timestamp_us,
            samples: vec![0; INTERLEAVED_SAMPLES_PER_FRAME].into_boxed_slice(),
        }
    }

    #[test]
    fn livekit_frame_shape_is_ten_milliseconds_of_stereo_pcm() {
        let frame = pcm_frame(1, 10_000);

        assert_eq!(frame.sequence(), 1);
        assert_eq!(frame.capture_timestamp_us(), 10_000);
        assert_eq!(frame.sample_rate(), 48_000);
        assert_eq!(frame.channels(), 2);
        assert_eq!(frame.samples_per_channel(), 480);
        assert_eq!(frame.samples().len(), 960);
        let (sequence, capture_timestamp_us, samples) = frame.into_parts();
        assert_eq!(sequence, 1);
        assert_eq!(capture_timestamp_us, 10_000);
        assert_eq!(samples.len(), 960);
    }

    #[test]
    fn bounded_pcm_queue_fails_closed_instead_of_dropping_audio_time() {
        let (frames, mut receiver) = mpsc::channel(1);
        assert!(matches!(
            deliver_frame(&frames, pcm_frame(1, 10_000)),
            Ok(ProcessOutcome::Continue)
        ));
        assert!(matches!(
            deliver_frame(&frames, pcm_frame(2, 20_000)),
            Err(ScreenAudioCaptureError::ConsumerBackpressure)
        ));
        let received = receiver.try_recv().expect("first frame remains ordered");
        assert_eq!(received.sequence(), 1);
        assert_eq!(received.capture_timestamp_us(), 10_000);
    }

    #[test]
    fn managed_link_store_quarantines_failing_links_and_tracks_retired_proxy_ids() {
        let mut store = ManagedLinkStore::new();
        let key_a = (101, 201);
        let key_b = (102, 202);
        store.quarantine_link(key_a);
        store.quarantine_link(key_b);
        assert!(store.is_quarantined(key_a));
        assert!(store.is_quarantined(key_b));

        store.clear_quarantine_for_port(101);
        assert!(!store.is_quarantined(key_a));
        assert!(store.is_quarantined(key_b));

        store.clear_quarantine_for_ports(&[102]);
        assert!(!store.is_quarantined(key_b));

        store.proxy_to_key.insert(77, key_a);
        assert_eq!(
            store.classify_error_proxy(77),
            Some(ManagedLinkErrorTarget::Active(key_a))
        );
        store.proxy_to_key.remove(&77);
        store.retired_link_proxy_ids.push(77);
        assert_eq!(
            store.classify_error_proxy(77),
            Some(ManagedLinkErrorTarget::Retired)
        );
        assert_eq!(store.classify_error_proxy(999), None);
    }

    #[test]
    fn serialized_8ch_and_stereo_f32_format_pods_negotiate_cleanly() {
        let bytes_8ch = audio_format_param_8ch_f32().expect("8ch pod");
        let pod_8ch = Pod::from_bytes(&bytes_8ch).expect("valid pod");
        let mut parsed_8ch = AudioInfoRaw::new();
        negotiate_f32_format(&mut parsed_8ch, pod_8ch, 8).expect("8ch negotiates");
        assert_eq!(parsed_8ch.format(), AudioFormat::F32LE);
        assert_eq!(parsed_8ch.rate(), 48_000);
        assert_eq!(parsed_8ch.channels(), 8);
        assert_eq!(parsed_8ch.position()[0], libspa::sys::SPA_AUDIO_CHANNEL_FL);
        assert_eq!(parsed_8ch.position()[7], libspa::sys::SPA_AUDIO_CHANNEL_SR);

        let bytes_2ch = audio_format_param_stereo_f32().expect("2ch pod");
        let pod_2ch = Pod::from_bytes(&bytes_2ch).expect("valid pod");
        let mut parsed_2ch = AudioInfoRaw::new();
        negotiate_f32_format(&mut parsed_2ch, pod_2ch, 2).expect("2ch negotiates");
        assert_eq!(parsed_2ch.format(), AudioFormat::F32LE);
        assert_eq!(parsed_2ch.channels(), 2);

        // Wrong channel count fails closed.
        assert!(matches!(
            negotiate_f32_format(&mut parsed_2ch, pod_8ch, 2),
            Err(ScreenAudioCaptureError::UnsupportedFormat(_))
        ));
    }

    #[test]
    fn capture_start_process_tree_verification_rejects_expired_owner_root_or_mismatched_tag() {
        const UID: u32 = 1000;
        const EXE: ExeIdentity = ExeIdentity { dev: 1, ino: 1 };
        let owner = ProcessIdentity {
            pid: 110,
            start_ticks: 110,
        };
        let root = ProcessIdentity {
            pid: 100,
            start_ticks: 100,
        };
        let mut procfs = FakeProcfs::default();
        procfs.insert(FakeProcfs::record(
            100,
            1,
            100,
            UID,
            Some(EXE),
            Some("electron"),
        ));
        procfs.insert(FakeProcfs::record(
            110,
            100,
            110,
            UID,
            Some(EXE),
            Some("tungstn-node"),
        ));

        let tree = TungstnProcessTree {
            self_process: ProcessIdentity {
                pid: 120,
                start_ticks: 120,
            },
            self_uid: UID,
            owner,
            root: Some(RootProcessIdentity {
                process: root,
                exe_identity: EXE,
            }),
            instance_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned()),
            host_is_flatpak: false,
        };

        let target = TargetIdentity::System {
            owner,
            root: Some(root),
            instance_tag: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned()),
        };
        assert!(verify_capture_process_tree(&target, Ok(tree.clone()), &procfs).is_ok());

        // Owner PID reused with different start_ticks -> OwnerExpired.
        let mut reused_procfs = FakeProcfs::default();
        reused_procfs.insert(FakeProcfs::record(
            100,
            1,
            100,
            UID,
            Some(EXE),
            Some("electron"),
        ));
        reused_procfs.insert(FakeProcfs::record(
            110,
            100,
            999,
            UID,
            Some(EXE),
            Some("other"),
        ));
        assert!(matches!(
            verify_capture_process_tree(&target, Ok(tree.clone()), &reused_procfs),
            Err(ScreenAudioCaptureError::OwnerExpired)
        ));

        // Instance tag mismatch -> UnverifiedProcessTree.
        let wrong_tag = TargetIdentity::System {
            owner,
            root: Some(root),
            instance_tag: Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned()),
        };
        assert!(matches!(
            verify_capture_process_tree(&wrong_tag, Ok(tree), &procfs),
            Err(ScreenAudioCaptureError::UnverifiedProcessTree(_))
        ));

        // Permission error discrimination.
        assert!(is_permission_denied_errno(ERRNO_EACCES));
        assert!(is_permission_denied_errno(ERRNO_EPERM));
        assert!(!is_permission_denied_errno(-2));
    }

    #[tokio::test]
    #[ignore = "requires a running PipeWire user session"]
    async fn live_system_output_capture_starts_zero_app_ready_and_emits_contiguous_frames() {
        let inventory =
            PipeWireScreenAudioInventory::discover(1).expect("discover PipeWire inventory");
        let system = &inventory.candidates()[0];
        assert!(
            system.available(),
            "SystemOutput must be available on an unrestricted PipeWire session: {:?}",
            system.unavailable_reason()
        );
        let target = inventory
            .resolve(system.id())
            .expect("resolve available SystemOutput target");
        let mut session = ScreenAudioCaptureSession::start(target)
            .await
            .expect("start SystemOutput capture");

        let mut prev_seq = 0_u64;
        let mut prev_ts = 0_u64;
        for _ in 0..5 {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(2), session.recv())
                .await
                .expect("frame timeout")
                .expect("frame produced");
            assert_eq!(frame.sequence(), prev_seq + 1);
            if prev_seq > 0 {
                assert!(frame.capture_timestamp_us() > prev_ts);
            }
            assert_eq!(frame.samples().len(), INTERLEAVED_SAMPLES_PER_FRAME);
            prev_seq = frame.sequence();
            prev_ts = frame.capture_timestamp_us();
        }
        session.stop().await.expect("clean stop");
    }

    #[tokio::test]
    #[ignore = "requires a running PipeWire user session"]
    async fn live_pipewire_pulse_captures_external_audio_excludes_tungstn_and_survives_app_exit() {
        use std::{
            f32::consts::TAU,
            io::Write,
            process::{Command, Stdio},
        };

        // Generate a 4-second 440 Hz stereo S16LE 48 kHz WAV payload in memory.
        let sample_rate = 48_000_u32;
        let channels = 2_u16;
        let duration_secs = 4_u32;
        let total_frames = (sample_rate * duration_secs) as usize;
        let data_bytes = (total_frames * usize::from(channels) * 2) as u32;
        let mut wav = Vec::with_capacity(44 + data_bytes as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&channels.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * u32::from(channels) * 2).to_le_bytes());
        wav.extend_from_slice(&(channels * 2).to_le_bytes());
        wav.extend_from_slice(&16_u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        for frame in 0..total_frames {
            let t = frame as f32 / sample_rate as f32;
            let sample = ((TAU * 440.0 * t).sin() * 14_000.0) as i16;
            wav.extend_from_slice(&sample.to_le_bytes());
            wav.extend_from_slice(&sample.to_le_bytes());
        }

        let wav_path =
            std::env::temp_dir().join(format!("tungstn-live-pw-tone-{}.wav", std::process::id()));
        {
            let mut file = std::fs::File::create(&wav_path).expect("create temp wav");
            file.write_all(&wav).expect("write wav");
        }

        // 1. Start SystemOutput capture at 0 apps.
        let inventory =
            PipeWireScreenAudioInventory::discover(10).expect("discover PipeWire inventory");
        let system = &inventory.candidates()[0];
        assert!(
            system.available(),
            "SystemOutput must be available: {:?}",
            system.unavailable_reason()
        );
        let target = inventory
            .resolve(system.id())
            .expect("resolve SystemOutput target");
        let mut session = ScreenAudioCaptureSession::start(target)
            .await
            .expect("start SystemOutput capture");

        let mut prev_seq = 0_u64;
        let mut prev_ts = 0_u64;

        // Spawn `paplay` detached via a short-lived `sh` so it is reparented outside our
        // `self_process` / `owner` ancestry (proving Layer 1 doesn't falsely exclude external
        // apps and Layer 2/3 genuinely exclude Tungstn-stamped streams).
        let spawn_detached_paplay = |pulse_prop_override: Option<&str>| -> u32 {
            let mut cmd = Command::new("sh");
            cmd.arg("-c")
                .arg("paplay \"$1\" </dev/null >/dev/null 2>&1 & echo $!")
                .arg("sh")
                .arg(&wav_path)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            if let Some(props) = pulse_prop_override {
                cmd.env("PULSE_PROP_OVERRIDE", props);
            }
            let output = cmd.output().expect("spawn detached paplay");
            assert!(output.status.success(), "detached sh launcher failed");
            String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse::<u32>()
                .expect("parse detached paplay pid")
        };
        let kill_pid = |pid: u32| {
            let _ = Command::new("kill")
                .arg("-KILL")
                .arg(pid.to_string())
                .status();
        };

        // 2. Spawn an external `paplay` stream (third-party pipewire-pulse app).
        let external_pid = spawn_detached_paplay(None);

        // Verify discovery sees the external pipewire-pulse stream as an Application candidate.
        let mut saw_external_in_discovery = false;
        for generation in 11..=25 {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            let inv =
                PipeWireScreenAudioInventory::discover(generation).expect("discover with paplay");
            if inv.candidates().len() >= 2 {
                saw_external_in_discovery = true;
                break;
            }
        }
        assert!(
            saw_external_in_discovery,
            "external pipewire-pulse paplay must be discovered via bound Client/Node info"
        );

        // Drain capture frames until we observe non-zero PCM audio from external paplay.
        let mut saw_nonzero_external = false;
        for _ in 0..150 {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(2), session.recv())
                .await
                .expect("frame timeout during external playback")
                .expect("session must stay alive during external playback");
            assert_eq!(frame.sequence(), prev_seq + 1);
            if prev_seq > 0 {
                assert!(frame.capture_timestamp_us() > prev_ts);
            }
            prev_seq = frame.sequence();
            prev_ts = frame.capture_timestamp_us();
            if frame.samples().iter().any(|&s| s.abs() > 200) {
                saw_nonzero_external = true;
                break;
            }
        }
        assert!(
            saw_nonzero_external,
            "SystemOutput capture must receive non-zero PCM from external pipewire-pulse paplay"
        );

        // 3. Kill external paplay mid-capture and verify session survives cleanly into silence!
        kill_pid(external_pid);

        let mut consecutive_zero_frames = 0_u32;
        for _ in 0..120 {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(2), session.recv())
                .await
                .expect("frame timeout after external app exit")
                .expect("session must survive external app exit without core.error crash");
            assert_eq!(frame.sequence(), prev_seq + 1);
            assert!(frame.capture_timestamp_us() > prev_ts);
            prev_seq = frame.sequence();
            prev_ts = frame.capture_timestamp_us();
            if frame.samples().iter().all(|&s| s == 0) {
                consecutive_zero_frames += 1;
                if consecutive_zero_frames >= 10 {
                    break;
                }
            } else {
                consecutive_zero_frames = 0;
            }
        }
        assert!(
            consecutive_zero_frames >= 10,
            "session must transition smoothly to contiguous silence frames after external app exits"
        );

        // 4. Spawn a Tungstn-stamped `paplay` stream (Layer 2 + Layer 3) and verify 100% exclusion.
        let tag = std::env::var(crate::procfs::ENV_INSTANCE_ID)
            .unwrap_or_else(|_| "0123456789abcdef0123456789abcdef".to_owned());
        let pulse_prop_override = format!(
            "application.name=\"Tungstn\" application.id=\"chat.tungstn\" media.role=\"Communication\" tungstn.instance_id=\"{tag}\""
        );
        let tungstn_pid = spawn_detached_paplay(Some(&pulse_prop_override));

        // Collect 800 ms (80 frames) while Tungstn-stamped paplay plays; every sample must be 0!
        for _ in 0..80 {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(2), session.recv())
                .await
                .expect("frame timeout during Tungstn playback")
                .expect("session must remain alive during Tungstn playback");
            assert_eq!(frame.sequence(), prev_seq + 1);
            assert!(frame.capture_timestamp_us() > prev_ts);
            prev_seq = frame.sequence();
            prev_ts = frame.capture_timestamp_us();
            assert!(
                frame.samples().iter().all(|&s| s == 0),
                "Tungstn-stamped pipewire-pulse stream leaked non-zero audio into SystemOutput capture!"
            );
        }
        kill_pid(tungstn_pid);

        // 5. If TUNGSTN_AUDIO_INSTANCE_ID is active, also test Layer-2-only exclusion (no
        //    "Tungstn" in application.name/id, only `tungstn.instance_id=<tag>`).
        if std::env::var(crate::procfs::ENV_INSTANCE_ID).is_ok() {
            let layer2_override =
                format!("application.name=\"WebRTC VoiceEngine\" tungstn.instance_id=\"{tag}\"");
            let layer2_pid = spawn_detached_paplay(Some(&layer2_override));
            for _ in 0..60 {
                let frame = tokio::time::timeout(std::time::Duration::from_secs(2), session.recv())
                    .await
                    .expect("frame timeout during Layer-2 playback")
                    .expect("session must remain alive during Layer-2 playback");
                assert_eq!(frame.sequence(), prev_seq + 1);
                assert!(frame.capture_timestamp_us() > prev_ts);
                prev_seq = frame.sequence();
                prev_ts = frame.capture_timestamp_us();
                assert!(
                    frame.samples().iter().all(|&s| s == 0),
                    "Layer-2 tungstn.instance_id stream leaked non-zero audio into SystemOutput capture!"
                );
            }
            kill_pid(layer2_pid);
        }

        let _ = std::fs::remove_file(&wav_path);
        session.stop().await.expect("clean stop");
    }
}

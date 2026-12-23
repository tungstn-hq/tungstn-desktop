//! Native Linux PipeWire screen-audio discovery with fail-closed preflight and echo exclusion.

use std::{
    cell::{Cell, RefCell},
    env,
    rc::Rc,
};

use pipewire as pw;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tracing::{debug, warn};
use tungstn_media::{ScreenAudioCandidate, ScreenAudioSourceId, ScreenAudioSourceKind};

use crate::{
    graph::{
        BoundClient, BoundDefaultMetadata, BoundNode, BoundProxyRegistry, DEFAULT_METADATA_NAME,
        GraphState, NodeEligibility, NodeInfo, UNAVAILABLE_UNVERIFIED_PROCESS,
        classify_node_eligibility, compute_sink_taint, evaluate_system_capture_preflight,
    },
    procfs::{
        ENV_PULSE_SERVER, LiveProcfsReader, ProcfsReader, TungstnProcessTree,
        is_running_in_flatpak, resolve_live_tungstn_process_tree,
    },
    target::ScreenAudioCaptureTarget,
};

/// Canonical invariant label for global Linux system audio capture (excluding Tungstn).
pub const SYSTEM_AUDIO_LABEL: &str = "System audio (excluding Tungstn)";

const SYSTEM_AUDIO_DEFAULT_DETAIL: &str =
    "All system playback; excludes Tungstn call and notification audio.";
const APPLICATION_MEDIA_CLASS: &str = "Stream/Output/Audio";
const SUGGESTION_THRESHOLD: u16 = 70;
const MAX_CANDIDATES: usize = 256;

#[derive(Debug)]
pub struct PipeWireScreenAudioInventory {
    generation: u64,
    candidates: Vec<ScreenAudioCandidate>,
    entries: Vec<InventoryEntry>,
}

impl PipeWireScreenAudioInventory {
    pub fn discover(generation: u64) -> Result<Self, ScreenAudioInventoryError> {
        if generation == 0 {
            return Err(ScreenAudioInventoryError::ZeroGeneration);
        }
        pw::init();

        let graph = discover_graph()?;
        let process_tree = resolve_live_tungstn_process_tree().ok();
        let is_flatpak = is_running_in_flatpak();
        let pulse_server = env::var(ENV_PULSE_SERVER).ok();

        Self::from_graph_snapshot(
            generation,
            &graph,
            process_tree.as_ref(),
            is_flatpak,
            pulse_server.as_deref(),
            &LiveProcfsReader,
        )
    }

    pub fn candidates(&self) -> &[ScreenAudioCandidate] {
        &self.candidates
    }

    pub const fn generation(&self) -> u64 {
        self.generation
    }

    pub fn resolve(&self, id: &ScreenAudioSourceId) -> Option<ScreenAudioCaptureTarget> {
        self.entries
            .iter()
            .find(|entry| entry.candidate.id() == id && entry.candidate.available())
            .and_then(|entry| entry.target.clone())
    }

    pub fn available_targets(
        &self,
    ) -> impl Iterator<Item = (&ScreenAudioSourceId, &ScreenAudioCaptureTarget)> {
        self.entries.iter().filter_map(|entry| {
            entry
                .candidate
                .available()
                .then_some(entry.target.as_ref())
                .flatten()
                .map(|target| (entry.candidate.id(), target))
        })
    }

    /// Pure-Rust inventory builder shared by live discovery and deterministic unit tests.
    pub(crate) fn from_graph_snapshot(
        generation: u64,
        graph: &GraphState,
        process_tree: Option<&TungstnProcessTree>,
        is_flatpak: bool,
        pulse_server: Option<&str>,
        reader: &impl ProcfsReader,
    ) -> Result<Self, ScreenAudioInventoryError> {
        if generation == 0 {
            return Err(ScreenAudioInventoryError::ZeroGeneration);
        }

        let system_entry =
            build_system_entry(generation, graph, process_tree, is_flatpak, pulse_server)?;

        let mut app_entries = Vec::new();
        if let Some(tree) = process_tree {
            let taint = compute_sink_taint(graph, tree.self_uid, None, reader);
            for node in graph.nodes.values() {
                if node.media_class.as_deref() != Some(APPLICATION_MEDIA_CLASS) {
                    continue;
                }
                if classify_node_eligibility(node, graph, &taint, tree, None, reader)
                    != NodeEligibility::Eligible
                {
                    continue;
                }
                if let Some(entry) = build_application_entry(generation, node, tree)? {
                    app_entries.push(entry);
                }
            }
            mark_suggestion(&mut app_entries);
            app_entries.sort_by(|left, right| {
                right
                    .score
                    .cmp(&left.score)
                    .then_with(|| left.candidate.label().cmp(right.candidate.label()))
                    .then_with(|| {
                        left.candidate
                            .id()
                            .as_str()
                            .cmp(right.candidate.id().as_str())
                    })
            });
        }

        let mut entries = Vec::with_capacity(1 + app_entries.len().min(MAX_CANDIDATES - 1));
        entries.push(system_entry);
        entries.extend(app_entries.into_iter().take(MAX_CANDIDATES - 1));

        let candidates = entries
            .iter()
            .map(|entry| entry.candidate.clone())
            .collect();

        Ok(Self {
            generation,
            candidates,
            entries,
        })
    }
}

#[derive(Debug)]
struct InventoryEntry {
    candidate: ScreenAudioCandidate,
    target: Option<ScreenAudioCaptureTarget>,
    score: u16,
    suggestion_reason: Option<Box<str>>,
}

fn build_system_entry(
    generation: u64,
    graph: &GraphState,
    process_tree: Option<&TungstnProcessTree>,
    is_flatpak: bool,
    pulse_server: Option<&str>,
) -> Result<InventoryEntry, ScreenAudioInventoryError> {
    let id = ScreenAudioSourceId::new(format!("pw-{generation}-system"))?;
    let detail = match graph.default_sink_label() {
        Some(sink) => format!("All system playback (default: {sink}); excludes Tungstn audio."),
        None => SYSTEM_AUDIO_DEFAULT_DETAIL.to_owned(),
    };
    let candidate =
        ScreenAudioCandidate::new(id, ScreenAudioSourceKind::SystemOutput, SYSTEM_AUDIO_LABEL)?
            .with_detail(Some(detail.into()));

    match evaluate_system_capture_preflight(graph, process_tree, is_flatpak, pulse_server) {
        Ok(_) => {
            if let Some(tree) = process_tree
                && let Some(target) = ScreenAudioCaptureTarget::from_system(
                    tree.owner,
                    tree.root.map(|root| root.process),
                    tree.instance_id.clone(),
                    SYSTEM_AUDIO_LABEL,
                )
            {
                return Ok(InventoryEntry {
                    candidate,
                    target: Some(target),
                    score: 0,
                    suggestion_reason: None,
                });
            }
            Ok(InventoryEntry {
                candidate: candidate.unavailable(UNAVAILABLE_UNVERIFIED_PROCESS),
                target: None,
                score: 0,
                suggestion_reason: None,
            })
        }
        Err(failure) => Ok(InventoryEntry {
            candidate: candidate.unavailable(failure.reason()),
            target: None,
            score: 0,
            suggestion_reason: None,
        }),
    }
}

fn build_application_entry(
    generation: u64,
    node: &NodeInfo,
    tree: &TungstnProcessTree,
) -> Result<Option<InventoryEntry>, ScreenAudioInventoryError> {
    let Some(raw_target_object) = node.target_object() else {
        return Ok(None);
    };
    let label = node.label();
    let detail = node.detail();
    let id = opaque_source_id(generation, &raw_target_object)?;
    let Some(target) = ScreenAudioCaptureTarget::from_app(
        raw_target_object,
        tree.owner,
        tree.root.map(|root| root.process),
        tree.instance_id.clone(),
        label.clone(),
    ) else {
        return Ok(None);
    };
    let candidate = ScreenAudioCandidate::new(id, ScreenAudioSourceKind::Application, label)?
        .with_detail(detail.map(Into::into));
    let (score, suggestion_reason) = suggestion_score(node);

    Ok(Some(InventoryEntry {
        candidate,
        target: Some(target),
        score,
        suggestion_reason,
    }))
}

fn suggestion_score(node: &NodeInfo) -> (u16, Option<Box<str>>) {
    match node.media_role.as_deref() {
        Some("Game") => (100, Some("game audio stream".into())),
        Some("Movie") => (90, Some("active media stream".into())),
        Some("Music") => (80, Some("active media stream".into())),
        Some("Communication") => (10, None),
        _ if node.media_title.is_some() && node.application_name.is_some() => {
            (70, Some("identified application audio".into()))
        }
        _ => (40, None),
    }
}

fn bind_discovery_global(
    registry: &pw::registry::RegistryRc,
    global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    graph: &Rc<RefCell<GraphState>>,
    bound_proxies: &Rc<RefCell<BoundProxyRegistry>>,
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
                    let listener = metadata
                        .add_listener_local()
                        .property(move |subject, key, _type, value| {
                            graph_meta
                                .borrow_mut()
                                .default_metadata
                                .update(subject, key, value);
                            0
                        })
                        .register();
                    bound_proxies
                        .borrow_mut()
                        .set_metadata(BoundDefaultMetadata::new(global.id, metadata, listener));
                }
                Err(error) => {
                    warn!(%error, "failed to bind PipeWire default metadata during discovery");
                }
            }
        }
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
                debug!(%error, id = global.id, "failed to bind PipeWire client during discovery");
            }
        },
        pw::types::ObjectType::Node => match registry.bind::<pw::node::Node, _>(global) {
            Ok(node) => {
                let node_id = global.id;
                let graph_node = Rc::clone(graph);
                let listener = node
                    .add_listener_local()
                    .info(move |info| {
                        let props_changed =
                            info.change_mask().contains(pw::node::NodeChangeMask::PROPS);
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
                debug!(%error, id = global.id, "failed to bind PipeWire node during discovery");
            }
        },
        _ => {}
    }
}

fn discover_graph() -> Result<GraphState, ScreenAudioInventoryError> {
    let mainloop = pw::main_loop::MainLoopRc::new(None)
        .map_err(|error| ScreenAudioInventoryError::operation("main-loop creation", error))?;
    let context = pw::context::ContextRc::new(&mainloop, None)
        .map_err(|error| ScreenAudioInventoryError::operation("context creation", error))?;
    // Connect with standard client properties (never MEDIA_CATEGORY => "Manager").
    let core_props = pw::properties::properties! {
        *pw::keys::APP_NAME => "Tungstn",
        *pw::keys::APP_ID => "chat.tungstn",
    };
    let core = context
        .connect_rc(Some(core_props))
        .map_err(|error| ScreenAudioInventoryError::operation("PipeWire connection", error))?;
    let registry = core
        .get_registry_rc()
        .map_err(|error| ScreenAudioInventoryError::operation("registry creation", error))?;

    let graph = Rc::new(RefCell::new(GraphState::default()));
    let bound_proxies = Rc::new(RefCell::new(BoundProxyRegistry::default()));

    let registry_for_bind = registry.clone();
    let graph_for_add = Rc::clone(&graph);
    let proxies_for_add = Rc::clone(&bound_proxies);
    let graph_for_rm = Rc::clone(&graph);
    let proxies_for_rm = Rc::clone(&bound_proxies);
    let registry_listener = registry
        .add_listener_local()
        .global(move |global| {
            graph_for_add.borrow_mut().insert_global(global);
            bind_discovery_global(&registry_for_bind, global, &graph_for_add, &proxies_for_add);
        })
        .global_remove(move |id| {
            graph_for_rm.borrow_mut().remove_global(id);
            if proxies_for_rm.borrow_mut().remove_global(id) {
                graph_for_rm.borrow_mut().clear_default_sink_metadata();
            }
        })
        .register();

    let complete = Rc::new(Cell::new(false));
    let sync1 = core
        .sync(0)
        .map_err(|error| ScreenAudioInventoryError::operation("registry synchronization", error))?;
    let sync2 = Rc::new(Cell::new(None));
    let error_message = Rc::new(RefCell::new(None::<String>));

    let core_for_done = core.clone();
    let complete_for_done = Rc::clone(&complete);
    let sync2_for_done = Rc::clone(&sync2);
    let loop_for_done = mainloop.clone();

    let error_for_cb = Rc::clone(&error_message);
    let proxies_for_err = Rc::clone(&bound_proxies);
    let loop_for_err = mainloop.clone();

    let core_listener = core
        .add_listener_local()
        .done(move |id, sequence| {
            if id != pw::core::PW_ID_CORE {
                return;
            }
            if sequence == sync1 {
                // Always run a second sync barrier so every bound Client::info, Node::info, and
                // Metadata::property event finishes before evaluating preflight/inventory.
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
                    result, message, "non-fatal PipeWire bound proxy error during discovery"
                );
                return;
            }
            *error_for_cb.borrow_mut() = Some(format!("core error {result}: {message}"));
            loop_for_err.quit();
        })
        .register();

    while !complete.get() && error_message.borrow().is_none() {
        mainloop.run();
    }

    drop(core_listener);
    drop(registry_listener);
    bound_proxies.borrow_mut().clear();

    if let Some(message) = error_message.borrow_mut().take() {
        return Err(ScreenAudioInventoryError::PipeWire {
            operation: "registry synchronization",
            detail: message,
        });
    }

    let snapshot = graph.borrow().clone();
    Ok(snapshot)
}

fn mark_suggestion(entries: &mut [InventoryEntry]) {
    let best = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry.candidate.available())
        .max_by_key(|(_, entry)| entry.score);
    let Some((best_index, best_entry)) = best else {
        return;
    };
    if best_entry.score < SUGGESTION_THRESHOLD {
        return;
    }
    let tied = entries
        .iter()
        .filter(|entry| entry.candidate.available() && entry.score == best_entry.score)
        .count();
    if tied != 1 {
        return;
    }
    let reason = entries[best_index]
        .suggestion_reason
        .clone()
        .unwrap_or_else(|| "best matching application audio".into());
    entries[best_index].candidate = entries[best_index]
        .candidate
        .clone()
        .with_suggestion(reason);
}

fn opaque_source_id(
    generation: u64,
    target_object: &str,
) -> Result<ScreenAudioSourceId, ScreenAudioInventoryError> {
    let digest = Sha256::digest(format!("{generation}:{target_object}").as_bytes());
    let suffix = digest[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    ScreenAudioSourceId::new(format!("pw-{generation}-{suffix}")).map_err(Into::into)
}

#[derive(Debug, Error)]
pub enum ScreenAudioInventoryError {
    #[error("screen-audio inventory generation must be non-zero")]
    ZeroGeneration,
    #[error("screen-audio candidate contract failed: {0}")]
    Contract(#[from] tungstn_media::ScreenAudioContractError),
    #[error("PipeWire {operation} failed: {detail}")]
    PipeWire {
        operation: &'static str,
        detail: String,
    },
}

impl ScreenAudioInventoryError {
    fn operation(operation: &'static str, error: impl std::fmt::Display) -> Self {
        Self::PipeWire {
            operation,
            detail: error.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use pipewire::permissions::PermissionFlags;
    use tungstn_media::ScreenAudioSourceKind;

    use super::{PipeWireScreenAudioInventory, SYSTEM_AUDIO_LABEL};
    use crate::{
        graph::{
            ClientInfo, FactoryInfo, GraphState, NodeInfo, UNAVAILABLE_REMOTE_SERVER,
            UNAVAILABLE_RESTRICTED_PERMISSIONS, UNAVAILABLE_UNVERIFIED_PROCESS,
        },
        procfs::{
            ExeIdentity, ProcessIdentity, RootProcessIdentity, TungstnProcessTree,
            test_support::FakeProcfs,
        },
        target::TargetIdentity,
    };

    const UID: u32 = 1000;
    const EXE_ELECTRON: ExeIdentity = ExeIdentity { dev: 1, ino: 10 };
    const EXE_NODE: ExeIdentity = ExeIdentity { dev: 1, ino: 20 };
    const EXE_WORKER: ExeIdentity = ExeIdentity { dev: 1, ino: 30 };
    const EXE_APP: ExeIdentity = ExeIdentity { dev: 1, ino: 40 };

    fn fixture() -> (FakeProcfs, TungstnProcessTree, GraphState) {
        let mut procfs = FakeProcfs::default();
        procfs.insert(FakeProcfs::record(
            100,
            1,
            100,
            UID,
            Some(EXE_ELECTRON),
            Some("electron"),
        ));
        procfs.insert(FakeProcfs::record(
            110,
            100,
            110,
            UID,
            Some(EXE_NODE),
            Some("tungstn-node"),
        ));
        procfs.insert(FakeProcfs::record(
            120,
            110,
            120,
            UID,
            Some(EXE_WORKER),
            Some("tungstn-video-worker"),
        ));
        procfs.insert(FakeProcfs::record(
            200,
            1,
            200,
            UID,
            Some(EXE_APP),
            Some("game"),
        ));
        procfs.insert(FakeProcfs::record(
            201,
            1,
            201,
            UID,
            Some(EXE_APP),
            Some("firefox"),
        ));

        let tree = TungstnProcessTree {
            self_process: ProcessIdentity {
                pid: 120,
                start_ticks: 120,
            },
            self_uid: UID,
            owner: ProcessIdentity {
                pid: 110,
                start_ticks: 110,
            },
            root: Some(RootProcessIdentity {
                process: ProcessIdentity {
                    pid: 100,
                    start_ticks: 100,
                },
                exe_identity: EXE_ELECTRON,
            }),
            instance_id: Some("0123456789abcdef0123456789abcdef".to_owned()),
            host_is_flatpak: false,
        };

        let mut graph = GraphState::default();
        // Mirrors real PipeWire 1.6.11: link-factory is masked to R | M (0o410),
        // while Audio/Sink Node has R | W | X | M (0o710).
        graph.factories.insert(
            1,
            FactoryInfo {
                id: 1,
                name: "link-factory".to_owned(),
                type_name: Some("PipeWire:Interface:Link".to_owned()),
                permissions: (PermissionFlags::R | PermissionFlags::M).bits(),
            },
        );
        graph.nodes.insert(
            2,
            NodeInfo {
                id: 2,
                device_id: Some(10),
                node_name: Some("alsa_output.pci".to_owned()),
                node_description: Some("Built-in Speakers".to_owned()),
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );
        graph.default_metadata.update(
            0,
            Some("default.audio.sink"),
            Some(r#"{"name":"alsa_output.pci"}"#),
        );
        (procfs, tree, graph)
    }

    fn add_app(
        graph: &mut GraphState,
        client_id: u32,
        node_id: u32,
        pid: u32,
        name: &str,
        role: &str,
    ) {
        graph.clients.insert(
            client_id,
            ClientInfo {
                id: client_id,
                sec_pid: Some(pid),
                application_name: Some(name.to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            node_id,
            NodeInfo {
                id: node_id,
                client_id: Some(client_id),
                object_serial: Some((u64::from(node_id) + 1_000).to_string()),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some(name.to_owned()),
                media_role: Some(role.to_owned()),
                ..NodeInfo::default()
            },
        );
    }

    #[test]
    fn system_output_is_index_zero_with_invariant_label_and_game_stream_is_suggested() {
        let (procfs, tree, mut graph) = fixture();
        add_app(&mut graph, 10, 11, 200, "Game", "Game");
        add_app(&mut graph, 20, 21, 201, "Browser", "Music");

        let inventory = PipeWireScreenAudioInventory::from_graph_snapshot(
            7,
            &graph,
            Some(&tree),
            false,
            None,
            &procfs,
        )
        .expect("valid inventory");

        assert_eq!(inventory.candidates().len(), 3);
        let sys = &inventory.candidates()[0];
        assert_eq!(sys.id().as_str(), "pw-7-system");
        assert_eq!(sys.kind(), ScreenAudioSourceKind::SystemOutput);
        assert_eq!(sys.label(), SYSTEM_AUDIO_LABEL);
        assert_eq!(
            sys.detail(),
            Some("All system playback (default: Built-in Speakers); excludes Tungstn audio.")
        );
        assert!(sys.available());
        assert!(!sys.suggested());

        let resolved_sys = inventory.resolve(sys.id()).expect("system target");
        assert!(matches!(
            resolved_sys.identity(),
            TargetIdentity::System { .. }
        ));

        assert!(inventory.candidates()[1].suggested());
        assert_eq!(inventory.candidates()[1].label(), "Game");
        assert!(!inventory.candidates()[2].suggested());
        assert_eq!(inventory.candidates()[2].label(), "Browser");
    }

    #[test]
    fn tied_app_candidates_are_not_preselected() {
        let (procfs, tree, mut graph) = fixture();
        add_app(&mut graph, 10, 11, 200, "Game A", "Game");
        add_app(&mut graph, 20, 21, 201, "Game B", "Game");

        let inventory = PipeWireScreenAudioInventory::from_graph_snapshot(
            8,
            &graph,
            Some(&tree),
            false,
            None,
            &procfs,
        )
        .expect("valid inventory");

        assert!(
            inventory
                .candidates()
                .iter()
                .all(|candidate| !candidate.suggested())
        );
    }

    #[test]
    fn excludes_tungstn_and_dsp_filter_chain_streams_from_applications_dropdown() {
        let (procfs, tree, mut graph) = fixture();
        add_app(&mut graph, 10, 11, 110, "WebRTC", "Communication");
        graph.nodes.insert(
            30,
            NodeInfo {
                id: 30,
                node_name: Some("eq_sink".to_owned()),
                node_virtual: Some(true),
                node_link_group: Some("eq-group".to_owned()),
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );
        add_app(&mut graph, 31, 32, 200, "EQ Chain", "DSP");
        graph.nodes.get_mut(&32).expect("eq").node_link_group = Some("eq-group".to_owned());
        add_app(&mut graph, 40, 41, 201, "Browser", "Music");

        let inventory = PipeWireScreenAudioInventory::from_graph_snapshot(
            9,
            &graph,
            Some(&tree),
            false,
            None,
            &procfs,
        )
        .expect("valid inventory");

        assert_eq!(inventory.candidates().len(), 2);
        assert_eq!(
            inventory.candidates()[0].kind(),
            ScreenAudioSourceKind::SystemOutput
        );
        assert_eq!(inventory.candidates()[1].label(), "Browser");
    }

    #[test]
    fn preflight_failures_mark_system_output_unavailable_with_exact_reasons() {
        let (procfs, tree, mut graph) = fixture();

        // Restricted PipeWire permissions (Perm.RX on nodes, R only on factory).
        graph.factories.get_mut(&1).expect("factory").permissions = PermissionFlags::R.bits();
        graph.nodes.get_mut(&2).expect("sink").permissions =
            (PermissionFlags::R | PermissionFlags::X).bits();
        let inv_perm = PipeWireScreenAudioInventory::from_graph_snapshot(
            1,
            &graph,
            Some(&tree),
            false,
            None,
            &procfs,
        )
        .expect("inventory");
        assert!(!inv_perm.candidates()[0].available());
        assert_eq!(
            inv_perm.candidates()[0].unavailable_reason(),
            Some(UNAVAILABLE_RESTRICTED_PERMISSIONS)
        );
        assert!(inv_perm.resolve(inv_perm.candidates()[0].id()).is_none());

        // Restore unrestricted permissions, but run inside Flatpak (`is_flatpak == true`) ->
        // MUST still fail closed!
        graph.factories.get_mut(&1).expect("factory").permissions =
            (PermissionFlags::R | PermissionFlags::M).bits();
        graph.nodes.get_mut(&2).expect("sink").permissions =
            (PermissionFlags::R | PermissionFlags::W | PermissionFlags::X | PermissionFlags::M)
                .bits();
        let inv_flatpak = PipeWireScreenAudioInventory::from_graph_snapshot(
            4,
            &graph,
            Some(&tree),
            true,
            None,
            &procfs,
        )
        .expect("inventory");
        assert!(!inv_flatpak.candidates()[0].available());
        assert_eq!(
            inv_flatpak.candidates()[0].unavailable_reason(),
            Some(UNAVAILABLE_RESTRICTED_PERMISSIONS)
        );

        // Unverified process tree.
        let inv_proc = PipeWireScreenAudioInventory::from_graph_snapshot(
            2, &graph, None, false, None, &procfs,
        )
        .expect("inventory");
        assert!(!inv_proc.candidates()[0].available());
        assert_eq!(
            inv_proc.candidates()[0].unavailable_reason(),
            Some(UNAVAILABLE_UNVERIFIED_PROCESS)
        );

        // Remote PULSE_SERVER.
        let inv_remote = PipeWireScreenAudioInventory::from_graph_snapshot(
            3,
            &graph,
            Some(&tree),
            false,
            Some("tcp:10.0.0.5:4713"),
            &procfs,
        )
        .expect("inventory");
        assert!(!inv_remote.candidates()[0].available());
        assert_eq!(
            inv_remote.candidates()[0].unavailable_reason(),
            Some(UNAVAILABLE_REMOTE_SERVER)
        );
    }

    #[test]
    #[ignore = "requires a running PipeWire user session"]
    fn live_discovery_can_repeat_in_one_process() {
        for generation in 1..=8 {
            PipeWireScreenAudioInventory::discover(generation).expect("discover PipeWire nodes");
        }
    }
}

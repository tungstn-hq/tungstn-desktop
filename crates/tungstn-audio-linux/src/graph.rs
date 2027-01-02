//! PipeWire graph tracking, bound proxy registry, preflight checks, 3-layer + Flatpak
//! self-exclusion, `DerivedFromSink` taint analysis, sink-rooted upstream BFS planner,
//! and 8-channel slot mapping.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    path::Path,
};

use pipewire::{self as pw, permissions::PermissionFlags, proxy::ProxyT};
use serde::Deserialize;

use crate::{
    mix::SurroundDownmixMode,
    procfs::{
        ProcessIdentity, ProcessMatchOutcome, ProcfsReader, TungstnProcessTree,
        classify_candidate_pid, is_remote_pulse_server,
    },
};

/// Canonical PipeWire permission bit `PW_PERM_L` (link permission, PipeWire >= 0.3.77).
pub(crate) const PW_PERM_L_BIT: u32 = 0o020;

/// Default unrestricted permissions used by synthetic pure-Rust graph fixtures (`R | W | X | M`).
pub(crate) const DEFAULT_UNRESTRICTED_PERMISSIONS: u32 = PermissionFlags::R.bits()
    | PermissionFlags::W.bits()
    | PermissionFlags::X.bits()
    | PermissionFlags::M.bits();

/// User-facing unavailable reason when PipeWire restricts link creation (e.g. sandboxed Flatpak).
pub(crate) const UNAVAILABLE_RESTRICTED_PERMISSIONS: &str = "System audio capture is unavailable because PipeWire permissions restrict audio routing (for example, inside a sandboxed Flatpak).";

/// User-facing unavailable reason when Tungstn's own process tree cannot be verified.
pub(crate) const UNAVAILABLE_UNVERIFIED_PROCESS: &str = "System audio capture is disabled because Tungstn could not verify its own audio processes for echo exclusion.";

/// User-facing unavailable reason when audio is routed over a remote TCP server.
pub(crate) const UNAVAILABLE_REMOTE_SERVER: &str = "System audio capture requires a local PipeWire audio server so Tungstn playback can be excluded safely.";

/// Canonical `metadata.name` for PipeWire's default audio sink routing metadata.
pub(crate) const DEFAULT_METADATA_NAME: &str = "default";
const DEFAULT_AUDIO_SINK_KEY: &str = "default.audio.sink";
const DEFAULT_CONFIGURED_AUDIO_SINK_KEY: &str = "default.configured.audio.sink";
const PORTAL_APP_ID_KEY: &str = "pipewire.access.portal.app_id";
const TUNGSTN_INSTANCE_ID_KEY: &str = "tungstn.instance_id";
const LINK_FACTORY_NAME: &str = "link-factory";
const LINK_FACTORY_TYPE: &str = "PipeWire:Interface:Link";
const MAX_BFS_DEPTH: usize = 16;
const RETIRED_PROXY_RING_CAPACITY: usize = 256;

/// Bounded FIFO ring of recently-dropped client-local PipeWire proxy IDs so late in-flight
/// `core.error` notifications on dropped proxies are discriminated cleanly.
#[derive(Clone, Debug)]
pub(crate) struct RetiredProxyIds {
    queue: VecDeque<u32>,
    set: HashSet<u32>,
    capacity: usize,
}

impl Default for RetiredProxyIds {
    fn default() -> Self {
        Self::new(RETIRED_PROXY_RING_CAPACITY)
    }
}

impl RetiredProxyIds {
    pub(crate) fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            queue: VecDeque::with_capacity(cap),
            set: HashSet::with_capacity(cap),
            capacity: cap,
        }
    }

    pub(crate) fn push(&mut self, proxy_id: u32) {
        if !self.set.insert(proxy_id) {
            return;
        }
        self.queue.push_back(proxy_id);
        while self.queue.len() > self.capacity {
            if let Some(evicted) = self.queue.pop_front() {
                self.set.remove(&evicted);
            }
        }
    }

    pub(crate) fn contains(&self, proxy_id: u32) -> bool {
        self.set.contains(&proxy_id)
    }
}

/// Owned PipeWire `default` `Metadata` binding keeping listener drop order strictly before proxy.
pub(crate) struct BoundDefaultMetadata {
    pub global_id: u32,
    pub proxy_id: u32,
    listener: Option<pw::metadata::MetadataListener>,
    proxy: pw::metadata::Metadata,
}

impl BoundDefaultMetadata {
    pub(crate) fn new(
        global_id: u32,
        proxy: pw::metadata::Metadata,
        listener: pw::metadata::MetadataListener,
    ) -> Self {
        let proxy_id = proxy.upcast_ref().id();
        Self {
            global_id,
            proxy_id,
            listener: Some(listener),
            proxy,
        }
    }

    fn teardown(mut self) -> u32 {
        drop(self.listener.take());
        let id = self.proxy_id;
        drop(self.proxy);
        id
    }
}

/// Owned PipeWire `Client` binding keeping listener drop order strictly before proxy.
pub(crate) struct BoundClient {
    pub proxy_id: u32,
    listener: Option<pw::client::ClientListener>,
    proxy: pw::client::Client,
}

impl BoundClient {
    pub(crate) fn new(proxy: pw::client::Client, listener: pw::client::ClientListener) -> Self {
        let proxy_id = proxy.upcast_ref().id();
        Self {
            proxy_id,
            listener: Some(listener),
            proxy,
        }
    }

    fn teardown(mut self) -> u32 {
        drop(self.listener.take());
        let id = self.proxy_id;
        drop(self.proxy);
        id
    }
}

/// Owned PipeWire `Node` binding keeping listener drop order strictly before proxy.
pub(crate) struct BoundNode {
    pub proxy_id: u32,
    listener: Option<pw::node::NodeListener>,
    proxy: pw::node::Node,
}

impl BoundNode {
    pub(crate) fn new(proxy: pw::node::Node, listener: pw::node::NodeListener) -> Self {
        let proxy_id = proxy.upcast_ref().id();
        Self {
            proxy_id,
            listener: Some(listener),
            proxy,
        }
    }

    fn teardown(mut self) -> u32 {
        drop(self.listener.take());
        let id = self.proxy_id;
        drop(self.proxy);
        id
    }
}

/// Tracks all bound PipeWire `Metadata`, `Client`, and `Node` proxies alongside active and
/// recently-retired client-local proxy IDs for non-fatal error discrimination.
#[derive(Default)]
pub(crate) struct BoundProxyRegistry {
    metadata: Option<BoundDefaultMetadata>,
    clients: HashMap<u32, BoundClient>,
    nodes: HashMap<u32, BoundNode>,
    active_proxy_ids: HashSet<u32>,
    retired_proxy_ids: RetiredProxyIds,
}

impl BoundProxyRegistry {
    pub(crate) fn has_metadata(&self) -> bool {
        self.metadata.is_some()
    }

    pub(crate) fn set_metadata(&mut self, bound: BoundDefaultMetadata) {
        if let Some(old) = self.metadata.take() {
            let old_id = old.teardown();
            self.active_proxy_ids.remove(&old_id);
            self.retired_proxy_ids.push(old_id);
        }
        self.active_proxy_ids.insert(bound.proxy_id);
        self.metadata = Some(bound);
    }

    pub(crate) fn insert_client(&mut self, global_id: u32, bound: BoundClient) {
        if let Some(old) = self.clients.insert(global_id, bound) {
            let old_id = old.teardown();
            self.active_proxy_ids.remove(&old_id);
            self.retired_proxy_ids.push(old_id);
        }
        if let Some(inserted) = self.clients.get(&global_id) {
            self.active_proxy_ids.insert(inserted.proxy_id);
        }
    }

    pub(crate) fn insert_node(&mut self, global_id: u32, bound: BoundNode) {
        if let Some(old) = self.nodes.insert(global_id, bound) {
            let old_id = old.teardown();
            self.active_proxy_ids.remove(&old_id);
            self.retired_proxy_ids.push(old_id);
        }
        if let Some(inserted) = self.nodes.get(&global_id) {
            self.active_proxy_ids.insert(inserted.proxy_id);
        }
    }

    /// Remove and drop any bound proxy matching `global_id`.
    /// Returns `true` iff the removed global was the bound `default` `Metadata`.
    pub(crate) fn remove_global(&mut self, global_id: u32) -> bool {
        let mut removed_metadata = false;
        if self
            .metadata
            .as_ref()
            .is_some_and(|meta| meta.global_id == global_id)
            && let Some(meta) = self.metadata.take()
        {
            let proxy_id = meta.teardown();
            self.active_proxy_ids.remove(&proxy_id);
            self.retired_proxy_ids.push(proxy_id);
            removed_metadata = true;
        }
        if let Some(client) = self.clients.remove(&global_id) {
            let proxy_id = client.teardown();
            self.active_proxy_ids.remove(&proxy_id);
            self.retired_proxy_ids.push(proxy_id);
        }
        if let Some(node) = self.nodes.remove(&global_id) {
            let proxy_id = node.teardown();
            self.active_proxy_ids.remove(&proxy_id);
            self.retired_proxy_ids.push(proxy_id);
        }
        removed_metadata
    }

    /// Returns `true` if `proxy_id` belongs to an active or recently-dropped bound `Client`,
    /// `Node`, or `Metadata` proxy whose transient error (e.g. `-ENOENT`) is non-fatal.
    pub(crate) fn is_nonfatal_proxy_error(&self, proxy_id: u32) -> bool {
        self.active_proxy_ids.contains(&proxy_id) || self.retired_proxy_ids.contains(proxy_id)
    }

    /// Deterministically drop all bound listeners and proxies before `registry`/`core`/`mainloop`.
    pub(crate) fn clear(&mut self) {
        if let Some(meta) = self.metadata.take() {
            let proxy_id = meta.teardown();
            self.active_proxy_ids.remove(&proxy_id);
            self.retired_proxy_ids.push(proxy_id);
        }
        for (_, node) in self.nodes.drain() {
            let proxy_id = node.teardown();
            self.active_proxy_ids.remove(&proxy_id);
            self.retired_proxy_ids.push(proxy_id);
        }
        for (_, client) in self.clients.drain() {
            let proxy_id = client.teardown();
            self.active_proxy_ids.remove(&proxy_id);
            self.retired_proxy_ids.push(proxy_id);
        }
    }
}

/// Fixed 8-channel slot layout negotiated on the Linux `SystemOutput` capture stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(usize)]
pub(crate) enum CaptureSlot {
    Fl = 0,
    Fr = 1,
    Fc = 2,
    Lfe = 3,
    Rl = 4,
    Rr = 5,
    Sl = 6,
    Sr = 7,
}

impl CaptureSlot {
    pub(crate) const ALL: [Self; 8] = [
        Self::Fl,
        Self::Fr,
        Self::Fc,
        Self::Lfe,
        Self::Rl,
        Self::Rr,
        Self::Sl,
        Self::Sr,
    ];

    pub(crate) const fn index(self) -> usize {
        self as usize
    }

    pub(crate) fn from_exact_slot_channel(channel: &str) -> Option<Self> {
        match channel.trim().to_ascii_uppercase().as_str() {
            "FL" => Some(Self::Fl),
            "FR" => Some(Self::Fr),
            "FC" => Some(Self::Fc),
            "LFE" => Some(Self::Lfe),
            "RL" => Some(Self::Rl),
            "RR" => Some(Self::Rr),
            "SL" => Some(Self::Sl),
            "SR" => Some(Self::Sr),
            _ => None,
        }
    }

    pub(crate) fn from_index(index: usize) -> Option<Self> {
        Self::ALL.get(index).copied()
    }
}

/// PipeWire port direction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum PortDirection {
    Input,
    Output,
    #[default]
    Other,
}

/// Tracked PipeWire factory global.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct FactoryInfo {
    pub id: u32,
    pub name: String,
    pub type_name: Option<String>,
    pub permissions: u32,
}

/// Tracked PipeWire client global enriched with bound `Client::info` properties.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ClientInfo {
    pub id: u32,
    pub permissions: u32,
    pub info_received: bool,
    pub application_name: Option<String>,
    pub application_id: Option<String>,
    pub process_binary: Option<String>,
    pub process_id: Option<u32>,
    pub sec_pid: Option<u32>,
    pub sec_uid: Option<u32>,
    pub client_api: Option<String>,
    pub protocol: Option<String>,
    pub access: Option<String>,
    pub portal_app_id: Option<String>,
    pub tungstn_instance_id: Option<String>,
}

impl Default for ClientInfo {
    fn default() -> Self {
        Self {
            id: 0,
            permissions: DEFAULT_UNRESTRICTED_PERMISSIONS,
            info_received: true,
            application_name: None,
            application_id: None,
            process_binary: None,
            process_id: None,
            sec_pid: None,
            sec_uid: None,
            client_api: None,
            protocol: None,
            access: None,
            portal_app_id: None,
            tungstn_instance_id: None,
        }
    }
}

impl ClientInfo {
    fn from_global(global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>) -> Self {
        let mut info = Self {
            id: global.id,
            permissions: global.permissions.bits(),
            info_received: false,
            ..Self::default()
        };
        if let Some(dict) = global.props {
            info.apply_props_dict(dict, false);
        }
        info
    }

    /// Merge properties delivered by `pw::client::Client::info` and mark this client ready.
    ///
    /// Only updates property fields when `props_changed` is true (`PW_CLIENT_CHANGE_MASK_PROPS`)
    /// and the dictionary is non-empty, because PipeWire emits empty `spa_dict`s on non-PROPS
    /// info updates.
    pub(crate) fn merge_info_props(
        &mut self,
        props: Option<&libspa::utils::dict::DictRef>,
        props_changed: bool,
    ) {
        self.info_received = true;
        if props_changed
            && let Some(dict) = props
            && !dict.is_empty()
        {
            self.apply_props_dict(dict, true);
        }
    }

    fn apply_props_dict(&mut self, dict: &libspa::utils::dict::DictRef, replace_existing: bool) {
        let merge_str = |slot: &mut Option<String>, key: &str| {
            let next = dict_str(dict, key);
            if replace_existing || next.is_some() {
                *slot = next;
            }
        };
        merge_str(&mut self.application_name, *pw::keys::APP_NAME);
        merge_str(&mut self.application_id, *pw::keys::APP_ID);
        merge_str(&mut self.process_binary, *pw::keys::APP_PROCESS_BINARY);
        merge_str(&mut self.client_api, *pw::keys::CLIENT_API);
        merge_str(&mut self.protocol, *pw::keys::PROTOCOL);
        merge_str(&mut self.portal_app_id, PORTAL_APP_ID_KEY);
        merge_str(&mut self.tungstn_instance_id, TUNGSTN_INSTANCE_ID_KEY);

        let next_access =
            dict_str(dict, *pw::keys::ACCESS).or_else(|| dict_str(dict, *pw::keys::CLIENT_ACCESS));
        if replace_existing || next_access.is_some() {
            self.access = next_access;
        }
        let next_pid = dict_u32(dict, *pw::keys::APP_PROCESS_ID);
        if replace_existing || next_pid.is_some() {
            self.process_id = next_pid;
        }
        if let Some(sec_pid) = dict_u32(dict, *pw::keys::SEC_PID) {
            self.sec_pid = Some(sec_pid);
        }
        if let Some(sec_uid) = dict_u32(dict, *pw::keys::SEC_UID) {
            self.sec_uid = Some(sec_uid);
        }
    }
}

/// Tracked PipeWire node global enriched with bound `Node::info` properties.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NodeInfo {
    pub id: u32,
    pub permissions: u32,
    pub info_received: bool,
    pub client_id: Option<u32>,
    pub device_id: Option<u32>,
    pub object_serial: Option<String>,
    pub node_name: Option<String>,
    pub node_description: Option<String>,
    pub node_nick: Option<String>,
    pub node_virtual: Option<bool>,
    pub node_link_group: Option<String>,
    pub media_class: Option<String>,
    pub media_name: Option<String>,
    pub media_title: Option<String>,
    pub media_role: Option<String>,
    pub application_name: Option<String>,
    pub application_id: Option<String>,
    pub process_binary: Option<String>,
    pub application_process_id: Option<String>,
    pub client_api: Option<String>,
    pub stream_capture_sink: Option<bool>,
    pub tungstn_instance_id: Option<String>,
}

impl Default for NodeInfo {
    fn default() -> Self {
        Self {
            id: 0,
            permissions: DEFAULT_UNRESTRICTED_PERMISSIONS,
            info_received: true,
            client_id: None,
            device_id: None,
            object_serial: None,
            node_name: None,
            node_description: None,
            node_nick: None,
            node_virtual: None,
            node_link_group: None,
            media_class: None,
            media_name: None,
            media_title: None,
            media_role: None,
            application_name: None,
            application_id: None,
            process_binary: None,
            application_process_id: None,
            client_api: None,
            stream_capture_sink: None,
            tungstn_instance_id: None,
        }
    }
}

impl NodeInfo {
    fn from_global(global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>) -> Self {
        let mut info = Self {
            id: global.id,
            permissions: global.permissions.bits(),
            info_received: false,
            ..Self::default()
        };
        if let Some(dict) = global.props {
            info.apply_props_dict(dict, false);
        }
        info
    }

    /// Merge properties delivered by `pw::node::Node::info` and mark this node ready.
    ///
    /// Only updates property fields when `props_changed` is true (`PW_NODE_CHANGE_MASK_PROPS`)
    /// and the dictionary is non-empty, because PipeWire emits empty `spa_dict`s on `STATE`/
    /// `PARAMS`/`PORTS`-only `Node::info` updates.
    pub(crate) fn merge_info_props(
        &mut self,
        props: Option<&libspa::utils::dict::DictRef>,
        props_changed: bool,
    ) {
        self.info_received = true;
        if props_changed
            && let Some(dict) = props
            && !dict.is_empty()
        {
            self.apply_props_dict(dict, true);
        }
    }

    fn apply_props_dict(&mut self, dict: &libspa::utils::dict::DictRef, replace_existing: bool) {
        let merge_str = |slot: &mut Option<String>, key: &str| {
            let next = dict_str(dict, key);
            if replace_existing || next.is_some() {
                *slot = next;
            }
        };
        let merge_u32 = |slot: &mut Option<u32>, key: &str| {
            let next = dict_u32(dict, key);
            if replace_existing || next.is_some() {
                *slot = next;
            }
        };
        let merge_bool = |slot: &mut Option<bool>, key: &str| {
            let next = dict_bool(dict, key);
            if replace_existing || next.is_some() {
                *slot = next;
            }
        };

        merge_u32(&mut self.client_id, *pw::keys::CLIENT_ID);
        merge_u32(&mut self.device_id, *pw::keys::DEVICE_ID);
        merge_str(&mut self.object_serial, *pw::keys::OBJECT_SERIAL);
        merge_str(&mut self.node_name, *pw::keys::NODE_NAME);
        merge_str(&mut self.node_description, *pw::keys::NODE_DESCRIPTION);
        merge_str(&mut self.node_nick, *pw::keys::NODE_NICK);
        merge_bool(&mut self.node_virtual, *pw::keys::NODE_VIRTUAL);
        merge_str(&mut self.node_link_group, *pw::keys::NODE_LINK_GROUP);
        merge_str(&mut self.media_class, *pw::keys::MEDIA_CLASS);
        merge_str(&mut self.media_name, *pw::keys::MEDIA_NAME);
        merge_str(&mut self.media_title, *pw::keys::MEDIA_TITLE);
        merge_str(&mut self.media_role, *pw::keys::MEDIA_ROLE);
        merge_str(&mut self.application_name, *pw::keys::APP_NAME);
        merge_str(&mut self.application_id, *pw::keys::APP_ID);
        merge_str(&mut self.process_binary, *pw::keys::APP_PROCESS_BINARY);
        merge_str(&mut self.application_process_id, *pw::keys::APP_PROCESS_ID);
        merge_str(&mut self.client_api, *pw::keys::CLIENT_API);
        merge_bool(
            &mut self.stream_capture_sink,
            *pw::keys::STREAM_CAPTURE_SINK,
        );
        merge_str(&mut self.tungstn_instance_id, TUNGSTN_INSTANCE_ID_KEY);
    }

    pub(crate) fn target_object(&self) -> Option<String> {
        self.object_serial
            .clone()
            .or_else(|| self.node_name.clone())
            .or_else(|| (self.id != pw::constants::ID_ANY).then(|| self.id.to_string()))
    }

    pub(crate) fn label(&self) -> String {
        first_nonempty([
            self.application_name.as_deref(),
            self.media_title.as_deref(),
            self.node_description.as_deref(),
            self.node_nick.as_deref(),
            self.media_name.as_deref(),
            self.node_name.as_deref(),
        ])
        .unwrap_or("Audio source")
        .to_owned()
    }

    pub(crate) fn sink_display_label(&self) -> Option<String> {
        first_nonempty([
            self.node_description.as_deref(),
            self.node_nick.as_deref(),
            self.node_name.as_deref(),
        ])
        .map(str::to_owned)
    }

    pub(crate) fn detail(&self) -> Option<String> {
        let label = self.label();
        first_nonempty([
            self.media_title.as_deref(),
            self.media_name.as_deref(),
            self.node_description.as_deref(),
            self.node_name.as_deref(),
        ])
        .filter(|value| *value != label)
        .map(str::to_owned)
    }

    pub(crate) fn matches_target_object(&self, target_object: &str) -> bool {
        self.object_serial.as_deref() == Some(target_object)
            || self.node_name.as_deref() == Some(target_object)
            || self.id.to_string() == target_object
    }
}

/// Tracked PipeWire port global.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PortInfo {
    pub id: u32,
    pub permissions: u32,
    pub node_id: u32,
    pub port_index: u32,
    pub direction: PortDirection,
    pub audio_channel: Option<String>,
    pub port_name: Option<String>,
    pub format_dsp: Option<String>,
    pub is_monitor: bool,
    pub is_control: bool,
}

impl Default for PortInfo {
    fn default() -> Self {
        Self {
            id: 0,
            permissions: DEFAULT_UNRESTRICTED_PERMISSIONS,
            node_id: 0,
            port_index: 0,
            direction: PortDirection::Other,
            audio_channel: None,
            port_name: None,
            format_dsp: None,
            is_monitor: false,
            is_control: false,
        }
    }
}

/// Tracked PipeWire link global.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct LinkInfo {
    pub id: u32,
    pub output_node: u32,
    pub output_port: u32,
    pub input_node: u32,
    pub input_port: u32,
}

/// Values parsed from PipeWire's `default` `Metadata` global (`subject == 0`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DefaultMetadata {
    pub default_audio_sink: Option<String>,
    pub default_configured_audio_sink: Option<String>,
}

impl DefaultMetadata {
    pub(crate) fn clear(&mut self) {
        self.default_audio_sink = None;
        self.default_configured_audio_sink = None;
    }

    pub(crate) fn update(&mut self, subject: u32, key: Option<&str>, value: Option<&str>) {
        if subject != 0 {
            return;
        }
        match key {
            None => self.clear(),
            Some(DEFAULT_AUDIO_SINK_KEY) => {
                self.default_audio_sink = value.and_then(parse_metadata_sink_name);
            }
            Some(DEFAULT_CONFIGURED_AUDIO_SINK_KEY) => {
                self.default_configured_audio_sink = value.and_then(parse_metadata_sink_name);
            }
            Some(_) => {}
        }
    }

    pub(crate) fn effective_sink_name(&self) -> Option<&str> {
        self.default_audio_sink
            .as_deref()
            .filter(|name| !name.is_empty())
            .or_else(|| {
                self.default_configured_audio_sink
                    .as_deref()
                    .filter(|name| !name.is_empty())
            })
    }
}

#[derive(Deserialize)]
struct MetadataSinkJson {
    name: String,
}

pub(crate) fn parse_metadata_sink_name(raw: &str) -> Option<String> {
    let parsed: MetadataSinkJson = serde_json::from_str(raw).ok()?;
    let trimmed = parsed.name.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Complete tracked snapshot of relevant PipeWire registry objects.
#[derive(Clone, Debug, Default)]
pub(crate) struct GraphState {
    pub factories: BTreeMap<u32, FactoryInfo>,
    pub clients: BTreeMap<u32, ClientInfo>,
    pub nodes: BTreeMap<u32, NodeInfo>,
    pub ports: BTreeMap<u32, PortInfo>,
    pub links: BTreeMap<u32, LinkInfo>,
    pub default_metadata: DefaultMetadata,
}

impl GraphState {
    pub(crate) fn insert_global(
        &mut self,
        global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    ) -> bool {
        match global.type_ {
            pw::types::ObjectType::Factory => {
                if let Some(info) = FactoryInfo::from_global(global) {
                    self.factories.insert(info.id, info);
                    return true;
                }
            }
            pw::types::ObjectType::Client => {
                let info = ClientInfo::from_global(global);
                self.clients.insert(info.id, info);
                return true;
            }
            pw::types::ObjectType::Node => {
                let info = NodeInfo::from_global(global);
                self.nodes.insert(info.id, info);
                return true;
            }
            pw::types::ObjectType::Port => {
                if let Some(info) = PortInfo::from_global(global) {
                    self.ports.insert(info.id, info);
                    return true;
                }
            }
            pw::types::ObjectType::Link => {
                if let Some(info) = LinkInfo::from_global(global) {
                    self.links.insert(info.id, info);
                    return true;
                }
            }
            _ => {}
        }
        false
    }

    pub(crate) fn remove_global(&mut self, id: u32) -> bool {
        self.factories.remove(&id).is_some()
            || self.clients.remove(&id).is_some()
            || self.nodes.remove(&id).is_some()
            || self.ports.remove(&id).is_some()
            || self.links.remove(&id).is_some()
    }

    pub(crate) fn merge_client_info(
        &mut self,
        client_id: u32,
        props: Option<&libspa::utils::dict::DictRef>,
        props_changed: bool,
    ) -> bool {
        let Some(client) = self.clients.get_mut(&client_id) else {
            return false;
        };
        let was_pending = !client.info_received;
        client.merge_info_props(props, props_changed);
        was_pending || props_changed
    }

    pub(crate) fn merge_node_info(
        &mut self,
        node_id: u32,
        props: Option<&libspa::utils::dict::DictRef>,
        props_changed: bool,
    ) -> bool {
        let Some(node) = self.nodes.get_mut(&node_id) else {
            return false;
        };
        let was_pending = !node.info_received;
        node.merge_info_props(props, props_changed);
        was_pending || props_changed
    }

    pub(crate) fn clear_default_sink_metadata(&mut self) {
        self.default_metadata.clear();
    }

    pub(crate) fn port_ids_for_node(&self, node_id: u32) -> Vec<u32> {
        self.ports
            .values()
            .filter(|port| port.node_id == node_id)
            .map(|port| port.id)
            .collect()
    }

    pub(crate) fn find_link_factory(&self) -> Option<&FactoryInfo> {
        self.factories
            .values()
            .find(|factory| factory.name == LINK_FACTORY_NAME)
            .or_else(|| {
                self.factories
                    .values()
                    .find(|factory| factory.type_name.as_deref() == Some(LINK_FACTORY_TYPE))
            })
    }

    pub(crate) fn default_sink_node(&self) -> Option<&NodeInfo> {
        let name = self.default_metadata.effective_sink_name()?;
        self.nodes
            .values()
            .find(|node| node.node_name.as_deref() == Some(name) && is_audio_sink_or_duplex(node))
    }

    pub(crate) fn default_sink_label(&self) -> Option<String> {
        self.default_sink_node()
            .and_then(NodeInfo::sink_display_label)
    }

    /// Resolve all 8 input port global IDs (`[FL, FR, FC, LFE, RL, RR, SL, SR]`) of our capture node.
    pub(crate) fn find_node_input_slot_ports(&self, node_id: u32) -> Option<[u32; 8]> {
        if node_id == pw::constants::ID_ANY {
            return None;
        }
        let mut slots = [None::<u32>; 8];
        for port in self.ports.values() {
            if port.node_id != node_id
                || port.direction != PortDirection::Input
                || port.is_monitor
                || port.is_control
            {
                continue;
            }
            let slot = port
                .audio_channel
                .as_deref()
                .and_then(CaptureSlot::from_exact_slot_channel)
                .or_else(|| CaptureSlot::from_index(port.port_index as usize));
            if let Some(slot) = slot {
                slots[slot.index()] = Some(port.id);
            }
        }
        Some([
            slots[0]?, slots[1]?, slots[2]?, slots[3]?, slots[4]?, slots[5]?, slots[6]?, slots[7]?,
        ])
    }
}

impl FactoryInfo {
    fn from_global(
        global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    ) -> Option<Self> {
        let name = prop(global, *pw::keys::FACTORY_NAME)?;
        Some(Self {
            id: global.id,
            name,
            type_name: prop(global, *pw::keys::FACTORY_TYPE_NAME),
            permissions: global.permissions.bits(),
        })
    }
}

impl PortInfo {
    fn from_global(
        global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    ) -> Option<Self> {
        let node_id = prop_u32(global, *pw::keys::NODE_ID)?;
        let direction = match prop(global, *pw::keys::PORT_DIRECTION).as_deref() {
            Some("in") => PortDirection::Input,
            Some("out") => PortDirection::Output,
            _ => PortDirection::Other,
        };
        Some(Self {
            id: global.id,
            permissions: global.permissions.bits(),
            node_id,
            port_index: prop_u32(global, *pw::keys::PORT_ID).unwrap_or(u32::MAX),
            direction,
            audio_channel: prop(global, *pw::keys::AUDIO_CHANNEL),
            port_name: prop(global, *pw::keys::PORT_NAME),
            format_dsp: prop(global, *pw::keys::FORMAT_DSP),
            is_monitor: prop_bool(global, *pw::keys::PORT_MONITOR).unwrap_or(false),
            is_control: prop_bool(global, *pw::keys::PORT_CONTROL).unwrap_or(false),
        })
    }
}

impl LinkInfo {
    fn from_global(
        global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    ) -> Option<Self> {
        Some(Self {
            id: global.id,
            output_node: prop_u32(global, *pw::keys::LINK_OUTPUT_NODE)?,
            output_port: prop_u32(global, *pw::keys::LINK_OUTPUT_PORT)?,
            input_node: prop_u32(global, *pw::keys::LINK_INPUT_NODE)?,
            input_port: prop_u32(global, *pw::keys::LINK_INPUT_PORT)?,
        })
    }
}

/// Successful preflight output carrying the discovered PipeWire link factory name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SystemCapturePreflightOk {
    pub link_factory_name: String,
}

/// Fail-closed preflight refusal reasons for Linux `SystemOutput` capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SystemCapturePreflightFailure {
    RestrictedPermissions,
    UnverifiedProcessTree,
    RemoteAudioServer,
}

impl SystemCapturePreflightFailure {
    pub(crate) const fn reason(self) -> &'static str {
        match self {
            Self::RestrictedPermissions => UNAVAILABLE_RESTRICTED_PERMISSIONS,
            Self::UnverifiedProcessTree => UNAVAILABLE_UNVERIFIED_PROCESS,
            Self::RemoteAudioServer => UNAVAILABLE_REMOTE_SERVER,
        }
    }
}

/// Check whether PipeWire permission bits include read (`PW_PERM_R`).
pub(crate) fn has_read_permission(permissions: u32) -> bool {
    PermissionFlags::from_bits_retain(permissions).contains(PermissionFlags::R)
}

/// Check whether PipeWire permission bits include write (`PW_PERM_W`) or link (`PW_PERM_L`).
pub(crate) fn has_write_or_link_permission(permissions: u32) -> bool {
    let flags = PermissionFlags::from_bits_retain(permissions);
    flags.contains(PermissionFlags::W) || (permissions & PW_PERM_L_BIT) != 0
}

fn has_factory_unrestricted_fallback_permission(permissions: u32) -> bool {
    let flags = PermissionFlags::from_bits_retain(permissions);
    flags.contains(PermissionFlags::R)
        && (flags.contains(PermissionFlags::M)
            || flags.contains(PermissionFlags::W)
            || (permissions & PW_PERM_L_BIT) != 0)
}

fn is_audio_graph_node(node: &NodeInfo) -> bool {
    node.media_class.as_deref().is_some_and(|class| {
        class.starts_with("Audio/")
            || class.starts_with("Stream/Output/Audio")
            || class.starts_with("Stream/Input/Audio")
    })
}

fn is_restricted_access_label(access: &str) -> bool {
    matches!(
        access.trim().to_ascii_lowercase().as_str(),
        "restricted" | "portal" | "flatpak"
    )
}

/// Evaluate all fail-closed preconditions for `SystemOutput` capture.
///
/// Runs identically in both `PipeWireScreenAudioInventory::discover()` and
/// `ScreenAudioCaptureSession::start()`.
pub(crate) fn evaluate_system_capture_preflight(
    graph: &GraphState,
    process_tree: Option<&TungstnProcessTree>,
    is_flatpak: bool,
    pulse_server: Option<&str>,
) -> Result<SystemCapturePreflightOk, SystemCapturePreflightFailure> {
    // Inside Flatpak, container `/proc` cannot safely verify host processes even if the
    // PipeWire socket was exposed via `--filesystem=xdg-run/pipewire-0`. Fail closed.
    if is_flatpak {
        return Err(SystemCapturePreflightFailure::RestrictedPermissions);
    }

    // 1. `link-factory` must exist and be readable (`PW_FACTORY_PERM_MASK` masks factory globals
    //    to `R | M` for Perm.ALL and `R` for Perm.RX — factories never carry `W`, `X`, or `L`).
    let Some(link_factory) = graph.find_link_factory() else {
        return Err(SystemCapturePreflightFailure::RestrictedPermissions);
    };
    if !has_read_permission(link_factory.permissions) {
        return Err(SystemCapturePreflightFailure::RestrictedPermissions);
    }

    // 2. Verify write/link permissions on real writable PipeWire globals (`Node` / `Port` / `Client`).
    //    On real PipeWire 1.6.11 + WirePlumber, `Port` globals are masked to `R | X | M` (`0o510`),
    //    so only gate on the audio branch when at least one `Audio/*` node exists — otherwise fall
    //    through to non-audio nodes (e.g. `Dummy-Driver` / `Midi-Bridge` at `0o710` vs `0o500`).
    let has_audio_nodes = graph.nodes.values().any(is_audio_graph_node);
    let permissions_allow_routing = if has_audio_nodes {
        graph
            .nodes
            .values()
            .filter(|node| is_audio_graph_node(node))
            .any(|node| has_write_or_link_permission(node.permissions))
            || graph.ports.values().any(|port| {
                graph
                    .nodes
                    .get(&port.node_id)
                    .is_some_and(is_audio_graph_node)
                    && has_write_or_link_permission(port.permissions)
            })
    } else if !graph.nodes.is_empty() {
        graph
            .nodes
            .values()
            .any(|node| has_write_or_link_permission(node.permissions))
    } else if !graph.clients.is_empty() {
        graph
            .clients
            .values()
            .any(|client| has_write_or_link_permission(client.permissions))
    } else {
        has_factory_unrestricted_fallback_permission(link_factory.permissions)
    };
    if !permissions_allow_routing {
        return Err(SystemCapturePreflightFailure::RestrictedPermissions);
    }

    // 3. Require verified process tree and reject explicit restricted/portal/flatpak own client.
    let Some(tree) = process_tree else {
        return Err(SystemCapturePreflightFailure::UnverifiedProcessTree);
    };
    let own_client_restricted = graph.clients.values().any(|client| {
        client.sec_pid == Some(tree.self_process.pid)
            && client
                .access
                .as_deref()
                .is_some_and(is_restricted_access_label)
            && !has_write_or_link_permission(client.permissions)
    });
    if own_client_restricted {
        return Err(SystemCapturePreflightFailure::RestrictedPermissions);
    }

    // 4. Require local PipeWire / PulseAudio server.
    if is_remote_pulse_server(pulse_server) {
        return Err(SystemCapturePreflightFailure::RemoteAudioServer);
    }

    Ok(SystemCapturePreflightOk {
        link_factory_name: link_factory.name.clone(),
    })
}

/// Why a PipeWire node was excluded from capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NodeExclusionReason {
    SelfNode,
    PendingInfo,
    InstanceTag,
    PackagedIdentity,
    ProcessTreeSelfOrOwner,
    ProcessTreeRoot,
    DerivedFromSink,
    VirtualOrDsp,
    UnverifiedProcess,
}

impl NodeExclusionReason {
    pub(crate) const fn is_tungstn_own_audio(self) -> bool {
        matches!(
            self,
            Self::SelfNode
                | Self::InstanceTag
                | Self::PackagedIdentity
                | Self::ProcessTreeSelfOrOwner
                | Self::ProcessTreeRoot
        )
    }
}

/// Result of evaluating a node against 3-layer Tungstn exclusion, taint deny-list, and `/proc`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NodeEligibility {
    Eligible,
    Excluded(NodeExclusionReason),
}

/// Computed `DerivedFromSink` taint sets preventing post-mix feedback loops.
#[derive(Clone, Debug, Default)]
pub(crate) struct SinkTaintState {
    pub tainted_nodes: BTreeSet<u32>,
    pub virtual_dsp_sinks: BTreeSet<u32>,
    pub sink_consuming_clients: BTreeSet<u32>,
    pub sink_consuming_pids: BTreeSet<ProcessIdentity>,
}

/// Identify whether `node` (or its owning client) is bridged through `pipewire-pulse`.
pub(crate) fn is_pulse_proxy_client(node: &NodeInfo, client: Option<&ClientInfo>) -> bool {
    node.client_api.as_deref() == Some("pipewire-pulse")
        || client.and_then(|c| c.client_api.as_deref()) == Some("pipewire-pulse")
        || client.and_then(|c| c.protocol.as_deref()) == Some("protocol-pulse")
        || client.and_then(|c| c.application_name.as_deref()) == Some("pipewire-pulse")
}

/// Compute transitive `DerivedFromSink` taint across links, `node.link-group`, non-proxy
/// clients, and verified PIDs.
pub(crate) fn compute_sink_taint(
    graph: &GraphState,
    expected_uid: u32,
    self_node_id: Option<u32>,
    reader: &impl ProcfsReader,
) -> SinkTaintState {
    let mut state = SinkTaintState::default();
    let mut worklist = VecDeque::new();
    let mut tainted_link_groups = BTreeSet::new();

    // Index all Audio/Sink link-groups and virtual DSP sinks.
    let mut sink_link_groups = BTreeSet::new();
    for node in graph.nodes.values() {
        if Some(node.id) == self_node_id {
            continue;
        }
        if is_audio_sink(node) {
            if let Some(group) = non_empty_str(node.node_link_group.as_deref()) {
                sink_link_groups.insert(group.to_owned());
            }
            if is_virtual_dsp_sink(node) {
                state.virtual_dsp_sinks.insert(node.id);
                record_sink_consumer_ownership(node, graph, expected_uid, reader, &mut state);
            }
        }
    }

    // Seed 1: stream.capture.sink == true, or sharing a link-group with an Audio/Sink, or
    // owned by the same non-proxy client / verified PID as a virtual DSP sink.
    for node in graph.nodes.values() {
        if Some(node.id) == self_node_id || is_audio_sink(node) {
            continue;
        }
        let shares_sink_group = non_empty_str(node.node_link_group.as_deref())
            .is_some_and(|group| sink_link_groups.contains(group));
        let shares_virtual_sink_owner = node_matches_sink_consumer(
            node,
            graph,
            expected_uid,
            reader,
            &state.sink_consuming_clients,
            &state.sink_consuming_pids,
        );
        if node.stream_capture_sink == Some(true) || shares_sink_group || shares_virtual_sink_owner
        {
            enqueue_tainted(node.id, &mut state.tainted_nodes, &mut worklist);
        }
    }

    // Seed 2: incoming link from an Audio/Sink or any port with `port.monitor == true`.
    for link in graph.links.values() {
        if Some(link.input_node) == self_node_id {
            continue;
        }
        if graph.nodes.get(&link.input_node).is_none_or(is_audio_sink) {
            continue;
        }
        let output_is_sink = graph
            .nodes
            .get(&link.output_node)
            .is_some_and(is_audio_sink);
        let output_port_is_monitor = graph
            .ports
            .get(&link.output_port)
            .is_some_and(|port| port.is_monitor);
        if output_is_sink || output_port_is_monitor {
            enqueue_tainted(link.input_node, &mut state.tainted_nodes, &mut worklist);
        }
    }

    // Propagate taint to a fixed point across outgoing links, shared link-groups, non-proxy
    // clients, and verified PIDs.
    while let Some(node_id) = worklist.pop_front() {
        let Some(node) = graph.nodes.get(&node_id) else {
            continue;
        };

        let newly_added_owner =
            record_sink_consumer_ownership(node, graph, expected_uid, reader, &mut state);
        if newly_added_owner {
            for candidate in graph.nodes.values() {
                if Some(candidate.id) == self_node_id || is_audio_sink(candidate) {
                    continue;
                }
                if node_matches_sink_consumer(
                    candidate,
                    graph,
                    expected_uid,
                    reader,
                    &state.sink_consuming_clients,
                    &state.sink_consuming_pids,
                ) {
                    enqueue_tainted(candidate.id, &mut state.tainted_nodes, &mut worklist);
                }
            }
        }

        if let Some(group) = non_empty_str(node.node_link_group.as_deref())
            && tainted_link_groups.insert(group.to_owned())
        {
            for candidate in graph.nodes.values() {
                if Some(candidate.id) == self_node_id || is_audio_sink(candidate) {
                    continue;
                }
                if non_empty_str(candidate.node_link_group.as_deref()) == Some(group) {
                    enqueue_tainted(candidate.id, &mut state.tainted_nodes, &mut worklist);
                }
            }
        }

        for link in graph.links.values() {
            if link.output_node != node_id || Some(link.input_node) == self_node_id {
                continue;
            }
            if graph
                .nodes
                .get(&link.input_node)
                .is_some_and(|target| !is_audio_sink(target))
            {
                enqueue_tainted(link.input_node, &mut state.tainted_nodes, &mut worklist);
            }
        }
    }

    state
}

fn enqueue_tainted(node_id: u32, tainted: &mut BTreeSet<u32>, worklist: &mut VecDeque<u32>) {
    if tainted.insert(node_id) {
        worklist.push_back(node_id);
    }
}

fn record_sink_consumer_ownership(
    node: &NodeInfo,
    graph: &GraphState,
    expected_uid: u32,
    reader: &impl ProcfsReader,
    state: &mut SinkTaintState,
) -> bool {
    let mut changed = false;
    let client = node.client_id.and_then(|cid| graph.clients.get(&cid));
    let is_proxy = is_pulse_proxy_client(node, client);
    if !is_proxy
        && let Some(cid) = node.client_id
        && state.sink_consuming_clients.insert(cid)
    {
        changed = true;
    }
    if let Some(identity) =
        resolve_node_verified_process_identity(node, client, expected_uid, reader)
        && state.sink_consuming_pids.insert(identity)
    {
        changed = true;
    }
    changed
}

fn node_matches_sink_consumer(
    node: &NodeInfo,
    graph: &GraphState,
    expected_uid: u32,
    reader: &impl ProcfsReader,
    consuming_clients: &BTreeSet<u32>,
    consuming_pids: &BTreeSet<ProcessIdentity>,
) -> bool {
    let client = node.client_id.and_then(|cid| graph.clients.get(&cid));
    let is_proxy = is_pulse_proxy_client(node, client);
    if !is_proxy
        && node
            .client_id
            .is_some_and(|cid| consuming_clients.contains(&cid))
    {
        return true;
    }
    if let Some(identity) =
        resolve_node_verified_process_identity(node, client, expected_uid, reader)
        && consuming_pids.contains(&identity)
    {
        return true;
    }
    false
}

fn pulse_app_pid(node: &NodeInfo, client: Option<&ClientInfo>) -> Option<u32> {
    match node.application_process_id.as_deref() {
        Some(raw) => raw.parse::<u32>().ok().filter(|&pid| pid > 0),
        None => client.and_then(|c| c.process_id).filter(|&pid| pid > 0),
    }
}

fn resolve_node_verified_process_identity(
    node: &NodeInfo,
    client: Option<&ClientInfo>,
    expected_uid: u32,
    reader: &impl ProcfsReader,
) -> Option<ProcessIdentity> {
    let is_proxy = is_pulse_proxy_client(node, client);
    let pid = if is_proxy {
        pulse_app_pid(node, client)?
    } else {
        client?.sec_pid?
    };
    if pid <= 1 {
        return None;
    }
    let rec = reader.read_process(pid)?;
    if rec.pid == pid && rec.real_uid == expected_uid && rec.start_ticks > 0 {
        Some(rec.identity())
    } else {
        None
    }
}

/// Evaluate a candidate PipeWire node against 3-layer Tungstn exclusion, bound-info readiness,
/// Flatpak middle ground, `DerivedFromSink` taint, and DSP/virtual filtering.
pub(crate) fn classify_node_eligibility(
    node: &NodeInfo,
    graph: &GraphState,
    taint: &SinkTaintState,
    tree: &TungstnProcessTree,
    self_node_id: Option<u32>,
    reader: &impl ProcfsReader,
) -> NodeEligibility {
    if Some(node.id) == self_node_id {
        return NodeEligibility::Excluded(NodeExclusionReason::SelfNode);
    }
    let client = node.client_id.and_then(|cid| graph.clients.get(&cid));

    // Layer 2: Authoritative per-instance tag.
    if matches_instance_tag(node, client, tree.instance_id.as_deref()) {
        return NodeEligibility::Excluded(NodeExclusionReason::InstanceTag);
    }

    // Layer 3: Exact packaged app-ID / portal app-ID / binary / node prefix / exact name guard.
    if matches_exact_tungstn_identity(node, client) {
        return NodeEligibility::Excluded(NodeExclusionReason::PackagedIdentity);
    }

    // Zero-echo race guard: wait until bound `Node::info` AND owning `Client::info` have
    // delivered full PipeWire properties before linking or exposing any node.
    if !node.info_received {
        return NodeEligibility::Excluded(NodeExclusionReason::PendingInfo);
    }
    if node.client_id.is_some() && client.is_none_or(|c| !c.info_received) {
        return NodeEligibility::Excluded(NodeExclusionReason::PendingInfo);
    }

    // Layer 1 + Native vs pipewire-pulse + Middle-Ground Flatpak check.
    if let Some(reason) = check_process_identity(node, client, tree, reader) {
        return NodeEligibility::Excluded(reason);
    }

    // Taint & virtual/DSP deny-list.
    if taint.tainted_nodes.contains(&node.id) {
        return NodeEligibility::Excluded(NodeExclusionReason::DerivedFromSink);
    }
    if is_virtual_or_non_playback_node(node) {
        return NodeEligibility::Excluded(NodeExclusionReason::VirtualOrDsp);
    }

    NodeEligibility::Eligible
}

fn matches_instance_tag(
    node: &NodeInfo,
    client: Option<&ClientInfo>,
    expected_tag: Option<&str>,
) -> bool {
    let Some(expected) = expected_tag.filter(|t| !t.is_empty()) else {
        return false;
    };
    node.tungstn_instance_id.as_deref() == Some(expected)
        || client.and_then(|c| c.tungstn_instance_id.as_deref()) == Some(expected)
}

/// Layer 3 exact identity check (zero substring matching on titles or application names).
pub(crate) fn matches_exact_tungstn_identity(node: &NodeInfo, client: Option<&ClientInfo>) -> bool {
    if node
        .application_id
        .as_deref()
        .is_some_and(is_tungstn_app_id)
        || client
            .and_then(|c| c.application_id.as_deref())
            .is_some_and(is_tungstn_app_id)
        || client
            .and_then(|c| c.portal_app_id.as_deref())
            .is_some_and(is_tungstn_app_id)
    {
        return true;
    }
    if node
        .process_binary
        .as_deref()
        .is_some_and(is_tungstn_binary)
        || client
            .and_then(|c| c.process_binary.as_deref())
            .is_some_and(is_tungstn_binary)
    {
        return true;
    }
    if node
        .node_name
        .as_deref()
        .is_some_and(|name| name.starts_with("tungstn."))
    {
        return true;
    }
    if node
        .application_name
        .as_deref()
        .is_some_and(|name| name.eq_ignore_ascii_case("tungstn"))
        || client
            .and_then(|c| c.application_name.as_deref())
            .is_some_and(|name| name.eq_ignore_ascii_case("tungstn"))
    {
        return true;
    }
    false
}

fn is_tungstn_app_id(id: &str) -> bool {
    id == "chat.tungstn" || id.starts_with("chat.tungstn.")
}

fn is_tungstn_binary(raw: &str) -> bool {
    let cleaned = raw.strip_suffix(" (deleted)").unwrap_or(raw);
    let Some(basename) = Path::new(cleaned).file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    matches!(
        basename,
        "tungstn-node" | "tungstn-desktop" | "tungstn-video-worker"
    )
}

fn is_valid_non_tungstn_portal_app_id(portal_app_id: &str) -> bool {
    let trimmed = portal_app_id.trim();
    !trimmed.is_empty()
        && trimmed.contains('.')
        && !trimmed
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        && !is_tungstn_app_id(trimmed)
}

fn check_process_identity(
    node: &NodeInfo,
    client: Option<&ClientInfo>,
    tree: &TungstnProcessTree,
    reader: &impl ProcfsReader,
) -> Option<NodeExclusionReason> {
    let is_proxy = is_pulse_proxy_client(node, client);
    let client_has_verified_third_party_portal_id = !tree.host_is_flatpak
        && client
            .and_then(|c| c.portal_app_id.as_deref())
            .is_some_and(is_valid_non_tungstn_portal_app_id);

    if is_proxy {
        // Middle ground for third-party Flatpak pipewire-pulse apps:
        // Trust write-once Client["pipewire.access.portal.app_id"] when host Tungstn is native,
        // avoiding false container-PID collisions or unresolvable container PIDs.
        if client_has_verified_third_party_portal_id {
            return None;
        }
        // NEVER inspect client.sec_pid for pipewire-pulse (that is the proxy daemon's PID).
        let Some(app_pid) = pulse_app_pid(node, client) else {
            return Some(NodeExclusionReason::UnverifiedProcess);
        };
        return match classify_candidate_pid(app_pid, tree, reader) {
            ProcessMatchOutcome::ExcludedSelfOrOwner => {
                Some(NodeExclusionReason::ProcessTreeSelfOrOwner)
            }
            ProcessMatchOutcome::ExcludedRootSameOrUnreadableExe => {
                Some(NodeExclusionReason::ProcessTreeRoot)
            }
            ProcessMatchOutcome::UnverifiedProcess => Some(NodeExclusionReason::UnverifiedProcess),
            ProcessMatchOutcome::NotExcluded => None,
        };
    }

    // Native PipeWire client: require kernel-verified `client.sec_pid`.
    let Some(sec_pid) = client.and_then(|c| c.sec_pid) else {
        return Some(NodeExclusionReason::UnverifiedProcess);
    };
    match classify_candidate_pid(sec_pid, tree, reader) {
        ProcessMatchOutcome::ExcludedSelfOrOwner => {
            return Some(NodeExclusionReason::ProcessTreeSelfOrOwner);
        }
        ProcessMatchOutcome::ExcludedRootSameOrUnreadableExe => {
            return Some(NodeExclusionReason::ProcessTreeRoot);
        }
        ProcessMatchOutcome::UnverifiedProcess => {
            return Some(NodeExclusionReason::UnverifiedProcess);
        }
        ProcessMatchOutcome::NotExcluded => {}
    }

    // For non-Flatpak native clients, also check `node.application_process_id` when different
    // and exclude if it matches Tungstn's process tree.
    if !client_has_verified_third_party_portal_id
        && let Some(app_pid) = node
            .application_process_id
            .as_deref()
            .and_then(|raw| raw.parse::<u32>().ok())
        && app_pid != sec_pid
    {
        match classify_candidate_pid(app_pid, tree, reader) {
            ProcessMatchOutcome::ExcludedSelfOrOwner => {
                return Some(NodeExclusionReason::ProcessTreeSelfOrOwner);
            }
            ProcessMatchOutcome::ExcludedRootSameOrUnreadableExe => {
                return Some(NodeExclusionReason::ProcessTreeRoot);
            }
            ProcessMatchOutcome::NotExcluded | ProcessMatchOutcome::UnverifiedProcess => {}
        }
    }

    None
}

/// Desired PipeWire link from a verified source port to one of our 8 capture slots.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct PlannedLink {
    pub src_node_id: u32,
    pub src_port_id: u32,
    pub dst_slot: CaptureSlot,
}

/// Complete link plan and surround downmix configuration for `SystemOutput` capture.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SystemCapturePlan {
    pub links: Vec<PlannedLink>,
    pub surround_mode: SurroundDownmixMode,
}

/// Compute the safe set of links for `SystemOutput` capture using sink-rooted upstream BFS
/// combined with `DerivedFromSink` taint and 3-layer Tungstn self-exclusion.
pub(crate) fn plan_system_capture_links(
    graph: &GraphState,
    tree: &TungstnProcessTree,
    self_node_id: Option<u32>,
    reader: &impl ProcfsReader,
) -> SystemCapturePlan {
    let taint = compute_sink_taint(graph, tree.self_uid, self_node_id, reader);
    let root_sinks = compute_root_sinks(graph);
    if root_sinks.is_empty() {
        return SystemCapturePlan::default();
    }

    let mut queue: VecDeque<(u32, usize)> = VecDeque::new();
    let mut visited: BTreeSet<u32> = BTreeSet::new();
    for sink_id in root_sinks {
        if visited.insert(sink_id) {
            queue.push_back((sink_id, 0));
        }
    }

    let mut selected_source_ports: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();

    while let Some((current_id, depth)) = queue.pop_front() {
        if depth >= MAX_BFS_DEPTH {
            continue;
        }
        for link in graph.links.values() {
            if link.input_node != current_id {
                continue;
            }
            let src_id = link.output_node;
            if Some(src_id) == self_node_id {
                continue;
            }
            let Some(src_node) = graph.nodes.get(&src_id) else {
                continue;
            };

            if is_audio_sink(src_node) {
                enqueue_bfs(src_id, depth + 1, &mut visited, &mut queue);
                continue;
            }

            // Never traverse or link Tungstn streams.
            let eligibility =
                classify_node_eligibility(src_node, graph, &taint, tree, self_node_id, reader);
            if matches!(
                eligibility,
                NodeEligibility::Excluded(reason) if reason.is_tungstn_own_audio()
            ) {
                continue;
            }

            // Traverse upstream through DSP bridges (link-group siblings, client/PID-coupled
            // virtual DSP sinks like EasyEffects/JamesDSP, Audio/Filter, or tainted loopbacks),
            // even for server-side module-filter-chain nodes without an external Client object.
            if src_node.info_received
                && let Some(upstream_nodes) = dsp_bridge_upstream_nodes(
                    src_node,
                    graph,
                    &taint,
                    tree.self_uid,
                    self_node_id,
                    reader,
                )
            {
                for upstream_id in upstream_nodes {
                    enqueue_bfs(upstream_id, depth + 1, &mut visited, &mut queue);
                }
                continue;
            }

            // Leaf producer: must pass full eligibility (bound Node+Client info received,
            // verified process, no taint, no DSP).
            if eligibility == NodeEligibility::Eligible {
                selected_source_ports
                    .entry(src_id)
                    .or_default()
                    .insert(link.output_port);
            }
        }
    }

    let mut planned_links = Vec::new();
    for (node_id, port_ids) in selected_source_ports {
        let ports: Vec<&PortInfo> = port_ids
            .iter()
            .filter_map(|port_id| graph.ports.get(port_id))
            .collect();
        for (src_port_id, dst_slot) in map_node_ports_to_slots(&ports) {
            planned_links.push(PlannedLink {
                src_node_id: node_id,
                src_port_id,
                dst_slot,
            });
        }
    }
    planned_links.sort();
    planned_links.dedup();

    let has_rear = planned_links
        .iter()
        .any(|link| matches!(link.dst_slot, CaptureSlot::Rl | CaptureSlot::Rr));
    let has_side = planned_links
        .iter()
        .any(|link| matches!(link.dst_slot, CaptureSlot::Sl | CaptureSlot::Sr));
    let surround_mode = if has_rear && has_side {
        SurroundDownmixMode::BothRearAndSide
    } else {
        SurroundDownmixMode::SingleSurroundPair
    };

    SystemCapturePlan {
        links: planned_links,
        surround_mode,
    }
}

fn enqueue_bfs(
    node_id: u32,
    next_depth: usize,
    visited: &mut BTreeSet<u32>,
    queue: &mut VecDeque<(u32, usize)>,
) {
    if visited.insert(node_id) {
        queue.push_back((node_id, next_depth));
    }
}

fn compute_root_sinks(graph: &GraphState) -> BTreeSet<u32> {
    let mut roots = BTreeSet::new();
    if let Some(default_sink) = graph.default_sink_node() {
        roots.insert(default_sink.id);
    }
    for node in graph.nodes.values() {
        if is_hardware_output_sink(node) {
            roots.insert(node.id);
        }
    }
    // Headless / virtual-only fallback (e.g. VM or dummy null sink).
    if roots.is_empty() {
        for node in graph.nodes.values() {
            if is_audio_sink(node) {
                roots.insert(node.id);
            }
        }
    }
    roots
}

/// If `node` acts as a DSP bridge (`node.link-group` sibling sink, client/PID-coupled virtual
/// DSP sink, `Audio/Filter`, or tainted loopback), return the upstream node IDs BFS should visit.
fn dsp_bridge_upstream_nodes(
    node: &NodeInfo,
    graph: &GraphState,
    taint: &SinkTaintState,
    expected_uid: u32,
    self_node_id: Option<u32>,
    reader: &impl ProcfsReader,
) -> Option<Vec<u32>> {
    let mut upstreams = BTreeSet::new();
    let mut is_bridge = false;

    // 1. Shared `node.link-group` siblings (e.g. PipeWire `module-filter-chain` / `module-loopback`).
    if let Some(group) = non_empty_str(node.node_link_group.as_deref()) {
        for other in graph.nodes.values() {
            if other.id == node.id || Some(other.id) == self_node_id {
                continue;
            }
            if non_empty_str(other.node_link_group.as_deref()) == Some(group)
                && (is_audio_sink(other) || is_filter_or_input_node(other))
            {
                is_bridge = true;
                upstreams.insert(other.id);
            }
        }
    }

    // 2. Client-coupled or verified-PID-coupled virtual DSP sinks (e.g. EasyEffects / JamesDSP).
    let client = node.client_id.and_then(|cid| graph.clients.get(&cid));
    let is_proxy = is_pulse_proxy_client(node, client);
    let node_pid = resolve_node_verified_process_identity(node, client, expected_uid, reader);
    for &sink_id in &taint.virtual_dsp_sinks {
        if sink_id == node.id {
            continue;
        }
        let Some(sink) = graph.nodes.get(&sink_id) else {
            continue;
        };
        let sink_client = sink.client_id.and_then(|cid| graph.clients.get(&cid));
        let same_client = !is_proxy
            && !is_pulse_proxy_client(sink, sink_client)
            && node.client_id.is_some()
            && node.client_id == sink.client_id;
        let same_pid = node_pid.is_some()
            && node_pid
                == resolve_node_verified_process_identity(sink, sink_client, expected_uid, reader);
        if same_client || same_pid {
            is_bridge = true;
            upstreams.insert(sink_id);
        }
    }

    // 3. Explicit `Audio/Filter` / `Stream/Input/Audio` or tainted node with incoming audio links.
    if is_filter_or_input_node(node) || taint.tainted_nodes.contains(&node.id) {
        is_bridge = true;
        upstreams.insert(node.id);
    }

    // Also inspect any direct incoming links if this node is a bridge.
    if is_bridge {
        upstreams.insert(node.id);
        Some(upstreams.into_iter().collect())
    } else {
        None
    }
}

/// Map a producer node's routed output ports into the 8-channel capture slot layout.
pub(crate) fn map_node_ports_to_slots(ports: &[&PortInfo]) -> Vec<(u32, CaptureSlot)> {
    let mut audio_ports: Vec<&PortInfo> = ports
        .iter()
        .copied()
        .filter(|port| {
            port.direction == PortDirection::Output
                && !port.is_monitor
                && !port.is_control
                && is_audio_format_dsp(port.format_dsp.as_deref())
        })
        .collect();

    audio_ports.sort_by_key(|port| (port.port_index, port.id));

    let mut positioned = Vec::new();
    let mut unpositioned = Vec::new();
    for port in audio_ports {
        if let Some(slot) = port
            .audio_channel
            .as_deref()
            .and_then(map_positioned_audio_channel)
        {
            positioned.push((port.id, slot));
        } else {
            unpositioned.push(port.id);
        }
    }

    if positioned.is_empty() {
        return map_unpositioned_ports(&unpositioned);
    }

    if !unpositioned.is_empty() {
        let mut occupied = [false; 8];
        for &(_, slot) in &positioned {
            occupied[slot.index()] = true;
        }
        let mut free_slots = CaptureSlot::ALL
            .into_iter()
            .filter(|slot| !occupied[slot.index()]);
        for port_id in unpositioned {
            if let Some(slot) = free_slots.next() {
                positioned.push((port_id, slot));
            }
        }
    }

    positioned
}

fn map_positioned_audio_channel(channel: &str) -> Option<CaptureSlot> {
    let upper = channel.trim().to_ascii_uppercase();
    if upper.is_empty() || upper == "UNKNOWN" || upper == "NA" || upper.starts_with("AUX") {
        return None;
    }
    match upper.as_str() {
        "FL" => Some(CaptureSlot::Fl),
        "FR" => Some(CaptureSlot::Fr),
        "FC" | "MONO" | "RC" | "TC" | "TFC" | "TRC" | "FCH" | "BC" => Some(CaptureSlot::Fc),
        "LFE" | "LFE2" | "LLFE" | "RLFE" => Some(CaptureSlot::Lfe),
        "RL" | "RLC" | "BLC" | "TRL" => Some(CaptureSlot::Rl),
        "RR" | "RRC" | "BRC" | "TRR" => Some(CaptureSlot::Rr),
        "SL" | "FLC" | "FLW" | "TFL" | "TSL" | "FLH" | "TFLC" => Some(CaptureSlot::Sl),
        "SR" | "FRC" | "FRW" | "TFR" | "TSR" | "FRH" | "TFRC" => Some(CaptureSlot::Sr),
        _ => None,
    }
}

fn map_unpositioned_ports(port_ids: &[u32]) -> Vec<(u32, CaptureSlot)> {
    match port_ids.len() {
        0 => Vec::new(),
        1 => vec![(port_ids[0], CaptureSlot::Fc)],
        2 => vec![
            (port_ids[0], CaptureSlot::Fl),
            (port_ids[1], CaptureSlot::Fr),
        ],
        4 => vec![
            (port_ids[0], CaptureSlot::Fl),
            (port_ids[1], CaptureSlot::Fr),
            (port_ids[2], CaptureSlot::Rl),
            (port_ids[3], CaptureSlot::Rr),
        ],
        _ => port_ids.iter().copied().zip(CaptureSlot::ALL).collect(),
    }
}

fn is_audio_format_dsp(format_dsp: Option<&str>) -> bool {
    match format_dsp {
        None => true,
        Some(fmt) => fmt.to_ascii_lowercase().contains("audio"),
    }
}

pub(crate) fn is_audio_sink(node: &NodeInfo) -> bool {
    node.media_class
        .as_deref()
        .is_some_and(|class| class == "Audio/Sink" || class.starts_with("Audio/Sink/"))
}

fn is_audio_sink_or_duplex(node: &NodeInfo) -> bool {
    is_audio_sink(node) || node.media_class.as_deref() == Some("Audio/Duplex")
}

fn is_hardware_output_sink(node: &NodeInfo) -> bool {
    is_audio_sink_or_duplex(node) && node.device_id.is_some() && node.node_virtual != Some(true)
}

fn is_virtual_dsp_sink(node: &NodeInfo) -> bool {
    is_audio_sink(node) && (node.device_id.is_none() || node.node_virtual == Some(true))
}

fn is_filter_or_input_node(node: &NodeInfo) -> bool {
    matches!(
        node.media_class.as_deref(),
        Some("Audio/Filter" | "Stream/Input/Audio")
    )
}

fn is_virtual_or_non_playback_node(node: &NodeInfo) -> bool {
    if is_audio_sink(node)
        || is_filter_or_input_node(node)
        || node.media_class.as_deref() == Some("Audio/Duplex")
    {
        return true;
    }
    if node.media_class.as_deref() == Some("Audio/Source") && node.device_id.is_some() {
        return true;
    }
    false
}

fn non_empty_str(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn first_nonempty<'a>(values: impl IntoIterator<Item = Option<&'a str>>) -> Option<&'a str> {
    values.into_iter().flatten().find(|value| !value.is_empty())
}

fn dict_str(dict: &libspa::utils::dict::DictRef, key: &str) -> Option<String> {
    dict.get(key).map(str::to_owned)
}

fn dict_u32(dict: &libspa::utils::dict::DictRef, key: &str) -> Option<u32> {
    dict.get(key).and_then(|value| value.parse().ok())
}

fn dict_bool(dict: &libspa::utils::dict::DictRef, key: &str) -> Option<bool> {
    dict.get(key).and_then(|value| match value {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    })
}

fn prop(
    global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    key: &str,
) -> Option<String> {
    global.props.and_then(|props| dict_str(props, key))
}

fn prop_u32(
    global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    key: &str,
) -> Option<u32> {
    global.props.and_then(|props| dict_u32(props, key))
}

fn prop_bool(
    global: &pw::registry::GlobalObject<&libspa::utils::dict::DictRef>,
    key: &str,
) -> Option<bool> {
    global.props.and_then(|props| dict_bool(props, key))
}

#[cfg(test)]
mod tests {
    use pipewire::permissions::PermissionFlags;

    use super::{
        CaptureSlot, ClientInfo, FactoryInfo, GraphState, LinkInfo, NodeEligibility,
        NodeExclusionReason, NodeInfo, PW_PERM_L_BIT, PlannedLink, PortDirection, PortInfo,
        RetiredProxyIds, SystemCapturePreflightFailure, classify_node_eligibility,
        compute_sink_taint, evaluate_system_capture_preflight, has_write_or_link_permission,
        map_node_ports_to_slots, plan_system_capture_links,
    };
    use crate::{
        mix::SurroundDownmixMode,
        procfs::{
            ExeIdentity, ProcessIdentity, RootProcessIdentity, TungstnProcessTree,
            test_support::FakeProcfs,
        },
    };

    const UID: u32 = 1000;
    const EXE_ELECTRON: ExeIdentity = ExeIdentity { dev: 1, ino: 10 };
    const EXE_NODE: ExeIdentity = ExeIdentity { dev: 1, ino: 20 };
    const EXE_WORKER: ExeIdentity = ExeIdentity { dev: 1, ino: 30 };
    const EXE_APP: ExeIdentity = ExeIdentity { dev: 1, ino: 40 };
    const EXE_VSCODE: ExeIdentity = ExeIdentity { dev: 1, ino: 50 };
    const EXE_DSP: ExeIdentity = ExeIdentity { dev: 1, ino: 60 };
    const INSTANCE_TAG: &str = "0123456789abcdef0123456789abcdef";

    fn base_procfs_and_tree() -> (FakeProcfs, TungstnProcessTree) {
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
            Some("firefox"),
        ));
        procfs.insert(FakeProcfs::record(
            201,
            1,
            201,
            UID,
            Some(EXE_VSCODE),
            Some("electron"),
        ));
        procfs.insert(FakeProcfs::record(
            202,
            1,
            202,
            UID,
            Some(EXE_DSP),
            Some("easyeffects"),
        ));
        procfs.insert(FakeProcfs::record(
            203,
            1,
            203,
            UID,
            Some(EXE_APP),
            Some("ardour"),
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
            instance_id: Some(INSTANCE_TAG.to_owned()),
            host_is_flatpak: false,
        };
        (procfs, tree)
    }

    fn add_hardware_sink(
        graph: &mut GraphState,
        id: u32,
        name: &str,
        device_id: u32,
    ) -> (u32, u32) {
        graph.nodes.insert(
            id,
            NodeInfo {
                id,
                device_id: Some(device_id),
                node_name: Some(name.to_owned()),
                node_description: Some(name.to_owned()),
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );
        let fl = id * 100 + 1;
        let fr = id * 100 + 2;
        graph.ports.insert(
            fl,
            PortInfo {
                id: fl,
                node_id: id,
                port_index: 0,
                direction: PortDirection::Input,
                audio_channel: Some("FL".to_owned()),
                ..PortInfo::default()
            },
        );
        graph.ports.insert(
            fr,
            PortInfo {
                id: fr,
                node_id: id,
                port_index: 1,
                direction: PortDirection::Input,
                audio_channel: Some("FR".to_owned()),
                ..PortInfo::default()
            },
        );
        (fl, fr)
    }

    fn add_stereo_ports(graph: &mut GraphState, node_id: u32) -> (u32, u32) {
        let fl = node_id * 100 + 10;
        let fr = node_id * 100 + 11;
        graph.ports.insert(
            fl,
            PortInfo {
                id: fl,
                node_id,
                port_index: 0,
                direction: PortDirection::Output,
                audio_channel: Some("FL".to_owned()),
                ..PortInfo::default()
            },
        );
        graph.ports.insert(
            fr,
            PortInfo {
                id: fr,
                node_id,
                port_index: 1,
                direction: PortDirection::Output,
                audio_channel: Some("FR".to_owned()),
                ..PortInfo::default()
            },
        );
        (fl, fr)
    }

    fn add_link(graph: &mut GraphState, id: u32, out_n: u32, out_p: u32, in_n: u32, in_p: u32) {
        graph.links.insert(
            id,
            LinkInfo {
                id,
                output_node: out_n,
                output_port: out_p,
                input_node: in_n,
                input_port: in_p,
            },
        );
    }

    #[test]
    fn preflight_accepts_real_pipewire_factory_rm_with_writable_nodes_and_rejects_perm_rx_and_flatpak()
     {
        let (_procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();

        // Missing link-factory -> RestrictedPermissions.
        assert_eq!(
            evaluate_system_capture_preflight(&graph, Some(&tree), false, None),
            Err(SystemCapturePreflightFailure::RestrictedPermissions)
        );

        // Real PipeWire 1.6.11 unrestricted desktop:
        // `link-factory` is masked to `R | M` (0o410), Ports to `R | X | M` (0o510),
        // and Audio/Sink Node has `R | W | X | M` (0o710). MUST PASS!
        let factory_rm = (PermissionFlags::R | PermissionFlags::M).bits();
        let port_rxm = (PermissionFlags::R | PermissionFlags::X | PermissionFlags::M).bits();
        let node_rwxm =
            (PermissionFlags::R | PermissionFlags::W | PermissionFlags::X | PermissionFlags::M)
                .bits();
        let perm_rx = (PermissionFlags::R | PermissionFlags::X).bits();
        let perm_r = PermissionFlags::R.bits();

        graph.factories.insert(
            1,
            FactoryInfo {
                id: 1,
                name: "link-factory".to_owned(),
                type_name: Some("PipeWire:Interface:Link".to_owned()),
                permissions: factory_rm,
            },
        );
        graph.nodes.insert(
            2,
            NodeInfo {
                id: 2,
                permissions: node_rwxm,
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );
        graph.ports.insert(
            3,
            PortInfo {
                id: 3,
                permissions: port_rxm,
                node_id: 2,
                direction: PortDirection::Input,
                ..PortInfo::default()
            },
        );
        assert!(evaluate_system_capture_preflight(&graph, Some(&tree), false, None).is_ok());

        // Inside Flatpak (`is_flatpak == true`), MUST fail closed EVEN WITH unrestricted perms!
        assert_eq!(
            evaluate_system_capture_preflight(&graph, Some(&tree), true, None),
            Err(SystemCapturePreflightFailure::RestrictedPermissions)
        );

        // Restricted PipeWire (`Perm.RX`): factory has only `R` (0o400), nodes/ports have `R | X`
        // (0o500, no `W` and no `L`) -> RestrictedPermissions!
        graph.factories.get_mut(&1).expect("factory").permissions = perm_r;
        graph.nodes.get_mut(&2).expect("node").permissions = perm_rx;
        graph.ports.get_mut(&3).expect("port").permissions = perm_rx;
        assert!(!has_write_or_link_permission(perm_rx));
        assert_eq!(
            evaluate_system_capture_preflight(&graph, Some(&tree), false, None),
            Err(SystemCapturePreflightFailure::RestrictedPermissions)
        );

        // `R | X | PW_PERM_L` on audio node passes permissions check!
        let node_rxl = perm_rx | PW_PERM_L_BIT;
        assert!(has_write_or_link_permission(node_rxl));
        graph.nodes.get_mut(&2).expect("node").permissions = node_rxl;
        assert!(evaluate_system_capture_preflight(&graph, Some(&tree), false, None).is_ok());

        // Explicit restricted own client without W/L fails closed.
        graph.clients.insert(
            50,
            ClientInfo {
                id: 50,
                permissions: perm_rx,
                sec_pid: Some(tree.self_process.pid),
                access: Some("restricted".to_owned()),
                ..ClientInfo::default()
            },
        );
        assert_eq!(
            evaluate_system_capture_preflight(&graph, Some(&tree), false, None),
            Err(SystemCapturePreflightFailure::RestrictedPermissions)
        );
        graph.clients.remove(&50);

        // Missing process tree -> UnverifiedProcessTree.
        assert_eq!(
            evaluate_system_capture_preflight(&graph, None, false, None),
            Err(SystemCapturePreflightFailure::UnverifiedProcessTree)
        );

        // Remote PULSE_SERVER -> RemoteAudioServer.
        assert_eq!(
            evaluate_system_capture_preflight(
                &graph,
                Some(&tree),
                false,
                Some("{myhost}tcp:192.168.1.5:4713")
            ),
            Err(SystemCapturePreflightFailure::RemoteAudioServer)
        );
    }

    #[test]
    fn preflight_allows_unrestricted_host_with_zero_audio_nodes_and_midi_ports() {
        let (_procfs, tree) = base_procfs_and_tree();
        let factory_rm = (PermissionFlags::R | PermissionFlags::M).bits();
        let node_rwxm =
            (PermissionFlags::R | PermissionFlags::W | PermissionFlags::X | PermissionFlags::M)
                .bits();
        let port_rxm = (PermissionFlags::R | PermissionFlags::X | PermissionFlags::M).bits();
        let perm_r = PermissionFlags::R.bits();
        let perm_rx = (PermissionFlags::R | PermissionFlags::X).bits();

        let mut graph = GraphState::default();
        graph.factories.insert(
            1,
            FactoryInfo {
                id: 1,
                name: "link-factory".to_owned(),
                type_name: None,
                permissions: factory_rm,
            },
        );
        // Real PipeWire + WirePlumber session with no Audio/* sinks yet (e.g. DAC unplugged):
        // Dummy-Driver + Midi-Bridge have 0o710 nodes, Midi-Bridge exposes 0o510 MIDI ports.
        graph.nodes.insert(
            10,
            NodeInfo {
                id: 10,
                permissions: node_rwxm,
                node_name: Some("Midi-Bridge".to_owned()),
                media_class: Some("Midi/Bridge".to_owned()),
                ..NodeInfo::default()
            },
        );
        graph.ports.insert(
            11,
            PortInfo {
                id: 11,
                permissions: port_rxm,
                node_id: 10,
                direction: PortDirection::Output,
                ..PortInfo::default()
            },
        );
        assert!(evaluate_system_capture_preflight(&graph, Some(&tree), false, None).is_ok());

        // Under restricted Perm.RX, Midi-Bridge node drops to 0o500 -> must still fail closed.
        graph.factories.get_mut(&1).expect("factory").permissions = perm_r;
        graph.nodes.get_mut(&10).expect("node").permissions = perm_rx;
        graph.ports.get_mut(&11).expect("port").permissions = perm_rx;
        assert_eq!(
            evaluate_system_capture_preflight(&graph, Some(&tree), false, None),
            Err(SystemCapturePreflightFailure::RestrictedPermissions)
        );
    }

    #[test]
    fn pending_node_or_client_info_blocks_linking_until_bound_info_arrives() {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();
        let (hw_fl, hw_fr) = add_hardware_sink(&mut graph, 1, "alsa_output.pci", 10);

        graph.clients.insert(
            10,
            ClientInfo {
                id: 10,
                info_received: false,
                sec_pid: Some(200),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            11,
            NodeInfo {
                id: 11,
                info_received: false,
                client_id: Some(10),
                media_class: Some("Stream/Output/Audio".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (fl, fr) = add_stereo_ports(&mut graph, 11);
        add_link(&mut graph, 100, 11, fl, 1, hw_fl);
        add_link(&mut graph, 101, 11, fr, 1, hw_fr);

        // Node info not received -> PendingInfo, NOT linked!
        let taint = compute_sink_taint(&graph, UID, None, &procfs);
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&11).expect("node"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::PendingInfo)
        );
        assert!(
            plan_system_capture_links(&graph, &tree, None, &procfs)
                .links
                .is_empty()
        );

        // Node info received, Client info still pending -> still PendingInfo!
        graph.nodes.get_mut(&11).expect("node").info_received = true;
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&11).expect("node"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::PendingInfo)
        );
        assert!(
            plan_system_capture_links(&graph, &tree, None, &procfs)
                .links
                .is_empty()
        );

        // Both info_received == true -> Eligible and planned!
        graph.clients.get_mut(&10).expect("client").info_received = true;
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&11).expect("node"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Eligible
        );
        assert_eq!(
            plan_system_capture_links(&graph, &tree, None, &procfs)
                .links
                .len(),
            2
        );
    }

    #[test]
    fn pipewire_pulse_falls_back_to_client_process_id_when_node_lacks_application_process_id() {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();
        graph.clients.insert(
            50,
            ClientInfo {
                id: 50,
                client_api: Some("pipewire-pulse".to_owned()),
                protocol: Some("protocol-pulse".to_owned()),
                process_id: Some(200),
                sec_pid: Some(9999),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            51,
            NodeInfo {
                id: 51,
                client_id: Some(50),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("paplay".to_owned()),
                application_process_id: None,
                client_api: Some("pipewire-pulse".to_owned()),
                ..NodeInfo::default()
            },
        );

        let taint = compute_sink_taint(&graph, UID, None, &procfs);
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&51).expect("paplay"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Eligible
        );

        // If client.process_id belongs to Tungstn owner (110), MUST exclude!
        graph.clients.get_mut(&50).expect("client").process_id = Some(110);
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&51).expect("paplay"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::ProcessTreeSelfOrOwner)
        );
    }

    #[test]
    fn non_props_info_update_with_empty_dict_preserves_existing_node_and_client_properties() {
        let mut graph = GraphState::default();
        graph.clients.insert(
            10,
            ClientInfo {
                id: 10,
                info_received: false,
                application_name: Some("paplay".to_owned()),
                process_id: Some(999),
                client_api: Some("pipewire-pulse".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            20,
            NodeInfo {
                id: 20,
                info_received: false,
                client_id: Some(10),
                node_name: Some("paplay".to_owned()),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_process_id: Some("999".to_owned()),
                ..NodeInfo::default()
            },
        );

        let empty_props = pipewire::properties::PropertiesBox::new();
        // Simulates PipeWire emitting a `STATE`-only info update with an empty `spa_dict`
        // (`props_changed = false`). Existing properties must stay intact!
        assert!(graph.merge_client_info(10, Some(empty_props.as_ref()), false));
        assert!(graph.merge_node_info(20, Some(empty_props.as_ref()), false));
        let client = graph.clients.get(&10).expect("client");
        assert!(client.info_received);
        assert_eq!(client.application_name.as_deref(), Some("paplay"));
        assert_eq!(client.process_id, Some(999));

        let node = graph.nodes.get(&20).expect("node");
        assert!(node.info_received);
        assert_eq!(node.node_name.as_deref(), Some("paplay"));
        assert_eq!(node.media_class.as_deref(), Some("Stream/Output/Audio"));
        assert_eq!(node.application_process_id.as_deref(), Some("999"));

        // Even if `props_changed = true` with an empty dict, existing properties are preserved.
        graph.merge_node_info(20, Some(empty_props.as_ref()), true);
        assert_eq!(
            graph.nodes.get(&20).expect("node").node_name.as_deref(),
            Some("paplay")
        );
    }

    #[test]
    fn retired_proxy_id_ring_evicts_oldest_entries_at_capacity() {
        let mut ring = RetiredProxyIds::new(3);
        ring.push(10);
        ring.push(20);
        ring.push(30);
        assert!(ring.contains(10) && ring.contains(20) && ring.contains(30));

        ring.push(40);
        assert!(!ring.contains(10));
        assert!(ring.contains(20) && ring.contains(30) && ring.contains(40));
    }

    #[test]
    fn pipewire_pulse_flatpak_middle_ground_allows_verified_client_portal_app_id_and_ignores_container_pid_collision()
     {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();
        graph.clients.insert(
            50,
            ClientInfo {
                id: 50,
                client_api: Some("pipewire-pulse".to_owned()),
                protocol: Some("protocol-pulse".to_owned()),
                sec_pid: Some(9999),
                portal_app_id: Some("com.spotify.Client".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            51,
            NodeInfo {
                id: 51,
                client_id: Some(50),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("Spotify".to_owned()),
                application_process_id: Some("110".to_owned()),
                client_api: Some("pipewire-pulse".to_owned()),
                ..NodeInfo::default()
            },
        );

        let taint = compute_sink_taint(&graph, UID, None, &procfs);
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&51).expect("spotify"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Eligible
        );

        // If Client["pipewire.access.portal.app_id"] is Tungstn, Layer 3 excludes it!
        graph.clients.get_mut(&50).expect("client").portal_app_id =
            Some("chat.tungstn.Desktop".to_owned());
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&51).expect("node"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::PackagedIdentity)
        );

        // Untagged pipewire-pulse app with bogus/missing PID fails closed as UnverifiedProcess!
        graph.clients.insert(
            60,
            ClientInfo {
                id: 60,
                client_api: Some("pipewire-pulse".to_owned()),
                sec_pid: Some(200),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            61,
            NodeInfo {
                id: 61,
                client_id: Some(60),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("UnknownPulse".to_owned()),
                application_process_id: Some("99999".to_owned()),
                client_api: Some("pipewire-pulse".to_owned()),
                ..NodeInfo::default()
            },
        );
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&61).expect("unverified"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::UnverifiedProcess)
        );

        // When Tungstn itself is inside Flatpak (`host_is_flatpak == true`), do NOT bypass /proc
        // via portal_app_id — unresolvable container PID fails closed!
        let mut flatpak_host_tree = tree.clone();
        flatpak_host_tree.host_is_flatpak = true;
        graph.clients.get_mut(&50).expect("client").portal_app_id =
            Some("com.spotify.Client".to_owned());
        graph
            .nodes
            .get_mut(&51)
            .expect("node")
            .application_process_id = Some("99999".to_owned());
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&51).expect("node"),
                &graph,
                &taint,
                &flatpak_host_tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::UnverifiedProcess)
        );

        // Native PipeWire client without `client.sec_pid` fails closed as UnverifiedProcess.
        graph.clients.insert(
            70,
            ClientInfo {
                id: 70,
                sec_pid: None,
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            71,
            NodeInfo {
                id: 71,
                client_id: Some(70),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_process_id: Some("200".to_owned()),
                ..NodeInfo::default()
            },
        );
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&71).expect("native no sec_pid"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::UnverifiedProcess)
        );
    }

    #[test]
    fn layer3_no_substring_match_allows_tungstn_browser_tab_and_unrelated_dev_electron() {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();

        graph.clients.insert(
            10,
            ClientInfo {
                id: 10,
                sec_pid: Some(200),
                application_name: Some("Firefox".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            11,
            NodeInfo {
                id: 11,
                client_id: Some(10),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("Firefox".to_owned()),
                media_title: Some("Tungstn Demo - YouTube".to_owned()),
                media_name: Some("Tungstn".to_owned()),
                ..NodeInfo::default()
            },
        );

        graph.clients.insert(
            20,
            ClientInfo {
                id: 20,
                sec_pid: Some(201),
                application_name: Some("Chromium".to_owned()),
                process_binary: Some("/usr/lib/electron/electron".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            21,
            NodeInfo {
                id: 21,
                client_id: Some(20),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("Code".to_owned()),
                process_binary: Some("electron".to_owned()),
                ..NodeInfo::default()
            },
        );

        graph.clients.insert(
            30,
            ClientInfo {
                id: 30,
                client_api: Some("pipewire-pulse".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            31,
            NodeInfo {
                id: 31,
                client_id: Some(30),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("WebRTC VoiceEngine".to_owned()),
                tungstn_instance_id: Some(INSTANCE_TAG.to_owned()),
                ..NodeInfo::default()
            },
        );

        let taint = compute_sink_taint(&graph, UID, None, &procfs);
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&11).expect("firefox"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Eligible
        );
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&21).expect("vscode"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Eligible
        );
        assert_eq!(
            classify_node_eligibility(
                graph.nodes.get(&31).expect("webrtc"),
                &graph,
                &taint,
                &tree,
                None,
                &procfs
            ),
            NodeEligibility::Excluded(NodeExclusionReason::InstanceTag)
        );
    }

    #[test]
    fn easyeffects_filter_chain_and_helvum_sink_monitor_taint_bypass_dsp_and_exclude_tungstn() {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();
        let (hw_fl, hw_fr) = add_hardware_sink(&mut graph, 1, "alsa_output.pci", 10);
        graph.default_metadata.update(
            0,
            Some("default.audio.sink"),
            Some(r#"{"name":"alsa_output.pci"}"#),
        );

        graph.clients.insert(
            60,
            ClientInfo {
                id: 60,
                sec_pid: Some(202),
                application_name: Some("EasyEffects".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            2,
            NodeInfo {
                id: 2,
                client_id: Some(60),
                node_name: Some("easyeffects_sink".to_owned()),
                node_virtual: Some(true),
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (ee_in_fl, ee_in_fr) = (201, 202);
        graph.ports.insert(
            ee_in_fl,
            PortInfo {
                id: ee_in_fl,
                node_id: 2,
                port_index: 0,
                direction: PortDirection::Input,
                audio_channel: Some("FL".to_owned()),
                ..PortInfo::default()
            },
        );
        graph.ports.insert(
            ee_in_fr,
            PortInfo {
                id: ee_in_fr,
                node_id: 2,
                port_index: 1,
                direction: PortDirection::Input,
                audio_channel: Some("FR".to_owned()),
                ..PortInfo::default()
            },
        );
        graph.nodes.insert(
            3,
            NodeInfo {
                id: 3,
                client_id: Some(60),
                node_name: Some("ee_soe_output".to_owned()),
                media_class: Some("Stream/Output/Audio".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (ee_out_fl, ee_out_fr) = add_stereo_ports(&mut graph, 3);
        add_link(&mut graph, 1001, 3, ee_out_fl, 1, hw_fl);
        add_link(&mut graph, 1002, 3, ee_out_fr, 1, hw_fr);

        graph.clients.insert(
            70,
            ClientInfo {
                id: 70,
                sec_pid: Some(200),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            4,
            NodeInfo {
                id: 4,
                client_id: Some(70),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("Firefox".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (ff_fl, ff_fr) = add_stereo_ports(&mut graph, 4);
        add_link(&mut graph, 1003, 4, ff_fl, 2, ee_in_fl);
        add_link(&mut graph, 1004, 4, ff_fr, 2, ee_in_fr);

        graph.clients.insert(
            80,
            ClientInfo {
                id: 80,
                sec_pid: Some(110),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            5,
            NodeInfo {
                id: 5,
                client_id: Some(80),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("WebRTC".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (t_fl, t_fr) = add_stereo_ports(&mut graph, 5);
        add_link(&mut graph, 1005, 5, t_fl, 2, ee_in_fl);
        add_link(&mut graph, 1006, 5, t_fr, 2, ee_in_fr);

        graph.ports.insert(
            199,
            PortInfo {
                id: 199,
                node_id: 1,
                port_index: 2,
                direction: PortDirection::Output,
                audio_channel: Some("FL".to_owned()),
                is_monitor: true,
                ..PortInfo::default()
            },
        );
        graph.clients.insert(
            90,
            ClientInfo {
                id: 90,
                sec_pid: Some(201),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            6,
            NodeInfo {
                id: 6,
                client_id: Some(90),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("Loopback".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (lb_fl, _lb_fr) = add_stereo_ports(&mut graph, 6);
        add_link(&mut graph, 1007, 1, 199, 6, 600);
        add_link(&mut graph, 1008, 6, lb_fl, 1, hw_fl);

        let taint = compute_sink_taint(&graph, UID, None, &procfs);
        assert!(
            taint.tainted_nodes.contains(&3),
            "EasyEffects output must be tainted"
        );
        assert!(
            taint.tainted_nodes.contains(&6),
            "Helvum sink-monitor loopback must be tainted"
        );

        let plan = plan_system_capture_links(&graph, &tree, None, &procfs);
        assert_eq!(
            plan.links,
            vec![
                PlannedLink {
                    src_node_id: 4,
                    src_port_id: ff_fl,
                    dst_slot: CaptureSlot::Fl,
                },
                PlannedLink {
                    src_node_id: 4,
                    src_port_id: ff_fr,
                    dst_slot: CaptureSlot::Fr,
                },
            ]
        );
    }

    #[test]
    fn node_link_group_filter_chain_is_traversed_and_tainted() {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();
        let (hw_fl, hw_fr) = add_hardware_sink(&mut graph, 1, "alsa_output.pci", 10);

        graph.nodes.insert(
            2,
            NodeInfo {
                id: 2,
                node_name: Some("eq_sink".to_owned()),
                node_virtual: Some(true),
                node_link_group: Some("eq-1".to_owned()),
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );
        graph.nodes.insert(
            3,
            NodeInfo {
                id: 3,
                client_id: Some(70),
                node_name: Some("eq_playback".to_owned()),
                node_link_group: Some("eq-1".to_owned()),
                media_class: Some("Stream/Output/Audio".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (eq_out_fl, eq_out_fr) = add_stereo_ports(&mut graph, 3);
        add_link(&mut graph, 10, 3, eq_out_fl, 1, hw_fl);
        add_link(&mut graph, 11, 3, eq_out_fr, 1, hw_fr);

        graph.clients.insert(
            71,
            ClientInfo {
                id: 71,
                sec_pid: Some(200),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            4,
            NodeInfo {
                id: 4,
                client_id: Some(71),
                media_class: Some("Stream/Output/Audio".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (app_fl, app_fr) = add_stereo_ports(&mut graph, 4);
        add_link(&mut graph, 12, 4, app_fl, 2, 2001);
        add_link(&mut graph, 13, 4, app_fr, 2, 2002);

        let taint = compute_sink_taint(&graph, UID, None, &procfs);
        assert!(taint.tainted_nodes.contains(&3));

        let plan = plan_system_capture_links(&graph, &tree, None, &procfs);
        assert_eq!(plan.links.len(), 2);
        assert!(plan.links.iter().all(|l| l.src_node_id == 4));
    }

    #[test]
    fn dual_sink_headset_captured_unrouted_blackhole_ignored_and_jack_master_bus_only_routed_ports()
    {
        let (procfs, tree) = base_procfs_and_tree();
        let mut graph = GraphState::default();
        let (spk_fl, spk_fr) = add_hardware_sink(&mut graph, 1, "speakers", 10);
        let (hs_fl, hs_fr) = add_hardware_sink(&mut graph, 2, "usb_headset", 11);
        graph.default_metadata.update(
            0,
            Some("default.audio.sink"),
            Some(r#"{"name":"speakers"}"#),
        );

        graph.nodes.insert(
            3,
            NodeInfo {
                id: 3,
                node_name: Some("blackhole_null".to_owned()),
                node_virtual: Some(true),
                media_class: Some("Audio/Sink".to_owned()),
                ..NodeInfo::default()
            },
        );

        graph.clients.insert(
            10,
            ClientInfo {
                id: 10,
                sec_pid: Some(200),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            11,
            NodeInfo {
                id: 11,
                client_id: Some(10),
                media_class: Some("Stream/Output/Audio".to_owned()),
                application_name: Some("Game".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (g_fl, g_fr) = add_stereo_ports(&mut graph, 11);
        add_link(&mut graph, 100, 11, g_fl, 2, hs_fl);
        add_link(&mut graph, 101, 11, g_fr, 2, hs_fr);

        graph.clients.insert(
            12,
            ClientInfo {
                id: 12,
                sec_pid: Some(201),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            13,
            NodeInfo {
                id: 13,
                client_id: Some(12),
                media_class: Some("Stream/Output/Audio".to_owned()),
                ..NodeInfo::default()
            },
        );
        let (bh_fl, bh_fr) = add_stereo_ports(&mut graph, 13);
        add_link(&mut graph, 102, 13, bh_fl, 3, 3001);
        add_link(&mut graph, 103, 13, bh_fr, 3, 3002);

        graph.clients.insert(
            14,
            ClientInfo {
                id: 14,
                sec_pid: Some(203),
                client_api: Some("jack".to_owned()),
                ..ClientInfo::default()
            },
        );
        graph.nodes.insert(
            15,
            NodeInfo {
                id: 15,
                client_id: Some(14),
                client_api: Some("jack".to_owned()),
                node_name: Some("ardour".to_owned()),
                ..NodeInfo::default()
            },
        );
        graph.ports.insert(
            1501,
            PortInfo {
                id: 1501,
                node_id: 15,
                port_index: 0,
                direction: PortDirection::Output,
                audio_channel: Some("AUX0".to_owned()),
                port_name: Some("master/out 1".to_owned()),
                ..PortInfo::default()
            },
        );
        graph.ports.insert(
            1502,
            PortInfo {
                id: 1502,
                node_id: 15,
                port_index: 1,
                direction: PortDirection::Output,
                audio_channel: Some("AUX1".to_owned()),
                port_name: Some("master/out 2".to_owned()),
                ..PortInfo::default()
            },
        );
        graph.ports.insert(
            1503,
            PortInfo {
                id: 1503,
                node_id: 15,
                port_index: 2,
                direction: PortDirection::Output,
                audio_channel: Some("AUX2".to_owned()),
                port_name: Some("click/out 1".to_owned()),
                ..PortInfo::default()
            },
        );
        add_link(&mut graph, 104, 15, 1501, 1, spk_fl);
        add_link(&mut graph, 105, 15, 1502, 1, spk_fr);

        let plan = plan_system_capture_links(&graph, &tree, None, &procfs);
        assert_eq!(
            plan.links,
            vec![
                PlannedLink {
                    src_node_id: 11,
                    src_port_id: g_fl,
                    dst_slot: CaptureSlot::Fl,
                },
                PlannedLink {
                    src_node_id: 11,
                    src_port_id: g_fr,
                    dst_slot: CaptureSlot::Fr,
                },
                PlannedLink {
                    src_node_id: 15,
                    src_port_id: 1501,
                    dst_slot: CaptureSlot::Fl,
                },
                PlannedLink {
                    src_node_id: 15,
                    src_port_id: 1502,
                    dst_slot: CaptureSlot::Fr,
                },
            ]
        );
    }

    #[test]
    fn maps_mono_5_1_rl_rr_5_1_sl_sr_7_1_and_aux_ports_and_sets_surround_mode() {
        let port = |id: u32, idx: u32, ch: Option<&str>| PortInfo {
            id,
            node_id: 1,
            port_index: idx,
            direction: PortDirection::Output,
            audio_channel: ch.map(str::to_owned),
            ..PortInfo::default()
        };

        let mono = [port(1, 0, Some("MONO"))];
        assert_eq!(
            map_node_ports_to_slots(&mono.iter().collect::<Vec<_>>()),
            vec![(1, CaptureSlot::Fc)]
        );

        let aux1 = [port(10, 0, Some("AUX0"))];
        assert_eq!(
            map_node_ports_to_slots(&aux1.iter().collect::<Vec<_>>()),
            vec![(10, CaptureSlot::Fc)]
        );
        let aux4 = [
            port(10, 0, Some("AUX0")),
            port(11, 1, Some("AUX1")),
            port(12, 2, Some("AUX2")),
            port(13, 3, Some("AUX3")),
        ];
        assert_eq!(
            map_node_ports_to_slots(&aux4.iter().collect::<Vec<_>>()),
            vec![
                (10, CaptureSlot::Fl),
                (11, CaptureSlot::Fr),
                (12, CaptureSlot::Rl),
                (13, CaptureSlot::Rr),
            ]
        );

        let mut monitor = port(20, 0, Some("FL"));
        monitor.is_monitor = true;
        let mut control = port(21, 1, Some("FR"));
        control.is_control = true;
        let mut midi = port(22, 2, Some("FC"));
        midi.format_dsp = Some("8 bit raw midi".to_owned());
        let good = port(23, 3, Some("FL"));
        assert_eq!(
            map_node_ports_to_slots(&[&monitor, &control, &midi, &good]),
            vec![(23, CaptureSlot::Fl)]
        );

        let (procfs, tree) = base_procfs_and_tree();
        let make_plan_with_channels = |channels: &[&str]| {
            let mut graph = GraphState::default();
            let (hw_fl, _) = add_hardware_sink(&mut graph, 1, "sink", 10);
            graph.clients.insert(
                2,
                ClientInfo {
                    id: 2,
                    sec_pid: Some(200),
                    ..ClientInfo::default()
                },
            );
            graph.nodes.insert(
                3,
                NodeInfo {
                    id: 3,
                    client_id: Some(2),
                    media_class: Some("Stream/Output/Audio".to_owned()),
                    ..NodeInfo::default()
                },
            );
            for (idx, &ch) in channels.iter().enumerate() {
                let pid = 300 + idx as u32;
                graph.ports.insert(
                    pid,
                    PortInfo {
                        id: pid,
                        node_id: 3,
                        port_index: idx as u32,
                        direction: PortDirection::Output,
                        audio_channel: Some(ch.to_owned()),
                        ..PortInfo::default()
                    },
                );
                add_link(&mut graph, 500 + idx as u32, 3, pid, 1, hw_fl);
            }
            plan_system_capture_links(&graph, &tree, None, &procfs)
        };

        let p51_rear = make_plan_with_channels(&["FL", "FR", "FC", "LFE", "RL", "RR"]);
        assert_eq!(
            p51_rear.surround_mode,
            SurroundDownmixMode::SingleSurroundPair
        );

        let p51_side = make_plan_with_channels(&["FL", "FR", "FC", "LFE", "SL", "SR"]);
        assert_eq!(
            p51_side.surround_mode,
            SurroundDownmixMode::SingleSurroundPair
        );

        let p71 = make_plan_with_channels(&["FL", "FR", "FC", "LFE", "RL", "RR", "SL", "SR"]);
        assert_eq!(p71.surround_mode, SurroundDownmixMode::BothRearAndSide);
        assert_eq!(p71.links.len(), 8);
    }
}

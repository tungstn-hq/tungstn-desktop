//! Process-tree attribution, anti-PID-reuse verification, app grouping, and Tungstn self-exclusion.
//!
//! Pure decision logic is decoupled from macOS syscalls via [`ProcessLookup`] so ancestry walking,
//! PID-reuse rejection, multi-process grouping, system-daemon filtering, Safari `WebKit.GPU`
//! association, and the dev-mode `com.github.Electron` non-exclusion guard are thoroughly
//! unit-testable cross-platform.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::ScreenAudioError;

/// Bundle-identifier prefix reserved for packaged Tungstn bundles.
///
/// macOS 26+ `CATapDescription.bundleIDs` exclusion may **only** be enabled when the validated
/// root application carries a bundle identifier starting with this prefix.
pub const TUNGSTN_BUNDLE_ID_PREFIX: &str = "chat.tungstn.";

const MAX_ANCESTRY_DEPTH: usize = 64;
const WEBKIT_GPU_BUNDLE_ID: &str = "com.apple.WebKit.GPU";

const SYSTEM_DAEMON_NAMES: &[&str] = &[
    "coreaudiod",
    "audiomxd",
    "core-audio-driver-service",
    "replayd",
    "systemsoundserverd",
    "mediaremoted",
    "avconferenced",
    "corespeechd",
    "heard",
    "powerchime",
    "launchd",
    "windowserver",
    "loginwindow",
];

const SYSTEM_HELPER_PATH_PREFIXES: &[&str] = &[
    "/System/Library/CoreServices/",
    "/usr/libexec/",
    "/usr/sbin/",
    "/System/Library/PrivateFrameworks/",
    "/System/Library/Frameworks/",
];

/// Process identity pair resistant to PID reuse via microsecond kernel start time.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub start_time_us: u64,
}

impl ProcessIdentity {
    /// Returns `true` when both `pid` and `start_time_us` are non-zero.
    pub const fn is_valid(self) -> bool {
        self.pid != 0 && self.start_time_us != 0
    }
}

/// Snapshot of kernel metadata for one running process.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessRecord {
    pub pid: u32,
    pub ppid: u32,
    pub start_time_us: u64,
    pub exe_path: Option<String>,
    pub comm: Option<String>,
}

impl ProcessRecord {
    /// Returns the anti-PID-reuse [`ProcessIdentity`] for this record.
    pub const fn identity(&self) -> ProcessIdentity {
        ProcessIdentity {
            pid: self.pid,
            start_time_us: self.start_time_us,
        }
    }
}

/// AppKit `NSApplicationActivationPolicy` mirror.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppActivationPolicy {
    /// Ordinary Dock / GUI application (`NSApplicationActivationPolicyRegular == 0`).
    Regular,
    /// `LSUIElement` / menu-bar accessory application (`1`).
    Accessory,
    /// `LSBackgroundOnly` / unbundled helper (`2`).
    Prohibited,
    /// Unrecognized future policy value.
    Other(isize),
}

/// Metadata for a running application reported by `NSWorkspace.runningApplications` paired with
/// its verified kernel start timestamp.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunningAppInfo {
    pub pid: u32,
    pub start_time_us: u64,
    pub activation_policy: AppActivationPolicy,
    pub bundle_id: Option<String>,
    pub localized_name: Option<String>,
    pub exe_path: Option<String>,
}

impl RunningAppInfo {
    /// Returns the anti-PID-reuse [`ProcessIdentity`] for this application.
    pub const fn identity(&self) -> ProcessIdentity {
        ProcessIdentity {
            pid: self.pid,
            start_time_us: self.start_time_us,
        }
    }
}

/// Read-only snapshot of one entry in Core Audio's `kAudioHardwarePropertyProcessObjectList`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioProcessObject {
    pub object_id: u32,
    pub pid: u32,
    pub bundle_id: Option<String>,
    pub is_running_output: bool,
}

/// Validated process identities forming Tungstn's own exclusion tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TungstnProcessTree {
    /// `tungstn-video-worker` (current process).
    pub self_process: ProcessIdentity,
    /// `tungstn-node` (parent room owner process).
    pub owner: ProcessIdentity,
    /// Optional validated ancestor `Tungstn Desktop` / Electron host process.
    pub root: Option<ProcessIdentity>,
    /// Verified bundle identifier of `root`, if known.
    pub root_bundle_id: Option<String>,
    /// `true` **only** when `root` is present and `root_bundle_id` starts with `"chat.tungstn."`.
    pub packaged: bool,
}

/// One user-selectable application grouped from Core Audio process objects and `NSWorkspace`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupedApplication {
    pub root: ProcessIdentity,
    pub label: String,
    pub bundle_id: Option<String>,
    pub audio_object_ids: Vec<u32>,
    pub is_running_output: bool,
}

/// Volatile OS process-table lookup boundary used by both live macOS queries and unit tests.
pub trait ProcessLookup {
    /// Return current metadata for `pid`, or `None` if the process does not exist or cannot be read.
    fn lookup(&mut self, pid: u32) -> Option<ProcessRecord>;
}

impl ProcessLookup for HashMap<u32, ProcessRecord> {
    fn lookup(&mut self, pid: u32) -> Option<ProcessRecord> {
        self.get(&pid).cloned()
    }
}

/// Caching live process-table lookup backed by `libproc` (`proc_pidinfo` + `proc_pidpath`).
#[cfg(target_os = "macos")]
#[derive(Default)]
pub struct LiveProcessLookup {
    cache: HashMap<u32, Option<ProcessRecord>>,
}

#[cfg(target_os = "macos")]
impl LiveProcessLookup {
    /// Create a fresh lookup cache for a single discovery or tap-refresh pass.
    pub fn new() -> Self {
        Self::default()
    }
}

#[cfg(target_os = "macos")]
impl ProcessLookup for LiveProcessLookup {
    fn lookup(&mut self, pid: u32) -> Option<ProcessRecord> {
        if let Some(cached) = self.cache.get(&pid) {
            return cached.clone();
        }
        let record = crate::ffi::query_proc_bsd_info(pid).map(|bsd| ProcessRecord {
            pid: bsd.pid,
            ppid: bsd.ppid,
            start_time_us: bsd.start_time_us,
            exe_path: crate::ffi::query_proc_exe_path(pid),
            comm: bsd.comm,
        });
        self.cache.insert(pid, record.clone());
        record
    }
}

/// Query running applications from `NSWorkspace` paired with verified `libproc` start times.
#[cfg(target_os = "macos")]
pub fn query_running_applications(lookup: &mut LiveProcessLookup) -> Vec<RunningAppInfo> {
    let raw_apps = crate::ffi::query_workspace_running_apps();
    let mut apps = Vec::with_capacity(raw_apps.len());
    for app in raw_apps {
        let Some(record) = lookup.lookup(app.pid) else {
            continue;
        };
        if record.start_time_us == 0 {
            continue;
        }
        apps.push(RunningAppInfo {
            pid: app.pid,
            start_time_us: record.start_time_us,
            activation_policy: app.activation_policy,
            bundle_id: app.bundle_id,
            localized_name: app.localized_name,
            exe_path: record.exe_path,
        });
    }
    apps
}

/// Query live Core Audio process objects from `kAudioHardwarePropertyProcessObjectList`.
#[cfg(target_os = "macos")]
pub fn query_core_audio_process_objects() -> Result<Vec<AudioProcessObject>, ScreenAudioError> {
    crate::ffi::query_core_audio_process_objects()
}

/// Identify the live Tungstn process tree (`self` = current PID, `owner` = parent PID, optional
/// validated Desktop/Electron ancestor `root`).
#[cfg(target_os = "macos")]
pub fn query_current_tungstn_tree(
    running_apps: &[RunningAppInfo],
    audio_objects: &[AudioProcessObject],
    lookup: &mut LiveProcessLookup,
) -> Result<TungstnProcessTree, ScreenAudioError> {
    let self_pid = crate::ffi::current_pid();
    let owner_pid = crate::ffi::parent_pid();
    identify_tungstn_tree(self_pid, owner_pid, running_apps, audio_objects, lookup)
}

/// Returns `true` **only** when bundle-ID exclusion on macOS 26+ is safe.
///
/// Dev-mode Electron hosts carry `com.github.Electron*`; excluding that bundle ID would silence
/// unrelated Electron applications (VS Code, Discord, etc.), so this guard strictly requires
/// `packaged == true` **and** a `chat.tungstn.` bundle-ID prefix.
pub fn can_use_bundle_id_exclusion(packaged: bool, root_bundle_id: Option<&str>) -> bool {
    packaged
        && root_bundle_id.is_some_and(|bundle_id| bundle_id.starts_with(TUNGSTN_BUNDLE_ID_PREFIX))
}

/// Walk verified ancestry from `pid` upward toward PID 1 (`launchd`), returning `[self, parent, ...]`.
///
/// Stops on missing process, PID 0/1, cycle, `MAX_ANCESTRY_DEPTH`, or parent start-time inversion
/// (`parent.start_time_us > child.start_time_us`), which indicates the parent PID was recycled after
/// the child was forked.
pub fn walk_ancestry(pid: u32, lookup: &mut impl ProcessLookup) -> Vec<ProcessRecord> {
    let mut chain: Vec<ProcessRecord> = Vec::new();
    let mut visited = HashSet::new();
    let mut current_pid = pid;

    for _ in 0..MAX_ANCESTRY_DEPTH {
        if current_pid <= 1 || !visited.insert(current_pid) {
            break;
        }
        let Some(record) = lookup.lookup(current_pid) else {
            break;
        };
        if record.pid != current_pid || record.start_time_us == 0 {
            break;
        }
        if let Some(child) = chain.last() {
            // A genuine parent must have started no later than its child. A later start time means
            // the original parent exited and the kernel recycled its PID.
            if record.start_time_us > child.start_time_us {
                break;
            }
        }
        let next_pid = record.ppid;
        chain.push(record);
        if next_pid <= 1 || next_pid == current_pid {
            break;
        }
        current_pid = next_pid;
    }

    chain
}

/// Returns `true` iff `identity` is still alive with the exact same `(pid, start_time_us)`.
pub fn is_process_alive(identity: ProcessIdentity, lookup: &mut impl ProcessLookup) -> bool {
    if !identity.is_valid() {
        return false;
    }
    lookup
        .lookup(identity.pid)
        .is_some_and(|record| record.identity() == identity)
}

/// Returns `true` iff `pid` (or a verified ancestor of `pid`) matches `ancestor` with exact
/// `(pid, start_time_us)` verification.
pub fn has_verified_ancestor(
    pid: u32,
    ancestor: ProcessIdentity,
    lookup: &mut impl ProcessLookup,
) -> bool {
    if !ancestor.is_valid() || pid == 0 {
        return false;
    }
    walk_ancestry(pid, lookup)
        .iter()
        .any(|record| record.identity() == ancestor)
}

/// Returns `true` if `bundle_id` identifies Safari or Safari Technology Preview.
pub fn is_safari_bundle_id(bundle_id: Option<&str>) -> bool {
    matches!(
        bundle_id,
        Some("com.apple.Safari" | "com.apple.SafariTechnologyPreview")
    )
}

/// Returns `true` if a process represents Safari's out-of-process `com.apple.WebKit.GPU` XPC helper.
pub fn is_webkit_gpu_process(
    bundle_id: Option<&str>,
    exe_path: Option<&str>,
    comm: Option<&str>,
) -> bool {
    if bundle_id == Some(WEBKIT_GPU_BUNDLE_ID) {
        return true;
    }
    if exe_path.and_then(file_name_str) == Some(WEBKIT_GPU_BUNDLE_ID) {
        return true;
    }
    comm == Some(WEBKIT_GPU_BUNDLE_ID)
}

/// Returns `true` if a process is a macOS system audio daemon or non-GUI system helper that
/// should be excluded from selectable application candidates.
pub fn is_system_daemon(
    exe_path: Option<&str>,
    comm: Option<&str>,
    bundle_id: Option<&str>,
    is_regular_gui_app: bool,
) -> bool {
    // Keep Safari's WebKit GPU helper eligible for Safari audio attribution.
    if is_webkit_gpu_process(bundle_id, exe_path, comm) {
        return false;
    }

    if let Some(name) = exe_path.and_then(file_name_str)
        && is_known_daemon_name(name)
    {
        return true;
    }
    if let Some(name) = comm
        && is_known_daemon_name(name)
    {
        return true;
    }
    if let Some((_, app_stem)) = exe_path.and_then(extract_outermost_app_bundle)
        && is_known_daemon_name(app_stem)
    {
        return true;
    }

    if !is_regular_gui_app
        && let Some(path) = exe_path
        && SYSTEM_HELPER_PATH_PREFIXES
            .iter()
            .any(|prefix| path.starts_with(prefix))
    {
        return true;
    }

    false
}

fn is_known_daemon_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    SYSTEM_DAEMON_NAMES.iter().any(|&daemon| daemon == lower)
}

/// Identify Tungstn's self-exclusion tree from `(self_pid, owner_pid)` plus current snapshots.
pub fn identify_tungstn_tree(
    self_pid: u32,
    owner_pid: u32,
    running_apps: &[RunningAppInfo],
    audio_objects: &[AudioProcessObject],
    lookup: &mut impl ProcessLookup,
) -> Result<TungstnProcessTree, ScreenAudioError> {
    let self_record = lookup
        .lookup(self_pid)
        .filter(|r| r.identity().is_valid())
        .ok_or(ScreenAudioError::SourceExpired)?;
    let owner_record = lookup
        .lookup(owner_pid)
        .filter(|r| r.identity().is_valid())
        .ok_or(ScreenAudioError::SourceExpired)?;

    let app_by_pid: HashMap<u32, &RunningAppInfo> =
        running_apps.iter().map(|app| (app.pid, app)).collect();
    let audio_bid_by_pid: HashMap<u32, &str> = audio_objects
        .iter()
        .filter_map(|obj| obj.bundle_id.as_deref().map(|bid| (obj.pid, bid)))
        .collect();

    let owner_ancestry = walk_ancestry(owner_pid, lookup);
    let mut root = None;
    let mut root_bundle_id = None;
    let mut packaged = false;

    for ancestor in owner_ancestry.iter().skip(1) {
        let workspace_app = app_by_pid
            .get(&ancestor.pid)
            .copied()
            .filter(|app| app.start_time_us == ancestor.start_time_us);
        let bundle_id = workspace_app
            .and_then(|app| app.bundle_id.as_deref())
            .or_else(|| audio_bid_by_pid.get(&ancestor.pid).copied());

        if let Some(bid) = bundle_id {
            if bid.starts_with(TUNGSTN_BUNDLE_ID_PREFIX) {
                root = Some(ancestor.identity());
                root_bundle_id = Some(bid.to_owned());
                packaged = true;
                break;
            }
            if is_dev_electron_bundle_id(bid) {
                root = Some(ancestor.identity());
                root_bundle_id = Some(bid.to_owned());
                packaged = false;
                break;
            }
            // Any other identified regular GUI app (e.g., Terminal, VS Code, Ghostty) is a
            // launcher/IDE, not Tungstn Desktop — stop walking so we never exclude the user's IDE.
            if workspace_app
                .is_some_and(|app| app.activation_policy == AppActivationPolicy::Regular)
            {
                break;
            }
            continue;
        }

        if is_unbundled_tungstn_or_electron_host(ancestor) {
            root = Some(ancestor.identity());
            root_bundle_id = None;
            packaged = false;
            break;
        }

        if workspace_app.is_some_and(|app| app.activation_policy == AppActivationPolicy::Regular) {
            break;
        }
    }

    Ok(TungstnProcessTree {
        self_process: self_record.identity(),
        owner: owner_record.identity(),
        root,
        root_bundle_id,
        packaged,
    })
}

fn is_dev_electron_bundle_id(bundle_id: &str) -> bool {
    bundle_id == "com.github.Electron" || bundle_id.starts_with("com.github.Electron.")
}

fn is_unbundled_tungstn_or_electron_host(record: &ProcessRecord) -> bool {
    if let Some(path) = record.exe_path.as_deref() {
        if let Some((_, stem)) = extract_outermost_app_bundle(path) {
            let lower = stem.to_ascii_lowercase();
            if lower.contains("tungstn") || lower == "electron" {
                return true;
            }
        }
        if let Some(name) = file_name_str(path)
            && name.to_ascii_lowercase().contains("tungstn")
        {
            return true;
        }
    }
    record
        .comm
        .as_deref()
        .is_some_and(|comm| comm.to_ascii_lowercase().contains("tungstn"))
}

/// Returns `true` when `pid` belongs to Tungstn's own process tree or carries a `chat.tungstn.`
/// bundle identifier.
pub fn is_in_tungstn_tree(
    pid: u32,
    bundle_id: Option<&str>,
    tree: &TungstnProcessTree,
    lookup: &mut impl ProcessLookup,
) -> bool {
    if bundle_id.is_some_and(|bid| bid.starts_with(TUNGSTN_BUNDLE_ID_PREFIX)) {
        return true;
    }
    let chain = walk_ancestry(pid, lookup);
    chain.iter().any(|record| {
        let id = record.identity();
        id == tree.self_process || id == tree.owner || tree.root == Some(id)
    })
}

/// Resolve all Core Audio process `AudioObjectID`s to exclude for `SystemOutput` capture.
///
/// Matches every object whose verified ancestor chain reaches `self_identity`, `owner`, or `root`
/// (with exact `(pid, start_time_us)` matching). Safe to call both at initial tap creation and on
/// every `kAudioHardwarePropertyProcessObjectList` notification.
pub fn resolve_excluded_audio_objects(
    audio_objects: &[AudioProcessObject],
    lookup: &mut impl ProcessLookup,
    self_identity: ProcessIdentity,
    owner: ProcessIdentity,
    root: Option<ProcessIdentity>,
) -> Vec<u32> {
    let mut excluded = Vec::new();
    for obj in audio_objects {
        let chain = walk_ancestry(obj.pid, lookup);
        let in_tree = chain.iter().any(|record| {
            let id = record.identity();
            (self_identity.is_valid() && id == self_identity)
                || (owner.is_valid() && id == owner)
                || root.is_some_and(|root_id| root_id.is_valid() && id == root_id)
        });
        if in_tree {
            excluded.push(obj.object_id);
        }
    }
    excluded.sort_unstable();
    excluded.dedup();
    excluded
}

/// Resolve all Core Audio process `AudioObjectID`s belonging to a selected application target.
///
/// Includes `target_root` and all verified descendants, plus `com.apple.WebKit.GPU` XPC helpers
/// when `target_bundle_id` is Safari (`com.apple.Safari` / `com.apple.SafariTechnologyPreview`).
pub fn resolve_target_app_audio_objects(
    audio_objects: &[AudioProcessObject],
    lookup: &mut impl ProcessLookup,
    target_root: ProcessIdentity,
    target_bundle_id: Option<&str>,
) -> Vec<u32> {
    if !target_root.is_valid() {
        return Vec::new();
    }
    let safari = is_safari_bundle_id(target_bundle_id);
    let mut included = Vec::new();

    for obj in audio_objects {
        if has_verified_ancestor(obj.pid, target_root, lookup) {
            included.push(obj.object_id);
            continue;
        }
        if safari {
            let record = lookup.lookup(obj.pid);
            let exe_path = record.as_ref().and_then(|r| r.exe_path.as_deref());
            let comm = record.as_ref().and_then(|r| r.comm.as_deref());
            if is_webkit_gpu_process(obj.bundle_id.as_deref(), exe_path, comm) {
                included.push(obj.object_id);
            }
        }
    }

    included.sort_unstable();
    included.dedup();
    included
}

/// Group Core Audio process objects upward to their owning applications and merge with regular
/// `NSWorkspace` GUI apps, filtering out macOS system daemons and Tungstn's own process tree.
pub fn group_applications(
    audio_objects: &[AudioProcessObject],
    running_apps: &[RunningAppInfo],
    tree: &TungstnProcessTree,
    lookup: &mut impl ProcessLookup,
) -> Vec<GroupedApplication> {
    let app_by_pid: HashMap<u32, &RunningAppInfo> =
        running_apps.iter().map(|app| (app.pid, app)).collect();

    let mut groups: HashMap<ProcessIdentity, GroupedApplication> = HashMap::new();
    let mut safari_root: Option<ProcessIdentity> = None;

    // 1. Seed regular GUI applications (so idle apps like Firefox before audio init are selectable).
    for app in running_apps {
        if app.activation_policy != AppActivationPolicy::Regular || !app.identity().is_valid() {
            continue;
        }
        if is_in_tungstn_tree(app.pid, app.bundle_id.as_deref(), tree, lookup) {
            continue;
        }
        if is_system_daemon(
            app.exe_path.as_deref(),
            app.localized_name.as_deref(),
            app.bundle_id.as_deref(),
            true,
        ) {
            continue;
        }

        let label = resolve_app_label(
            app.localized_name.as_deref(),
            app.exe_path.as_deref(),
            None,
            app.bundle_id.as_deref(),
            app.pid,
        );
        if is_safari_bundle_id(app.bundle_id.as_deref()) && safari_root.is_none() {
            safari_root = Some(app.identity());
        }
        groups
            .entry(app.identity())
            .or_insert_with(|| GroupedApplication {
                root: app.identity(),
                label,
                bundle_id: app.bundle_id.clone(),
                audio_object_ids: Vec::new(),
                is_running_output: false,
            });
    }

    // 2. Group Core Audio process objects upward to owning GUI apps or outermost `.app` roots.
    for obj in audio_objects {
        let Some(record) = lookup.lookup(obj.pid) else {
            continue;
        };
        if !record.identity().is_valid() {
            continue;
        }
        if is_in_tungstn_tree(obj.pid, obj.bundle_id.as_deref(), tree, lookup) {
            continue;
        }

        // Associate `com.apple.WebKit.GPU` (ppid=1 XPC) with Safari if Safari is running.
        if is_webkit_gpu_process(
            obj.bundle_id.as_deref(),
            record.exe_path.as_deref(),
            record.comm.as_deref(),
        ) {
            if let Some(safari_id) = safari_root
                && let Some(group) = groups.get_mut(&safari_id)
            {
                if !group.audio_object_ids.contains(&obj.object_id) {
                    group.audio_object_ids.push(obj.object_id);
                }
                group.is_running_output |= obj.is_running_output;
            }
            continue;
        }

        let chain = walk_ancestry(obj.pid, lookup);
        if chain.is_empty() {
            continue;
        }

        let (root_record, root_workspace) = resolve_owning_root(&chain, &app_by_pid);
        let root_bundle_id = root_workspace
            .and_then(|app| app.bundle_id.clone())
            .or_else(|| {
                if root_record.pid == obj.pid {
                    obj.bundle_id.clone()
                } else {
                    None
                }
            });

        if is_in_tungstn_tree(root_record.pid, root_bundle_id.as_deref(), tree, lookup) {
            continue;
        }

        let root_is_regular =
            root_workspace.is_some_and(|app| app.activation_policy == AppActivationPolicy::Regular);
        if is_system_daemon(
            root_record.exe_path.as_deref(),
            root_record.comm.as_deref(),
            root_bundle_id.as_deref(),
            root_is_regular,
        ) {
            continue;
        }
        if root_record.pid == record.pid
            && is_system_daemon(
                record.exe_path.as_deref(),
                record.comm.as_deref(),
                obj.bundle_id.as_deref(),
                root_is_regular,
            )
        {
            continue;
        }

        let label = resolve_app_label(
            root_workspace.and_then(|app| app.localized_name.as_deref()),
            root_record.exe_path.as_deref(),
            root_record.comm.as_deref(),
            root_bundle_id.as_deref(),
            root_record.pid,
        );

        let entry = groups
            .entry(root_record.identity())
            .or_insert_with(|| GroupedApplication {
                root: root_record.identity(),
                label,
                bundle_id: root_bundle_id.clone(),
                audio_object_ids: Vec::new(),
                is_running_output: false,
            });
        if entry.bundle_id.is_none() && root_bundle_id.is_some() {
            entry.bundle_id = root_bundle_id;
        }
        if !entry.audio_object_ids.contains(&obj.object_id) {
            entry.audio_object_ids.push(obj.object_id);
        }
        entry.is_running_output |= obj.is_running_output;
    }

    let mut result: Vec<GroupedApplication> = groups.into_values().collect();
    for app in &mut result {
        app.audio_object_ids.sort_unstable();
        app.audio_object_ids.dedup();
    }
    result.sort_by(|a, b| {
        b.is_running_output
            .cmp(&a.is_running_output)
            .then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.root.pid.cmp(&b.root.pid))
            .then_with(|| a.root.start_time_us.cmp(&b.root.start_time_us))
    });
    result
}

fn resolve_owning_root<'a>(
    chain: &'a [ProcessRecord],
    app_by_pid: &'a HashMap<u32, &'a RunningAppInfo>,
) -> (&'a ProcessRecord, Option<&'a RunningAppInfo>) {
    // 1. Prefer the nearest ancestor (including self) registered as a Regular GUI app.
    for record in chain {
        if let Some(app) = app_by_pid
            .get(&record.pid)
            .copied()
            .filter(|app| app.start_time_us == record.start_time_us)
            && app.activation_policy == AppActivationPolicy::Regular
        {
            return (record, Some(app));
        }
    }

    // 2. Fall back to the highest ancestor sharing the same outermost `.app` bundle.
    if let Some((leaf_bundle, _)) = chain[0]
        .exe_path
        .as_deref()
        .and_then(extract_outermost_app_bundle)
    {
        let mut chosen = &chain[0];
        for record in chain.iter().skip(1) {
            if let Some((anc_bundle, _)) = record
                .exe_path
                .as_deref()
                .and_then(extract_outermost_app_bundle)
                && anc_bundle == leaf_bundle
            {
                chosen = record;
            }
        }
        let ws = app_by_pid
            .get(&chosen.pid)
            .copied()
            .filter(|app| app.start_time_us == chosen.start_time_us);
        return (chosen, ws);
    }

    // 3. Standalone process (e.g., accessory app or CLI media player).
    let leaf = &chain[0];
    let ws = app_by_pid
        .get(&leaf.pid)
        .copied()
        .filter(|app| app.start_time_us == leaf.start_time_us);
    (leaf, ws)
}

/// Extract `(outermost_app_path, app_name_stem)` from a macOS executable path.
///
/// For `/Applications/Discord.app/Contents/Frameworks/Discord Helper.app/Contents/MacOS/Discord Helper`,
/// returns `Some(("/Applications/Discord.app", "Discord"))`.
pub(crate) fn extract_outermost_app_bundle(exe_path: &str) -> Option<(&str, &str)> {
    let idx = exe_path.find(".app/").or_else(|| {
        exe_path
            .ends_with(".app")
            .then(|| exe_path.len().saturating_sub(4))
    })?;
    let bundle_path = &exe_path[..idx + 4];
    let bundle_file = bundle_path.rsplit('/').next()?;
    let stem = bundle_file.strip_suffix(".app")?;
    (!stem.is_empty()).then_some((bundle_path, stem))
}

fn file_name_str(path: &str) -> Option<&str> {
    Path::new(path).file_name()?.to_str()
}

fn resolve_app_label(
    localized_name: Option<&str>,
    exe_path: Option<&str>,
    comm: Option<&str>,
    bundle_id: Option<&str>,
    pid: u32,
) -> String {
    let raw = localized_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            exe_path
                .and_then(extract_outermost_app_bundle)
                .map(|(_, stem)| stem)
        })
        .or_else(|| exe_path.and_then(file_name_str))
        .or_else(|| comm.filter(|s| !s.trim().is_empty()))
        .or_else(|| bundle_id.filter(|s| !s.trim().is_empty()));

    match raw {
        Some(name) => name.trim().chars().take(120).collect(),
        None => format!("Application (PID {pid})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc_rec(
        pid: u32,
        ppid: u32,
        start_time_us: u64,
        exe_path: &str,
        comm: &str,
    ) -> ProcessRecord {
        ProcessRecord {
            pid,
            ppid,
            start_time_us,
            exe_path: Some(exe_path.to_owned()),
            comm: Some(comm.to_owned()),
        }
    }

    fn regular_app(
        pid: u32,
        start_time_us: u64,
        bundle_id: &str,
        name: &str,
        exe_path: &str,
    ) -> RunningAppInfo {
        RunningAppInfo {
            pid,
            start_time_us,
            activation_policy: AppActivationPolicy::Regular,
            bundle_id: Some(bundle_id.to_owned()),
            localized_name: Some(name.to_owned()),
            exe_path: Some(exe_path.to_owned()),
        }
    }

    #[test]
    fn ancestry_walker_stops_on_cycles_and_recycled_parent_pids() {
        let mut table = HashMap::new();
        // Cycle: 10 -> 20 -> 10.
        table.insert(10, proc_rec(10, 20, 100, "/bin/a", "a"));
        table.insert(20, proc_rec(20, 10, 100, "/bin/b", "b"));
        let cycle_chain = walk_ancestry(10, &mut table);
        assert_eq!(
            cycle_chain.iter().map(|r| r.pid).collect::<Vec<_>>(),
            vec![10, 20]
        );

        // PID reuse: child 40 started at t=500, parent PID 30 was recycled at t=900 (> 500).
        table.insert(30, proc_rec(30, 1, 900, "/bin/new", "new"));
        table.insert(40, proc_rec(40, 30, 500, "/bin/child", "child"));
        let reused_chain = walk_ancestry(40, &mut table);
        assert_eq!(
            reused_chain.iter().map(|r| r.pid).collect::<Vec<_>>(),
            vec![40]
        );
        assert!(!has_verified_ancestor(
            40,
            ProcessIdentity {
                pid: 30,
                start_time_us: 900
            },
            &mut table
        ));
    }

    #[test]
    fn pid_reuse_is_rejected_by_target_and_exclusion_resolvers() {
        let mut table = HashMap::new();
        // Recycled PID 500 has a newer start_time_us (2000 instead of original 1000).
        table.insert(
            500,
            proc_rec(
                500,
                1,
                2000,
                "/Applications/Music.app/Contents/MacOS/Music",
                "Music",
            ),
        );
        let audio = vec![AudioProcessObject {
            object_id: 99,
            pid: 500,
            bundle_id: Some("com.apple.Music".to_owned()),
            is_running_output: true,
        }];

        let stale_target = ProcessIdentity {
            pid: 500,
            start_time_us: 1000,
        };
        assert!(!is_process_alive(stale_target, &mut table));
        assert!(
            resolve_target_app_audio_objects(&audio, &mut table, stale_target, None).is_empty()
        );

        let stale_owner = ProcessIdentity {
            pid: 500,
            start_time_us: 1000,
        };
        assert!(
            resolve_excluded_audio_objects(
                &audio,
                &mut table,
                ProcessIdentity {
                    pid: 999,
                    start_time_us: 1500
                },
                stale_owner,
                None,
            )
            .is_empty()
        );
    }

    #[test]
    fn dev_mode_electron_guard_never_allows_bundle_id_exclusion() {
        assert!(!can_use_bundle_id_exclusion(
            false,
            Some("com.github.Electron")
        ));
        assert!(!can_use_bundle_id_exclusion(
            true,
            Some("com.github.Electron")
        ));
        assert!(!can_use_bundle_id_exclusion(
            true,
            Some("com.github.Electron.helper")
        ));
        assert!(!can_use_bundle_id_exclusion(
            false,
            Some("chat.tungstn.desktop")
        ));
        assert!(!can_use_bundle_id_exclusion(true, None));
        assert!(!can_use_bundle_id_exclusion(true, Some("chat.tungstn")));
        assert!(can_use_bundle_id_exclusion(
            true,
            Some("chat.tungstn.desktop")
        ));
        assert!(can_use_bundle_id_exclusion(
            true,
            Some("chat.tungstn.desktop.dev")
        ));
    }

    #[test]
    fn tungstn_tree_handles_packaged_dev_electron_and_vscode_terminal() {
        // 1. Packaged Tungstn Desktop.app -> Tungstn Node.app -> tungstn-video-worker
        let mut packaged_table = HashMap::new();
        packaged_table.insert(
            100,
            proc_rec(
                100,
                1,
                1000,
                "/Applications/Tungstn Desktop.app/Contents/MacOS/Tungstn Desktop",
                "Tungstn Desktop",
            ),
        );
        packaged_table.insert(
            101,
            proc_rec(
                101,
                100,
                1100,
                "/Applications/Tungstn Desktop.app/Contents/Resources/Tungstn Node.app/Contents/MacOS/tungstn-node",
                "tungstn-node",
            ),
        );
        packaged_table.insert(
            102,
            proc_rec(
                102,
                101,
                1200,
                "/Applications/Tungstn Desktop.app/Contents/Resources/Tungstn Node.app/Contents/MacOS/tungstn-video-worker",
                "tungstn-video-worker",
            ),
        );
        packaged_table.insert(
            103,
            proc_rec(
                103,
                100,
                1300,
                "/Applications/Tungstn Desktop.app/Contents/Frameworks/Tungstn Desktop Helper.app/Contents/MacOS/Tungstn Desktop Helper",
                "Tungstn Desktop Helper",
            ),
        );
        let apps = vec![regular_app(
            100,
            1000,
            "chat.tungstn.desktop",
            "Tungstn",
            "/Applications/Tungstn Desktop.app/Contents/MacOS/Tungstn Desktop",
        )];
        let audio = vec![
            AudioProcessObject {
                object_id: 123,
                pid: 101,
                bundle_id: Some("chat.tungstn.desktop.node".to_owned()),
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 121,
                pid: 103,
                bundle_id: Some("chat.tungstn.desktop.helper".to_owned()),
                is_running_output: false,
            },
        ];

        let tree = identify_tungstn_tree(102, 101, &apps, &audio, &mut packaged_table)
            .expect("packaged tree");
        assert!(tree.packaged);
        assert_eq!(
            tree.root,
            Some(ProcessIdentity {
                pid: 100,
                start_time_us: 1000
            })
        );
        assert_eq!(tree.root_bundle_id.as_deref(), Some("chat.tungstn.desktop"));
        assert!(can_use_bundle_id_exclusion(
            tree.packaged,
            tree.root_bundle_id.as_deref()
        ));
        assert_eq!(
            resolve_excluded_audio_objects(
                &audio,
                &mut packaged_table,
                tree.self_process,
                tree.owner,
                tree.root,
            ),
            vec![121, 123]
        );

        // 2. Dev mode: Terminal -> Electron (com.github.Electron) -> tungstn-node -> worker
        //    plus unrelated Discord Electron app that MUST NOT be excluded.
        let mut dev_table = HashMap::new();
        dev_table.insert(
            10,
            proc_rec(
                10,
                1,
                100,
                "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
                "Terminal",
            ),
        );
        dev_table.insert(
            200,
            proc_rec(
                200,
                10,
                2000,
                "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
                "Electron",
            ),
        );
        dev_table.insert(
            201,
            proc_rec(
                201,
                200,
                2100,
                "/repo/target/debug/Tungstn Node Dev.app/Contents/MacOS/tungstn-node",
                "tungstn-node",
            ),
        );
        dev_table.insert(
            202,
            proc_rec(
                202,
                201,
                2200,
                "/repo/target/debug/Tungstn Node Dev.app/Contents/MacOS/tungstn-video-worker",
                "tungstn-video-worker",
            ),
        );
        dev_table.insert(
            203,
            proc_rec(203, 200, 2300, "/repo/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper", "Electron Helper"),
        );
        // Unrelated Electron app (VS Code)
        dev_table.insert(
            300,
            proc_rec(
                300,
                1,
                1500,
                "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
                "Electron",
            ),
        );
        let dev_apps = vec![
            regular_app(
                10,
                100,
                "com.apple.Terminal",
                "Terminal",
                "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
            ),
            regular_app(
                200,
                2000,
                "com.github.Electron",
                "Electron",
                "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
            regular_app(
                300,
                1500,
                "com.microsoft.VSCode",
                "Visual Studio Code",
                "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
            ),
        ];
        let dev_audio = vec![
            AudioProcessObject {
                object_id: 210,
                pid: 201,
                bundle_id: Some("chat.tungstn.desktop.node.dev".to_owned()),
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 211,
                pid: 203,
                bundle_id: Some("com.github.Electron.helper".to_owned()),
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 310,
                pid: 300,
                bundle_id: Some("com.microsoft.VSCode".to_owned()),
                is_running_output: false,
            },
        ];

        let dev_tree = identify_tungstn_tree(202, 201, &dev_apps, &dev_audio, &mut dev_table)
            .expect("dev tree");
        assert!(!dev_tree.packaged);
        assert_eq!(
            dev_tree.root,
            Some(ProcessIdentity {
                pid: 200,
                start_time_us: 2000
            })
        );
        assert!(!can_use_bundle_id_exclusion(
            dev_tree.packaged,
            dev_tree.root_bundle_id.as_deref()
        ));
        assert_eq!(
            resolve_excluded_audio_objects(
                &dev_audio,
                &mut dev_table,
                dev_tree.self_process,
                dev_tree.owner,
                dev_tree.root,
            ),
            vec![210, 211]
        );

        // 3. Running cargo test inside VS Code integrated terminal must NOT treat VS Code as root.
        let mut vscode_table = HashMap::new();
        vscode_table.insert(
            300,
            proc_rec(
                300,
                1,
                1000,
                "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
                "Electron",
            ),
        );
        vscode_table.insert(301, proc_rec(301, 300, 1100, "/bin/zsh", "zsh"));
        vscode_table.insert(302, proc_rec(302, 301, 1200, "/usr/bin/cargo", "cargo"));
        vscode_table.insert(
            303,
            proc_rec(303, 302, 1300, "/repo/target/debug/deps/test", "test"),
        );
        let vscode_apps = vec![regular_app(
            300,
            1000,
            "com.microsoft.VSCode",
            "Visual Studio Code",
            "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
        )];
        let vscode_tree = identify_tungstn_tree(303, 302, &vscode_apps, &[], &mut vscode_table)
            .expect("vscode tree");
        assert_eq!(vscode_tree.root, None);
        assert!(!vscode_tree.packaged);
    }

    #[test]
    fn groups_multiprocess_apps_filters_daemons_and_attaches_safari_webkit_gpu() {
        let mut table = HashMap::new();
        // Tungstn tree
        table.insert(
            10,
            proc_rec(
                10,
                1,
                100,
                "/Applications/Tungstn Desktop.app/Contents/MacOS/Tungstn Desktop",
                "Tungstn Desktop",
            ),
        );
        table.insert(11, proc_rec(11, 10, 110, "/Applications/Tungstn Desktop.app/Contents/Resources/Tungstn Node.app/Contents/MacOS/tungstn-node", "tungstn-node"));
        table.insert(12, proc_rec(12, 11, 120, "/Applications/Tungstn Desktop.app/Contents/Resources/Tungstn Node.app/Contents/MacOS/tungstn-video-worker", "tungstn-video-worker"));

        // Discord + 2 helpers
        table.insert(
            200,
            proc_rec(
                200,
                1,
                2000,
                "/Applications/Discord.app/Contents/MacOS/Discord",
                "Discord",
            ),
        );
        table.insert(201, proc_rec(201, 200, 2010, "/Applications/Discord.app/Contents/Frameworks/Discord Helper.app/Contents/MacOS/Discord Helper", "Discord Helper"));
        table.insert(202, proc_rec(202, 200, 2020, "/Applications/Discord.app/Contents/Frameworks/Discord Helper (Renderer).app/Contents/MacOS/Discord Helper", "Discord Helper"));

        // Idle Firefox (no audio object)
        table.insert(
            300,
            proc_rec(
                300,
                1,
                3000,
                "/Applications/Firefox.app/Contents/MacOS/firefox",
                "firefox",
            ),
        );

        // Safari + launchd-parented com.apple.WebKit.GPU (ppid=1)
        table.insert(400, proc_rec(400, 1, 4000, "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari", "Safari"));
        table.insert(401, proc_rec(401, 1, 4050, "/System/Volumes/Preboot/Cryptexes/OS/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU", "com.apple.WebKit.GPU"));

        // System daemons (must be filtered)
        table.insert(
            500,
            proc_rec(500, 1, 50, "/usr/sbin/coreaudiod", "coreaudiod"),
        );
        table.insert(
            501,
            proc_rec(501, 1, 51, "/usr/libexec/audiomxd", "audiomxd"),
        );
        table.insert(
            502,
            proc_rec(
                502,
                1,
                52,
                "/System/Library/CoreServices/PowerChime.app/Contents/MacOS/PowerChime",
                "PowerChime",
            ),
        );
        table.insert(503, proc_rec(503, 1, 53, "/usr/libexec/replayd", "replayd"));
        table.insert(
            504,
            proc_rec(
                504,
                1,
                54,
                "/System/Library/CoreServices/SystemUIServer.app/Contents/MacOS/SystemUIServer",
                "SystemUIServer",
            ),
        );

        let running_apps = vec![
            regular_app(
                10,
                100,
                "chat.tungstn.desktop",
                "Tungstn",
                "/Applications/Tungstn Desktop.app/Contents/MacOS/Tungstn Desktop",
            ),
            regular_app(
                200,
                2000,
                "com.hnc.Discord",
                "Discord",
                "/Applications/Discord.app/Contents/MacOS/Discord",
            ),
            regular_app(
                300,
                3000,
                "org.mozilla.firefox",
                "Firefox",
                "/Applications/Firefox.app/Contents/MacOS/firefox",
            ),
            regular_app(
                400,
                4000,
                "com.apple.Safari",
                "Safari",
                "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari",
            ),
        ];

        let audio_objects = vec![
            AudioProcessObject {
                object_id: 1,
                pid: 11,
                bundle_id: Some("chat.tungstn.desktop.node".to_owned()),
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 20,
                pid: 201,
                bundle_id: Some("com.hnc.Discord.helper".to_owned()),
                is_running_output: false,
            },
            AudioProcessObject {
                object_id: 21,
                pid: 202,
                bundle_id: Some("com.hnc.Discord.helper".to_owned()),
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 40,
                pid: 401,
                bundle_id: Some("com.apple.WebKit.GPU".to_owned()),
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 50,
                pid: 500,
                bundle_id: None,
                is_running_output: true,
            },
            AudioProcessObject {
                object_id: 51,
                pid: 501,
                bundle_id: None,
                is_running_output: false,
            },
            AudioProcessObject {
                object_id: 52,
                pid: 502,
                bundle_id: Some("com.apple.PowerChime".to_owned()),
                is_running_output: false,
            },
            AudioProcessObject {
                object_id: 53,
                pid: 503,
                bundle_id: None,
                is_running_output: false,
            },
            AudioProcessObject {
                object_id: 54,
                pid: 504,
                bundle_id: Some("com.apple.systemuiserver".to_owned()),
                is_running_output: false,
            },
        ];

        let tree =
            identify_tungstn_tree(12, 11, &running_apps, &audio_objects, &mut table).expect("tree");
        let grouped = group_applications(&audio_objects, &running_apps, &tree, &mut table);

        // Expect: Discord (active), Safari (active via WebKit.GPU), Firefox (idle).
        // Zero daemons, zero Tungstn processes!
        assert_eq!(grouped.len(), 3);

        assert_eq!(grouped[0].label, "Discord");
        assert!(grouped[0].is_running_output);
        assert_eq!(grouped[0].audio_object_ids, vec![20, 21]);
        assert_eq!(grouped[0].root.pid, 200);

        assert_eq!(grouped[1].label, "Safari");
        assert!(grouped[1].is_running_output);
        assert_eq!(grouped[1].audio_object_ids, vec![40]);
        assert_eq!(grouped[1].root.pid, 400);

        assert_eq!(grouped[2].label, "Firefox");
        assert!(!grouped[2].is_running_output);
        assert!(grouped[2].audio_object_ids.is_empty());
        assert_eq!(grouped[2].root.pid, 300);

        // Target resolver must match the exact same objects for Discord and Safari!
        assert_eq!(
            resolve_target_app_audio_objects(
                &audio_objects,
                &mut table,
                grouped[0].root,
                grouped[0].bundle_id.as_deref()
            ),
            vec![20, 21]
        );
        assert_eq!(
            resolve_target_app_audio_objects(
                &audio_objects,
                &mut table,
                grouped[1].root,
                grouped[1].bundle_id.as_deref()
            ),
            vec![40]
        );
        assert!(
            resolve_target_app_audio_objects(
                &audio_objects,
                &mut table,
                grouped[2].root,
                grouped[2].bundle_id.as_deref()
            )
            .is_empty()
        );
    }
}

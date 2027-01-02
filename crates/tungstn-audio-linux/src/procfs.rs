//! Verified Linux `/proc` process-tree inspection for fail-closed Tungstn echo exclusion.

use std::{env, fs, os::linux::fs::MetadataExt, path::Path};

use thiserror::Error;

/// Optional environment variable carrying the decimal PID of the Electron host process.
pub(crate) const ENV_HOST_PID: &str = "TUNGSTN_AUDIO_HOST_PID";

/// Optional environment variable carrying the per-instance hex token stamped onto
/// `tungstn-node`'s PulseAudio playback streams as `tungstn.instance_id`.
pub(crate) const ENV_INSTANCE_ID: &str = "TUNGSTN_AUDIO_INSTANCE_ID";

/// Standard PulseAudio client server override environment variable.
pub(crate) const ENV_PULSE_SERVER: &str = "PULSE_SERVER";

/// Maximum process ancestry traversal depth to bound cycles and pathological hierarchies.
const MAX_ANCESTRY_DEPTH: usize = 64;

/// Maximum accepted length of `TUNGSTN_AUDIO_INSTANCE_ID`.
const MAX_INSTANCE_ID_LEN: usize = 64;

/// Packaged desktop host binary basename adopted automatically when `TUNGSTN_AUDIO_HOST_PID`
/// is unset.
const PACKAGED_DESKTOP_BASENAME: &str = "tungstn-desktop";

/// Anti-PID-reuse identity of a Linux process: `(pid, starttime_ticks)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct ProcessIdentity {
    pub pid: u32,
    pub start_ticks: u64,
}

/// Device/inode identity of a process executable (`/proc/<pid>/exe`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ExeIdentity {
    pub dev: u64,
    pub ino: u64,
}

/// Verified Electron/desktop root process paired with its executable identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct RootProcessIdentity {
    pub process: ProcessIdentity,
    pub exe_identity: ExeIdentity,
}

/// Snapshot of a single `/proc/<pid>` entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ProcessRecord {
    pub pid: u32,
    pub ppid: u32,
    pub start_ticks: u64,
    pub real_uid: u32,
    pub exe_identity: Option<ExeIdentity>,
    pub exe_basename: Option<String>,
}

impl ProcessRecord {
    pub(crate) const fn identity(&self) -> ProcessIdentity {
        ProcessIdentity {
            pid: self.pid,
            start_ticks: self.start_ticks,
        }
    }
}

/// Verified Tungstn process ownership tree used for Layer 1 & Layer 2 echo exclusion.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TungstnProcessTree {
    pub self_process: ProcessIdentity,
    pub self_uid: u32,
    pub owner: ProcessIdentity,
    pub root: Option<RootProcessIdentity>,
    pub instance_id: Option<String>,
    pub host_is_flatpak: bool,
}

/// Classification outcome when matching a candidate PID against [`TungstnProcessTree`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProcessMatchOutcome {
    /// Verified ancestry reached `self_process` or `owner`; exclude unconditionally.
    ExcludedSelfOrOwner,
    /// Verified ancestry reached `root` and the leaf executable matches `root` or is unreadable.
    ExcludedRootSameOrUnreadableExe,
    /// Verified non-Tungstn process with matching UID.
    NotExcluded,
    /// Process could not be read from `/proc`, had a mismatched UID, or invalid start ticks.
    UnverifiedProcess,
}

/// Errors encountered while verifying Tungstn's own process tree.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub(crate) enum ProcessTreeError {
    #[error("failed to read current worker process entry from /proc")]
    SelfUnreadable,
    #[error("failed to verify parent owner process for echo exclusion")]
    OwnerUnverified,
    #[error(
        "TUNGSTN_AUDIO_HOST_PID could not be verified as a same-UID ancestor with readable exe"
    )]
    InvalidHostPid,
    #[error("TUNGSTN_AUDIO_INSTANCE_ID has an invalid format")]
    InvalidInstanceId,
}

/// Abstraction over `/proc` reads so process-tree security logic is unit-testable without live PIDs.
pub(crate) trait ProcfsReader {
    fn read_process(&self, pid: u32) -> Option<ProcessRecord>;
}

/// Live Linux `/proc` reader using safe standard-library filesystem APIs only.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct LiveProcfsReader;

impl ProcfsReader for LiveProcfsReader {
    fn read_process(&self, pid: u32) -> Option<ProcessRecord> {
        if pid == 0 {
            return None;
        }
        let stat_contents = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (parsed_pid, ppid, start_ticks) = parse_proc_stat(&stat_contents)?;
        if parsed_pid != pid || start_ticks == 0 {
            return None;
        }

        let status_contents = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        let real_uid = parse_proc_status_real_uid(&status_contents)?;

        let exe_path = format!("/proc/{pid}/exe");
        let exe_identity = fs::metadata(&exe_path).ok().map(|meta| ExeIdentity {
            dev: meta.st_dev(),
            ino: meta.st_ino(),
        });
        let exe_basename = fs::read_link(&exe_path)
            .ok()
            .and_then(|target| extract_exe_basename(&target));

        Some(ProcessRecord {
            pid,
            ppid,
            start_ticks,
            real_uid,
            exe_identity,
            exe_basename,
        })
    }
}

/// Parse `(pid, ppid, start_ticks)` from `/proc/<pid>/stat`.
///
/// Locates the **last** `')'` delimiter so arbitrary `comm` strings containing spaces,
/// newlines, or nested parentheses cannot shift downstream field indices.
pub(crate) fn parse_proc_stat(contents: &str) -> Option<(u32, u32, u64)> {
    let trimmed = contents.trim();
    let open_paren = trimmed.find('(')?;
    let close_paren = trimmed.rfind(')')?;
    if close_paren <= open_paren {
        return None;
    }

    let pid: u32 = trimmed[..open_paren].trim().parse().ok()?;
    if pid == 0 {
        return None;
    }

    let after_comm = trimmed.get(close_paren + 1..)?.trim_start();
    let mut fields = after_comm.split_whitespace();
    // Field 3 is `state`, field 4 is `ppid` (index 1), field 22 is `starttime` (index 19).
    let _state = fields.next()?;
    let ppid: u32 = fields.next()?.parse().ok()?;
    // After consuming indices 0 and 1, index 19 is 17 items further ahead (`nth(17)`).
    let start_ticks: u64 = fields.nth(17)?.parse().ok()?;
    if start_ticks == 0 {
        return None;
    }
    Some((pid, ppid, start_ticks))
}

/// Parse the real UID (first column of the `Uid:` line) from `/proc/<pid>/status`.
pub(crate) fn parse_proc_status_real_uid(contents: &str) -> Option<u32> {
    for line in contents.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            let real_uid = rest.split_whitespace().next()?;
            return real_uid.parse().ok();
        }
    }
    None
}

/// Extract the executable basename from a path or `/proc/<pid>/exe` symlink target,
/// stripping Linux's `" (deleted)"` suffix when a running binary was unlinked on disk.
pub(crate) fn extract_exe_basename(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
    let cleaned = raw.strip_suffix(" (deleted)").unwrap_or(raw);
    Path::new(cleaned)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// Walk verified same-UID ancestry from `start_pid` up to depth 64.
///
/// Stops immediately on PID `<= 1`, cycles, UID mismatch, missing `/proc`, invalid `start_ticks`,
/// or **start-time inversion** (`parent.start_ticks > child.start_ticks`, blocking PID reuse).
pub(crate) fn walk_ancestry(
    start_pid: u32,
    expected_uid: u32,
    reader: &impl ProcfsReader,
) -> Vec<ProcessRecord> {
    let mut ancestry: Vec<ProcessRecord> = Vec::new();
    let mut visited = Vec::new();
    let mut current_pid = start_pid;

    for _ in 0..MAX_ANCESTRY_DEPTH {
        if current_pid <= 1 || visited.contains(&current_pid) {
            break;
        }
        let Some(record) = reader.read_process(current_pid) else {
            break;
        };
        if record.pid != current_pid || record.real_uid != expected_uid || record.start_ticks == 0 {
            break;
        }
        if let Some(child) = ancestry.last()
            && record.start_ticks > child.start_ticks
        {
            // Anti-PID-reuse: a true parent cannot have started strictly after its child.
            break;
        }
        visited.push(current_pid);
        let next_pid = record.ppid;
        ancestry.push(record);
        if next_pid <= 1 || next_pid == current_pid {
            break;
        }
        current_pid = next_pid;
    }

    ancestry
}

/// Validate and normalize an optional `TUNGSTN_AUDIO_INSTANCE_ID` token.
pub(crate) fn validate_instance_id(raw: Option<&str>) -> Result<Option<String>, ProcessTreeError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() > MAX_INSTANCE_ID_LEN
        || raw
            .bytes()
            .any(|b| !(b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    {
        return Err(ProcessTreeError::InvalidInstanceId);
    }
    Ok(Some(raw.to_owned()))
}

/// Resolve and verify Tungstn's own process tree from pure inputs.
pub(crate) fn resolve_tungstn_process_tree(
    self_pid: u32,
    host_pid_env: Option<&str>,
    instance_id_env: Option<&str>,
    host_is_flatpak: bool,
    reader: &impl ProcfsReader,
) -> Result<TungstnProcessTree, ProcessTreeError> {
    let self_record = reader
        .read_process(self_pid)
        .filter(|rec| rec.pid == self_pid && rec.start_ticks > 0)
        .ok_or(ProcessTreeError::SelfUnreadable)?;
    let self_uid = self_record.real_uid;

    let owner_pid = self_record.ppid;
    if owner_pid <= 1 || owner_pid == self_pid {
        return Err(ProcessTreeError::OwnerUnverified);
    }
    let owner_record = reader
        .read_process(owner_pid)
        .filter(|rec| {
            rec.pid == owner_pid
                && rec.real_uid == self_uid
                && rec.start_ticks > 0
                && rec.start_ticks <= self_record.start_ticks
        })
        .ok_or(ProcessTreeError::OwnerUnverified)?;

    let instance_id = validate_instance_id(instance_id_env)?;

    let root = match host_pid_env {
        Some(raw_host_pid) => {
            let host_pid: u32 = raw_host_pid
                .parse()
                .map_err(|_| ProcessTreeError::InvalidHostPid)?;
            if host_pid <= 1 || host_pid == self_pid {
                return Err(ProcessTreeError::InvalidHostPid);
            }
            let owner_ancestry = walk_ancestry(owner_record.pid, self_uid, reader);
            let root_record = owner_ancestry
                .into_iter()
                .find(|rec| rec.pid == host_pid)
                .ok_or(ProcessTreeError::InvalidHostPid)?;
            let exe_identity = root_record
                .exe_identity
                .ok_or(ProcessTreeError::InvalidHostPid)?;
            Some(RootProcessIdentity {
                process: root_record.identity(),
                exe_identity,
            })
        }
        None => adopt_packaged_desktop_root(&owner_record, self_uid, reader),
    };

    Ok(TungstnProcessTree {
        self_process: self_record.identity(),
        self_uid,
        owner: owner_record.identity(),
        root,
        instance_id,
        host_is_flatpak,
    })
}

fn adopt_packaged_desktop_root(
    owner_record: &ProcessRecord,
    self_uid: u32,
    reader: &impl ProcfsReader,
) -> Option<RootProcessIdentity> {
    if owner_record.ppid <= 1 || owner_record.ppid == owner_record.pid {
        return None;
    }
    let parent = reader.read_process(owner_record.ppid)?;
    if parent.pid != owner_record.ppid
        || parent.real_uid != self_uid
        || parent.start_ticks == 0
        || parent.start_ticks > owner_record.start_ticks
    {
        return None;
    }
    if parent.exe_basename.as_deref() != Some(PACKAGED_DESKTOP_BASENAME) {
        return None;
    }
    let exe_identity = parent.exe_identity?;
    Some(RootProcessIdentity {
        process: parent.identity(),
        exe_identity,
    })
}

/// Resolve and verify Tungstn's own process tree from the live process and environment.
pub(crate) fn resolve_live_tungstn_process_tree() -> Result<TungstnProcessTree, ProcessTreeError> {
    let host_pid_env = env::var(ENV_HOST_PID).ok();
    let instance_id_env = env::var(ENV_INSTANCE_ID).ok();
    let host_is_flatpak = is_running_in_flatpak();
    resolve_tungstn_process_tree(
        std::process::id(),
        host_pid_env.as_deref(),
        instance_id_env.as_deref(),
        host_is_flatpak,
        &LiveProcfsReader,
    )
}

/// Classify a candidate PID against [`TungstnProcessTree`] using verified `/proc` ancestry.
pub(crate) fn classify_candidate_pid(
    candidate_pid: u32,
    tree: &TungstnProcessTree,
    reader: &impl ProcfsReader,
) -> ProcessMatchOutcome {
    if candidate_pid <= 1 {
        return ProcessMatchOutcome::UnverifiedProcess;
    }
    let ancestry = walk_ancestry(candidate_pid, tree.self_uid, reader);
    let Some(leaf) = ancestry.first() else {
        return ProcessMatchOutcome::UnverifiedProcess;
    };

    for record in &ancestry {
        let id = record.identity();
        if id == tree.self_process || id == tree.owner {
            return ProcessMatchOutcome::ExcludedSelfOrOwner;
        }
    }

    if let Some(root) = tree.root
        && ancestry
            .iter()
            .any(|record| record.identity() == root.process)
    {
        return match leaf.exe_identity {
            Some(exe) if exe != root.exe_identity => ProcessMatchOutcome::NotExcluded,
            // Equal exe OR unreadable exe (e.g. Chromium utility under PR_SET_DUMPABLE=0)
            // fails closed as Tungstn's desktop host subtree.
            Some(_) | None => ProcessMatchOutcome::ExcludedRootSameOrUnreadableExe,
        };
    }

    ProcessMatchOutcome::NotExcluded
}

/// Verify that `identity` is still alive with the exact same `(pid, start_ticks, real_uid)`.
pub(crate) fn is_process_alive(
    identity: ProcessIdentity,
    expected_uid: u32,
    reader: &impl ProcfsReader,
) -> bool {
    reader.read_process(identity.pid).is_some_and(|record| {
        record.pid == identity.pid
            && record.real_uid == expected_uid
            && record.start_ticks == identity.start_ticks
    })
}

/// Return `true` when running inside a Flatpak container (`/.flatpak-info` exists).
pub(crate) fn is_running_in_flatpak() -> bool {
    Path::new("/.flatpak-info").exists()
}

/// Return `true` if `PULSE_SERVER` points to any remote TCP server (`tcp:`, `tcp4:`, `tcp6:`,
/// or `{host}tcp:` / `{host}tcp4:` / `{host}tcp6:`).
pub(crate) fn is_remote_pulse_server(pulse_server: Option<&str>) -> bool {
    let Some(raw) = pulse_server else {
        return false;
    };
    for entry in raw.split_whitespace() {
        let candidate = if let Some(rest) = entry.strip_prefix('{') {
            match rest.find('}') {
                Some(close) => &rest[close + 1..],
                None => entry,
            }
        } else {
            entry
        };
        let lower = candidate.to_ascii_lowercase();
        if lower.starts_with("tcp:")
            || lower.starts_with("tcp4:")
            || lower.starts_with("tcp6:")
            || lower.contains("}tcp:")
            || lower.contains("}tcp4:")
            || lower.contains("}tcp6:")
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::collections::HashMap;

    use super::{ExeIdentity, ProcessRecord, ProcfsReader};

    #[derive(Default)]
    pub(crate) struct FakeProcfs {
        records: HashMap<u32, ProcessRecord>,
    }

    impl FakeProcfs {
        pub(crate) fn insert(&mut self, record: ProcessRecord) {
            self.records.insert(record.pid, record);
        }

        pub(crate) fn record(
            pid: u32,
            ppid: u32,
            start_ticks: u64,
            real_uid: u32,
            exe_identity: Option<ExeIdentity>,
            exe_basename: Option<&str>,
        ) -> ProcessRecord {
            ProcessRecord {
                pid,
                ppid,
                start_ticks,
                real_uid,
                exe_identity,
                exe_basename: exe_basename.map(str::to_owned),
            }
        }
    }

    impl ProcfsReader for FakeProcfs {
        fn read_process(&self, pid: u32) -> Option<ProcessRecord> {
            self.records.get(&pid).cloned()
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{
        ExeIdentity, LiveProcfsReader, ProcessIdentity, ProcessMatchOutcome, ProcessTreeError,
        ProcfsReader, classify_candidate_pid, extract_exe_basename, is_process_alive,
        is_remote_pulse_server, parse_proc_stat, parse_proc_status_real_uid,
        resolve_tungstn_process_tree, test_support::FakeProcfs, walk_ancestry,
    };

    const UID: u32 = 1000;
    const EXE_ELECTRON: ExeIdentity = ExeIdentity { dev: 1, ino: 100 };
    const EXE_NODE: ExeIdentity = ExeIdentity { dev: 1, ino: 200 };
    const EXE_WORKER: ExeIdentity = ExeIdentity { dev: 1, ino: 300 };
    const EXE_FIREFOX: ExeIdentity = ExeIdentity { dev: 1, ino: 400 };
    const EXE_VSCODE: ExeIdentity = ExeIdentity { dev: 1, ino: 500 };

    fn stat_line(pid: u32, comm: &str, ppid: u32, start_ticks: u64) -> String {
        format!(
            "{pid} ({comm}) S {ppid} 10 10 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 {start_ticks} 0 0"
        )
    }

    #[test]
    fn parses_adversarial_proc_stat_comm_with_spaces_parens_and_newlines() {
        let line = stat_line(4242, "weird (app) ) name\n(extra)", 1234, 987_654);
        assert_eq!(parse_proc_stat(&line), Some((4242, 1234, 987_654)));

        // Malformed inputs fail cleanly.
        assert_eq!(
            parse_proc_stat("0 (zero) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 5"),
            None
        );
        assert_eq!(parse_proc_stat("42 (no_close S 1 0 0"), None);
        assert_eq!(parse_proc_stat(&stat_line(42, "zero_ticks", 1, 0)), None);
    }

    #[test]
    fn parses_real_uid_from_proc_status() {
        let status = "Name:\tchrome-sandbox\nState:\tS (sleeping)\nUid:\t1000\t0\t0\t0\nGid:\t1000\t1000\t1000\t1000\n";
        assert_eq!(parse_proc_status_real_uid(status), Some(1000));
        assert_eq!(parse_proc_status_real_uid("Name:\tfoo\n"), None);
    }

    #[test]
    fn extracts_exe_basename_stripping_deleted_suffix() {
        assert_eq!(
            extract_exe_basename(Path::new("/usr/bin/tungstn-desktop (deleted)")).as_deref(),
            Some("tungstn-desktop")
        );
        assert_eq!(
            extract_exe_basename(Path::new("/opt/tungstn/electron")).as_deref(),
            Some("electron")
        );
    }

    #[test]
    fn live_procfs_reads_current_process() {
        let pid = std::process::id();
        let rec = LiveProcfsReader
            .read_process(pid)
            .expect("current process readable in /proc");
        assert_eq!(rec.pid, pid);
        assert!(rec.start_ticks > 0);
        assert!(rec.exe_identity.is_some());
    }

    #[test]
    fn walk_ancestry_stops_on_start_time_inversion_and_cycles_and_uid_mismatch() {
        let mut procfs = FakeProcfs::default();
        // PID reuse: parent 50 started AFTER child 60 (ticks 500 > 400).
        procfs.insert(FakeProcfs::record(
            60,
            50,
            400,
            UID,
            Some(EXE_FIREFOX),
            Some("firefox"),
        ));
        procfs.insert(FakeProcfs::record(
            50,
            1,
            500,
            UID,
            Some(EXE_ELECTRON),
            Some("electron"),
        ));
        let ancestry = walk_ancestry(60, UID, &procfs);
        assert_eq!(ancestry.len(), 1);
        assert_eq!(ancestry[0].pid, 60);

        // Cycle: 70 -> 71 -> 70.
        procfs.insert(FakeProcfs::record(70, 71, 200, UID, None, None));
        procfs.insert(FakeProcfs::record(71, 70, 200, UID, None, None));
        let cyclic = walk_ancestry(70, UID, &procfs);
        assert_eq!(cyclic.len(), 2);

        // UID mismatch stops before root-owned parent.
        procfs.insert(FakeProcfs::record(80, 81, 300, UID, None, None));
        procfs.insert(FakeProcfs::record(81, 1, 100, 0, None, None));
        let mismatch = walk_ancestry(80, UID, &procfs);
        assert_eq!(mismatch.len(), 1);
        assert_eq!(mismatch[0].pid, 80);
    }

    #[test]
    fn chrome_sandbox_and_zygote_audio_service_excluded_while_xdg_open_firefox_stays_allowed() {
        let mut procfs = FakeProcfs::default();
        // Electron main (100) -> tungstn-node (110) -> tungstn-video-worker (120)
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

        // Electron (100) -> SUID chrome-sandbox (130, real UID=1000, unreadable exe) -> zygote (131) -> audio-service (132)
        procfs.insert(FakeProcfs::record(130, 100, 130, UID, None, None));
        procfs.insert(FakeProcfs::record(
            131,
            130,
            131,
            UID,
            Some(EXE_ELECTRON),
            Some("electron"),
        ));
        procfs.insert(FakeProcfs::record(
            132,
            131,
            132,
            UID,
            Some(EXE_ELECTRON),
            Some("electron"),
        ));
        // Utility with unreadable exe (PR_SET_DUMPABLE=0) also excluded fail-closed.
        procfs.insert(FakeProcfs::record(133, 131, 133, UID, None, None));

        // Electron (100) -> xdg-open (140) -> firefox (141) with different ExeIdentity!
        procfs.insert(FakeProcfs::record(
            140,
            100,
            140,
            UID,
            None,
            Some("xdg-open"),
        ));
        procfs.insert(FakeProcfs::record(
            141,
            140,
            141,
            UID,
            Some(EXE_FIREFOX),
            Some("firefox"),
        ));

        // Unrelated Electron app (VS Code) running in dev mode.
        procfs.insert(FakeProcfs::record(
            200,
            1,
            90,
            UID,
            Some(EXE_VSCODE),
            Some("electron"),
        ));

        let tree = resolve_tungstn_process_tree(
            120,
            Some("100"),
            Some("0123456789abcdef0123456789abcdef"),
            false,
            &procfs,
        )
        .expect("valid process tree");

        assert_eq!(
            classify_candidate_pid(110, &tree, &procfs),
            ProcessMatchOutcome::ExcludedSelfOrOwner
        );
        assert_eq!(
            classify_candidate_pid(132, &tree, &procfs),
            ProcessMatchOutcome::ExcludedRootSameOrUnreadableExe
        );
        assert_eq!(
            classify_candidate_pid(133, &tree, &procfs),
            ProcessMatchOutcome::ExcludedRootSameOrUnreadableExe
        );
        assert_eq!(
            classify_candidate_pid(141, &tree, &procfs),
            ProcessMatchOutcome::NotExcluded
        );
        assert_eq!(
            classify_candidate_pid(200, &tree, &procfs),
            ProcessMatchOutcome::NotExcluded
        );
    }

    #[test]
    fn bogus_or_non_ancestor_host_pid_fails_closed() {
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
            300,
            1,
            50,
            UID,
            Some(EXE_FIREFOX),
            Some("firefox"),
        ));
        // Ancestor with unreadable exe must also fail closed.
        procfs.insert(FakeProcfs::record(99, 1, 90, UID, None, Some("electron")));
        procfs.insert(FakeProcfs::record(
            111,
            99,
            110,
            UID,
            Some(EXE_NODE),
            Some("tungstn-node"),
        ));
        procfs.insert(FakeProcfs::record(
            121,
            111,
            120,
            UID,
            Some(EXE_WORKER),
            Some("tungstn-video-worker"),
        ));

        assert_eq!(
            resolve_tungstn_process_tree(120, Some("not-a-pid"), None, false, &procfs),
            Err(ProcessTreeError::InvalidHostPid)
        );
        assert_eq!(
            resolve_tungstn_process_tree(120, Some("300"), None, false, &procfs),
            Err(ProcessTreeError::InvalidHostPid)
        );
        assert_eq!(
            resolve_tungstn_process_tree(121, Some("99"), None, false, &procfs),
            Err(ProcessTreeError::InvalidHostPid)
        );
    }

    #[test]
    fn without_host_pid_adopts_only_direct_tungstn_desktop_parent_never_shell() {
        let mut procfs = FakeProcfs::default();
        // Shell parent -> tungstn-node -> worker: does NOT adopt shell!
        procfs.insert(FakeProcfs::record(
            50,
            1,
            50,
            UID,
            Some(EXE_VSCODE),
            Some("bash"),
        ));
        procfs.insert(FakeProcfs::record(
            51,
            50,
            51,
            UID,
            Some(EXE_NODE),
            Some("tungstn-node"),
        ));
        procfs.insert(FakeProcfs::record(
            52,
            51,
            52,
            UID,
            Some(EXE_WORKER),
            Some("tungstn-video-worker"),
        ));
        let shell_tree = resolve_tungstn_process_tree(52, None, None, false, &procfs)
            .expect("valid without host pid");
        assert!(shell_tree.root.is_none());

        // Packaged tungstn-desktop parent -> tungstn-node -> worker: adopts tungstn-desktop!
        procfs.insert(FakeProcfs::record(
            60,
            1,
            60,
            UID,
            Some(EXE_ELECTRON),
            Some("tungstn-desktop"),
        ));
        procfs.insert(FakeProcfs::record(
            61,
            60,
            61,
            UID,
            Some(EXE_NODE),
            Some("tungstn-node"),
        ));
        procfs.insert(FakeProcfs::record(
            62,
            61,
            62,
            UID,
            Some(EXE_WORKER),
            Some("tungstn-video-worker"),
        ));
        let desktop_tree = resolve_tungstn_process_tree(62, None, None, false, &procfs)
            .expect("valid packaged tree");
        assert_eq!(
            desktop_tree.root.map(|r| r.process),
            Some(ProcessIdentity {
                pid: 60,
                start_ticks: 60
            })
        );
    }

    #[test]
    fn process_liveness_detects_pid_reuse_by_start_ticks() {
        let mut procfs = FakeProcfs::default();
        let owner = ProcessIdentity {
            pid: 500,
            start_ticks: 1000,
        };
        procfs.insert(FakeProcfs::record(
            500,
            1,
            1000,
            UID,
            Some(EXE_NODE),
            Some("tungstn-node"),
        ));
        assert!(is_process_alive(owner, UID, &procfs));

        // Same PID reused with newer start_ticks -> dead!
        procfs.insert(FakeProcfs::record(
            500,
            1,
            2000,
            UID,
            Some(EXE_FIREFOX),
            Some("firefox"),
        ));
        assert!(!is_process_alive(owner, UID, &procfs));
    }

    #[test]
    fn remote_pulse_server_detection_rejects_tcp_and_allows_local_unix() {
        assert!(!is_remote_pulse_server(None));
        assert!(!is_remote_pulse_server(Some("")));
        assert!(!is_remote_pulse_server(Some(
            "unix:/run/user/1000/pulse/native"
        )));
        assert!(!is_remote_pulse_server(Some("/run/user/1000/pulse/native")));
        assert!(!is_remote_pulse_server(Some(
            "{myhost}unix:/run/user/1000/pulse/native"
        )));

        assert!(is_remote_pulse_server(Some("tcp:192.168.1.5:4713")));
        assert!(is_remote_pulse_server(Some("tcp4:127.0.0.1")));
        assert!(is_remote_pulse_server(Some("tcp6:[::1]:4713")));
        assert!(is_remote_pulse_server(Some(
            "{machine-id}tcp:10.0.0.2:4713"
        )));
        assert!(is_remote_pulse_server(Some("{machine-id}tcp6:[::1]")));
        assert!(is_remote_pulse_server(Some("unix:/tmp/pulse tcp:10.0.0.2")));
    }
}

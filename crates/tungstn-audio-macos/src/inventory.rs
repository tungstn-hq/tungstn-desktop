//! Read-only macOS screen-audio source discovery.
//!
//! Combines Core Audio's `kAudioHardwarePropertyProcessObjectList` with `NSWorkspace` regular
//! GUI applications to produce a bounded, generation-tagged inventory of selectable sources
//! without creating any capture tap or triggering TCC audio-capture prompts.

use tungstn_media::{ScreenAudioCandidate, ScreenAudioSourceId, ScreenAudioSourceKind};

use crate::process_tree::{
    AudioProcessObject, ProcessLookup, RunningAppInfo, TungstnProcessTree, group_applications,
};
use crate::{ScreenAudioCaptureTarget, ScreenAudioError, UNSUPPORTED_MACOS_REASON};

/// Canonical source ID for global system playback (excluding Tungstn).
pub const SYSTEM_AUDIO_SOURCE_ID: &str = "macos:system";

/// Canonical user-facing label for global system playback.
pub const SYSTEM_AUDIO_LABEL: &str = "System audio (excluding Tungstn)";

const SYSTEM_AUDIO_DETAIL: &str =
    "All system playback; excludes Tungstn call and notification audio.";
const PLAYING_AUDIO_DETAIL: &str = "Playing audio";

/// Matches `tungstn-media-worker-protocol`'s `MAX_SCREEN_AUDIO_CANDIDATES` cap.
const MAX_CANDIDATES: usize = 256;

/// Snapshot of macOS screen-audio capture candidates for one discovery generation.
#[derive(Clone, Debug)]
pub struct MacosScreenAudioInventory {
    generation: u64,
    candidates: Vec<ScreenAudioCandidate>,
    targets: Vec<(ScreenAudioSourceId, ScreenAudioCaptureTarget)>,
}

impl MacosScreenAudioInventory {
    /// Discover selectable macOS screen-audio sources for `generation`.
    ///
    /// On macOS versions earlier than `14.2`, returns a single unavailable `SystemOutput`
    /// candidate (`"Source audio requires macOS 14.2 or later."`) and an empty target map.
    #[cfg(target_os = "macos")]
    pub fn discover(generation: u64) -> Result<Self, ScreenAudioError> {
        if generation == 0 {
            return Err(ScreenAudioError::Native(
                "screen-audio inventory generation must be non-zero".into(),
            ));
        }
        if !crate::is_macos_14_2_or_later() {
            return Self::unsupported(generation);
        }

        let mut lookup = crate::process_tree::LiveProcessLookup::new();
        let audio_objects = crate::process_tree::query_core_audio_process_objects()?;
        let running_apps = crate::process_tree::query_running_applications(&mut lookup);
        let tree = crate::process_tree::query_current_tungstn_tree(
            &running_apps,
            &audio_objects,
            &mut lookup,
        )?;

        Self::from_snapshot(
            generation,
            &tree,
            &audio_objects,
            &running_apps,
            &mut lookup,
        )
    }

    /// Build the macOS `< 14.2` fail-closed inventory with one unavailable `SystemOutput` item.
    pub fn unsupported(generation: u64) -> Result<Self, ScreenAudioError> {
        if generation == 0 {
            return Err(ScreenAudioError::Native(
                "screen-audio inventory generation must be non-zero".into(),
            ));
        }
        let system_id = ScreenAudioSourceId::new(SYSTEM_AUDIO_SOURCE_ID)
            .map_err(|e| ScreenAudioError::Native(e.to_string()))?;
        let system = ScreenAudioCandidate::new(
            system_id,
            ScreenAudioSourceKind::SystemOutput,
            SYSTEM_AUDIO_LABEL,
        )
        .map_err(|e| ScreenAudioError::Native(e.to_string()))?
        .with_detail(Some(SYSTEM_AUDIO_DETAIL.into()))
        .unavailable(UNSUPPORTED_MACOS_REASON);

        Ok(Self {
            generation,
            candidates: vec![system],
            targets: Vec::new(),
        })
    }

    /// Pure-Rust inventory builder shared by live discovery and cross-platform unit tests.
    pub fn from_snapshot(
        generation: u64,
        tree: &TungstnProcessTree,
        audio_objects: &[AudioProcessObject],
        running_apps: &[RunningAppInfo],
        lookup: &mut impl ProcessLookup,
    ) -> Result<Self, ScreenAudioError> {
        if generation == 0 {
            return Err(ScreenAudioError::Native(
                "screen-audio inventory generation must be non-zero".into(),
            ));
        }

        let mut candidates = Vec::new();
        let mut targets = Vec::new();

        // 1. Always expose SystemOutput first with validated Tungstn exclusion root identity.
        let system_id = ScreenAudioSourceId::new(SYSTEM_AUDIO_SOURCE_ID)
            .map_err(|e| ScreenAudioError::Native(e.to_string()))?;
        let system_candidate = ScreenAudioCandidate::new(
            system_id.clone(),
            ScreenAudioSourceKind::SystemOutput,
            SYSTEM_AUDIO_LABEL,
        )
        .map_err(|e| ScreenAudioError::Native(e.to_string()))?
        .with_detail(Some(SYSTEM_AUDIO_DETAIL.into()));
        let system_target = ScreenAudioCaptureTarget::from_system(
            tree.owner,
            tree.root,
            tree.packaged,
            system_candidate.label(),
        )
        .ok_or(ScreenAudioError::SourceExpired)?;

        candidates.push(system_candidate);
        targets.push((system_id, system_target));

        // 2. Append grouped application candidates (playing audio first, then alphabetically).
        let grouped = group_applications(audio_objects, running_apps, tree, lookup);
        for app in grouped.into_iter().take(MAX_CANDIDATES.saturating_sub(1)) {
            let source_id = ScreenAudioSourceId::new(format!(
                "macos:app:{}:{}",
                app.root.pid, app.root.start_time_us
            ))
            .map_err(|e| ScreenAudioError::Native(e.to_string()))?;

            let detail = app.is_running_output.then(|| PLAYING_AUDIO_DETAIL.into());
            let Ok(candidate) = ScreenAudioCandidate::new(
                source_id.clone(),
                ScreenAudioSourceKind::Application,
                app.label.as_str(),
            ) else {
                continue;
            };
            let candidate = candidate.with_detail(detail);

            let Some(target) = ScreenAudioCaptureTarget::from_app(
                app.root,
                app.bundle_id,
                tree.owner,
                candidate.label(),
            ) else {
                continue;
            };

            candidates.push(candidate);
            targets.push((source_id, target));
        }

        Ok(Self {
            generation,
            candidates,
            targets,
        })
    }

    /// Discovery generation identifier.
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Ordered candidate list projected across the worker IPC contract.
    pub fn candidates(&self) -> &[ScreenAudioCandidate] {
        &self.candidates
    }

    /// Iterator over available `(source_id, capture_target)` pairs for this inventory generation.
    pub fn available_targets(
        &self,
    ) -> impl Iterator<Item = (&ScreenAudioSourceId, &ScreenAudioCaptureTarget)> {
        self.targets.iter().map(|(id, target)| (id, target))
    }

    /// Resolve an available source ID to its validated capture target.
    pub fn resolve(&self, id: &ScreenAudioSourceId) -> Option<ScreenAudioCaptureTarget> {
        self.targets
            .iter()
            .find(|(source_id, _)| source_id == id)
            .map(|(_, target)| target.clone())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::TargetIdentity;
    use crate::process_tree::{AppActivationPolicy, ProcessIdentity, ProcessRecord};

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

    #[test]
    fn unsupported_macos_returns_single_unavailable_system_candidate() {
        let inventory = MacosScreenAudioInventory::unsupported(7).expect("unsupported inventory");
        assert_eq!(inventory.generation(), 7);
        assert_eq!(inventory.candidates().len(), 1);
        let candidate = &inventory.candidates()[0];
        assert_eq!(candidate.id().as_str(), SYSTEM_AUDIO_SOURCE_ID);
        assert_eq!(candidate.kind(), ScreenAudioSourceKind::SystemOutput);
        assert_eq!(candidate.label(), SYSTEM_AUDIO_LABEL);
        assert!(!candidate.available());
        assert_eq!(
            candidate.unavailable_reason(),
            Some(UNSUPPORTED_MACOS_REASON)
        );
        assert_eq!(inventory.available_targets().count(), 0);
    }

    #[test]
    fn zero_generation_is_rejected() {
        assert!(MacosScreenAudioInventory::unsupported(0).is_err());
    }

    #[test]
    fn inventory_prioritizes_active_audio_and_emits_compact_targets() {
        let mut table = HashMap::new();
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
        table.insert(
            100,
            proc_rec(
                100,
                1,
                1000,
                "/Applications/Alpha.app/Contents/MacOS/Alpha",
                "Alpha",
            ),
        );
        table.insert(
            200,
            proc_rec(
                200,
                1,
                2000,
                "/Applications/Zeta.app/Contents/MacOS/Zeta",
                "Zeta",
            ),
        );
        table.insert(201, proc_rec(201, 200, 2050, "/Applications/Zeta.app/Contents/Frameworks/Zeta Helper.app/Contents/MacOS/Zeta Helper", "Zeta Helper"));

        let tree = TungstnProcessTree {
            self_process: ProcessIdentity {
                pid: 12,
                start_time_us: 120,
            },
            owner: ProcessIdentity {
                pid: 11,
                start_time_us: 110,
            },
            root: Some(ProcessIdentity {
                pid: 10,
                start_time_us: 100,
            }),
            root_bundle_id: Some("chat.tungstn.desktop".to_owned()),
            packaged: true,
        };

        let running_apps = vec![
            RunningAppInfo {
                pid: 100,
                start_time_us: 1000,
                activation_policy: AppActivationPolicy::Regular,
                bundle_id: Some("com.example.alpha".to_owned()),
                localized_name: Some("Alpha".to_owned()),
                exe_path: Some("/Applications/Alpha.app/Contents/MacOS/Alpha".to_owned()),
            },
            RunningAppInfo {
                pid: 200,
                start_time_us: 2000,
                activation_policy: AppActivationPolicy::Regular,
                bundle_id: Some("com.example.zeta".to_owned()),
                localized_name: Some("Zeta".to_owned()),
                exe_path: Some("/Applications/Zeta.app/Contents/MacOS/Zeta".to_owned()),
            },
        ];

        let audio_objects = vec![AudioProcessObject {
            object_id: 77,
            pid: 201,
            bundle_id: Some("com.example.zeta.helper".to_owned()),
            is_running_output: true,
        }];

        let inventory = MacosScreenAudioInventory::from_snapshot(
            3,
            &tree,
            &audio_objects,
            &running_apps,
            &mut table,
        )
        .expect("valid inventory");

        assert_eq!(inventory.generation(), 3);
        assert_eq!(inventory.candidates().len(), 3);
        assert_eq!(inventory.candidates()[0].id().as_str(), "macos:system");
        assert_eq!(
            inventory.candidates()[0].kind(),
            ScreenAudioSourceKind::SystemOutput
        );

        // Zeta is actively playing audio -> sorted ahead of idle Alpha!
        assert_eq!(
            inventory.candidates()[1].id().as_str(),
            "macos:app:200:2000"
        );
        assert_eq!(inventory.candidates()[1].label(), "Zeta");
        assert_eq!(
            inventory.candidates()[1].detail(),
            Some(PLAYING_AUDIO_DETAIL)
        );

        assert_eq!(
            inventory.candidates()[2].id().as_str(),
            "macos:app:100:1000"
        );
        assert_eq!(inventory.candidates()[2].label(), "Alpha");
        assert_eq!(inventory.candidates()[2].detail(), None);

        for (id, target) in inventory.available_targets() {
            assert!(target.target_object().len() <= crate::MAX_EMITTED_TARGET_JSON_BYTES);
            let reparsed = ScreenAudioCaptureTarget::new(target.target_object(), target.label())
                .expect("round-trip target validation");
            assert_eq!(&reparsed, target);
            assert_eq!(inventory.resolve(id).as_ref(), Some(target));
        }

        let sys_id = ScreenAudioSourceId::new(SYSTEM_AUDIO_SOURCE_ID).expect("sys id");
        let sys_target = inventory.resolve(&sys_id).expect("sys target");
        assert_eq!(
            sys_target.identity(),
            &TargetIdentity::System {
                owner: tree.owner,
                root: tree.root,
                packaged: true,
            }
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires macOS 14.2+ Core Audio HAL and NSWorkspace"]
    fn live_macos_discovery_succeeds_and_returns_valid_targets() {
        let version = crate::macos_version().expect("macOS version");
        assert!(crate::is_macos_14_2_or_later());

        // Exercise discovery on a background thread, matching `tokio::task::spawn_blocking`.
        let inventory = std::thread::spawn(|| MacosScreenAudioInventory::discover(1))
            .join()
            .expect("discovery thread should not panic")
            .expect("live macOS discovery");

        eprintln!(
            "live macOS {}.{}.{}: discovered {} candidates ({} available targets)",
            version.0,
            version.1,
            version.2,
            inventory.candidates().len(),
            inventory.available_targets().count()
        );
        for candidate in inventory.candidates().iter().take(10) {
            eprintln!(
                "  - [{}] {:?} {} (detail={:?})",
                candidate.id().as_str(),
                candidate.kind(),
                candidate.label(),
                candidate.detail()
            );
        }

        assert_eq!(inventory.generation(), 1);
        assert!(!inventory.candidates().is_empty());
        assert_eq!(
            inventory.candidates()[0].id().as_str(),
            SYSTEM_AUDIO_SOURCE_ID
        );
        assert!(inventory.candidates()[0].available());
        assert!(inventory.candidates().len() <= MAX_CANDIDATES);

        for (id, target) in inventory.available_targets() {
            assert!(target.target_object().len() <= crate::MAX_EMITTED_TARGET_JSON_BYTES);
            assert!(
                ScreenAudioCaptureTarget::new(target.target_object(), target.label()).is_some(),
                "invalid target for {}",
                id.as_str()
            );
        }
    }
}

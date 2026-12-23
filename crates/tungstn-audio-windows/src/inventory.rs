#![allow(
    unsafe_code,
    reason = "audited read-only WASAPI endpoint/session enumeration"
)]
use crate::{
    Identity, ScreenAudioCaptureTarget, ScreenAudioError,
    native::{self, Process, Runtime},
};
use std::collections::BTreeSet;
use tungstn_media::{ScreenAudioCandidate, ScreenAudioSourceId, ScreenAudioSourceKind};
use windows::{
    Win32::{
        Media::Audio::*,
        System::Com::{CLSCTX_ALL, CoCreateInstance},
    },
    core::Interface,
};
pub struct WindowsScreenAudioInventory {
    candidates: Vec<ScreenAudioCandidate>,
    targets: Vec<(ScreenAudioSourceId, ScreenAudioCaptureTarget)>,
}
impl WindowsScreenAudioInventory {
    pub fn discover(generation: u64) -> Result<Self, ScreenAudioError> {
        let parents = native::processes()?;
        let owner = *parents
            .get(&std::process::id())
            .ok_or(ScreenAudioError::SourceExpired)?;
        Self::discover_for_owner(generation, owner)
    }
    /// Explicit owner supports isolated fixture sessions as well as the native node parent.
    pub fn discover_for_owner(generation: u64, owner: u32) -> Result<Self, ScreenAudioError> {
        let _runtime = Runtime::new()?;
        let mut inventory = Self {
            candidates: Vec::new(),
            targets: Vec::new(),
        };
        let system_id = ScreenAudioSourceId::new(format!("wasapi-{generation}-system"))
            .map_err(|e| ScreenAudioError::Native(e.to_string()))?;
        let system = ScreenAudioCandidate::new(
            system_id.clone(),
            ScreenAudioSourceKind::SystemOutput,
            "System audio (excluding call audio)",
        )
        .map_err(|e| ScreenAudioError::Native(e.to_string()))?
        .with_detail(Some(
            "All playback devices; excludes this room's voice process and its children.".into(),
        ));
        if !native::supported() {
            inventory
                .candidates
                .push(system.unavailable("Source audio requires Windows build 20348 or later."));
            return Ok(inventory);
        }
        let own = Process::open(owner)?;
        let parents = native::processes()?;
        let identity = Identity {
            pid: owner,
            started: own.started,
            owner,
            owner_started: own.started,
            exclude: true,
        };
        let target = ScreenAudioCaptureTarget::new(
            serde_json::to_string(&identity)
                .map_err(|e| ScreenAudioError::Native(e.to_string()))?,
            system.label(),
        )
        .ok_or(ScreenAudioError::SourceExpired)?;
        inventory.candidates.push(system);
        inventory.targets.push((system_id, target));
        // Enumerate active endpoint sessions without activating any capture stream.
        let mut pids = BTreeSet::new();
        // SAFETY: initialized MTA, owned device/session interfaces, bounded read-only enumeration.
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            for device_index in 0..devices.GetCount()?.min(64) {
                let device = devices.Item(device_index)?;
                let sessions: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
                let sessions = sessions.GetSessionEnumerator()?;
                for index in 0..sessions.GetCount()?.min(512) {
                    let control: IAudioSessionControl2 = sessions.GetSession(index)?.cast()?;
                    if control.IsSystemSoundsSession() == windows::core::HRESULT(0) {
                        continue;
                    }
                    if let Ok(pid) = control.GetProcessId()
                        && pid != 0
                    {
                        pids.insert(pid);
                    }
                }
            }
        }
        for pid in pids.into_iter().take(128) {
            if native::in_tree(pid, owner, &parents) || native::in_tree(owner, pid, &parents) {
                continue;
            }
            let Ok(process) = Process::open(pid) else {
                continue;
            };
            let id = ScreenAudioSourceId::new(format!(
                "wasapi-{generation}-{}",
                inventory.targets.len()
            ))
            .map_err(|e| ScreenAudioError::Native(e.to_string()))?;
            let name: String = process.name.chars().take(100).collect();
            let candidate = ScreenAudioCandidate::new(id.clone(), ScreenAudioSourceKind::Application, format!("{name} (PID {pid})"))
                .map_err(|e| ScreenAudioError::Native(e.to_string()))?
                .with_detail(Some("This process and its children only. Choose the matching audio process for apps with several processes.".into()));
            let identity = Identity {
                pid,
                started: process.started,
                owner,
                owner_started: own.started,
                exclude: false,
            };
            let target = ScreenAudioCaptureTarget::new(
                serde_json::to_string(&identity)
                    .map_err(|e| ScreenAudioError::Native(e.to_string()))?,
                candidate.label(),
            )
            .ok_or(ScreenAudioError::SourceExpired)?;
            inventory.candidates.push(candidate);
            inventory.targets.push((id, target));
        }
        Ok(inventory)
    }
    pub fn candidates(&self) -> &[ScreenAudioCandidate] {
        &self.candidates
    }
    pub fn available_targets(
        &self,
    ) -> impl Iterator<Item = (&ScreenAudioSourceId, &ScreenAudioCaptureTarget)> {
        self.targets.iter().map(|(id, target)| (id, target))
    }
}

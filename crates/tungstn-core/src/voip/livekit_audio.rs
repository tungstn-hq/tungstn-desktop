//! LiveKit platform-audio adapter for the native room actor.

use livekit::{
    AudioProcessingOptions, PlatformAudio, PlayoutDeviceId, RecordingDeviceId,
    options::TrackPublishOptions,
    prelude::{LocalAudioTrack, LocalTrack, LocalTrackPublication, Room, TrackSource},
};
use thiserror::Error;
use tungstn_media::{
    AudioDeviceId, AudioDeviceInfo, AudioDeviceInventory, AudioDeviceKind, AudioDeviceSelection,
    AudioProcessingConfig, AudioSessionConfig,
};

#[cfg(target_os = "linux")]
use livekit::{
    rtc_engine::lk_runtime::LkRuntime,
    webrtc::peer_connection_factory::native::PeerConnectionFactoryExt,
};
#[cfg(target_os = "linux")]
use sha2::{Digest, Sha256};

const MICROPHONE_TRACK_NAME: &str = "microphone";

/// Actor-owned native microphone capture and remote-audio playout capability.
pub(crate) struct LiveKitPlatformAudio {
    platform: PlatformAudio,
    devices: AudioDeviceInventory,
    microphone: LocalTrackPublication,
    microphone_muted: bool,
}

impl LiveKitPlatformAudio {
    pub(crate) async fn start(
        room: &Room,
        config: &AudioSessionConfig,
        microphone_transmission_enabled: bool,
    ) -> Result<Self, LiveKitAudioError> {
        let platform = PlatformAudio::new().map_err(platform_error)?;
        // Configure the process-wide software gate before creating or publishing
        // the device track so a push-to-talk join starts fail-closed.
        platform.set_microphone_transmission_enabled(microphone_transmission_enabled);
        let devices = inventory_from_platform(&platform)?;
        select_initial_devices(&platform, config)?;
        configure_processing(&platform, config.processing())?;

        let microphone =
            LocalAudioTrack::create_audio_track(MICROPHONE_TRACK_NAME, platform.rtc_source());
        let microphone_muted = config.microphone_muted() || config.deafened();
        if microphone_muted {
            microphone.mute();
        }

        let publish_options = TrackPublishOptions {
            source: TrackSource::Microphone,
            simulcast: false,
            ..TrackPublishOptions::default()
        };
        let microphone = room
            .local_participant()
            .publish_track(LocalTrack::Audio(microphone), publish_options)
            .await
            .map_err(|error| LiveKitAudioError::PublishFailed(error.to_string()))?;

        Ok(Self {
            platform,
            devices,
            microphone,
            microphone_muted,
        })
    }

    pub(crate) fn devices(&self) -> &AudioDeviceInventory {
        &self.devices
    }

    pub(crate) fn set_microphone_muted(&mut self, muted: bool) {
        if self.microphone_muted == muted {
            return;
        }

        if muted {
            self.microphone.mute();
        } else {
            self.microphone.unmute();
        }
        self.microphone_muted = muted;
    }

    pub(crate) fn set_microphone_transmission_enabled(&self, enabled: bool) {
        self.platform.set_microphone_transmission_enabled(enabled);
    }

    pub(crate) fn switch_input_device(
        &self,
        selection: &AudioDeviceSelection,
    ) -> Result<(), LiveKitAudioError> {
        let target = match selection {
            AudioDeviceSelection::SystemDefault => system_default_recording_target(&self.platform)
                .ok_or(LiveKitAudioError::SystemDefaultReselectionUnsupported)?,
            AudioDeviceSelection::Device(id) => recording_device_target(&self.platform, id)
                .ok_or(LiveKitAudioError::SelectedDeviceUnavailable)?,
        };
        apply_recording_device_target(&self.platform, target)
    }

    pub(crate) fn switch_output_device(
        &self,
        selection: &AudioDeviceSelection,
    ) -> Result<(), LiveKitAudioError> {
        let target = match selection {
            AudioDeviceSelection::SystemDefault => system_default_playout_target(&self.platform)
                .ok_or(LiveKitAudioError::SystemDefaultReselectionUnsupported)?,
            AudioDeviceSelection::Device(id) => playout_device_target(&self.platform, id)
                .ok_or(LiveKitAudioError::SelectedDeviceUnavailable)?,
        };
        apply_playout_device_target(&self.platform, target)
    }

    pub(crate) fn set_processing(
        &self,
        processing: AudioProcessingConfig,
    ) -> Result<(), LiveKitAudioError> {
        configure_processing(&self.platform, processing)
    }

    pub(crate) fn replace_microphone_publication(&mut self, publication: LocalTrackPublication) {
        self.microphone = publication;
        if self.microphone_muted {
            self.microphone.mute();
        }
    }
}

/// Enumerate platform devices without leaking LiveKit device types across the core boundary.
pub(super) fn native_audio_devices() -> Result<AudioDeviceInventory, LiveKitAudioError> {
    let platform = PlatformAudio::new().map_err(platform_error)?;
    inventory_from_platform(&platform)
}

fn select_initial_devices(
    platform: &PlatformAudio,
    config: &AudioSessionConfig,
) -> Result<(), LiveKitAudioError> {
    // Room::connect has already completed, so incoming audio may have started
    // playback. Even initial device selection must preserve active audio using
    // the stop/change/restart path instead of the idle-only device setters.
    match config.input() {
        AudioDeviceSelection::SystemDefault => {
            if let Some(target) = system_default_recording_target(platform) {
                apply_recording_device_target(platform, target)?;
            }
        }
        AudioDeviceSelection::Device(id) => {
            if let Some(target) = recording_device_target(platform, id) {
                apply_recording_device_target(platform, target)?;
            } else {
                tracing::warn!(
                    "configured native recording device is unavailable; using the system default"
                );
                if let Some(target) = system_default_recording_target(platform) {
                    apply_recording_device_target(platform, target)?;
                }
            }
        }
    }

    match config.output() {
        AudioDeviceSelection::SystemDefault => {
            if let Some(target) = system_default_playout_target(platform) {
                apply_playout_device_target(platform, target)?;
            }
        }
        AudioDeviceSelection::Device(id) => {
            if let Some(target) = playout_device_target(platform, id) {
                apply_playout_device_target(platform, target)?;
            } else {
                tracing::warn!(
                    "configured native playout device is unavailable; using the system default"
                );
                if let Some(target) = system_default_playout_target(platform) {
                    apply_playout_device_target(platform, target)?;
                }
            }
        }
    }

    Ok(())
}

fn configure_processing(
    platform: &PlatformAudio,
    processing: AudioProcessingConfig,
) -> Result<(), LiveKitAudioError> {
    platform
        .configure_audio_processing(processing_options(processing))
        .map_err(platform_error)
}

fn processing_options(processing: AudioProcessingConfig) -> AudioProcessingOptions {
    AudioProcessingOptions {
        echo_cancellation: processing.echo_cancellation(),
        noise_suppression: processing.noise_suppression(),
        auto_gain_control: processing.automatic_gain_control(),
        prefer_hardware_processing: false,
    }
}

fn inventory_from_platform(
    platform: &PlatformAudio,
) -> Result<AudioDeviceInventory, LiveKitAudioError> {
    let inputs = platform
        .recording_devices()
        .filter_map(|device| {
            project_platform_device(
                device.id.as_str(),
                device.name,
                device.index,
                AudioDeviceKind::Input,
            )
        })
        .collect();
    let outputs = platform
        .playout_devices()
        .filter_map(|device| {
            project_platform_device(
                device.id.as_str(),
                device.name,
                device.index,
                AudioDeviceKind::Output,
            )
        })
        .collect();

    AudioDeviceInventory::new(inputs, outputs)
        .map_err(|error| LiveKitAudioError::InvalidInventory(error.to_string()))
}

fn project_platform_device(
    native_id: &str,
    name: String,
    index: usize,
    kind: AudioDeviceKind,
) -> Option<AudioDeviceInfo> {
    let id = portable_platform_device_id(native_id, &name, index, kind)?;
    Some(AudioDeviceInfo::new(id, name, kind))
}

fn is_synthetic_index_id(native_id: &str) -> bool {
    native_id.is_empty()
        || native_id
            .strip_prefix("index:")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
}

fn starts_with_ignore_ascii_case(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len()
        && text.is_char_boundary(prefix.len())
        && text[..prefix.len()].eq_ignore_ascii_case(prefix)
}

fn is_default_device_name(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.eq_ignore_ascii_case("default")
        || starts_with_ignore_ascii_case(trimmed, "default:")
        || starts_with_ignore_ascii_case(trimmed, "default -")
}

fn is_system_default_platform_device(native_id: &str, name: &str, index: usize) -> bool {
    if native_id.trim().eq_ignore_ascii_case("default") {
        return true;
    }

    index == 0 && is_synthetic_index_id(native_id) && is_default_device_name(name)
}

fn portable_platform_device_id(
    native_id: &str,
    name: &str,
    index: usize,
    kind: AudioDeviceKind,
) -> Option<AudioDeviceId> {
    if is_system_default_platform_device(native_id, name, index) {
        return None;
    }

    if !is_synthetic_index_id(native_id) {
        return AudioDeviceId::new(native_id).ok();
    }

    #[cfg(target_os = "linux")]
    {
        let kind = match kind {
            AudioDeviceKind::Input => "input",
            AudioDeviceKind::Output => "output",
        };
        let mut hasher = Sha256::new();
        hasher.update(kind);
        hasher.update([0]);
        hasher.update(name);
        hasher.update([0]);
        hasher.update(index.to_le_bytes());
        let digest = hasher.finalize();
        AudioDeviceId::new(format!("linux-webrtc-{kind}-{digest:x}")).ok()
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (name, index, kind);
        None
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PlatformDeviceTarget {
    Guid(String),
    #[cfg(target_os = "linux")]
    Index(u16),
}

fn system_default_recording_target(platform: &PlatformAudio) -> Option<PlatformDeviceTarget> {
    platform.recording_devices().find_map(|device| {
        is_system_default_platform_device(device.id.as_str(), &device.name, device.index)
            .then(|| platform_device_target(device.id.as_str(), device.index))
            .flatten()
    })
}

fn system_default_playout_target(platform: &PlatformAudio) -> Option<PlatformDeviceTarget> {
    platform.playout_devices().find_map(|device| {
        is_system_default_platform_device(device.id.as_str(), &device.name, device.index)
            .then(|| platform_device_target(device.id.as_str(), device.index))
            .flatten()
    })
}

fn recording_device_target(
    platform: &PlatformAudio,
    requested: &AudioDeviceId,
) -> Option<PlatformDeviceTarget> {
    platform.recording_devices().find_map(|device| {
        let portable_id = portable_platform_device_id(
            device.id.as_str(),
            &device.name,
            device.index,
            AudioDeviceKind::Input,
        )?;
        if &portable_id != requested {
            return None;
        }
        platform_device_target(device.id.as_str(), device.index)
    })
}

fn playout_device_target(
    platform: &PlatformAudio,
    requested: &AudioDeviceId,
) -> Option<PlatformDeviceTarget> {
    platform.playout_devices().find_map(|device| {
        let portable_id = portable_platform_device_id(
            device.id.as_str(),
            &device.name,
            device.index,
            AudioDeviceKind::Output,
        )?;
        if &portable_id != requested {
            return None;
        }
        platform_device_target(device.id.as_str(), device.index)
    })
}

fn platform_device_target(native_id: &str, index: usize) -> Option<PlatformDeviceTarget> {
    if !is_synthetic_index_id(native_id) {
        return Some(PlatformDeviceTarget::Guid(native_id.to_owned()));
    }

    #[cfg(target_os = "linux")]
    {
        u16::try_from(index).ok().map(PlatformDeviceTarget::Index)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = index;
        if !native_id.is_empty() {
            Some(PlatformDeviceTarget::Guid(native_id.to_owned()))
        } else {
            None
        }
    }
}

fn apply_recording_device_target(
    platform: &PlatformAudio,
    target: PlatformDeviceTarget,
) -> Result<(), LiveKitAudioError> {
    match target {
        PlatformDeviceTarget::Guid(guid) => platform
            .switch_recording_device(&RecordingDeviceId::from_unchecked_guid(&guid))
            .map_err(platform_error),
        #[cfg(target_os = "linux")]
        PlatformDeviceTarget::Index(index) => set_linux_recording_device(index, true),
    }
}

fn apply_playout_device_target(
    platform: &PlatformAudio,
    target: PlatformDeviceTarget,
) -> Result<(), LiveKitAudioError> {
    match target {
        PlatformDeviceTarget::Guid(guid) => platform
            .switch_playout_device(&PlayoutDeviceId::from_unchecked_guid(&guid))
            .map_err(platform_error),
        #[cfg(target_os = "linux")]
        PlatformDeviceTarget::Index(index) => set_linux_playout_device(index, true),
    }
}

#[cfg(target_os = "linux")]
fn set_linux_recording_device(
    index: u16,
    restart_if_active: bool,
) -> Result<(), LiveKitAudioError> {
    let runtime = LkRuntime::instance();
    let factory = runtime.pc_factory();
    let was_initialized = restart_if_active && factory.recording_is_initialized();
    if was_initialized && !factory.stop_recording() {
        return Err(platform_operation_failed("stop recording"));
    }
    if !factory.set_recording_device(index) {
        return Err(LiveKitAudioError::SelectedDeviceUnavailable);
    }
    if was_initialized && (!factory.init_recording() || !factory.start_recording()) {
        return Err(platform_operation_failed("restart recording"));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn set_linux_playout_device(index: u16, restart_if_active: bool) -> Result<(), LiveKitAudioError> {
    let runtime = LkRuntime::instance();
    let factory = runtime.pc_factory();
    let was_initialized = restart_if_active && factory.playout_is_initialized();
    if was_initialized && !factory.stop_playout() {
        return Err(platform_operation_failed("stop playout"));
    }
    if !factory.set_playout_device(index) {
        return Err(LiveKitAudioError::SelectedDeviceUnavailable);
    }
    if was_initialized && (!factory.init_playout() || !factory.start_playout()) {
        return Err(platform_operation_failed("restart playout"));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn platform_operation_failed(operation: &str) -> LiveKitAudioError {
    LiveKitAudioError::Platform(format!("{operation} failed"))
}

fn platform_error(error: livekit::AudioError) -> LiveKitAudioError {
    LiveKitAudioError::Platform(error.to_string())
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub(super) enum LiveKitAudioError {
    #[error("native platform audio failed: {0}")]
    Platform(String),
    #[error("native platform returned an invalid audio device inventory: {0}")]
    InvalidInventory(String),
    #[error("selected native audio device is unavailable")]
    SelectedDeviceUnavailable,
    #[error("failed to publish the native microphone: {0}")]
    PublishFailed(String),
    #[error("returning to the system-default audio device requires restarting native audio")]
    SystemDefaultReselectionUnsupported,
}

#[cfg(test)]
mod tests {
    use livekit::AudioProcessingOptions;
    use tungstn_media::{AudioDeviceKind, AudioProcessingConfig};

    use super::{processing_options, project_platform_device};

    #[test]
    fn portable_processing_maps_to_livekit_without_hardware_preference() {
        let mapped = processing_options(AudioProcessingConfig::new(true, false, true));

        assert_eq!(
            mapped,
            AudioProcessingOptions {
                echo_cancellation: true,
                noise_suppression: false,
                auto_gain_control: true,
                prefer_hardware_processing: false,
            }
        );
    }

    #[test]
    fn empty_platform_device_ids_are_reserved_for_the_system_default() {
        assert!(
            project_platform_device(
                "",
                "default: Native microphone".to_owned(),
                0,
                AudioDeviceKind::Input
            )
            .is_none()
        );
        assert!(
            project_platform_device(
                "index:0",
                "default: Steinberg UR44C Pro".to_owned(),
                0,
                AudioDeviceKind::Input
            )
            .is_none()
        );
        assert!(
            project_platform_device(
                "index:0",
                "default: Steinberg UR44C Pro".to_owned(),
                0,
                AudioDeviceKind::Output
            )
            .is_none()
        );
        assert!(
            project_platform_device(
                "index:0",
                "Default - Speakers".to_owned(),
                0,
                AudioDeviceKind::Output
            )
            .is_none()
        );
        assert!(
            project_platform_device(
                "default",
                "System Default".to_owned(),
                0,
                AudioDeviceKind::Input
            )
            .is_none()
        );
    }

    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    #[test]
    #[ignore = "requires a native audio output device; run with --test-threads=1"]
    fn initial_device_selection_preserves_active_playout() {
        use livekit::{
            PlatformAudio, rtc_engine::lk_runtime::LkRuntime,
            webrtc::peer_connection_factory::native::PeerConnectionFactoryExt,
        };
        use tungstn_media::{AudioDeviceSelection, AudioSessionConfig};

        use super::{inventory_from_platform, select_initial_devices};

        let platform = PlatformAudio::new().expect("native platform audio");
        let devices = inventory_from_platform(&platform).expect("native audio devices");
        let output = devices
            .outputs()
            .first()
            .expect("an available audio output");
        let config = AudioSessionConfig::new(
            AudioDeviceSelection::SystemDefault,
            AudioDeviceSelection::Device(output.id().clone()),
            AudioProcessingConfig::default(),
            true,
            false,
        );
        select_initial_devices(&platform, &config).expect("select output before playback");

        // Remote audio can initialize playback before the join path applies
        // the saved devices. Exercise that state without a server or microphone.
        let runtime = LkRuntime::instance();
        let factory = runtime.pc_factory();
        assert!(factory.init_playout(), "initialize native playback");
        assert!(factory.start_playout(), "start native playback");

        let result = select_initial_devices(&platform, &config);
        let remains_initialized = factory.playout_is_initialized();
        let stopped = factory.stop_playout();

        result.expect("select output while playback is active");
        assert!(
            remains_initialized,
            "device selection must restore playback"
        );
        assert!(stopped, "stop native playback after the test");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_devices_without_guids_receive_deterministic_unique_ids() {
        use super::{
            PlatformDeviceTarget, is_system_default_platform_device, platform_device_target,
            portable_platform_device_id,
        };

        let first = portable_platform_device_id("", "Native microphone", 1, AudioDeviceKind::Input)
            .expect("a concrete Linux device should receive an opaque ID");
        let synthetic_index =
            portable_platform_device_id("index:1", "Native microphone", 1, AudioDeviceKind::Input)
                .expect("a synthetic index Linux device should receive the same opaque ID");
        let other_index =
            portable_platform_device_id("index:2", "Native microphone", 2, AudioDeviceKind::Input)
                .expect("duplicate Linux device names should remain distinguishable");
        let concrete_at_zero = portable_platform_device_id(
            "index:0",
            "Steinberg UR44C Pro",
            0,
            AudioDeviceKind::Input,
        )
        .expect("a concrete non-default device at index 0 should still be projected");
        let native = project_platform_device(
            "native-input",
            "Native microphone".to_owned(),
            1,
            AudioDeviceKind::Input,
        )
        .expect("a device with a native ID should be projected");

        assert!(first.as_str().starts_with("linux-webrtc-input-"));
        assert_eq!(first, synthetic_index);
        assert_ne!(first, other_index);
        assert!(concrete_at_zero.as_str().starts_with("linux-webrtc-input-"));
        assert_eq!(native.id().as_str(), "native-input");
        assert!(is_system_default_platform_device(
            "index:0",
            "default: Steinberg UR44C Pro",
            0
        ));
        assert_eq!(
            platform_device_target("index:0", 0),
            Some(PlatformDeviceTarget::Index(0))
        );
        assert_eq!(
            platform_device_target("index:1", 1),
            Some(PlatformDeviceTarget::Index(1))
        );
        assert_eq!(
            platform_device_target("native-input", 1),
            Some(PlatformDeviceTarget::Guid("native-input".to_owned()))
        );
    }
}

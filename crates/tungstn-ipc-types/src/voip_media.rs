//! SDK-free native media state exposed to Electron.
//!
//! These contracts intentionally contain no LiveKit credentials, encryption keys, SDK
//! objects, or platform handles. They are a read-only projection of the Rust-owned media
//! session plus the portable controls needed to configure it before joining.

use serde::{Deserialize, Serialize};

use crate::RoomSoundboardPolicy;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipMediaSessionLifecycle {
    Connecting,
    Joined,
    Reconnecting,
    Closing,
    Closed,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipAudioDeviceKind {
    Input,
    Output,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipAudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub kind: VoipAudioDeviceKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipAudioProcessingConfig {
    pub echo_cancellation: bool,
    pub noise_suppression: bool,
    pub automatic_gain_control: bool,
}

impl Default for VoipAudioProcessingConfig {
    fn default() -> Self {
        Self {
            echo_cancellation: true,
            noise_suppression: true,
            automatic_gain_control: true,
        }
    }
}

/// Portable audio state supplied atomically with join and returned in media snapshots.
///
/// A missing device ID means the operating system's current default endpoint. It is not a
/// placeholder identifier and remains responsive to system-default routing changes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipAudioSessionConfig {
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub processing: VoipAudioProcessingConfig,
    pub microphone_muted: bool,
    pub deafened: bool,
}

/// Portable quality limits for one native screen-share selection.
///
/// Source selection and hardware-path negotiation remain native. Codec publication is restricted
/// to backends reported by the native capability preflight, and quality values are upper bounds
/// rather than resize requirements.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenShareConfig {
    pub max_width: u32,
    pub max_height: u32,
    pub max_fps: u16,
    pub target_bitrate_bps: u64,
    /// Native encoded-video codec. Older renderers omit this and retain the H.264 default.
    #[serde(default)]
    pub codec: Option<VoipVideoCodec>,
    #[serde(default)]
    pub audio_source_id: Option<String>,
    /// Renderer references are resolved by the trusted desktop adapter before core invocation.
    #[serde(default)]
    pub source: Option<VoipScreenShareSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum VoipScreenShareSource {
    Selected {
        reference: String,
    },
    Display {
        display_id: u32,
    },
    Window {
        window_id: u32,
        owner_pid: u32,
    },
    /// Trusted Windows identities use decimal strings to preserve native 64-bit precision.
    WindowsDisplay {
        monitor: String,
        device_name_hash: String,
    },
    WindowsWindow {
        window: String,
        owner_pid: u32,
        process_started: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipScreenAudioSourceKind {
    Application,
    SystemOutput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenAudioCandidate {
    pub id: String,
    pub kind: VoipScreenAudioSourceKind,
    pub label: String,
    pub detail: Option<String>,
    pub suggested: bool,
    pub suggestion_reason: Option<String>,
    pub available: bool,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipScreenCaptureBackend {
    LinuxPortalPipeWire,
    MacScreenCaptureKit,
    WindowsGraphicsCapture,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipScreenCaptureMemoryPath {
    HardwareZeroCopy,
    CpuCopy,
    NativeSurface,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipVideoAcceleration {
    Hardware,
    Software,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipVideoCodec {
    H264,
    H265,
    Vp8,
    Vp9,
    Av1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipVideoStreamDirection {
    Incoming,
    Outgoing,
}

/// Normalized connection telemetry for one native LiveKit voice session.
///
/// Both measurements are cumulative/current point-in-time values from WebRTC and intentionally
/// exclude the raw RTC statistics graph from the IPC contract.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipVoiceConnectionStats {
    pub session_id: String,
    pub latency_ms: Option<u32>,
    pub packet_loss_percent: Option<f64>,
}

/// Cumulative native LiveKit video transport statistics for one publication.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipVideoStreamStats {
    pub direction: VoipVideoStreamDirection,
    pub sampled_at_ms: u64,
    pub mime_type: String,
    pub payload_type: Option<u32>,
    pub receiver_id: Option<String>,
    pub mid: Option<String>,
    pub ssrc: Option<u32>,
    pub implementation: Option<String>,
    pub power_efficient: Option<bool>,
    pub frame_width: u32,
    pub frame_height: u32,
    pub frames_per_second_millihertz: u32,
    pub bytes: u64,
    pub packets: u64,
    pub packets_lost: Option<i64>,
    pub frames_received: Option<u64>,
    pub frames_decoded: Option<u64>,
    pub frames_rendered: Option<u64>,
    pub frames_dropped: Option<u64>,
    pub frames_sent: Option<u64>,
    pub frames_encoded: Option<u64>,
    pub key_frames: u64,
    pub qp_sum: u64,
    pub jitter_micros: Option<u64>,
    pub jitter_buffer_delay_micros: Option<u64>,
    pub jitter_buffer_target_delay_micros: Option<u64>,
    pub jitter_buffer_minimum_delay_micros: Option<u64>,
    pub jitter_buffer_emitted_count: Option<u64>,
    pub configured_jitter_buffer_minimum_delay_micros: Option<u64>,
    pub jitter_buffer_minimum_delay_state: VoipJitterBufferMinimumDelayState,
    pub total_inter_frame_delay_micros: Option<u64>,
    pub total_decode_time_micros: Option<u64>,
    pub packets_discarded: Option<u64>,
    pub retransmitted_packets_received: Option<u64>,
    pub nack_count: u64,
    pub fir_count: u64,
    pub pli_count: u64,
    pub target_bitrate_bps: Option<u64>,
    pub round_trip_time_micros: Option<u64>,
    pub fraction_lost_ppm: Option<u32>,
    pub available_incoming_bitrate_bps: Option<u64>,
    pub candidate_pair_id: Option<String>,
    pub local_candidate_id: Option<String>,
    pub remote_candidate_id: Option<String>,
    pub quality_limitation_reason: Option<String>,
    /// Native receive stages, independent of the WebRTC rendered-frame counter.
    #[serde(default)]
    pub native_receive: Option<Box<VoipVideoReceiveDiagnostics>>,
    pub scalability_mode: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipJitterBufferMinimumDelayState {
    NotConfigured,
    Deferred,
    Requested,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipScreenCaptureSourceKind {
    Monitor,
    Window,
}

/// Native capability preflight. Hardware detection and publishability are deliberately separate:
/// an installed driver may expose a codec before Tungstn has implemented its publication path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenShareCapabilities {
    pub backend: VoipScreenCaptureBackend,
    pub capture_available: bool,
    pub source_types: Vec<VoipScreenCaptureSourceKind>,
    pub portal_interface_version: Option<u32>,
    pub hardware_zero_copy_eligible: bool,
    pub detected_hardware_codecs: Vec<VoipVideoCodec>,
    pub publishable_hardware_codecs: Vec<VoipVideoCodec>,
    pub publishable_software_codecs: Vec<VoipVideoCodec>,
    pub e2ee_supported: bool,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenSharePipelineMetrics {
    pub capture_arrivals: u64,
    pub admission_skips: u64,
    pub ring_full_drops: u64,
    pub surface_starvation_drops: u64,
    pub conversions_submitted: u64,
    pub conversions_completed: u64,
    pub frames_forwarded: u64,
    pub vpp_fallbacks: u64,
    pub cadence_frames_received: u64,
    pub cadence_buffer_overflow_drops: u64,
    pub cadence_buffer_depth: u64,
    pub cadence_rebuffer_events: u64,
    pub cadence_ticks: u64,
    pub cadence_scheduler_missed_ticks: u64,
    pub ticks_without_frame: u64,
    pub static_suppression_ticks: u64,
    pub frames_submitted: u64,
    pub encode_submit_total_us: u64,
    pub encode_submit_max_us: u64,
    pub encoder_poll_total_us: u64,
    pub encoder_poll_max_us: u64,
    pub deadline_lateness_max_us: u64,
    pub outputs_ready: u64,
    pub outputs_delivered: u64,
    pub delivery_drops: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenShareStageTiming {
    pub samples: u64,
    pub total_us: u64,
    pub max_us: u64,
    pub over_budget: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenShareMacosMetrics {
    pub elapsed_us: u64,
    pub complete_frames: u64,
    pub idle_frames: u64,
    pub blank_frames: u64,
    pub suspended_frames: u64,
    pub started_frames: u64,
    pub stopped_frames: u64,
    pub other_frames: u64,
    pub missing_image_frames: u64,
    pub encoder_pending_frames: u64,
    pub applied_fps_millihertz: u32,
    pub capture_queue_depth: u32,
    pub unavailable_display_time_frames: u64,
    pub source_interval: VoipScreenShareStageTiming,
    pub callback_interval: VoipScreenShareStageTiming,
    pub display_to_callback: VoipScreenShareStageTiming,
    pub capture_lock_wait: VoipScreenShareStageTiming,
    pub capture_callback: VoipScreenShareStageTiming,
    pub surface_transfer: VoipScreenShareStageTiming,
    pub encode_submit: VoipScreenShareStageTiming,
    pub encode_completion: VoipScreenShareStageTiming,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipScreenShareRuntime {
    pub backend: VoipScreenCaptureBackend,
    pub memory_path: VoipScreenCaptureMemoryPath,
    pub encoder: String,
    pub codec: VoipVideoCodec,
    pub acceleration: VoipVideoAcceleration,
    pub width: u32,
    pub height: u32,
    pub target_fps: u16,
    pub requested_bitrate_bps: Option<u64>,
    pub requested_fps_millihertz: Option<u32>,
    pub effective_bitrate_bps: u64,
    pub effective_fps_millihertz: u32,
    pub actual_fps_millihertz: u32,
    pub encoded_frames: u64,
    pub dropped_frames: u64,
    pub pipeline_metrics: VoipScreenSharePipelineMetrics,
    pub macos_metrics: Option<VoipScreenShareMacosMetrics>,
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipMediaParticipantState {
    Joining,
    Joined,
    Active,
    Disconnected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipMediaConnectionQuality {
    Excellent,
    Good,
    Poor,
    Lost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipMediaPublicationKind {
    Audio,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipMediaPublicationSource {
    Unknown,
    Camera,
    Microphone,
    ScreenShare,
    ScreenShareAudio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VoipMediaSubscriptionState {
    Local,
    Desired,
    Subscribed,
    Unsubscribed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipMediaPublication {
    pub id: String,
    pub name: String,
    pub kind: VoipMediaPublicationKind,
    pub source: VoipMediaPublicationSource,
    pub mime_type: String,
    pub muted: bool,
    pub encrypted: bool,
    pub subscription: VoipMediaSubscriptionState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipMediaParticipant {
    pub id: String,
    pub identity: String,
    pub name: String,
    pub local: bool,
    pub state: VoipMediaParticipantState,
    pub connection_quality: VoipMediaConnectionQuality,
    pub speaking: bool,
    pub encrypted: bool,
    pub publications: Vec<VoipMediaPublication>,
}

const fn default_can_publish_data() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipMediaSessionSnapshot {
    pub session_id: String,
    pub generation: u64,
    pub revision: u64,
    pub lifecycle: VoipMediaSessionLifecycle,
    pub audio: VoipAudioSessionConfig,
    pub audio_devices: Vec<VoipAudioDeviceInfo>,
    pub participants: Vec<VoipMediaParticipant>,
    pub screen_share: Option<VoipScreenShareRuntime>,
    #[serde(default = "default_can_publish_data")]
    pub can_publish_data: bool,
    #[serde(default)]
    pub soundboard_policy: RoomSoundboardPolicy,
    #[serde(default)]
    pub initial_key_share_completed: bool,
    #[serde(default)]
    pub has_non_msc4577_peers: bool,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        VoipAudioDeviceInfo, VoipAudioDeviceKind, VoipAudioSessionConfig,
        VoipMediaSessionLifecycle, VoipMediaSessionSnapshot, VoipScreenShareConfig,
    };
    use crate::RoomSoundboardPolicy;

    #[test]
    fn media_snapshot_round_trip_contains_state_but_no_secrets() {
        let snapshot = VoipMediaSessionSnapshot {
            session_id: "session".to_owned(),
            generation: 1,
            revision: 4,
            lifecycle: VoipMediaSessionLifecycle::Joined,
            audio: VoipAudioSessionConfig::default(),
            audio_devices: vec![VoipAudioDeviceInfo {
                id: "microphone".to_owned(),
                name: "Microphone".to_owned(),
                kind: VoipAudioDeviceKind::Input,
            }],
            participants: Vec::new(),
            screen_share: None,
            can_publish_data: true,
            soundboard_policy: RoomSoundboardPolicy::default(),
            initial_key_share_completed: true,
            has_non_msc4577_peers: true,
        };

        let wire = serde_json::to_value(&snapshot).expect("serialize media snapshot");
        assert_eq!(wire["lifecycle"], json!("joined"));
        assert_eq!(wire["can_publish_data"], json!(true));
        assert_eq!(wire["soundboard_policy"]["enabled"], json!(true));
        assert!(wire["soundboard_policy"].get("min_cooldown_ms").is_none());
        assert_eq!(wire["initial_key_share_completed"], json!(true));
        assert_eq!(wire["has_non_msc4577_peers"], json!(true));
        assert!(wire.get("lk_token").is_none());
        assert!(wire.get("key_b64").is_none());
        assert_eq!(
            serde_json::from_value::<VoipMediaSessionSnapshot>(wire)
                .expect("deserialize media snapshot"),
            snapshot
        );
    }

    #[test]
    fn legacy_media_snapshot_defaults_can_publish_data_and_soundboard_policy() {
        let legacy = json!({
            "session_id": "session",
            "generation": 1,
            "revision": 2,
            "lifecycle": "joined",
            "audio": {
                "input_device_id": null,
                "output_device_id": null,
                "processing": {
                    "echo_cancellation": true,
                    "noise_suppression": true,
                    "automatic_gain_control": true
                },
                "microphone_muted": false,
                "deafened": false
            },
            "audio_devices": [],
            "participants": [],
            "screen_share": null
        });

        let decoded: VoipMediaSessionSnapshot =
            serde_json::from_value(legacy).expect("deserialize legacy media snapshot");
        assert!(decoded.can_publish_data);
        assert_eq!(decoded.soundboard_policy, RoomSoundboardPolicy::default());
        assert!(!decoded.initial_key_share_completed);
        assert!(!decoded.has_non_msc4577_peers);
    }

    #[test]
    fn legacy_screen_share_config_defaults_to_video_only() {
        let config = serde_json::from_value::<VoipScreenShareConfig>(json!({
            "max_width": 1920,
            "max_height": 1080,
            "max_fps": 60,
            "target_bitrate_bps": 8_000_000
        }))
        .expect("deserialize screen-share config");

        assert_eq!(config.audio_source_id, None);
    }
}

/// Point-in-time native receive diagnostics; counters belong to this receiver generation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipVideoDecoderDiagnostics {
    pub id: String,
    pub backend: Option<String>,
    pub device: Option<String>,
    pub hardware_decoding: Option<bool>,
    pub fallback_reason: Option<String>,
    pub waiting_for_keyframe: bool,
    pub failed: bool,
    pub restarts: u64,
    pub inputs: u64,
    pub decoded: u64,
    pub outputs: u64,
    pub dropped: u64,
    pub decode_failures: u64,
    pub export_failures: u64,
    pub preparation_failures: u64,
    pub live_leases: u64,
    pub live_fds: u64,
    pub live_bytes: u64,
}

/// Point-in-time native receive diagnostics; counters belong to this receiver generation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipVideoPresentationDiagnostics {
    pub preparation_path: Option<String>,
    pub import_device: Option<String>,
    pub failure: Option<String>,
    pub arrivals: u64,
    pub submitted: u64,
    pub dropped: u64,
    pub preparation_failures: u64,
    pub import_failures: u64,
    pub transport_failures: u64,
    pub live_leases: u64,
    pub live_fds: u64,
    pub live_bytes: u64,
}

/// Point-in-time native receive diagnostics; counters belong to this receiver generation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct VoipVideoReceiveDiagnostics {
    pub decoder: Option<VoipVideoDecoderDiagnostics>,
    pub presentation: VoipVideoPresentationDiagnostics,
}

//! Typed wire contracts and static router for VoIP commands.

use std::sync::Arc;

use tungstn_ipc_types::{
    DirectCallEligibility, SoundboardStopResult, SoundboardTriggerRequest, SoundboardTriggerResult,
    VoipAudioDeviceInfo, VoipE2eeStatus, VoipFocusResolution, VoipJoinResult,
    VoipScreenAudioCandidate, VoipScreenShareCapabilities, VoipVideoStreamStats,
    VoipVoiceConnectionStats,
};

use crate::command_registry::AcceptAnyArgs;
use crate::error::Result;
use crate::state::AppState;

// The concrete DTO identifiers stay `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. Meaningful aliases keep routing readable.
mod client_room_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) room_id: String,
    }
}
use client_room_request::A as ClientRoomRequest;

mod join_room_voice_request {
    use tungstn_ipc_types::{RtcCallIntent, VoipAudioSessionConfig};

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) room_id: String,
        pub(super) audio: VoipAudioSessionConfig,
        pub(super) microphone_transmission_enabled: bool,
        pub(super) microphone_transmission_revision: u64,
        pub(super) approved_focus_origin: Option<String>,
        pub(super) muted_remote_user_ids: Vec<String>,
        pub(super) muted_remote_capture_audio_user_ids: Vec<String>,
        pub(super) call_intent: Option<RtcCallIntent>,
    }
}
use join_room_voice_request::A as JoinRoomVoiceRequest;

mod leave_call_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
    }
}
use leave_call_request::A as LeaveCallRequest;

mod microphone_muted_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) muted: bool,
    }
}
use microphone_muted_request::A as MicrophoneMutedRequest;

mod microphone_transmission_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) enabled: bool,
        pub(super) revision: u64,
    }
}
use microphone_transmission_request::A as MicrophoneTransmissionRequest;

mod deafened_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) deafened: bool,
    }
}
use deafened_request::A as DeafenedRequest;

mod remote_participant_muted_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) user_id: String,
        pub(super) muted: bool,
    }
}
use remote_participant_muted_request::A as RemoteParticipantMutedRequest;

mod remote_video_watch_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) participant_identity: String,
        pub(super) track_sid: String,
        pub(super) watched: bool,
    }
}
use remote_video_watch_request::A as RemoteVideoWatchRequest;

mod video_stats_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) participant_identity: String,
        pub(super) track_sid: String,
    }
}
use video_stats_request::A as VideoStatsRequest;

mod audio_device_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) device_id: Option<String>,
    }
}
use audio_device_request::A as AudioDeviceRequest;

mod audio_processing_request {
    use tungstn_ipc_types::VoipAudioProcessingConfig;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) config: VoipAudioProcessingConfig,
    }
}
use audio_processing_request::A as AudioProcessingRequest;

mod screen_share_request {
    use tungstn_ipc_types::VoipScreenShareConfig;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) config: VoipScreenShareConfig,
    }
}
use screen_share_request::A as ScreenShareRequest;

mod screen_share_preview_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) enabled: bool,
    }
}
use screen_share_preview_request::A as ScreenSharePreviewRequest;

mod send_rtc_call_notification_request {
    use tungstn_ipc_types::RtcCallIntent;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) room_id: String,
        pub(super) direct_target_user_id: String,
        pub(super) call_intent: RtcCallIntent,
        pub(super) call_member_event_id: String,
        pub(super) lifetime_ms: u64,
    }
}
use send_rtc_call_notification_request::A as SendRtcCallNotificationRequest;

mod send_rtc_call_decline_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) room_id: String,
        pub(super) notification_event_id: String,
    }
}
use send_rtc_call_decline_request::A as SendRtcCallDeclineRequest;

mod approve_subscriber_focus_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) session_id: String,
        pub(super) approved_focus_origin: String,
    }
}
use approve_subscriber_focus_request::A as ApproveSubscriberFocusRequest;

async fn handle_approve_room_voice_subscriber_focus(
    state: &Arc<AppState>,
    request: ApproveSubscriberFocusRequest,
) -> Result<()> {
    super::approve_room_voice_subscriber_focus(
        state,
        request.session_id,
        request.approved_focus_origin,
    )
    .await
}

async fn handle_resolve_room_voice_focus(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<VoipFocusResolution> {
    super::resolve_room_voice_focus(state, request.client_id, request.room_id).await
}

async fn handle_join_room_voice(
    state: &Arc<AppState>,
    request: JoinRoomVoiceRequest,
) -> Result<VoipJoinResult> {
    super::join_room_voice(
        state,
        request.client_id,
        request.room_id,
        request.audio,
        request.microphone_transmission_enabled,
        request.microphone_transmission_revision,
        request.approved_focus_origin,
        request.muted_remote_user_ids,
        request.muted_remote_capture_audio_user_ids,
        request.call_intent,
    )
    .await
}

async fn handle_leave_call(state: &Arc<AppState>, request: LeaveCallRequest) -> Result<()> {
    super::leave_call(state, request.session_id).await
}

async fn handle_set_room_voice_microphone_muted(
    state: &Arc<AppState>,
    request: MicrophoneMutedRequest,
) -> Result<()> {
    super::set_room_voice_microphone_muted(state, request.session_id, request.muted).await
}

async fn handle_set_room_voice_microphone_transmission_enabled(
    state: &Arc<AppState>,
    request: MicrophoneTransmissionRequest,
) -> Result<()> {
    super::set_room_voice_microphone_transmission_enabled(
        state,
        request.session_id,
        request.enabled,
        request.revision,
    )
    .await
}

async fn handle_set_room_voice_deafened(
    state: &Arc<AppState>,
    request: DeafenedRequest,
) -> Result<()> {
    super::set_room_voice_deafened(state, request.session_id, request.deafened).await
}

async fn handle_set_room_voice_remote_participant_muted(
    state: &Arc<AppState>,
    request: RemoteParticipantMutedRequest,
) -> Result<()> {
    super::set_room_voice_remote_participant_muted(
        state,
        request.session_id,
        request.user_id,
        request.muted,
    )
    .await
}

async fn handle_set_room_voice_remote_capture_audio_muted(
    state: &Arc<AppState>,
    request: RemoteParticipantMutedRequest,
) -> Result<()> {
    super::set_room_voice_remote_capture_audio_muted(
        state,
        request.session_id,
        request.user_id,
        request.muted,
    )
    .await
}

async fn handle_set_room_voice_remote_video_watched(
    state: &Arc<AppState>,
    request: RemoteVideoWatchRequest,
) -> Result<()> {
    super::set_room_voice_remote_video_watched(
        state,
        request.session_id,
        request.participant_identity,
        request.track_sid,
        request.watched,
    )
    .await
}

async fn handle_get_room_voice_video_stats(
    state: &Arc<AppState>,
    request: VideoStatsRequest,
) -> Result<Option<VoipVideoStreamStats>> {
    super::get_room_voice_video_stats(
        state,
        request.session_id,
        request.participant_identity,
        request.track_sid,
    )
    .await
}

async fn handle_get_room_voice_connection_stats(
    state: &Arc<AppState>,
    request: LeaveCallRequest,
) -> Result<VoipVoiceConnectionStats> {
    super::get_room_voice_connection_stats(state, request.session_id).await
}

async fn handle_switch_room_voice_input_device(
    state: &Arc<AppState>,
    request: AudioDeviceRequest,
) -> Result<()> {
    super::switch_room_voice_input_device(state, request.session_id, request.device_id).await
}

async fn handle_switch_room_voice_output_device(
    state: &Arc<AppState>,
    request: AudioDeviceRequest,
) -> Result<()> {
    super::switch_room_voice_output_device(state, request.session_id, request.device_id).await
}

async fn handle_set_room_voice_audio_processing(
    state: &Arc<AppState>,
    request: AudioProcessingRequest,
) -> Result<()> {
    super::set_room_voice_audio_processing(state, request.session_id, request.config).await
}

async fn handle_start_room_voice_screen_share(
    state: &Arc<AppState>,
    request: ScreenShareRequest,
) -> Result<()> {
    super::start_room_voice_screen_share(state, request.session_id, request.config).await
}

async fn handle_stop_room_voice_screen_share(
    state: &Arc<AppState>,
    request: LeaveCallRequest,
) -> Result<()> {
    super::stop_room_voice_screen_share(state, request.session_id).await
}

async fn handle_set_room_voice_screen_share_preview_enabled(
    state: &Arc<AppState>,
    request: ScreenSharePreviewRequest,
) -> Result<()> {
    super::set_room_voice_screen_share_preview_enabled(state, request.session_id, request.enabled)
        .await
}

async fn handle_get_native_screen_audio_candidates(
    state: &Arc<AppState>,
    request: LeaveCallRequest,
) -> Result<Vec<VoipScreenAudioCandidate>> {
    super::get_native_screen_audio_candidates(state, request.session_id).await
}

async fn handle_get_native_screen_share_capabilities(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<VoipScreenShareCapabilities> {
    super::get_native_screen_share_capabilities(state).await
}

fn handle_get_room_voice_e2ee_status(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<VoipE2eeStatus> {
    super::get_room_voice_e2ee_status(state, request.client_id, request.room_id)
}

fn handle_get_native_voice_audio_devices(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<Vec<VoipAudioDeviceInfo>> {
    super::get_native_voice_audio_devices(state)
}

async fn handle_get_direct_call_eligibility(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<DirectCallEligibility> {
    super::get_direct_call_eligibility(state, request.client_id, request.room_id).await
}

async fn handle_send_rtc_call_notification(
    state: &Arc<AppState>,
    request: SendRtcCallNotificationRequest,
) -> Result<String> {
    super::send_rtc_call_notification(
        state,
        request.client_id,
        request.room_id,
        request.direct_target_user_id,
        request.call_intent,
        request.call_member_event_id,
        request.lifetime_ms,
    )
    .await
}

async fn handle_send_rtc_call_decline(
    state: &Arc<AppState>,
    request: SendRtcCallDeclineRequest,
) -> Result<()> {
    super::send_rtc_call_decline(
        state,
        request.client_id,
        request.room_id,
        request.notification_event_id,
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerRoomVoiceSoundboardRequest {
    client_id: String,
    room_id: String,
    mxc: String,
    shortcode: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    emoji: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    volume: Option<f32>,
    #[serde(default)]
    compat_pcm_base64: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StopRoomVoiceSoundboardRequest {
    client_id: String,
    room_id: String,
    #[serde(default)]
    play_id: Option<String>,
    #[serde(default)]
    all: Option<bool>,
}

async fn handle_trigger_room_voice_soundboard(
    state: &Arc<AppState>,
    request: TriggerRoomVoiceSoundboardRequest,
) -> Result<SoundboardTriggerResult> {
    super::trigger_room_voice_soundboard(
        state,
        request.client_id,
        request.room_id,
        SoundboardTriggerRequest {
            mxc: request.mxc,
            shortcode: request.shortcode,
            body: request.body,
            emoji: request.emoji,
            sha256: request.sha256,
            volume: request.volume,
            compat_pcm_base64: request.compat_pcm_base64,
        },
    )
    .await
}

async fn handle_stop_room_voice_soundboard(
    state: &Arc<AppState>,
    request: StopRoomVoiceSoundboardRequest,
) -> Result<SoundboardStopResult> {
    super::stop_room_voice_soundboard(
        state,
        request.client_id,
        request.room_id,
        request.play_id,
        request.all.unwrap_or(false),
    )
    .await
}

crate::command_registry::declare_mixed_commands! {
    JOIN_ROOM_VOICE {
        visibility: Public,
        id: "join_room_voice",
        request: JoinRoomVoiceRequest,
        response: VoipJoinResult,
        handler: Async(handle_join_room_voice)
    },
    LEAVE_CALL {
        visibility: Public,
        id: "leave_call",
        request: LeaveCallRequest,
        response: (),
        handler: Async(handle_leave_call)
    },
    SET_ROOM_VOICE_MICROPHONE_MUTED {
        visibility: Public,
        id: "set_room_voice_microphone_muted",
        request: MicrophoneMutedRequest,
        response: (),
        handler: Async(handle_set_room_voice_microphone_muted)
    },
    SET_ROOM_VOICE_MICROPHONE_TRANSMISSION_ENABLED {
        visibility: Public,
        id: "set_room_voice_microphone_transmission_enabled",
        request: MicrophoneTransmissionRequest,
        response: (),
        handler: Async(handle_set_room_voice_microphone_transmission_enabled)
    },
    SET_ROOM_VOICE_DEAFENED {
        visibility: Public,
        id: "set_room_voice_deafened",
        request: DeafenedRequest,
        response: (),
        handler: Async(handle_set_room_voice_deafened)
    },
    SET_ROOM_VOICE_REMOTE_PARTICIPANT_MUTED {
        visibility: Public,
        id: "set_room_voice_remote_participant_muted",
        request: RemoteParticipantMutedRequest,
        response: (),
        handler: Async(handle_set_room_voice_remote_participant_muted)
    },
    SET_ROOM_VOICE_REMOTE_CAPTURE_AUDIO_MUTED {
        visibility: Public,
        id: "set_room_voice_remote_capture_audio_muted",
        request: RemoteParticipantMutedRequest,
        response: (),
        handler: Async(handle_set_room_voice_remote_capture_audio_muted)
    },
    SET_ROOM_VOICE_REMOTE_VIDEO_WATCHED {
        visibility: Public,
        id: "set_room_voice_remote_video_watched",
        request: RemoteVideoWatchRequest,
        response: (),
        handler: Async(handle_set_room_voice_remote_video_watched)
    },
    GET_ROOM_VOICE_VIDEO_STATS {
        visibility: Public,
        id: "get_room_voice_video_stats",
        request: VideoStatsRequest,
        response: Option<VoipVideoStreamStats>,
        handler: Async(handle_get_room_voice_video_stats)
    },
    GET_ROOM_VOICE_CONNECTION_STATS {
        visibility: Public,
        id: "get_room_voice_connection_stats",
        request: LeaveCallRequest,
        response: VoipVoiceConnectionStats,
        handler: Async(handle_get_room_voice_connection_stats)
    },
    SWITCH_ROOM_VOICE_INPUT_DEVICE {
        visibility: Public,
        id: "switch_room_voice_input_device",
        request: AudioDeviceRequest,
        response: (),
        handler: Async(handle_switch_room_voice_input_device)
    },
    SWITCH_ROOM_VOICE_OUTPUT_DEVICE {
        visibility: Public,
        id: "switch_room_voice_output_device",
        request: AudioDeviceRequest,
        response: (),
        handler: Async(handle_switch_room_voice_output_device)
    },
    SET_ROOM_VOICE_AUDIO_PROCESSING {
        visibility: Public,
        id: "set_room_voice_audio_processing",
        request: AudioProcessingRequest,
        response: (),
        handler: Async(handle_set_room_voice_audio_processing)
    },
    START_ROOM_VOICE_SCREEN_SHARE {
        visibility: Public,
        id: "start_room_voice_screen_share",
        request: ScreenShareRequest,
        response: (),
        handler: Async(handle_start_room_voice_screen_share)
    },
    STOP_ROOM_VOICE_SCREEN_SHARE {
        visibility: Public,
        id: "stop_room_voice_screen_share",
        request: LeaveCallRequest,
        response: (),
        handler: Async(handle_stop_room_voice_screen_share)
    },
    SET_ROOM_VOICE_SCREEN_SHARE_PREVIEW_ENABLED {
        visibility: Public,
        id: "set_room_voice_screen_share_preview_enabled",
        request: ScreenSharePreviewRequest,
        response: (),
        handler: Async(handle_set_room_voice_screen_share_preview_enabled)
    },
    GET_NATIVE_SCREEN_AUDIO_CANDIDATES {
        visibility: Private,
        id: "get_native_screen_audio_candidates",
        request: LeaveCallRequest,
        response: Vec<VoipScreenAudioCandidate>,
        handler: Async(handle_get_native_screen_audio_candidates)
    },
    GET_NATIVE_SCREEN_SHARE_CAPABILITIES {
        visibility: Public,
        id: "get_native_screen_share_capabilities",
        request: AcceptAnyArgs,
        response: VoipScreenShareCapabilities,
        handler: Async(handle_get_native_screen_share_capabilities)
    },
    GET_ROOM_VOICE_E2EE_STATUS {
        visibility: Public,
        id: "get_room_voice_e2ee_status",
        request: ClientRoomRequest,
        response: VoipE2eeStatus,
        handler: Sync(handle_get_room_voice_e2ee_status)
    },
    GET_NATIVE_VOICE_AUDIO_DEVICES {
        visibility: Public,
        id: "get_native_voice_audio_devices",
        request: AcceptAnyArgs,
        response: Vec<VoipAudioDeviceInfo>,
        handler: Sync(handle_get_native_voice_audio_devices)
    },
    GET_DIRECT_CALL_ELIGIBILITY {
        visibility: Public,
        id: "get_direct_call_eligibility",
        request: ClientRoomRequest,
        response: DirectCallEligibility,
        handler: Async(handle_get_direct_call_eligibility)
    },
    SEND_RTC_CALL_NOTIFICATION {
        visibility: Public,
        id: "send_rtc_call_notification",
        request: SendRtcCallNotificationRequest,
        response: String,
        handler: Async(handle_send_rtc_call_notification)
    },
    SEND_RTC_CALL_DECLINE {
        visibility: Public,
        id: "send_rtc_call_decline",
        request: SendRtcCallDeclineRequest,
        response: (),
        handler: Async(handle_send_rtc_call_decline)
    },
    RESOLVE_ROOM_VOICE_FOCUS {
        visibility: Public,
        id: "resolve_room_voice_focus",
        request: ClientRoomRequest,
        response: VoipFocusResolution,
        handler: Async(handle_resolve_room_voice_focus)
    },
    APPROVE_ROOM_VOICE_SUBSCRIBER_FOCUS {
        visibility: Public,
        id: "approve_room_voice_subscriber_focus",
        request: ApproveSubscriberFocusRequest,
        response: (),
        handler: Async(handle_approve_room_voice_subscriber_focus)
    },
    TRIGGER_ROOM_VOICE_SOUNDBOARD {
        visibility: Public,
        id: "trigger_room_voice_soundboard",
        request: TriggerRoomVoiceSoundboardRequest,
        response: SoundboardTriggerResult,
        handler: Async(handle_trigger_room_voice_soundboard)
    },
    STOP_ROOM_VOICE_SOUNDBOARD {
        visibility: Public,
        id: "stop_room_voice_soundboard",
        request: StopRoomVoiceSoundboardRequest,
        response: SoundboardStopResult,
        handler: Async(handle_stop_room_voice_soundboard)
    },
}

#[cfg(test)]
mod soundboard_request_tests {
    use serde_json::json;

    use super::{StopRoomVoiceSoundboardRequest, TriggerRoomVoiceSoundboardRequest};

    #[test]
    fn soundboard_voip_requests_accept_omitted_and_null_optional_fields() {
        let minimal_trigger: TriggerRoomVoiceSoundboardRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "mxc": "mxc://example.org/clip",
            "shortcode": "airhorn",
        }))
        .expect("minimal trigger deserializes");
        assert_eq!(minimal_trigger.body, None);
        assert_eq!(minimal_trigger.volume, None);
        assert_eq!(minimal_trigger.compat_pcm_base64, None);

        let null_trigger: TriggerRoomVoiceSoundboardRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "mxc": "mxc://example.org/clip",
            "shortcode": "airhorn",
            "body": null,
            "emoji": null,
            "sha256": null,
            "volume": null,
            "compatPcmBase64": null,
        }))
        .expect("null-optionals trigger deserializes");
        assert_eq!(null_trigger.emoji, None);
        assert_eq!(null_trigger.compat_pcm_base64, None);

        let compat_trigger: TriggerRoomVoiceSoundboardRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "mxc": "mxc://example.org/clip",
            "shortcode": "airhorn",
            "compatPcmBase64": "AAAA",
        }))
        .expect("compat trigger deserializes");
        assert_eq!(compat_trigger.compat_pcm_base64.as_deref(), Some("AAAA"));

        let null_stop: StopRoomVoiceSoundboardRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "playId": "play-1",
            "all": null,
        }))
        .expect("stop with null all deserializes");
        assert_eq!(null_stop.play_id.as_deref(), Some("play-1"));
        assert_eq!(null_stop.all, None);

        let all_stop: StopRoomVoiceSoundboardRequest = serde_json::from_value(json!({
            "clientId": "client-1",
            "roomId": "!room:example.org",
            "playId": null,
            "all": true,
        }))
        .expect("stop-all deserializes");
        assert_eq!(all_stop.play_id, None);
        assert_eq!(all_stop.all, Some(true));
    }
}

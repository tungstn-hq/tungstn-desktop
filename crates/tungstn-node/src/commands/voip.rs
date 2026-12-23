//! VoIP command handlers.
//!
//! Two responsibilities:
//! 1. Room voice: native LiveKit media + MatrixRTC membership
//! 2. MatrixRTC call notifications for room and DM voice

pub(crate) mod routing;

use tungstn_core::error::CoreError;
use tungstn_ipc_types::{
    CommandErrorCode, DirectCallEligibility, RtcCallIntent, SoundboardStopResult,
    SoundboardTriggerRequest, SoundboardTriggerResult, VoipAudioDeviceInfo,
    VoipAudioProcessingConfig, VoipAudioSessionConfig, VoipE2eeStatus, VoipFocusResolution,
    VoipJoinResult, VoipScreenAudioCandidate, VoipScreenShareCapabilities, VoipScreenShareConfig,
    VoipVideoStreamStats, VoipVoiceConnectionStats,
};

use super::error_projection::{log_command_error, map_soundboard_error};
use crate::error::{CommandError, ErrorKind, Result};
use crate::state::AppState;

// ── Room voice ────────────────────────────────────────────────────────────────

async fn approve_room_voice_subscriber_focus(
    state: &AppState,
    session_id: String,
    approved_focus_origin: String,
) -> Result<()> {
    state
        .app
        .voip()
        .approve_room_voice_subscriber_focus(&session_id, &approved_focus_origin)
        .await
        .map_err(|error| {
            log_command_error("approve_room_voice_subscriber_focus failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to approve external voice server")
        })
}

fn map_resolve_room_voice_focus_error(error: CoreError) -> CommandError {
    match error {
        CoreError::VoipJoinPermissionDenied => CommandError {
            code: Some(CommandErrorCode::VoipJoinPermissionDenied),
            ..CommandError::new(ErrorKind::Other, error.to_string())
        },
        other => {
            log_command_error("resolve_room_voice_focus failed", &other);
            CommandError::new(ErrorKind::Other, "Failed to resolve voice server")
        }
    }
}

fn map_join_room_voice_error(error: CoreError) -> CommandError {
    match error {
        CoreError::VoipExternalFocusConsentRequired { .. } => CommandError {
            code: Some(CommandErrorCode::VoipExternalFocusConsentRequired),
            ..CommandError::new(ErrorKind::Other, error.to_string())
        },
        CoreError::VoipJoinPermissionDenied => CommandError {
            code: Some(CommandErrorCode::VoipJoinPermissionDenied),
            ..CommandError::new(ErrorKind::Other, error.to_string())
        },
        other => {
            log_command_error("join_room_voice failed", &other);
            CommandError::new(ErrorKind::Other, "Failed to join voice room")
        }
    }
}

async fn resolve_room_voice_focus(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<VoipFocusResolution> {
    state
        .app
        .voip()
        .resolve_room_voice_focus(state.app.clients(), &client_id, &room_id)
        .await
        .map_err(map_resolve_room_voice_focus_error)
}

#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the typed join_room_voice IPC parameters including focus approval and local mutes"
)]
async fn join_room_voice(
    state: &AppState,
    client_id: String,
    room_id: String,
    audio: VoipAudioSessionConfig,
    microphone_transmission_enabled: bool,
    microphone_transmission_revision: u64,
    approved_focus_origin: Option<String>,
    muted_remote_user_ids: Vec<String>,
    muted_remote_capture_audio_user_ids: Vec<String>,
    call_intent: Option<RtcCallIntent>,
) -> Result<VoipJoinResult> {
    state
        .app
        .voip()
        .join_room_voice(
            state.app.clients(),
            &client_id,
            &room_id,
            audio,
            microphone_transmission_enabled,
            microphone_transmission_revision,
            approved_focus_origin,
            muted_remote_user_ids,
            muted_remote_capture_audio_user_ids,
            call_intent.unwrap_or(RtcCallIntent::Audio),
        )
        .await
        .map_err(map_join_room_voice_error)
}

async fn set_room_voice_microphone_muted(
    state: &AppState,
    session_id: String,
    muted: bool,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_microphone_muted(&session_id, muted)
        .await
        .map_err(|error| {
            log_command_error("set_room_voice_microphone_muted failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to update microphone mute state")
        })
}

async fn set_room_voice_microphone_transmission_enabled(
    state: &AppState,
    session_id: String,
    enabled: bool,
    revision: u64,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_microphone_transmission_enabled(&session_id, enabled, revision)
        .await
        .map_err(|error| {
            log_command_error(
                "set_room_voice_microphone_transmission_enabled failed",
                &error,
            );
            CommandError::new(
                ErrorKind::Other,
                "Failed to update microphone transmission state",
            )
        })
}

async fn set_room_voice_deafened(
    state: &AppState,
    session_id: String,
    deafened: bool,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_deafened(&session_id, deafened)
        .await
        .map_err(|error| {
            log_command_error("set_room_voice_deafened failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to update deafen state")
        })
}

async fn set_room_voice_remote_participant_muted(
    state: &AppState,
    session_id: String,
    user_id: String,
    muted: bool,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_remote_participant_muted(&session_id, user_id, muted)
        .await
        .map_err(|error| {
            log_command_error("set_room_voice_remote_participant_muted failed", &error);
            CommandError::new(
                ErrorKind::Other,
                "Failed to update remote participant mute state",
            )
        })
}

async fn set_room_voice_remote_capture_audio_muted(
    state: &AppState,
    session_id: String,
    user_id: String,
    muted: bool,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_remote_capture_audio_muted(&session_id, user_id, muted)
        .await
        .map_err(|error| {
            log_command_error("set_room_voice_remote_capture_audio_muted failed", &error);
            CommandError::new(
                ErrorKind::Other,
                "Failed to update remote stream audio mute state",
            )
        })
}

async fn set_room_voice_remote_video_watched(
    state: &AppState,
    session_id: String,
    participant_identity: String,
    track_sid: String,
    watched: bool,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_remote_video_watched(&session_id, participant_identity, track_sid, watched)
        .await
        .map_err(|error| {
            log_command_error("set_room_voice_remote_video_watched failed", &error);
            CommandError::new(
                ErrorKind::Other,
                "Failed to update remote video watch state",
            )
        })
}

async fn get_room_voice_video_stats(
    state: &AppState,
    session_id: String,
    participant_identity: String,
    track_sid: String,
) -> Result<Option<VoipVideoStreamStats>> {
    state
        .app
        .voip()
        .room_voice_video_stats(&session_id, participant_identity, track_sid)
        .await
        .map_err(|error| {
            tracing::debug!(%error, "get_room_voice_video_stats failed");
            CommandError::new(ErrorKind::Other, "Failed to read native video statistics")
        })
}

async fn get_room_voice_connection_stats(
    state: &AppState,
    session_id: String,
) -> Result<VoipVoiceConnectionStats> {
    state
        .app
        .voip()
        .room_voice_connection_stats(&session_id)
        .await
        .map_err(|error| {
            tracing::debug!(%error, "get_room_voice_connection_stats failed");
            CommandError::new(
                ErrorKind::Other,
                "Failed to read native voice connection statistics",
            )
        })
}

async fn switch_room_voice_input_device(
    state: &AppState,
    session_id: String,
    device_id: Option<String>,
) -> Result<()> {
    state
        .app
        .voip()
        .switch_room_voice_input_device(&session_id, device_id.as_deref())
        .await
        .map_err(|error| {
            log_command_error("switch_room_voice_input_device failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to switch microphone")
        })
}

async fn switch_room_voice_output_device(
    state: &AppState,
    session_id: String,
    device_id: Option<String>,
) -> Result<()> {
    state
        .app
        .voip()
        .switch_room_voice_output_device(&session_id, device_id.as_deref())
        .await
        .map_err(|error| {
            log_command_error("switch_room_voice_output_device failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to switch voice output")
        })
}

async fn set_room_voice_audio_processing(
    state: &AppState,
    session_id: String,
    config: VoipAudioProcessingConfig,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_audio_processing(&session_id, config)
        .await
        .map_err(|error| {
            log_command_error("set_room_voice_audio_processing failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to update audio processing")
        })
}

async fn start_room_voice_screen_share(
    state: &AppState,
    session_id: String,
    config: VoipScreenShareConfig,
) -> Result<()> {
    state
        .app
        .voip()
        .start_room_voice_screen_share(&session_id, config)
        .await
        .map_err(|error| {
            log_command_error("start_room_voice_screen_share failed", &error);
            CommandError::new(ErrorKind::Other, error.to_string())
        })
}

async fn stop_room_voice_screen_share(state: &AppState, session_id: String) -> Result<()> {
    state
        .app
        .voip()
        .stop_room_voice_screen_share(&session_id)
        .await
        .map_err(|error| {
            log_command_error("stop_room_voice_screen_share failed", &error);
            CommandError::new(ErrorKind::Other, error.to_string())
        })
}

async fn set_room_voice_screen_share_preview_enabled(
    state: &AppState,
    session_id: String,
    enabled: bool,
) -> Result<()> {
    state
        .app
        .voip()
        .set_room_voice_screen_share_preview_enabled(&session_id, enabled)
        .await
        .map_err(|error| {
            tracing::debug!(%error, "set_room_voice_screen_share_preview_enabled failed");
            CommandError::new(ErrorKind::Other, "Failed to update screen-share preview")
        })
}

async fn get_native_screen_audio_candidates(
    state: &AppState,
    session_id: String,
) -> Result<Vec<VoipScreenAudioCandidate>> {
    state
        .app
        .voip()
        .native_screen_audio_candidates(&session_id)
        .await
        .map_err(|error| {
            log_command_error("get_native_screen_audio_candidates failed", &error);
            CommandError::new(ErrorKind::Other, error.to_string())
        })
}

async fn get_native_screen_share_capabilities(
    state: &AppState,
) -> Result<VoipScreenShareCapabilities> {
    state
        .app
        .voip()
        .native_screen_share_capabilities()
        .await
        .map_err(|error| {
            log_command_error("get_native_screen_share_capabilities failed", &error);
            CommandError::new(
                ErrorKind::Other,
                "Failed to inspect native screen-share capabilities",
            )
        })
}

async fn leave_call(state: &AppState, session_id: String) -> Result<()> {
    state.app.voip().leave_call(&session_id).await.map_err(|e| {
        log_command_error("leave_call failed", &e);
        CommandError::new(ErrorKind::Other, "Failed to leave call")
    })
}

fn get_room_voice_e2ee_status(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<VoipE2eeStatus> {
    state
        .app
        .voip()
        .get_room_voice_e2ee_status(&client_id, &room_id)
        .map_err(|e| {
            log_command_error("get_room_voice_e2ee_status failed", &e);
            CommandError::new(ErrorKind::Other, "Failed to get room voice E2EE status")
        })
}

fn get_native_voice_audio_devices(state: &AppState) -> Result<Vec<VoipAudioDeviceInfo>> {
    state
        .app
        .voip()
        .native_voice_audio_devices()
        .map_err(|error| {
            log_command_error("get_native_voice_audio_devices failed", &error);
            CommandError::new(ErrorKind::Other, "Failed to enumerate native audio devices")
        })
}

async fn get_direct_call_eligibility(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<DirectCallEligibility> {
    tungstn_core::voip::signaling::get_direct_call_eligibility(
        state.app.clients(),
        &client_id,
        &room_id,
    )
    .await
    .map_err(|e| {
        log_command_error("get_direct_call_eligibility failed", &e);
        CommandError::new(ErrorKind::Other, "Failed to get direct call eligibility")
    })
}

async fn send_rtc_call_notification(
    state: &AppState,
    client_id: String,
    room_id: String,
    direct_target_user_id: String,
    call_intent: RtcCallIntent,
    call_member_event_id: String,
    lifetime_ms: u64,
) -> Result<String> {
    tungstn_core::voip::signaling::send_rtc_call_notification(
        state.app.clients(),
        &client_id,
        &room_id,
        direct_target_user_id,
        call_intent,
        call_member_event_id,
        lifetime_ms,
    )
    .await
    .map_err(|e| {
        log_command_error("send_rtc_call_notification failed", &e);
        CommandError::new(
            ErrorKind::Other,
            "Failed to send MatrixRTC call notification",
        )
    })
}

async fn send_rtc_call_decline(
    state: &AppState,
    client_id: String,
    room_id: String,
    notification_event_id: String,
) -> Result<()> {
    tungstn_core::voip::signaling::send_rtc_call_decline(
        state.app.clients(),
        &client_id,
        &room_id,
        &notification_event_id,
    )
    .await
    .map_err(|e| {
        log_command_error("send_rtc_call_decline failed", &e);
        CommandError::new(
            ErrorKind::Other,
            "Failed to decline MatrixRTC call notification",
        )
    })
}

async fn trigger_room_voice_soundboard(
    state: &AppState,
    client_id: String,
    room_id: String,
    request: SoundboardTriggerRequest,
) -> Result<SoundboardTriggerResult> {
    state
        .app
        .voip()
        .trigger_room_voice_soundboard(state.app.clients(), &client_id, &room_id, request)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "trigger_room_voice_soundboard failed",
                "Failed to trigger soundboard clip",
            )
        })
}

async fn stop_room_voice_soundboard(
    state: &AppState,
    client_id: String,
    room_id: String,
    play_id: Option<String>,
    all: bool,
) -> Result<SoundboardStopResult> {
    state
        .app
        .voip()
        .stop_room_voice_soundboard(&client_id, &room_id, play_id, all)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "stop_room_voice_soundboard failed",
                "Failed to stop soundboard playback",
            )
        })
}

#[cfg(test)]
mod tests {
    use tungstn_core::error::CoreError;
    use tungstn_ipc_types::{CommandErrorCode, ErrorKind};

    use super::{map_join_room_voice_error, map_resolve_room_voice_focus_error};

    #[test]
    fn voip_join_and_focus_error_mappers_preserve_permission_denied_and_sanitize_other_errors() {
        let join_denied = map_join_room_voice_error(CoreError::VoipJoinPermissionDenied);
        assert!(matches!(join_denied.kind, ErrorKind::Other));
        assert_eq!(
            join_denied.code,
            Some(CommandErrorCode::VoipJoinPermissionDenied)
        );
        assert_eq!(
            join_denied.message,
            "You do not have permission to join voice in this room"
        );

        let focus_denied = map_resolve_room_voice_focus_error(CoreError::VoipJoinPermissionDenied);
        assert!(matches!(focus_denied.kind, ErrorKind::Other));
        assert_eq!(
            focus_denied.code,
            Some(CommandErrorCode::VoipJoinPermissionDenied)
        );
        assert_eq!(
            focus_denied.message,
            "You do not have permission to join voice in this room"
        );

        let consent = map_join_room_voice_error(CoreError::VoipExternalFocusConsentRequired {
            focus_origin: "https://sfu.example.org".to_owned(),
        });
        assert_eq!(
            consent.code,
            Some(CommandErrorCode::VoipExternalFocusConsentRequired)
        );

        let join_other = map_join_room_voice_error(CoreError::msg("internal livekit panic"));
        assert_eq!(join_other.code, None);
        assert_eq!(join_other.message, "Failed to join voice room");

        let focus_other =
            map_resolve_room_voice_focus_error(CoreError::msg("internal well-known detail"));
        assert_eq!(focus_other.code, None);
        assert_eq!(focus_other.message, "Failed to resolve voice server");
    }
}

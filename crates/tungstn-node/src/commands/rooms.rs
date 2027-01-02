//! Room commands.

mod access;
mod appearance;
mod discovery;
mod emoticons;
mod members;
mod messaging;
pub(crate) mod routing;
mod soundboard;
#[path = "rooms/timeline.rs"]
mod timeline;

use super::error_projection::{
    log_command_error, map_command_error, sanitize_expected_remote_lookup_err,
};
use super::helpers::{
    find_authenticated_client, find_visible_joined_room_handle, with_known_room_handle,
    with_visible_joined_room_and_client, with_visible_joined_room_handle,
    with_visible_non_space_room_handle,
};
use crate::error::{CommandError, ErrorKind, Result, project_core_error};
use crate::state::AppState;
use tungstn_core::emoticons::{
    RoomEmoticonState, TungstnEmojiMeta, TungstnEmojiRepair, TungstnEmojiRepairRequest,
};
use tungstn_core::error::CoreError;
use tungstn_ipc_types::{
    self as ipc, CreateRoomRequest, MediaUploadConfig, RoomAccessPreview, RoomBridgeState,
    RoomKnockRequests, RoomPollHistoryState, RoomSummary, RoomVisibility, VoipRoomParticipant,
};

pub(super) use discovery::{get_my_profile, get_room_versions_capability};
use emoticons::packs::{
    CreateRoomEmoticonPackFileRequest, UpdateRoomEmoticonPackFileRequest,
    UpdateRoomEmoticonPackRequest,
};
use emoticons::{
    CreateRoomEmoticonFileRequest, CreateRoomEmoticonRequest, UpdateRoomEmoticonFileRequest,
    UpdateRoomEmoticonRequest,
};
pub(crate) use tungstn_ipc_types::{
    TimelinePaginationOptions, TimelinePaginationResult, TimelineSubscription,
};

const INVITE_GENERIC_ERROR_MESSAGE: &str = "Failed to invite user";

pub(super) fn optional_media(
    data: Option<Vec<u8>>,
    mime_type: Option<String>,
) -> Option<(Vec<u8>, String)> {
    match (data, mime_type) {
        (Some(bytes), Some(mime)) => Some((bytes, mime)),
        _ => None,
    }
}

async fn get_rooms(state: &AppState, client_id: String) -> Result<Vec<RoomSummary>> {
    let handles = super::helpers::room_handles_for_client(state, &client_id)?;
    let mut summaries = Vec::with_capacity(handles.len());
    for handle in &handles {
        summaries.push(handle.local_summary().await);
    }
    Ok(summaries)
}

async fn get_media_upload_config(state: &AppState, client_id: String) -> Result<MediaUploadConfig> {
    let client = find_authenticated_client(state, Some(&client_id))?;
    let max_upload_bytes = client
        .media()
        .max_upload_size()
        .await
        .map_err(project_core_error)?;

    Ok(MediaUploadConfig { max_upload_bytes })
}

async fn get_room(state: &AppState, client_id: String, room_id: String) -> Result<RoomSummary> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        Ok(handle.local_summary().await)
    })
    .await
}

async fn leave_room(state: &AppState, client_id: String, room_id: String) -> Result<()> {
    state
        .app
        .clients()
        .leave_room(&client_id, &room_id)
        .await
        .map_err(|e| map_command_error(e, "Failed to leave room", "Failed to leave room"))
}

async fn upgrade_room(
    state: &AppState,
    client_id: String,
    room_id: String,
    new_version: String,
) -> Result<String> {
    with_known_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .upgrade(&new_version)
            .await
            .map_err(|e| map_command_error(e, "Failed to upgrade room", "Failed to upgrade room"))
    })
    .await
}

async fn get_room_notification_mode(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<ipc::PushRule> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        Ok(handle.push_rule().await)
    })
    .await
}

async fn get_room_notification_settings(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<ipc::RoomNotificationSettingsState> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        Ok(handle.notification_settings_state().await)
    })
    .await
}

async fn set_room_notification_setting(
    state: &AppState,
    client_id: String,
    room_id: String,
    mode: ipc::RoomNotificationModeSetting,
) -> Result<()> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.set_notification_setting(mode).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to set room notification setting",
                "Failed to update room notification setting",
            )
        })
    })
    .await
}

async fn set_room_notification_mode(
    state: &AppState,
    client_id: String,
    room_id: String,
    mode: ipc::PushRule,
) -> Result<()> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.set_push_rule(mode).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to set room notification mode",
                "Failed to update room notification mode",
            )
        })
    })
    .await
}

async fn get_room_bridge_state(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomBridgeState> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.settings().bridge_state().await.map_err(|e| {
            map_command_error(
                e,
                "Failed to get room bridge state",
                "Failed to load room bridge state",
            )
        })
    })
    .await
}

async fn get_room_poll_history_state(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomPollHistoryState> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.settings().poll_history_state().await.map_err(|e| {
            map_command_error(
                e,
                "Failed to get room poll history state",
                "Failed to load room poll history",
            )
        })
    })
    .await
}

fn validate_create_room_request(request: &CreateRoomRequest) -> Result<()> {
    if request.visibility == RoomVisibility::Public
        && request
            .room_alias_name
            .as_deref()
            .is_none_or(|alias| alias.trim().is_empty())
    {
        return Err(CommandError::invalid_arguments(
            "Public rooms need a room address.",
        ));
    }

    Ok(())
}

fn map_create_room_entry_error(error: CoreError) -> CommandError {
    log_command_error("Failed to create room entry", &error);
    let mut command_error = project_core_error(error);
    if !command_error.message.trim().is_empty() {
        command_error.message =
            format!("Failed to create room or space: {}", command_error.message);
    } else {
        command_error.message = "Failed to create room or space".to_owned();
    }
    command_error
}

async fn create_room_entry(
    state: &AppState,
    client_id: String,
    request: CreateRoomRequest,
) -> Result<String> {
    validate_create_room_request(&request)?;

    state
        .app
        .clients()
        .create_room_entry(&client_id, request)
        .await
        .map_err(map_create_room_entry_error)
}

async fn invite_user(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
) -> Result<()> {
    state
        .app
        .clients()
        .invite_user(&client_id, &room_id, &user_id)
        .await
        .map_err(map_invite_user_error)
}

fn map_invite_user_error(error: tungstn_core::error::CoreError) -> CommandError {
    log_command_error("Failed to invite user", &error);
    let mut command_error = project_core_error(error);
    if !matches!(command_error.kind, ErrorKind::InvalidArguments) {
        command_error.message = INVITE_GENERIC_ERROR_MESSAGE.to_string();
    }
    command_error
}

async fn accept_invite(state: &AppState, client_id: String, room_id: String) -> Result<()> {
    state
        .app
        .clients()
        .accept_invite(&client_id, &room_id)
        .await
        .map_err(|e| map_command_error(e, "Failed to accept invite", "Failed to accept invite"))
}

async fn decline_invite(
    state: &AppState,
    client_id: String,
    room_id: String,
    block_sender: bool,
) -> Result<()> {
    state
        .app
        .clients()
        .decline_invite(&client_id, &room_id, block_sender)
        .await
        .map_err(|e| map_command_error(e, "Failed to decline invite", "Failed to decline invite"))
}

fn map_join_room_error(error: CoreError) -> CommandError {
    if matches!(error, CoreError::RoomJoinCancelled) {
        tracing::debug!("Room join cancelled");
        return project_core_error(error);
    }
    map_command_error(
        error,
        "Failed to join room",
        "Failed to join room. Check the address and try again.",
    )
}

async fn join_room_by_address(
    state: &AppState,
    client_id: Option<String>,
    address: String,
    operation_id: Option<String>,
) -> Result<String> {
    state
        .app
        .clients()
        .join_room_by_address_with_operation(
            client_id.as_deref(),
            &address,
            operation_id.as_deref(),
        )
        .await
        .map_err(map_join_room_error)
}

fn cancel_room_join(state: &AppState, operation_id: String) -> Result<()> {
    state.app.clients().cancel_room_join(&operation_id);
    Ok(())
}

async fn preview_room_by_address(
    state: &AppState,
    client_id: Option<String>,
    address: String,
) -> Result<RoomAccessPreview> {
    state
        .app
        .clients()
        .preview_room_by_address(client_id.as_deref(), &address)
        .await
        .map_err(sanitize_expected_remote_lookup_err(
            "Failed to load room access details. Check the address and try again.",
        ))
}

async fn knock_room_by_address(
    state: &AppState,
    client_id: Option<String>,
    address: String,
    reason: Option<String>,
) -> Result<String> {
    state
        .app
        .clients()
        .knock_room_by_address(client_id.as_deref(), &address, reason.as_deref())
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to knock on room",
                "Failed to request access. Check the address and try again.",
            )
        })
}

async fn cancel_knock_request(state: &AppState, client_id: String, room_id: String) -> Result<()> {
    state
        .app
        .clients()
        .cancel_knock_request(&client_id, &room_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to cancel knock request",
                "Failed to cancel the access request.",
            )
        })
}

async fn get_room_knock_requests(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomKnockRequests> {
    state
        .app
        .clients()
        .get_room_knock_requests(&client_id, &room_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to get knock requests",
                "Failed to load access requests.",
            )
        })
}

async fn accept_knock_request(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
) -> Result<()> {
    state
        .app
        .clients()
        .accept_knock_request(&client_id, &room_id, &user_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to accept knock request",
                "Failed to accept the access request.",
            )
        })
}

async fn decline_knock_request(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .decline_knock_request(&client_id, &room_id, &user_id, reason.as_deref())
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to decline knock request",
                "Failed to decline the access request.",
            )
        })
}

async fn ban_knock_request(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
    reason: Option<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .ban_knock_request(&client_id, &room_id, &user_id, reason.as_deref())
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to ban knock request",
                "Failed to ban the requester.",
            )
        })
}

async fn mark_knock_request_seen(
    state: &AppState,
    client_id: String,
    room_id: String,
    user_id: String,
) -> Result<()> {
    state
        .app
        .clients()
        .mark_knock_request_seen(&client_id, &room_id, &user_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to mark knock request as seen",
                "Failed to update the access request.",
            )
        })
}

async fn create_direct_message(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<String> {
    state
        .app
        .clients()
        .create_direct_message(&client_id, &user_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to create direct message",
                "Failed to start chat. Check the user ID and try again.",
            )
        })
}

// --- Emoticons (delegated) ---

async fn get_room_emoticon_state(
    state: &AppState,
    client_id: String,
    room_id: String,
    local_only: bool,
) -> Result<RoomEmoticonState> {
    emoticons::get_room_emoticon_state(state, client_id, room_id, local_only).await
}

fn record_room_emoticon_fetch_failure(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    url: Option<String>,
) -> Result<()> {
    emoticons::record_room_emoticon_fetch_failure(state, client_id, room_id, emoji_id, url)
}

fn record_room_emoticon_validated(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    url: Option<String>,
) -> Result<()> {
    emoticons::record_room_emoticon_validated(state, client_id, room_id, emoji_id, url)
}

async fn create_room_emoticon(state: &AppState, request: CreateRoomEmoticonRequest) -> Result<()> {
    emoticons::create_room_emoticon(state, request).await
}

async fn update_room_emoticon(state: &AppState, request: UpdateRoomEmoticonRequest) -> Result<()> {
    emoticons::update_room_emoticon(state, request).await
}

async fn delete_room_emoticon(
    state: &AppState,
    client_id: String,
    room_id: String,
    state_key: String,
    shortcode: String,
) -> Result<()> {
    emoticons::delete_room_emoticon(state, client_id, room_id, state_key, shortcode).await
}

async fn upsert_room_emoticon_metadata(
    state: &AppState,
    client_id: String,
    room_id: String,
    metadata: TungstnEmojiMeta,
) -> Result<()> {
    emoticons::upsert_room_emoticon_metadata(state, client_id, room_id, metadata).await
}

async fn delete_room_emoticon_metadata(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<()> {
    emoticons::delete_room_emoticon_metadata(state, client_id, room_id, emoji_id).await
}

async fn upsert_room_emoticon_repair(
    state: &AppState,
    client_id: String,
    room_id: String,
    repair: TungstnEmojiRepair,
) -> Result<()> {
    emoticons::upsert_room_emoticon_repair(state, client_id, room_id, repair).await
}

async fn delete_room_emoticon_repair(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<()> {
    emoticons::delete_room_emoticon_repair(state, client_id, room_id, emoji_id).await
}

async fn request_room_emoticon_repair(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<TungstnEmojiRepairRequest> {
    emoticons::request_room_emoticon_repair(state, client_id, room_id, emoji_id).await
}

async fn delete_room_emoticon_repair_request(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
) -> Result<()> {
    emoticons::delete_room_emoticon_repair_request(state, client_id, room_id, emoji_id).await
}

async fn synthesize_room_missing_emoticon_sidecars(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<u32> {
    emoticons::synthesize_room_missing_emoticon_sidecars(state, client_id, room_id).await
}

async fn publish_room_repair_location(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    mxc_url: String,
    mirrors: Vec<String>,
) -> Result<()> {
    emoticons::publish_room_repair_location(state, client_id, room_id, emoji_id, mxc_url, mirrors)
        .await
}

async fn relink_room_emoticon_metadata(
    state: &AppState,
    client_id: String,
    room_id: String,
    emoji_id: String,
    new_image_key: String,
) -> Result<()> {
    emoticons::relink_room_emoticon_metadata(state, client_id, room_id, emoji_id, new_image_key)
        .await
}

// --- Timeline (delegated) ---

#[allow(
    clippy::too_many_arguments,
    reason = "open_room_timeline forwards the flat wire request parameters to timeline::open_room_timeline"
)]
async fn open_room_timeline(
    state: &AppState,
    client_id: String,
    room_id: String,
    anchor_event_id: Option<String>,
    scope: tungstn_ipc_types::TimelineScope,
    parent_generation: Option<u64>,
    items_only: bool,
    force_refresh: bool,
) -> Result<TimelineSubscription> {
    timeline::open_room_timeline(
        state,
        client_id,
        room_id,
        anchor_event_id,
        scope,
        parent_generation,
        items_only,
        force_refresh,
    )
    .await
}

async fn open_room_timeline_around_event(
    state: &AppState,
    view: tungstn_ipc_types::TimelineView,
    parent_generation: Option<u64>,
    event_id: String,
    num_context_events: Option<u16>,
    items_only: bool,
) -> Result<TimelineSubscription> {
    timeline::open_room_timeline_around_event(
        state,
        view,
        parent_generation,
        event_id,
        num_context_events,
        items_only,
    )
    .await
}

async fn close_room_timeline(
    state: &AppState,
    view: tungstn_ipc_types::TimelineView,
    generation: Option<u64>,
) -> Result<()> {
    timeline::close_room_timeline(state, view, generation).await
}

async fn unsubscribe(state: &AppState, subscription_id: String) -> Result<()> {
    timeline::unsubscribe(state, subscription_id).await
}

#[expect(
    dead_code,
    reason = "legacy command wrapper remains available while the option-bearing command is canonical"
)]
pub(crate) async fn paginate_backward(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<TimelinePaginationResult> {
    timeline::paginate_backward(state, client_id, room_id).await
}

async fn paginate_backward_with_options(
    state: &AppState,
    client_id: String,
    room_id: String,
    options: Option<TimelinePaginationOptions>,
) -> Result<TimelinePaginationResult> {
    timeline::paginate_backward_with_options(state, client_id, room_id, options).await
}

#[expect(
    dead_code,
    reason = "legacy command wrapper remains available while the option-bearing command is canonical"
)]
pub(crate) async fn paginate_forward(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<TimelinePaginationResult> {
    timeline::paginate_forward(state, client_id, room_id).await
}

async fn paginate_forward_with_options(
    state: &AppState,
    client_id: String,
    room_id: String,
    options: Option<TimelinePaginationOptions>,
) -> Result<TimelinePaginationResult> {
    timeline::paginate_forward_with_options(state, client_id, room_id, options).await
}

async fn toggle_reaction(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_id: String,
    key: String,
    metadata: Option<tungstn_ipc_types::ReactionExtraMetadata>,
) -> Result<()> {
    timeline::toggle_reaction(state, client_id, room_id, event_id, key, metadata).await
}

async fn retry_local_message(
    state: &AppState,
    client_id: String,
    room_id: String,
    transaction_id: String,
) -> Result<()> {
    timeline::retry_local_message(state, client_id, room_id, transaction_id).await
}

async fn discard_local_message(
    state: &AppState,
    client_id: String,
    room_id: String,
    transaction_id: String,
) -> Result<()> {
    timeline::discard_local_message(state, client_id, room_id, transaction_id).await
}

#[allow(clippy::too_many_arguments, reason = "stable remediation IPC schema")]
async fn resolve_local_send_failure(
    state: &AppState,
    client_id: String,
    room_id: String,
    transaction_id: String,
    expected_failure_revision: String,
    expected_incident_key: Option<String>,
    scope: tungstn_ipc_types::LocalSendFailureScope,
    action: tungstn_ipc_types::LocalSendFailureAction,
) -> Result<tungstn_ipc_types::LocalSendFailureResolutionResult> {
    timeline::resolve_local_send_failure(
        state,
        client_id,
        room_id,
        transaction_id,
        expected_failure_revision,
        expected_incident_key,
        scope,
        action,
    )
    .await
}

async fn get_room_voice_participants(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<Vec<VoipRoomParticipant>> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle.voice_participants().await.map_err(|e| {
            map_command_error(
                e,
                "Failed to get room voice participants",
                "Failed to get room voice participants",
            )
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_request(
        visibility: RoomVisibility,
        room_alias_name: Option<&str>,
    ) -> CreateRoomRequest {
        CreateRoomRequest {
            name: "General".to_owned(),
            topic: None,
            room_type: tungstn_ipc_types::RoomType::Default,
            visibility,
            enable_e2ee: true,
            room_alias_name: room_alias_name.map(ToOwned::to_owned),
            parent_space_id: None,
        }
    }

    #[test]
    fn validate_create_room_request_rejects_public_rooms_without_address() {
        let error = validate_create_room_request(&create_request(RoomVisibility::Public, None))
            .expect_err("public rooms should include a local address before SDK create-room");

        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert_eq!(error.message, "Public rooms need a room address.");
    }

    #[test]
    fn validate_create_room_request_allows_public_rooms_with_address() {
        validate_create_room_request(&create_request(RoomVisibility::Public, Some("general")))
            .expect("public rooms with a local address should remain valid");
    }

    #[test]
    fn validate_create_room_request_allows_private_rooms_without_address() {
        validate_create_room_request(&create_request(RoomVisibility::Private, None))
            .expect("private rooms do not need a local address");
    }

    #[test]
    fn map_create_room_entry_error_preserves_matrix_reason() {
        let error = map_create_room_entry_error(CoreError::MatrixApi {
            kind: "M_ROOM_IN_USE".to_owned(),
            code: Some("400".to_owned()),
            msg: "Room alias already taken".to_owned(),
        });

        assert!(matches!(error.kind, ErrorKind::MatrixApi));
        assert_eq!(error.matrix_error_code.as_deref(), Some("M_ROOM_IN_USE"));
        assert_eq!(
            error.message,
            "Failed to create room or space: Room alias already taken"
        );
    }

    #[test]
    fn map_create_room_entry_error_preserves_post_create_context() {
        let error = map_create_room_entry_error(CoreError::RoomCreatedWithoutParent);

        assert!(matches!(error.kind, ErrorKind::Other));
        assert_eq!(
            error.message,
            "Failed to create room or space: Room was created, but could not be added to the parent space"
        );
    }

    #[test]
    fn map_join_room_error_preserves_cancellation_code_and_message() {
        let cancelled = map_join_room_error(CoreError::RoomJoinCancelled);

        assert!(matches!(cancelled.kind, ErrorKind::Other));
        assert_eq!(
            cancelled.code,
            Some(tungstn_ipc_types::CommandErrorCode::RoomJoinCancelled)
        );
        assert_eq!(cancelled.matrix_error_code, None);
        assert_eq!(cancelled.http_status_code, None);
        assert_eq!(cancelled.message, "Join cancelled.");

        let forbidden = map_join_room_error(CoreError::MatrixApi {
            kind: "M_FORBIDDEN".to_owned(),
            code: Some("403".to_owned()),
            msg: "internal server detail".to_owned(),
        });
        assert!(matches!(forbidden.kind, ErrorKind::MatrixApi));
        assert_eq!(forbidden.code, None);
        assert_eq!(forbidden.matrix_error_code.as_deref(), Some("M_FORBIDDEN"));
        assert_eq!(forbidden.http_status_code, Some(403));
        assert_eq!(
            forbidden.message,
            "Failed to join room. Check the address and try again."
        );
    }

    #[test]
    fn preview_room_by_address_error_projection_preserves_lookup_metadata_and_redacts_detail() {
        const SECRET: &str =
            "https://remote.example/_matrix/client/v1/room_summary/!secret?token=xyz";

        let sanitizer = sanitize_expected_remote_lookup_err(
            "Failed to load room access details. Check the address and try again.",
        );
        let not_found = sanitizer(CoreError::MatrixApi {
            kind: "M_NOT_FOUND".to_owned(),
            code: Some("404".to_owned()),
            msg: SECRET.to_owned(),
        });
        assert!(matches!(not_found.kind, ErrorKind::MatrixApi));
        assert_eq!(not_found.matrix_error_code.as_deref(), Some("M_NOT_FOUND"));
        assert_eq!(not_found.http_status_code, Some(404));
        assert_eq!(
            not_found.message,
            "Failed to load room access details. Check the address and try again."
        );
        assert!(!not_found.message.contains(SECRET));

        let timeout = sanitize_expected_remote_lookup_err(
            "Failed to load room access details. Check the address and try again.",
        )(CoreError::Timeout(format!("timed out contacting {SECRET}")));
        assert!(matches!(timeout.kind, ErrorKind::Timeout));
        assert_eq!(timeout.code, None);
        assert_eq!(timeout.matrix_error_code, None);
        assert_eq!(timeout.http_status_code, None);
        assert_eq!(
            timeout.message,
            "Failed to load room access details. Check the address and try again."
        );

        let rate_limited = sanitize_expected_remote_lookup_err(
            "Failed to load room access details. Check the address and try again.",
        )(CoreError::MatrixRateLimited {
            code: Some("429".to_owned()),
            msg: format!("slow down {SECRET}"),
            retry_after_ms: 4_500,
        });
        assert!(matches!(rate_limited.kind, ErrorKind::MatrixApi));
        assert_eq!(
            rate_limited.matrix_error_code.as_deref(),
            Some("M_LIMIT_EXCEEDED")
        );
        assert_eq!(rate_limited.http_status_code, Some(429));
        assert_eq!(rate_limited.retry_after_ms, Some(4_500));
        assert!(!rate_limited.message.contains(SECRET));

        let invalid = sanitize_expected_remote_lookup_err(
            "Failed to load room access details. Check the address and try again.",
        )(CoreError::InvalidInput("Invalid room address".to_owned()));
        assert!(matches!(invalid.kind, ErrorKind::InvalidArguments));
        assert_eq!(invalid.code, None);
    }
}

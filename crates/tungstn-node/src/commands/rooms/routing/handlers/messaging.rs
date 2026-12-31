//! Messaging registry adapters.

use std::sync::Arc;

use tungstn_ipc_types::{
    MediaUploadConfig, Permissions, PreparedAttachmentPreview, RoomSummary, RoomUploadedAttachment,
    RoomVersionsCapability,
};

use super::super::requests::{
    ClientRequest, ClientRoomEventKeyRequest, ClientRoomEventRequest, ClientRoomRequest,
    ClientRoomTransactionRequest, PrepareAttachmentFileRequest, ResolveLocalSendFailureRequest,
    SendMessageRequest, SendUploadedAttachmentRequest, UploadAttachmentFileRequest,
    UploadAttachmentRequest,
};
use crate::commands::rooms::messaging::{SendMessageEditRequest, UploadedAttachmentMessage};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_get_rooms(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<Vec<RoomSummary>> {
    crate::commands::rooms::get_rooms(state, request.client_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_versions_capability(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<RoomVersionsCapability> {
    crate::commands::rooms::get_room_versions_capability(state, request.client_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomSummary> {
    crate::commands::rooms::get_room(state, request.client_id, request.room_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_get_media_upload_config(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<MediaUploadConfig> {
    crate::commands::rooms::get_media_upload_config(state, request.client_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_apply_thread_reply_action(
    state: &Arc<AppState>,
    request: super::super::requests::ApplyThreadReplyAction,
) -> Result<()> {
    Box::pin(state.app.timelines().apply_thread_reply_action(
        &request.view,
        request.generation,
        &request.event_id,
        request.action,
    ))
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Could not update this thread reply",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_send_thread_message(
    state: &Arc<AppState>,
    request: super::super::requests::SendThreadMessage,
) -> Result<()> {
    let submission = tungstn_core::timeline_manager::ThreadSubmission {
        generation: request.generation,
        id: request.submission_id,
    };
    let send_result = if request.is_emote {
        state
            .app
            .timelines()
            .send_thread_emote_message(
                &request.view,
                submission,
                &request.body,
                request.formatted_body.as_deref(),
                request.reply_to_event_id.as_deref(),
                &request.mentioned_user_ids,
            )
            .await
    } else {
        state
            .app
            .timelines()
            .send_thread_message(
                &request.view,
                submission,
                &request.body,
                request.formatted_body.as_deref(),
                request.reply_to_event_id.as_deref(),
                &request.mentioned_user_ids,
            )
            .await
    };
    send_result.map_err(crate::commands::error_projection::sanitize_err(
        "Could not send to this thread",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_send_thread_file(
    state: &Arc<AppState>,
    request: super::super::requests::SendThreadFile,
) -> Result<()> {
    let room = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.view.client_id,
        &request.view.room_id,
    )?;
    Box::pin(state.app.timelines().send_thread_file(
        &room,
        &request.view,
        request.submission_id,
        request.attachment,
        request.reply_to_event_id.as_deref(),
    ))
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Could not send the file to this thread",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_check_thread_submission(
    state: &Arc<AppState>,
    request: super::super::requests::CheckThreadSubmission,
) -> Result<tungstn_ipc_types::ThreadSubmissionState> {
    let room = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.view.client_id,
        &request.view.room_id,
    )?;
    state
        .app
        .timelines()
        .check_thread_submission(&room, &request.view, request.submission_id)
        .await
        .map_err(crate::commands::error_projection::sanitize_err(
            "Could not check thread submission",
        ))
}

pub(in crate::commands::rooms::routing) async fn handle_recover_thread_message(
    state: &Arc<AppState>,
    request: super::super::requests::RecoverThreadMessage,
) -> Result<()> {
    let room = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.view.client_id,
        &request.view.room_id,
    )?;
    room.recover_thread_message(&request.view, &request.transaction_id, request.action)
        .await
        .map_err(crate::commands::error_projection::sanitize_err(
            "Could not update this queued thread message",
        ))
}

pub(in crate::commands::rooms::routing) async fn handle_send_message(
    state: &Arc<AppState>,
    request: SendMessageRequest,
) -> Result<String> {
    crate::commands::rooms::messaging::send_message(
        state,
        request.client_id,
        request.room_id,
        request.body,
        request.formatted_body,
        request.reply_to_event_id,
        request.mentioned_user_ids,
        request.is_emote,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_send_message_edit(
    state: &Arc<AppState>,
    request: SendMessageEditRequest,
) -> Result<String> {
    crate::commands::rooms::messaging::send_message_edit(state, request).await
}

pub(in crate::commands::rooms::routing) async fn handle_upload_attachment(
    state: &Arc<AppState>,
    request: UploadAttachmentRequest,
) -> Result<RoomUploadedAttachment> {
    crate::commands::rooms::messaging::upload_attachment(
        state,
        request.client_id,
        request.room_id,
        request.filename,
        request.mime_type,
        request.data_base64,
        request.thread_root_id,
        request.skip_metadata_stripping,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_send_uploaded_attachment(
    state: &Arc<AppState>,
    request: SendUploadedAttachmentRequest,
) -> Result<String> {
    let message = UploadedAttachmentMessage {
        attachment: request.attachment,
        reply_to_event_id: request.reply_to_event_id,
        caption: request.caption,
        formatted_caption: request.formatted_caption,
        mentioned_user_ids: request.mentioned_user_ids,
    };
    crate::commands::rooms::messaging::send_uploaded_attachment(
        state,
        request.client_id,
        request.room_id,
        message,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_upload_attachment_file(
    state: &Arc<AppState>,
    request: UploadAttachmentFileRequest,
) -> Result<RoomUploadedAttachment> {
    crate::commands::rooms::messaging::upload_attachment_file(
        state,
        request.client_id,
        request.room_id,
        request.path,
        request.filename,
        request.mime_type,
        request.thread_root_id,
        request.skip_metadata_stripping,
        request.upload_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_prepare_attachment_file(
    state: &Arc<AppState>,
    request: PrepareAttachmentFileRequest,
) -> Result<PreparedAttachmentPreview> {
    crate::commands::rooms::messaging::prepare_attachment_file(
        state,
        request.path,
        request.mime_type,
        request.upload_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_retry_local_message(
    state: &Arc<AppState>,
    request: ClientRoomTransactionRequest,
) -> Result<()> {
    crate::commands::rooms::retry_local_message(
        state,
        request.client_id,
        request.room_id,
        request.transaction_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_discard_local_message(
    state: &Arc<AppState>,
    request: ClientRoomTransactionRequest,
) -> Result<()> {
    crate::commands::rooms::discard_local_message(
        state,
        request.client_id,
        request.room_id,
        request.transaction_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_resolve_local_send_failure(
    state: &Arc<AppState>,
    request: ResolveLocalSendFailureRequest,
) -> Result<tungstn_ipc_types::LocalSendFailureResolutionResult> {
    crate::commands::rooms::resolve_local_send_failure(
        state,
        request.client_id,
        request.room_id,
        request.transaction_id,
        request.expected_failure_revision,
        request.expected_incident_key,
        request.scope,
        request.action,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_send_reaction(
    state: &Arc<AppState>,
    request: ClientRoomEventKeyRequest,
) -> Result<String> {
    crate::commands::rooms::messaging::send_reaction(
        state,
        request.client_id,
        request.room_id,
        request.event_id,
        request.key,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_permissions(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<Permissions> {
    crate::commands::rooms::members::queries::get_room_permissions(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_redact_event(
    state: &Arc<AppState>,
    request: ClientRoomEventRequest,
) -> Result<()> {
    crate::commands::rooms::messaging::redact_event(
        state,
        request.client_id,
        request.room_id,
        request.event_id,
    )
    .await
}

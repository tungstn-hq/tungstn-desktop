//! Room message, reaction, redaction, and attachment commands.

use base64::{Engine as _, engine::general_purpose};
use tungstn_core::timeline_manager::TimelineMessageEdit;
use tungstn_ipc_types::{CommandErrorCode, RoomAttachmentUpload, RoomUploadedAttachment};

use crate::commands::error_projection::{log_command_error, log_command_warn, map_command_error};
use crate::commands::helpers::with_visible_non_space_room_handle;
use crate::error::{CommandError, Result, project_core_error};
use crate::state::AppState;

#[allow(
    clippy::too_many_arguments,
    reason = "Matches the existing send_message command parameter list."
)]
pub(super) async fn send_message(
    state: &AppState,
    client_id: String,
    room_id: String,
    body: String,
    formatted_body: Option<String>,
    reply_to_event_id: Option<String>,
    mentioned_user_ids: Vec<String>,
    is_emote: bool,
) -> Result<String> {
    if state.app.timelines().is_open(&client_id, &room_id) {
        let send_result = if is_emote {
            state
                .app
                .timelines()
                .send_emote_message(
                    &client_id,
                    &room_id,
                    &body,
                    formatted_body.as_deref(),
                    reply_to_event_id.as_deref(),
                    &mentioned_user_ids,
                )
                .await
        } else {
            state
                .app
                .timelines()
                .send_message(
                    &client_id,
                    &room_id,
                    &body,
                    formatted_body.as_deref(),
                    reply_to_event_id.as_deref(),
                    &mentioned_user_ids,
                )
                .await
        };
        send_result.map_err(|e| {
            log_command_error("Failed to send message via timeline", &e);
            "Failed to send message".to_string()
        })?;
        return Ok(String::new());
    }

    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        let send_result = if is_emote {
            handle
                .timeline()
                .send_emote_message(
                    &body,
                    formatted_body.as_deref(),
                    reply_to_event_id.as_deref(),
                    &mentioned_user_ids,
                )
                .await
        } else {
            handle
                .timeline()
                .send_text_message(
                    &body,
                    formatted_body.as_deref(),
                    reply_to_event_id.as_deref(),
                    &mentioned_user_ids,
                )
                .await
        };
        send_result
            .map_err(|e| map_command_error(e, "Failed to send message", "Failed to send message"))
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SendMessageEditRequest {
    pub(super) client_id: String,
    pub(super) room_id: String,
    pub(super) target_event_id: String,
    pub(super) body: String,
    pub(super) formatted_body: Option<String>,
    #[serde(default)]
    pub(super) mentioned_user_ids: Vec<String>,
    #[serde(default)]
    pub(super) previous_mentioned_user_ids: Vec<String>,
}

pub(super) async fn send_message_edit(
    state: &AppState,
    request: SendMessageEditRequest,
) -> Result<String> {
    let SendMessageEditRequest {
        client_id,
        room_id,
        target_event_id,
        body,
        formatted_body,
        mentioned_user_ids,
        previous_mentioned_user_ids,
    } = request;

    if state.app.timelines().is_open(&client_id, &room_id) {
        state
            .app
            .timelines()
            .send_message_edit(
                &client_id,
                &room_id,
                TimelineMessageEdit {
                    target_event_id: &target_event_id,
                    body: &body,
                    formatted_body: formatted_body.as_deref(),
                    mentioned_user_ids: &mentioned_user_ids,
                    previous_mentioned_user_ids: &previous_mentioned_user_ids,
                },
            )
            .await
            .map_err(|e| {
                log_command_error("Failed to send message edit via timeline", &e);
                "Failed to edit message".to_string()
            })?;
        return Ok(String::new());
    }

    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .timeline()
            .send_text_message_edit(
                &target_event_id,
                &body,
                formatted_body.as_deref(),
                &mentioned_user_ids,
                &previous_mentioned_user_ids,
            )
            .await
            .map_err(|e| map_command_error(e, "Failed to edit message", "Failed to edit message"))
    })
    .await
}

#[allow(
    clippy::too_many_arguments,
    reason = "Matches the existing upload_attachment command parameter list."
)]
pub(super) async fn upload_attachment(
    state: &AppState,
    client_id: String,
    room_id: String,
    filename: String,
    mime_type: String,
    data_base64: String,
    thread_root_id: Option<String>,
    skip_metadata_stripping: bool,
) -> Result<RoomUploadedAttachment> {
    let prefix_len = data_base64.len().min(128) / 4 * 4;
    let prefix = general_purpose::STANDARD
        .decode(&data_base64.as_bytes()[..prefix_len])
        .map_err(|_| CommandError::invalid_arguments("Invalid attachment data"))?;
    if !skip_metadata_stripping {
        tungstn_core::image_upload::check_input_size(
            &prefix,
            &mime_type,
            (data_base64.len() / 4 * 3).saturating_sub(
                data_base64
                    .as_bytes()
                    .iter()
                    .rev()
                    .take_while(|b| **b == b'=')
                    .count()
                    .min(2),
            ) as u64,
        )
        .map_err(|error| project_core_error(error.into()))?;
    }
    let data = general_purpose::STANDARD
        .decode(data_base64)
        .map_err(|_| CommandError::invalid_arguments("Invalid attachment data"))?;
    let attachment = RoomAttachmentUpload {
        filename,
        mime_type,
        data,
    };

    upload_attachment_media(
        state,
        client_id,
        room_id,
        attachment,
        thread_root_id,
        skip_metadata_stripping,
    )
    .await
}

#[allow(
    clippy::too_many_arguments,
    reason = "Matches the existing upload_attachment_file command parameter list."
)]
pub(super) async fn upload_attachment_file(
    state: &AppState,
    client_id: String,
    room_id: String,
    path: String,
    filename: String,
    mime_type: String,
    thread_root_id: Option<String>,
    skip_metadata_stripping: bool,
    upload_id: Option<String>,
) -> Result<RoomUploadedAttachment> {
    let (file, temp_dir) = crate::commands::staged_upload::open_attachment(state, &path).await?;
    let client = crate::commands::helpers::find_authenticated_client(state, Some(&client_id))?;
    let max_upload_bytes = match client.media().max_upload_size().await {
        Ok(max_upload_bytes) => Some(max_upload_bytes),
        Err(error @ tungstn_core::error::CoreError::SessionInvalidated { .. }) => {
            return Err(crate::error::project_core_error(error));
        }
        Err(error) => {
            log_command_warn(
                "Failed to fetch homeserver max upload size; proceeding without upfront size cap",
                &error,
            );
            None
        }
    };
    let staged = crate::commands::staged_upload::prepare_staged_attachment(
        file,
        temp_dir,
        &mime_type,
        max_upload_bytes,
        skip_metadata_stripping,
    )
    .await?;

    let progress = upload_id
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .map(|upload_id| -> tungstn_core::room::UploadProgressCallback {
            let events = state.app.events().clone();
            std::sync::Arc::new(move |phase, bytes_sent, total_bytes| {
                events.emit(
                    tungstn_ipc_types::events::AppEvent::AttachmentUploadProgress {
                        progress: tungstn_ipc_types::events::AttachmentUploadProgress {
                            upload_id: upload_id.clone(),
                            phase,
                            bytes_sent,
                            total_bytes,
                        },
                    },
                );
            })
        });

    let attachment = tungstn_core::room::AttachmentFileUpload {
        file: staged.file,
        size: staged.size,
        filename: attachment_filename(filename),
        mime_type,
        temp_dir: Some(staged.temp_dir),
        progress,
    };

    upload_attachment_file_media(
        state,
        client_id,
        room_id,
        attachment,
        thread_root_id,
        skip_metadata_stripping,
    )
    .await
}

fn attachment_filename(filename: String) -> String {
    let filename = filename.trim();
    if !filename.is_empty() {
        return filename.to_owned();
    }
    "attachment".to_owned()
}

async fn upload_attachment_file_media(
    state: &AppState,
    client_id: String,
    room_id: String,
    attachment: tungstn_core::room::AttachmentFileUpload,
    thread_root_id: Option<String>,
    skip_metadata_stripping: bool,
) -> Result<RoomUploadedAttachment> {
    let metadata_policy = if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    };
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        match thread_root_id {
            Some(root) => {
                state
                    .app
                    .timelines()
                    .upload_thread_file_from_file_with_policy(
                        &handle,
                        &root,
                        attachment,
                        metadata_policy,
                    )
                    .await
            }
            None => {
                handle
                    .timeline()
                    .upload_attachment_file_with_policy(attachment, metadata_policy)
                    .await
            }
        }
        .map_err(map_upload_attachment_error)
    })
    .await
}

async fn upload_attachment_media(
    state: &AppState,
    client_id: String,
    room_id: String,
    attachment: RoomAttachmentUpload,
    thread_root_id: Option<String>,
    skip_metadata_stripping: bool,
) -> Result<RoomUploadedAttachment> {
    let metadata_policy = if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    };
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        match thread_root_id {
            Some(root) => {
                state
                    .app
                    .timelines()
                    .upload_thread_file_with_policy(&handle, &root, attachment, metadata_policy)
                    .await
            }
            None => {
                handle
                    .timeline()
                    .upload_attachment_with_policy(attachment, metadata_policy)
                    .await
            }
        }
        .map_err(map_upload_attachment_error)
    })
    .await
}

fn map_upload_attachment_error(error: tungstn_core::error::CoreError) -> CommandError {
    log_command_error("Failed to upload attachment", &error);
    let mut command_error = project_core_error(error);
    if !matches!(command_error.code, Some(CommandErrorCode::MatrixTooLarge)) {
        command_error.message = "Failed to upload attachment".to_string();
    }
    command_error
}

pub(super) struct UploadedAttachmentMessage {
    pub(super) attachment: RoomUploadedAttachment,
    pub(super) reply_to_event_id: Option<String>,
    pub(super) caption: Option<String>,
    pub(super) formatted_caption: Option<String>,
    pub(super) mentioned_user_ids: Vec<String>,
}

pub(super) async fn send_uploaded_attachment(
    state: &AppState,
    client_id: String,
    room_id: String,
    message: UploadedAttachmentMessage,
) -> Result<String> {
    let UploadedAttachmentMessage {
        attachment,
        reply_to_event_id,
        caption,
        formatted_caption,
        mentioned_user_ids,
    } = message;

    if state.app.timelines().is_open(&client_id, &room_id) {
        state
            .app
            .timelines()
            .send_uploaded_attachment(
                &client_id,
                &room_id,
                attachment,
                reply_to_event_id.as_deref(),
                caption.as_deref(),
                formatted_caption.as_deref(),
                &mentioned_user_ids,
            )
            .await
            .map_err(|e| {
                log_command_error("Failed to send uploaded attachment via timeline", &e);
                "Failed to send attachment".to_string()
            })?;
        return Ok(String::new());
    }

    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .timeline()
            .send_uploaded_attachment(
                attachment,
                reply_to_event_id.as_deref(),
                caption.as_deref(),
                formatted_caption.as_deref(),
                &mentioned_user_ids,
            )
            .await
            .map_err(|e| {
                map_command_error(e, "Failed to send attachment", "Failed to send attachment")
            })
    })
    .await
}

pub(super) async fn send_reaction(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_id: String,
    key: String,
) -> Result<String> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .timeline()
            .send_reaction(&event_id, &key)
            .await
            .map_err(|e| map_command_error(e, "Failed to send reaction", "Failed to send reaction"))
    })
    .await
}

pub(super) async fn redact_event(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_id: String,
) -> Result<()> {
    let matrix_event_id = event_id.clone();
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        handle
            .timeline()
            .redact_event(&matrix_event_id)
            .await
            .map_err(|e| map_command_error(e, "Failed to redact event", "Failed to redact event"))
    })
    .await?;

    if let Err(error) = state
        .app
        .search()
        .redact_event(&client_id, &room_id, &event_id)
        .await
    {
        log_command_warn(
            "Failed to apply local search redaction after command success",
            &error,
        );
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::attachment_filename;

    #[test]
    fn empty_staged_attachment_filename_falls_back_to_attachment() {
        assert_eq!(attachment_filename(String::new()), "attachment");
        assert_eq!(attachment_filename("   \t\n ".to_owned()), "attachment");
        assert_eq!(
            attachment_filename("  report.pdf  ".to_owned()),
            "report.pdf"
        );
    }
}

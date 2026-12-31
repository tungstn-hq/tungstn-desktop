use crate::error::{CoreError, Result};
use crate::room::{RoomAttachmentUpload, RoomUploadedAttachment};
use matrix_sdk::ruma::events::relation::Reply;
use matrix_sdk::ruma::events::room::message::{
    AudioInfo, AudioMessageEventContent, FileInfo, FileMessageEventContent, FormattedBody,
    ImageMessageEventContent, MessageType, Relation, RoomMessageEventContent, VideoInfo,
    VideoMessageEventContent,
};
use matrix_sdk::ruma::events::room::{EncryptedFile, ImageInfo, MediaSource};
use matrix_sdk::ruma::{OwnedEventId, OwnedMxcUri, UInt};

use super::{
    Timeline,
    streaming_upload::{
        AttachmentFileUpload, ProgressReporter, create_private_temp_file,
        ensure_within_homeserver_upload_limit, stream_upload_encrypted_file, stream_upload_file,
    },
    text::{mentions_from_user_ids, sanitize_formatted_body},
};

pub(super) async fn upload_attachment_file(
    timeline: &Timeline,
    mut attachment: AttachmentFileUpload,
    metadata_policy: crate::image_upload::ImageMetadataPolicy,
) -> Result<RoomUploadedAttachment> {
    let cancel_token = crate::image_upload::current_upload_cancellation_token();
    if cancel_token
        .as_ref()
        .is_some_and(crate::image_upload::CancellationToken::is_cancelled)
    {
        return Err(CoreError::ImagePreparation(
            crate::image_upload::PreparationError::Cancelled,
        ));
    }
    let reporter = ProgressReporter::new(attachment.progress.take());
    let mut mime_type: mime::Mime = attachment.mime_type.parse()?;
    let client = timeline.room.client();
    ensure_within_homeserver_upload_limit(&client, attachment.size).await?;

    let mut metadata_removal = None;
    let mut _prepared_temp_file: Option<tempfile::NamedTempFile> = None;

    if metadata_policy == crate::image_upload::ImageMetadataPolicy::Strip {
        let mut prefix = vec![0u8; attachment.size.min(4096) as usize];
        let (file, prefix) = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
            use std::io::{Read, Seek, SeekFrom};
            attachment.file.seek(SeekFrom::Start(0))?;
            attachment.file.read_exact(&mut prefix)?;
            attachment.file.seek(SeekFrom::Start(0))?;
            Ok((attachment.file, prefix))
        })
        .await
        .map_err(|error| CoreError::msg(format!("Failed to inspect attachment: {error}")))??;
        attachment.file = file;

        if crate::image_upload::inspect_prefix_for_preparation(
            &prefix,
            &attachment.mime_type,
            attachment.size,
        )? {
            if attachment.size > crate::image_upload::MAX_IMAGE_BYTES as u64 {
                return Err(CoreError::ImagePreparation(
                    crate::image_upload::PreparationError::TooLarge,
                ));
            }
            let admission = crate::image_upload::acquire_preparation_admission()?;
            reporter.report(
                tungstn_ipc_types::events::AttachmentUploadPhase::Preparing,
                0,
                attachment.size,
            );
            let expected_size = attachment.size;
            let data = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
                use std::io::{Read, Seek, SeekFrom};
                let mut file = attachment.file;
                file.seek(SeekFrom::Start(0))?;
                let mut bytes = Vec::with_capacity(expected_size as usize);
                file.by_ref()
                    .take(expected_size.saturating_add(1))
                    .read_to_end(&mut bytes)?;
                if bytes.len() as u64 != expected_size {
                    return Err(CoreError::msg("Attachment file changed during upload"));
                }
                Ok(bytes)
            })
            .await
            .map_err(|error| {
                CoreError::msg(format!("Failed to read image attachment: {error}"))
            })??;

            let prepared = crate::image_upload::prepare_image_upload_admitted(
                data,
                &attachment.mime_type,
                metadata_policy,
                admission,
            )
            .await?;

            attachment.mime_type = prepared.mime_type;
            mime_type = attachment.mime_type.parse()?;
            attachment.size = prepared.bytes.len() as u64;
            metadata_removal = prepared.metadata_removal.map(|report| {
                tungstn_ipc_types::room::ImageMetadataRemoval {
                    removed_count: report.removed_count,
                    details: report.details,
                    truncated: report.truncated,
                    retained_count: report.retained_count,
                    retained_details: report.retained_details,
                    retained_truncated: report.retained_truncated,
                }
            });

            ensure_within_homeserver_upload_limit(&client, attachment.size).await?;

            let temp_dir = attachment.temp_dir.clone();
            let prepared_bytes = prepared.bytes;
            let (temp_file, reopened) =
                tokio::task::spawn_blocking(move || -> std::io::Result<_> {
                    use std::io::{Seek, SeekFrom, Write};
                    let mut temp =
                        create_private_temp_file(temp_dir.as_deref(), "tungstn-prepared-upload-")?;
                    temp.write_all(&prepared_bytes)?;
                    temp.flush()?;
                    temp.as_file_mut().seek(SeekFrom::Start(0))?;
                    let reopened = temp.reopen()?;
                    Ok((temp, reopened))
                })
                .await
                .map_err(|error| {
                    CoreError::msg(format!("Failed to stage prepared image: {error}"))
                })??;
            attachment.file = reopened;
            _prepared_temp_file = Some(temp_file);
        }
    }

    let encrypted = confirmed_room_encryption(&timeline.room).await?;
    if encrypted {
        let encrypted_file = stream_upload_encrypted_file(
            &client,
            attachment.file,
            attachment.size,
            attachment.temp_dir,
            reporter,
            cancel_token,
        )
        .await?;
        return Ok(RoomUploadedAttachment {
            thread_file: None,
            filename: attachment.filename,
            mime_type: attachment.mime_type,
            size: attachment.size,
            url: None,
            source_json: Some(serde_json::to_string(&encrypted_file)?),
            metadata_removal,
        });
    }

    let content_uri = stream_upload_file(
        &client,
        &attachment.file,
        attachment.size,
        &mime_type,
        reporter,
        cancel_token,
    )
    .await?;
    Ok(RoomUploadedAttachment {
        thread_file: None,
        filename: attachment.filename,
        mime_type: attachment.mime_type,
        size: attachment.size,
        url: Some(content_uri.to_string()),
        source_json: None,
        metadata_removal,
    })
}

pub(super) async fn upload_attachment(
    timeline: &Timeline,
    mut attachment: RoomAttachmentUpload,
    metadata_policy: crate::image_upload::ImageMetadataPolicy,
) -> Result<RoomUploadedAttachment> {
    let prepared = crate::image_upload::prepare_image_upload_with_policy(
        attachment.data,
        &attachment.mime_type,
        metadata_policy,
    )
    .await?;
    attachment.data = prepared.bytes;
    attachment.mime_type = prepared.mime_type;
    let mime_type: mime::Mime = attachment.mime_type.parse()?;
    let size = attachment.data.len() as u64;
    let metadata_removal =
        prepared
            .metadata_removal
            .map(|report| tungstn_ipc_types::room::ImageMetadataRemoval {
                removed_count: report.removed_count,
                details: report.details,
                truncated: report.truncated,
                retained_count: report.retained_count,
                retained_details: report.retained_details,
                retained_truncated: report.retained_truncated,
            });

    let encrypted = confirmed_room_encryption(&timeline.room).await?;
    if encrypted {
        let mut reader = std::io::Cursor::new(attachment.data);
        let encrypted_file = timeline
            .room
            .client()
            .upload_encrypted_file(&mut reader)
            .await?;
        return Ok(RoomUploadedAttachment {
            thread_file: None,
            filename: attachment.filename,
            mime_type: attachment.mime_type,
            size,
            url: None,
            source_json: Some(serde_json::to_string(&encrypted_file)?),
            metadata_removal,
        });
    }

    let response = timeline
        .room
        .client()
        .media()
        .upload(&mime_type, attachment.data, None)
        .await?;

    Ok(RoomUploadedAttachment {
        thread_file: None,
        filename: attachment.filename,
        mime_type: attachment.mime_type,
        size,
        url: Some(response.content_uri.to_string()),
        source_json: None,
        metadata_removal,
    })
}

pub(crate) async fn confirmed_room_encryption(room: &matrix_sdk::Room) -> Result<bool> {
    let state = room.latest_encryption_state().await?;
    if state.is_unknown() {
        return Err(CoreError::msg("Room encryption state is unavailable"));
    }
    Ok(state.is_encrypted())
}

fn uploaded_attachment_source(attachment: &RoomUploadedAttachment) -> Result<MediaSource> {
    if let Some(source_json) = attachment.source_json.as_deref() {
        let file: EncryptedFile = serde_json::from_str(source_json)?;
        crate::media::validated_mxc(file.url.as_str())
            .ok_or_else(|| CoreError::msg("Invalid encrypted attachment media URL"))?;
        return Ok(MediaSource::Encrypted(Box::new(file)));
    }

    let url = attachment
        .url
        .as_deref()
        .and_then(crate::media::validated_mxc)
        .ok_or_else(|| CoreError::msg("Invalid attachment media URL"))?;
    Ok(MediaSource::Plain(OwnedMxcUri::from(url)))
}

fn attachment_size(size: u64) -> Option<UInt> {
    UInt::try_from(size).ok()
}

fn media_formatted_caption(formatted_caption: Option<&str>) -> Option<FormattedBody> {
    formatted_caption
        .map(str::trim)
        .filter(|caption| !caption.is_empty())
        .map(sanitize_formatted_body)
        .map(FormattedBody::html)
}

fn apply_image_caption(
    content: &mut ImageMessageEventContent,
    filename: &str,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
) {
    let Some(caption) = caption.map(str::trim).filter(|caption| !caption.is_empty()) else {
        return;
    };

    content.filename = Some(filename.to_owned());
    content.body = caption.to_owned();
    content.formatted = media_formatted_caption(formatted_caption);
}

fn apply_file_caption(
    content: &mut FileMessageEventContent,
    filename: &str,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
) {
    let Some(caption) = caption.map(str::trim).filter(|caption| !caption.is_empty()) else {
        return;
    };

    content.filename = Some(filename.to_owned());
    content.body = caption.to_owned();
    content.formatted = media_formatted_caption(formatted_caption);
}

fn apply_audio_caption(
    content: &mut AudioMessageEventContent,
    filename: &str,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
) {
    let Some(caption) = caption.map(str::trim).filter(|caption| !caption.is_empty()) else {
        return;
    };

    content.filename = Some(filename.to_owned());
    content.body = caption.to_owned();
    content.formatted = media_formatted_caption(formatted_caption);
}

fn apply_video_caption(
    content: &mut VideoMessageEventContent,
    filename: &str,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
) {
    let Some(caption) = caption.map(str::trim).filter(|caption| !caption.is_empty()) else {
        return;
    };

    content.filename = Some(filename.to_owned());
    content.body = caption.to_owned();
    content.formatted = media_formatted_caption(formatted_caption);
}

fn build_uploaded_attachment_message_type(
    attachment: &RoomUploadedAttachment,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
) -> Result<MessageType> {
    let mime_type: mime::Mime = attachment.mime_type.parse()?;
    let source = uploaded_attachment_source(attachment)?;
    let filename = attachment.filename.clone();
    let size = attachment_size(attachment.size);

    Ok(match mime_type.type_() {
        mime::IMAGE => {
            let mut info = ImageInfo::new();
            info.mimetype = Some(attachment.mime_type.clone());
            info.size = size;
            let mut content = ImageMessageEventContent::new(filename, source);
            content.info = Some(Box::new(info));
            apply_image_caption(
                &mut content,
                &attachment.filename,
                caption,
                formatted_caption,
            );
            MessageType::Image(content)
        }
        mime::AUDIO => {
            let mut info = AudioInfo::new();
            info.mimetype = Some(attachment.mime_type.clone());
            info.size = size;
            let mut content = AudioMessageEventContent::new(filename, source).info(Box::new(info));
            apply_audio_caption(
                &mut content,
                &attachment.filename,
                caption,
                formatted_caption,
            );
            MessageType::Audio(content)
        }
        mime::VIDEO => {
            let mut info = VideoInfo::new();
            info.mimetype = Some(attachment.mime_type.clone());
            info.size = size;
            let mut content = VideoMessageEventContent::new(filename, source);
            content.info = Some(Box::new(info));
            apply_video_caption(
                &mut content,
                &attachment.filename,
                caption,
                formatted_caption,
            );
            MessageType::Video(content)
        }
        _ => {
            let mut info = FileInfo::new();
            info.mimetype = Some(attachment.mime_type.clone());
            info.size = size;
            let mut content = FileMessageEventContent::new(filename, source).info(Box::new(info));
            apply_file_caption(
                &mut content,
                &attachment.filename,
                caption,
                formatted_caption,
            );
            MessageType::File(content)
        }
    })
}

pub(crate) async fn build_uploaded_attachment_content(
    room: &matrix_sdk::Room,
    attachment: RoomUploadedAttachment,
    reply_to_event_id: Option<&str>,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
    mentioned_user_ids: &[String],
) -> Result<RoomMessageEventContent> {
    if attachment.thread_file.is_some() {
        return Err(CoreError::msg(
            "Thread file requires its original destination",
        ));
    }
    if attachment.url.is_some() == attachment.source_json.is_some() {
        return Err(CoreError::msg("Invalid media source for room encryption"));
    }
    let encrypted = confirmed_room_encryption(room).await?;
    attachment_content_for_encryption(
        encrypted,
        attachment,
        reply_to_event_id,
        caption,
        formatted_caption,
        mentioned_user_ids,
    )
}

fn attachment_content_for_encryption(
    encrypted: bool,
    attachment: RoomUploadedAttachment,
    reply_to_event_id: Option<&str>,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
    mentioned_user_ids: &[String],
) -> Result<RoomMessageEventContent> {
    if attachment.thread_file.is_some() {
        return Err(CoreError::msg(
            "Thread file requires its original destination",
        ));
    }
    if attachment.url.is_some() == attachment.source_json.is_some()
        || encrypted != attachment.source_json.is_some()
    {
        return Err(CoreError::msg("Invalid media source for room encryption"));
    }
    let mut content = RoomMessageEventContent::new(build_uploaded_attachment_message_type(
        &attachment,
        caption,
        formatted_caption,
    )?);
    content.mentions = mentions_from_user_ids(mentioned_user_ids);

    if let Some(reply_id) = reply_to_event_id {
        let eid: OwnedEventId = reply_id.parse()?;
        content.relates_to = Some(Relation::Reply(Reply::with_event_id(eid)));
    }

    Ok(content)
}

pub(super) async fn send_uploaded_attachment(
    timeline: &Timeline,
    attachment: RoomUploadedAttachment,
    reply_to_event_id: Option<&str>,
    caption: Option<&str>,
    formatted_caption: Option<&str>,
    mentioned_user_ids: &[String],
) -> Result<String> {
    let content = build_uploaded_attachment_content(
        &timeline.room,
        attachment,
        reply_to_event_id,
        caption,
        formatted_caption,
        mentioned_user_ids,
    )
    .await?;
    let response = timeline.room.send(content).await?;
    Ok(response.response.event_id.to_string())
}

#[cfg(test)]
mod attachments_tests;

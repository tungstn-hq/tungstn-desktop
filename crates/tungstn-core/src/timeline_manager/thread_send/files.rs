use matrix_sdk_ui::timeline::{TimelineBuilder, TimelineFocus};
use std::sync::Arc;
use tungstn_ipc_types::{
    RoomAttachmentUpload, RoomUploadedAttachment, TimelineScope, TimelineView,
    room::ThreadFileSource,
};
use uuid::Uuid;

use super::{ThreadSend, TimelineManager, thread_root, validate_thread_target};
use crate::{
    error::{CoreError, Result},
    room::{AttachmentFileUpload, RoomHandle, build_uploaded_attachment_content},
};

impl TimelineManager {
    pub async fn upload_thread_file(
        &self,
        handle: &RoomHandle,
        root: &str,
        attachment: RoomAttachmentUpload,
    ) -> Result<RoomUploadedAttachment> {
        self.upload_thread_file_with_policy(
            handle,
            root,
            attachment,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    pub async fn upload_thread_file_with_policy(
        &self,
        handle: &RoomHandle,
        root: &str,
        attachment: RoomAttachmentUpload,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<RoomUploadedAttachment> {
        let view = TimelineView::scoped(
            &handle.client_id,
            handle.room_id(),
            TimelineScope::Thread {
                root_event_id: root.to_owned(),
            },
        );
        let root = thread_root(&view)?;
        let room = handle.matrix_room();
        validate_thread_target(&room, root, root).await?;
        let deleted = crate::timeline_manager::thread_root::known_redactions(
            &room,
            &view.client_id,
            &self.index_worker.search,
        )
        .await?;
        if deleted.contains(root.as_str()) {
            return Err(CoreError::msg("Thread message was deleted"));
        }
        let mut media = handle
            .timeline()
            .upload_attachment_with_policy(attachment, metadata_policy)
            .await?;
        media.thread_file = Some(ThreadFileSource {
            destination: view,
            url: media.url.take(),
            source_json: media.source_json.take(),
        });
        Ok(media)
    }

    pub async fn upload_thread_file_from_file_with_policy(
        &self,
        handle: &RoomHandle,
        root: &str,
        attachment: AttachmentFileUpload,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<RoomUploadedAttachment> {
        let view = TimelineView::scoped(
            &handle.client_id,
            handle.room_id(),
            TimelineScope::Thread {
                root_event_id: root.to_owned(),
            },
        );
        let root = thread_root(&view)?;
        let room = handle.matrix_room();
        validate_thread_target(&room, root, root).await?;
        let deleted = crate::timeline_manager::thread_root::known_redactions(
            &room,
            &view.client_id,
            &self.index_worker.search,
        )
        .await?;
        if deleted.contains(root.as_str()) {
            return Err(CoreError::msg("Thread message was deleted"));
        }
        let mut media = handle
            .timeline()
            .upload_attachment_file_with_policy(attachment, metadata_policy)
            .await?;
        media.thread_file = Some(ThreadFileSource {
            destination: view,
            url: media.url.take(),
            source_json: media.source_json.take(),
        });
        Ok(media)
    }

    /// A confirmed picker operation can finish after its pane or room has closed.
    /// Only the immutable captured destination is allowed to supply the SDK focus.
    pub async fn send_thread_file(
        &self,
        handle: &RoomHandle,
        view: &TimelineView,
        id: Uuid,
        mut attachment: RoomUploadedAttachment,
        reply_to: Option<&str>,
    ) -> Result<()> {
        let root = thread_root(view)?;
        if handle.client_id != view.client_id || handle.room_id() != view.room_id {
            return Err(CoreError::msg("Thread destination has changed"));
        }
        let source = attachment
            .thread_file
            .take()
            .ok_or_else(|| CoreError::msg("Expected a scoped file upload"))?;
        if &source.destination != view
            || attachment.url.is_some()
            || attachment.source_json.is_some()
        {
            return Err(CoreError::msg(
                "File was uploaded for a different destination",
            ));
        }
        attachment.url = source.url;
        attachment.source_json = source.source_json;
        let room = handle.matrix_room();
        let content =
            build_uploaded_attachment_content(&room, attachment, None, None, None, &[]).await?;
        let timeline = match self.sessions.with_active(view, |_, s| s.handle().timeline) {
            Some(timeline) => timeline,
            None => Arc::new(
                TimelineBuilder::new(&room)
                    .with_focus(TimelineFocus::Thread {
                        thread_id: root.to_owned(),
                    })
                    .build()
                    .await
                    .map_err(crate::timeline_manager::sdk_adapter::timeline_open_error)?,
            ),
        };
        self.enqueue_thread_content(
            ThreadSend {
                view,
                room: &room,
                timeline: &timeline,
                lease: None,
                id,
            },
            content,
            reply_to,
        )
        .await
    }
}

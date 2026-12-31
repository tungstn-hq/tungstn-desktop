use crate::error::Result;
use matrix_sdk::room::Room as MatrixRoom;

use crate::client::ClientId;
use crate::room::{RoomAttachmentUpload, RoomUploadedAttachment};
mod attachments;
mod pins;
mod reactions;
mod receipts;
mod streaming_upload;
mod text;
mod threads;

pub(crate) use attachments::{build_uploaded_attachment_content, confirmed_room_encryption};
pub use streaming_upload::{AttachmentFileUpload, UploadProgressCallback};
pub(crate) use text::{
    build_emote_message_content, build_text_message_content, build_text_message_edit_content,
    sanitize_formatted_body,
};

/// Focused room timeline/messaging API.
///
/// Obtain this capability through [`RoomHandle::timeline`](super::RoomHandle::timeline).
pub struct Timeline {
    pub(crate) client_id: ClientId,
    pub(crate) room: MatrixRoom,
}

impl Timeline {
    pub(crate) fn from_matrix_room(client_id: ClientId, room: MatrixRoom) -> Self {
        Self { client_id, room }
    }

    /// Client id that owns this room timeline.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Matrix room id for this timeline.
    pub fn room_id(&self) -> String {
        self.room.room_id().to_string()
    }

    /// Upload an attachment's media without sending a room message.
    pub async fn upload_attachment(
        &self,
        attachment: RoomAttachmentUpload,
    ) -> Result<RoomUploadedAttachment> {
        attachments::upload_attachment(
            self,
            attachment,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    /// Upload an attachment's media with an explicit image metadata policy.
    pub async fn upload_attachment_with_policy(
        &self,
        attachment: RoomAttachmentUpload,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<RoomUploadedAttachment> {
        attachments::upload_attachment(self, attachment, metadata_policy).await
    }

    /// Stream an attachment file directly from disk with an explicit image metadata policy.
    pub async fn upload_attachment_file_with_policy(
        &self,
        attachment: AttachmentFileUpload,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<RoomUploadedAttachment> {
        attachments::upload_attachment_file(self, attachment, metadata_policy).await
    }

    /// Send a message for attachment media that has already been uploaded.
    pub async fn send_uploaded_attachment(
        &self,
        attachment: RoomUploadedAttachment,
        reply_to_event_id: Option<&str>,
        caption: Option<&str>,
        formatted_caption: Option<&str>,
        mentioned_user_ids: &[String],
    ) -> Result<String> {
        attachments::send_uploaded_attachment(
            self,
            attachment,
            reply_to_event_id,
            caption,
            formatted_caption,
            mentioned_user_ids,
        )
        .await
    }

    /// Send an emoji reaction to an existing event.
    ///
    /// Returns the reaction event ID so the caller can optimistically track it
    /// for later removal (toggle off).
    pub async fn send_reaction(&self, event_id: &str, key: &str) -> Result<String> {
        send_reaction(self, event_id, key).await
    }

    /// Redact an event (used to remove reactions and messages).
    pub async fn redact_event(&self, event_id: &str) -> Result<()> {
        redact_event(self, event_id).await
    }

    /// Send a typing notification for this room.
    pub async fn send_typing_notice(&self, typing: bool) -> Result<()> {
        send_typing_notice(self, typing).await
    }
}

pub async fn send_reaction(timeline: &Timeline, event_id: &str, key: &str) -> Result<String> {
    use matrix_sdk::ruma::OwnedEventId;
    use matrix_sdk::ruma::events::reaction::ReactionEventContent;
    use matrix_sdk::ruma::events::relation::Annotation;

    crate::media::validate_reaction_key_for_add(key)?;
    let eid: OwnedEventId = event_id.parse()?;
    let content = ReactionEventContent::new(Annotation::new(eid, key.to_owned()));
    let response = timeline.room.send(content).await?;
    Ok(response.response.event_id.to_string())
}

pub async fn redact_event(timeline: &Timeline, event_id: &str) -> Result<()> {
    use matrix_sdk::ruma::OwnedEventId;

    let eid: OwnedEventId = event_id.parse()?;
    timeline.room.redact(&eid, None, None).await?;
    Ok(())
}

pub async fn send_typing_notice(timeline: &Timeline, typing: bool) -> Result<()> {
    timeline.room.typing_notice(typing).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        ruma::{event_id, room_id},
        test_utils::mocks::MatrixMockServer,
    };

    use super::*;
    use crate::error::CoreError;

    #[tokio::test]
    async fn send_reaction_accepts_valid_mxc_and_rejects_malformed_mxc() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!send-reaction:example.org");
        let room = server.sync_joined_room(&client, room_id).await;
        server.mock_room_state_encryption().plain().mount().await;
        let timeline = Timeline::from_matrix_room("client".into(), room);

        let overlong_id = format!("mxc://example.org/{}", "z".repeat(256));
        for malformed in [
            "mxc://",
            "mxc://example.org/",
            "mxc://example.org/a/b",
            overlong_id.as_str(),
        ] {
            let err = timeline
                .send_reaction("$target", malformed)
                .await
                .expect_err("malformed mxc:// must be rejected before sending");
            assert!(
                matches!(err, CoreError::InvalidInput(_)),
                "expected InvalidInput for {malformed}, got {err:?}"
            );
        }

        server
            .mock_room_send()
            .ok(event_id!("$sent-mxc-reaction"))
            .expect(1)
            .mount()
            .await;

        let sent = timeline
            .send_reaction("$target", "mxc://example.org/valid_emoji-1")
            .await
            .expect("valid mxc:// reaction should send");
        assert_eq!(sent, "$sent-mxc-reaction");
    }
}

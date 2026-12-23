use matrix_sdk::{
    ruma::{event_id, mxc_uri, room_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::Value;
use tungstn_core::{
    error::Result,
    room::{RoomAttachmentUpload, RoomHandle, RoomUploadedAttachment},
};

pub(super) const EDIT_TARGET: &str = "$edit-target:example.org";
pub(super) const REPLY_TARGET: &str = "$reply-target:example.org";
pub(super) const REACTION_TARGET: &str = "$reaction-target:example.org";
pub(super) const REDACTION_TARGET: &str = "$redaction-target:example.org";
pub(super) const SENT_EVENT_ID: &str = "$sent:example.org";
pub(super) const UPLOADED_MXC: &str = "mxc://example.org/uploaded";
pub(super) const UPLOAD_PLAINTEXT: [u8; 4] = [1, 2, 3, 4];

pub(super) struct MessagingApi;

impl MessagingApi {
    pub(super) async fn send_text(
        handle: &RoomHandle,
        reply_to_event_id: Option<&str>,
    ) -> Result<String> {
        let mentions = vec!["@bob:example.org".to_owned()];
        handle
            .timeline()
            .send_text_message(
                "Hello <unsafe>",
                Some("<strong>Hello</strong><script>unsafe()</script>"),
                reply_to_event_id,
                &mentions,
            )
            .await
    }

    pub(super) async fn send_emote(
        handle: &RoomHandle,
        reply_to_event_id: Option<&str>,
    ) -> Result<String> {
        let mentions = vec!["@bob:example.org".to_owned()];
        handle
            .timeline()
            .send_emote_message(
                "waves <unsafe>",
                Some("<em>waves</em><script>unsafe()</script>"),
                reply_to_event_id,
                &mentions,
            )
            .await
    }

    pub(super) async fn send_edit(handle: &RoomHandle, event_id: &str) -> Result<String> {
        let new_mentions = vec!["@bob:example.org".to_owned()];
        let old_mentions = vec!["@carol:example.org".to_owned()];
        handle
            .timeline()
            .send_text_message_edit(
                event_id,
                "edited body",
                Some("<em>edited body</em>"),
                &new_mentions,
                &old_mentions,
            )
            .await
    }

    pub(super) async fn upload(
        handle: &RoomHandle,
        mime_type: &str,
    ) -> Result<RoomUploadedAttachment> {
        let attachment = RoomAttachmentUpload {
            filename: "document.pdf".to_owned(),
            mime_type: mime_type.to_owned(),
            data: UPLOAD_PLAINTEXT.to_vec(),
        };
        handle.timeline().upload_attachment(attachment).await
    }

    pub(super) async fn send_uploaded(
        handle: &RoomHandle,
        attachment: RoomUploadedAttachment,
        reply_to_event_id: Option<&str>,
    ) -> Result<String> {
        let mentions = vec!["@bob:example.org".to_owned()];
        handle
            .timeline()
            .send_uploaded_attachment(
                attachment,
                reply_to_event_id,
                Some("document caption"),
                Some("<em>document caption</em>"),
                &mentions,
            )
            .await
    }

    pub(super) async fn send_formatted_text(handle: &RoomHandle) -> Result<String> {
        handle
            .timeline()
            .send_text_message(
                "HTML body",
                Some("<b>HTML body</b><script>unsafe()</script>"),
                None,
                &[],
            )
            .await
    }

    pub(super) async fn send_reaction(handle: &RoomHandle, event_id: &str) -> Result<String> {
        handle.timeline().send_reaction(event_id, "👍").await
    }

    pub(super) async fn redact(handle: &RoomHandle, event_id: &str) -> Result<()> {
        handle.timeline().redact_event(event_id).await
    }
}

pub(super) struct MessagingFixture {
    pub(super) server: MatrixMockServer,
    pub(super) handle: RoomHandle,
    own_user_id: matrix_sdk::ruma::OwnedUserId,
    request_count_at_setup: usize,
}

impl MessagingFixture {
    pub(super) async fn joined() -> Self {
        Self::joined_with_encryption(false).await
    }

    pub(super) async fn encrypted() -> Self {
        Self::joined_with_encryption(true).await
    }

    async fn joined_with_encryption(encrypted: bool) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client
            .user_id()
            .expect("mock client is authenticated")
            .to_owned();
        let room_id = room_id!("!messaging:example.org");
        let room = if encrypted {
            let events = EventFactory::new().room(room_id).sender(&own_user_id);
            server
                .sync_room(
                    &client,
                    JoinedRoomBuilder::new(room_id).add_state_event(events.room_encryption()),
                )
                .await
        } else {
            server.mock_room_state_encryption().plain().mount().await;
            server.sync_joined_room(&client, room_id).await
        };
        assert_eq!(room.encryption_state().is_encrypted(), encrypted);
        let handle = RoomHandle::from_matrix_room("client-a", room);
        let request_count_at_setup = server
            .received_requests()
            .await
            .expect("mock server records fixture setup requests")
            .len();
        Self {
            server,
            handle,
            own_user_id,
            request_count_at_setup,
        }
    }

    pub(super) async fn mock_encrypted_upload(&self) {
        self.server
            .mock_authenticated_media_config()
            .ok_default()
            .expect(1)
            .mount()
            .await;
        self.server
            .mock_upload()
            .expect_mime_type("application/octet-stream")
            .ok(mxc_uri!("mxc://example.org/uploaded"))
            .expect(1)
            .mount()
            .await;
    }

    pub(super) async fn mock_successes(&self) {
        self.server
            .mock_authenticated_media_config()
            .ok_default()
            .expect(1)
            .mount()
            .await;
        self.server
            .mock_room_send()
            .ok(event_id!("$sent:example.org"))
            .expect(5)
            .mount()
            .await;
        self.server
            .mock_upload()
            .expect_mime_type("application/pdf")
            .ok(mxc_uri!("mxc://example.org/uploaded"))
            .expect(1)
            .mount()
            .await;
        self.server
            .mock_room_redact()
            .ok(event_id!("$redaction:example.org"))
            .expect(1)
            .mount()
            .await;
        self.server
            .mock_room_event()
            .room(room_id!("!messaging:example.org"))
            .match_event_id()
            .ok(EventFactory::new()
                .room(room_id!("!messaging:example.org"))
                .sender(&self.own_user_id)
                .text_msg("original body")
                .event_id(event_id!("$edit-target:example.org"))
                .into())
            .expect(1)
            .mount()
            .await;
    }

    pub(super) async fn requests_after_setup(&self) -> Vec<ObservedRequest> {
        let requests = self
            .server
            .received_requests()
            .await
            .expect("mock server records requests");
        assert!(
            requests.len() >= self.request_count_at_setup,
            "mock server request history cannot shrink"
        );
        requests
            .into_iter()
            .skip(self.request_count_at_setup)
            .map(ObservedRequest::from_request)
            .collect()
    }
}

#[derive(Debug, PartialEq)]
pub(super) struct ObservedRequest {
    pub(super) method: String,
    pub(super) path: String,
    pub(super) content_type: Option<String>,
    pub(super) body: Value,
}

impl ObservedRequest {
    fn from_request(request: wiremock::Request) -> Self {
        let path = request.url.path();
        let path = if path.contains("/send/") || path.contains("/redact/") {
            format!(
                "{}/{{transaction_id}}",
                path.rsplit_once('/')
                    .expect("Matrix mutation path contains a transaction ID")
                    .0
            )
        } else if path.contains("/event/")
            || path == "/_matrix/media/v3/upload"
            || path == "/_matrix/client/v1/media/config"
            || path.ends_with("/state/m.room.encryption/")
        {
            path.to_owned()
        } else {
            panic!(
                "unexpected post-setup Matrix request: {} {path}",
                request.method
            );
        };
        let content_type = request
            .headers
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .map(ToOwned::to_owned);
        let body = if path == "/_matrix/media/v3/upload" {
            serde_json::json!({ "bytes": request.body })
        } else if request.body.is_empty() {
            Value::Null
        } else {
            request.body_json().expect("Matrix request body is JSON")
        };
        Self {
            method: request.method.to_string(),
            path,
            content_type,
            body,
        }
    }
}

pub(super) fn uploaded_without_source() -> RoomUploadedAttachment {
    RoomUploadedAttachment {
        thread_file: None,
        filename: "missing.pdf".to_owned(),
        mime_type: "application/pdf".to_owned(),
        size: 4,
        url: None,
        source_json: None,
        metadata_removal: None,
    }
}

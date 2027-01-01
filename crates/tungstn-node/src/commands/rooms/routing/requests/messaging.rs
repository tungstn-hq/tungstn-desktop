//! Messaging and common room request contracts.

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct ApplyThreadReplyAction {
    pub view: tungstn_ipc_types::TimelineView,
    pub generation: u64,
    pub event_id: String,
    pub action: tungstn_ipc_types::ThreadReplyAction,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct SendThreadFile {
    pub view: tungstn_ipc_types::TimelineView,
    pub submission_id: uuid::Uuid,
    pub attachment: tungstn_ipc_types::RoomUploadedAttachment,
    pub reply_to_event_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct SendThreadMessage {
    pub view: tungstn_ipc_types::TimelineView,
    pub generation: u64,
    pub submission_id: uuid::Uuid,
    pub body: String,
    pub formatted_body: Option<String>,
    pub reply_to_event_id: Option<String>,
    #[serde(default)]
    pub mentioned_user_ids: Vec<String>,
    #[serde(default)]
    pub is_emote: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct RecoverThreadMessage {
    pub view: tungstn_ipc_types::TimelineView,
    pub transaction_id: String,
    pub action: tungstn_ipc_types::LocalSendFailureAction,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::rooms::routing) struct CheckThreadSubmission {
    pub view: tungstn_ipc_types::TimelineView,
    pub submission_id: uuid::Uuid,
}

// Concrete DTO identifiers stay `A` so Serde preserves the legacy anonymous-struct diagnostics.
mod client_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
    }
}
pub(in crate::commands::rooms::routing) use client_request::A as ClientRequest;

mod client_room_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_request::A as ClientRoomRequest;

mod send_message_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) body: String,
        pub(in crate::commands::rooms::routing) formatted_body: Option<String>,
        pub(in crate::commands::rooms::routing) reply_to_event_id: Option<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) mentioned_user_ids: Vec<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) is_emote: bool,
    }
}
pub(in crate::commands::rooms::routing) use send_message_request::A as SendMessageRequest;

mod upload_attachment_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) filename: String,
        pub(in crate::commands::rooms::routing) mime_type: String,
        pub(in crate::commands::rooms::routing) data_base64: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) thread_root_id: Option<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) skip_metadata_stripping: bool,
    }
}
pub(in crate::commands::rooms::routing) use upload_attachment_request::A as UploadAttachmentRequest;

mod send_uploaded_attachment_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) attachment:
            tungstn_ipc_types::RoomUploadedAttachment,
        pub(in crate::commands::rooms::routing) reply_to_event_id: Option<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) caption: Option<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) formatted_caption: Option<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) mentioned_user_ids: Vec<String>,
    }
}
pub(in crate::commands::rooms::routing) use send_uploaded_attachment_request::A as SendUploadedAttachmentRequest;

mod upload_attachment_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) path: String,
        pub(in crate::commands::rooms::routing) filename: String,
        pub(in crate::commands::rooms::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) thread_root_id: Option<String>,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) skip_metadata_stripping: bool,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) upload_id: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use upload_attachment_file_request::A as UploadAttachmentFileRequest;

mod prepare_attachment_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) path: String,
        pub(in crate::commands::rooms::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) upload_id: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use prepare_attachment_file_request::A as PrepareAttachmentFileRequest;

mod client_room_transaction_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) transaction_id: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_transaction_request::A as ClientRoomTransactionRequest;

mod resolve_local_send_failure_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) transaction_id: String,
        pub(in crate::commands::rooms::routing) expected_failure_revision: String,
        pub(in crate::commands::rooms::routing) expected_incident_key: Option<String>,
        pub(in crate::commands::rooms::routing) scope: tungstn_ipc_types::LocalSendFailureScope,
        pub(in crate::commands::rooms::routing) action: tungstn_ipc_types::LocalSendFailureAction,
    }
}
pub(in crate::commands::rooms::routing) use resolve_local_send_failure_request::A as ResolveLocalSendFailureRequest;

mod client_room_event_key_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) event_id: String,
        pub(in crate::commands::rooms::routing) key: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_event_key_request::A as ClientRoomEventKeyRequest;

mod toggle_reaction_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) event_id: String,
        pub(in crate::commands::rooms::routing) key: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) metadata:
            Option<tungstn_ipc_types::ReactionExtraMetadata>,
    }
}
pub(in crate::commands::rooms::routing) use toggle_reaction_request::A as ToggleReactionRequest;

mod client_room_event_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) event_id: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_event_request::A as ClientRoomEventRequest;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::commands::rooms::messaging::SendMessageEditRequest;

    #[test]
    fn positional_string_fields_keep_messaging_wire_order() {
        let room: ClientRoomRequest =
            serde_json::from_value(json!(["client", "room"])).expect("client-room request");
        assert_eq!(
            (room.client_id.as_str(), room.room_id.as_str()),
            ("client", "room")
        );

        let message: SendMessageRequest = serde_json::from_value(json!([
            "message-client",
            "message-room",
            "body",
            "formatted",
            "reply",
            ["mentioned"],
            true
        ]))
        .expect("send-message request");
        assert_eq!(message.client_id, "message-client");
        assert_eq!(message.room_id, "message-room");
        assert_eq!(message.body, "body");
        assert_eq!(message.formatted_body.as_deref(), Some("formatted"));
        assert_eq!(message.reply_to_event_id.as_deref(), Some("reply"));
        assert_eq!(message.mentioned_user_ids, ["mentioned"]);
        assert!(message.is_emote);

        let upload: UploadAttachmentRequest = serde_json::from_value(json!([
            "upload-client",
            "upload-room",
            "filename",
            "mime",
            "payload"
        ]))
        .expect("upload request");
        assert_eq!(upload.client_id, "upload-client");
        assert_eq!(upload.room_id, "upload-room");
        assert_eq!(upload.filename, "filename");
        assert_eq!(upload.mime_type, "mime");
        assert_eq!(upload.data_base64, "payload");

        let file: UploadAttachmentFileRequest = serde_json::from_value(json!([
            "file-client",
            "file-room",
            "path",
            "file-name",
            "file-mime"
        ]))
        .expect("file upload request");
        assert_eq!(file.client_id, "file-client");
        assert_eq!(file.room_id, "file-room");
        assert_eq!(file.path, "path");
        assert_eq!(file.filename, "file-name");
        assert_eq!(file.mime_type, "file-mime");

        let sent: SendUploadedAttachmentRequest = serde_json::from_value(json!([
            "sent-client",
            "sent-room",
            {
                "filename": "attachment-name",
                "mime_type": "attachment-mime",
                "size": 2,
                "url": "mxc://example.org/media",
                "source_json": null
            },
            "reply-event",
            "caption",
            "formatted-caption",
            ["mentioned-user"]
        ]))
        .expect("send uploaded attachment request");
        assert_eq!(sent.client_id, "sent-client");
        assert_eq!(sent.room_id, "sent-room");
        assert_eq!(sent.reply_to_event_id.as_deref(), Some("reply-event"));
        assert_eq!(sent.caption.as_deref(), Some("caption"));
        assert_eq!(sent.formatted_caption.as_deref(), Some("formatted-caption"));
        assert_eq!(sent.mentioned_user_ids, ["mentioned-user"]);

        let edit: SendMessageEditRequest = serde_json::from_value(json!([
            "edit-client",
            "edit-room",
            "target-event",
            "edit-body",
            "edit-formatted-body",
            ["edit-mentioned-user"],
            ["previous-mentioned-user"]
        ]))
        .expect("message edit request");
        assert_eq!(edit.client_id, "edit-client");
        assert_eq!(edit.room_id, "edit-room");
        assert_eq!(edit.target_event_id, "target-event");
        assert_eq!(edit.body, "edit-body");
        assert_eq!(edit.formatted_body.as_deref(), Some("edit-formatted-body"));
        assert_eq!(edit.mentioned_user_ids, ["edit-mentioned-user"]);
        assert_eq!(
            edit.previous_mentioned_user_ids,
            ["previous-mentioned-user"]
        );
    }

    #[test]
    fn positional_string_fields_keep_event_and_transaction_wire_order() {
        let transaction: ClientRoomTransactionRequest =
            serde_json::from_value(json!(["txn-client", "txn-room", "transaction"]))
                .expect("transaction request");
        assert_eq!(transaction.client_id, "txn-client");
        assert_eq!(transaction.room_id, "txn-room");
        assert_eq!(transaction.transaction_id, "transaction");

        let reaction: ClientRoomEventKeyRequest = serde_json::from_value(json!([
            "reaction-client",
            "reaction-room",
            "event",
            "reaction"
        ]))
        .expect("reaction request");
        assert_eq!(reaction.client_id, "reaction-client");
        assert_eq!(reaction.room_id, "reaction-room");
        assert_eq!(reaction.event_id, "event");
        assert_eq!(reaction.key, "reaction");

        let event: ClientRoomEventRequest =
            serde_json::from_value(json!(["event-client", "event-room", "event-id"]))
                .expect("event request");
        assert_eq!(event.client_id, "event-client");
        assert_eq!(event.room_id, "event-room");
        assert_eq!(event.event_id, "event-id");
    }

    #[test]
    fn remediation_request_preserves_revision_scope_and_core_action() {
        let request: ResolveLocalSendFailureRequest = serde_json::from_value(json!([
            "client",
            "!room:example.org",
            "transaction",
            "revision",
            "incident",
            "matching_room_incident",
            "withdraw_verification_and_resend"
        ]))
        .expect("remediation request");

        assert_eq!(request.client_id, "client");
        assert_eq!(request.room_id, "!room:example.org");
        assert_eq!(request.transaction_id, "transaction");
        assert_eq!(request.expected_failure_revision, "revision");
        assert_eq!(request.expected_incident_key.as_deref(), Some("incident"));
        assert!(matches!(
            request.scope,
            tungstn_ipc_types::LocalSendFailureScope::MatchingRoomIncident
        ));
        assert!(matches!(
            request.action,
            tungstn_ipc_types::LocalSendFailureAction::WithdrawVerificationAndResend
        ));
    }

    #[test]
    fn send_thread_message_is_emote_options_and_positional_slots() {
        let view = json!({
            "clientId": "client-a",
            "roomId": "!room:example.org",
            "scope": { "kind": "thread", "root_event_id": "$root:example.org" }
        });
        let submission_id = "00000000-0000-0000-0000-000000000001";

        let omitted: SendThreadMessage = serde_json::from_value(json!({
            "view": view,
            "generation": 2,
            "submissionId": submission_id,
            "body": "hello",
            "formattedBody": null,
            "replyToEventId": null
        }))
        .expect("thread message without isEmote");
        assert!(!omitted.is_emote);
        assert!(omitted.mentioned_user_ids.is_empty());

        let emote: SendThreadMessage = serde_json::from_value(json!({
            "view": view,
            "generation": 2,
            "submissionId": submission_id,
            "body": "waves",
            "formattedBody": "<em>waves</em>",
            "replyToEventId": "$reply:example.org",
            "mentionedUserIds": ["@alice:example.org"],
            "isEmote": true
        }))
        .expect("thread emote message");
        assert!(emote.is_emote);
        assert_eq!(emote.body, "waves");
        assert_eq!(emote.mentioned_user_ids, ["@alice:example.org"]);

        let null_emote = serde_json::from_value::<SendThreadMessage>(json!({
            "view": view,
            "generation": 2,
            "submissionId": submission_id,
            "body": "waves",
            "formattedBody": null,
            "replyToEventId": null,
            "isEmote": null
        }));
        assert!(null_emote.is_err(), "null isEmote must be rejected");

        let six_slots: SendThreadMessage =
            serde_json::from_value(json!([view, 2, submission_id, "hello", null, null]))
                .expect("6-slot positional thread message");
        assert!(!six_slots.is_emote);

        let seven_slots: SendThreadMessage = serde_json::from_value(json!([
            view,
            2,
            submission_id,
            "hello",
            null,
            null,
            ["@alice:example.org"]
        ]))
        .expect("7-slot positional thread message");
        assert!(!seven_slots.is_emote);

        let eight_slots: SendThreadMessage = serde_json::from_value(json!([
            view,
            2,
            submission_id,
            "waves",
            "<em>waves</em>",
            "$reply:example.org",
            ["@alice:example.org"],
            true
        ]))
        .expect("8-slot positional thread emote message");
        assert!(eight_slots.is_emote);
    }
}

//! Message, reaction, and attachment commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    APPLY_THREAD_REPLY_ACTION {
        visibility: Public, id: "apply_thread_reply_action", request: requests::ApplyThreadReplyAction,
        response: (), handler: Async(handlers::handle_apply_thread_reply_action)
    },
    SEND_THREAD_MESSAGE {
        visibility: Public, id: "send_thread_message", request: requests::SendThreadMessage,
        response: (), handler: Async(handlers::handle_send_thread_message)
    },
    SEND_THREAD_FILE {
        visibility: Public, id: "send_thread_file", request: requests::SendThreadFile,
        response: (), handler: Async(handlers::handle_send_thread_file)
    },
    CHECK_THREAD_SUBMISSION {
        visibility: Public, id: "check_thread_submission", request: requests::CheckThreadSubmission,
        response: tungstn_ipc_types::ThreadSubmissionState, handler: Async(handlers::handle_check_thread_submission)
    },
    RECOVER_THREAD_MESSAGE {
        visibility: Public, id: "recover_thread_message", request: requests::RecoverThreadMessage,
        response: (), handler: Async(handlers::handle_recover_thread_message)
    },
    SEND_MESSAGE {
        visibility: Public, id: "send_message", request: requests::SendMessageRequest,
        response: String, handler: Async(handlers::handle_send_message)
    },
    SEND_MESSAGE_EDIT {
        visibility: Public, id: "send_message_edit",
        request: super::super::messaging::SendMessageEditRequest,
        response: String, handler: Async(handlers::handle_send_message_edit)
    },
    UPLOAD_ATTACHMENT {
        visibility: Public, id: "upload_attachment", request: requests::UploadAttachmentRequest,
        response: tungstn_ipc_types::RoomUploadedAttachment,
        handler: Async(handlers::handle_upload_attachment)
    },
    SEND_UPLOADED_ATTACHMENT {
        visibility: Public, id: "send_uploaded_attachment",
        request: requests::SendUploadedAttachmentRequest, response: String,
        handler: Async(handlers::handle_send_uploaded_attachment)
    },
    UPLOAD_ATTACHMENT_FILE {
        visibility: Private, id: "upload_attachment_file",
        request: requests::UploadAttachmentFileRequest,
        response: tungstn_ipc_types::RoomUploadedAttachment,
        handler: Async(handlers::handle_upload_attachment_file)
    },
    PREPARE_ATTACHMENT_FILE {
        visibility: Private, id: "prepare_attachment_file",
        request: requests::PrepareAttachmentFileRequest,
        response: tungstn_ipc_types::PreparedAttachmentPreview,
        handler: Async(handlers::handle_prepare_attachment_file)
    },
    RETRY_LOCAL_MESSAGE {
        visibility: Public, id: "retry_local_message",
        request: requests::ClientRoomTransactionRequest, response: (),
        handler: Async(handlers::handle_retry_local_message)
    },
    DISCARD_LOCAL_MESSAGE {
        visibility: Public, id: "discard_local_message",
        request: requests::ClientRoomTransactionRequest, response: (),
        handler: Async(handlers::handle_discard_local_message)
    },
    RESOLVE_LOCAL_SEND_FAILURE {
        visibility: Public, id: "resolve_local_send_failure",
        request: requests::ResolveLocalSendFailureRequest,
        response: tungstn_ipc_types::LocalSendFailureResolutionResult,
        handler: Async(handlers::handle_resolve_local_send_failure)
    },
    SEND_REACTION {
        visibility: Public, id: "send_reaction", request: requests::ClientRoomEventKeyRequest,
        response: String, handler: Async(handlers::handle_send_reaction)
    },
}

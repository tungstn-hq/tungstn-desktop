//! Timeline lifecycle, pagination, receipt, and membership commands.

use super::{handlers, requests};

crate::command_registry::declare_mixed_commands! {
    LIST_ROOM_PINS {
        visibility: Public, id: "list_room_pins", request: requests::ClientRoomRequest,
        response: Vec<String>, handler: Async(handlers::handle_list_room_pins)
    },
    SET_ROOM_PIN {
        visibility: Public, id: "set_room_pin", request: requests::SetRoomPinRequest,
        response: Vec<String>, handler: Async(handlers::handle_set_room_pin)
    },
    GET_ROOM_PIN_PREVIEW {
        visibility: Public, id: "get_room_pin_preview", request: requests::ClientRoomEventRequest,
        response: Option<tungstn_ipc_types::TimelineReplyEventData>,
        handler: Async(handlers::handle_get_room_pin_preview)
    },
    GET_ROOM_THREAD_CARD {
        visibility: Public, id: "get_room_thread_card", request: requests::ClientRoomEventRequest,
        response: Option<tungstn_ipc_types::RoomThreadCard>,
        handler: Async(handlers::handle_get_room_thread_card)
    },
    LIST_ROOM_THREADS {
        visibility: Public, id: "list_room_threads", request: requests::ListRoomThreadsRequest,
        response: tungstn_ipc_types::RoomThreadPage,
        handler: Async(handlers::handle_list_room_threads)
    },
    RESOLVE_EVENT_NAVIGATION {
        visibility: Public, id: "resolve_event_navigation", request: requests::ResolveEventNavigationRequest,
        response: tungstn_ipc_types::ResolvedEventNavigation,
        handler: Async(handlers::handle_resolve_event_navigation)
    },
    RESOLVE_THREAD_ROOT {
        visibility: Public, id: "resolve_thread_root", request: requests::ResolveThreadRootRequest,
        response: Option<tungstn_ipc_types::TimelineEventData>,
        handler: Async(handlers::handle_resolve_thread_root)
    },
    FETCH_REPLY_DETAILS {
        visibility: Public, id: "fetch_reply_details",
        request: requests::FetchReplyDetailsRequest,
        response: (), handler: Async(handlers::handle_fetch_reply_details)
    },
    GET_TIMELINE_EVENT_RAW_JSON {
        visibility: Public, id: "get_timeline_event_raw_json",
        request: requests::ClientRoomEventRequest,
        response: Option<serde_json::Value>,
        handler: Async(handlers::handle_get_timeline_event_raw_json)
    },
    TOUCH_ACTIVE_ROOM_SUBSCRIPTION {
        visibility: Public, id: "touch_active_room_subscription",
        request: requests::ClientRoomRequest,
        response: (),
        handler: Async(handlers::handle_touch_active_room_subscription)
    },
    WARM_ROOM_INTENT {
        visibility: Public, id: "warm_room_intent",
        request: requests::WarmRoomIntentRequest,
        response: tungstn_ipc_types::WarmRoomIntentResult,
        handler: Async(handlers::handle_warm_room_intent)
    },
    SET_WARMING_CONTEXT {
        visibility: Public, id: "set_warming_context",
        request: requests::SetWarmingContextRequest,
        response: tungstn_ipc_types::SetWarmingContextResult,
        handler: Async(handlers::handle_set_warming_context)
    },
    OPEN_ROOM_TIMELINE {
        visibility: Public, id: "open_room_timeline", request: requests::OpenRoomTimelineRequest,
        response: tungstn_ipc_types::TimelineSubscription,
        handler: Async(handlers::handle_open_room_timeline)
    },
    OPEN_ROOM_TIMELINE_AROUND_EVENT {
        visibility: Public, id: "open_room_timeline_around_event",
        request: requests::OpenRoomTimelineAroundEventRequest,
        response: tungstn_ipc_types::TimelineSubscription,
        handler: Async(handlers::handle_open_room_timeline_around_event)
    },
    CLOSE_ROOM_TIMELINE {
        visibility: Public, id: "close_room_timeline", request: requests::CloseTimelineRequest,
        response: (), handler: Async(handlers::handle_close_room_timeline)
    },
    UNSUBSCRIBE {
        visibility: Public, id: "unsubscribe", request: requests::UnsubscribeRequest,
        response: (), handler: Async(handlers::handle_unsubscribe)
    },
    PAGINATE_BACKWARD {
        visibility: Public, id: "paginate_backward", request: requests::TimelinePaginationRequest,
        response: tungstn_ipc_types::TimelinePaginationResult,
        handler: Async(handlers::handle_paginate_backward)
    },
    PAGINATE_FORWARD {
        visibility: Public, id: "paginate_forward", request: requests::TimelinePaginationRequest,
        response: tungstn_ipc_types::TimelinePaginationResult,
        handler: Async(handlers::handle_paginate_forward)
    },
    LIST_MESSAGE_REACTIONS {
        visibility: Public, id: "list_message_reactions", request: requests::ListMessageReactionsRequest,
        response: tungstn_ipc_types::MessageReactionPage, handler: Async(handlers::handle_list_message_reactions)
    },
    TOGGLE_REACTION {
        visibility: Public, id: "toggle_reaction", request: requests::ToggleReactionRequest,
        response: (), handler: Async(handlers::handle_toggle_reaction)
    },
    SEND_TYPING_NOTICE {
        visibility: Public, id: "send_typing_notice", request: requests::SendTypingNoticeRequest,
        response: (), handler: Async(handlers::handle_send_typing_notice)
    },
    SEND_TIMELINE_READ_RECEIPT {
        visibility: Public, id: "send_timeline_read_receipt", request: requests::SendTimelineReadReceiptRequest,
        response: (), handler: Async(handlers::handle_send_timeline_read_receipt)
    },
    GET_EVENT_READ_RECEIPTS {
        visibility: Public, id: "get_event_read_receipts", request: requests::GetEventReadReceiptsRequest,
        response: tungstn_ipc_types::TimelineEventReadReceiptsPage,
        handler: Async(handlers::handle_get_event_read_receipts)
    },
    SEND_FULLY_READ_MARKER {
        visibility: Public, id: "send_fully_read_marker",
        request: requests::SendFullyReadMarkerRequest, response: (),
        handler: Async(handlers::handle_send_fully_read_marker)
    },
    MARK_ROOM_AS_READ {
        visibility: Public, id: "mark_room_as_read",
        request: requests::MarkRoomAsReadRequest, response: (),
        handler: Async(handlers::handle_mark_room_as_read)
    },
    SET_ROOM_MARKED_UNREAD {
        visibility: Public, id: "set_room_marked_unread",
        request: requests::SetRoomMarkedUnreadRequest, response: (),
        handler: Async(handlers::handle_set_room_marked_unread)
    },
    GET_ROOM_MEMBERS {
        visibility: Public, id: "get_room_members", request: requests::ClientRoomRequest,
        response: Vec<tungstn_ipc_types::MemberInfo>,
        handler: Async(handlers::handle_get_room_members)
    },
    GET_ROOM_VOICE_PARTICIPANTS {
        visibility: Public, id: "get_room_voice_participants",
        request: requests::ClientRoomRequest,
        response: Vec<tungstn_ipc_types::VoipRoomParticipant>,
        handler: Async(handlers::handle_get_room_voice_participants)
    },
}

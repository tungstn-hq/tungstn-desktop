//! Thin timeline registry adapters.

use std::sync::Arc;

use tungstn_ipc_types::{MemberInfo, TimelinePaginationResult, TimelineSubscription};

use super::super::requests::{
    ClientRoomRequest, FetchReplyDetailsRequest, MarkRoomAsReadRequest,
    OpenRoomTimelineAroundEventRequest, OpenRoomTimelineRequest, SendFullyReadMarkerRequest,
    SendTypingNoticeRequest, SetRoomMarkedUnreadRequest, TimelinePaginationRequest,
    ToggleReactionRequest, UnsubscribeRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_list_room_pins(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<Vec<String>> {
    let (client, handle) = state
        .app
        .clients()
        .resolve_authenticated_client(Some(&request.client_id))
        .ok()
        .and_then(|client| {
            let handle = client.visible_non_space_room(&request.room_id)?;
            Some((client, handle))
        })
        .ok_or_else(|| {
            crate::error::CommandError::new(
                tungstn_ipc_types::ErrorKind::RoomNotFound,
                "Room not found",
            )
        })?;
    let room_list_loaded = client.is_room_list_loaded();
    Box::pin(
        handle
            .timeline()
            .list_room_pins_with_sync_status(room_list_loaded),
    )
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to load pinned messages",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_pin(
    state: &Arc<AppState>,
    request: super::super::requests::SetRoomPinRequest,
) -> Result<Vec<String>> {
    let handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.client_id,
        &request.room_id,
    )?;
    Box::pin(
        state
            .app
            .timelines()
            .set_room_pin(&handle, &request.event_id, request.pinned),
    )
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Could not update pinned messages",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_pin_preview(
    state: &Arc<AppState>,
    request: super::super::requests::ClientRoomEventRequest,
) -> Result<Option<tungstn_ipc_types::TimelineReplyEventData>> {
    let handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.client_id,
        &request.room_id,
    )?;
    Box::pin(
        state
            .app
            .timelines()
            .room_event_preview(&handle, &request.event_id),
    )
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to load pinned message",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_thread_card(
    state: &Arc<AppState>,
    request: super::super::requests::ClientRoomEventRequest,
) -> Result<Option<tungstn_ipc_types::RoomThreadCard>> {
    let handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.client_id,
        &request.room_id,
    )?;
    Box::pin(
        state
            .app
            .timelines()
            .room_thread_card(&handle, &request.event_id),
    )
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to refresh thread preview",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_list_room_threads(
    state: &Arc<AppState>,
    request: super::super::requests::ListRoomThreadsRequest,
) -> Result<tungstn_ipc_types::RoomThreadPage> {
    let handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.client_id,
        &request.room_id,
    )?;
    Box::pin(
        handle
            .timeline()
            .list_room_threads(request.from, request.loaded_only),
    )
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to load room threads",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_resolve_event_navigation(
    state: &Arc<AppState>,
    request: super::super::requests::ResolveEventNavigationRequest,
) -> Result<tungstn_ipc_types::ResolvedEventNavigation> {
    Box::pin(state.app.clients().resolve_event_navigation(
        &request.client_id,
        &request.address,
        request.event_id.as_deref(),
    ))
    .await
    .map_err(|error| {
        let message = if matches!(error, tungstn_core::error::CoreError::Crypto(_)) {
            "The decryption key for this event is unavailable"
        } else {
            "Unable to open this event with this account"
        };
        crate::commands::error_projection::sanitize_err(message)(error)
    })
}

pub(in crate::commands::rooms::routing) async fn handle_resolve_thread_root(
    state: &Arc<AppState>,
    request: super::super::requests::ResolveThreadRootRequest,
) -> Result<Option<tungstn_ipc_types::TimelineEventData>> {
    state
        .app
        .timelines()
        .resolve_thread_root(&request.view, request.generation)
        .await
        .map_err(crate::commands::error_projection::sanitize_err(
            "Failed to load thread root",
        ))
}

pub(in crate::commands::rooms::routing) async fn handle_fetch_reply_details(
    state: &Arc<AppState>,
    request: FetchReplyDetailsRequest,
) -> Result<()> {
    let (client_id, room_id, replying_event_id) = request.into_parts();
    crate::commands::rooms::timeline::reply_details::fetch_reply_details(
        state,
        client_id,
        room_id,
        replying_event_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_timeline_event_raw_json(
    state: &Arc<AppState>,
    request: super::super::requests::ClientRoomEventRequest,
) -> Result<Option<serde_json::Value>> {
    let handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.client_id,
        &request.room_id,
    )?;
    Box::pin(handle.timeline().timeline_event_raw_json(&request.event_id))
        .await
        .map_err(crate::commands::error_projection::sanitize_err(
            "Failed to load event JSON",
        ))
}

pub(in crate::commands::rooms::routing) async fn handle_touch_active_room_subscription(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<()> {
    let Ok(client) = state
        .app
        .clients()
        .resolve_authenticated_client(Some(&request.client_id))
    else {
        return Ok(());
    };
    let Some(room) = client.visible_non_space_room(&request.room_id) else {
        return Ok(());
    };
    let _ = client.subscribe_to_active_room(&room).await;
    Ok(())
}

pub(in crate::commands::rooms::routing) async fn handle_warm_room_intent(
    state: &Arc<AppState>,
    request: super::super::requests::WarmRoomIntentRequest,
) -> Result<tungstn_ipc_types::WarmRoomIntentResult> {
    let _intent = request.intent;
    let Ok(client) = state
        .app
        .clients()
        .resolve_authenticated_client(Some(&request.client_id))
    else {
        return Ok(tungstn_ipc_types::WarmRoomIntentResult::skipped());
    };
    let Some(room) = client.visible_non_space_room(&request.room_id) else {
        return Ok(tungstn_ipc_types::WarmRoomIntentResult::skipped());
    };
    Ok(Box::pin(
        state
            .app
            .timelines()
            .warm_room_intent(&request.client_id, room),
    )
    .await)
}

const MAX_WARMING_SCOPE_KEY_BYTES: usize = 256;
const MAX_WARMING_CONTEXT_CANDIDATES: usize = 64;

pub(in crate::commands::rooms::routing) async fn handle_set_warming_context(
    state: &Arc<AppState>,
    request: super::super::requests::SetWarmingContextRequest,
) -> Result<tungstn_ipc_types::SetWarmingContextResult> {
    if request.scope_key.len() > MAX_WARMING_SCOPE_KEY_BYTES {
        return Err(crate::error::CommandError::invalid_arguments(
            "Warming scope key exceeds maximum length",
        ));
    }
    if request.candidates.len() > MAX_WARMING_CONTEXT_CANDIDATES {
        return Err(crate::error::CommandError::invalid_arguments(
            "Warming candidate list exceeds maximum length",
        ));
    }
    let Ok(client) = state
        .app
        .clients()
        .resolve_authenticated_client(Some(&request.client_id))
    else {
        return Ok(tungstn_ipc_types::SetWarmingContextResult::skipped());
    };
    let result = Box::pin(client.set_warming_context(
        state.app.background_budget().clone(),
        state.app.timelines().clone(),
        request.context_seq,
        request.scope_key,
        request.active_room_id,
        request.candidates,
    ))
    .await;
    if result.accepted {
        state
            .app
            .clients()
            .invalidate_other_clients_space_warming(&request.client_id);
    }
    Ok(result)
}

pub(in crate::commands::rooms::routing) async fn handle_open_room_timeline(
    state: &Arc<AppState>,
    request: OpenRoomTimelineRequest,
) -> Result<TimelineSubscription> {
    crate::commands::rooms::open_room_timeline(
        state,
        request.room.client_id,
        request.room.room_id,
        request.room.anchor_event_id,
        request.options.scope,
        request.options.parent_generation,
        request.options.items_only,
        request.options.force_refresh.unwrap_or(false),
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_open_room_timeline_around_event(
    state: &Arc<AppState>,
    request: OpenRoomTimelineAroundEventRequest,
) -> Result<TimelineSubscription> {
    let (client_id, room_id, event_id, num_context_events) = request.room.into_parts();
    crate::commands::rooms::open_room_timeline_around_event(
        state,
        tungstn_ipc_types::TimelineView::scoped(client_id, room_id, request.options.scope),
        request.options.parent_generation,
        event_id,
        num_context_events,
        request.options.items_only,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_close_room_timeline(
    state: &Arc<AppState>,
    request: super::super::requests::CloseTimelineRequest,
) -> Result<()> {
    crate::commands::rooms::close_room_timeline(
        state,
        tungstn_ipc_types::TimelineView::scoped(
            request.room.client_id,
            request.room.room_id,
            request.options.scope,
        ),
        request.options.generation,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_unsubscribe(
    state: &Arc<AppState>,
    request: UnsubscribeRequest,
) -> Result<()> {
    crate::commands::rooms::unsubscribe(state, request.into_parts()).await
}

pub(in crate::commands::rooms::routing) async fn handle_paginate_backward(
    state: &Arc<AppState>,
    request: TimelinePaginationRequest,
) -> Result<TimelinePaginationResult> {
    let (client_id, room_id, options) = request.into_parts();
    crate::commands::rooms::paginate_backward_with_options(state, client_id, room_id, options).await
}

pub(in crate::commands::rooms::routing) async fn handle_paginate_forward(
    state: &Arc<AppState>,
    request: TimelinePaginationRequest,
) -> Result<TimelinePaginationResult> {
    let (client_id, room_id, options) = request.into_parts();
    crate::commands::rooms::paginate_forward_with_options(state, client_id, room_id, options).await
}

pub(in crate::commands::rooms::routing) async fn handle_list_message_reactions(
    state: &Arc<AppState>,
    request: super::super::requests::ListMessageReactionsRequest,
) -> Result<tungstn_ipc_types::MessageReactionPage> {
    let handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.client_id,
        &request.room_id,
    )?;
    Box::pin(
        handle
            .timeline()
            .list_message_reactions(&request.event_id, request.from),
    )
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to load reactions",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_toggle_reaction(
    state: &Arc<AppState>,
    request: ToggleReactionRequest,
) -> Result<()> {
    crate::commands::rooms::toggle_reaction(
        state,
        request.client_id,
        request.room_id,
        request.event_id,
        request.key,
        request.metadata,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_send_typing_notice(
    state: &Arc<AppState>,
    request: SendTypingNoticeRequest,
) -> Result<()> {
    let (client_id, room_id, typing) = request.into_parts();
    crate::commands::rooms::timeline::send_typing_notice(state, client_id, room_id, typing).await
}

pub(in crate::commands::rooms::routing) async fn handle_send_timeline_read_receipt(
    state: &Arc<AppState>,
    request: super::super::requests::SendTimelineReadReceiptRequest,
) -> Result<()> {
    Box::pin(state.app.timelines().send_timeline_read_receipt(
        &request.view,
        request.generation,
        &request.event_id,
        request.receipt_type,
    ))
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to send read receipt",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_get_event_read_receipts(
    state: &Arc<AppState>,
    request: super::super::requests::GetEventReadReceiptsRequest,
) -> Result<tungstn_ipc_types::TimelineEventReadReceiptsPage> {
    let _handle = crate::commands::helpers::find_visible_non_space_room_handle(
        state,
        &request.view.client_id,
        &request.view.room_id,
    )?;
    Box::pin(state.app.timelines().get_event_read_receipts(
        &request.view,
        request.generation,
        &request.event_id,
        request.offset.unwrap_or(0),
        request.limit,
    ))
    .await
    .map_err(crate::commands::error_projection::sanitize_err(
        "Failed to load read receipts",
    ))
}

pub(in crate::commands::rooms::routing) async fn handle_send_fully_read_marker(
    state: &Arc<AppState>,
    request: SendFullyReadMarkerRequest,
) -> Result<()> {
    let request = request.0;
    crate::commands::rooms::timeline::send_fully_read_marker(
        state,
        request.client_id,
        request.room_id,
        request.event_id,
        request.mode,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_mark_room_as_read(
    state: &Arc<AppState>,
    request: MarkRoomAsReadRequest,
) -> Result<()> {
    crate::commands::rooms::timeline::mark_room_as_read(
        state,
        request.client_id,
        request.room_id,
        request.receipt_type,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_marked_unread(
    state: &Arc<AppState>,
    request: SetRoomMarkedUnreadRequest,
) -> Result<()> {
    crate::commands::rooms::timeline::set_room_marked_unread(
        state,
        request.client_id,
        request.room_id,
        request.unread,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_members(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<Vec<MemberInfo>> {
    crate::commands::rooms::members::queries::get_room_members(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_voice_participants(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<Vec<tungstn_ipc_types::VoipRoomParticipant>> {
    crate::commands::rooms::get_room_voice_participants(state, request.client_id, request.room_id)
        .await
}

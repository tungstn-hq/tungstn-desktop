use tungstn_core::timeline_manager::{
    TimelinePaginationDirection as CoreTimelinePaginationDirection, TimelinePaginationMetadata,
    TimelinePaginationRequestOptions,
};
use tungstn_ipc_types::{
    FullyReadMarkerMode, LocalSendFailureAction, LocalSendFailureResolutionResult,
    LocalSendFailureScope, TimelinePaginationDirection, TimelinePaginationOptions,
    TimelinePaginationReason, TimelinePaginationResult, TimelineReceiptType,
};

use crate::commands::error_projection::{log_command_warn, map_command_error};
use crate::commands::helpers::with_visible_non_space_room_handle;
use crate::error::Result;
use crate::state::AppState;

#[path = "timeline/lifecycle.rs"]
mod lifecycle;
#[path = "timeline/reply_details.rs"]
pub(super) mod reply_details;
pub(super) use lifecycle::{
    close_room_timeline, open_room_timeline, open_room_timeline_around_event, unsubscribe,
};

pub(super) async fn paginate_backward(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<TimelinePaginationResult> {
    paginate_backward_with_options(state, client_id, room_id, None).await
}

pub(super) async fn paginate_backward_with_options(
    state: &AppState,
    client_id: String,
    room_id: String,
    options: Option<TimelinePaginationOptions>,
) -> Result<TimelinePaginationResult> {
    let options = options.unwrap_or_else(|| fallback_pagination_options("backward"));
    let metadata = state
        .app
        .timelines()
        .paginate_with_options(
            tungstn_ipc_types::TimelineView::scoped(&client_id, &room_id, options.scope),
            options.generation,
            CoreTimelinePaginationDirection::Backward,
            TimelinePaginationRequestOptions {
                limit: options.limit.unwrap_or(20),
                reason: options.reason,
                include_state_events: options.include_state_events,
            },
        )
        .await
        .map_err(|e| {
            map_command_error(
                e,
                &format!("Failed to paginate backward for {room_id}"),
                "Failed to load more messages",
            )
        })?;
    Ok(timeline_pagination_result(options.request_id, metadata))
}

pub(super) async fn paginate_forward(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<TimelinePaginationResult> {
    paginate_forward_with_options(state, client_id, room_id, None).await
}

pub(super) async fn paginate_forward_with_options(
    state: &AppState,
    client_id: String,
    room_id: String,
    options: Option<TimelinePaginationOptions>,
) -> Result<TimelinePaginationResult> {
    let options = options.unwrap_or_else(|| fallback_pagination_options("forward"));
    let metadata = state
        .app
        .timelines()
        .paginate_with_options(
            tungstn_ipc_types::TimelineView::scoped(&client_id, &room_id, options.scope),
            options.generation,
            CoreTimelinePaginationDirection::Forward,
            TimelinePaginationRequestOptions {
                limit: options.limit.unwrap_or(20),
                reason: options.reason,
                include_state_events: options.include_state_events,
            },
        )
        .await
        .map_err(|e| {
            map_command_error(
                e,
                &format!("Failed to paginate forward for {room_id}"),
                "Failed to load more messages",
            )
        })?;
    Ok(timeline_pagination_result(options.request_id, metadata))
}

fn fallback_pagination_options(direction: &str) -> TimelinePaginationOptions {
    TimelinePaginationOptions {
        scope: Default::default(),
        generation: None,
        limit: Some(20),
        request_id: format!("legacy-{direction}"),
        reason: TimelinePaginationReason::Wheel,
        include_state_events: false,
    }
}

fn timeline_pagination_result(
    request_id: String,
    metadata: TimelinePaginationMetadata,
) -> TimelinePaginationResult {
    TimelinePaginationResult {
        view: metadata.view,
        request_id,
        direction: match metadata.direction {
            CoreTimelinePaginationDirection::Backward => TimelinePaginationDirection::Backward,
            CoreTimelinePaginationDirection::Forward => TimelinePaginationDirection::Forward,
        },
        hit_boundary: metadata.hit_boundary,
        visible_items_added: metadata.visible_items_added,
        scan_budget_exhausted: metadata.scan_budget_exhausted,
        requested_limit: metadata.requested_limit,
        item_count_before: metadata.item_count_before,
        item_count_after: metadata.item_count_after,
        first_item_id_before: metadata.first_item_id_before,
        first_item_id_after: metadata.first_item_id_after,
        last_item_id_before: metadata.last_item_id_before,
        last_item_id_after: metadata.last_item_id_after,
        generation: metadata.generation,
    }
}

pub(super) async fn toggle_reaction(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_id: String,
    key: String,
    metadata: Option<tungstn_ipc_types::ReactionExtraMetadata>,
) -> Result<()> {
    state
        .app
        .timelines()
        .toggle_reaction_with_metadata(&client_id, &room_id, &event_id, &key, metadata.as_ref())
        .await
        .map_err(|e| {
            map_command_error(
                e,
                &format!("Failed to toggle reaction for {event_id}"),
                "Failed to toggle reaction",
            )
        })
}

pub(super) async fn retry_local_message(
    state: &AppState,
    client_id: String,
    room_id: String,
    transaction_id: String,
) -> Result<()> {
    state
        .app
        .timelines()
        .retry_local_message(&client_id, &room_id, &transaction_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                &format!("Failed to retry local message for {room_id}"),
                "Failed to retry message",
            )
        })
}

pub(super) async fn discard_local_message(
    state: &AppState,
    client_id: String,
    room_id: String,
    transaction_id: String,
) -> Result<()> {
    state
        .app
        .timelines()
        .discard_local_message(&client_id, &room_id, &transaction_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                &format!("Failed to discard local message for {room_id}"),
                "Failed to discard message",
            )
        })
}

#[allow(clippy::too_many_arguments, reason = "stable remediation IPC schema")]
pub(super) async fn resolve_local_send_failure(
    state: &AppState,
    client_id: String,
    room_id: String,
    transaction_id: String,
    expected_failure_revision: String,
    expected_incident_key: Option<String>,
    scope: LocalSendFailureScope,
    action: LocalSendFailureAction,
) -> Result<LocalSendFailureResolutionResult> {
    state
        .app
        .timelines()
        .resolve_local_send_failure(
            &client_id,
            &room_id,
            &transaction_id,
            &expected_failure_revision,
            expected_incident_key.as_deref(),
            scope,
            action,
        )
        .await
        .map_err(|error| {
            map_command_error(
                error,
                &format!("Failed to resolve local send failure for {room_id}"),
                "Failed to resolve message",
            )
        })
}

pub(super) async fn send_typing_notice(
    state: &AppState,
    client_id: String,
    room_id: String,
    typing: bool,
) -> Result<()> {
    match with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        let timeline = handle.timeline();
        timeline.send_typing_notice(typing).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to send typing notice",
                "Failed to send typing notice",
            )
        })
    })
    .await
    {
        Ok(()) => Ok(()),
        Err(e) => {
            log_command_warn("Ignoring typing notice failure", &e);
            Ok(())
        }
    }
}

pub(super) async fn send_fully_read_marker(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_id: String,
    mode: FullyReadMarkerMode,
) -> Result<()> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        let timeline = handle.timeline();
        state
            .app
            .timelines()
            .send_fully_read_marker_with_mode(&timeline, &event_id, mode)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to send fully-read marker",
                    "Failed to send fully-read marker",
                )
            })
    })
    .await
}

pub(super) async fn mark_room_as_read(
    state: &AppState,
    client_id: String,
    room_id: String,
    receipt_type: TimelineReceiptType,
) -> Result<()> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        let timeline = handle.timeline();
        state
            .app
            .timelines()
            .mark_room_as_read(&timeline, receipt_type)
            .await
            .map_err(|e| {
                map_command_error(
                    e,
                    "Failed to mark room as read",
                    "Failed to mark room as read",
                )
            })
    })
    .await
}

pub(super) async fn set_room_marked_unread(
    state: &AppState,
    client_id: String,
    room_id: String,
    unread: bool,
) -> Result<()> {
    with_visible_non_space_room_handle(state, &client_id, &room_id, |handle| async move {
        let timeline = handle.timeline();
        timeline.set_marked_unread(unread).await.map_err(|e| {
            map_command_error(
                e,
                "Failed to update room unread state",
                "Failed to update room unread state",
            )
        })
    })
    .await
}

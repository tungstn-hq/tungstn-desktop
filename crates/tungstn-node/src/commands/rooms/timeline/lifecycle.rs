use std::time::Duration;

use tungstn_core::event_bus::AppEvent;
use tungstn_ipc_types::{TimelineScope, TimelineSubscription, TimelineView};

use crate::{
    commands::{error_projection::map_command_error, helpers::find_authenticated_client},
    error::{CommandError, ErrorKind, Result},
    state::AppState,
};

const ACTIVE_ROOM_SYNC_WAIT_TIMEOUT: Duration = Duration::from_millis(1_500);

#[allow(
    clippy::too_many_arguments,
    reason = "open_room_timeline maps directly from the flat wire request fields"
)]
pub(in crate::commands::rooms) async fn open_room_timeline(
    state: &AppState,
    client_id: String,
    room_id: String,
    anchor_event_id: Option<String>,
    scope: TimelineScope,
    parent_generation: Option<u64>,
    items_only: bool,
    force_refresh: bool,
) -> Result<TimelineSubscription> {
    open_room_timeline_inner(
        state,
        TimelineView::scoped(client_id, room_id, scope),
        parent_generation,
        None,
        anchor_event_id,
        items_only,
        force_refresh,
    )
    .await
}

pub(in crate::commands::rooms) async fn open_room_timeline_around_event(
    state: &AppState,
    view: TimelineView,
    parent_generation: Option<u64>,
    event_id: String,
    num_context_events: Option<u16>,
    items_only: bool,
) -> Result<TimelineSubscription> {
    open_room_timeline_inner(
        state,
        view,
        parent_generation,
        Some((event_id, num_context_events)),
        None,
        items_only,
        false,
    )
    .await
}

async fn open_room_timeline_inner(
    state: &AppState,
    view: TimelineView,
    parent_generation: Option<u64>,
    focus_event: Option<(String, Option<u16>)>,
    live_anchor: Option<String>,
    items_only: bool,
    force_refresh: bool,
) -> Result<TimelineSubscription> {
    let client_id = &view.client_id;
    let room_id = &view.room_id;
    let client = find_authenticated_client(state, Some(client_id))?;
    let room = client
        .known_room(room_id)
        .map_err(|_| "Invalid room ID".to_string())?
        .ok_or_else(|| "Room not found".to_string())?;
    let reservation = if view.scope.is_room() {
        let reservation = state.app.timelines().reserve_timeline(client_id, room_id);
        let mut sync_events = state.app.events().subscribe();
        if client.subscribe_to_active_room(&room).await {
            wait_for_next_sync_completed(&mut sync_events, client_id, room_id).await;
        }
        reservation
    } else {
        if live_anchor.is_some() {
            return Err(CommandError::invalid_arguments(
                "Live anchor is not supported for thread timelines",
            ));
        }
        let parent_generation = parent_generation
            .ok_or_else(|| CommandError::invalid_arguments("Missing room timeline generation"))?;
        state
            .app
            .timelines()
            .reserve_thread(view.clone(), parent_generation)
            .map_err(|e| {
                map_command_error(e, "Failed to reserve thread", "Failed to open thread")
            })?
    };

    let opened = match focus_event {
        Some((event_id, num_context_events)) => {
            Box::pin(state.app.timelines().open_reserved_timeline_around_event(
                reservation,
                room,
                &event_id,
                num_context_events.unwrap_or(50),
            ))
            .await
        }
        None if live_anchor.is_some() => {
            Box::pin(state.app.timelines().open_reserved_live_timeline_at(
                reservation,
                room,
                live_anchor.as_deref().expect("live anchor is present"),
            ))
            .await
        }
        None => {
            Box::pin(state.app.timelines().open_reserved_timeline_with_options(
                reservation,
                room,
                force_refresh,
            ))
            .await
        }
    }
    .map_err(|error| {
        map_command_error(
            error,
            &format!("Failed to open timeline for {room_id}"),
            "Failed to open timeline",
        )
    })?;

    let subscription_id = state
        .install_timeline_subscription(
            opened.view.clone(),
            opened.generation,
            parent_generation,
            opened.subscription,
        )
        .await
        .ok_or_else(|| CommandError::new(ErrorKind::Other, "Timeline open was superseded"))?;
    Ok(TimelineSubscription {
        view: opened.view,
        generation: opened.generation,
        subscription_id: subscription_id.to_string(),
        initial_items: opened.initial_items,
        initial_events: (!items_only).then_some(opened.initial_events),
        hit_start: opened.hit_start,
        fully_read_event_id: opened.fully_read_event_id,
        is_marked_unread: opened.is_marked_unread,
        read_receipts: opened.read_receipts,
    })
}

async fn wait_for_next_sync_completed(
    sync_events: &mut tokio::sync::broadcast::Receiver<AppEvent>,
    client_id: &str,
    room_id: &str,
) {
    let completed = tokio::time::timeout(ACTIVE_ROOM_SYNC_WAIT_TIMEOUT, async {
        loop {
            match sync_events.recv().await {
                Ok(AppEvent::SyncCompleted {
                    client_id: event_client_id,
                }) if event_client_id == client_id => return true,
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(count)) => {
                    tracing::debug!(
                        client_id = %client_id,
                        room_id = %room_id,
                        skipped_events = count,
                        "Lagged while waiting for active-room sync completion"
                    );
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return false,
            }
        }
    })
    .await
    .unwrap_or(false);

    if completed {
        tracing::debug!(
            client_id = %client_id,
            room_id = %room_id,
            "Active-room subscription observed a sync completion before opening timeline"
        );
    } else {
        tracing::debug!(
            client_id = %client_id,
            room_id = %room_id,
            timeout_ms = ACTIVE_ROOM_SYNC_WAIT_TIMEOUT.as_millis(),
            "Timed out waiting for active-room sync completion before opening timeline"
        );
    }
}

pub(in crate::commands::rooms) async fn close_room_timeline(
    state: &AppState,
    view: TimelineView,
    generation: Option<u64>,
) -> Result<()> {
    let manager = state.app.timelines();
    if let Some(generation) = generation {
        manager.close_scoped_timeline(&view, Some(generation)).await;
        state
            .close_timeline_subscription_generation(&view, generation)
            .await;
        return Ok(());
    }
    let barrier = if view.scope.is_room() {
        manager.close_timeline(&view.client_id, &view.room_id).await
    } else {
        manager.close_scoped_timeline(&view, None).await
    };
    state
        .close_timeline_subscriptions_through(view, barrier)
        .await;
    Ok(())
}

pub(in crate::commands::rooms) async fn unsubscribe(
    state: &AppState,
    subscription_id: String,
) -> Result<()> {
    let subscription_id = subscription_id
        .parse()
        .map_err(|_| CommandError::invalid_arguments("Invalid subscription ID"))?;
    state.unsubscribe(subscription_id).await;
    Ok(())
}

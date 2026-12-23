use std::{
    sync::{Arc, atomic::Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use matrix_sdk::{
    event_handler::EventHandlerDropGuard,
    ruma::events::room::message::{OriginalSyncRoomMessageEvent, Relation},
};

use super::RoomListObserver;
use crate::{client::ClientSession, event_bus::AppEvent};

pub(super) fn current_unix_time_ms() -> u64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    u64::try_from(millis).unwrap_or(u64::MAX)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NotificationCatchUpGateDecision {
    Consider,
    Suppress(NotificationCatchUpSuppression),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NotificationCatchUpSuppression {
    SyncNotLive,
    BeforeLiveWatermark,
    Replacement,
}

/// Approximates Element Desktop's `liveEvent` gate for SDK event handlers.
///
/// `Client::add_event_handler` does not expose whether a room message was a
/// live timeline append or catch-up history, so Tungstn treats message events
/// older than the post-initial-sync watermark as catch-up for notification
/// delivery only. Search indexing and unread state still process those events.
pub(super) fn notification_catch_up_gate_decision(
    notifications_live: bool,
    live_since_ms: u64,
    event_timestamp_ms: u64,
    is_replacement: bool,
) -> NotificationCatchUpGateDecision {
    if !notifications_live || live_since_ms == 0 {
        return NotificationCatchUpGateDecision::Suppress(
            NotificationCatchUpSuppression::SyncNotLive,
        );
    }

    if event_timestamp_ms < live_since_ms {
        return NotificationCatchUpGateDecision::Suppress(
            NotificationCatchUpSuppression::BeforeLiveWatermark,
        );
    }

    if is_replacement {
        return NotificationCatchUpGateDecision::Suppress(
            NotificationCatchUpSuppression::Replacement,
        );
    }

    NotificationCatchUpGateDecision::Consider
}

pub(super) struct NotificationProcessor {
    client: Option<Arc<matrix_sdk_ui::notification_client::NotificationClient>>,
    own_user_id: Option<String>,
}

impl NotificationProcessor {
    pub(super) async fn new(session: &ClientSession, client_id: &str) -> Self {
        let client = match matrix_sdk_ui::notification_client::NotificationClient::new(
            session.client.clone(),
            matrix_sdk_ui::notification_client::NotificationProcessSetup::MultipleProcesses,
        )
        .await
        {
            Ok(client) => Some(Arc::new(client)),
            Err(error) => {
                tracing::warn!(
                    client_id,
                    "Failed to initialize NotificationClient, desktop notifications will be skipped: {error}"
                );
                None
            }
        };

        Self {
            client,
            own_user_id: session.client.user_id().map(|user_id| user_id.to_string()),
        }
    }
}

impl RoomListObserver {
    pub(super) fn register_message_handler(&self) -> EventHandlerDropGuard {
        let session = self.session.clone();
        let ev_bus = self.events.clone();
        let cid = self.client_id.clone();
        let search = self.search.clone();
        let own_user_id = self.notification_processor.own_user_id.clone();
        let notification_client = self.notification_processor.client.clone();
        let notifications_live = self.notifications_live.clone();
        let notification_live_since_ms = self.notification_live_since_ms.clone();
        let handle = self.session.client.add_event_handler(
            move |event: OriginalSyncRoomMessageEvent, room: matrix_sdk::Room| {
                let session = session.clone();
                let ev_bus = ev_bus.clone();
                let cid = cid.clone();
                let search = search.clone();
                let own_user_id = own_user_id.clone();
                let notification_client = notification_client.clone();
                let notifications_live = notifications_live.clone();
                let notification_live_since_ms = notification_live_since_ms.clone();
                async move {
                    if session.is_hidden_vault_room(room.room_id()) {
                        return;
                    }
                    if let Some(Relation::Replacement(edit)) = &event.content.relates_to {
                        ev_bus.emit(AppEvent::RoomPreviewChanged {
                            client_id: cid.clone(), room_id: room.room_id().to_string(), event_id: Some(edit.event_id.to_string()),
                        });
                    }
                    if let Some(Relation::Thread(thread)) = &event.content.relates_to {
                        ev_bus.emit(AppEvent::ThreadListActivity {
                            client_id: cid.clone(),
                            room_id: room.room_id().to_string(),
                            root_id: thread.event_id.to_string(),
                            timestamp: event.origin_server_ts.0.into(),
                            event_id: Some(event.event_id.to_string()),
                            sender_id: Some(event.sender.to_string()),
                            mentions_user: own_user_id.as_deref() != Some(event.sender.as_str())
                                && crate::push::message_event_mentions_user(
                                    &event,
                                    own_user_id.as_deref(),
                                ),
                        });
                    }

                    if let Err(error) = search.index_sync_room_message(&cid, &room, &event).await {
                        tracing::warn!(
                            client_id = %cid,
                            room_id = %room.room_id(),
                            event_id = %event.event_id,
                            "Failed to index sync message for search: {error:#}"
                        );
                    }

                    let is_replacement =
                        matches!(event.content.relates_to, Some(Relation::Replacement(_)));
                    let live_since_ms = notification_live_since_ms.load(Ordering::Relaxed);
                    let event_timestamp_ms: u64 = event.origin_server_ts.0.into();
                    match notification_catch_up_gate_decision(
                        notifications_live.load(Ordering::Relaxed),
                        live_since_ms,
                        event_timestamp_ms,
                        is_replacement,
                    ) {
                        NotificationCatchUpGateDecision::Consider => {}
                        NotificationCatchUpGateDecision::Suppress(
                            NotificationCatchUpSuppression::SyncNotLive,
                        ) => {
                            tracing::debug!(
                                client_id = %cid,
                                room_id = %room.room_id(),
                                event_id = %event.event_id,
                                event_timestamp_ms,
                                live_since_ms,
                                "Skipping notification because room-list sync is not live yet"
                            );
                            return;
                        }
                        NotificationCatchUpGateDecision::Suppress(
                            NotificationCatchUpSuppression::BeforeLiveWatermark,
                        ) => {
                            tracing::debug!(
                                client_id = %cid,
                                room_id = %room.room_id(),
                                event_id = %event.event_id,
                                event_timestamp_ms,
                                live_since_ms,
                                "Skipping notification because event timestamp is before live watermark"
                            );
                            return;
                        }
                        NotificationCatchUpGateDecision::Suppress(
                            NotificationCatchUpSuppression::Replacement,
                        ) => {
                            tracing::debug!(
                                client_id = %cid,
                                room_id = %room.room_id(),
                                event_id = %event.event_id,
                                event_timestamp_ms,
                                live_since_ms,
                                "Skipping notification because event is an edit replacement"
                            );
                            return;
                        }
                    }

                    if room.client().is_user_ignored(&event.sender).await {
                        tracing::debug!(
                            client_id = %cid,
                            room_id = %room.room_id(),
                            event_id = %event.event_id,
                            event_timestamp_ms,
                            live_since_ms,
                            sender = %event.sender,
                            "Skipping notification because sender is ignored"
                        );
                        return;
                    }

                    match crate::push::resolve_message_notification_item(
                        &cid,
                        notification_client.as_deref(),
                        &room,
                        &event,
                        own_user_id.as_deref(),
                    )
                    .await
                    {
                        crate::push::MessageNotificationResolution::Item(payload) => {
                            if room.state() != matrix_sdk::RoomState::Joined
                                || own_user_id.as_deref() == Some(event.sender.as_str())
                                || !notifications_live.load(Ordering::Relaxed)
                                || notification_live_since_ms.load(Ordering::Relaxed) != live_since_ms
                            {
                                return;
                            }
                            tracing::debug!(
                                client_id = %cid,
                                room_id = %room.room_id(),
                                event_id = %event.event_id,
                                event_timestamp_ms,
                                live_since_ms,
                                "Emitting message notification"
                            );
                            ev_bus.emit(AppEvent::Notification(payload));
                        }
                        crate::push::MessageNotificationResolution::Skipped(reason) => {
                            match reason {
                                crate::push::MessageNotificationSkipReason::NotificationClientUnavailable => {
                                    tracing::debug!(
                                        client_id = %cid,
                                        room_id = %room.room_id(),
                                        event_id = %event.event_id,
                                        event_timestamp_ms,
                                        live_since_ms,
                                        "Skipping notification because NotificationClient is unavailable"
                                    );
                                }
                                crate::push::MessageNotificationSkipReason::FilteredOut => {
                                    tracing::debug!(
                                        client_id = %cid,
                                        room_id = %room.room_id(),
                                        event_id = %event.event_id,
                                        event_timestamp_ms,
                                        live_since_ms,
                                        "Skipping notification because NotificationClient filtered it out"
                                    );
                                }
                                crate::push::MessageNotificationSkipReason::Redacted => {
                                    tracing::debug!(
                                        client_id = %cid,
                                        room_id = %room.room_id(),
                                        event_id = %event.event_id,
                                        event_timestamp_ms,
                                        live_since_ms,
                                        "Skipping notification because NotificationClient found a redacted event"
                                    );
                                }
                                crate::push::MessageNotificationSkipReason::EventNotFound => {
                                    tracing::debug!(
                                        client_id = %cid,
                                        room_id = %room.room_id(),
                                        event_id = %event.event_id,
                                        event_timestamp_ms,
                                        live_since_ms,
                                        "Skipping notification because NotificationClient did not find the event"
                                    );
                                }
                                crate::push::MessageNotificationSkipReason::ResolveFailed(error) => {
                                    tracing::warn!(
                                        client_id = %cid,
                                        room_id = %room.room_id(),
                                        event_id = %event.event_id,
                                        event_timestamp_ms,
                                        live_since_ms,
                                        "Skipping notification because NotificationClient failed to resolve the event: {error}"
                                    );
                                }
                            }
                        }
                    }
                }
            },
        );
        self.event_handler_drop_guard(handle)
    }
}

use matrix_sdk::{
    Client,
    event_handler::{EventHandlerDropGuard, EventHandlerHandle},
    ruma::events::{
        OriginalSyncMessageLikeEvent,
        rtc::{
            decline::RtcDeclineEventContent,
            notification::{CallIntent as MatrixCallIntent, RtcNotificationEventContent},
        },
    },
};
use matrix_sdk_base::CallIntentConsensus;
use tungstn_ipc_types::RtcCallIntent;

use super::{LegacyCallNotifyEventContent, RTC_NOTIFICATION_LIFETIME_MS, RtcCallNotificationKind};
use crate::event_bus::{AppEvent, EventBus};

/// Register MatrixRTC handlers for one room-list sync generation.
///
/// Dropping the returned guards removes every handler during sync teardown.
pub(crate) fn register_owned_call_handlers(
    client: &Client,
    client_id: String,
    events: std::sync::Arc<EventBus>,
) -> Vec<EventHandlerDropGuard> {
    register_call_handler_handles(client, client_id, events)
        .into_iter()
        .map(|handle| client.event_handler_drop_guard(handle))
        .collect()
}

/// Add handlers and return their identifiers.
///
/// Dropping these identifiers leaves handlers registered; converting them to
/// [`EventHandlerDropGuard`] gives a lifecycle owner explicit removal.
pub(super) fn register_call_handler_handles(
    client: &Client,
    client_id: String,
    events: std::sync::Arc<EventBus>,
) -> Vec<EventHandlerHandle> {
    let own_user_id = client.user_id().map(ToString::to_string);
    let mut handlers = Vec::with_capacity(3);

    let cid = client_id.clone();
    let ev_bus = events.clone();
    let own_uid = own_user_id.clone();
    let handle = client.add_event_handler(
        move |event: OriginalSyncMessageLikeEvent<RtcNotificationEventContent>,
              room: matrix_sdk::Room| {
            let cid = cid.clone();
            let ev_bus = ev_bus.clone();
            let own_uid = own_uid.clone();
            async move {
                if own_uid.as_deref() == Some(event.sender.as_str()) {
                    return;
                }
                let call_intent = event
                    .content
                    .call_intent
                    .as_ref()
                    .and_then(call_intent_from_matrix)
                    .or_else(|| consensus_call_intent(&room));
                ev_bus.emit(AppEvent::RtcCallIncoming {
                    client_id: cid,
                    room_id: room.room_id().to_string(),
                    notification_event_id: event.event_id.to_string(),
                    notification_kind: RtcCallNotificationKind::Rtc,
                    call_intent,
                    caller_id: event.sender.to_string(),
                    lifetime_ms: incoming_lifetime_ms(event.content.lifetime.as_millis()),
                });
            }
        },
    );
    handlers.push(handle);

    let cid = client_id.clone();
    let ev_bus = events.clone();
    let own_uid = own_user_id.clone();
    let handle = client.add_event_handler(
        move |event: OriginalSyncMessageLikeEvent<LegacyCallNotifyEventContent>,
              room: matrix_sdk::Room| {
            let cid = cid.clone();
            let ev_bus = ev_bus.clone();
            let own_uid = own_uid.clone();
            async move {
                if own_uid.as_deref() == Some(event.sender.as_str()) {
                    return;
                }
                let call_intent = consensus_call_intent(&room);
                ev_bus.emit(AppEvent::RtcCallIncoming {
                    client_id: cid,
                    room_id: room.room_id().to_string(),
                    notification_event_id: event.event_id.to_string(),
                    notification_kind: RtcCallNotificationKind::Legacy,
                    call_intent,
                    caller_id: event.sender.to_string(),
                    lifetime_ms: RTC_NOTIFICATION_LIFETIME_MS as u32,
                });
            }
        },
    );
    handlers.push(handle);

    let cid = client_id;
    let ev_bus = events;
    let own_uid = own_user_id;
    let handle = client.add_event_handler(
        move |event: OriginalSyncMessageLikeEvent<RtcDeclineEventContent>,
              room: matrix_sdk::Room| {
            let cid = cid.clone();
            let ev_bus = ev_bus.clone();
            let own_uid = own_uid.clone();
            async move {
                if own_uid.as_deref() == Some(event.sender.as_str()) {
                    return;
                }
                ev_bus.emit(AppEvent::RtcCallDeclined {
                    client_id: cid,
                    room_id: room.room_id().to_string(),
                    notification_event_id: event.content.relates_to.event_id.to_string(),
                    sender_id: event.sender.to_string(),
                });
            }
        },
    );
    handlers.push(handle);

    handlers
}

fn call_intent_from_matrix(intent: &MatrixCallIntent) -> Option<RtcCallIntent> {
    match intent {
        MatrixCallIntent::Audio => Some(RtcCallIntent::Audio),
        MatrixCallIntent::Video => Some(RtcCallIntent::Video),
        _ => None,
    }
}

fn consensus_call_intent(room: &matrix_sdk::Room) -> Option<RtcCallIntent> {
    match room.clone_info().active_room_call_consensus_intent() {
        CallIntentConsensus::Full(intent) | CallIntentConsensus::Partial { intent, .. } => {
            call_intent_from_matrix(&intent)
        }
        CallIntentConsensus::None => None,
    }
}

fn incoming_lifetime_ms(ms: u128) -> u32 {
    ms.clamp(1_000, 120_000) as u32
}

#[cfg(test)]
mod tests {
    use super::incoming_lifetime_ms;

    #[test]
    fn limits_incoming_lifetime_before_narrowing() {
        assert_eq!(incoming_lifetime_ms(0), 1_000);
        assert_eq!(incoming_lifetime_ms(50_000), 50_000);
        for ms in [i32::MAX as u128, u32::MAX as u128, u64::MAX as u128] {
            assert_eq!(incoming_lifetime_ms(ms), 120_000);
        }
    }
}

//! Push notification registration and payload generation.

use matrix_sdk::Room;
use matrix_sdk::ruma::events::{
    AnySyncMessageLikeEvent, AnySyncTimelineEvent,
    room::message::{MessageType, OriginalSyncRoomMessageEvent, SyncRoomMessageEvent},
};
use matrix_sdk_ui::notification_client::{
    NotificationClient, NotificationItem, NotificationStatus,
};
use serde::{Deserialize, Serialize};

pub use tungstn_ipc_types::NotificationDeliveryItem;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MessageNotificationSkipReason {
    NotificationClientUnavailable,
    FilteredOut,
    Redacted,
    EventNotFound,
    ResolveFailed(String),
}

#[derive(Debug, Clone)]
#[expect(
    clippy::large_enum_variant,
    reason = "boxing would add a heap allocation to this transient successful notification path"
)]
pub enum MessageNotificationResolution {
    Item(NotificationDeliveryItem),
    Skipped(MessageNotificationSkipReason),
}

fn message_body_from_event(event: &OriginalSyncRoomMessageEvent) -> String {
    match &event.content.msgtype {
        MessageType::Text(content) => content.body.clone(),
        MessageType::Image(content) => content.body.clone(),
        MessageType::Video(content) => content.body.clone(),
        MessageType::File(content) => content.body.clone(),
        MessageType::Audio(content) => content.body.clone(),
        MessageType::Notice(content) => content.body.clone(),
        MessageType::Emote(content) => content.body.clone(),
        _ => String::from("New message"),
    }
}

fn message_body_from_notification_item(item: &NotificationItem) -> String {
    let message_event = match &item.event {
        matrix_sdk_ui::notification_client::NotificationEvent::Timeline(event) => event,
        matrix_sdk_ui::notification_client::NotificationEvent::Invite(_) => {
            return String::from("New message");
        }
    };

    match message_event.as_ref() {
        AnySyncTimelineEvent::MessageLike(AnySyncMessageLikeEvent::RoomMessage(
            SyncRoomMessageEvent::Original(event),
        )) => message_body_from_event(event),
        _ => String::from("New message"),
    }
}

pub(crate) fn message_event_mentions_user(
    event: &OriginalSyncRoomMessageEvent,
    own_user_id: Option<&str>,
) -> bool {
    event.content.mentions.as_ref().is_some_and(|mentions| {
        mentions.room
            || own_user_id.is_some_and(|user_id| {
                mentions
                    .user_ids
                    .iter()
                    .any(|mentioned| mentioned.as_str() == user_id)
            })
    })
}

fn notification_delivery_item(
    client_id: &str,
    room: &Room,
    event: &OriginalSyncRoomMessageEvent,
    own_user_id: Option<&str>,
    item: &NotificationItem,
) -> NotificationDeliveryItem {
    let mentions_from_event = message_event_mentions_user(event, own_user_id);
    NotificationDeliveryItem {
        client_id: client_id.to_owned(),
        id: event.event_id.to_string(),
        room_id: room.room_id().to_string(),
        thread_root_id: item.thread_id.as_ref().map(ToString::to_string),
        sender_id: item.event.sender().to_string(),
        sender_name: item
            .sender_display_name
            .clone()
            .unwrap_or_else(|| item.event.sender().to_string()),
        room_name: item.room_computed_display_name.clone(),
        body: message_body_from_notification_item(item),
        sender_avatar_url: item.sender_avatar_url.clone(),
        room_avatar_url: item.room_avatar_url.clone(),
        mentions_user: mentions_from_event || item.has_mention == Some(true),
        is_direct: item.is_direct_message_room,
        is_noisy: item.is_noisy.unwrap_or(false),
        is_call: false,
        timestamp: event.origin_server_ts.0.into(),
    }
}

pub async fn build_message_notification_item(
    client_id: &str,
    notification_client: Option<&NotificationClient>,
    room: &Room,
    event: &OriginalSyncRoomMessageEvent,
    own_user_id: Option<&str>,
) -> Option<NotificationDeliveryItem> {
    match resolve_message_notification_item(
        client_id,
        notification_client,
        room,
        event,
        own_user_id,
    )
    .await
    {
        MessageNotificationResolution::Item(item) => Some(item),
        MessageNotificationResolution::Skipped(_) => None,
    }
}

pub async fn resolve_message_notification_item(
    client_id: &str,
    notification_client: Option<&NotificationClient>,
    room: &Room,
    event: &OriginalSyncRoomMessageEvent,
    own_user_id: Option<&str>,
) -> MessageNotificationResolution {
    let Some(notification_client) = notification_client else {
        return MessageNotificationResolution::Skipped(
            MessageNotificationSkipReason::NotificationClientUnavailable,
        );
    };

    match notification_client
        .get_notification(room.room_id(), event.event_id.as_ref())
        .await
    {
        Ok(NotificationStatus::Event(item)) => MessageNotificationResolution::Item(
            notification_delivery_item(client_id, room, event, own_user_id, &item),
        ),
        Ok(NotificationStatus::EventFilteredOut) => {
            MessageNotificationResolution::Skipped(MessageNotificationSkipReason::FilteredOut)
        }
        Ok(NotificationStatus::EventRedacted) => {
            MessageNotificationResolution::Skipped(MessageNotificationSkipReason::Redacted)
        }
        Ok(NotificationStatus::EventNotFound) => {
            MessageNotificationResolution::Skipped(MessageNotificationSkipReason::EventNotFound)
        }
        Err(error) => MessageNotificationResolution::Skipped(
            MessageNotificationSkipReason::ResolveFailed(error.to_string()),
        ),
    }
}

/// Type of push notification provider.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum PushProvider {
    /// Firebase Cloud Messaging (Android with Google Services)
    Fcm { token: String },
    /// Apple Push Notification Service
    Apns { token: String },
    /// UnifiedPush (Android without Google Services)
    UnifiedPush { endpoint: String },
    /// No push — desktop uses sync-based notifications
    None,
}

#[cfg(test)]
mod tests {
    use super::*;
    use matrix_sdk::{
        deserialized_responses::TimelineEvent,
        ruma::{event_id, events::Mentions, room_id},
        test_utils::mocks::{MatrixMockServer, RoomContextResponseTemplate},
    };
    use matrix_sdk_test::{User, event_factory::EventFactory};
    use matrix_sdk_ui::notification_client::NotificationProcessSetup;

    #[tokio::test]
    async fn mentioned_reply_retains_its_event_and_thread_in_notification_delivery() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let reader = client.user_id().expect("the mock client is logged in");
        let room_id = room_id!("!mentions:example.org");
        let room = server.sync_joined_room(&client, room_id).await;
        let notifications =
            NotificationClient::new(client.clone(), NotificationProcessSetup::MultipleProcesses)
                .await
                .expect("create the SDK notification client");
        let root = event_id!("$thread-b");
        let factory = EventFactory::new().room(room_id).sender(User::Bob);
        for (id, threaded) in [
            (event_id!("$mention-b"), true),
            (event_id!("$mention-main"), false),
        ] {
            let event = factory
                .text_msg("a mention")
                .event_id(id)
                .mentions(Mentions::with_user_ids([reader.to_owned()]));
            let raw = if threaded {
                event.in_thread(root, root)
            } else {
                event
            }
            .into_raw_sync();
            let original: OriginalSyncRoomMessageEvent =
                serde_json::from_str(raw.json().get()).expect("decode the test message");
            server
                .mock_room_event_context()
                .room(room_id)
                .match_event_id()
                .ok(RoomContextResponseTemplate::new(
                    TimelineEvent::from_plaintext(raw),
                ))
                .mount()
                .await;
            let NotificationStatus::Event(item) = notifications
                .get_notification_with_context(room_id, id)
                .await
                .expect("resolve the mentioned message")
            else {
                panic!("expected the peer mention to qualify for delivery");
            };
            let delivery = notification_delivery_item(
                "reader",
                &room,
                &original,
                Some(reader.as_str()),
                &item,
            );
            let wire = serde_json::to_value(delivery).expect("serialize the notification payload");
            assert_eq!(wire["client_id"], "reader");
            assert_eq!(wire["room_id"], room_id.as_str());
            assert_eq!(wire["id"], id.as_str());
            assert_eq!(wire["mentions_user"], true);
            assert_eq!(
                wire.get("thread_root_id"),
                Some(&serde_json::json!(threaded.then_some(root)))
            );
        }
    }
}

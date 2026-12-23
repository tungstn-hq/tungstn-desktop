//! Shared realistic Matrix timeline fixture for SDK adapter tests.

use std::{collections::HashMap, sync::Arc, time::Duration};

use matrix_sdk::{
    Client,
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedTransactionId, RoomId,
        events::{
            AnyMessageLikeEventContent, AnySyncTimelineEvent,
            room::message::RoomMessageEventContent,
        },
        room_id,
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_base::store::{QueuedRequestKind, SerializableEventContent};
use matrix_sdk_test::JoinedRoomBuilder;
use matrix_sdk_ui::timeline::{EventSendState, EventTimelineItem, RoomExt, Timeline, TimelineItem};
use tokio::time::timeout;

use super::super::{
    ConvertedTimelineEvent, ConvertedTimelineItem, SenderProfileMap, convert_sdk_item,
};

pub(super) const ITEM_ID_SCOPE: &str = "characterization:timeline:";

fn test_room_id() -> &'static RoomId {
    room_id!("!sdk-adapter:example.org")
}

struct RestoredText {
    transaction_id: OwnedTransactionId,
    body: String,
    created_at: MilliSecondsSinceUnixEpoch,
}

pub(super) struct SdkTimelineFixture {
    pub(super) server: MatrixMockServer,
    pub(super) client: Client,
    pub(super) timeline: Arc<Timeline>,
    pub(super) own_user_id: String,
}

impl SdkTimelineFixture {
    pub(super) async fn new() -> Self {
        Self::build(None, false).await
    }

    pub(super) async fn including_filtered_events() -> Self {
        Self::build(None, true).await
    }

    pub(super) async fn with_restored_pending_text(
        body: &str,
        created_at: MilliSecondsSinceUnixEpoch,
    ) -> (Self, OwnedTransactionId) {
        let transaction_id = matrix_sdk::ruma::TransactionId::new();
        let fixture = Self::build(
            Some(RestoredText {
                transaction_id: transaction_id.clone(),
                body: body.to_owned(),
                created_at,
            }),
            false,
        )
        .await;

        (fixture, transaction_id)
    }

    async fn build(restored_text: Option<RestoredText>, include_filtered_events: bool) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;

        // Keeping the queue disabled makes pending and restored local echoes
        // deterministic. Individual sent/error tests enable it explicitly.
        client.send_queue().set_enabled(false).await;

        let room = server.sync_joined_room(&client, test_room_id()).await;
        server.mock_room_state_encryption().plain().mount().await;

        if let Some(restored) = restored_text {
            let content = AnyMessageLikeEventContent::RoomMessage(
                RoomMessageEventContent::text_plain(restored.body),
            );
            let content =
                SerializableEventContent::new(&content).expect("local echo content serializes");
            client
                .state_store()
                .save_send_queue_request(
                    test_room_id(),
                    restored.transaction_id,
                    restored.created_at,
                    QueuedRequestKind::Event {
                        content,
                        extra_content: None,
                    },
                    0,
                )
                .await
                .expect("restored local echo is stored");
        }

        let timeline_builder = room
            .timeline_builder()
            .with_internal_id_prefix("sdk-adapter-characterization".to_owned());
        let timeline_builder = if include_filtered_events {
            timeline_builder.event_filter(|_, _| true)
        } else {
            timeline_builder
        };
        let timeline = Arc::new(
            timeline_builder
                .build()
                .await
                .expect("characterization timeline builds"),
        );
        let own_user_id = client
            .user_id()
            .expect("mock client has a user ID")
            .to_string();

        Self {
            server,
            client,
            timeline,
            own_user_id,
        }
    }

    pub(super) async fn sync_event(
        &self,
        event: impl Into<Raw<AnySyncTimelineEvent>>,
        event_id: &EventId,
    ) -> Arc<TimelineItem> {
        self.sync_timeline_event(event).await;

        self.wait_for_event(
            |event| {
                event
                    .event_id()
                    .is_some_and(|candidate| candidate == event_id)
            },
            "remote event",
        )
        .await
    }

    pub(super) async fn sync_timeline_event(&self, event: impl Into<Raw<AnySyncTimelineEvent>>) {
        self.server
            .sync_room(
                &self.client,
                JoinedRoomBuilder::new(test_room_id()).add_timeline_event(event),
            )
            .await;
    }

    pub(super) async fn pending_text(&self, body: &str) -> Arc<TimelineItem> {
        self.timeline
            .send(RoomMessageEventContent::text_plain(body).into())
            .await
            .expect("pending local echo queues");
        self.wait_for_local_text(
            body,
            |event| {
                matches!(
                    event.send_state(),
                    Some(EventSendState::NotSentYet { progress: None })
                )
            },
            "pending local echo",
        )
        .await
    }

    pub(super) async fn sent_text(&self, body: &str, event_id: &EventId) -> Arc<TimelineItem> {
        self.server
            .mock_room_send()
            .ok(event_id)
            .mock_once()
            .mount()
            .await;
        self.client.send_queue().set_enabled(true).await;

        self.timeline
            .send(RoomMessageEventContent::text_plain(body).into())
            .await
            .expect("sent local echo queues");
        self.wait_for_local_text(
            body,
            |event| matches!(event.send_state(), Some(EventSendState::Sent { .. })),
            "sent local echo",
        )
        .await
    }

    pub(super) async fn failed_text(&self, body: &str) -> Arc<TimelineItem> {
        self.server
            .mock_room_send()
            .error_too_large()
            .mock_once()
            .mount()
            .await;
        self.client.send_queue().set_enabled(true).await;

        self.timeline
            .send(RoomMessageEventContent::text_plain(body).into())
            .await
            .expect("failed local echo queues");
        self.wait_for_local_text(
            body,
            |event| {
                matches!(
                    event.send_state(),
                    Some(EventSendState::SendingFailed { .. })
                )
            },
            "failed local echo",
        )
        .await
    }

    pub(super) async fn restored_pending_text(&self, body: &str) -> Arc<TimelineItem> {
        self.wait_for_local_text(
            body,
            |event| {
                matches!(
                    event.send_state(),
                    Some(EventSendState::NotSentYet { progress: None })
                )
            },
            "restored pending local echo",
        )
        .await
    }

    pub(super) fn convert_item(
        &self,
        item: &Arc<TimelineItem>,
        member_map: &SenderProfileMap,
    ) -> Option<ConvertedTimelineItem> {
        convert_sdk_item(item, ITEM_ID_SCOPE, &self.own_user_id, member_map)
    }

    pub(super) fn convert_event(&self, item: &Arc<TimelineItem>) -> ConvertedTimelineEvent {
        let member_map = HashMap::new();
        match self
            .convert_item(item, &member_map)
            .expect("timeline item converts")
        {
            ConvertedTimelineItem::Event(event) => event,
            ConvertedTimelineItem::Virtual(_) => panic!("expected converted event"),
        }
    }

    async fn wait_for_local_text(
        &self,
        body: &str,
        predicate: impl Fn(&EventTimelineItem) -> bool,
        description: &str,
    ) -> Arc<TimelineItem> {
        self.wait_for_event(
            |event| {
                event
                    .content()
                    .as_message()
                    .is_some_and(|message| message.body() == body)
                    && predicate(event)
            },
            description,
        )
        .await
    }

    pub(super) async fn wait_for_event(
        &self,
        predicate: impl Fn(&EventTimelineItem) -> bool,
        description: &str,
    ) -> Arc<TimelineItem> {
        timeout(Duration::from_secs(5), async {
            loop {
                let items = self.timeline.items().await;
                if let Some(item) = items
                    .iter()
                    .find(|item| item.as_event().is_some_and(&predicate))
                {
                    return item.clone();
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {description}"))
    }
}

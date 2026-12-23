use std::time::Duration;

use matrix_sdk::{
    ruma::{
        RoomId, event_id,
        events::{AnySyncTimelineEvent, room::message::RoomMessageEventContent},
        room_id,
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};

use super::{messages_request_count, next_room_list_entry, test_service};

async fn assert_latest_event_room_summary(
    room_id: &RoomId,
    timeline_events: Vec<Raw<AnySyncTimelineEvent>>,
    expected_timestamp: u64,
    expected_preview: Option<&str>,
) -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;

    let room = server.sync_joined_room(&client, room_id).await;
    let (service, events) = test_service(client.clone()).await?;
    service
        .handle_room_list_entry_updates(vec![room.clone()])
        .await;

    let latest_events = client
        .latest_events()
        .await
        .expect("latest events should be available");
    let mut latest_event_stream = latest_events
        .listen_and_subscribe_to_room(room_id)
        .await
        .expect("SDK LatestEvents registration should succeed")
        .expect("the first room-list update should have registered the room");
    let mut room_info_updates = client.room_info_notable_update_receiver();
    let (room_event_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache should be available")
        .room(room.room_id())
        .await
        .expect("joined room should expose its event cache");
    let (_, mut room_cache_updates) = room_event_cache
        .subscribe()
        .await
        .expect("room event cache should subscribe");

    let joined_room = timeline_events
        .into_iter()
        .fold(JoinedRoomBuilder::new(room_id), |builder, event| {
            builder.add_timeline_event(event)
        });
    server.sync_room(&client, joined_room).await;
    tokio::time::timeout(Duration::from_secs(2), room_cache_updates.recv())
        .await
        .expect("event cache should process the latest event")
        .expect("room event cache update channel should remain open");

    let latest_event = tokio::time::timeout(Duration::from_secs(2), latest_event_stream.next())
        .await
        .expect("SDK LatestEvents should process the synced event")
        .expect("SDK LatestEvents stream should remain open");
    assert_eq!(
        latest_event.timestamp().map(|timestamp| timestamp.0.into()),
        Some(expected_timestamp),
        "the fixture must initialize SDK LatestEvents with the synced event"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while room
            .latest_event_timestamp()
            .map(|timestamp| timestamp.0.into())
            != Some(expected_timestamp)
        {
            room_info_updates
                .recv()
                .await
                .expect("room-info update channel should remain open");
        }
    })
    .await
    .expect("SDK LatestEvents should persist the synced event into room info");

    let mut receiver = events.subscribe();
    service.handle_room_list_entry_updates(vec![room]).await;
    let summary = next_room_list_entry(&mut receiver).await;
    assert_eq!(
        summary.last_event_timestamp,
        Some(expected_timestamp),
        "room summary should retain the SDK latest-event timestamp"
    );
    assert_eq!(
        summary.last_event_preview.as_deref(),
        expected_preview,
        "room summary should project the SDK latest-event preview"
    );
    assert_eq!(
        messages_request_count(&server).await,
        0,
        "room summary latest-event projection must not issue a /messages backfill"
    );

    Ok(())
}

#[tokio::test]
async fn plain_text_latest_event_populates_room_summary_without_messages_backfill()
-> crate::Result<()> {
    const LATEST_EVENT_BODY: &str = "Latest room-list preview";
    const LATEST_EVENT_TIMESTAMP: u64 = 1_720_000_000_123;

    let room_id = room_id!("!room-list-latest-event:example.org");
    let event = EventFactory::new()
        .room(room_id)
        .sender(User::Bob)
        .text_msg(LATEST_EVENT_BODY)
        .event_id(event_id!("$room-list-latest-event"))
        .server_ts(LATEST_EVENT_TIMESTAMP)
        .into_raw_sync();

    assert_latest_event_room_summary(
        room_id,
        vec![event],
        LATEST_EVENT_TIMESTAMP,
        Some(LATEST_EVENT_BODY),
    )
    .await
}

#[tokio::test]
async fn newer_reaction_preserves_older_room_summary_preview_without_messages_backfill()
-> crate::Result<()> {
    const MESSAGE_BODY: &str = "Preview before reaction";
    const MESSAGE_TIMESTAMP: u64 = 1_720_000_000_200;
    const REACTION_TIMESTAMP: u64 = MESSAGE_TIMESTAMP + 1;

    let room_id = room_id!("!room-list-reaction-fallback:example.org");
    let message_event_id = event_id!("$room-list-reaction-target");
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let message = event_factory
        .text_msg(MESSAGE_BODY)
        .event_id(message_event_id)
        .server_ts(MESSAGE_TIMESTAMP)
        .into_raw_sync();
    let reaction = event_factory
        .reaction(message_event_id, "+1")
        .event_id(event_id!("$room-list-newer-reaction"))
        .server_ts(REACTION_TIMESTAMP)
        .into_raw_sync();

    assert_latest_event_room_summary(
        room_id,
        vec![message, reaction],
        MESSAGE_TIMESTAMP,
        Some(MESSAGE_BODY),
    )
    .await
}

#[tokio::test]
async fn replacement_edit_projects_new_content_into_room_summary_without_messages_backfill()
-> crate::Result<()> {
    const EDITED_BODY: &str = "Edited room-list preview";
    const ORIGINAL_TIMESTAMP: u64 = 1_720_000_000_300;
    const EDIT_TIMESTAMP: u64 = ORIGINAL_TIMESTAMP + 1;

    let room_id = room_id!("!room-list-edit-preview:example.org");
    let original_event_id = event_id!("$room-list-edit-target");
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let original = event_factory
        .text_msg("Original room-list preview")
        .event_id(original_event_id)
        .server_ts(ORIGINAL_TIMESTAMP)
        .into_raw_sync();
    let edit = event_factory
        .text_msg("* Edited room-list preview")
        .edit(
            original_event_id,
            RoomMessageEventContent::text_plain(EDITED_BODY).into(),
        )
        .event_id(event_id!("$room-list-edit"))
        .server_ts(EDIT_TIMESTAMP)
        .into_raw_sync();

    assert_latest_event_room_summary(
        room_id,
        vec![original, edit],
        EDIT_TIMESTAMP,
        Some(EDITED_BODY),
    )
    .await
}

#[tokio::test]
async fn newest_sdk_poll_replaces_stale_older_message_preview() -> crate::Result<()> {
    const MESSAGE_TIMESTAMP: u64 = 1_720_000_000_400;
    const POLL_TIMESTAMP: u64 = MESSAGE_TIMESTAMP + 1;
    const POLL_PREVIEW: &str = "Poll fallback";

    let room_id = room_id!("!room-list-poll-preview:example.org");
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let message = event_factory
        .text_msg("Stale message preview")
        .event_id(event_id!("$room-list-poll-older-message"))
        .server_ts(MESSAGE_TIMESTAMP)
        .into_raw_sync();
    let poll = event_factory
        .poll_start(
            "Poll fallback",
            "Which preview should be shown?",
            vec!["The older message"],
        )
        .event_id(event_id!("$room-list-latest-poll"))
        .server_ts(POLL_TIMESTAMP)
        .into_raw_sync();

    assert_latest_event_room_summary(
        room_id,
        vec![message, poll],
        POLL_TIMESTAMP,
        Some(POLL_PREVIEW),
    )
    .await
}

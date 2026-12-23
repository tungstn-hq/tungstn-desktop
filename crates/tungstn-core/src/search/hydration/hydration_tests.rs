use std::time::Duration;

use matrix_sdk::ruma::{event_id, room_id};
use matrix_sdk::test_utils::mocks::MatrixMockServer;
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::hydrate_search_results;
use crate::{room::Timeline, timeline::EventContent};

#[tokio::test]
async fn hydration_uses_event_cache_without_event_request() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;

    let room_id = room_id!("!cached-event-fetch:example.org");
    let event_id = event_id!("$cached-event:example.org");
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let room = server.sync_joined_room(&client, room_id).await;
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

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_timeline_event(event_factory.text_msg("cached body").event_id(event_id)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), room_cache_updates.recv())
        .await
        .expect("event cache should process the synced event")
        .expect("room event cache update channel should remain open");
    assert!(
        room_event_cache
            .find_event(event_id)
            .await
            .expect("cached event lookup should succeed")
            .is_some(),
        "the fixture must place the event in the SDK event cache"
    );

    let timeline = Timeline::from_matrix_room("cache-regression".to_owned(), room);
    let events = hydrate_search_results(&timeline, vec![event_id.to_string()]).await?;

    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0].remote_event_id.as_deref(),
        Some(event_id.as_str())
    );
    match &events[0].content {
        EventContent::Text { body, .. } => assert_eq!(body, "cached body"),
        other => panic!("expected cached text event, got {other:?}"),
    }

    let event_request_paths = server
        .received_requests()
        .await
        .expect("mock server should record requests")
        .iter()
        .filter(|request| {
            request.method.as_str() == "GET"
                && request.url.path().contains("/rooms/")
                && request.url.path().contains("/event/")
        })
        .map(|request| request.url.path().to_owned())
        .collect::<Vec<_>>();
    assert!(
        event_request_paths.is_empty(),
        "cached event lookup must not issue /rooms/.../event requests: {event_request_paths:?}"
    );

    Ok(())
}

#[tokio::test]
async fn hydration_preserves_success_order_and_skips_unresolvable_ids() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;

    let room_id = room_id!("!partial-event-fetch:example.org");
    let text_a_id = event_id!("$cached-text-a:example.org");
    let reaction_id = event_id!("$cached-reaction:example.org");
    let text_b_id = event_id!("$cached-text-b:example.org");
    let missing_id = event_id!("$missing-event:example.org");
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let room = server.sync_joined_room(&client, room_id).await;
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

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_timeline_event(event_factory.text_msg("cached body A").event_id(text_a_id))
                .add_timeline_event(
                    event_factory
                        .reaction(text_a_id, "+1")
                        .event_id(reaction_id),
                )
                .add_timeline_event(event_factory.text_msg("cached body B").event_id(text_b_id)),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), room_cache_updates.recv())
        .await
        .expect("event cache should process the synced events")
        .expect("room event cache update channel should remain open");
    for event_id in [text_a_id, reaction_id, text_b_id] {
        assert!(
            room_event_cache
                .find_event(event_id)
                .await
                .expect("cached event lookup should succeed")
                .is_some(),
            "the fixture must place {event_id} in the SDK event cache"
        );
    }
    Mock::given(method("GET"))
        .and(path_regex(format!(
            r"^/_matrix/client/v3/rooms/{room_id}/event/"
        )))
        .respond_with(ResponseTemplate::new(404).set_body_json(serde_json::json!({
            "errcode": "M_NOT_FOUND",
            "error": "Event not found",
        })))
        .expect(1)
        .mount(&server)
        .await;

    let timeline = Timeline::from_matrix_room("partial-success-regression".to_owned(), room);
    let events = hydrate_search_results(
        &timeline,
        vec![
            text_b_id.to_string(),
            "not-an-event-id".to_owned(),
            missing_id.to_string(),
            reaction_id.to_string(),
            text_a_id.to_string(),
        ],
    )
    .await?;

    let remote_ids_and_bodies = events
        .iter()
        .map(|event| {
            let EventContent::Text { body, .. } = &event.content else {
                panic!("only convertible text events should survive: {event:?}");
            };
            (
                event
                    .remote_event_id
                    .clone()
                    .expect("fetched remote event should retain its event ID"),
                body.clone(),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        remote_ids_and_bodies,
        vec![
            (text_b_id.to_string(), "cached body B".to_owned()),
            (text_a_id.to_string(), "cached body A".to_owned()),
        ]
    );

    Ok(())
}

//! Matrix SDK UI reply-detail ownership contracts.

use matrix_sdk::deserialized_responses::TimelineEvent;
use matrix_sdk::ruma::{event_id, user_id};
use matrix_sdk_test::event_factory::EventFactory;
use matrix_sdk_ui::timeline::{MsgLikeKind, TimelineDetails, TimelineItemContent};

use super::support::SdkTimelineFixture;

const BASE_TIMESTAMP: u64 = 1_730_000_000_000;

#[tokio::test]
async fn sdk_fetches_missing_reply_details_once_and_owns_the_ready_state() {
    let fixture = SdkTimelineFixture::new().await;
    let reply_event_id = event_id!("$reply:example.org");
    let target_event_id = event_id!("$reply-target:example.org");
    let target_sender = user_id!("@bob:example.org");
    let target = EventFactory::new()
        .text_msg("SDK-owned reply target")
        .sender(target_sender)
        .event_id(target_event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    fixture
        .server
        .mock_room_event()
        .match_event_id()
        .ok(TimelineEvent::from_plaintext(target.cast_unchecked()))
        .expect(1)
        .mount()
        .await;

    let reply = EventFactory::new()
        .text_msg("Reply")
        .reply_to(target_event_id)
        .sender(user_id!("@alice:example.org"))
        .event_id(reply_event_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    let item = fixture.sync_event(reply, reply_event_id).await;
    let event = item
        .as_event()
        .expect("reply fixture should produce an event item");
    let TimelineItemContent::MsgLike(reply_content) = event.content() else {
        panic!("reply fixture should remain message-like");
    };
    let details = reply_content
        .in_reply_to
        .as_ref()
        .expect("reply relation should be present");
    assert_eq!(details.event_id, target_event_id);
    assert!(matches!(details.event, TimelineDetails::Unavailable));

    fixture
        .timeline
        .fetch_details_for_event(reply_event_id)
        .await
        .expect("SDK UI should fetch reply details for the replying event");
    fixture
        .timeline
        .fetch_details_for_event(reply_event_id)
        .await
        .expect("SDK UI should treat already-ready reply details as a no-op");

    let item = fixture
        .timeline
        .item_by_event_id(reply_event_id)
        .await
        .expect("reply should remain in the SDK timeline");
    let TimelineItemContent::MsgLike(reply_content) = item.content() else {
        panic!("reply should remain message-like after detail hydration");
    };
    let details = reply_content
        .in_reply_to
        .as_ref()
        .expect("reply relation should remain present");
    let TimelineDetails::Ready(target) = &details.event else {
        panic!("SDK UI should own the hydrated reply target: {details:?}");
    };
    assert_eq!(target.sender, target_sender);
    let TimelineItemContent::MsgLike(target_content) = &target.content else {
        panic!("hydrated reply target should remain message-like");
    };
    let MsgLikeKind::Message(target_message) = &target_content.kind else {
        panic!("hydrated reply target should remain a room message");
    };
    assert_eq!(target_message.body(), "SDK-owned reply target");
}

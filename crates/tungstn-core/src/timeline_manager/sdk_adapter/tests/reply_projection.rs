//! Bridge projection of Matrix SDK UI reply-detail states.

use std::{sync::Arc, time::Duration};

use matrix_sdk::ruma::{
    EventId, event_id,
    events::room::message::{MessageType, RedactedRoomMessageEventContent},
    user_id,
};
use matrix_sdk_test::event_factory::EventFactory;
use matrix_sdk_ui::timeline::{EmbeddedEvent, TimelineDetails, TimelineItem, TimelineItemContent};
use serde_json::json;
use tokio::time::timeout;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::timeline::{EventContent, TimelineReplyDetails, TimelineReplyEventData};

use super::{
    super::{ConvertedTimelineItem, SenderProfileMap},
    support::SdkTimelineFixture,
};

const BASE_TIMESTAMP: u64 = 1_730_000_000_000;

fn sdk_reply_details(item: &TimelineItem) -> Option<&TimelineDetails<Box<EmbeddedEvent>>> {
    let TimelineItemContent::MsgLike(content) = item.as_event()?.content() else {
        return None;
    };

    content.in_reply_to.as_ref().map(|reply| &reply.event)
}

fn mapped_reply_details(
    fixture: &SdkTimelineFixture,
    item: &Arc<TimelineItem>,
    member_map: &SenderProfileMap,
) -> Option<TimelineReplyDetails> {
    let converted = fixture
        .convert_item(item, member_map)
        .expect("reply event should convert");
    let ConvertedTimelineItem::Event(event) = converted else {
        panic!("reply should convert to an event item");
    };

    event.data.reply_details
}

async fn wait_for_reply_state(
    fixture: &SdkTimelineFixture,
    event_id: &EventId,
    predicate: impl Fn(&TimelineDetails<Box<EmbeddedEvent>>) -> bool,
    description: &str,
) -> Arc<TimelineItem> {
    timeout(Duration::from_secs(5), async {
        loop {
            let items = fixture.timeline.items().await;
            if let Some(item) = items
                .iter()
                .find(|item| {
                    item.as_event()
                        .and_then(|event| event.event_id())
                        .is_some_and(|candidate| candidate == event_id)
                        && sdk_reply_details(item).is_some_and(&predicate)
                })
                .cloned()
            {
                return item;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {description}"))
}

#[tokio::test]
async fn mapper_preserves_edits_from_ready_sdk_timeline_targets() {
    let fixture = SdkTimelineFixture::new().await;
    let reply_event_id = event_id!("$local-target-reply:example.org");
    let target_event_id = event_id!("$local-reply-target:example.org");
    let target_sender = user_id!("@bob:example.org");
    let target_edit = EventFactory::new()
        .text_msg("* SDK-owned edited reply target")
        .edit(
            target_event_id,
            MessageType::text_plain("SDK-owned edited reply target").into(),
        )
        .sender(target_sender)
        .event_id(event_id!("$local-reply-target-edit:example.org"))
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    let target = EventFactory::new()
        .text_msg("SDK-owned reply target")
        .with_bundled_edit(target_edit)
        .sender(target_sender)
        .event_id(target_event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    fixture.sync_event(target, target_event_id).await;

    let reply = EventFactory::new()
        .text_msg("Reply")
        .reply_to(target_event_id)
        .sender(user_id!("@alice:example.org"))
        .event_id(reply_event_id)
        .server_ts(BASE_TIMESTAMP + 2)
        .into_raw_sync();
    fixture.sync_event(reply, reply_event_id).await;
    fixture
        .timeline
        .fetch_details_for_event(reply_event_id)
        .await
        .expect("SDK UI should resolve a reply target already in its timeline");
    let item = wait_for_reply_state(
        &fixture,
        reply_event_id,
        |details| matches!(details, TimelineDetails::Ready(_)),
        "SDK locally resolved ready reply details",
    )
    .await;
    let member_map = SenderProfileMap::from([(
        target_sender.to_string(),
        (
            "Bob".to_owned(),
            Some("mxc://example.org/bob-avatar".to_owned()),
        ),
    )]);

    assert_eq!(
        mapped_reply_details(&fixture, &item, &member_map),
        Some(TimelineReplyDetails::Ready {
            event: Box::new(TimelineReplyEventData {
                sender_id: target_sender.to_string(),
                sender_name: "Bob".to_owned(),
                sender_avatar_url: Some("mxc://example.org/bob-avatar".to_owned()),
                timestamp: BASE_TIMESTAMP,
                content: EventContent::Text {
                    body: "SDK-owned edited reply target".to_owned(),
                    formatted_body: None,
                    format: None,
                },
                is_edited: true,
                is_redacted: false,
            }),
        })
    );
}

#[tokio::test]
async fn mapper_preserves_redacted_ready_reply_targets() {
    let fixture = SdkTimelineFixture::new().await;
    let reply_event_id = event_id!("$redacted-target-reply:example.org");
    let target_event_id = event_id!("$redacted-reply-target:example.org");
    let target_sender = user_id!("@bob:example.org");
    let target = EventFactory::new()
        .redacted(target_sender, RedactedRoomMessageEventContent::new())
        .sender(target_sender)
        .event_id(target_event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/event/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(target.json()))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let reply = EventFactory::new()
        .text_msg("Reply")
        .reply_to(target_event_id)
        .sender(user_id!("@alice:example.org"))
        .event_id(reply_event_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    fixture.sync_event(reply, reply_event_id).await;
    fixture
        .timeline
        .fetch_details_for_event(reply_event_id)
        .await
        .expect("SDK UI should hydrate a redacted reply target");
    let item = wait_for_reply_state(
        &fixture,
        reply_event_id,
        |details| matches!(details, TimelineDetails::Ready(_)),
        "SDK redacted ready reply details",
    )
    .await;

    assert_eq!(
        mapped_reply_details(&fixture, &item, &SenderProfileMap::new()),
        Some(TimelineReplyDetails::Ready {
            event: Box::new(TimelineReplyEventData {
                sender_id: target_sender.to_string(),
                sender_name: target_sender.to_string(),
                sender_avatar_url: None,
                timestamp: BASE_TIMESTAMP,
                content: EventContent::Redacted,
                is_edited: false,
                is_redacted: true,
            }),
        })
    );
}

#[tokio::test]
async fn mapper_projects_pending_while_sdk_fetches_reply_details() {
    let fixture = SdkTimelineFixture::new().await;
    let reply_event_id = event_id!("$pending-reply:example.org");
    let target_event_id = event_id!("$pending-reply-target:example.org");
    let target = EventFactory::new()
        .text_msg("delayed reply target")
        .sender(user_id!("@bob:example.org"))
        .event_id(target_event_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/event/"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(250))
                .set_body_json(target.json()),
        )
        .expect(1)
        .mount(&fixture.server)
        .await;

    let reply = EventFactory::new()
        .text_msg("Reply")
        .reply_to(target_event_id)
        .sender(user_id!("@alice:example.org"))
        .event_id(reply_event_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    fixture.sync_event(reply, reply_event_id).await;

    let timeline = fixture.timeline.clone();
    let fetch_event_id = reply_event_id.to_owned();
    let fetch =
        tokio::spawn(async move { timeline.fetch_details_for_event(&fetch_event_id).await });
    let pending_item = wait_for_reply_state(
        &fixture,
        reply_event_id,
        |details| matches!(details, TimelineDetails::Pending),
        "SDK pending reply details",
    )
    .await;

    assert_eq!(
        mapped_reply_details(&fixture, &pending_item, &SenderProfileMap::new()),
        Some(TimelineReplyDetails::Pending)
    );
    fetch
        .await
        .expect("reply detail fetch task should complete")
        .expect("delayed reply detail fetch should succeed");
}

#[tokio::test]
async fn mapper_projects_sdk_reply_fetch_errors() {
    let fixture = SdkTimelineFixture::new().await;
    let reply_event_id = event_id!("$failed-reply:example.org");
    let target_event_id = event_id!("$missing-reply-target:example.org");
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/event/"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "reply target is missing"
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let reply = EventFactory::new()
        .text_msg("Reply")
        .reply_to(target_event_id)
        .sender(user_id!("@alice:example.org"))
        .event_id(reply_event_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    fixture.sync_event(reply, reply_event_id).await;
    fixture
        .timeline
        .fetch_details_for_event(reply_event_id)
        .await
        .expect("SDK UI stores reply fetch failures in TimelineDetails");

    let item = wait_for_reply_state(
        &fixture,
        reply_event_id,
        |details| matches!(details, TimelineDetails::Error(_)),
        "SDK reply fetch error",
    )
    .await;
    let Some(TimelineReplyDetails::Error { message }) =
        mapped_reply_details(&fixture, &item, &SenderProfileMap::new())
    else {
        panic!("SDK fetch error should remain explicit in the bridge projection");
    };
    assert!(
        message.contains("M_NOT_FOUND"),
        "unexpected error: {message}"
    );
    assert!(
        message.contains("reply target is missing"),
        "unexpected error: {message}"
    );
}

//! Upstream Matrix SDK UI edit-ordering regression contract.

use matrix_sdk::ruma::{
    OwnedEventId, event_id,
    events::{AnySyncTimelineEvent, room::message::MessageType},
    serde::Raw,
    user_id,
};
use matrix_sdk_test::event_factory::EventFactory;

use super::support::SdkTimelineFixture;

const BASE_TIMESTAMP: u64 = 1_730_000_000_000;

fn edit_event_id(event: &Raw<AnySyncTimelineEvent>) -> Option<OwnedEventId> {
    event.get_field("event_id").ok().flatten()
}

#[tokio::test]
#[ignore = "matrix-sdk-ui currently fails this contract; see matrix-rust-sdk#4161"]
async fn sdk_ui_should_order_remote_edits_by_matrix_event_order() {
    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let target_id = event_id!("$edited-message:example.org");
    let older_edit_id = event_id!("$older-edit:example.org");
    let bundled_edit_id = event_id!("$bundled-edit:example.org");
    let newer_edit_id = event_id!("$newer-edit:example.org");
    let marker_id = event_id!("$after-older-edit:example.org");

    let bundled_edit = EventFactory::new()
        .text_msg("* current bundled body")
        .edit(
            target_id,
            MessageType::text_plain("current bundled body").into(),
        )
        .sender(sender)
        .event_id(bundled_edit_id)
        .server_ts(BASE_TIMESTAMP + 2)
        .into_raw_sync();
    let target = EventFactory::new()
        .text_msg("original body")
        .with_bundled_edit(bundled_edit)
        .sender(sender)
        .event_id(target_id)
        .server_ts(BASE_TIMESTAMP)
        .into_raw_sync();
    fixture.sync_event(target, target_id).await;

    let older_edit = EventFactory::new()
        .text_msg("* stale context body")
        .edit(
            target_id,
            MessageType::text_plain("stale context body").into(),
        )
        .sender(sender)
        .event_id(older_edit_id)
        .server_ts(BASE_TIMESTAMP + 1)
        .into_raw_sync();
    fixture.sync_timeline_event(older_edit).await;
    let marker = EventFactory::new()
        .text_msg("sync marker")
        .sender(sender)
        .event_id(marker_id)
        .server_ts(BASE_TIMESTAMP + 4)
        .into_raw_sync();
    fixture.sync_event(marker, marker_id).await;
    let target_item = fixture
        .wait_for_event(
            |event| event.event_id().is_some_and(|id| id == target_id),
            "edited target after the older edit was processed",
        )
        .await;

    assert_eq!(
        target_item
            .as_event()
            .and_then(|event| event.content().as_message())
            .map(|message| message.body()),
        Some("current bundled body"),
        "SDK UI must retain the server-bundled latest edit",
    );

    let newer_edit = EventFactory::new()
        .text_msg("* newer live body")
        .edit(target_id, MessageType::text_plain("newer live body").into())
        .sender(sender)
        .event_id(newer_edit_id)
        .server_ts(BASE_TIMESTAMP + 3)
        .into_raw_sync();
    fixture.sync_timeline_event(newer_edit).await;
    let current_sdk_item = fixture
        .wait_for_event(
            |event| {
                event.event_id().is_some_and(|id| id == target_id)
                    && event.latest_edit_json().and_then(edit_event_id).as_deref()
                        == Some(newer_edit_id)
            },
            "newer live edit",
        )
        .await;

    assert_eq!(
        current_sdk_item
            .as_event()
            .and_then(|event| event.content().as_message())
            .map(|message| message.body()),
        Some("newer live body"),
        "a genuinely newer live edit must still supersede the bundle",
    );
}

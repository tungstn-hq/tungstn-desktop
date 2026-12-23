//! Remote and local SDK event-envelope conversion contracts.

use matrix_sdk::ruma::{
    MilliSecondsSinceUnixEpoch, UInt, event_id, events::AnySyncTimelineEvent, serde::Raw, user_id,
};
use matrix_sdk_test::event_factory::EventFactory;
use matrix_sdk_ui::timeline::EventSendState;
use serde_json::json;

use crate::timeline::{EventContent, EventStatus, LocalSendState, TimelineEventData};

use super::{
    super::{LOCAL_ECHO_STALE_ERROR_MESSAGE, LOCAL_ECHO_STALE_TIMEOUT_MS},
    support::{ITEM_ID_SCOPE, SdkTimelineFixture},
};

const REMOTE_BODY: &str = "remote envelope";
const REMOTE_TIMESTAMP: u64 = 1_720_000_000_123;
const RTC_SENDER: &str = "@alice:example.org";
const RTC_TIMESTAMP: u64 = 1_700_000_000_000;

fn scoped_item_id(item: &matrix_sdk_ui::timeline::TimelineItem) -> String {
    format!("{ITEM_ID_SCOPE}{}", item.unique_id().0)
}

struct ExpectedTextData {
    event_or_transaction_id: String,
    remote_event_id: Option<String>,
    transaction_id: Option<String>,
    is_remote: bool,
    local_send_state: Option<LocalSendState>,
    sender_id: String,
    timestamp: u64,
    body: &'static str,
    status: EventStatus,
    raw_json: Option<serde_json::Value>,
}

fn expected_text_data(
    item: &matrix_sdk_ui::timeline::TimelineItem,
    expected: ExpectedTextData,
) -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: scoped_item_id(item),
        event_or_transaction_id: expected.event_or_transaction_id,
        remote_event_id: expected.remote_event_id,
        transaction_id: expected.transaction_id,
        is_remote: expected.is_remote,
        local_send_state: expected.local_send_state,
        sender_name: expected.sender_id.clone(),
        sender_id: expected.sender_id,
        sender_avatar_url: None,
        timestamp: expected.timestamp,
        content: EventContent::Text {
            body: expected.body.to_owned(),
            formatted_body: None,
            format: None,
        },
        status: expected.status,
        is_edited: false,
        reactions: Vec::new(),
        reply_to_event_id: None,
        thread_root_event_id: None,
        thread_reply_count: None,
        latest_thread_reply: None,
        reply_details: None,
        is_redacted: false,
        mentioned_user_ids: Vec::new(),
        room_mention: false,
        raw_json: expected.raw_json,
    }
}

fn raw_timeline_event(value: &serde_json::Value) -> Raw<AnySyncTimelineEvent> {
    Raw::from_json_string(serde_json::to_string(value).expect("event JSON serializes"))
        .expect("event JSON is a raw timeline event")
}

fn expected_rtc_notification_data(
    item: &matrix_sdk_ui::timeline::TimelineItem,
    event_id: &matrix_sdk::ruma::EventId,
    raw_json: serde_json::Value,
    call_intent: Option<&str>,
    sender_ts: Option<u64>,
) -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: scoped_item_id(item),
        event_or_transaction_id: event_id.to_string(),
        remote_event_id: Some(event_id.to_string()),
        transaction_id: None,
        is_remote: true,
        local_send_state: None,
        sender_name: RTC_SENDER.to_owned(),
        sender_id: RTC_SENDER.to_owned(),
        sender_avatar_url: None,
        timestamp: RTC_TIMESTAMP,
        content: EventContent::RtcNotification {
            call_intent: call_intent.map(ToOwned::to_owned),
            declined_by_user_ids: Vec::new(),
            active_call: None,
            sender_ts,
        },
        status: EventStatus::Synced,
        is_edited: false,
        reactions: Vec::new(),
        reply_to_event_id: None,
        thread_root_event_id: None,
        thread_reply_count: None,
        latest_thread_reply: None,
        reply_details: None,
        is_redacted: false,
        mentioned_user_ids: Vec::new(),
        room_mention: false,
        raw_json: Some(raw_json),
    }
}

#[tokio::test]
async fn remote_event_conversion_preserves_the_exact_frontend_envelope() {
    let fixture = SdkTimelineFixture::new().await;
    let sender = user_id!("@alice:example.org");
    let event_id = event_id!("$remote-envelope:example.org");
    let item = fixture
        .sync_event(
            EventFactory::new()
                .text_msg(REMOTE_BODY)
                .sender(sender)
                .event_id(event_id)
                .server_ts(REMOTE_TIMESTAMP),
            event_id,
        )
        .await;

    let converted = fixture.convert_event(&item);
    assert!(!converted.is_local_echo);
    assert_eq!(converted.local_transaction_id, None);
    assert_eq!(converted.local_sent_event_id, None);
    assert_eq!(
        converted.data,
        expected_text_data(
            &item,
            ExpectedTextData {
                event_or_transaction_id: event_id.to_string(),
                remote_event_id: Some(event_id.to_string()),
                transaction_id: None,
                is_remote: true,
                local_send_state: None,
                sender_id: sender.to_string(),
                timestamp: REMOTE_TIMESTAMP,
                body: REMOTE_BODY,
                status: EventStatus::Synced,
                raw_json: Some(json!({
                    "content": {
                        "body": REMOTE_BODY,
                        "msgtype": "m.text",
                    },
                    "event_id": event_id,
                    "origin_server_ts": REMOTE_TIMESTAMP,
                    "sender": sender,
                    "type": "m.room.message",
                })),
            },
        )
    );
}

#[tokio::test]
async fn pending_local_echo_uses_transaction_identity_and_sending_state() {
    let fixture = SdkTimelineFixture::new().await;
    let item = fixture.pending_text("pending envelope").await;
    let sdk_event = item.as_event().expect("pending item is an event");
    let transaction_id = sdk_event
        .transaction_id()
        .expect("pending item has a transaction ID")
        .to_string();
    let created_at: u64 = sdk_event
        .local_created_at()
        .expect("pending item has a creation time")
        .0
        .into();

    let converted = fixture.convert_event(&item);
    assert!(converted.is_local_echo);
    assert_eq!(
        converted.local_transaction_id.as_deref(),
        Some(transaction_id.as_str())
    );
    assert_eq!(converted.local_sent_event_id, None);
    assert_eq!(
        converted.data,
        expected_text_data(
            &item,
            ExpectedTextData {
                event_or_transaction_id: format!("$local:{transaction_id}"),
                remote_event_id: None,
                transaction_id: Some(transaction_id),
                is_remote: false,
                local_send_state: Some(LocalSendState::Sending),
                sender_id: fixture.own_user_id.clone(),
                timestamp: created_at,
                body: "pending envelope",
                status: EventStatus::Sending,
                raw_json: None,
            },
        )
    );
}

#[tokio::test]
async fn sent_local_echo_switches_to_event_identity_but_retains_transaction_identity() {
    let fixture = SdkTimelineFixture::new().await;
    let sent_event_id = event_id!("$sent-local:example.org");
    let item = fixture.sent_text("sent envelope", sent_event_id).await;
    let sdk_event = item.as_event().expect("sent item is an event");
    let transaction_id = sdk_event
        .transaction_id()
        .expect("sent local item retains its transaction ID")
        .to_string();
    let created_at: u64 = sdk_event
        .local_created_at()
        .expect("sent local item has a creation time")
        .0
        .into();

    let converted = fixture.convert_event(&item);
    assert!(converted.is_local_echo);
    assert_eq!(
        converted.local_transaction_id.as_deref(),
        Some(transaction_id.as_str())
    );
    assert_eq!(
        converted.local_sent_event_id.as_deref(),
        Some(sent_event_id.as_str())
    );
    assert_eq!(
        converted.data,
        expected_text_data(
            &item,
            ExpectedTextData {
                event_or_transaction_id: sent_event_id.to_string(),
                remote_event_id: Some(sent_event_id.to_string()),
                transaction_id: Some(transaction_id),
                is_remote: false,
                local_send_state: Some(LocalSendState::Sent {
                    event_id: sent_event_id.to_string(),
                }),
                sender_id: fixture.own_user_id.clone(),
                timestamp: created_at,
                body: "sent envelope",
                status: EventStatus::Sent,
                raw_json: None,
            },
        )
    );
}

#[tokio::test]
async fn failed_local_echo_copies_the_sdk_error_into_both_error_surfaces() {
    let fixture = SdkTimelineFixture::new().await;
    let item = fixture.failed_text("failed envelope").await;
    let sdk_event = item.as_event().expect("failed item is an event");
    let transaction_id = sdk_event
        .transaction_id()
        .expect("failed item has a transaction ID")
        .to_string();
    let created_at: u64 = sdk_event
        .local_created_at()
        .expect("failed item has a creation time")
        .0
        .into();
    let Some(EventSendState::SendingFailed { error, .. }) = sdk_event.send_state() else {
        panic!("failed item exposes the SDK send error");
    };
    let error = error.to_string();

    let converted = fixture.convert_event(&item);
    assert!(converted.is_local_echo);
    assert_eq!(
        converted.data,
        expected_text_data(
            &item,
            ExpectedTextData {
                event_or_transaction_id: format!("$local:{transaction_id}"),
                remote_event_id: None,
                transaction_id: Some(transaction_id.clone()),
                is_remote: false,
                local_send_state: Some(LocalSendState::Error {
                    message: error.clone(),
                    is_recoverable: false,
                    failure: Some(super::super::super::send_failure::descriptor_for_reason(
                        crate::timeline::LocalSendFailureReason::Generic,
                        false,
                    )),
                }),
                sender_id: fixture.own_user_id.clone(),
                timestamp: created_at,
                body: "failed envelope",
                status: EventStatus::Error { message: error },
                raw_json: None,
            },
        )
    );
    assert_eq!(
        converted.local_transaction_id.as_deref(),
        Some(transaction_id.as_str())
    );
    assert_eq!(converted.local_sent_event_id, None);
}

#[tokio::test]
async fn restored_stale_local_echo_maps_to_the_fixed_timeout_error() {
    let now_ms: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
    let stale_ms = now_ms.saturating_sub(LOCAL_ECHO_STALE_TIMEOUT_MS.saturating_add(1_000));
    let stale_at =
        MilliSecondsSinceUnixEpoch(UInt::try_from(stale_ms).expect("timestamp fits UInt"));
    let (fixture, transaction_id) =
        SdkTimelineFixture::with_restored_pending_text("stale envelope", stale_at).await;
    let item = fixture.restored_pending_text("stale envelope").await;

    let converted = fixture.convert_event(&item);
    assert!(converted.is_local_echo);
    assert_eq!(
        converted.data,
        expected_text_data(
            &item,
            ExpectedTextData {
                event_or_transaction_id: format!("$local:{transaction_id}"),
                remote_event_id: None,
                transaction_id: Some(transaction_id.to_string()),
                is_remote: false,
                local_send_state: Some(LocalSendState::Error {
                    message: LOCAL_ECHO_STALE_ERROR_MESSAGE.to_owned(),
                    is_recoverable: false,
                    failure: Some(super::super::super::send_failure::describe_stale_local_echo()),
                }),
                sender_id: fixture.own_user_id.clone(),
                timestamp: stale_ms,
                body: "stale envelope",
                status: EventStatus::Error {
                    message: LOCAL_ECHO_STALE_ERROR_MESSAGE.to_owned(),
                },
                raw_json: None,
            },
        )
    );
    assert_eq!(
        converted.local_transaction_id.as_deref(),
        Some(transaction_id.as_str())
    );
    assert_eq!(converted.local_sent_event_id, None);
}

#[tokio::test]
async fn non_empty_call_member_state_events_remain_hidden() {
    let fixture = SdkTimelineFixture::new().await;
    let event_id = event_id!("$call-member:example.org");
    let raw_json = json!({
        "content": {
            "application": "m.call",
            "call_id": "",
            "created_ts": RTC_TIMESTAMP,
            "device_id": "DEVICE",
            "expires": 120_000,
            "m.call.intent": "video",
            "membershipID": "member-1",
            "scope": "m.room"
        },
        "event_id": event_id,
        "origin_server_ts": RTC_TIMESTAMP,
        "sender": RTC_SENDER,
        "state_key": "@alice:example.org_DEVICE",
        "type": "org.matrix.msc3401.call.member"
    });
    let item = fixture
        .sync_event(raw_timeline_event(&raw_json), event_id)
        .await;
    let member_map = Default::default();

    assert!(fixture.convert_item(&item, &member_map).is_none());
}

#[tokio::test]
async fn rtc_notification_extracts_sender_ts_from_raw_json() {
    let fixture = SdkTimelineFixture::new().await;
    let event_id = event_id!("$rtc-notification:example.org");
    let sender_ts = RTC_TIMESTAMP - 250;
    let raw_json = json!({
        "content": {
            "lifetime": 30_000,
            "m.call.intent": "audio",
            "m.mentions": {
                "user_ids": []
            },
            "notification_type": "ring",
            "sender_ts": sender_ts
        },
        "event_id": event_id,
        "origin_server_ts": RTC_TIMESTAMP,
        "sender": RTC_SENDER,
        "type": "org.matrix.msc4075.rtc.notification"
    });
    let item = fixture
        .sync_event(raw_timeline_event(&raw_json), event_id)
        .await;

    let converted = fixture.convert_event(&item);
    assert_eq!(
        converted.data,
        expected_rtc_notification_data(&item, event_id, raw_json, Some("audio"), Some(sender_ts))
    );
}

#[tokio::test]
async fn empty_call_member_state_remains_hidden() {
    let fixture = SdkTimelineFixture::new().await;
    let event_id = event_id!("$empty-call-member:example.org");
    let raw_json = json!({
        "content": {},
        "event_id": event_id,
        "origin_server_ts": RTC_TIMESTAMP,
        "sender": RTC_SENDER,
        "state_key": "@alice:example.org_DEVICE",
        "type": "org.matrix.msc3401.call.member"
    });
    let item = fixture
        .sync_event(raw_timeline_event(&raw_json), event_id)
        .await;
    let member_map = Default::default();

    assert!(fixture.convert_item(&item, &member_map).is_none());
}

#[tokio::test]
async fn thread_reply_projects_its_root_separately_from_the_fallback() {
    let fixture = SdkTimelineFixture::new().await;
    let root = event_id!("$root");
    let fallback = event_id!("$previous");
    let id = event_id!("$reply");
    let item = fixture
        .sync_event(
            EventFactory::new()
                .sender(user_id!("@bob:example.org"))
                .text_msg("fixture")
                .event_id(id)
                .in_thread(root, fallback)
                .into_raw_sync(),
            id,
        )
        .await;
    let projected = serde_json::to_value(fixture.convert_event(&item).data)
        .expect("serialize projected thread relation");
    assert_eq!(projected["thread_root_event_id"], root.as_str());
}

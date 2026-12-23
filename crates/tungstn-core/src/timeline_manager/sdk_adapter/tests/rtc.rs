//! MatrixRTC notification content contracts.

use matrix_sdk::ruma::{
    event_id,
    events::{AnySyncTimelineEvent, rtc::notification::CallIntent},
    owned_user_id,
    serde::Raw,
};
use matrix_sdk_ui::timeline::TimelineItemContent;
use serde_json::json;

use crate::timeline::{EventContent, RtcActiveCallInfo};

use super::{super::convert_sdk_content, support::SdkTimelineFixture};

#[test]
fn rtc_notification_preserves_intent_declines_and_empty_relation_metadata() {
    let converted = convert_sdk_content(
        &TimelineItemContent::RtcNotification {
            call_intent: Some(CallIntent::Video),
            declined_by: vec![owned_user_id!("@bob:example.org")],
            active_call_info: None,
        },
        "@me:example.org",
        "@alice:example.org",
        "Alice",
    );

    assert_eq!(
        converted.content,
        EventContent::RtcNotification {
            call_intent: Some("video".to_owned()),
            declined_by_user_ids: vec!["@bob:example.org".to_owned()],
            active_call: None,
            sender_ts: None,
        }
    );
    assert!(!converted.is_redacted);
    assert_eq!(converted.reply_to_event_id, None);
    assert!(!converted.is_edited);
    assert!(converted.mentioned_user_ids.is_empty());
    assert!(!converted.room_mention);
}

#[tokio::test]
async fn rtc_notification_projects_active_call_info_from_room_membership() {
    let fixture = SdkTimelineFixture::new().await;
    let member_event_id = event_id!("$active-member:example.org");
    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock after epoch")
        .as_millis() as u64;
    let member_json = json!({
        "content": {
            "application": "m.call",
            "call_id": "",
            "created_ts": now_ts,
            "device_id": "DEVICE",
            "expires": 14_400_000u64,
            "foci_preferred": [{
                "livekit_alias": "!sdk-adapter:example.org",
                "livekit_service_url": "https://livekit.example.org/jwt",
                "type": "livekit"
            }],
            "focus_active": {
                "focus_selection": "multi_sfu",
                "type": "livekit"
            },
            "m.call.intent": "audio",
            "membershipID": "@alice:example.org:DEVICE",
            "scope": "m.room"
        },
        "event_id": member_event_id,
        "origin_server_ts": now_ts,
        "sender": "@alice:example.org",
        "state_key": "_@alice:example.org_DEVICE_m.call",
        "type": "org.matrix.msc3401.call.member"
    });
    let member_raw =
        Raw::<AnySyncTimelineEvent>::from_json_string(member_json.to_string()).expect("member raw");
    let member_item = fixture.sync_event(member_raw, member_event_id).await;
    assert!(
        fixture
            .convert_item(&member_item, &Default::default())
            .is_none()
    );

    let notif_event_id = event_id!("$active-notif:example.org");
    let sender_ts = now_ts.saturating_sub(150);
    let notif_json = json!({
        "content": {
            "lifetime": 30_000,
            "m.mentions": {
                "user_ids": []
            },
            "notification_type": "ring",
            "sender_ts": sender_ts
        },
        "event_id": notif_event_id,
        "origin_server_ts": now_ts,
        "sender": "@alice:example.org",
        "type": "org.matrix.msc4075.rtc.notification"
    });
    let notif_raw =
        Raw::<AnySyncTimelineEvent>::from_json_string(notif_json.to_string()).expect("notif raw");
    let _ = fixture.sync_event(notif_raw, notif_event_id).await;

    // Wait briefly for `rtc_membership_update_task` inside matrix-sdk-ui to
    // attach `ActiveCallInfo` onto the latest `RtcNotification` item.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
    let converted = loop {
        let items = fixture.timeline.items().await;
        if let Some(item) = items
            .iter()
            .find(|item| item.as_event().and_then(|e| e.event_id()) == Some(notif_event_id))
        {
            let converted = fixture.convert_event(item);
            if matches!(
                converted.data.content,
                EventContent::RtcNotification {
                    active_call: Some(_),
                    ..
                }
            ) || tokio::time::Instant::now() >= deadline
            {
                break converted;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };

    assert_eq!(
        converted.data.content,
        EventContent::RtcNotification {
            call_intent: None,
            declined_by_user_ids: Vec::new(),
            active_call: Some(RtcActiveCallInfo {
                active_member_count: 1,
                call_intent: Some("audio".to_owned()),
                is_joined: false,
                call_started_ts: Some(now_ts),
            }),
            sender_ts: Some(sender_ts),
        }
    );
}

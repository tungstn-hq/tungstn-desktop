//! Remote transaction-identity adaptation contracts.

use matrix_sdk::ruma::{EventId, event_id, events::AnySyncTimelineEvent, serde::Raw};
use serde_json::{Value, json};

use super::support::SdkTimelineFixture;

const SENDER: &str = "@alice:example.org";
const TIMESTAMP: u64 = 1_720_000_000_123;

fn raw_timeline_event(value: &Value) -> Raw<AnySyncTimelineEvent> {
    Raw::from_json_string(serde_json::to_string(value).expect("event JSON serializes"))
        .expect("event JSON is a raw timeline event")
}

fn remote_text_event(event_id: &EventId, body: &str, unsigned: Option<Value>) -> Value {
    let mut event = json!({
        "content": {
            "body": body,
            "msgtype": "m.text",
        },
        "event_id": event_id,
        "origin_server_ts": TIMESTAMP,
        "sender": SENDER,
        "type": "m.room.message",
    });
    if let Some(unsigned) = unsigned {
        event
            .as_object_mut()
            .expect("event fixture is an object")
            .insert("unsigned".to_owned(), unsigned);
    }
    event
}

#[tokio::test]
async fn remote_unsigned_transaction_id_is_projected_onto_wire_event() {
    let fixture = SdkTimelineFixture::new().await;
    let event_id = event_id!("$remote-transaction-id:example.org");
    let raw_json = remote_text_event(
        event_id,
        "remote transaction identity",
        Some(json!({ "transaction_id": "remote-txn" })),
    );

    let item = fixture
        .sync_event(raw_timeline_event(&raw_json), event_id)
        .await;
    let converted = fixture.convert_event(&item);

    assert_eq!(
        converted.remote_transaction_id.as_deref(),
        Some("remote-txn")
    );
    assert_eq!(
        converted.data.remote_transaction_id.as_deref(),
        Some("remote-txn")
    );
    assert!(!converted.data.is_replacement);
    assert_eq!(converted.data.rtc_raw_type, None);
    let wire = serde_json::to_value(&converted.data).expect("wire JSON serializes");
    assert!(wire.get("raw_json").is_none());
    assert_eq!(wire["remote_transaction_id"], json!("remote-txn"));
}

#[tokio::test]
async fn absent_and_malformed_remote_transaction_ids_are_not_extracted() {
    let fixture = SdkTimelineFixture::new().await;
    let absent_event_id = event_id!("$absent-remote-transaction-id:example.org");
    let absent_raw_json = remote_text_event(absent_event_id, "absent identity", None);
    let absent_item = fixture
        .sync_event(raw_timeline_event(&absent_raw_json), absent_event_id)
        .await;
    let absent = fixture.convert_event(&absent_item);

    assert_eq!(absent.remote_transaction_id, None);
    assert_eq!(absent.data.remote_transaction_id, None);

    let malformed_event_id = event_id!("$malformed-remote-transaction-id:example.org");
    let malformed_raw_json = remote_text_event(
        malformed_event_id,
        "malformed identity",
        Some(json!({ "transaction_id": null })),
    );
    let malformed_item = fixture
        .sync_event(raw_timeline_event(&malformed_raw_json), malformed_event_id)
        .await;
    let malformed = fixture.convert_event(&malformed_item);

    assert_eq!(malformed.remote_transaction_id, None);
    assert_eq!(malformed.data.remote_transaction_id, None);
}

#[test]
fn raw_event_projection_extracts_replacement_and_rtc_fields_tolerating_malformed_siblings() {
    let replacement_json = json!({
        "type": "m.room.message",
        "unsigned": { "transaction_id": "txn-replace" },
        "content": {
            "msgtype": "m.text",
            "body": "* edited",
            "m.relates_to": {
                "rel_type": "m.replace",
                "event_id": "$original:example.org"
            }
        }
    })
    .to_string();
    let projected =
        crate::timeline::extract_raw_event_projection(&replacement_json, false, false);
    assert_eq!(
        projected.remote_transaction_id.as_deref(),
        Some("txn-replace")
    );
    assert!(projected.is_replacement);
    assert_eq!(projected.rtc_raw_type, None);
    assert_eq!(projected.rtc_sender_ts, None);

    let rtc_json = json!({
        "type": "org.matrix.msc4075.rtc.notification",
        "unsigned": { "transaction_id": 12345 },
        "content": {
            "sender_ts": 1_720_000_000_000_u64,
            "m.relates_to": "not-an-object"
        }
    })
    .to_string();
    let rtc_projected = crate::timeline::extract_raw_event_projection(&rtc_json, false, true);
    assert_eq!(rtc_projected.remote_transaction_id, None);
    assert!(!rtc_projected.is_replacement);
    assert_eq!(
        rtc_projected.rtc_raw_type.as_deref(),
        Some("org.matrix.msc4075.rtc.notification")
    );
    assert_eq!(rtc_projected.rtc_sender_ts, Some(1_720_000_000_000_u64));
}

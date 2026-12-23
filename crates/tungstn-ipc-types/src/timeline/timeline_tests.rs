use serde_json::json;

use super::{
    EventContent, LocalSendFailureAction, LocalSendFailureDescriptor, LocalSendFailureReason,
    LocalSendFailureResolutionResult, LocalSendFailureScope, LocalSendState, TimelineEventData,
    TimelineReplyDetails, TimelineReplyEventData,
};
use crate::verification::VerificationFlowRef;

#[test]
fn legacy_timeline_events_default_missing_reply_details_to_none() {
    let event: TimelineEventData = serde_json::from_value(json!({
        "timeline_item_id": "item", "event_or_transaction_id": "$event:example.org",
        "remote_event_id": "$event:example.org", "transaction_id": null,
        "is_remote": true, "local_send_state": null,
        "sender_id": "@alice:example.org", "sender_name": "Alice",
        "sender_avatar_url": null, "timestamp": 1,
        "content": { "type": "Text", "body": "hello", "formatted_body": null, "format": null },
        "status": "Synced", "is_edited": false, "reactions": [],
        "reply_to_event_id": null, "is_redacted": false,
        "mentioned_user_ids": [], "room_mention": false, "raw_json": null
    }))
    .expect("legacy timeline event deserializes");

    assert_eq!(event.reply_details, None);
}

#[test]
fn reply_details_use_the_explicit_state_discriminant() {
    assert_eq!(
        serde_json::to_value(TimelineReplyDetails::Unavailable)
            .expect("unavailable reply details serialize"),
        json!({ "state": "Unavailable" })
    );
    assert_eq!(
        serde_json::to_value(TimelineReplyDetails::Pending)
            .expect("pending reply details serialize"),
        json!({ "state": "Pending" })
    );
    assert_eq!(
        serde_json::to_value(TimelineReplyDetails::Error {
            message: "missing".to_owned(),
        })
        .expect("reply detail errors serialize"),
        json!({ "state": "Error", "message": "missing" })
    );
    assert_eq!(
        serde_json::to_value(TimelineReplyDetails::Ready {
            event: Box::new(TimelineReplyEventData {
                sender_id: "@alice:example.org".to_owned(),
                sender_name: "Alice".to_owned(),
                sender_avatar_url: Some("mxc://example.org/alice".to_owned()),
                timestamp: 1_730_000_000_000,
                content: EventContent::Text {
                    body: "reply target".to_owned(),
                    formatted_body: None,
                    format: None,
                },
                is_edited: true,
                is_redacted: false,
            }),
        })
        .expect("ready reply details serialize"),
        json!({
            "state": "Ready",
            "event": {
                "sender_id": "@alice:example.org",
                "sender_name": "Alice",
                "sender_avatar_url": "mxc://example.org/alice",
                "timestamp": 1_730_000_000_000_u64,
                "content": {
                    "type": "Text",
                    "body": "reply target",
                    "formatted_body": null,
                    "format": null
                },
                "is_edited": true,
                "is_redacted": false
            }
        })
    );
}

#[test]
fn legacy_local_send_errors_default_new_remediation_fields() {
    let state: LocalSendState = serde_json::from_value(json!({
        "Error": { "message": "offline" }
    }))
    .expect("legacy local send error deserializes");

    assert_eq!(
        state,
        LocalSendState::Error {
            message: "offline".to_owned(),
            is_recoverable: false,
            failure: None,
        }
    );
}

#[test]
fn failure_descriptor_uses_stable_tagged_codes() {
    let state = LocalSendState::Error {
        message: "identity changed".to_owned(),
        is_recoverable: false,
        failure: Some(LocalSendFailureDescriptor {
            contract_version: 1,
            reason: LocalSendFailureReason::IdentityViolations {
                user_ids: vec!["@alice:example.org".to_owned()],
            },
            available_actions: vec![
                LocalSendFailureAction::VerifyUsers,
                LocalSendFailureAction::WithdrawVerificationAndResend,
                LocalSendFailureAction::Discard,
            ],
            failure_revision: "revision".to_owned(),
            incident_key: Some("incident".to_owned()),
        }),
    };

    assert_eq!(
        serde_json::to_value(state).expect("failure descriptor serializes"),
        json!({
            "Error": {
                "message": "identity changed",
                "is_recoverable": false,
                "failure": {
                    "contract_version": 1,
                    "reason": {
                        "code": "identity_violations",
                        "user_ids": ["@alice:example.org"]
                    },
                    "available_actions": [
                        "verify_users",
                        "withdraw_verification_and_resend",
                        "discard"
                    ],
                    "failure_revision": "revision",
                    "incident_key": "incident"
                }
            }
        })
    );
}

#[test]
fn unknown_reason_is_round_trip_safe_for_an_unsupported_contract_version() {
    let descriptor = LocalSendFailureDescriptor {
        contract_version: u16::MAX,
        reason: LocalSendFailureReason::Unknown,
        available_actions: vec![
            LocalSendFailureAction::Retry,
            LocalSendFailureAction::Discard,
        ],
        failure_revision: "future-revision".to_owned(),
        incident_key: None,
    };

    let value = serde_json::to_value(&descriptor).expect("unknown descriptor serializes");
    let decoded: LocalSendFailureDescriptor =
        serde_json::from_value(value).expect("unknown descriptor deserializes");

    assert_eq!(decoded, descriptor);
}

#[test]
fn remediation_scope_and_verification_result_use_stable_wire_tags() {
    let setup = LocalSendFailureResolutionResult::DeviceSetupRequired;
    let value = serde_json::to_value(&setup).expect("setup result serializes");
    assert_eq!(value, json!({ "type": "device_setup_required" }));
    assert_eq!(
        serde_json::from_value::<LocalSendFailureResolutionResult>(value)
            .expect("setup result deserializes"),
        setup
    );
    assert_eq!(
        serde_json::to_value(LocalSendFailureScope::MatchingRoomIncident)
            .expect("scope serializes"),
        json!("matching_room_incident")
    );
    assert_eq!(
        serde_json::to_value(LocalSendFailureResolutionResult::VerificationStarted {
            flow: VerificationFlowRef {
                other_user_id: "@alice:example.org".to_owned(),
                flow_id: "$verification".to_owned(),
            },
        })
        .expect("resolution serializes"),
        json!({
            "type": "verification_started",
            "flow": {
                "other_user_id": "@alice:example.org",
                "flow_id": "$verification",
            },
        })
    );
}

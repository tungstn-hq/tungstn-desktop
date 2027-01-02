use serde_json::json;

use super::{
    EventContent, LocalSendFailureAction, LocalSendFailureDescriptor, LocalSendFailureReason,
    LocalSendFailureResolutionResult, LocalSendFailureScope, LocalSendState,
    SetWarmingContextResult, TimelineEventData, TimelineReplyDetails, TimelineReplyEventData,
    WarmRoomIntentKind, WarmRoomIntentResult, WarmingCandidate, WarmingCandidateKind,
};
use crate::verification::VerificationFlowRef;

#[test]
fn set_warming_context_dtos_serialize_and_deserialize_wire_contracts() {
    assert_eq!(
        serde_json::to_value(WarmingCandidateKind::Text).expect("serialize text"),
        json!("text")
    );
    assert_eq!(
        serde_json::to_value(WarmingCandidateKind::Voice).expect("serialize voice"),
        json!("voice")
    );
    assert_eq!(
        serde_json::from_value::<WarmingCandidateKind>(json!("text")).expect("deserialize text"),
        WarmingCandidateKind::Text
    );
    assert_eq!(
        serde_json::from_value::<WarmingCandidateKind>(json!("voice")).expect("deserialize voice"),
        WarmingCandidateKind::Voice
    );
    assert!(serde_json::from_value::<WarmingCandidateKind>(json!("space")).is_err());

    let candidate = WarmingCandidate {
        room_id: "!general:example.org".to_owned(),
        kind: WarmingCandidateKind::Text,
        score: 220.5,
        member_count: 42,
        last_event_ts: Some(1_700_000_000_000),
    };
    assert_eq!(
        serde_json::to_value(&candidate).expect("serialize candidate"),
        json!({
            "roomId": "!general:example.org",
            "kind": "text",
            "score": 220.5,
            "memberCount": 42,
            "lastEventTs": 1_700_000_000_000_u64
        })
    );
    let roundtrip_candidate: WarmingCandidate = serde_json::from_value(json!({
        "roomId": "!voice:example.org",
        "kind": "voice",
        "score": -200,
        "memberCount": 5,
        "lastEventTs": null
    }))
    .expect("deserialize candidate with integer score and null lastEventTs");
    assert_eq!(roundtrip_candidate.kind, WarmingCandidateKind::Voice);
    assert_eq!(roundtrip_candidate.score, -200.0);
    assert_eq!(roundtrip_candidate.last_event_ts, None);

    assert!(
        serde_json::from_value::<WarmingCandidate>(json!({
            "roomId": "!general:example.org",
            "kind": "text",
            "score": 100,
            "memberCount": 5,
            "lastEventTs": null,
            "unexpectedField": true
        }))
        .is_err(),
        "WarmingCandidate must reject unknown JSON fields"
    );

    let skipped = SetWarmingContextResult::skipped();
    assert!(!skipped.accepted);
    assert!(skipped.sender_avatar_urls.is_empty());
    assert_eq!(
        serde_json::to_value(&skipped).expect("serialize skipped"),
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );

    let accepted = SetWarmingContextResult {
        accepted: true,
        sender_avatar_urls: vec!["mxc://example.org/alice".to_owned()],
    };
    let roundtrip_result: SetWarmingContextResult =
        serde_json::from_value(serde_json::to_value(&accepted).expect("serialize accepted"))
            .expect("deserialize accepted");
    assert_eq!(roundtrip_result, accepted);
}

#[test]
fn warm_room_intent_dtos_serialize_and_deserialize_wire_contracts() {
    assert_eq!(
        serde_json::to_value(WarmRoomIntentKind::Hover).expect("serialize hover"),
        json!("hover")
    );
    assert_eq!(
        serde_json::to_value(WarmRoomIntentKind::Press).expect("serialize press"),
        json!("press")
    );
    assert_eq!(
        serde_json::from_value::<WarmRoomIntentKind>(json!("hover")).expect("deserialize hover"),
        WarmRoomIntentKind::Hover
    );
    assert_eq!(
        serde_json::from_value::<WarmRoomIntentKind>(json!("press")).expect("deserialize press"),
        WarmRoomIntentKind::Press
    );
    assert!(serde_json::from_value::<WarmRoomIntentKind>(json!("focus")).is_err());

    let skipped = WarmRoomIntentResult::skipped();
    assert!(!skipped.warmed);
    assert!(skipped.sender_avatar_urls.is_empty());
    assert_eq!(
        serde_json::to_value(&skipped).expect("serialize skipped"),
        json!({ "warmed": false, "sender_avatar_urls": [] })
    );

    let warmed = WarmRoomIntentResult {
        warmed: true,
        sender_avatar_urls: vec!["mxc://example.org/alice".to_owned()],
    };
    let roundtrip: WarmRoomIntentResult =
        serde_json::from_value(serde_json::to_value(&warmed).expect("serialize warmed"))
            .expect("deserialize warmed");
    assert_eq!(roundtrip, warmed);
}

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
        "mentioned_user_ids": [], "room_mention": false
    }))
    .expect("legacy timeline event deserializes");

    assert_eq!(event.reply_details, None);
    assert_eq!(event.remote_transaction_id, None);
    assert!(!event.is_replacement);
    assert_eq!(event.rtc_raw_type, None);

    let serialized = serde_json::to_value(&event).expect("timeline event serializes");
    let object = serialized.as_object().expect("timeline event object");
    assert!(!object.contains_key("raw_json"));
    assert!(!object.contains_key("remote_transaction_id"));
    assert!(!object.contains_key("is_replacement"));
    assert!(!object.contains_key("rtc_raw_type"));
}

#[test]
fn timeline_event_serializes_projected_wire_fields_only_when_populated() {
    let mut event: TimelineEventData = serde_json::from_value(json!({
        "timeline_item_id": "item", "event_or_transaction_id": "$event:example.org",
        "remote_event_id": "$event:example.org", "transaction_id": null,
        "is_remote": true, "local_send_state": null,
        "sender_id": "@alice:example.org", "sender_name": "Alice",
        "sender_avatar_url": null, "timestamp": 1,
        "content": { "type": "Text", "body": "hello", "formatted_body": null, "format": null },
        "status": "Synced", "is_edited": false, "reactions": [],
        "reply_to_event_id": null, "is_redacted": false,
        "mentioned_user_ids": [], "room_mention": false
    }))
    .expect("timeline event deserializes");
    event.remote_transaction_id = Some("txn-remote-1".to_owned());
    event.is_replacement = true;
    event.rtc_raw_type = Some("org.matrix.msc4075.rtc.notification".to_owned());

    let serialized = serde_json::to_value(&event).expect("timeline event serializes");
    let object = serialized.as_object().expect("timeline event object");
    assert!(!object.contains_key("raw_json"));
    assert_eq!(
        object.get("remote_transaction_id"),
        Some(&json!("txn-remote-1"))
    );
    assert_eq!(object.get("is_replacement"), Some(&json!(true)));
    assert_eq!(
        object.get("rtc_raw_type"),
        Some(&json!("org.matrix.msc4075.rtc.notification"))
    );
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

#[test]
fn fully_read_marker_mode_uses_stable_snake_case_wire_values() {
    use super::FullyReadMarkerMode;

    assert_eq!(
        FullyReadMarkerMode::default(),
        FullyReadMarkerMode::AdvanceOnly
    );
    for (mode, wire) in [
        (FullyReadMarkerMode::AdvanceOnly, json!("advance_only")),
        (
            FullyReadMarkerMode::ExplicitReposition,
            json!("explicit_reposition"),
        ),
    ] {
        assert_eq!(
            serde_json::to_value(mode).expect("serialize FullyReadMarkerMode"),
            wire
        );
        assert_eq!(
            serde_json::from_value::<FullyReadMarkerMode>(wire)
                .expect("deserialize FullyReadMarkerMode"),
            mode
        );
    }
}

#[test]
fn timeline_subscription_serializes_authoritative_read_state() {
    use std::collections::HashMap;

    use super::{
        TimelineEventReadReceipts, TimelineReadReceiptEntry, TimelineSubscription, TimelineView,
    };

    let sub = TimelineSubscription {
        view: TimelineView::new("client-a", "!room:example.org"),
        generation: 3,
        subscription_id: "sub-1".to_owned(),
        initial_items: vec![],
        initial_events: None,
        hit_start: false,
        fully_read_event_id: Some("$marker:example.org".to_owned()),
        is_marked_unread: true,
        read_receipts: HashMap::new(),
    };

    assert_eq!(
        serde_json::to_value(sub).expect("serialize TimelineSubscription"),
        json!({
            "view": {
                "clientId": "client-a",
                "roomId": "!room:example.org",
                "scope": { "kind": "room" }
            },
            "generation": 3,
            "subscriptionId": "sub-1",
            "initialItems": [],
            "hitStart": false,
            "fullyReadEventId": "$marker:example.org",
            "isMarkedUnread": true
        })
    );

    let mut read_receipts = HashMap::new();
    read_receipts.insert(
        "$event:example.org".to_owned(),
        TimelineEventReadReceipts {
            readers: vec![TimelineReadReceiptEntry {
                user_id: "@bob:example.org".to_owned(),
                display_name: Some("Bob".to_owned()),
                avatar_url: None,
                timestamp_ms: Some(1_730_000_000_000),
            }],
            total_count: 1,
        },
    );
    let sub_with_receipts = TimelineSubscription {
        view: TimelineView::new("client-a", "!room:example.org"),
        generation: 4,
        subscription_id: "sub-2".to_owned(),
        initial_items: vec![],
        initial_events: None,
        hit_start: true,
        fully_read_event_id: None,
        is_marked_unread: false,
        read_receipts,
    };
    assert_eq!(
        serde_json::to_value(sub_with_receipts).expect("serialize TimelineSubscription"),
        json!({
            "view": {
                "clientId": "client-a",
                "roomId": "!room:example.org",
                "scope": { "kind": "room" }
            },
            "generation": 4,
            "subscriptionId": "sub-2",
            "initialItems": [],
            "hitStart": true,
            "fullyReadEventId": null,
            "isMarkedUnread": false,
            "readReceipts": {
                "$event:example.org": {
                    "readers": [{
                        "userId": "@bob:example.org",
                        "displayName": "Bob",
                        "timestampMs": 1_730_000_000_000_u64
                    }],
                    "totalCount": 1
                }
            }
        })
    );
}

#[test]
fn timeline_read_receipt_wire_types_use_stable_camel_case_contract() {
    use super::{
        TimelineEventReadReceipts, TimelineEventReadReceiptsPage, TimelineReadReceiptDelta,
        TimelineReadReceiptEntry,
    };

    let minimal_entry = TimelineReadReceiptEntry {
        user_id: "@carol:example.org".to_owned(),
        display_name: None,
        avatar_url: None,
        timestamp_ms: None,
    };
    assert_eq!(
        serde_json::to_value(&minimal_entry).expect("serialize minimal entry"),
        json!({ "userId": "@carol:example.org" })
    );
    assert_eq!(
        serde_json::from_value::<TimelineReadReceiptEntry>(json!({
            "userId": "@carol:example.org"
        }))
        .expect("deserialize minimal entry"),
        minimal_entry
    );

    let cleared_delta = TimelineReadReceiptDelta {
        event_id: "$old:example.org".to_owned(),
        receipts: None,
    };
    assert_eq!(
        serde_json::to_value(&cleared_delta).expect("serialize cleared delta"),
        json!({ "eventId": "$old:example.org", "receipts": null })
    );

    let page = TimelineEventReadReceiptsPage {
        readers: vec![TimelineReadReceiptEntry {
            user_id: "@alice:example.org".to_owned(),
            display_name: Some("Alice".to_owned()),
            avatar_url: Some("mxc://example.org/alice".to_owned()),
            timestamp_ms: Some(42),
        }],
        total_count: 12,
        has_more: true,
    };
    assert_eq!(
        serde_json::to_value(&page).expect("serialize receipts page"),
        json!({
            "readers": [{
                "userId": "@alice:example.org",
                "displayName": "Alice",
                "avatarUrl": "mxc://example.org/alice",
                "timestampMs": 42
            }],
            "totalCount": 12,
            "hasMore": true
        })
    );
    assert_eq!(
        serde_json::from_value::<TimelineEventReadReceiptsPage>(
            serde_json::to_value(&page).expect("serialize")
        )
        .expect("round-trip page"),
        page
    );

    let summary = TimelineEventReadReceipts {
        readers: vec![minimal_entry],
        total_count: 1,
    };
    assert_eq!(
        serde_json::to_value(&summary).expect("serialize summary"),
        json!({
            "readers": [{ "userId": "@carol:example.org" }],
            "totalCount": 1
        })
    );
}

#[test]
fn sticker_event_content_wire_contract_omits_unset_fields_and_round_trips_e2ee_metadata() {
    let legacy: EventContent = serde_json::from_value(json!({
        "type": "Sticker",
        "body": "wave",
        "url": "mxc://example.org/wave"
    }))
    .expect("legacy sticker deserializes");
    assert_eq!(
        legacy,
        EventContent::Sticker {
            body: "wave".to_owned(),
            url: "mxc://example.org/wave".to_owned(),
            source_json: None,
            mime_type: None,
            width: None,
            height: None,
            size: None,
            thumbnail_url: None,
            thumbnail_source_json: None,
            thumbnail_mime_type: None,
            is_animated: None,
        }
    );
    assert_eq!(
        serde_json::to_value(&legacy).expect("legacy sticker serializes"),
        json!({
            "type": "Sticker",
            "body": "wave",
            "url": "mxc://example.org/wave"
        })
    );

    let encrypted = EventContent::Sticker {
        body: "secret sticker".to_owned(),
        url: String::new(),
        source_json: Some(r#"{"file":{"url":"mxc://example.org/enc"}}"#.to_owned()),
        mime_type: Some("image/webp".to_owned()),
        width: Some(512),
        height: Some(512),
        size: Some(40_960),
        thumbnail_url: None,
        thumbnail_source_json: Some(r#"{"file":{"url":"mxc://example.org/enc-thumb"}}"#.to_owned()),
        thumbnail_mime_type: Some("image/png".to_owned()),
        is_animated: Some(true),
    };
    let wire = serde_json::to_value(&encrypted).expect("encrypted sticker serializes");
    assert_eq!(
        wire,
        json!({
            "type": "Sticker",
            "body": "secret sticker",
            "url": "",
            "source_json": r#"{"file":{"url":"mxc://example.org/enc"}}"#,
            "mime_type": "image/webp",
            "width": 512,
            "height": 512,
            "size": 40_960,
            "thumbnail_source_json": r#"{"file":{"url":"mxc://example.org/enc-thumb"}}"#,
            "thumbnail_mime_type": "image/png",
            "is_animated": true
        })
    );
    assert_eq!(
        serde_json::from_value::<EventContent>(wire).expect("encrypted sticker deserializes"),
        encrypted
    );
}

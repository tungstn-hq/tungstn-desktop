use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tungstn_core::room::{
    KnockRequestSummary, RoomAccessPreview, RoomBridgeReference, RoomBridgeState,
    RoomBridgeStateEvent, RoomJoinRule, RoomKnockRequests, RoomMembership, RoomPollHistoryAnswer,
    RoomPollHistoryEntry, RoomPollHistoryState,
};
use tungstn_ipc_types::RoomType;

fn assert_json_round_trip<T>(expected: Value)
where
    T: Serialize + DeserializeOwned,
{
    let decoded: T =
        serde_json::from_value(expected.clone()).expect("room state contract should decode");
    assert_eq!(
        serde_json::to_value(decoded).expect("room state contract should encode"),
        expected
    );
}

#[test]
fn bridge_state_response_preserves_nested_optional_references() {
    let state = RoomBridgeState {
        events: vec![
            RoomBridgeStateEvent {
                event_type: "m.bridge".to_owned(),
                state_key: "@discord:example.org".to_owned(),
                sender: Some("@admin:example.org".to_owned()),
                bridgebot: Some("@discord:example.org".to_owned()),
                creator: Some("@creator:example.org".to_owned()),
                protocol: Some(RoomBridgeReference {
                    id: "discord".to_owned(),
                    display_name: Some("Discord".to_owned()),
                    avatar_url: Some("mxc://example.org/discord".to_owned()),
                    external_url: Some("https://discord.com".to_owned()),
                }),
                network: Some(RoomBridgeReference {
                    id: "guild".to_owned(),
                    display_name: Some("Example Guild".to_owned()),
                    avatar_url: None,
                    external_url: None,
                }),
                channel: Some(RoomBridgeReference {
                    id: "general".to_owned(),
                    display_name: Some("#general".to_owned()),
                    avatar_url: None,
                    external_url: Some("https://discord.com/channels/guild/general".to_owned()),
                }),
            },
            RoomBridgeStateEvent {
                event_type: "uk.half-shot.bridge".to_owned(),
                state_key: String::new(),
                sender: Some("@irc:example.org".to_owned()),
                bridgebot: Some("@irc:example.org".to_owned()),
                creator: None,
                protocol: Some(RoomBridgeReference {
                    id: "irc".to_owned(),
                    display_name: None,
                    avatar_url: None,
                    external_url: None,
                }),
                network: None,
                channel: Some(RoomBridgeReference {
                    id: "matrix".to_owned(),
                    display_name: None,
                    avatar_url: None,
                    external_url: None,
                }),
            },
        ],
    };

    assert_eq!(
        serde_json::to_value(state).expect("bridge state should serialize"),
        json!({
            "events": [
                {
                    "event_type": "m.bridge",
                    "state_key": "@discord:example.org",
                    "sender": "@admin:example.org",
                    "bridgebot": "@discord:example.org",
                    "creator": "@creator:example.org",
                    "protocol": {
                        "id": "discord",
                        "display_name": "Discord",
                        "avatar_url": "mxc://example.org/discord",
                        "external_url": "https://discord.com"
                    },
                    "network": {
                        "id": "guild",
                        "display_name": "Example Guild",
                        "avatar_url": null,
                        "external_url": null
                    },
                    "channel": {
                        "id": "general",
                        "display_name": "#general",
                        "avatar_url": null,
                        "external_url": "https://discord.com/channels/guild/general"
                    }
                },
                {
                    "event_type": "uk.half-shot.bridge",
                    "state_key": "",
                    "sender": "@irc:example.org",
                    "bridgebot": "@irc:example.org",
                    "creator": null,
                    "protocol": {
                        "id": "irc",
                        "display_name": null,
                        "avatar_url": null,
                        "external_url": null
                    },
                    "network": null,
                    "channel": {
                        "id": "matrix",
                        "display_name": null,
                        "avatar_url": null,
                        "external_url": null
                    }
                }
            ]
        })
    );
}

#[test]
fn poll_history_response_preserves_nested_answers_and_empty_supported_state() {
    let state = RoomPollHistoryState {
        is_supported: true,
        polls: vec![RoomPollHistoryEntry {
            event_id: "$poll:example.org".to_owned(),
            sender_id: "@alice:example.org".to_owned(),
            timestamp: 1_725_000_000_000,
            question: "Ship the release?".to_owned(),
            answers: vec![
                RoomPollHistoryAnswer {
                    id: "yes".to_owned(),
                    text: "Yes".to_owned(),
                    vote_count: 8,
                },
                RoomPollHistoryAnswer {
                    id: "no".to_owned(),
                    text: "No".to_owned(),
                    vote_count: 2,
                },
            ],
            response_count: 10,
            has_ended: true,
        }],
    };

    assert_eq!(
        serde_json::to_value(state).expect("poll history should serialize"),
        json!({
            "is_supported": true,
            "polls": [{
                "event_id": "$poll:example.org",
                "sender_id": "@alice:example.org",
                "timestamp": 1_725_000_000_000_u64,
                "question": "Ship the release?",
                "answers": [
                    { "id": "yes", "text": "Yes", "vote_count": 8 },
                    { "id": "no", "text": "No", "vote_count": 2 }
                ],
                "response_count": 10,
                "has_ended": true
            }]
        })
    );
    assert_eq!(
        serde_json::to_value(RoomPollHistoryState {
            is_supported: true,
            polls: Vec::new(),
        })
        .expect("empty supported poll history should serialize"),
        json!({ "is_supported": true, "polls": [] })
    );
}

#[test]
fn room_access_preview_preserves_raw_snake_case_contract() {
    let preview = RoomAccessPreview {
        client_id: "client-a".to_owned(),
        room_id: "!project:example.org".to_owned(),
        address: "#project:example.org".to_owned(),
        display_name: Some("Project Room".to_owned()),
        avatar_url: None,
        topic: Some("Project coordination".to_owned()),
        room_type: RoomType::Default,
        is_direct: false,
        member_count: 84,
        membership: RoomMembership::Knocked,
        join_rule: RoomJoinRule::KnockRestricted,
        join_rule_raw: Some("knock_restricted".to_owned()),
        allowed_room_ids: vec!["!space:example.org".to_owned()],
        can_join_restricted: false,
    };

    assert_eq!(
        serde_json::to_value(preview).expect("room access preview should serialize"),
        json!({
            "client_id": "client-a",
            "room_id": "!project:example.org",
            "address": "#project:example.org",
            "display_name": "Project Room",
            "avatar_url": null,
            "topic": "Project coordination",
            "room_type": "Default",
            "is_direct": false,
            "member_count": 84,
            "membership": "Knocked",
            "join_rule": "KnockRestricted",
            "join_rule_raw": "knock_restricted",
            "allowed_room_ids": ["!space:example.org"],
            "can_join_restricted": false
        })
    );
}

#[test]
fn knock_requests_response_preserves_nested_populated_and_null_fields() {
    let state = RoomKnockRequests {
        requests: vec![
            KnockRequestSummary {
                event_id: "$knock-a:example.org".to_owned(),
                user_id: "@alice:example.org".to_owned(),
                display_name: Some("Alice".to_owned()),
                avatar_url: Some("mxc://example.org/alice".to_owned()),
                reason: Some("I work on this project".to_owned()),
                timestamp: Some(1_725_000_000_000),
                is_seen: true,
            },
            KnockRequestSummary {
                event_id: "$knock-b:example.org".to_owned(),
                user_id: "@unknown:example.org".to_owned(),
                display_name: None,
                avatar_url: None,
                reason: None,
                timestamp: None,
                is_seen: false,
            },
        ],
        can_accept: true,
        can_decline: true,
        can_ban: false,
    };

    assert_eq!(
        serde_json::to_value(state).expect("knock requests should serialize"),
        json!({
            "requests": [
                {
                    "event_id": "$knock-a:example.org",
                    "user_id": "@alice:example.org",
                    "display_name": "Alice",
                    "avatar_url": "mxc://example.org/alice",
                    "reason": "I work on this project",
                    "timestamp": 1_725_000_000_000_u64,
                    "is_seen": true
                },
                {
                    "event_id": "$knock-b:example.org",
                    "user_id": "@unknown:example.org",
                    "display_name": null,
                    "avatar_url": null,
                    "reason": null,
                    "timestamp": null,
                    "is_seen": false
                }
            ],
            "can_accept": true,
            "can_decline": true,
            "can_ban": false
        })
    );
}

#[test]
fn bridge_and_poll_history_contracts_are_bidirectional() {
    assert_json_round_trip::<RoomBridgeState>(json!({
        "events": [{
            "event_type": "m.bridge",
            "state_key": "@bridge:example.org",
            "sender": null,
            "bridgebot": "@bridge:example.org",
            "creator": "@creator:example.org",
            "protocol": {
                "id": "discord",
                "display_name": "Discord",
                "avatar_url": null,
                "external_url": "https://discord.com"
            },
            "network": null,
            "channel": {
                "id": "general",
                "display_name": null,
                "avatar_url": "mxc://example.org/channel",
                "external_url": null
            }
        }]
    }));
    assert_json_round_trip::<RoomPollHistoryState>(json!({
        "is_supported": true,
        "polls": [{
            "event_id": "$poll:example.org",
            "sender_id": "@alice:example.org",
            "timestamp": u64::MAX,
            "question": "Ship?",
            "answers": [{
                "id": "yes",
                "text": "Yes",
                "vote_count": u64::MAX
            }],
            "response_count": u64::MAX,
            "has_ended": false
        }]
    }));
}

#[test]
fn bridge_and_poll_history_defaults_preserve_exact_wire_shapes() {
    assert_eq!(
        serde_json::to_value(RoomBridgeState::default())
            .expect("default bridge state should serialize"),
        json!({ "events": [] })
    );
    assert_eq!(
        serde_json::to_value(RoomPollHistoryState::default())
            .expect("default poll history should serialize"),
        json!({
            "is_supported": false,
            "polls": []
        })
    );
}

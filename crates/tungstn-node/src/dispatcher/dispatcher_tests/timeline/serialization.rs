use serde_json::{Value, json};
use tungstn_core::timeline::{
    EventContent, EventStatus, LocalSendState, ReactionGroup, TimelineEventData, TimelineItemData,
};
use tungstn_ipc_types::{
    MemberInfo, MemberPresence, MemberRole, RoomMembership, TimelinePaginationDirection,
    TimelinePaginationResult, TimelineSubscription,
};

fn populated_event() -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: "$event:example.org".to_owned(),
        event_or_transaction_id: "$event:example.org".to_owned(),
        remote_event_id: Some("$event:example.org".to_owned()),
        transaction_id: None,
        is_remote: true,
        local_send_state: None,
        sender_id: "@alice:example.org".to_owned(),
        sender_name: "Alice".to_owned(),
        sender_avatar_url: Some("mxc://example.org/alice".to_owned()),
        timestamp: 1_700_000_000_000,
        content: EventContent::Text {
            body: "Hello".to_owned(),
            formatted_body: Some("<strong>Hello</strong>".to_owned()),
            format: Some("org.matrix.custom.html".to_owned()),
        },
        status: EventStatus::Synced,
        is_edited: true,
        reactions: vec![ReactionGroup {
            key: "👍".to_owned(),
            count: 2,
            senders: vec![
                "@alice:example.org".to_owned(),
                "@bob:example.org".to_owned(),
            ],
            includes_self: true,
            failed: false,
        }],
        reply_to_event_id: Some("$parent:example.org".to_owned()),
        thread_root_event_id: None,
        thread_reply_count: None,
        latest_thread_reply: None,
        reply_details: None,
        is_redacted: false,
        mentioned_user_ids: vec!["@bob:example.org".to_owned()],
        room_mention: true,
        raw_json: Some(json!({
            "content": {
                "body": "Hello",
                "format": "org.matrix.custom.html",
                "formatted_body": "<strong>Hello</strong>",
                "m.mentions": {
                    "room": true,
                    "user_ids": ["@bob:example.org"]
                },
                "m.relates_to": {
                    "m.in_reply_to": { "event_id": "$parent:example.org" }
                },
                "msgtype": "m.text"
            },
            "event_id": "$event:example.org",
            "origin_server_ts": 1_700_000_000_000_u64,
            "sender": "@alice:example.org",
            "type": "m.room.message",
            "unsigned": {}
        })),
    }
}

fn expected_event() -> Value {
    json!({
        "timeline_item_id": "$event:example.org",
        "event_or_transaction_id": "$event:example.org",
        "remote_event_id": "$event:example.org",
        "transaction_id": null,
        "is_remote": true,
        "local_send_state": null,
        "sender_id": "@alice:example.org",
        "sender_name": "Alice",
        "sender_avatar_url": "mxc://example.org/alice",
        "timestamp": 1_700_000_000_000_u64,
        "content": {
            "type": "Text",
            "body": "Hello",
            "formatted_body": "<strong>Hello</strong>",
            "format": "org.matrix.custom.html"
        },
        "status": "Synced",
        "is_edited": true,
        "reactions": [{
            "key": "👍",
            "count": 2,
            "senders": ["@alice:example.org", "@bob:example.org"],
            "failed": false, "includes_self": true,
        }],
        "reply_to_event_id": "$parent:example.org",
        "reply_details": null,
        "is_redacted": false,
        "mentioned_user_ids": ["@bob:example.org"],
        "room_mention": true,
        "raw_json": {
            "content": {
                "body": "Hello",
                "format": "org.matrix.custom.html",
                "formatted_body": "<strong>Hello</strong>",
                "m.mentions": {
                    "room": true,
                    "user_ids": ["@bob:example.org"]
                },
                "m.relates_to": {
                    "m.in_reply_to": { "event_id": "$parent:example.org" }
                },
                "msgtype": "m.text"
            },
            "event_id": "$event:example.org",
            "origin_server_ts": 1_700_000_000_000_u64,
            "sender": "@alice:example.org",
            "type": "m.room.message",
            "unsigned": {}
        }
    })
}

fn sent_local_event() -> TimelineEventData {
    let mut event = populated_event();
    event.timeline_item_id = "client:!room:example.org:7:sdk-local-1".to_owned();
    event.event_or_transaction_id = "$event:example.org".to_owned();
    event.transaction_id = Some("txn-1".to_owned());
    event.is_remote = false;
    event.local_send_state = Some(LocalSendState::Sent {
        event_id: "$event:example.org".to_owned(),
    });
    event.status = EventStatus::Sent;
    event.is_edited = false;
    event.reactions.clear();
    event.room_mention = false;
    event.raw_json = None;
    event
}

fn subscription_event() -> TimelineEventData {
    let mut event = populated_event();
    event.timeline_item_id = "client:!room:example.org:7:sdk-event-1".to_owned();
    event
}

fn expected_subscription_event() -> Value {
    let mut event = expected_event();
    event
        .as_object_mut()
        .expect("timeline event fixture should be an object")
        .insert(
            "timeline_item_id".to_owned(),
            json!("client:!room:example.org:7:sdk-event-1"),
        );
    event
}

fn expected_sent_local_event() -> Value {
    let mut event = expected_event();
    let fields = event
        .as_object_mut()
        .expect("timeline event fixture should be an object");
    fields.insert(
        "timeline_item_id".to_owned(),
        json!("client:!room:example.org:7:sdk-local-1"),
    );
    fields.insert(
        "event_or_transaction_id".to_owned(),
        json!("$event:example.org"),
    );
    fields.insert("transaction_id".to_owned(), json!("txn-1"));
    fields.insert("is_remote".to_owned(), json!(false));
    fields.insert(
        "local_send_state".to_owned(),
        json!({ "Sent": { "event_id": "$event:example.org" } }),
    );
    fields.insert("status".to_owned(), json!("Sent"));
    fields.insert("is_edited".to_owned(), json!(false));
    fields.insert("reactions".to_owned(), json!([]));
    fields.insert("room_mention".to_owned(), json!(false));
    fields.insert("raw_json".to_owned(), Value::Null);
    event
}

#[test]
fn timeline_event_list_preserves_nested_snake_case_contract() {
    let event = populated_event();
    let expected = expected_event();

    assert_eq!(
        serde_json::to_value(vec![event]).expect("timeline event list should serialize"),
        json!([expected])
    );
}

#[test]
fn sent_local_echo_preserves_transaction_and_send_state_contract() {
    assert_eq!(
        serde_json::to_value(sent_local_event()).expect("sent local echo should serialize"),
        expected_sent_local_event()
    );
}

#[test]
fn timeline_subscription_preserves_camel_case_envelope_and_tagged_items() {
    let event = subscription_event();
    let expected = expected_subscription_event();
    let subscription = TimelineSubscription {
        view: tungstn_ipc_types::TimelineView::new("client", "!room:example.org"),
        generation: 7,
        subscription_id: "2f1c1b60-1370-4a4a-8cc6-dfe3b4c0bb72".to_owned(),
        initial_items: vec![
            TimelineItemData::Event {
                event: event.clone(),
            },
            TimelineItemData::DateDivider {
                timeline_item_id: "client:!room:example.org:7:sdk-date-1".to_owned(),
                timestamp: 1_752_537_600_000,
            },
            TimelineItemData::ReadMarker {
                timeline_item_id: "client:!room:example.org:7:sdk-read-marker-1".to_owned(),
            },
            TimelineItemData::TimelineStart {
                timeline_item_id: "client:!room:example.org:7:sdk-timeline-start-1".to_owned(),
            },
        ],
        initial_events: Some(vec![event]),
        hit_start: true,
        fully_read_event_id: Some("$event:example.org".to_owned()),
        is_marked_unread: false,
        read_receipts: Default::default(),
    };

    assert_eq!(
        serde_json::to_value(subscription).expect("timeline subscription should serialize"),
        json!({
            "generation": 7,
            "view": {"clientId":"client","roomId":"!room:example.org","scope":{"kind":"room"}},
            "subscriptionId": "2f1c1b60-1370-4a4a-8cc6-dfe3b4c0bb72",
            "hitStart": true,
            "fullyReadEventId": "$event:example.org",
            "isMarkedUnread": false,
            "initialItems": [
                { "type": "Event", "event": expected },
                {
                    "type": "DateDivider",
                    "timeline_item_id": "client:!room:example.org:7:sdk-date-1",
                    "timestamp": 1_752_537_600_000_u64
                },
                {
                    "type": "ReadMarker",
                    "timeline_item_id": "client:!room:example.org:7:sdk-read-marker-1"
                },
                {
                    "type": "TimelineStart",
                    "timeline_item_id": "client:!room:example.org:7:sdk-timeline-start-1"
                }
            ],
            "initialEvents": [expected]
        })
    );
}

#[test]
fn pagination_responses_preserve_camel_case_fields_and_direction_variants() {
    for (
        direction,
        expected_direction,
        first_item_id_before,
        first_item_id_after,
        last_item_id_before,
        last_item_id_after,
    ) in [
        (
            TimelinePaginationDirection::Backward,
            "Backward",
            "client:!room:example.org:7:sdk-item-10",
            "client:!room:example.org:7:sdk-item-1",
            "client:!room:example.org:7:sdk-item-20",
            "client:!room:example.org:7:sdk-item-20",
        ),
        (
            TimelinePaginationDirection::Forward,
            "Forward",
            "client:!room:example.org:7:sdk-item-10",
            "client:!room:example.org:7:sdk-item-10",
            "client:!room:example.org:7:sdk-item-20",
            "client:!room:example.org:7:sdk-item-45",
        ),
    ] {
        let result = TimelinePaginationResult {
            view: tungstn_ipc_types::TimelineView::new("client", "!room:example.org"),
            request_id: "request-1".to_owned(),
            direction,
            hit_boundary: true,
            visible_items_added: 25,
            scan_budget_exhausted: false,
            requested_limit: 25,
            item_count_before: 10,
            item_count_after: 35,
            first_item_id_before: Some(first_item_id_before.to_owned()),
            first_item_id_after: Some(first_item_id_after.to_owned()),
            last_item_id_before: Some(last_item_id_before.to_owned()),
            last_item_id_after: Some(last_item_id_after.to_owned()),
            generation: 7,
        };

        assert_eq!(
            serde_json::to_value(result).expect("pagination result should serialize"),
            json!({
                "view": {"clientId":"client","roomId":"!room:example.org","scope":{"kind":"room"}},
                "requestId": "request-1",
                "direction": expected_direction,
                "hitBoundary": true,
                "visibleItemsAdded": 25,
                "scanBudgetExhausted": false,
                "requestedLimit": 25,
                "itemCountBefore": 10,
                "itemCountAfter": 35,
                "firstItemIdBefore": first_item_id_before,
                "firstItemIdAfter": first_item_id_after,
                "lastItemIdBefore": last_item_id_before,
                "lastItemIdAfter": last_item_id_after,
                "generation": 7
            })
        );
    }

    assert_eq!(
        serde_json::to_value(TimelinePaginationResult {
            view: tungstn_ipc_types::TimelineView::new("client", "!room:example.org"),
            request_id: "empty-request".to_owned(),
            direction: TimelinePaginationDirection::Backward,
            hit_boundary: true,
            visible_items_added: 0,
            scan_budget_exhausted: false,
            requested_limit: 20,
            item_count_before: 0,
            item_count_after: 0,
            first_item_id_before: None,
            first_item_id_after: None,
            last_item_id_before: None,
            last_item_id_after: None,
            generation: 8,
        })
        .expect("empty pagination result should serialize"),
        json!({
            "view": {"clientId":"client","roomId":"!room:example.org","scope":{"kind":"room"}},
                "requestId": "empty-request",
            "direction": "Backward",
            "hitBoundary": true,
            "visibleItemsAdded": 0,
            "scanBudgetExhausted": false,
            "requestedLimit": 20,
            "itemCountBefore": 0,
            "itemCountAfter": 0,
            "firstItemIdBefore": null,
            "firstItemIdAfter": null,
            "lastItemIdBefore": null,
            "lastItemIdAfter": null,
            "generation": 8
        })
    );
}

#[test]
fn member_voice_and_unit_responses_preserve_bare_response_shapes() {
    let member = MemberInfo {
        user_id: "@alice:example.org".to_owned(),
        display_name: Some("Alice".to_owned()),
        avatar_url: None,
        role: MemberRole::Moderator,
        presence: MemberPresence::Online,
        power_level: Some(50),
        is_creator: false,
        membership: RoomMembership::Joined,
    };

    assert_eq!(
        serde_json::to_value(vec![member]).expect("room members should serialize"),
        json!([{
            "user_id": "@alice:example.org",
            "display_name": "Alice",
            "avatar_url": null,
            "role": "Moderator",
            "presence": "Online",
            "power_level": 50,
            "is_creator": false,
            "membership": "Joined"
        }])
    );
    assert_eq!(
        serde_json::to_value(vec!["@alice:example.org".to_owned()])
            .expect("voice participants should serialize"),
        json!(["@alice:example.org"])
    );
    assert_eq!(
        serde_json::to_value(()).expect("unit response should serialize"),
        json!(null)
    );
}

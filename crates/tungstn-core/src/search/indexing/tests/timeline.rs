use crate::{search::SearchIndexMutation, timeline::EventContent};

use super::super::timeline_event_mutation;
use super::support::{CLIENT_ID, ROOM_ID, SENDER_ID, TIMESTAMP, text_content, timeline_event};

#[test]
fn timeline_message_maps_the_exact_search_projection() {
    let event = timeline_event(
        Some("$remote:example.org"),
        SENDER_ID,
        "Alice",
        Some("mxc://example.org/alice"),
        text_content("searchable body"),
    );

    let mutation =
        timeline_event_mutation(CLIENT_ID, ROOM_ID, &event).expect("searchable timeline event");
    let SearchIndexMutation::Upsert(indexed) = mutation else {
        panic!("searchable timeline event must become an upsert");
    };

    assert_eq!(indexed.client_id, CLIENT_ID);
    assert_eq!(indexed.room_id, ROOM_ID);
    assert_eq!(indexed.event_id, "$remote:example.org");
    assert_eq!(indexed.sender_id, SENDER_ID);
    assert_eq!(indexed.origin_server_ts, TIMESTAMP);
    assert_eq!(indexed.event_type, "m.room.message");
    assert_eq!(indexed.msgtype.as_deref(), Some("m.text"));
    assert_eq!(indexed.body, "searchable body");
    assert_eq!(indexed.sender_display_name.as_deref(), Some("Alice"));
    assert_eq!(
        indexed.sender_avatar_url.as_deref(),
        Some("mxc://example.org/alice")
    );
}

#[test]
fn timeline_filter_precedence_is_remote_then_redaction_then_utd_then_content() {
    let mut local_redacted = timeline_event(
        None,
        SENDER_ID,
        "Alice",
        None,
        EventContent::Encrypted {
            cause: Default::default(),
            reason: "missing keys".to_owned(),
        },
    );
    local_redacted.is_redacted = true;
    assert!(
        timeline_event_mutation(CLIENT_ID, ROOM_ID, &local_redacted).is_none(),
        "events without a remote event ID are ignored before redaction or UTD handling"
    );

    let mut redacted_utd = timeline_event(
        Some("$redacted:example.org"),
        SENDER_ID,
        "Alice",
        None,
        EventContent::Encrypted {
            cause: Default::default(),
            reason: "missing keys".to_owned(),
        },
    );
    redacted_utd.is_redacted = true;
    match timeline_event_mutation(CLIENT_ID, ROOM_ID, &redacted_utd) {
        Some(SearchIndexMutation::Redact {
            client_id,
            room_id,
            event_id,
        }) => {
            assert_eq!(client_id, CLIENT_ID);
            assert_eq!(room_id, ROOM_ID);
            assert_eq!(event_id, "$redacted:example.org");
        }
        other => panic!("redaction must take precedence over UTD deferral: {other:?}"),
    }

    let utd = timeline_event(
        Some("$utd:example.org"),
        SENDER_ID,
        "Alice",
        None,
        EventContent::Encrypted {
            cause: Default::default(),
            reason: "presentation-only reason".to_owned(),
        },
    );
    match timeline_event_mutation(CLIENT_ID, ROOM_ID, &utd) {
        Some(SearchIndexMutation::Defer {
            client_id,
            room_id,
            event_id,
            reason,
        }) => {
            assert_eq!(client_id, CLIENT_ID);
            assert_eq!(room_id, ROOM_ID);
            assert_eq!(event_id, "$utd:example.org");
            assert_eq!(reason, "utd");
        }
        other => panic!("UTD events must be deferred before content filtering: {other:?}"),
    }

    let unsupported = timeline_event(
        Some("$state:example.org"),
        SENDER_ID,
        "Alice",
        None,
        EventContent::State {
            state_type: "m.room.name".to_owned(),
            description: "Room renamed".to_owned(),
        },
    );
    assert!(timeline_event_mutation(CLIENT_ID, ROOM_ID, &unsupported).is_none());

    let blank = timeline_event(
        Some("$blank:example.org"),
        SENDER_ID,
        "Alice",
        None,
        text_content(" \n\t "),
    );
    assert!(timeline_event_mutation(CLIENT_ID, ROOM_ID, &blank).is_none());
}

#[test]
fn timeline_searchable_content_keeps_the_existing_type_mapping() {
    let cases = [
        (
            EventContent::Text {
                body: "text body".to_owned(),
                formatted_body: None,
                format: None,
            },
            "text body",
            "m.text",
        ),
        (
            EventContent::Notice {
                body: "notice body".to_owned(),
                formatted_body: None,
            },
            "notice body",
            "m.notice",
        ),
        (
            EventContent::Emote {
                body: "emote body".to_owned(),
                formatted_body: None,
            },
            "emote body",
            "m.emote",
        ),
        (
            EventContent::Location {
                body: "location body".to_owned(),
                geo_uri: "geo:52.0,4.0".to_owned(),
            },
            "location body",
            "m.location",
        ),
    ];

    for (index, (content, expected_body, expected_msgtype)) in cases.into_iter().enumerate() {
        let event_id = format!("$searchable-{index}:example.org");
        let event = timeline_event(Some(&event_id), SENDER_ID, "Alice", None, content);
        let Some(SearchIndexMutation::Upsert(indexed)) =
            timeline_event_mutation(CLIENT_ID, ROOM_ID, &event)
        else {
            panic!("{expected_msgtype} timeline content must be searchable");
        };
        assert_eq!(indexed.body, expected_body);
        assert_eq!(indexed.msgtype.as_deref(), Some(expected_msgtype));
    }
}

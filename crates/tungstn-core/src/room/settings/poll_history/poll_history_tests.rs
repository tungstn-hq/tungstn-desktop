use std::collections::HashMap;

use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex, query_param, query_param_is_missing},
};

use super::{
    RoomSettings, apply_poll_end_results, apply_poll_responses, poll_end_from_content,
    poll_history_entry_from_content, poll_response_from_content,
};

const ROOM_ID: &str = "!poll-history:example.org";
const SENDER: &str = "@sender:example.org";

fn recent_timestamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system time follows the Unix epoch")
        .as_millis()
        .try_into()
        .expect("current timestamp fits in u64")
}

fn timeline_event(
    event_type: &str,
    event_id: &str,
    sender: &str,
    timestamp: u64,
    content: Value,
) -> Value {
    json!({
        "type": event_type,
        "event_id": event_id,
        "sender": sender,
        "origin_server_ts": timestamp,
        "room_id": ROOM_ID,
        "content": content,
    })
}

fn stable_poll_start(question: &str) -> Value {
    json!({
        "m.poll": {
            "question": {
                "m.text": [{ "body": question, "mimetype": "text/plain" }]
            },
            "answers": [
                { "id": "yes", "m.text": [{ "body": "Yes", "mimetype": "text/plain" }] },
                { "id": "no", "m.text": [{ "body": "No", "mimetype": "text/plain" }] }
            ]
        }
    })
}

fn stable_poll_response(poll_event_id: &str, selection: &str) -> Value {
    json!({
        "m.relates_to": {
            "rel_type": "m.reference",
            "event_id": poll_event_id
        },
        "m.selections": [selection]
    })
}

fn stable_poll_end(poll_event_id: &str, yes: u64, no: u64) -> Value {
    json!({
        "m.relates_to": {
            "rel_type": "m.reference",
            "event_id": poll_event_id
        },
        "m.text": [{ "body": "Ended", "mimetype": "text/plain" }],
        "m.poll.results": {
            "yes": yes,
            "no": no
        }
    })
}

#[tokio::test]
async fn poll_history_pages_backward_and_keeps_latest_relations_and_order() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!poll-history:example.org");
    let room = server.sync_joined_room(&client, room_id).await;
    let settings = RoomSettings::from_matrix_room("poll-history-client".to_owned(), room);
    let now = recent_timestamp();
    let poll_timestamp = now.saturating_sub(500);

    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/messages$"))
        .and(query_param("dir", "b"))
        .and(query_param("limit", "50"))
        .and(query_param_is_missing("from"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "start": "initial",
            "end": "older-page",
            "chunk": [
                timeline_event(
                    "m.poll.end",
                    "$poll-a-end-new",
                    SENDER,
                    now.saturating_sub(100),
                    stable_poll_end("$poll-a", 3, 1),
                ),
                timeline_event(
                    "m.poll.response",
                    "$poll-b-alice-new",
                    "@alice:example.org",
                    now.saturating_sub(200),
                    stable_poll_response("$poll-b", "no"),
                ),
                timeline_event(
                    "m.poll.response",
                    "$poll-b-bob",
                    "@bob:example.org",
                    now.saturating_sub(250),
                    stable_poll_response("$poll-b", "yes"),
                )
            ],
            "state": []
        })))
        .expect(1)
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/messages$"))
        .and(query_param("dir", "b"))
        .and(query_param("limit", "50"))
        .and(query_param("from", "older-page"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "start": "older-page",
            "end": null,
            "chunk": [
                timeline_event(
                    "m.poll.response",
                    "$poll-b-alice-old",
                    "@alice:example.org",
                    now.saturating_sub(300),
                    stable_poll_response("$poll-b", "yes"),
                ),
                timeline_event(
                    "m.poll.end",
                    "$poll-a-end-old",
                    SENDER,
                    now.saturating_sub(400),
                    stable_poll_end("$poll-a", 8, 8),
                ),
                timeline_event(
                    "m.poll.start",
                    "$poll-b",
                    SENDER,
                    poll_timestamp,
                    stable_poll_start("Poll B?"),
                ),
                timeline_event(
                    "m.poll.start",
                    "$poll-a",
                    SENDER,
                    poll_timestamp,
                    stable_poll_start("Poll A?"),
                )
            ],
            "state": []
        })))
        .expect(1)
        .mount(&server)
        .await;

    let state = settings
        .poll_history_state()
        .await
        .expect("poll history succeeds");

    assert!(state.is_supported);
    assert_eq!(
        state
            .polls
            .iter()
            .map(|poll| poll.event_id.as_str())
            .collect::<Vec<_>>(),
        ["$poll-b", "$poll-a"]
    );

    let poll_b = &state.polls[0];
    assert_eq!(poll_b.question, "Poll B?");
    assert_eq!(poll_b.response_count, 2);
    assert_eq!(poll_b.answers[0].vote_count, 1);
    assert_eq!(poll_b.answers[1].vote_count, 1);
    assert!(!poll_b.has_ended);

    let poll_a = &state.polls[1];
    assert_eq!(poll_a.question, "Poll A?");
    assert_eq!(poll_a.response_count, 4);
    assert_eq!(poll_a.answers[0].vote_count, 3);
    assert_eq!(poll_a.answers[1].vote_count, 1);
    assert!(poll_a.has_ended);
}

#[test]
fn poll_history_entry_reads_stable_poll_question() {
    let content = serde_json::json!({
        "m.poll": {
            "question": {
                "m.text": [
                    { "body": "Ship it?", "mimetype": "text/plain" }
                ]
            },
            "answers": [
                { "id": "yes", "m.text": [{ "body": "Yes", "mimetype": "text/plain" }] }
            ]
        }
    });
    let content = content.as_object().expect("poll content");

    let entry =
        poll_history_entry_from_content("m.poll.start", "$poll", "@sender:example.org", 1, content)
            .expect("poll entry");

    assert_eq!(entry.question, "Ship it?");
    assert_eq!(entry.event_id, "$poll");
    assert_eq!(entry.sender_id, "@sender:example.org");
    assert_eq!(entry.answers.len(), 1);
    assert_eq!(entry.answers[0].id, "yes");
    assert_eq!(entry.answers[0].text, "Yes");
}

#[test]
fn poll_history_entry_reads_unstable_poll_question() {
    let content = serde_json::json!({
        "org.matrix.msc3381.poll.start": {
            "question": {
                "org.matrix.msc1767.text": "Deploy now?"
            },
            "answers": [
                { "id": "yes", "org.matrix.msc1767.text": "Yes" }
            ]
        }
    });
    let content = content.as_object().expect("poll content");

    let entry = poll_history_entry_from_content(
        "org.matrix.msc3381.poll.start",
        "$poll",
        "@sender:example.org",
        1,
        content,
    )
    .expect("poll entry");

    assert_eq!(entry.question, "Deploy now?");
    assert_eq!(entry.answers.len(), 1);
    assert_eq!(entry.answers[0].id, "yes");
    assert_eq!(entry.answers[0].text, "Yes");
}

#[test]
fn poll_history_entry_counts_latest_responses_and_end_results() {
    let content = serde_json::json!({
        "m.poll": {
            "question": {
                "m.text": [{ "body": "Ship it?", "mimetype": "text/plain" }]
            },
            "answers": [
                { "id": "yes", "m.text": [{ "body": "Yes", "mimetype": "text/plain" }] },
                { "id": "no", "m.text": [{ "body": "No", "mimetype": "text/plain" }] }
            ]
        }
    });
    let mut poll = poll_history_entry_from_content(
        "m.poll.start",
        "$poll",
        "@sender:example.org",
        1,
        content.as_object().expect("poll content"),
    )
    .expect("poll entry");

    let alice_first = serde_json::json!({
        "m.relates_to": { "rel_type": "m.reference", "event_id": "$poll" },
        "m.selections": ["yes"]
    });
    let bob = serde_json::json!({
        "m.relates_to": { "rel_type": "m.reference", "event_id": "$poll" },
        "m.selections": ["no"]
    });
    let alice_latest = serde_json::json!({
        "m.relates_to": { "rel_type": "m.reference", "event_id": "$poll" },
        "m.selections": ["no"]
    });

    let responses = [
        poll_response_from_content(
            "m.poll.response",
            "@alice:example.org",
            2,
            alice_first.as_object().expect("response content"),
        )
        .expect("alice response"),
        poll_response_from_content(
            "m.poll.response",
            "@bob:example.org",
            3,
            bob.as_object().expect("response content"),
        )
        .expect("bob response"),
        poll_response_from_content(
            "m.poll.response",
            "@alice:example.org",
            4,
            alice_latest.as_object().expect("response content"),
        )
        .expect("alice latest response"),
    ];
    let mut by_sender = HashMap::new();
    for response in responses {
        by_sender
            .entry(response.sender_id.clone())
            .and_modify(|existing: &mut super::PollResponseSummary| {
                if existing.timestamp <= response.timestamp {
                    *existing = response.clone();
                }
            })
            .or_insert(response);
    }

    apply_poll_responses(&mut poll, Some(&by_sender));
    assert_eq!(poll.response_count, 2);
    assert_eq!(poll.answers[0].vote_count, 0);
    assert_eq!(poll.answers[1].vote_count, 2);

    let end = serde_json::json!({
        "m.relates_to": { "rel_type": "m.reference", "event_id": "$poll" },
        "m.text": [{ "body": "Ended", "mimetype": "text/plain" }],
        "m.poll.results": {
            "yes": 3,
            "no": 4
        }
    });
    let end = poll_end_from_content("m.poll.end", end.as_object().expect("end content"))
        .expect("poll end");

    apply_poll_end_results(&mut poll, Some(&end));
    assert!(poll.has_ended);
    assert_eq!(poll.response_count, 7);
    assert_eq!(poll.answers[0].vote_count, 3);
    assert_eq!(poll.answers[1].vote_count, 4);
}

#[test]
fn poll_history_entry_skips_replacement_poll_events() {
    let content = serde_json::json!({
        "m.relates_to": {
            "rel_type": "m.replace",
            "event_id": "$poll"
        },
        "org.matrix.msc3381.poll.start": {
            "question": {
                "org.matrix.msc1767.text": "Edited question"
            },
            "answers": [
                { "id": "yes", "org.matrix.msc1767.text": "Yes" }
            ]
        }
    });
    let content = content.as_object().expect("poll content");

    let entry = poll_history_entry_from_content(
        "org.matrix.msc3381.poll.start",
        "$edit",
        "@sender:example.org",
        1,
        content,
    );

    assert!(entry.is_none());
}

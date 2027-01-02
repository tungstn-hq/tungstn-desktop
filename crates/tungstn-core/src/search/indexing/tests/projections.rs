use super::support::{CLIENT_ID, ROOM_ID, SENDER_ID, temp_db_path};
use crate::{
    search::{SearchIndexService, SearchScope, SearchTimelineRow},
    timeline::{EventContent, convert_timeline_event},
};
use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::serde::Raw};
use serde_json::json;

pub(super) fn original() -> SearchTimelineRow {
    let raw_value = json!({"event_id":"$original", "sender":SENDER_ID, "origin_server_ts":10,
        "type":"m.room.message", "content":{"msgtype":"m.text", "body":"original needle",
        "m.relates_to":{"rel_type":"m.thread", "event_id":"$root"}}});
    let raw = Raw::new(&raw_value)
        .expect("valid search fixture")
        .cast_unchecked();
    let event =
        convert_timeline_event(&TimelineEvent::from_plaintext(raw)).expect("valid search fixture");
    SearchTimelineRow::with_raw_json(event, Some(raw_value))
}

pub(super) fn edited() -> SearchTimelineRow {
    let mut row = original();
    row.event.is_edited = true;
    row.event.content = EventContent::Text {
        body: "edited needle".into(),
        formatted_body: None,
        format: None,
    };
    row.raw_json.as_mut().expect("valid search fixture")["unsigned"] = json!({"m.relations":{"m.replace":{
        "event_id":"$edit", "sender":SENDER_ID, "origin_server_ts":20, "type":"m.room.message",
        "content":{"msgtype":"m.text", "body":"* edited needle", "m.new_content":{"msgtype":"m.text", "body":"edited needle"},
        "m.relates_to":{"rel_type":"m.replace", "event_id":"$original"}}
    }}});
    row
}

pub(super) async fn bodies(service: &SearchIndexService) -> Vec<String> {
    service
        .search(
            CLIENT_ID.into(),
            "needle".into(),
            SearchScope::Room {
                room_id: ROOM_ID.into(),
            },
            10,
        )
        .await
        .expect("valid search fixture")
        .results
        .into_iter()
        .map(|r| r.body_preview)
        .collect()
}

#[tokio::test]
async fn stale_projection_cannot_replace_an_edit_and_deleted_edit_restores_original() {
    let service = SearchIndexService::open(temp_db_path()).expect("valid search fixture");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[original()])
        .await
        .expect("valid search fixture");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[edited()])
        .await
        .expect("valid search fixture");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[original()])
        .await
        .expect("valid search fixture");
    assert_eq!(bodies(&service).await, vec!["edited needle"]);
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$edit")
        .await
        .expect("valid search fixture");
    assert_eq!(bodies(&service).await, vec!["original needle"]);
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[edited()])
        .await
        .expect("valid search fixture");
    assert_eq!(bodies(&service).await, vec!["original needle"]);
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$original")
        .await
        .expect("valid search fixture");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[edited(), original()])
        .await
        .expect("valid search fixture");
    assert!(bodies(&service).await.is_empty());
    let db = rusqlite::Connection::open(service.path()).expect("open database");
    let retained: usize = db
        .query_row("SELECT count(*) FROM search_message_versions", [], |r| {
            r.get(0)
        })
        .expect("no retained plaintext");
    assert_eq!(retained, 0);
}

#[tokio::test]
async fn versions_use_matrix_edit_order_and_keep_account_room_cleanup() {
    let service = SearchIndexService::open(temp_db_path()).expect("open index");
    let mut newest = edited();
    let raw = newest.raw_json.as_mut().expect("original JSON");
    raw["unsigned"]["m.relations"]["m.replace"]["event_id"] = json!("$newer");
    raw["unsigned"]["m.relations"]["m.replace"]["origin_server_ts"] = json!(30);
    raw["unsigned"]["m.relations"]["m.replace"]["content"]["m.new_content"]["body"] =
        json!("newest needle");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[newest, edited(), original()])
        .await
        .expect("out of order versions");
    assert_eq!(bodies(&service).await, vec!["newest needle"]);
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$newer")
        .await
        .expect("redact newest edit");
    assert_eq!(bodies(&service).await, vec!["edited needle"]);
    service
        .apply_search_rows("other", ROOM_ID, &[edited()])
        .await
        .expect("other account");
    service
        .repository
        .clear_client_index(CLIENT_ID)
        .await
        .expect("account cleanup");
    assert!(bodies(&service).await.is_empty());
    let db = rusqlite::Connection::open(service.path()).expect("open database");
    let count: usize = db
        .query_row(
            "SELECT count(*) FROM search_message_versions WHERE client_id=?1",
            [CLIENT_ID],
            |r| r.get(0),
        )
        .expect("read cleared versions");
    assert_eq!(count, 0);
    let count: usize = db
        .query_row(
            "SELECT count(*) FROM search_message_versions WHERE client_id='other'",
            [],
            |r| r.get(0),
        )
        .expect("read other account versions");
    assert_eq!(count, 2);
    service
        .repository
        .clear_room_index("other", ROOM_ID)
        .await
        .expect("room cleanup");
    let count: usize = db
        .query_row("SELECT count(*) FROM search_message_versions", [], |r| {
            r.get(0)
        })
        .expect("read cleared room versions");
    assert_eq!(count, 0);
}

#[tokio::test]
async fn replacement_identity_is_validated_and_versions_survive_reopen() {
    let path = temp_db_path();
    let service = SearchIndexService::open(&path).expect("index");
    let mut forged = edited();
    forged.raw_json.as_mut().expect("raw")["unsigned"]["m.relations"]["m.replace"]["event_id"] =
        json!("$forged");
    forged.raw_json.as_mut().expect("raw")["unsigned"]["m.relations"]["m.replace"]["sender"] =
        json!("@mallory:example.org");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[forged])
        .await
        .expect("forged candidate");
    assert_eq!(bodies(&service).await, vec!["original needle"]);
    let mut self_edit = edited();
    self_edit.raw_json.as_mut().expect("raw")["unsigned"]["m.relations"]["m.replace"]["event_id"] =
        json!("$original");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[self_edit])
        .await
        .expect("self edit");
    assert_eq!(bodies(&service).await, vec!["original needle"]);
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[edited()])
        .await
        .expect("valid edit");
    drop(service);
    let service = SearchIndexService::open(&path).expect("reopen schema");
    service
        .apply_search_rows(CLIENT_ID, ROOM_ID, &[original()])
        .await
        .expect("stale original after restart");
    assert_eq!(bodies(&service).await, vec!["edited needle"]);
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$edit")
        .await
        .expect("delete edit after restart");
    assert_eq!(bodies(&service).await, vec!["original needle"]);
}

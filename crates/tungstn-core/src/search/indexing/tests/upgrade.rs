use std::time::Duration;

use matrix_sdk::{
    Room,
    ruma::{room_id, user_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::search::{SearchIndexService, mutation::SearchIndexMutation};

use super::{
    projections::{bodies, edited, original, schema_two_index},
    support::{CLIENT_ID, ROOM_ID},
};

async fn fixture() -> (MatrixMockServer, Room, SearchIndexService) {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!indexing:example.org");
    let factory = EventFactory::new()
        .sender(user_id!("@alice:example.org"))
        .room(room_id);
    let room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id).add_state_event(factory.room_encryption()),
        )
        .await;
    let service = SearchIndexService::open(schema_two_index()).expect("upgrade index");
    (server, room, service)
}

fn original_json() -> Value {
    let mut raw = original().raw_json.expect("original JSON");
    raw["room_id"] = json!(ROOM_ID);
    raw
}

fn edit_json(id: &str, timestamp: u64, body: &str) -> Value {
    let mut raw =
        edited().raw_json.expect("edited JSON")["unsigned"]["m.relations"]["m.replace"].clone();
    raw["event_id"] = json!(id);
    raw["origin_server_ts"] = json!(timestamp);
    raw["room_id"] = json!(ROOM_ID);
    raw["content"]["m.new_content"]["body"] = json!(body);
    raw
}

async fn event_request(server: &MatrixMockServer, delay: Duration) {
    Mock::given(method("GET"))
        .and(path_regex(r"/rooms/.*/event/.*"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(original_json())
                .set_delay(delay),
        )
        .mount(server)
        .await;
}

async fn relation_requests(server: &MatrixMockServer) -> usize {
    server
        .received_requests()
        .await
        .expect("record requests")
        .iter()
        .filter(|request| request.url.path().contains("/relations/"))
        .count()
}

#[tokio::test]
async fn unchanged_legacy_body_needs_no_fetch_and_changed_body_reconciles_once() {
    let (server, room, service) = fixture().await;
    service
        .apply_timeline_events_for_room(CLIENT_ID, &room, &[edited()])
        .await
        .expect("unchanged projection");
    assert_eq!(relation_requests(&server).await, 0);
    assert_eq!(bodies(&service).await, ["edited needle"]);

    event_request(&server, Duration::ZERO).await;
    Mock::given(method("GET"))
        .and(path_regex(r"/rooms/.*/relations/.*"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk": [
            edit_json("$edit", 20, "edited needle"),
            edit_json("$newer", 30, "newest needle")
        ]})))
        .mount(&server)
        .await;
    service
        .apply_timeline_events_for_room(CLIENT_ID, &room, &[original()])
        .await
        .expect("changed projection reconciles");
    assert_eq!(bodies(&service).await, ["newest needle"]);
    service
        .apply_timeline_events_for_room(CLIENT_ID, &room, &[original()])
        .await
        .expect("stale projection after reconciliation");
    assert_eq!(relation_requests(&server).await, 1);
    assert_eq!(bodies(&service).await, ["newest needle"]);
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$newer")
        .await
        .expect("redact newest");
    assert_eq!(bodies(&service).await, ["edited needle"]);
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$edit")
        .await
        .expect("redact preceding edit");
    assert_eq!(bodies(&service).await, ["original needle"]);
}

#[tokio::test]
async fn incomplete_history_preserves_legacy_body_and_repeated_opens_are_throttled() {
    let (server, room, service) = fixture().await;
    event_request(&server, Duration::ZERO).await;
    Mock::given(method("GET"))
        .and(path_regex(r"/rooms/.*/relations/.*"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "chunk": [], "next_batch": "same-token"
        })))
        .mount(&server)
        .await;
    for _ in 0..2 {
        service
            .apply_timeline_events_for_room(CLIENT_ID, &room, &[original()])
            .await
            .expect("incomplete reconciliation is recoverable");
        assert_eq!(bodies(&service).await, ["edited needle"]);
    }
    assert_eq!(relation_requests(&server).await, 2);
}

#[tokio::test]
async fn original_redaction_during_lookup_cannot_be_revived() {
    let (server, room, service) = fixture().await;
    event_request(&server, Duration::from_millis(500)).await;
    Mock::given(method("GET"))
        .and(path_regex(r"/rooms/.*/relations/.*"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk": [
            edit_json("$edit", 20, "edited needle")
        ]})))
        .mount(&server)
        .await;
    let pending = service.clone();
    let lookup = tokio::spawn(async move {
        pending
            .apply_timeline_events_for_room(CLIENT_ID, &room, &[original()])
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if server
                .received_requests()
                .await
                .expect("requests")
                .iter()
                .any(|request| request.url.path().contains("/event/"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("lookup started");
    service
        .redact_event(CLIENT_ID, ROOM_ID, "$original")
        .await
        .expect("redact immediately");
    assert!(bodies(&service).await.is_empty());
    lookup.await.expect("lookup task").expect("lookup result");
    assert!(bodies(&service).await.is_empty());
}

#[tokio::test]
async fn known_legacy_edit_redaction_hides_body_even_before_its_relation_arrives() {
    for redaction_first in [false, true] {
        let service = SearchIndexService::open(schema_two_index()).expect("upgrade");
        if !redaction_first {
            service
                .apply_timeline_events(CLIENT_ID, ROOM_ID, &[edited()])
                .await
                .expect("learn edit relation");
        }
        service
            .redact_event(CLIENT_ID, ROOM_ID, "$edit")
            .await
            .expect("redact edit");
        service
            .apply_timeline_events(CLIENT_ID, ROOM_ID, &[edited(), original()])
            .await
            .expect("delayed projections");
        assert!(bodies(&service).await.is_empty());
        drop(service);
    }
}

#[tokio::test]
async fn delayed_legacy_redaction_cannot_recreate_cleared_account_or_replace_new_revision() {
    for clear_account in [false, true] {
        let service = SearchIndexService::open(schema_two_index()).expect("upgrade");
        let claim = service
            .repository
            .claim_legacy_projection(
                CLIENT_ID,
                ROOM_ID,
                vec![("$original".into(), "original needle".into())],
            )
            .await
            .expect("claim query")
            .expect("changed legacy row");
        if clear_account {
            service
                .repository
                .clear_client_index(CLIENT_ID)
                .await
                .expect("logout cleanup");
        } else {
            service
                .apply_timeline_events(CLIENT_ID, ROOM_ID, &[edited()])
                .await
                .expect("intervening projection");
        }
        service
            .repository
            .apply_mutations(vec![SearchIndexMutation::ReconcileLegacy {
                claim,
                versions: None,
            }])
            .await
            .expect("delayed original redaction response");
        let db = rusqlite::Connection::open(service.path()).expect("database");
        let redactions: usize = db
            .query_row(
                "SELECT count(*) FROM indexed_events WHERE is_redacted = 1",
                [],
                |row| row.get(0),
            )
            .expect("redaction count");
        assert_eq!(redactions, 0);
        if clear_account {
            assert!(bodies(&service).await.is_empty());
        } else {
            assert_eq!(bodies(&service).await, ["edited needle"]);
        }
    }
}

#[tokio::test]
async fn changed_legacy_row_after_large_unchanged_window_can_be_claimed() {
    let service = SearchIndexService::open(schema_two_index()).expect("upgrade");
    let mut displayed: Vec<_> = (0..64)
        .map(|i| (format!("$unrelated-{i}"), "needle".into()))
        .collect();
    displayed.push(("$original".into(), "original needle".into()));
    let claim = service
        .repository
        .claim_legacy_projection(CLIENT_ID, ROOM_ID, displayed)
        .await
        .expect("claim query")
        .expect("later changed row is eligible");
    assert_eq!(claim.event_id, "$original");
}

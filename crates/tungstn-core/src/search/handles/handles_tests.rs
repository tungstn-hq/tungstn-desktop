use std::{
    sync::{Mutex, mpsc},
    time::Duration,
};

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::{Value, json};
use wiremock::{
    Mock, Request, Respond, ResponseTemplate,
    matchers::{method, path, query_param, query_param_is_missing},
};

use crate::search::{
    HANDLE_TTL_MS, SearchIndexEvent, SearchIndexMutation, SearchIndexService, SearchResult,
    SearchRoomEncryption, SearchRoomInfo, SearchScope, now_ms,
};

use super::{SearchHandleKind, SearchHandleState};

const SEARCH_PATH: &str = "/_matrix/client/v3/search";
const SERVER_ROOM_ID: &str = "!public:example.org";
const FIRST_CURSOR: &str = "ttl-cursor-1";
const SECOND_CURSOR: &str = "ttl-cursor-2";

fn indexed_event(event_id: &str, timestamp: u64) -> SearchIndexEvent {
    SearchIndexEvent {
        client_id: "client".to_owned(),
        room_id: "!room:example.org".to_owned(),
        event_id: event_id.to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        origin_server_ts: timestamp,
        event_type: "m.room.message".to_owned(),
        msgtype: Some("m.text".to_owned()),
        body: "needle".to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
    }
}

fn result_ids(results: &[SearchResult]) -> Vec<&str> {
    results
        .iter()
        .map(|result| result.event_id.as_str())
        .collect()
}

fn temp_db_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-search-handle-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}

fn server_result(event_id: &str, timestamp: u64) -> Value {
    json!({
        "rank": 0.5,
        "result": {
            "content": {
                "body": "needle",
                "msgtype": "m.text"
            },
            "event_id": event_id,
            "origin_server_ts": timestamp,
            "room_id": SERVER_ROOM_ID,
            "sender": "@server:example.org",
            "type": "m.room.message"
        }
    })
}

fn server_response(count: u64, next_batch: Option<&str>, results: Vec<Value>) -> Value {
    json!({
        "search_categories": {
            "room_events": {
                "count": count,
                "next_batch": next_batch,
                "results": results
            }
        }
    })
}

struct DelayedNonterminalPage {
    arrived: Mutex<Option<mpsc::Sender<()>>>,
}

impl Respond for DelayedNonterminalPage {
    fn respond(&self, _request: &Request) -> ResponseTemplate {
        self.arrived
            .lock()
            .expect("arrival sender lock")
            .take()
            .expect("delayed responder must run once")
            .send(())
            .expect("test must wait for the continuation request");

        ResponseTemplate::new(200)
            .set_delay(Duration::from_millis(250))
            .set_body_json(server_response(
                3,
                Some(SECOND_CURSOR),
                vec![server_result("$server-200", 200)],
            ))
    }
}

async fn wait_for_request(arrived: mpsc::Receiver<()>) {
    tokio::task::spawn_blocking(move || {
        arrived
            .recv_timeout(Duration::from_secs(10))
            .expect("continuation request must reach the delayed responder");
    })
    .await
    .expect("request waiter must not panic");
}

#[tokio::test]
async fn direct_local_continuations_consume_distinct_offsets() {
    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    service
        .apply_mutations(
            [
                ("$local-300", 300),
                ("$local-200", 200),
                ("$local-100", 100),
            ]
            .into_iter()
            .map(|(event_id, timestamp)| {
                SearchIndexMutation::Upsert(indexed_event(event_id, timestamp))
            })
            .collect(),
        )
        .await
        .expect("seed local pages");

    let first = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::Room {
                room_id: "!room:example.org".to_owned(),
            },
            1,
        )
        .await
        .expect("initial local page");
    assert_eq!(result_ids(&first.results), ["$local-300"]);
    let handle = first.handle.expect("local continuation handle");

    let (left, right) = tokio::join!(
        service.search_next("client".to_owned(), handle.clone()),
        service.search_next("client".to_owned(), handle.clone()),
    );
    let pages = [
        left.expect("first local continuation"),
        right.expect("second local continuation"),
    ];
    let mut ids = pages
        .iter()
        .flat_map(|page| result_ids(&page.results))
        .collect::<Vec<_>>();
    ids.sort_unstable();
    assert_eq!(ids, ["$local-100", "$local-200"]);
    assert_eq!(pages.iter().filter(|page| page.has_more).count(), 1);
    assert_eq!(pages.iter().filter(|page| page.handle.is_some()).count(), 1);

    let expired = service
        .search_next("client".to_owned(), handle)
        .await
        .expect_err("terminal concurrent page retires the local handle");
    assert_eq!(expired.to_string(), "Search handle expired");
}

#[test]
fn pruning_removes_expired_idle_handles_and_keeps_fresh_ones() {
    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    let expired_handle = "expired-idle".to_owned();
    let fresh_handle = "fresh-idle".to_owned();
    let mut expired_state = SearchHandleState::new(
        "client".to_owned(),
        "needle".to_owned(),
        SearchScope::All,
        1,
        SearchHandleKind::Local { offset: 1 },
    );
    expired_state.created_at_ms = now_ms().saturating_sub(HANDLE_TTL_MS + 1);
    let fresh_state = SearchHandleState::new(
        "client".to_owned(),
        "needle".to_owned(),
        SearchScope::All,
        1,
        SearchHandleKind::Local { offset: 1 },
    );
    service
        .handles
        .write()
        .insert(expired_handle.clone(), expired_state);
    service
        .handles
        .write()
        .insert(fresh_handle.clone(), fresh_state);

    service.prune_expired_handles();

    let handles = service.handles.read();
    assert!(!handles.contains_key(&expired_handle));
    assert!(handles.contains_key(&fresh_handle));
}

#[tokio::test]
async fn active_continuation_crossing_ttl_keeps_its_returned_handle_usable() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            3,
            Some(FIRST_CURSOR),
            vec![server_result("$server-300", 300)],
        )))
        .expect(1)
        .mount(&server)
        .await;

    let (arrived_tx, arrived_rx) = mpsc::channel();
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", FIRST_CURSOR))
        .respond_with(DelayedNonterminalPage {
            arrived: Mutex::new(Some(arrived_tx)),
        })
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", SECOND_CURSOR))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            3,
            None,
            vec![server_result("$server-100", 100)],
        )))
        .expect(1)
        .mount(&server)
        .await;

    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    let first = service
        .search_messages(
            client.clone(),
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            1,
            vec![SearchRoomInfo {
                room_id: SERVER_ROOM_ID.to_owned(),
                encryption: SearchRoomEncryption::Unencrypted,
            }],
        )
        .await
        .expect("initial server page");
    assert_eq!(result_ids(&first.results), ["$server-300"]);
    let handle = first.handle.expect("server continuation handle");

    let active_continuation =
        service.search_messages_next(client.clone(), "client".to_owned(), handle.clone());
    let expire_while_active = async {
        wait_for_request(arrived_rx).await;
        service
            .handles
            .write()
            .get_mut(&handle)
            .expect("active handle remains stored before pruning")
            .created_at_ms = now_ms().saturating_sub(HANDLE_TTL_MS + 1);
        service.prune_expired_handles();
    };
    let (continued, ()) = tokio::join!(active_continuation, expire_while_active);
    let continued = continued.expect("active continuation completes");

    assert_eq!(result_ids(&continued.results), ["$server-200"]);
    assert!(continued.has_more);
    assert_eq!(continued.handle.as_deref(), Some(handle.as_str()));

    // Once a continuation has started, crossing the idle TTL must not allow pruning to
    // invalidate a nonterminal handle that the active request returns to its caller.
    let terminal = service
        .search_messages_next(client, "client".to_owned(), handle)
        .await
        .expect("the returned nonterminal handle must remain usable");
    assert_eq!(result_ids(&terminal.results), ["$server-100"]);
    assert!(!terminal.has_more);
    assert!(terminal.handle.is_none());
}

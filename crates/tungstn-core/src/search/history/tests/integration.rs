use std::future::pending;

use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
use serde_json::json;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path, query_param},
};

use super::*;
use crate::search::{SearchScope, now_ms};

const ROOM: &str = "!bounded:example.org";
const MESSAGES: &str = "/_matrix/client/v3/rooms/!bounded:example.org/messages";

async fn setup() -> (MatrixMockServer, Client, SearchIndexService, HistoryCrawler) {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    server
        .sync_joined_room(&client, room_id!("!bounded:example.org"))
        .await;
    Mock::given(method("GET"))
        .and(path(
            "/_matrix/client/v3/rooms/!bounded:example.org/members",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk": []})))
        .mount(&server)
        .await;
    let db = std::env::temp_dir().join(format!(
        "tungstn-search-history-http-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let service = SearchIndexService::open(db).expect("index");
    let crawler = HistoryCrawler {
        repository: service.repository.clone(),
        requests: service.requests.clone(),
    };
    (server, client, service, crawler)
}

fn message(id: &str, timestamp: u64) -> serde_json::Value {
    json!({"event_id": id, "type": "m.room.message", "sender": "@alice:example.org", "room_id": ROOM,
        "origin_server_ts": timestamp, "content": {"msgtype": "m.text", "body": "needle"}})
}

async fn ids(service: &SearchIndexService) -> Vec<String> {
    let mut ids: Vec<_> = service
        .search("client".into(), "needle".into(), SearchScope::All, 100)
        .await
        .expect("search")
        .results
        .into_iter()
        .map(|r| r.event_id)
        .collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn mixed_age_pages_resume_without_gaps_and_older_indexing_keeps_existing_messages() {
    let (server, client, service, crawler) = setup().await;
    let now = now_ms();
    let old = now - HISTORY_WINDOW_MS - 10_000;
    Mock::given(method("GET")).and(path(MESSAGES)).and(query_param("limit", "200"))
        .respond_with(move |request: &wiremock::Request| {
            let from = request.url.query_pairs().find(|(k, _)| k == "from").map(|(_, v)| v.into_owned());
            let body = if from.as_deref() == Some("older") {
                json!({"start":"older", "chunk":[message("$oldest", old-1000)], "state":[]})
            } else {
                json!({"start":"start", "end":"older", "chunk":[message("$recent", now), message("$mixed-old", old)], "state":[]})
            };
            ResponseTemplate::new(200).set_body_json(body)
        }).expect(4).mount(&server).await;
    assert_eq!(
        crawler
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("mixed page"),
        RoomCrawlPage::More
    );
    assert_eq!(ids(&service).await, ["$recent"]);
    assert_eq!(
        crawler
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("old page"),
        RoomCrawlPage::Complete
    );
    let reopened = SearchIndexService::open(service.path()).expect("restart");
    let resumed = HistoryCrawler {
        repository: reopened.repository.clone(),
        requests: service.requests.clone(),
    };
    assert_eq!(
        resumed
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("stays bounded"),
        RoomCrawlPage::Complete
    );
    assert_eq!(
        resumed
            .crawl_page(&client, "client", ROOM, true, pending())
            .await
            .expect("explicit older"),
        RoomCrawlPage::More
    );
    // A cancelled explicit job cannot turn into automatic unlimited history.
    assert_eq!(
        resumed
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("automatic stays stopped"),
        RoomCrawlPage::Complete
    );
    assert_eq!(
        resumed
            .crawl_page(&client, "client", ROOM, true, pending())
            .await
            .expect("finish older"),
        RoomCrawlPage::Complete
    );
    assert_eq!(ids(&reopened).await, ["$mixed-old", "$oldest", "$recent"]);
    assert_eq!(
        reopened
            .repository
            .load_checkpoint("client", ROOM)
            .await
            .expect("complete"),
        RoomCrawlCheckpoint::Complete
    );
}

#[tokio::test]
async fn request_cap_is_persistent_even_for_empty_pages() {
    let (server, client, service, crawler) = setup().await;
    let mut state = progress();
    state.pages = MAX_AUTOMATIC_PAGES - 1;
    service
        .repository
        .save_history_progress(
            "client",
            ROOM,
            &RoomCrawlCheckpoint::From("start".into()),
            &state,
        )
        .await
        .expect("near cap");
    Mock::given(method("GET"))
        .and(path(MESSAGES))
        .and(query_param("limit", "200"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"start":"start", "end":"next", "chunk":[], "state":[]})),
        )
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(
        crawler
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("last page"),
        RoomCrawlPage::Complete
    );
    assert_eq!(
        crawler
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("stopped"),
        RoomCrawlPage::Complete
    );
    let status = service.status("client".into(), 1).await.expect("status");
    assert_eq!(status.request_limited_rooms, 1);
    assert_eq!(status.pending_checkpoints, 0);
}

#[tokio::test]
async fn legacy_cursor_already_years_back_stops_after_one_page() {
    let (server, client, service, crawler) = setup().await;
    service
        .repository
        .store_checkpoint("client", ROOM, Some("legacy"), false)
        .await
        .expect("legacy checkpoint");
    Mock::given(method("GET")).and(path(MESSAGES)).and(query_param("from", "legacy"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"start":"legacy", "end":"older", "chunk":[message("$years-old", 1_000)], "state":[]})))
        .expect(1).mount(&server).await;
    assert_eq!(
        crawler
            .crawl_page(&client, "client", ROOM, false, pending())
            .await
            .expect("stop legacy"),
        RoomCrawlPage::Complete
    );
    assert!(ids(&service).await.is_empty());
    assert_eq!(
        service
            .status("client".into(), 1)
            .await
            .expect("status")
            .history_limited_rooms,
        1
    );
}

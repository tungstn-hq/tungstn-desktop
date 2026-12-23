use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path, query_param, query_param_is_missing},
};

use crate::search::{
    SearchIndexMutation, SearchIndexService, SearchResultSource, SearchRoomEncryption,
    SearchRoomInfo, SearchScope,
};

use super::support::*;

fn expected_request_body() -> Value {
    json!({
        "search_categories": {
            "room_events": {
                "event_context": {
                    "after_limit": 1,
                    "before_limit": 1,
                    "include_profile": true
                },
                "filter": {
                    "limit": 4,
                    "rooms": [SERVER_ROOM_ID],
                    "types": ["m.room.message"]
                },
                "keys": ["content.body"],
                "order_by": "recent",
                "search_term": "needle"
            }
        }
    })
}

#[tokio::test]
async fn combined_search_advances_both_legs_then_drains_sorted_overflow() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            3,
            Some("server-cursor"),
            vec![
                server_result("$server-700", 700),
                server_result("$server-350", 350),
            ],
        )))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", "server-cursor"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            3,
            None,
            vec![server_result("$server-250", 250)],
        )))
        .expect(1)
        .mount(&server)
        .await;

    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    service
        .apply_mutations(
            [
                ("$local-600", 600),
                ("$local-500", 500),
                ("$local-400", 400),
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
        .expect("seed local results");
    let rooms = vec![
        SearchRoomInfo {
            room_id: LOCAL_ROOM_ID.to_owned(),
            encryption: SearchRoomEncryption::Encrypted,
        },
        SearchRoomInfo {
            room_id: SERVER_ROOM_ID.to_owned(),
            encryption: SearchRoomEncryption::Unencrypted,
        },
    ];

    let first = service
        .search_messages(
            client.clone(),
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            2,
            rooms,
        )
        .await
        .expect("first combined page");
    assert_eq!(result_ids(&first), ["$server-700", "$local-600"]);
    assert_eq!(first.estimated_total, Some(9));
    assert!(first.index_incomplete);
    assert!(first.warnings.is_empty());
    let handle = first.handle.expect("combined search handle");

    let wrong_client = service
        .search_messages_next(client.clone(), "other-client".to_owned(), handle.clone())
        .await
        .expect_err("wrong client must not consume the cursor");
    assert_eq!(
        wrong_client.to_string(),
        "Search handle does not belong to this client"
    );

    let second = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("second combined page");
    assert_eq!(result_ids(&second), ["$local-500", "$local-400"]);
    assert_eq!(second.handle.as_deref(), Some(handle.as_str()));
    assert_eq!(second.estimated_total, Some(9));

    let third = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("first overflow-only page");
    assert_eq!(result_ids(&third), ["$server-350", "$local-300"]);
    assert_eq!(third.handle.as_deref(), Some(handle.as_str()));

    let fourth = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("second overflow-only page");
    assert_eq!(result_ids(&fourth), ["$server-250", "$local-200"]);
    assert_eq!(fourth.handle.as_deref(), Some(handle.as_str()));

    let terminal = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("terminal overflow page");
    assert_eq!(result_ids(&terminal), ["$local-100"]);
    assert!(terminal.handle.is_none());
    assert!(!terminal.has_more);

    let expired = service
        .search_messages_next(client, "client".to_owned(), handle)
        .await
        .expect_err("terminal page retires the handle");
    assert_eq!(expired.to_string(), "Search handle expired");

    for response in [&second, &third, &fourth, &terminal] {
        assert_eq!(response.estimated_total, Some(9));
        assert!(response.index_incomplete);
        assert!(response.warnings.is_empty());
    }
    let requests = server
        .received_requests()
        .await
        .expect("request recording should be enabled");
    let search_requests = requests
        .iter()
        .filter(|request| request.url.path() == SEARCH_PATH)
        .collect::<Vec<_>>();
    assert_eq!(search_requests.len(), 2);
    for request in search_requests {
        assert_eq!(
            request
                .body_json::<Value>()
                .expect("search request should contain JSON"),
            expected_request_body()
        );
    }
    assert_eq!(second.results[0].source, SearchResultSource::LocalE2ee);
    assert_eq!(third.results[0].source, SearchResultSource::Server);
}

#[tokio::test]
async fn combined_search_preserves_server_failure_warning_across_local_continuations() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "server unavailable"
        })))
        .expect(1)
        .mount(&server)
        .await;

    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    service
        .apply_mutations(
            [
                ("$local-500", 500),
                ("$local-400", 400),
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
        .expect("seed local results");

    let first = service
        .search_messages(
            client.clone(),
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            2,
            vec![
                SearchRoomInfo {
                    room_id: LOCAL_ROOM_ID.to_owned(),
                    encryption: SearchRoomEncryption::Encrypted,
                },
                SearchRoomInfo {
                    room_id: SERVER_ROOM_ID.to_owned(),
                    encryption: SearchRoomEncryption::Unencrypted,
                },
            ],
        )
        .await
        .expect("local partial results");

    assert_eq!(result_ids(&first), ["$local-500", "$local-400"]);
    assert_eq!(first.estimated_total, Some(5));
    assert!(first.index_incomplete);
    assert!(first.has_more);
    let handle = first.handle.clone().expect("local continuation");

    let second = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("second local page");
    assert_eq!(result_ids(&second), ["$local-300", "$local-200"]);
    assert_eq!(second.estimated_total, Some(5));
    assert_eq!(second.handle.as_deref(), Some(handle.as_str()));

    let terminal = service
        .search_messages_next(client, "client".to_owned(), handle)
        .await
        .expect("terminal overflow page");
    assert_eq!(result_ids(&terminal), ["$local-100"]);
    assert_eq!(terminal.estimated_total, Some(5));
    assert!(terminal.handle.is_none());

    for response in [&first, &second, &terminal] {
        assert_eq!(
            response
                .warnings
                .iter()
                .map(|warning| (warning.source, warning.code.as_str()))
                .collect::<Vec<_>>(),
            [(SearchResultSource::Server, "server_search_failed")]
        );
    }
}

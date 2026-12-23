use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path, query_param, query_param_is_missing},
};

use super::{
    ROOM_ID, SEARCH_PATH, ServerSearchPageRequest, fixtures::search_request_body, query_server_page,
};

fn empty_search_response(next_batch: Option<&str>) -> serde_json::Value {
    json!({
        "search_categories": {
            "room_events": {
                "count": 0,
                "next_batch": next_batch,
                "results": []
            }
        }
    })
}

#[tokio::test]
async fn server_page_forwards_the_opaque_cursor_without_changing_the_request_body() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "search_categories": {
                "room_events": {
                    "count": 9,
                    "next_batch": "cursor-one",
                    "results": []
                }
            }
        })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", "cursor-one"))
        .respond_with(ResponseTemplate::new(200).set_body_json(empty_search_response(None)))
        .expect(1)
        .mount(&server)
        .await;
    let rooms = vec![ROOM_ID.to_owned()];

    let first = query_server_page(
        client.clone(),
        ServerSearchPageRequest {
            query: "needle",
            rooms: &rooms,
            limit: 10,
            next_batch: None,
        },
    )
    .await
    .expect("initial server page");
    assert_eq!(first.next_batch.as_deref(), Some("cursor-one"));
    assert_eq!(first.estimated_total, Some(9));

    let terminal = query_server_page(
        client,
        ServerSearchPageRequest {
            query: "needle",
            rooms: &rooms,
            limit: 10,
            next_batch: first.next_batch,
        },
    )
    .await
    .expect("terminal server page");
    assert!(terminal.next_batch.is_none());
    assert_eq!(terminal.estimated_total, Some(0));

    let expected_body = search_request_body("needle", &rooms, 10);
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
                .body_json::<serde_json::Value>()
                .expect("search request should contain JSON"),
            expected_body
        );
    }
}

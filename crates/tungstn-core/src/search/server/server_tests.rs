use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path, query_param_is_missing},
};

use super::{
    super::{CoreError, SearchResultSource},
    ServerSearchPageRequest, query_server_page,
};

mod fixtures;
mod pagination;

use fixtures::{
    assert_is_replacement_event, replacement_event, room_message_event, search_request_body,
    search_response,
};

const SEARCH_PATH: &str = "/_matrix/client/v3/search";
const ROOM_ID: &str = "!alpha:example.org";

#[tokio::test]
async fn server_page_preserves_the_matrix_request_and_projects_valid_results() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rooms = vec![
        ROOM_ID.to_owned(),
        "!beta:example.org".to_owned(),
        ROOM_ID.to_owned(),
    ];
    let expected_body = search_request_body("  needle + raw  ", &rooms, 7);
    let replacement_context = replacement_event(
        "$before-edit:example.org",
        "@bob:example.org",
        900,
        "edited context",
    );
    let replacement_hit = replacement_event(
        "$replacement:example.org",
        "@eve:example.org",
        2_500,
        "edited needle",
    );
    assert_is_replacement_event(&replacement_context);
    assert_is_replacement_event(&replacement_hit);
    let first_result = json!({
        "context": {
            "events_after": [
                room_message_event(
                    "$after:example.org",
                    ROOM_ID,
                    "@carol:example.org",
                    1_200,
                    "m.text",
                    "after context"
                )
            ],
            "events_before": [
                room_message_event(
                    "$before:example.org",
                    ROOM_ID,
                    "@bob:example.org",
                    800,
                    "m.text",
                    "before context"
                ),
                replacement_context,
                {
                    "content": {
                        "body": "malformed context",
                        "msgtype": "m.text"
                    },
                    "type": "m.room.message"
                }
            ],
            "profile_info": {
                "@alice:example.org": {
                    "avatar_url": "mxc://example.org/alice",
                    "displayname": "Historical Alice"
                }
            }
        },
        "rank": 0.25,
        "result": room_message_event(
            "$older:example.org",
            ROOM_ID,
            "@alice:example.org",
            1_000,
            "m.notice",
            "older needle"
        )
    });
    let second_result = json!({
        "rank": 0.75,
        "result": room_message_event(
            "$newer:example.org",
            "!beta:example.org",
            "@dana:example.org",
            3_000,
            "m.text",
            "newer needle"
        )
    });
    let response = search_response(
        41,
        Some("opaque /+? cursor"),
        vec![
            json!({ "rank": 1.0 }),
            first_result,
            json!({
                "rank": 0.9,
                "result": {
                    "content": {
                        "body": "malformed hit",
                        "msgtype": "m.text"
                    },
                    "type": "m.room.message"
                }
            }),
            json!({
                "rank": 0.8,
                "result": room_message_event(
                    "$image:example.org",
                    ROOM_ID,
                    "@eve:example.org",
                    2_000,
                    "m.image",
                    "needle image"
                )
            }),
            json!({
                "rank": 0.79,
                "result": replacement_hit
            }),
            second_result,
            json!({
                "rank": 0.1,
                "result": room_message_event(
                    "$blank:example.org",
                    ROOM_ID,
                    "@frank:example.org",
                    4_000,
                    "m.text",
                    "   "
                )
            }),
        ],
    );
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(response))
        .expect(1)
        .mount(&server)
        .await;

    let page = query_server_page(
        client,
        ServerSearchPageRequest {
            query: "  needle + raw  ",
            rooms: &rooms,
            limit: 7,
            next_batch: None,
        },
    )
    .await
    .expect("server search");

    let requests = server
        .received_requests()
        .await
        .expect("request recording should be enabled");
    let request = requests
        .iter()
        .find(|request| request.url.path() == SEARCH_PATH)
        .expect("search request");
    assert_eq!(
        request
            .body_json::<Value>()
            .expect("search request should contain JSON"),
        expected_body
    );
    assert_eq!(page.estimated_total, Some(41));
    assert_eq!(page.next_batch.as_deref(), Some("opaque /+? cursor"));
    assert_eq!(
        page.results
            .iter()
            .map(|result| result.event_id.as_str())
            .collect::<Vec<_>>(),
        ["$older:example.org", "$newer:example.org"]
    );

    let first = &page.results[0];
    assert_eq!(first.room_id, ROOM_ID);
    assert_eq!(first.sender_id, "@alice:example.org");
    assert_eq!(
        first.sender_display_name.as_deref(),
        Some("Historical Alice")
    );
    assert_eq!(
        first.sender_avatar_url.as_deref(),
        Some("mxc://example.org/alice")
    );
    assert_eq!(first.timestamp, 1_000);
    assert_eq!(first.body_preview, "older needle");
    assert_eq!(first.rank, Some(0.25));
    assert_eq!(first.source, SearchResultSource::Server);
    assert!(!first.context_partial);
    assert_eq!(first.context_before.len(), 1);
    assert_eq!(first.context_before[0].event_id, "$before:example.org");
    assert_eq!(first.context_before[0].sender_id, "@bob:example.org");
    assert_eq!(first.context_before[0].timestamp, 800);
    assert_eq!(first.context_before[0].body_preview, "before context");
    assert_eq!(first.context_after.len(), 1);
    assert_eq!(first.context_after[0].event_id, "$after:example.org");
}

#[tokio::test]
async fn empty_server_room_set_skips_the_matrix_request() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;

    let page = query_server_page(
        client,
        ServerSearchPageRequest {
            query: "needle",
            rooms: &[],
            limit: 10,
            next_batch: Some("discarded-cursor".to_owned()),
        },
    )
    .await
    .expect("empty room search");

    assert!(page.results.is_empty());
    assert!(page.next_batch.is_none());
    assert_eq!(page.estimated_total, Some(0));
    assert!(
        server
            .received_requests()
            .await
            .expect("request recording should be enabled")
            .is_empty()
    );
}

#[tokio::test]
async fn invalid_server_room_id_fails_before_the_matrix_request() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;

    let error = query_server_page(
        client,
        ServerSearchPageRequest {
            query: "needle",
            rooms: &["not-a-room-id".to_owned()],
            limit: 10,
            next_batch: None,
        },
    )
    .await
    .expect_err("invalid room ID should fail");

    assert!(matches!(error, CoreError::Other(_)));
    assert!(
        server
            .received_requests()
            .await
            .expect("request recording should be enabled")
            .is_empty()
    );
}

#[tokio::test]
async fn matrix_server_search_failure_keeps_the_core_error_mapping() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "deterministic search failure"
        })))
        .expect(1)
        .mount(&server)
        .await;

    let error = query_server_page(
        client,
        ServerSearchPageRequest {
            query: "needle",
            rooms: &[ROOM_ID.to_owned()],
            limit: 10,
            next_batch: None,
        },
    )
    .await
    .expect_err("server failure should propagate");

    assert!(matches!(
        error,
        CoreError::MatrixApi {
            kind,
            code: Some(code),
            msg
        } if kind == "M_UNKNOWN" && code == "500" && msg == "deterministic search failure"
    ));
}

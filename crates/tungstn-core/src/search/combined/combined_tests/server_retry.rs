use std::sync::atomic::{AtomicUsize, Ordering};

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use serde_json::json;
use wiremock::{
    Mock, Request, Respond, ResponseTemplate,
    matchers::{method, path, query_param, query_param_is_missing},
};

use super::{
    support::{
        LOCAL_ROOM_ID, SEARCH_PATH, SERVER_ROOM_ID, server_response, server_result, temp_db_path,
    },
    *,
};
use crate::search::{SearchIndexService, SearchRoomEncryption, SearchRoomInfo, SearchScope};

const OPAQUE_CURSOR: &str = "opaque /+? cursor";
const REPLACEMENT_CURSOR: &str = "replacement /+? cursor";

#[test]
fn failed_server_continuation_preserves_opaque_cursor_until_successful_replacement() {
    let failed = resolve_next_page(
        1,
        CombinedCursor {
            local_offset: None,
            server_next_batch: Some(OPAQUE_CURSOR.to_owned()),
            server_rooms: vec![SERVER_ROOM_ID.to_owned()],
            overflow: Vec::new(),
            estimated_total: Some(7),
            warnings: Vec::new(),
        },
        LocalLegResult::NotRequested,
        ServerLegResult::Failed(CoreError::msg("server unavailable")),
    )
    .expect("failed optional server leg remains a partial success");

    assert!(failed.results.is_empty());
    assert_eq!(failed.estimated_total, Some(7));
    assert_eq!(
        failed.warnings,
        [search_warning(
            SearchResultSource::Server,
            "server_search_failed"
        )]
    );
    let failed_cursor = failed.next_cursor.expect("failed token remains retryable");
    assert_eq!(failed_cursor.server_next_batch(), Some(OPAQUE_CURSOR));

    let failed_again = resolve_next_page(
        1,
        failed_cursor,
        LocalLegResult::NotRequested,
        ServerLegResult::Failed(CoreError::msg("server still unavailable")),
    )
    .expect("repeated failure remains retryable");
    assert_eq!(failed_again.warnings.len(), 1);
    let retry_cursor = failed_again
        .next_cursor
        .expect("repeated failure preserves the same cursor");
    assert_eq!(retry_cursor.server_next_batch(), Some(OPAQUE_CURSOR));

    let recovered = resolve_next_page(
        1,
        retry_cursor,
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: Vec::new(),
            next_batch: Some(REPLACEMENT_CURSOR.to_owned()),
            estimated_total: None,
        }),
    )
    .expect("successful retry");
    let replacement_cursor = recovered
        .next_cursor
        .expect("successful nonterminal retry replaces the cursor");
    assert_eq!(
        replacement_cursor.server_next_batch(),
        Some(REPLACEMENT_CURSOR)
    );

    let terminal = resolve_next_page(
        1,
        replacement_cursor,
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: vec![search_result(
                "$server-terminal",
                100,
                SearchResultSource::Server,
            )],
            next_batch: None,
            estimated_total: Some(8),
        }),
    )
    .expect("successful terminal retry");
    assert_eq!(result_ids(&terminal.results), ["$server-terminal"]);
    assert_eq!(terminal.estimated_total, Some(7));
    assert_eq!(terminal.warnings.len(), 1);
    assert!(terminal.next_cursor.is_none());
}

struct FailOnceThenReplacementPage {
    attempts: AtomicUsize,
}

impl Respond for FailOnceThenReplacementPage {
    fn respond(&self, _request: &Request) -> ResponseTemplate {
        if self.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
            return ResponseTemplate::new(500).set_body_json(json!({
                "errcode": "M_UNKNOWN",
                "error": "server unavailable"
            }));
        }

        ResponseTemplate::new(200).set_body_json(server_response(
            3,
            Some(REPLACEMENT_CURSOR),
            vec![server_result("$server-recovered", 150)],
        ))
    }
}

#[tokio::test]
async fn combined_search_retries_the_same_server_cursor_after_a_failed_continuation() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            3,
            Some(OPAQUE_CURSOR),
            vec![server_result("$server-initial", 200)],
        )))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", OPAQUE_CURSOR))
        .respond_with(FailOnceThenReplacementPage {
            attempts: AtomicUsize::new(0),
        })
        .expect(2)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", REPLACEMENT_CURSOR))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            3,
            None,
            vec![server_result("$server-terminal", 100)],
        )))
        .expect(1)
        .mount(&server)
        .await;

    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    let first = service
        .search_messages(
            client.clone(),
            "client".to_owned(),
            "!? -- ...".to_owned(),
            SearchScope::All,
            1,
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
        .expect("initial combined page");
    assert_eq!(result_ids(&first.results), ["$server-initial"]);
    assert_eq!(first.estimated_total, Some(3));
    let handle = first.handle.expect("server continuation handle");

    let failed = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("optional server failure remains a partial success");
    assert!(failed.results.is_empty());
    assert_eq!(failed.handle.as_deref(), Some(handle.as_str()));
    assert!(failed.has_more);
    assert_eq!(failed.estimated_total, Some(3));
    assert_eq!(
        failed
            .warnings
            .iter()
            .map(|warning| (warning.source, warning.code.as_str()))
            .collect::<Vec<_>>(),
        [
            (SearchResultSource::LocalE2ee, "local_query_unsupported"),
            (SearchResultSource::Server, "server_search_failed")
        ]
    );

    let recovered = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("explicit retry succeeds");
    assert_eq!(result_ids(&recovered.results), ["$server-recovered"]);
    assert_eq!(recovered.estimated_total, Some(3));
    assert_eq!(recovered.handle.as_deref(), Some(handle.as_str()));
    assert!(recovered.has_more);
    assert_eq!(recovered.warnings, failed.warnings);

    let terminal = service
        .search_messages_next(client.clone(), "client".to_owned(), handle.clone())
        .await
        .expect("replacement cursor reaches the terminal page");
    assert_eq!(result_ids(&terminal.results), ["$server-terminal"]);
    assert_eq!(terminal.estimated_total, Some(3));
    assert!(terminal.handle.is_none());
    assert!(!terminal.has_more);
    assert_eq!(terminal.warnings, failed.warnings);

    let expired = service
        .search_messages_next(client, "client".to_owned(), handle)
        .await
        .expect_err("successful terminal retry retires the handle");
    assert_eq!(expired.to_string(), "Search handle expired");

    let requests = server
        .received_requests()
        .await
        .expect("request recording should be enabled");
    assert_eq!(
        requests
            .iter()
            .filter(|request| {
                request.url.path() == SEARCH_PATH
                    && request
                        .url
                        .query_pairs()
                        .any(|(key, value)| key == "next_batch" && value == OPAQUE_CURSOR)
            })
            .count(),
        2
    );
    assert_eq!(
        requests
            .iter()
            .filter(|request| {
                request.url.path() == SEARCH_PATH
                    && request
                        .url
                        .query_pairs()
                        .any(|(key, value)| key == "next_batch" && value == REPLACEMENT_CURSOR)
            })
            .count(),
        1
    );
}

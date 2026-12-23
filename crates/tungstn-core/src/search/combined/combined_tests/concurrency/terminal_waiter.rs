use std::sync::mpsc;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path, query_param, query_param_is_missing},
};

use super::super::{
    result_ids,
    support::{SEARCH_PATH, server_response, server_result, temp_db_path},
};
use super::{
    combined_rooms,
    support::{SignaledDelayedPage, wait_for_delayed_request},
};
use crate::search::{SearchIndexService, SearchScope};

const TERMINAL_CURSOR: &str = "terminal-cursor";

#[tokio::test]
async fn queued_continuation_observes_terminal_handle_retirement() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            2,
            Some(TERMINAL_CURSOR),
            vec![server_result("$server-initial", 200)],
        )))
        .expect(1)
        .mount(&server)
        .await;
    let (arrived_tx, arrived_rx) = mpsc::channel();
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", TERMINAL_CURSOR))
        .respond_with(SignaledDelayedPage::new(
            arrived_tx,
            server_response(2, None, vec![server_result("$server-terminal", 100)]),
        ))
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
            combined_rooms(),
        )
        .await
        .expect("initial combined page");
    assert_eq!(result_ids(&first.results), ["$server-initial"]);
    let handle = first.handle.expect("terminal continuation handle");

    let first_service = service.clone();
    let first_client = client.clone();
    let first_handle = handle.clone();
    let first_task = tokio::spawn(async move {
        first_service
            .search_messages_next(first_client, "client".to_owned(), first_handle)
            .await
    });
    wait_for_delayed_request(arrived_rx).await;

    let second_service = service.clone();
    let second_handle = handle.clone();
    let second_task = tokio::spawn(async move {
        second_service
            .search_messages_next(client, "client".to_owned(), second_handle)
            .await
    });
    tokio::task::yield_now().await;

    let (first_outcome, second_outcome) = tokio::join!(first_task, second_task);
    let outcomes = [
        first_outcome.expect("first continuation task must not panic"),
        second_outcome.expect("queued continuation task must not panic"),
    ];
    let pages = outcomes
        .iter()
        .filter_map(|outcome| outcome.as_ref().ok())
        .collect::<Vec<_>>();
    assert_eq!(pages.len(), 1, "exactly one continuation must succeed");
    assert_eq!(result_ids(&pages[0].results), ["$server-terminal"]);
    assert!(!pages[0].has_more);
    assert!(pages[0].handle.is_none());

    let errors = outcomes
        .iter()
        .filter_map(|outcome| outcome.as_ref().err())
        .collect::<Vec<_>>();
    assert_eq!(errors.len(), 1, "the queued continuation must fail");
    assert_eq!(errors[0].to_string(), "Search handle expired");

    let requests = server
        .received_requests()
        .await
        .expect("request recording should be enabled");
    let continuation_request_count = requests
        .iter()
        .filter(|request| {
            request.url.path() == SEARCH_PATH
                && request
                    .url
                    .query_pairs()
                    .any(|(key, value)| key == "next_batch" && value == TERMINAL_CURSOR)
        })
        .count();
    assert_eq!(continuation_request_count, 1);
}

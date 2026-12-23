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

#[tokio::test]
async fn different_combined_handles_advance_independently() {
    let slow_server = MatrixMockServer::new().await;
    let slow_client = slow_server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            2,
            Some("slow-cursor"),
            vec![server_result("$slow-initial", 200)],
        )))
        .expect(1)
        .mount(&slow_server)
        .await;
    let (arrived_tx, arrived_rx) = mpsc::channel();
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", "slow-cursor"))
        .respond_with(SignaledDelayedPage::new(
            arrived_tx,
            server_response(2, None, vec![server_result("$slow-terminal", 100)]),
        ))
        .expect(1)
        .mount(&slow_server)
        .await;

    let fast_server = MatrixMockServer::new().await;
    let fast_client = fast_server.client_builder().build().await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param_is_missing("next_batch"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            2,
            Some("fast-cursor"),
            vec![server_result("$fast-initial", 200)],
        )))
        .expect(1)
        .mount(&fast_server)
        .await;
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", "fast-cursor"))
        .respond_with(ResponseTemplate::new(200).set_body_json(server_response(
            2,
            None,
            vec![server_result("$fast-terminal", 100)],
        )))
        .expect(1)
        .mount(&fast_server)
        .await;

    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    let slow_first = service
        .search_messages(
            slow_client.clone(),
            "client".to_owned(),
            "slow needle".to_owned(),
            SearchScope::All,
            1,
            combined_rooms(),
        )
        .await
        .expect("initial slow page");
    let slow_handle = slow_first.handle.expect("slow continuation handle");

    let fast_first = service
        .search_messages(
            fast_client.clone(),
            "client".to_owned(),
            "fast needle".to_owned(),
            SearchScope::All,
            1,
            combined_rooms(),
        )
        .await
        .expect("initial fast page");
    let fast_handle = fast_first.handle.expect("fast continuation handle");

    let slow_service = service.clone();
    let mut slow_task = tokio::spawn(async move {
        slow_service
            .search_messages_next(slow_client, "client".to_owned(), slow_handle)
            .await
    });
    wait_for_delayed_request(arrived_rx).await;

    let fast_page = tokio::select! {
        fast = service.search_messages_next(
            fast_client,
            "client".to_owned(),
            fast_handle,
        ) => fast.expect("different handle advances while slow handle is in flight"),
        slow = &mut slow_task => {
            panic!("slow handle completed before the independent fast handle: {slow:?}");
        }
    };
    assert_eq!(result_ids(&fast_page.results), ["$fast-terminal"]);
    assert!(!fast_page.has_more);

    let slow_page = slow_task
        .await
        .expect("slow task must not panic")
        .expect("slow continuation succeeds");
    assert_eq!(result_ids(&slow_page.results), ["$slow-terminal"]);
    assert!(!slow_page.has_more);
}

use std::time::Duration;

use matrix_sdk::test_utils::mocks::MatrixMockServer;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path, query_param, query_param_is_missing},
};

use super::super::{
    result_ids,
    support::{SEARCH_PATH, server_response, server_result, temp_db_path},
};
use super::combined_rooms;
use crate::search::{SearchIndexService, SearchScope};

const FIRST_CURSOR: &str = "concurrent-cursor-1";
const SECOND_CURSOR: &str = "concurrent-cursor-2";

#[tokio::test]
async fn concurrent_combined_continuations_consume_distinct_pages_in_order() {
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
    Mock::given(method("POST"))
        .and(path(SEARCH_PATH))
        .and(query_param("next_batch", FIRST_CURSOR))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(100))
                .set_body_json(server_response(
                    3,
                    Some(SECOND_CURSOR),
                    vec![server_result("$server-200", 200)],
                )),
        )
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
            combined_rooms(),
        )
        .await
        .expect("initial combined page");
    assert_eq!(result_ids(&first.results), ["$server-300"]);
    assert_eq!(first.estimated_total, Some(3));
    let handle = first.handle.expect("combined continuation handle");

    let (left, right) = tokio::join!(
        service.search_messages_next(client.clone(), "client".to_owned(), handle.clone()),
        service.search_messages_next(client.clone(), "client".to_owned(), handle.clone()),
    );
    let pages = [
        left.expect("first concurrent continuation"),
        right.expect("second concurrent continuation"),
    ];

    let mut ids = pages
        .iter()
        .flat_map(|page| result_ids(&page.results))
        .collect::<Vec<_>>();
    ids.sort_unstable();
    assert_eq!(ids, ["$server-100", "$server-200"]);

    let continuing = pages
        .iter()
        .find(|page| page.has_more)
        .expect("one continuation remains active");
    assert_eq!(result_ids(&continuing.results), ["$server-200"]);
    assert_eq!(continuing.handle.as_deref(), Some(handle.as_str()));

    let terminal = pages
        .iter()
        .find(|page| !page.has_more)
        .expect("one continuation is terminal");
    assert_eq!(result_ids(&terminal.results), ["$server-100"]);
    assert!(terminal.handle.is_none());

    for page in &pages {
        assert_eq!(page.estimated_total, Some(3));
        assert!(page.index_incomplete);
        assert!(page.warnings.is_empty());
    }

    let expired = service
        .search_messages_next(client, "client".to_owned(), handle)
        .await
        .expect_err("terminal concurrent page retires the handle");
    assert_eq!(expired.to_string(), "Search handle expired");

    let requests = server
        .received_requests()
        .await
        .expect("request recording should be enabled");
    let cursors = requests
        .iter()
        .filter(|request| request.url.path() == SEARCH_PATH)
        .map(|request| {
            request
                .url
                .query_pairs()
                .find_map(|(key, value)| (key == "next_batch").then(|| value.into_owned()))
        })
        .collect::<Vec<_>>();
    assert_eq!(
        cursors,
        [
            None,
            Some(FIRST_CURSOR.to_owned()),
            Some(SECOND_CURSOR.to_owned())
        ]
    );
}

use super::*;

mod concurrency;
mod metadata;
mod pagination;
mod server_retry;
mod support;

fn search_result(event_id: &str, timestamp: u64, source: SearchResultSource) -> SearchResult {
    SearchResult {
        event_id: event_id.to_owned(),
        room_id: "!room:example.org".to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
        timestamp,
        body_preview: "body".to_owned(),
        rank: None,
        source,
        context_before: Vec::new(),
        context_after: Vec::new(),
        context_partial: false,
    }
}

fn result_ids(results: &[SearchResult]) -> Vec<&str> {
    results
        .iter()
        .map(|result| result.event_id.as_str())
        .collect()
}

#[test]
fn combined_page_orders_ties_and_advances_by_the_fetched_local_count() {
    let page = resolve_next_page(
        3,
        CombinedCursor {
            local_offset: Some(41),
            server_next_batch: Some("previous-server-cursor".to_owned()),
            server_rooms: vec!["!server:example.org".to_owned()],
            overflow: vec![search_result("$carried", 400, SearchResultSource::Server)],
            estimated_total: None,
            warnings: Vec::new(),
        },
        LocalLegResult::Page(LocalSearchPage {
            results: vec![
                search_result("$tie-a", 500, SearchResultSource::LocalE2ee),
                search_result("$local", 300, SearchResultSource::LocalE2ee),
            ],
            has_more: true,
            estimated_total: 7,
        }),
        ServerLegResult::Page(ServerSearchPage {
            results: vec![
                search_result("$tie-z", 500, SearchResultSource::Server),
                search_result("$server", 200, SearchResultSource::Server),
            ],
            next_batch: Some("server-next".to_owned()),
            estimated_total: Some(10),
        }),
    )
    .expect("combined page");

    assert_eq!(result_ids(&page.results), ["$tie-z", "$tie-a", "$carried"]);
    assert_eq!(page.estimated_total, Some(17));
    assert!(page.warnings.is_empty());

    let cursor = page.next_cursor.expect("continuation cursor");
    assert_eq!(result_ids(&cursor.overflow), ["$local", "$server"]);
    assert_eq!(cursor.local_offset(), Some(43));
    assert_eq!(cursor.server_next_batch(), Some("server-next"));
    assert_eq!(cursor.server_rooms(), ["!server:example.org"]);
}

#[test]
fn combined_page_keeps_local_results_when_server_fails() {
    let page = resolve_initial_page(
        10,
        Vec::new(),
        LocalLegResult::Page(LocalSearchPage {
            results: vec![search_result("$local", 200, SearchResultSource::LocalE2ee)],
            has_more: true,
            estimated_total: 3,
        }),
        ServerLegResult::Failed(CoreError::msg("server unavailable")),
    )
    .expect("combined page");

    assert_eq!(result_ids(&page.results), ["$local"]);
    assert_eq!(
        page.warnings,
        vec![search_warning(
            SearchResultSource::Server,
            "server_search_failed"
        )]
    );
    let cursor = page.next_cursor.expect("local continuation");
    assert_eq!(cursor.local_offset(), Some(1));
    assert_eq!(cursor.server_next_batch(), None);
}

#[test]
fn combined_page_can_return_server_results_when_local_query_is_unsupported() {
    let page = resolve_initial_page(
        10,
        vec!["!server:example.org".to_owned()],
        LocalLegResult::SkippedUnsupportedQuery,
        ServerLegResult::Page(ServerSearchPage {
            results: vec![search_result("$server", 300, SearchResultSource::Server)],
            next_batch: Some("next".to_owned()),
            estimated_total: Some(5),
        }),
    )
    .expect("combined page");

    assert_eq!(result_ids(&page.results), ["$server"]);
    assert_eq!(
        page.warnings,
        vec![search_warning(
            SearchResultSource::LocalE2ee,
            "local_query_unsupported"
        )]
    );
    let cursor = page.next_cursor.expect("server continuation");
    assert_eq!(cursor.local_offset(), None);
    assert_eq!(cursor.server_next_batch(), Some("next"));
}

#[test]
fn combined_page_fails_required_local_failure() {
    let error = resolve_initial_page(
        10,
        Vec::new(),
        LocalLegResult::Failed(CoreError::msg("local failed")),
        ServerLegResult::Page(ServerSearchPage {
            results: vec![search_result("$server", 300, SearchResultSource::Server)],
            next_batch: None,
            estimated_total: Some(1),
        }),
    )
    .expect_err("required local failure");

    assert_eq!(error.to_string(), "local failed");
}

#[test]
fn combined_page_drains_overflow_without_fetching_inactive_legs() {
    let first = resolve_initial_page(
        1,
        Vec::new(),
        LocalLegResult::Page(LocalSearchPage {
            results: vec![
                search_result("$newer", 300, SearchResultSource::LocalE2ee),
                search_result("$older", 200, SearchResultSource::LocalE2ee),
            ],
            has_more: false,
            estimated_total: 2,
        }),
        ServerLegResult::NotRequested,
    )
    .expect("initial page");
    assert_eq!(result_ids(&first.results), ["$newer"]);

    let terminal = resolve_next_page(
        1,
        first.next_cursor.expect("overflow cursor"),
        LocalLegResult::NotRequested,
        ServerLegResult::NotRequested,
    )
    .expect("overflow page");

    assert_eq!(result_ids(&terminal.results), ["$older"]);
    assert!(terminal.next_cursor.is_none());
}

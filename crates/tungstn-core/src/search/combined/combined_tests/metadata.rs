use super::*;

#[test]
fn combined_page_totals_saturate_and_single_legs_pass_through() {
    let saturated = resolve_initial_page(
        1,
        Vec::new(),
        LocalLegResult::Page(LocalSearchPage {
            results: Vec::new(),
            has_more: false,
            estimated_total: u64::MAX,
        }),
        ServerLegResult::Page(ServerSearchPage {
            results: Vec::new(),
            next_batch: None,
            estimated_total: Some(1),
        }),
    )
    .expect("saturated total");
    assert_eq!(saturated.estimated_total, Some(u64::MAX));

    let local_only = resolve_initial_page(
        1,
        Vec::new(),
        LocalLegResult::Page(LocalSearchPage {
            results: Vec::new(),
            has_more: false,
            estimated_total: 13,
        }),
        ServerLegResult::NotRequested,
    )
    .expect("local-only total");
    assert_eq!(local_only.estimated_total, Some(13));

    let no_legs = resolve_initial_page(
        1,
        Vec::new(),
        LocalLegResult::NotRequested,
        ServerLegResult::NotRequested,
    )
    .expect("no-leg total");
    assert_eq!(no_legs.estimated_total, None);
}

#[test]
fn combined_page_keeps_the_first_known_total_through_terminal_overflow() {
    let first = resolve_initial_page(
        1,
        vec!["!server:example.org".to_owned()],
        LocalLegResult::Page(LocalSearchPage {
            results: vec![search_result(
                "$local-400",
                400,
                SearchResultSource::LocalE2ee,
            )],
            has_more: false,
            estimated_total: 7,
        }),
        ServerLegResult::Page(ServerSearchPage {
            results: vec![search_result(
                "$server-300",
                300,
                SearchResultSource::Server,
            )],
            next_batch: Some("server-1".to_owned()),
            estimated_total: Some(10),
        }),
    )
    .expect("initial page");
    assert_eq!(result_ids(&first.results), ["$local-400"]);
    assert_eq!(first.estimated_total, Some(17));

    let missing_count = resolve_next_page(
        1,
        first.next_cursor.expect("first cursor"),
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: vec![search_result(
                "$server-200",
                200,
                SearchResultSource::Server,
            )],
            next_batch: Some("server-2".to_owned()),
            estimated_total: None,
        }),
    )
    .expect("missing-count page");
    assert_eq!(result_ids(&missing_count.results), ["$server-300"]);
    assert_eq!(missing_count.estimated_total, Some(17));

    let changed_count = resolve_next_page(
        1,
        missing_count.next_cursor.expect("second cursor"),
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: vec![search_result(
                "$server-100",
                100,
                SearchResultSource::Server,
            )],
            next_batch: None,
            estimated_total: Some(12),
        }),
    )
    .expect("changed-count page");
    assert_eq!(result_ids(&changed_count.results), ["$server-200"]);
    assert_eq!(changed_count.estimated_total, Some(17));

    let terminal = resolve_next_page(
        1,
        changed_count.next_cursor.expect("overflow cursor"),
        LocalLegResult::NotRequested,
        ServerLegResult::NotRequested,
    )
    .expect("terminal overflow page");
    assert_eq!(result_ids(&terminal.results), ["$server-100"]);
    assert_eq!(terminal.estimated_total, Some(17));
    assert!(terminal.next_cursor.is_none());
}

#[test]
fn combined_page_adopts_a_total_when_the_initial_estimate_is_missing() {
    let first = resolve_initial_page(
        1,
        vec!["!server:example.org".to_owned()],
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: Vec::new(),
            next_batch: Some("server-next".to_owned()),
            estimated_total: None,
        }),
    )
    .expect("initial page");
    assert_eq!(first.estimated_total, None);

    let terminal = resolve_next_page(
        1,
        first.next_cursor.expect("server cursor"),
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: Vec::new(),
            next_batch: None,
            estimated_total: Some(12),
        }),
    )
    .expect("first-known total page");
    assert_eq!(terminal.estimated_total, Some(12));
    assert!(terminal.next_cursor.is_none());
}

#[test]
fn combined_page_orders_local_then_server_warnings() {
    let page = resolve_initial_page(
        10,
        Vec::new(),
        LocalLegResult::SkippedUnsupportedQuery,
        ServerLegResult::Failed(CoreError::msg("server unavailable")),
    )
    .expect("warning page");

    assert_eq!(
        page.warnings
            .iter()
            .map(|warning| (warning.source, warning.code.as_str()))
            .collect::<Vec<_>>(),
        [
            (SearchResultSource::LocalE2ee, "local_query_unsupported"),
            (SearchResultSource::Server, "server_search_failed")
        ]
    );
    assert!(page.results.is_empty());
    assert_eq!(page.estimated_total, None);
    assert!(page.next_cursor.is_none());
}

#[test]
fn combined_page_keeps_first_seen_warning_order_across_failure_and_retry() {
    let first = resolve_initial_page(
        10,
        vec!["!server:example.org".to_owned()],
        LocalLegResult::SkippedUnsupportedQuery,
        ServerLegResult::Page(ServerSearchPage {
            results: Vec::new(),
            next_batch: Some("server-next".to_owned()),
            estimated_total: Some(1),
        }),
    )
    .expect("initial warning page");

    let failed = resolve_next_page(
        10,
        first.next_cursor.expect("server cursor"),
        LocalLegResult::NotRequested,
        ServerLegResult::Failed(CoreError::msg("server unavailable")),
    )
    .expect("retryable warning page");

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

    let terminal = resolve_next_page(
        10,
        failed.next_cursor.expect("failed cursor remains retryable"),
        LocalLegResult::NotRequested,
        ServerLegResult::Page(ServerSearchPage {
            results: Vec::new(),
            next_batch: None,
            estimated_total: Some(1),
        }),
    )
    .expect("successful terminal retry");
    assert_eq!(terminal.warnings, failed.warnings);
    assert!(terminal.next_cursor.is_none());
}

#[test]
fn warning_merge_preserves_existing_order_and_removes_exact_duplicates() {
    let server_warning = search_warning(SearchResultSource::Server, "server_search_failed");
    let local_warning = search_warning(SearchResultSource::LocalE2ee, "local_query_unsupported");
    let mut warnings = vec![server_warning.clone()];

    merge_warnings(&mut warnings, vec![local_warning.clone(), server_warning]);

    assert_eq!(
        warnings,
        [
            search_warning(SearchResultSource::Server, "server_search_failed"),
            local_warning
        ]
    );
}

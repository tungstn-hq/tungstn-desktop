use rusqlite::params;

use crate::error::{CoreError, SearchHandleError};
use crate::search::{
    SearchIndexEvent, SearchIndexMutation, SearchIndexService, SearchResult, SearchResultSource,
    SearchScope, build_fts_query, db::open_connection,
};

use super::temp_db_path;

fn indexed_event(
    client_id: &str,
    room_id: &str,
    event_id: &str,
    origin_server_ts: u64,
    body: &str,
) -> SearchIndexEvent {
    SearchIndexEvent {
        client_id: client_id.to_owned(),
        room_id: room_id.to_owned(),
        event_id: event_id.to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        origin_server_ts,
        event_type: "m.room.message".to_owned(),
        msgtype: Some("m.text".to_owned()),
        body: body.to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
    }
}

fn result_ids(results: &[SearchResult]) -> Vec<&str> {
    results
        .iter()
        .map(|result| result.event_id.as_str())
        .collect()
}

#[test]
fn fts_query_preparation_preserves_prefix_and_term_policy() {
    assert_eq!(build_fts_query(""), None);
    assert_eq!(build_fts_query("!? -- ..."), None);
    assert_eq!(
        build_fts_query("hello: world?").as_deref(),
        Some("\"hello\"* AND \"world\"*")
    );
    assert_eq!(
        build_fts_query("snake_case --well-known--").as_deref(),
        Some("\"snake_case\"* AND \"well-known\"*")
    );

    let input = (0..18)
        .map(|index| format!("term{index}"))
        .collect::<Vec<_>>()
        .join(" ");
    let expected = (0..16)
        .map(|index| format!("\"term{index}\"*"))
        .collect::<Vec<_>>()
        .join(" AND ");
    assert_eq!(build_fts_query(&input), Some(expected));
}

#[tokio::test]
async fn local_query_filters_orders_hydrates_and_survives_reopen() {
    let path = temp_db_path("local-contract");
    let service = SearchIndexService::open(path.clone()).expect("open index");
    let long_body = format!("needle {}", "é".repeat(510));
    let mut newest = indexed_event("client", "!target:example.org", "$new", 2_000, &long_body);
    newest.sender_id = "@new:example.org".to_owned();
    newest.sender_display_name = Some("Newest sender".to_owned());
    newest.sender_avatar_url = Some("mxc://example.org/new".to_owned());
    let mut tie_z = indexed_event(
        "client",
        "!target:example.org",
        "$tie-z",
        1_000,
        "needle short",
    );
    tie_z.sender_id = "@tie-z:example.org".to_owned();
    let mut after = indexed_event(
        "client",
        "!target:example.org",
        "$after",
        3_000,
        "plain after context",
    );
    after.sender_id = "@after:example.org".to_owned();

    service
        .apply_mutations(vec![
            SearchIndexMutation::Upsert(indexed_event(
                "other-client",
                "!target:example.org",
                "$other-client-hit",
                8_000,
                "needle foreign client",
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!other:example.org",
                "$other-room-hit",
                7_000,
                "needle foreign room",
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!target:example.org",
                "$tie-a",
                1_000,
                "needle needle needle needle needle needle",
            )),
            SearchIndexMutation::Upsert(after),
            SearchIndexMutation::Upsert(newest),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!target:example.org",
                "$redacted-hit",
                9_000,
                "needle redacted hit",
            )),
            SearchIndexMutation::Upsert(tie_z),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!target:example.org",
                "$redacted-before",
                900,
                "redacted before context",
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!target:example.org",
                "$before",
                800,
                "plain before context",
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!target:example.org",
                "$redacted-after",
                2_500,
                "redacted after context",
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "other-client",
                "!target:example.org",
                "$other-client-context",
                2_600,
                "foreign client context",
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!other:example.org",
                "$other-room-context",
                2_700,
                "foreign room context",
            )),
        ])
        .await
        .expect("seed local-search rows");

    let conn = open_connection(service.path()).expect("open seeded database");
    for event_id in ["$redacted-hit", "$redacted-before", "$redacted-after"] {
        conn.execute(
            "UPDATE indexed_events
             SET is_redacted = 1
             WHERE client_id = 'client'
               AND room_id = '!target:example.org'
               AND event_id = ?1",
            params![event_id],
        )
        .expect("retain stale FTS row while marking source row redacted");
    }
    drop(conn);
    drop(service);

    let reopened = SearchIndexService::open(path).expect("reopen index");
    let fts_query = build_fts_query("needle").expect("supported query");
    let room_page = reopened
        .query_local_page(
            "client".to_owned(),
            fts_query.clone(),
            SearchScope::Room {
                room_id: "!target:example.org".to_owned(),
            },
            10,
            0,
        )
        .await
        .expect("query target room");

    assert_eq!(result_ids(&room_page.results), ["$new", "$tie-z", "$tie-a"]);
    assert!(!room_page.has_more);
    assert_eq!(room_page.estimated_total, 3);
    assert!(
        room_page
            .results
            .iter()
            .all(|result| result.rank.is_some_and(f64::is_finite))
    );
    let tie_z_rank = room_page.results[1].rank.expect("tie-z rank");
    let tie_a_rank = room_page.results[2].rank.expect("tie-a rank");
    assert!(
        tie_a_rank < tie_z_rank,
        "the event-id tie-break must win even when BM25 favors $tie-a"
    );

    let newest = &room_page.results[0];
    assert_eq!(newest.room_id, "!target:example.org");
    assert_eq!(newest.sender_id, "@new:example.org");
    assert_eq!(newest.sender_display_name.as_deref(), Some("Newest sender"));
    assert_eq!(
        newest.sender_avatar_url.as_deref(),
        Some("mxc://example.org/new")
    );
    assert_eq!(newest.timestamp, 2_000);
    assert_eq!(newest.source, SearchResultSource::LocalE2ee);
    assert_eq!(newest.body_preview.chars().count(), 503);
    assert!(newest.body_preview.starts_with("needle "));
    assert!(newest.body_preview.ends_with("..."));
    assert!(!newest.context_partial);
    let before_context = &newest.context_before[0];
    assert_eq!(before_context.event_id, "$tie-z");
    assert_eq!(before_context.sender_id, "@tie-z:example.org");
    assert_eq!(before_context.timestamp, 1_000);
    assert_eq!(before_context.body_preview, "needle short");
    let after_context = &newest.context_after[0];
    assert_eq!(after_context.event_id, "$after");
    assert_eq!(after_context.sender_id, "@after:example.org");
    assert_eq!(after_context.timestamp, 3_000);
    assert_eq!(after_context.body_preview, "plain after context");

    let tie_z = &room_page.results[1];
    assert_eq!(tie_z.context_before[0].event_id, "$tie-a");
    assert_eq!(tie_z.context_after[0].event_id, "$new");
    let tie_a = &room_page.results[2];
    assert_eq!(tie_a.context_before[0].event_id, "$before");
    assert_eq!(tie_a.context_after[0].event_id, "$tie-z");

    let all_page = reopened
        .query_local_page("client".to_owned(), fts_query, SearchScope::All, 10, 0)
        .await
        .expect("query all rooms");
    assert_eq!(
        result_ids(&all_page.results),
        ["$other-room-hit", "$new", "$tie-z", "$tie-a"]
    );
    assert_eq!(all_page.estimated_total, 4);
}

#[tokio::test]
async fn local_pagination_preserves_handle_and_terminal_page_contract() {
    let service = SearchIndexService::open(temp_db_path("local-pagination")).expect("open index");
    service
        .apply_mutations(
            [2_u64, 5, 1, 4, 3]
                .into_iter()
                .map(|timestamp| {
                    SearchIndexMutation::Upsert(indexed_event(
                        "client",
                        "!room:example.org",
                        &format!("${timestamp}"),
                        timestamp,
                        "needle",
                    ))
                })
                .collect(),
        )
        .await
        .expect("seed paginated rows");

    let first = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::Room {
                room_id: "!room:example.org".to_owned(),
            },
            2,
        )
        .await
        .expect("first page");
    assert_eq!(result_ids(&first.results), ["$5", "$4"]);
    assert!(first.has_more);
    assert_eq!(first.estimated_total, Some(5));
    assert!(first.index_incomplete);
    assert!(first.warnings.is_empty());
    let handle = first.handle.expect("continuation handle");

    let wrong_client = service
        .search_next("other-client".to_owned(), handle.clone())
        .await
        .expect_err("reject foreign handle");
    assert!(matches!(
        &wrong_client,
        CoreError::SearchHandle(SearchHandleError::ClientMismatch)
    ));
    assert_eq!(
        wrong_client.to_string(),
        "Search handle does not belong to this client"
    );

    let second = service
        .search_next("client".to_owned(), handle.clone())
        .await
        .expect("second page");
    assert_eq!(result_ids(&second.results), ["$3", "$2"]);
    assert_eq!(second.handle.as_deref(), Some(handle.as_str()));
    assert!(second.has_more);
    assert_eq!(second.estimated_total, Some(5));
    assert!(second.index_incomplete);
    assert!(second.warnings.is_empty());

    let final_page = service
        .search_next("client".to_owned(), handle.clone())
        .await
        .expect("terminal page");
    assert_eq!(result_ids(&final_page.results), ["$1"]);
    assert_eq!(final_page.handle, None);
    assert!(!final_page.has_more);
    assert_eq!(final_page.estimated_total, Some(5));
    assert!(final_page.index_incomplete);
    assert!(final_page.warnings.is_empty());

    let expired = service
        .search_next("client".to_owned(), handle)
        .await
        .expect_err("terminal page removes handle");
    assert!(matches!(
        &expired,
        CoreError::SearchHandle(SearchHandleError::Expired)
    ));
    assert_eq!(expired.to_string(), "Search handle expired");
}

#[tokio::test]
async fn unsupported_and_broken_local_queries_preserve_result_contracts() {
    let service = SearchIndexService::open(temp_db_path("local-errors")).expect("open index");
    let unsupported = service
        .search(
            "client".to_owned(),
            "!? -- ...".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("unsupported query is an empty success");
    assert_eq!(unsupported.handle, None);
    assert!(unsupported.results.is_empty());
    assert!(!unsupported.has_more);
    assert_eq!(unsupported.estimated_total, Some(0));
    assert!(unsupported.index_incomplete);
    assert!(unsupported.warnings.is_empty());

    let conn = open_connection(service.path()).expect("open database");
    conn.execute("DROP TABLE indexed_events_fts", [])
        .expect("break local FTS table");
    drop(conn);

    service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect_err("SQLite failures propagate");
}

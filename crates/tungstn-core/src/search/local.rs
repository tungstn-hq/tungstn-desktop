use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};

use super::{
    SearchContextEvent, SearchResult, SearchResultSource, SearchScope, db::open_connection,
    logging::preview_body,
};
use crate::error::Result;

#[derive(Debug)]
pub(super) struct LocalSearchPageRequest {
    pub(super) client_id: String,
    pub(super) fts_query: String,
    pub(super) scope: SearchScope,
    pub(super) limit: usize,
    pub(super) offset: usize,
}

#[derive(Debug)]
pub(super) struct LocalSearchPage {
    pub(super) results: Vec<SearchResult>,
    pub(super) has_more: bool,
    pub(super) estimated_total: u64,
}

pub(super) type LocalSearchJoinResult =
    std::result::Result<Result<LocalSearchPage>, tokio::task::JoinError>;

pub(super) fn build_fts_query(query: &str) -> Option<String> {
    let terms: Vec<_> = query
        .split(|ch: char| !(ch.is_alphanumeric() || ch == '_' || ch == '-'))
        .filter_map(|term| {
            let term = term.trim_matches('-').trim();
            (!term.is_empty()).then(|| format!("\"{}\"*", term.replace('"', "\"\"")))
        })
        .take(16)
        .collect();

    (!terms.is_empty()).then(|| terms.join(" AND "))
}

pub(super) async fn query_local_page(
    db_path: &Path,
    request: LocalSearchPageRequest,
) -> LocalSearchJoinResult {
    let path = db_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let conn = open_connection(&path)?;
        query_local_page_on_connection(&conn, request)
    })
    .await
}

fn query_local_page_on_connection(
    conn: &Connection,
    request: LocalSearchPageRequest,
) -> Result<LocalSearchPage> {
    let LocalSearchPageRequest {
        client_id,
        fts_query,
        scope,
        limit,
        offset,
    } = request;
    let fetch_limit = limit.saturating_add(1);
    let room_id = match &scope {
        SearchScope::Room { room_id } => Some(room_id.as_str()),
        SearchScope::All => None,
    };

    let sql = "
        SELECT
            e.event_id,
            e.room_id,
            e.sender_id,
            e.sender_display_name,
            e.sender_avatar_url,
            e.origin_server_ts,
            e.body,
            bm25(indexed_events_fts) AS rank
        FROM indexed_events_fts
        JOIN indexed_events e ON e.rowid = indexed_events_fts.rowid
        WHERE indexed_events_fts MATCH ?1
          AND e.client_id = ?2
          AND e.is_redacted = 0
          AND (?3 IS NULL OR e.room_id = ?3)
        ORDER BY e.origin_server_ts DESC, e.event_id DESC
        LIMIT ?4 OFFSET ?5
        ";

    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(
        params![
            &fts_query,
            &client_id,
            room_id,
            fetch_limit as i64,
            offset as i64
        ],
        |row| {
            let body: String = row.get(6)?;
            Ok(SearchResult {
                event_id: row.get(0)?,
                room_id: row.get(1)?,
                sender_id: row.get(2)?,
                sender_display_name: row.get(3)?,
                sender_avatar_url: row.get(4)?,
                timestamp: row.get(5)?,
                body_preview: preview_body(&body),
                rank: row.get::<_, Option<f64>>(7)?,
                source: SearchResultSource::LocalE2ee,
                context_before: Vec::new(),
                context_after: Vec::new(),
                context_partial: true,
            })
        },
    )?;

    let mut results = rows.collect::<std::result::Result<Vec<_>, _>>()?;
    let has_more = results.len() > limit;
    if has_more {
        results.truncate(limit);
    }
    for result in &mut results {
        hydrate_local_context(conn, &client_id, result)?;
    }

    let estimated_total = count_local_matches(conn, &client_id, &fts_query, &scope)?;
    Ok(LocalSearchPage {
        results,
        has_more,
        estimated_total,
    })
}

fn count_local_matches(
    conn: &Connection,
    client_id: &str,
    fts_query: &str,
    scope: &SearchScope,
) -> Result<u64> {
    let room_id = match scope {
        SearchScope::Room { room_id } => Some(room_id.as_str()),
        SearchScope::All => None,
    };
    let sql = "
        SELECT COUNT(*)
        FROM indexed_events_fts
        JOIN indexed_events e ON e.rowid = indexed_events_fts.rowid
        WHERE indexed_events_fts MATCH ?1
          AND e.client_id = ?2
          AND e.is_redacted = 0
          AND (?3 IS NULL OR e.room_id = ?3)
        ";
    Ok(
        conn.query_row(sql, params![fts_query, client_id, room_id], |row| {
            row.get(0)
        })?,
    )
}

fn hydrate_local_context(
    conn: &Connection,
    client_id: &str,
    result: &mut SearchResult,
) -> Result<()> {
    result.context_before = local_context_event(conn, client_id, result, LocalContextSide::Before)?
        .into_iter()
        .collect();
    result.context_after = local_context_event(conn, client_id, result, LocalContextSide::After)?
        .into_iter()
        .collect();
    result.context_partial = false;
    Ok(())
}

#[derive(Debug, Clone, Copy)]
enum LocalContextSide {
    Before,
    After,
}

fn local_context_event(
    conn: &Connection,
    client_id: &str,
    result: &SearchResult,
    side: LocalContextSide,
) -> Result<Option<SearchContextEvent>> {
    let (predicate, order_by) = match side {
        LocalContextSide::Before => (
            "(origin_server_ts < ?3 OR (origin_server_ts = ?3 AND event_id < ?4))",
            "origin_server_ts DESC, event_id DESC",
        ),
        LocalContextSide::After => (
            "(origin_server_ts > ?3 OR (origin_server_ts = ?3 AND event_id > ?4))",
            "origin_server_ts ASC, event_id ASC",
        ),
    };
    let sql = format!(
        "
        SELECT event_id, sender_id, origin_server_ts, body
        FROM indexed_events
        WHERE client_id = ?1
          AND room_id = ?2
          AND is_redacted = 0
          AND {predicate}
        ORDER BY {order_by}
        LIMIT 1
        "
    );

    Ok(conn
        .query_row(
            &sql,
            params![
                client_id,
                &result.room_id,
                result.timestamp,
                &result.event_id,
            ],
            |row| {
                let body: String = row.get(3)?;
                Ok(SearchContextEvent {
                    event_id: row.get(0)?,
                    sender_id: row.get(1)?,
                    timestamp: row.get(2)?,
                    body_preview: preview_body(&body),
                })
            },
        )
        .optional()?)
}

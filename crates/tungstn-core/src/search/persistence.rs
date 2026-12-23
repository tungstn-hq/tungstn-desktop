use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use rusqlite::{OptionalExtension, params};
use tokio::sync::Mutex as AsyncMutex;

#[cfg(test)]
use super::now_ms;
use super::{
    RoomCrawlCheckpoint, SearchIndexRoomKind, SearchIndexStatus,
    db::{
        begin_write_transaction, client_meta_key, defer_indexed_event, delete_meta, meta_string,
        meta_u64, open_connection, redact_indexed_event, remove_deferred_event, set_meta,
        upsert_indexed_event,
    },
    join_error,
    mutation::SearchIndexMutation,
};
use crate::error::Result;

pub(super) mod deferred;
pub(in crate::search) mod legacy;
mod versions;

pub(super) async fn redacted_event_ids(
    path: &Path,
    client_id: &str,
    room_id: &str,
) -> Result<HashSet<String>> {
    let path = path.to_owned();
    let client_id = client_id.to_owned();
    let room_id = room_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let db = open_connection(&path)?;
        let mut query = db.prepare("SELECT event_id FROM indexed_events WHERE client_id = ?1 AND room_id = ?2 AND is_redacted = 1")?;
        Ok(query.query_map(params![client_id, room_id], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?)
    }).await.map_err(join_error)?
}

pub(super) async fn clear_client_index(db_path: &Path, client_id: &str) -> Result<()> {
    let path = db_path.to_owned();
    let client_id = client_id.to_owned();
    tokio::task::spawn_blocking(move || erase_client_index(&path, &client_id, false))
        .await
        .map_err(join_error)?
}

pub(super) fn erase_client_index(path: &Path, client_id: &str, retired: bool) -> Result<()> {
    let mut conn = open_connection(path)?;
    let tx = begin_write_transaction(&mut conn)?;
    if retired {
        tx.execute(
            "INSERT OR IGNORE INTO retired_search_accounts VALUES (?1)",
            [client_id],
        )?;
    }
    tx.execute(
        "DELETE FROM indexed_events_fts
             WHERE rowid IN (
                SELECT rowid FROM indexed_events WHERE client_id = ?1 AND is_redacted = 0
             )",
        params![client_id],
    )?;
    tx.execute(
        "DELETE FROM search_legacy_projections WHERE client_id = ?1",
        params![client_id],
    )?;
    delete_meta(&tx, &client_meta_key(client_id, "legacy_versions_next_ms"))?;
    if retired {
        for key in ["current_room_id", "last_error", "error_count"] {
            delete_meta(&tx, &client_meta_key(client_id, key))?;
        }
    }
    tx.execute(
        "DELETE FROM search_message_versions WHERE client_id = ?1",
        params![client_id],
    )?;
    tx.execute(
        "DELETE FROM indexed_events WHERE client_id = ?1",
        params![client_id],
    )?;
    tx.execute(
        "DELETE FROM crawler_checkpoints WHERE client_id = ?1",
        params![client_id],
    )?;
    tx.execute(
        "DELETE FROM crawler_limits WHERE client_id = ?1",
        params![client_id],
    )?;
    tx.execute(
        "DELETE FROM deferred_events WHERE client_id = ?1",
        params![client_id],
    )?;
    if retired {
        // FTS5 logical deletes leave old terms in live segment blobs until a
        // merge. Drop those segments, then rebuild from the retained accounts.
        tx.execute_batch(
            "INSERT INTO indexed_events_fts(indexed_events_fts) VALUES ('delete-all');
            INSERT INTO indexed_events_fts(rowid, body)
            SELECT rowid, body FROM indexed_events WHERE is_redacted = 0;",
        )?;
    }
    tx.commit()?;
    if retired {
        conn.execute_batch("VACUUM")?;
        let busy: u32 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
        if busy != 0 {
            return Err(crate::error::CoreError::msg("Search index is busy"));
        }
    }
    Ok(())
}

pub(super) async fn clear_room_index(db_path: &Path, client_id: &str, room_id: &str) -> Result<()> {
    let path = db_path.to_owned();
    let client_id = client_id.to_owned();
    let room_id = room_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut conn = open_connection(&path)?;
        let tx = begin_write_transaction(&mut conn)?;
        tx.execute(
            "DELETE FROM crawler_limits WHERE client_id = ?1 AND room_id = ?2",
            params![&client_id, &room_id],
        )?;
        tx.execute(
            "DELETE FROM indexed_events_fts
             WHERE rowid IN (
                SELECT rowid FROM indexed_events
                WHERE client_id = ?1 AND room_id = ?2 AND is_redacted = 0
             )",
            params![&client_id, &room_id],
        )?;
        tx.execute(
            "DELETE FROM search_legacy_projections WHERE client_id = ?1 AND room_id = ?2",
            params![&client_id, &room_id],
        )?;
        tx.execute(
            "DELETE FROM search_message_versions WHERE client_id = ?1 AND room_id = ?2",
            params![&client_id, &room_id],
        )?;
        tx.execute(
            "DELETE FROM indexed_events
             WHERE client_id = ?1 AND room_id = ?2",
            params![&client_id, &room_id],
        )?;
        tx.execute(
            "DELETE FROM crawler_checkpoints
             WHERE client_id = ?1 AND room_id = ?2",
            params![&client_id, &room_id],
        )?;
        tx.execute(
            "DELETE FROM deferred_events
             WHERE client_id = ?1 AND room_id = ?2",
            params![&client_id, &room_id],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(join_error)?
}

pub(super) async fn set_current_room(
    db_path: &Path,
    client_id: &str,
    room_id: Option<String>,
) -> Result<()> {
    let path = db_path.to_owned();
    let key = client_meta_key(client_id, "current_room_id");
    tokio::task::spawn_blocking(move || {
        let conn = open_connection(&path)?;
        match room_id {
            Some(room_id) => set_meta(&conn, &key, &room_id)?,
            None => delete_meta(&conn, &key)?,
        }
        Ok(())
    })
    .await
    .map_err(join_error)?
}

pub(super) async fn clear_current_room(db_path: &Path, client_id: &str) -> Result<()> {
    set_current_room(db_path, client_id, None).await
}

pub(super) async fn record_error(db_path: &Path, client_id: &str, error: String) -> Result<()> {
    let path = db_path.to_owned();
    let error_count_key = client_meta_key(client_id, "error_count");
    let last_error_key = client_meta_key(client_id, "last_error");
    tokio::task::spawn_blocking(move || {
        let mut conn = open_connection(&path)?;
        let tx = begin_write_transaction(&mut conn)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT value FROM search_meta WHERE key = ?1",
                params![&error_count_key],
                |row| row.get(0),
            )
            .optional()?;
        let next_count = current
            .as_deref()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
            .saturating_add(1);
        tx.execute(
            "INSERT INTO search_meta(key, value)
             VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![&error_count_key, next_count.to_string()],
        )?;
        tx.execute(
            "INSERT INTO search_meta(key, value)
             VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![&last_error_key, error],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(join_error)?
}

pub(super) async fn status(
    db_path: &Path,
    client_id: String,
    total_encrypted_rooms: u64,
    kinds: HashMap<String, SearchIndexRoomKind>,
) -> Result<SearchIndexStatus> {
    let path = db_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut conn = open_connection(&path)?;
        let conn = conn.transaction()?;
        let room_breakdown = super::room_stats::load_room_breakdown(&conn, &client_id, &kinds)?;
        // Derive both totals from the same snapshot as the category rows.
        let indexed_encrypted_rooms = room_breakdown.iter().map(|row| row.searchable_rooms).sum();
        let deferred_events = room_breakdown.iter().map(|row| row.deferred_events).sum();
        let pending_checkpoints: u64 = conn.query_row(
            "SELECT COUNT(*)
             FROM crawler_checkpoints
             WHERE client_id = ?1 AND full_crawl = 0
             AND NOT EXISTS (SELECT 1 FROM crawler_limits l
                 WHERE l.client_id = crawler_checkpoints.client_id AND l.room_id = crawler_checkpoints.room_id
                 AND l.stop_reason IN ('age', 'budget', 'stalled'))",
            params![&client_id],
            |row| row.get(0),
        )?;
        let last_indexed_timestamp: Option<u64> = conn.query_row(
            "SELECT MAX(origin_server_ts)
             FROM indexed_events
             WHERE client_id = ?1 AND is_redacted = 0",
            params![&client_id],
            |row| row.get(0),
        )?;
        let current_room_id = meta_string(&conn, &client_meta_key(&client_id, "current_room_id"))?;
        let error_count = meta_u64(&conn, &client_meta_key(&client_id, "error_count"))?;
        let last_error = meta_string(&conn, &client_meta_key(&client_id, "last_error"))?;

        let history_limited_rooms = conn.query_row(
            "SELECT COUNT(*) FROM crawler_limits WHERE client_id = ?1 AND stop_reason = 'age'",
            params![&client_id], |row| row.get(0))?;
        let request_limited_rooms = conn.query_row(
            "SELECT COUNT(*) FROM crawler_limits WHERE client_id = ?1 AND stop_reason IN ('budget', 'stalled')",
            params![&client_id], |row| row.get(0))?;

        Ok(SearchIndexStatus {
            indexed_encrypted_rooms,
            total_encrypted_rooms,
            room_breakdown,
            pending_checkpoints,
            current_room_id,
            last_indexed_timestamp,
            deferred_events,
            error_count,
            last_error,
            crawler_running: false,
            rebuild_job: None,
            history_window_days: super::history::HISTORY_WINDOW_DAYS,
            history_limited_rooms,
            request_limited_rooms,
        })
    })
    .await
    .map_err(join_error)?
}

pub(super) async fn load_checkpoint(
    db_path: &Path,
    client_id: &str,
    room_id: &str,
) -> Result<RoomCrawlCheckpoint> {
    let path = db_path.to_owned();
    let client_id = client_id.to_owned();
    let room_id = room_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let conn = open_connection(&path)?;
        let row: Option<(String, bool)> = conn
            .query_row(
                "SELECT token, full_crawl
                 FROM crawler_checkpoints
                 WHERE client_id = ?1 AND room_id = ?2 AND direction = 'backward'
                 ORDER BY full_crawl DESC, updated_at_ms DESC
                 LIMIT 1",
                params![&client_id, &room_id],
                |row| {
                    let token: String = row.get(0)?;
                    let full_crawl: i64 = row.get(1)?;
                    Ok((token, full_crawl != 0))
                },
            )
            .optional()?;

        Ok(match row {
            Some((_, true)) => RoomCrawlCheckpoint::Complete,
            Some((token, false)) if !token.is_empty() => RoomCrawlCheckpoint::From(token),
            _ => RoomCrawlCheckpoint::Start,
        })
    })
    .await
    .map_err(join_error)?
}

#[cfg(test)]
pub(super) async fn store_checkpoint(
    db_path: &Path,
    client_id: &str,
    room_id: &str,
    token: Option<&str>,
    full_crawl: bool,
) -> Result<()> {
    let path = db_path.to_owned();
    let client_id = client_id.to_owned();
    let room_id = room_id.to_owned();
    let token = token.map(ToOwned::to_owned);
    tokio::task::spawn_blocking(move || {
        let mut conn = open_connection(&path)?;
        let tx = begin_write_transaction(&mut conn)?;
        tx.execute(
            "DELETE FROM crawler_checkpoints
             WHERE client_id = ?1 AND room_id = ?2 AND direction = 'backward'",
            params![&client_id, &room_id],
        )?;
        if token.is_some() || full_crawl {
            tx.execute(
                "INSERT INTO crawler_checkpoints(
                    client_id,
                    room_id,
                    token,
                    direction,
                    full_crawl,
                    updated_at_ms
                 )
                 VALUES (?1, ?2, ?3, 'backward', ?4, ?5)",
                params![
                    &client_id,
                    &room_id,
                    token.unwrap_or_default(),
                    if full_crawl { 1_i64 } else { 0_i64 },
                    now_ms()
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(join_error)?
}

pub(super) async fn apply_mutations(
    db_path: &Path,
    mutation_lock: &AsyncMutex<()>,
    mutations: Vec<SearchIndexMutation>,
) -> Result<()> {
    let _mutation_guard = mutation_lock.lock().await;
    let path = db_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut conn = open_connection(&path)?;
        let tx = begin_write_transaction(&mut conn)?;
        for mutation in mutations {
            match mutation {
                SearchIndexMutation::Upsert(event) => {
                    if !versions::project(&tx, &event.client_id, &event.room_id, &event.event_id)? {
                        upsert_indexed_event(&tx, &event)?;
                    }
                }
                SearchIndexMutation::Version {
                    event,
                    target_event_id,
                } => {
                    versions::store(&tx, &event, &target_event_id)?;
                }
                SearchIndexMutation::ReconcileLegacy { claim, versions } => {
                    versions::reconcile_legacy(&tx, &claim, versions)?;
                }
                SearchIndexMutation::Redact {
                    client_id,
                    room_id,
                    event_id,
                } => {
                    redact_indexed_event(&tx, &client_id, &room_id, &event_id)?;
                    versions::redact(&tx, &client_id, &room_id, &event_id)?;
                }
                SearchIndexMutation::Defer {
                    client_id,
                    room_id,
                    event_id,
                    reason,
                } => defer_indexed_event(&tx, &client_id, &room_id, &event_id, &reason)?,
                SearchIndexMutation::RemoveDeferred {
                    client_id,
                    room_id,
                    event_id,
                } => remove_deferred_event(&tx, &client_id, &room_id, &event_id)?,
            }
        }
        tx.commit()?;
        Ok(())
    })
    .await
    .map_err(join_error)?
}

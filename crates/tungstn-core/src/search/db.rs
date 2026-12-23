use std::{path::Path, time::Duration};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};

use super::{SearchIndexEvent, now_ms};
use crate::error::{Result, SearchIndexError};

const SCHEMA_VERSION: &str = "3";

pub(super) fn open_connection(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        ",
    )?;
    Ok(conn)
}

pub(super) fn begin_write_transaction(conn: &mut Connection) -> Result<Transaction<'_>> {
    // Acquire the SQLite write lock upfront so `busy_timeout` waits for any
    // active writer instead of failing immediately with `SQLITE_BUSY` on a
    // read-to-write lock upgrade in WAL mode.
    Ok(conn.transaction_with_behavior(TransactionBehavior::Immediate)?)
}

pub(super) fn bootstrap_schema(conn: &mut Connection) -> Result<()> {
    let tx = begin_write_transaction(conn)?;
    tx.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS search_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS indexed_events (
            client_id TEXT NOT NULL,
            room_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            origin_server_ts INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            msgtype TEXT,
            body TEXT NOT NULL,
            sender_display_name TEXT,
            sender_avatar_url TEXT,
            is_redacted INTEGER NOT NULL DEFAULT 0,
            indexed_at_ms INTEGER NOT NULL,
            PRIMARY KEY (client_id, room_id, event_id)
        );

        CREATE TABLE IF NOT EXISTS search_message_versions (
            client_id TEXT NOT NULL,
            room_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            target_event_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            origin_server_ts INTEGER NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (client_id, room_id, event_id)
        );
        CREATE TABLE IF NOT EXISTS search_legacy_projections (
            client_id TEXT NOT NULL,
            room_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            retry_after_ms INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (client_id, room_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS idx_search_message_versions_target
            ON search_message_versions(client_id, room_id, target_event_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS indexed_events_fts USING fts5(
            body,
            content = 'indexed_events',
            content_rowid = 'rowid',
            tokenize = 'unicode61'
        );

        CREATE TABLE IF NOT EXISTS crawler_checkpoints (
            client_id TEXT NOT NULL,
            room_id TEXT NOT NULL,
            token TEXT NOT NULL,
            direction TEXT NOT NULL,
            full_crawl INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (client_id, room_id, token, direction)
        );

        CREATE TABLE IF NOT EXISTS deferred_events (
            client_id TEXT NOT NULL,
            room_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            reason TEXT NOT NULL,
            retry_after_ms INTEGER,
            attempts INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (client_id, room_id, event_id)
        );

        CREATE TABLE IF NOT EXISTS crawler_limits (
            client_id TEXT NOT NULL,
            room_id TEXT NOT NULL,
            cutoff_ms INTEGER NOT NULL,
            pages INTEGER NOT NULL DEFAULT 0,
            stop_reason TEXT,
            older_token TEXT,
            PRIMARY KEY (client_id, room_id)
        );

        CREATE INDEX IF NOT EXISTS idx_indexed_events_client_room_ts
            ON indexed_events(client_id, room_id, is_redacted, origin_server_ts DESC, event_id DESC);

        CREATE INDEX IF NOT EXISTS idx_indexed_events_client_ts
            ON indexed_events(client_id, is_redacted, origin_server_ts DESC, event_id DESC);
        ",
    )?;
    // Timeline/index tasks already queued at sign-out can outlive their room
    // observation. Fence every account-bearing table inside SQLite, atomically
    // with the purge, until a deliberate new sign-in removes the barrier.
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS retired_search_accounts (client_id TEXT PRIMARY KEY)",
    )?;
    for table in [
        "indexed_events",
        "search_message_versions",
        "search_legacy_projections",
        "crawler_checkpoints",
        "crawler_limits",
        "deferred_events",
    ] {
        tx.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS guard_{table}_retired
            BEFORE INSERT ON {table} WHEN EXISTS (
                SELECT 1 FROM retired_search_accounts WHERE client_id = NEW.client_id
            ) BEGIN SELECT RAISE(ABORT, 'Account search index retired'); END"
        ))?;
    }
    tx.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS guard_search_meta_retired
        BEFORE INSERT ON search_meta WHEN EXISTS (
            SELECT 1 FROM retired_search_accounts
            WHERE substr(NEW.key, 1, length(client_id) + 8) = 'client:' || client_id || ':'
        ) BEGIN SELECT RAISE(ABORT, 'Account search index retired'); END",
    )?;
    let previous: Option<String> = tx
        .query_row(
            "SELECT value FROM search_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if previous.as_deref() != Some(SCHEMA_VERSION) {
        // Schema 2 retained only the displayed body. Do not guess an immutable
        // original or edit identity from that already-edited projection.
        tx.execute(
            "INSERT OR IGNORE INTO search_legacy_projections(client_id, room_id, event_id)
             SELECT client_id, room_id, event_id FROM indexed_events WHERE is_redacted = 0",
            [],
        )?;
    }
    tx.execute(
        "INSERT INTO search_meta(key, value)
         VALUES ('schema_version', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![SCHEMA_VERSION],
    )?;
    tx.commit()?;
    Ok(())
}

pub(super) fn upsert_indexed_event(tx: &Transaction<'_>, event: &SearchIndexEvent) -> Result<()> {
    let old_row =
        indexed_event_rowid_and_redacted(tx, &event.client_id, &event.room_id, &event.event_id)?;
    if matches!(old_row, Some((_, true))) {
        remove_deferred_event(tx, &event.client_id, &event.room_id, &event.event_id)?;
        return Ok(());
    }
    if let Some((rowid, false)) = old_row {
        tx.execute(
            "DELETE FROM indexed_events_fts WHERE rowid = ?1",
            params![rowid],
        )?;
    }

    let indexed_at_ms = now_ms();
    tx.execute(
        "
        INSERT INTO indexed_events(
            client_id,
            room_id,
            event_id,
            sender_id,
            origin_server_ts,
            event_type,
            msgtype,
            body,
            sender_display_name,
            sender_avatar_url,
            is_redacted,
            indexed_at_ms
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11)
        ON CONFLICT(client_id, room_id, event_id) DO UPDATE SET
            sender_id = excluded.sender_id,
            origin_server_ts = excluded.origin_server_ts,
            event_type = excluded.event_type,
            msgtype = excluded.msgtype,
            body = excluded.body,
            sender_display_name = excluded.sender_display_name,
            sender_avatar_url = excluded.sender_avatar_url,
            is_redacted = 0,
            indexed_at_ms = excluded.indexed_at_ms
        ",
        params![
            event.client_id,
            event.room_id,
            event.event_id,
            event.sender_id,
            event.origin_server_ts,
            event.event_type,
            event.msgtype,
            event.body,
            event.sender_display_name,
            event.sender_avatar_url,
            indexed_at_ms,
        ],
    )?;

    let rowid = indexed_event_rowid(tx, &event.client_id, &event.room_id, &event.event_id)?
        .ok_or(SearchIndexError::IndexedEventRowMissing)?;
    tx.execute(
        "INSERT INTO indexed_events_fts(rowid, body) VALUES (?1, ?2)",
        params![rowid, event.body],
    )?;
    remove_deferred_event(tx, &event.client_id, &event.room_id, &event.event_id)?;
    Ok(())
}

pub(super) fn redact_indexed_event(
    tx: &Transaction<'_>,
    client_id: &str,
    room_id: &str,
    event_id: &str,
) -> Result<()> {
    if let Some((rowid, false)) =
        indexed_event_rowid_and_redacted(tx, client_id, room_id, event_id)?
    {
        tx.execute(
            "DELETE FROM indexed_events_fts WHERE rowid = ?1",
            params![rowid],
        )?;
    }
    tx.execute(
        "
        INSERT INTO indexed_events(
            client_id,
            room_id,
            event_id,
            sender_id,
            origin_server_ts,
            event_type,
            msgtype,
            body,
            sender_display_name,
            sender_avatar_url,
            is_redacted,
            indexed_at_ms
        )
        VALUES (?1, ?2, ?3, '', 0, 'm.room.message', NULL, '', NULL, NULL, 1, ?4)
        ON CONFLICT(client_id, room_id, event_id) DO UPDATE SET
            body = '',
            sender_display_name = NULL,
            sender_avatar_url = NULL,
            is_redacted = 1,
            indexed_at_ms = excluded.indexed_at_ms
        ",
        params![client_id, room_id, event_id, now_ms()],
    )?;
    remove_deferred_event(tx, client_id, room_id, event_id)?;
    Ok(())
}

pub(super) fn defer_indexed_event(
    tx: &Transaction<'_>,
    client_id: &str,
    room_id: &str,
    event_id: &str,
    reason: &str,
) -> Result<()> {
    let updated_at_ms = now_ms();
    tx.execute(
        "
        INSERT INTO deferred_events(
            client_id,
            room_id,
            event_id,
            reason,
            retry_after_ms,
            attempts,
            updated_at_ms
        )
        VALUES (?1, ?2, ?3, ?4, NULL, 0, ?5)
        ON CONFLICT(client_id, room_id, event_id) DO UPDATE SET
            reason = excluded.reason,
            retry_after_ms = COALESCE(deferred_events.retry_after_ms, excluded.retry_after_ms),
            updated_at_ms = excluded.updated_at_ms
        ",
        params![client_id, room_id, event_id, reason, updated_at_ms],
    )?;
    Ok(())
}

pub(super) fn remove_deferred_event(
    tx: &Transaction<'_>,
    client_id: &str,
    room_id: &str,
    event_id: &str,
) -> Result<()> {
    tx.execute(
        "DELETE FROM deferred_events
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
        params![client_id, room_id, event_id],
    )?;
    Ok(())
}

fn indexed_event_rowid(
    conn: &Connection,
    client_id: &str,
    room_id: &str,
    event_id: &str,
) -> Result<Option<i64>> {
    Ok(
        indexed_event_rowid_and_redacted(conn, client_id, room_id, event_id)?
            .map(|(rowid, _)| rowid),
    )
}

fn indexed_event_rowid_and_redacted(
    conn: &Connection,
    client_id: &str,
    room_id: &str,
    event_id: &str,
) -> Result<Option<(i64, bool)>> {
    Ok(conn
        .query_row(
            "SELECT rowid, is_redacted FROM indexed_events
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
            params![client_id, room_id, event_id],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0)),
        )
        .optional()?)
}

pub(super) fn meta_u64(conn: &Connection, key: &str) -> Result<u64> {
    let value: Option<String> = meta_string(conn, key)?;
    Ok(value
        .as_deref()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0))
}

pub(super) fn meta_string(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM search_meta WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()?)
}

pub(super) fn client_meta_key(client_id: &str, key: &str) -> String {
    format!("client:{client_id}:{key}")
}

pub(super) fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO search_meta(key, value)
         VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub(super) fn delete_meta(conn: &Connection, key: &str) -> Result<()> {
    conn.execute("DELETE FROM search_meta WHERE key = ?1", params![key])?;
    Ok(())
}

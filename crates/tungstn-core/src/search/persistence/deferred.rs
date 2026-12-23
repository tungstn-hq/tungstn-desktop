use std::path::Path;

use rusqlite::params;

use super::super::{DeferredRetryUpdate, DeferredSearchEvent, db::open_connection, join_error};
use crate::error::Result;

pub(in crate::search) async fn load_due_deferred_events(
    db_path: &Path,
    client_id: &str,
    due_at_ms: u64,
    limit: usize,
) -> Result<Vec<DeferredSearchEvent>> {
    let path = db_path.to_owned();
    let client_id = client_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let conn = open_connection(&path)?;
        let mut stmt = conn.prepare(
            "SELECT room_id, event_id, attempts
             FROM deferred_events
             WHERE client_id = ?1
               AND reason = 'utd'
               AND (retry_after_ms IS NULL OR retry_after_ms <= ?2)
             ORDER BY updated_at_ms ASC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![&client_id, due_at_ms, limit as i64], |row| {
            Ok(DeferredSearchEvent {
                room_id: row.get(0)?,
                event_id: row.get(1)?,
                attempts: row.get(2)?,
            })
        })?;

        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    })
    .await
    .map_err(join_error)?
}

pub(in crate::search) async fn update_deferred_event_retry(
    db_path: &Path,
    update: DeferredRetryUpdate<'_>,
) -> Result<()> {
    let path = db_path.to_owned();
    let client_id = update.client_id.to_owned();
    let room_id = update.room_id.to_owned();
    let event_id = update.event_id.to_owned();
    let attempts = update.attempts;
    let retry_after_ms = update.retry_after_ms;
    let updated_at_ms = update.updated_at_ms;
    tokio::task::spawn_blocking(move || {
        let conn = open_connection(&path)?;
        conn.execute(
            "UPDATE deferred_events
             SET attempts = ?4,
                 retry_after_ms = ?5,
                 updated_at_ms = ?6
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
            params![
                &client_id,
                &room_id,
                &event_id,
                attempts,
                retry_after_ms,
                updated_at_ms
            ],
        )?;
        Ok(())
    })
    .await
    .map_err(join_error)?
}

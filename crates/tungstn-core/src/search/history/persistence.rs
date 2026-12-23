use rusqlite::{OptionalExtension, params};

use super::{HISTORY_WINDOW_MS, HistoryProgress};
use crate::{
    error::Result,
    search::{
        RoomCrawlCheckpoint,
        db::{begin_write_transaction, open_connection},
        join_error, now_ms,
        repository::SearchRepository,
    },
};

impl SearchRepository {
    pub(in crate::search) async fn history_progress(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<HistoryProgress> {
        let path = self.path().to_owned();
        let client_id = client_id.to_owned();
        let room_id = room_id.to_owned();
        tokio::task::spawn_blocking(move || {
            let conn = open_connection(&path)?;
            Ok(conn.query_row(
                "SELECT cutoff_ms, pages, stop_reason, older_token FROM crawler_limits WHERE client_id = ?1 AND room_id = ?2",
                params![client_id, room_id],
                |row| Ok(HistoryProgress { cutoff_ms: row.get(0)?, pages: row.get(1)?, stop_reason: row.get(2)?, older_token: row.get(3)? }),
            ).optional()?.unwrap_or_else(|| HistoryProgress {
                cutoff_ms: now_ms().saturating_sub(HISTORY_WINDOW_MS), pages: 0, stop_reason: None, older_token: None,
            }))
        }).await.map_err(join_error)?
    }

    pub(in crate::search) async fn save_history_progress(
        &self,
        client_id: &str,
        room_id: &str,
        checkpoint: &RoomCrawlCheckpoint,
        progress: &HistoryProgress,
    ) -> Result<()> {
        let path = self.path().to_owned();
        let client_id = client_id.to_owned();
        let room_id = room_id.to_owned();
        let checkpoint = checkpoint.clone();
        let progress = progress.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = open_connection(&path)?;
            let tx = begin_write_transaction(&mut conn)?;
            tx.execute("INSERT INTO crawler_limits(client_id, room_id, cutoff_ms, pages, stop_reason, older_token)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(client_id, room_id) DO UPDATE SET
                cutoff_ms = excluded.cutoff_ms, pages = excluded.pages, stop_reason = excluded.stop_reason, older_token = excluded.older_token",
                params![client_id, room_id, progress.cutoff_ms, progress.pages, progress.stop_reason, progress.older_token])?;
            tx.execute("DELETE FROM crawler_checkpoints WHERE client_id = ?1 AND room_id = ?2 AND direction = 'backward'", params![client_id, room_id])?;
            let (token, complete) = match checkpoint {
                RoomCrawlCheckpoint::Start => (String::new(), false),
                RoomCrawlCheckpoint::From(token) => (token, false),
                RoomCrawlCheckpoint::Complete => (String::new(), true),
            };
            tx.execute("INSERT INTO crawler_checkpoints(client_id, room_id, token, direction, full_crawl, updated_at_ms)
                VALUES (?1, ?2, ?3, 'backward', ?4, ?5)", params![client_id, room_id, token, complete, now_ms()])?;
            tx.commit()?;
            Ok(())
        }).await.map_err(join_error)?
    }
}

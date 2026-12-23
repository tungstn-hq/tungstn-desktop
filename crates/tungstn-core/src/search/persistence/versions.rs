//! Retain immutable message versions so projections cannot overwrite newer edits.
use rusqlite::{OptionalExtension, Transaction, params};

use super::super::{SearchIndexEvent, db::upsert_indexed_event};
use crate::error::Result;

pub(super) fn store(tx: &Transaction<'_>, event: &SearchIndexEvent, target: &str) -> Result<()> {
    let deleted: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM indexed_events
         WHERE client_id = ?1 AND room_id = ?2 AND event_id IN (?3, ?4) AND is_redacted = 1)",
        params![event.client_id, event.room_id, event.event_id, target],
        |row| row.get(0),
    )?;
    if deleted {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO search_message_versions(
             client_id, room_id, event_id, target_event_id, sender_id, origin_server_ts, payload
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(client_id, room_id, event_id) DO UPDATE SET payload = excluded.payload",
        params![
            event.client_id,
            event.room_id,
            event.event_id,
            target,
            event.sender_id,
            event.origin_server_ts,
            serde_json::to_string(event)?
        ],
    )?;
    project(tx, &event.client_id, &event.room_id, target)?;
    Ok(())
}

pub(super) fn project(
    tx: &Transaction<'_>,
    client: &str,
    room: &str,
    target: &str,
) -> Result<bool> {
    let original: Option<String> = tx
        .query_row(
            "SELECT payload FROM search_message_versions
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3 AND target_event_id = ?3",
            params![client, room, target],
            |row| row.get(0),
        )
        .optional()?;
    let Some(original) = original else {
        return Ok(false);
    };
    let mut event: SearchIndexEvent = serde_json::from_str(&original)?;
    // Both original and replacements were parsed as original m.room.message
    // events. A replacement cannot edit another replacement or another sender.
    let replacement: Option<String> = tx
        .query_row(
            "SELECT payload FROM search_message_versions
         WHERE client_id = ?1 AND room_id = ?2 AND target_event_id = ?3
           AND event_id != ?3 AND sender_id = ?4
         ORDER BY origin_server_ts DESC, event_id DESC LIMIT 1",
            params![client, room, target, event.sender_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(replacement) = replacement {
        let replacement: SearchIndexEvent = serde_json::from_str(&replacement)?;
        event.body = replacement.body;
        event.msgtype = replacement.msgtype;
    }
    upsert_indexed_event(tx, &event)?;
    Ok(true)
}

pub(super) fn redact(tx: &Transaction<'_>, client: &str, room: &str, id: &str) -> Result<()> {
    let target: Option<String> = tx
        .query_row(
            "SELECT target_event_id FROM search_message_versions
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
            params![client, room, id],
            |row| row.get(0),
        )
        .optional()?;
    tx.execute(
        "DELETE FROM search_message_versions
         WHERE client_id = ?1 AND room_id = ?2 AND (event_id = ?3 OR target_event_id = ?3)",
        params![client, room, id],
    )?;
    if let Some(target) = target
        && target != id
    {
        project(tx, client, room, &target)?;
    }
    Ok(())
}

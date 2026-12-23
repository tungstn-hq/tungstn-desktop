//! Retain immutable message versions so projections cannot overwrite newer edits.
use rusqlite::{OptionalExtension, Transaction, params};

use super::{
    super::{
        SearchIndexEvent,
        db::{redact_indexed_event, upsert_indexed_event},
    },
    legacy::{self, LegacyProjectionClaim},
};
use crate::error::Result;

pub(super) fn store(tx: &Transaction<'_>, event: &SearchIndexEvent, target: &str) -> Result<()> {
    let deleted: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM indexed_events
         WHERE client_id = ?1 AND room_id = ?2 AND event_id IN (?3, ?4) AND is_redacted = 1)",
        params![event.client_id, event.room_id, event.event_id, target],
        |row| row.get(0),
    )?;
    if deleted {
        // A redaction may precede the first sighting of an edit's relation.
        // Its payload can identify an ambiguous legacy body, but must never
        // restore that body or become a retained immutable version.
        if target != event.event_id
            && legacy::pending(tx, &event.client_id, &event.room_id, target)?
        {
            conceal_legacy_body(tx, &event.client_id, &event.room_id, target, &event.body)?;
        }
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
    tx.execute(
        "UPDATE search_legacy_projections SET revision = revision + 1
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
        params![event.client_id, event.room_id, target],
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
    // Neither an old original nor a partial edit list can reconstruct the
    // current body that schema 2 retained. Only a complete reconciliation can.
    if legacy::pending(tx, client, room, target)? {
        return Ok(true);
    }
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

/// Hide only a legacy projection matching a known redacted edit. Its preceding
/// valid body is unknown until complete reconciliation supplies the versions.
fn conceal_legacy_body(
    tx: &Transaction<'_>,
    client: &str,
    room: &str,
    target: &str,
    body: &str,
) -> Result<()> {
    let rowid: Option<i64> = tx
        .query_row(
            "SELECT rowid FROM indexed_events
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3
               AND is_redacted = 0 AND body = ?4 AND body != ''",
            params![client, room, target, body],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(rowid) = rowid {
        tx.execute("DELETE FROM indexed_events_fts WHERE rowid = ?1", [rowid])?;
        tx.execute(
            "UPDATE indexed_events SET body = '' WHERE rowid = ?1",
            [rowid],
        )?;
        tx.execute(
            "INSERT INTO indexed_events_fts(rowid, body) VALUES (?1, '')",
            [rowid],
        )?;
        tx.execute(
            "UPDATE search_legacy_projections SET revision = revision + 1, retry_after_ms = 0
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
            params![client, room, target],
        )?;
    }
    Ok(())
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
    if let Some(target) = &target
        && target != id
        && legacy::pending(tx, client, room, target)?
    {
        let body: Option<String> = tx
            .query_row(
                "SELECT json_extract(payload, '$.body') FROM search_message_versions
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
                params![client, room, id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(body) = body {
            conceal_legacy_body(tx, client, room, target, &body)?;
        }
    }
    // Original redactions immediately clear the legacy projection and all
    // retained plaintext. No network request is involved or awaited.
    tx.execute(
        "DELETE FROM search_legacy_projections WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
        params![client, room, id],
    )?;
    tx.execute(
        "DELETE FROM search_message_versions
         WHERE client_id = ?1 AND room_id = ?2 AND (event_id = ?3 OR target_event_id = ?3)",
        params![client, room, id],
    )?;
    if let Some(target) = target
        && target != id
    {
        tx.execute(
            "UPDATE search_legacy_projections SET revision = revision + 1, retry_after_ms = 0
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
            params![client, room, target],
        )?;
        project(tx, client, room, &target)?;
    }
    Ok(())
}

pub(super) fn reconcile_legacy(
    tx: &Transaction<'_>,
    claim: &LegacyProjectionClaim,
    versions: Option<Vec<SearchIndexEvent>>,
) -> Result<()> {
    let removed = tx.execute(
        "DELETE FROM search_legacy_projections
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3 AND revision = ?4",
        params![
            claim.client_id,
            claim.room_id,
            claim.event_id,
            claim.revision
        ],
    )?;
    if removed == 0 {
        return Ok(());
    }
    let Some(versions) = versions else {
        // The same claim guard applies to a delayed original redaction. A
        // cleared account or intervening update must not gain a new tombstone.
        redact_indexed_event(tx, &claim.client_id, &claim.room_id, &claim.event_id)?;
        return redact(tx, &claim.client_id, &claim.room_id, &claim.event_id);
    };
    let old_ids = {
        let mut query = tx.prepare(
            "SELECT event_id FROM search_message_versions
             WHERE client_id = ?1 AND room_id = ?2 AND target_event_id = ?3 AND event_id != ?3",
        )?;
        query
            .query_map(
                params![claim.client_id, claim.room_id, claim.event_id],
                |row| row.get::<_, String>(0),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    // A complete server list proves these earlier partial candidates are absent.
    // Tombstones prevent a delayed old projection from reintroducing them.
    for id in old_ids {
        if !versions.iter().any(|event| event.event_id == id) {
            redact_indexed_event(tx, &claim.client_id, &claim.room_id, &id)?;
            redact(tx, &claim.client_id, &claim.room_id, &id)?;
        }
    }
    for event in versions {
        store(tx, &event, &claim.event_id)?;
    }
    Ok(())
}

//! Demand-driven protection for schema-2 rows whose edit identities were not stored.
use std::path::Path;

use rusqlite::{OptionalExtension, Transaction, params};

use super::super::{
    db::{begin_write_transaction, client_meta_key, meta_u64, open_connection, set_meta},
    join_error, now_ms,
};
use crate::error::Result;

const ACCOUNT_RETRY_MS: u64 = 5_000;
const EVENT_RETRY_MS: u64 = 60_000;

#[derive(Clone, Debug)]
pub(in crate::search) struct LegacyProjectionClaim {
    pub client_id: String,
    pub room_id: String,
    pub event_id: String,
    pub revision: u64,
}

pub(super) fn pending(tx: &Transaction<'_>, client: &str, room: &str, event: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM search_legacy_projections
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3)",
        params![client, room, event],
        |row| row.get(0),
    )?)
}

/// A batch may claim at most one changed legacy row. Unchanged visible bodies
/// never cause a request, and persisted throttles survive repeated opens/restarts.
pub(in crate::search) async fn claim_changed(
    path: &Path,
    client: &str,
    room: &str,
    displayed: Vec<(String, String)>,
) -> Result<Option<LegacyProjectionClaim>> {
    if displayed.is_empty() {
        return Ok(None);
    }
    let path = path.to_owned();
    let client = client.to_owned();
    let room = room.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut db = open_connection(&path)?;
        let tx = begin_write_transaction(&mut db)?;
        let pending: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM search_legacy_projections
             WHERE client_id = ?1 AND room_id = ?2)",
            params![client, room],
            |row| row.get(0),
        )?;
        if !pending {
            return Ok(None);
        }
        let now = now_ms();
        let throttle_key = client_meta_key(&client, "legacy_versions_next_ms");
        if meta_u64(&tx, &throttle_key)? > now {
            return Ok(None);
        }
        // Inspect every supplied identity in one query. LIMIT bounds the
        // claim, not the eligible window, so later changed rows cannot starve.
        // CROSS JOIN keeps supplied IDs outermost instead of scanning a room.
        let candidate: Option<(String, u64)> = tx
            .query_row(
                "SELECT legacy.event_id, legacy.revision
                 FROM json_each(?3) AS displayed
                 CROSS JOIN search_legacy_projections AS legacy
                   ON legacy.client_id = ?1 AND legacy.room_id = ?2
                  AND legacy.event_id = json_extract(displayed.value, '$[0]')
                 CROSS JOIN indexed_events AS event
                   ON event.client_id = legacy.client_id AND event.room_id = legacy.room_id
                  AND event.event_id = legacy.event_id
                 WHERE legacy.retry_after_ms <= ?4 AND event.is_redacted = 0
                   AND event.body != json_extract(displayed.value, '$[1]')
                 ORDER BY legacy.retry_after_ms, displayed.key
                 LIMIT 1",
                params![client, room, serde_json::to_string(&displayed)?, now],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((event_id, revision)) = candidate else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE search_legacy_projections SET retry_after_ms = ?4
             WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
            params![client, room, event_id, now.saturating_add(EVENT_RETRY_MS)],
        )?;
        set_meta(
            &tx,
            &throttle_key,
            &now.saturating_add(ACCOUNT_RETRY_MS).to_string(),
        )?;
        tx.commit()?;
        Ok(Some(LegacyProjectionClaim {
            client_id: client,
            room_id: room,
            event_id,
            revision,
        }))
    })
    .await
    .map_err(join_error)?
}

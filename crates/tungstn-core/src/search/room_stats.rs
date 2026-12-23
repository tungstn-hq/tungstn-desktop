use std::collections::HashMap;

use matrix_sdk::{Client, Room, ruma::events::room::join_rules::JoinRule};
use rusqlite::{Connection, params};

use super::{SearchIndexRoomKind, SearchIndexRoomStats};
use crate::error::Result;

pub(super) async fn room_kinds(client: &Client) -> HashMap<String, SearchIndexRoomKind> {
    let mut kinds = HashMap::new();
    for room in client.rooms() {
        kinds.insert(room.room_id().to_string(), classify_room(&room).await);
    }
    kinds
}

async fn classify_room(room: &Room) -> SearchIndexRoomKind {
    // Matrix direct chats follow the account's m.direct marking, with no
    // two-member limit. Count them once, then group remaining rooms by their
    // join rule. Both SDK reads use cached state, without HTTP requests.
    match room.is_direct().await {
        Ok(true) => return SearchIndexRoomKind::Direct,
        Err(_) => return SearchIndexRoomKind::Unknown,
        Ok(false) => (),
    }
    match room.join_rule() {
        Some(JoinRule::Invite) => SearchIndexRoomKind::Invite,
        Some(JoinRule::Public) => SearchIndexRoomKind::Public,
        Some(JoinRule::Restricted(_)) => SearchIndexRoomKind::Restricted,
        Some(JoinRule::Knock) => SearchIndexRoomKind::Knock,
        Some(JoinRule::KnockRestricted(_)) => SearchIndexRoomKind::KnockRestricted,
        Some(JoinRule::Private) => SearchIndexRoomKind::Private,
        _ => SearchIndexRoomKind::Unknown,
    }
}

pub(super) fn load_room_breakdown(
    conn: &Connection,
    client_id: &str,
    kinds: &HashMap<String, SearchIndexRoomKind>,
) -> Result<Vec<SearchIndexRoomStats>> {
    use SearchIndexRoomKind::{
        Direct, Invite, Knock, KnockRestricted, Private, Public, Restricted, Unknown,
    };

    let mut breakdown: Vec<_> = [
        Direct,
        Invite,
        Public,
        Restricted,
        Knock,
        KnockRestricted,
        Private,
        Unknown,
    ]
    .into_iter()
    .map(|kind| SearchIndexRoomStats {
        kind,
        searchable_rooms: 0,
        deferred_events: 0,
    })
    .collect();
    let mut query = conn.prepare(
        "SELECT room_id, MAX(searchable), SUM(deferred)
         FROM (
             SELECT room_id, 1 AS searchable, 0 AS deferred
             FROM indexed_events WHERE client_id = ?1 AND is_redacted = 0 GROUP BY room_id
             UNION ALL
             SELECT room_id, 0, COUNT(*)
             FROM deferred_events WHERE client_id = ?1 GROUP BY room_id
         ) GROUP BY room_id",
    )?;
    let rows = query.query_map(params![client_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, u64>(1)?,
            row.get::<_, u64>(2)?,
        ))
    })?;
    for row in rows {
        let (room_id, searchable, deferred) = row?;
        // Retained history may belong to rooms no longer in the SDK's store.
        let kind = kinds.get(&room_id).copied().unwrap_or(Unknown);
        if let Some(stats) = breakdown.iter_mut().find(|stats| stats.kind == kind) {
            stats.searchable_rooms += searchable;
            stats.deferred_events += deferred;
        }
    }
    Ok(breakdown)
}

#[cfg(test)]
mod tests;

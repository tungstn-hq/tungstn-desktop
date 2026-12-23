use std::collections::HashMap;

use super::{SearchIndexMutation, SearchIndexService, indexed_event, temp_db_path};
use crate::search::{SearchIndexRoomKind, SearchIndexRoomStats};

#[tokio::test]
async fn breakdown_keeps_retained_rooms_and_deferred_only_rooms_and_matches_totals() {
    use SearchIndexRoomKind::{Direct, Invite, Public, Unknown};

    let service = SearchIndexService::open(temp_db_path("room-breakdown")).expect("index");
    let mut mutations = Vec::new();
    for (room, event) in [
        ("dm", "$dm1"),
        ("dm", "$dm2"),
        ("invite", "$invite"),
        ("public", "$public"),
        ("forgotten", "$forgotten"),
        ("redacted", "$redacted"),
    ] {
        mutations.push(SearchIndexMutation::Upsert(indexed_event(
            "client", room, event, 42,
        )));
    }
    for (room, event) in [
        ("dm", "$defer-dm1"),
        ("dm", "$defer-dm2"),
        ("deferred-only", "$defer-only"),
        ("forgotten", "$defer-forgotten"),
    ] {
        mutations.push(SearchIndexMutation::Defer {
            client_id: "client".into(),
            room_id: room.into(),
            event_id: event.into(),
            reason: "utd".into(),
        });
    }
    mutations.extend([
        SearchIndexMutation::Redact {
            client_id: "client".into(),
            room_id: "redacted".into(),
            event_id: "$redacted".into(),
        },
        SearchIndexMutation::Upsert(indexed_event("other-client", "other", "$other", 99)),
        SearchIndexMutation::Defer {
            client_id: "other-client".into(),
            room_id: "dm".into(),
            event_id: "$other-deferred".into(),
            reason: "utd".into(),
        },
    ]);
    service.apply_mutations(mutations).await.expect("seed");
    let kinds = HashMap::from([
        ("dm".into(), Direct),
        ("invite".into(), Invite),
        ("public".into(), Public),
        ("deferred-only".into(), Invite),
        ("redacted".into(), Direct),
        ("empty".into(), Public),
    ]);
    let status = service
        .status_with_room_kinds("client".into(), 6, kinds)
        .await
        .expect("status");
    assert_eq!(
        status
            .room_breakdown
            .iter()
            .filter(|row| row.searchable_rooms > 0 || row.deferred_events > 0)
            .cloned()
            .collect::<Vec<_>>(),
        vec![
            SearchIndexRoomStats {
                kind: Direct,
                searchable_rooms: 1,
                deferred_events: 2
            },
            SearchIndexRoomStats {
                kind: Invite,
                searchable_rooms: 1,
                deferred_events: 1
            },
            SearchIndexRoomStats {
                kind: Public,
                searchable_rooms: 1,
                deferred_events: 0
            },
            SearchIndexRoomStats {
                kind: Unknown,
                searchable_rooms: 1,
                deferred_events: 1
            },
        ]
    );
    assert_eq!(status.indexed_encrypted_rooms, 4);
    assert_eq!(status.deferred_events, 4);
    assert_eq!(
        status
            .room_breakdown
            .iter()
            .map(|row| row.searchable_rooms)
            .sum::<u64>(),
        status.indexed_encrypted_rooms
    );
    assert_eq!(
        status
            .room_breakdown
            .iter()
            .map(|row| row.deferred_events)
            .sum::<u64>(),
        status.deferred_events
    );
}

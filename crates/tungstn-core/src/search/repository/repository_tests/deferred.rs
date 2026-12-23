use std::path::Path;

use rusqlite::{OptionalExtension, Transaction, params};

use super::temp_db_path;
use crate::search::{
    DEFERRED_RETRY_LIMIT, SearchIndexMutation, SearchIndexService, db::open_connection,
    deferred_retry_delay_ms,
};

struct DeferredSeed<'a> {
    client_id: &'a str,
    room_id: &'a str,
    event_id: &'a str,
    reason: &'a str,
    retry_after_ms: Option<u64>,
    attempts: u64,
    updated_at_ms: u64,
}

fn insert_deferred_event(tx: &Transaction<'_>, seed: DeferredSeed<'_>) {
    tx.execute(
        "INSERT INTO deferred_events(
            client_id,
            room_id,
            event_id,
            reason,
            retry_after_ms,
            attempts,
            updated_at_ms
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            seed.client_id,
            seed.room_id,
            seed.event_id,
            seed.reason,
            seed.retry_after_ms,
            seed.attempts,
            seed.updated_at_ms
        ],
    )
    .expect("insert deferred event");
}

fn deferred_state(
    path: &Path,
    client_id: &str,
    room_id: &str,
    event_id: &str,
) -> Option<(u64, Option<u64>, u64)> {
    let conn = open_connection(path).expect("open index connection");
    conn.query_row(
        "SELECT attempts, retry_after_ms, updated_at_ms
         FROM deferred_events
         WHERE client_id = ?1 AND room_id = ?2 AND event_id = ?3",
        params![client_id, room_id, event_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .expect("load deferred event state")
}

#[tokio::test]
async fn due_events_are_client_scoped_oldest_first_and_capped() {
    let path = temp_db_path("deferred-due");
    let service = SearchIndexService::open(path.clone()).expect("open search index");
    let due_at_ms = 50_000;
    {
        let mut conn = open_connection(service.path()).expect("open index connection");
        let tx = conn.transaction().expect("begin seed transaction");
        for insertion_index in 0..30 {
            let age_rank = (insertion_index * 17 + 3) % 30;
            let event_label = (age_rank * 7 + 11) % 30;
            let event_id = format!("$due-{event_label:02}");
            let room_id = format!("!due-{event_label:02}:example.org");
            insert_deferred_event(
                &tx,
                DeferredSeed {
                    client_id: "client",
                    room_id: &room_id,
                    event_id: &event_id,
                    reason: "utd",
                    retry_after_ms: (age_rank != 13).then_some(due_at_ms),
                    attempts: ((age_rank * 13 + 17) % 101) as u64,
                    updated_at_ms: 1_000 + age_rank as u64,
                },
            );
        }
        insert_deferred_event(
            &tx,
            DeferredSeed {
                client_id: "client",
                room_id: "!future:example.org",
                event_id: "$future",
                reason: "utd",
                retry_after_ms: Some(due_at_ms + 1),
                attempts: 90,
                updated_at_ms: 1,
            },
        );
        insert_deferred_event(
            &tx,
            DeferredSeed {
                client_id: "client",
                room_id: "!other-reason:example.org",
                event_id: "$other-reason",
                reason: "manual",
                retry_after_ms: None,
                attempts: 91,
                updated_at_ms: 2,
            },
        );
        insert_deferred_event(
            &tx,
            DeferredSeed {
                client_id: "other-client",
                room_id: "!other-client:example.org",
                event_id: "$other-client",
                reason: "utd",
                retry_after_ms: None,
                attempts: 92,
                updated_at_ms: 3,
            },
        );
        tx.commit().expect("commit seed transaction");
    }
    drop(service);

    let reopened = SearchIndexService::open(path).expect("reopen search index");
    let due = reopened
        .load_due_deferred_events_at("client", due_at_ms)
        .await
        .expect("load due deferred events");

    assert_eq!(DEFERRED_RETRY_LIMIT, 25);
    assert_eq!(due.len(), 25);
    for (age_rank, event) in due.iter().enumerate() {
        let event_label = (age_rank * 7 + 11) % 30;
        assert_eq!(event.room_id, format!("!due-{event_label:02}:example.org"));
        assert_eq!(event.event_id, format!("$due-{event_label:02}"));
        assert_eq!(event.attempts, ((age_rank * 13 + 17) % 101) as u64);
    }
}

#[test]
fn retry_delay_preserves_exponential_backoff_and_cap() {
    assert_eq!(deferred_retry_delay_ms(0), 30_000);
    assert_eq!(deferred_retry_delay_ms(1), 60_000);
    assert_eq!(deferred_retry_delay_ms(2), 120_000);
    assert_eq!(deferred_retry_delay_ms(3), 240_000);
    assert_eq!(deferred_retry_delay_ms(4), 480_000);
    assert_eq!(deferred_retry_delay_ms(5), 600_000);
    assert_eq!(deferred_retry_delay_ms(6), 600_000);
    assert_eq!(deferred_retry_delay_ms(u64::MAX), 600_000);
}

#[tokio::test]
async fn deferred_removal_is_exact_and_missing_rows_are_a_noop() {
    let service =
        SearchIndexService::open(temp_db_path("deferred-remove")).expect("open search index");
    service
        .apply_mutations(vec![
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!room:example.org".to_owned(),
                event_id: "$target".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!room:example.org".to_owned(),
                event_id: "$other-event".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!other-room:example.org".to_owned(),
                event_id: "$target".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "other-client".to_owned(),
                room_id: "!room:example.org".to_owned(),
                event_id: "$target".to_owned(),
                reason: "utd".to_owned(),
            },
        ])
        .await
        .expect("seed deferred events");

    service
        .remove_deferred_event("client", "!room:example.org", "$target")
        .await
        .expect("remove exact deferred event");
    assert_eq!(
        deferred_state(service.path(), "client", "!room:example.org", "$target"),
        None
    );
    for (client_id, room_id, event_id) in [
        ("client", "!room:example.org", "$other-event"),
        ("client", "!other-room:example.org", "$target"),
        ("other-client", "!room:example.org", "$target"),
    ] {
        assert!(
            deferred_state(service.path(), client_id, room_id, event_id).is_some(),
            "removal must preserve {client_id}/{room_id}/{event_id}"
        );
    }

    service
        .remove_deferred_event("client", "!room:example.org", "$target")
        .await
        .expect("missing deferred event removal remains a no-op");
}

#[tokio::test]
async fn retry_bump_updates_only_the_exact_row_from_one_clock_sample() {
    let service =
        SearchIndexService::open(temp_db_path("deferred-bump")).expect("open search index");
    service
        .apply_mutations(vec![
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!room:example.org".to_owned(),
                event_id: "$target".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!room:example.org".to_owned(),
                event_id: "$other-event".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!other-room:example.org".to_owned(),
                event_id: "$target".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "other-client".to_owned(),
                room_id: "!room:example.org".to_owned(),
                event_id: "$target".to_owned(),
                reason: "utd".to_owned(),
            },
        ])
        .await
        .expect("seed deferred events");
    let untouched_keys = [
        ("client", "!room:example.org", "$other-event"),
        ("client", "!other-room:example.org", "$target"),
        ("other-client", "!room:example.org", "$target"),
    ];
    let untouched_before: Vec<_> = untouched_keys
        .iter()
        .map(|(client_id, room_id, event_id)| {
            deferred_state(service.path(), client_id, room_id, event_id)
        })
        .collect();

    let uncapped_updated_at_ms = 50_000;
    service
        .bump_deferred_event_retry_at(
            "client",
            "!room:example.org",
            "$target",
            2,
            uncapped_updated_at_ms,
        )
        .await
        .expect("bump deferred retry below cap");

    let (attempts, retry_after_ms, persisted_updated_at_ms) =
        deferred_state(service.path(), "client", "!room:example.org", "$target")
            .expect("target deferred event");
    assert_eq!(attempts, 2);
    assert_eq!(persisted_updated_at_ms, uncapped_updated_at_ms);
    assert_eq!(retry_after_ms, Some(uncapped_updated_at_ms + 120_000));

    let capped_updated_at_ms = 60_000;
    service
        .bump_deferred_event_retry_at(
            "client",
            "!room:example.org",
            "$target",
            5,
            capped_updated_at_ms,
        )
        .await
        .expect("bump deferred retry at cap");
    let (attempts, retry_after_ms, persisted_updated_at_ms) =
        deferred_state(service.path(), "client", "!room:example.org", "$target")
            .expect("target deferred event");
    assert_eq!(attempts, 5);
    assert_eq!(persisted_updated_at_ms, capped_updated_at_ms);
    assert_eq!(retry_after_ms, Some(capped_updated_at_ms + 600_000));
    let untouched_after: Vec<_> = untouched_keys
        .iter()
        .map(|(client_id, room_id, event_id)| {
            deferred_state(service.path(), client_id, room_id, event_id)
        })
        .collect();
    assert_eq!(untouched_after, untouched_before);
    let rows_before_missing_update = (
        deferred_state(service.path(), "client", "!room:example.org", "$target"),
        untouched_after,
    );
    service
        .bump_deferred_event_retry_at(
            "client",
            "!room:example.org",
            "$missing",
            1,
            capped_updated_at_ms,
        )
        .await
        .expect("missing deferred retry remains a successful no-op");
    assert_eq!(
        deferred_state(service.path(), "client", "!room:example.org", "$missing"),
        None
    );
    let rows_after_missing_update = (
        deferred_state(service.path(), "client", "!room:example.org", "$target"),
        untouched_keys
            .iter()
            .map(|(client_id, room_id, event_id)| {
                deferred_state(service.path(), client_id, room_id, event_id)
            })
            .collect::<Vec<_>>(),
    );
    assert_eq!(rows_after_missing_update, rows_before_missing_update);
}

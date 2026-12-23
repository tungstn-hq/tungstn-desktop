use std::path::PathBuf;

use futures_util::{pin_mut, poll};

use crate::search::{SearchIndexEvent, SearchIndexMutation, SearchIndexService, SearchScope};

mod deferred;
mod local;
mod room_stats;

fn temp_db_path(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-search-persistence-{name}-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}

fn indexed_event(
    client_id: &str,
    room_id: &str,
    event_id: &str,
    origin_server_ts: u64,
) -> SearchIndexEvent {
    SearchIndexEvent {
        client_id: client_id.to_owned(),
        room_id: room_id.to_owned(),
        event_id: event_id.to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        origin_server_ts,
        event_type: "m.room.message".to_owned(),
        msgtype: Some("m.text".to_owned()),
        body: "needle".to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
    }
}

#[tokio::test]
async fn status_contract_survives_reopen_and_is_client_scoped() {
    let path = temp_db_path("status");
    let service = SearchIndexService::open(path.clone()).expect("open index");
    service
        .apply_mutations(vec![
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!active:example.org",
                "$active",
                4_242,
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!active:example.org",
                "$active-duplicate-room",
                4_000,
            )),
            SearchIndexMutation::Upsert(indexed_event(
                "client",
                "!redacted:example.org",
                "$redacted",
                8_888,
            )),
            SearchIndexMutation::Redact {
                client_id: "client".to_owned(),
                room_id: "!redacted:example.org".to_owned(),
                event_id: "$redacted".to_owned(),
            },
            SearchIndexMutation::Defer {
                client_id: "client".to_owned(),
                room_id: "!deferred:example.org".to_owned(),
                event_id: "$deferred".to_owned(),
                reason: "utd".to_owned(),
            },
            SearchIndexMutation::Upsert(indexed_event(
                "other-client",
                "!other:example.org",
                "$other",
                9_999,
            )),
            SearchIndexMutation::Defer {
                client_id: "other-client".to_owned(),
                room_id: "!other-deferred:example.org".to_owned(),
                event_id: "$other-deferred".to_owned(),
                reason: "utd".to_owned(),
            },
        ])
        .await
        .expect("seed status rows");
    service
        .repository
        .store_checkpoint("client", "!pending:example.org", Some("next-token"), false)
        .await
        .expect("store pending checkpoint");
    service
        .repository
        .store_checkpoint("client", "!complete:example.org", None, true)
        .await
        .expect("store complete checkpoint");
    service
        .repository
        .store_checkpoint(
            "other-client",
            "!other:example.org",
            Some("other-token"),
            false,
        )
        .await
        .expect("store other-client checkpoint");
    service
        .repository
        .set_current_room("client", Some("!active:example.org".to_owned()))
        .await
        .expect("set current room");
    service
        .repository
        .set_current_room("other-client", Some("!other:example.org".to_owned()))
        .await
        .expect("set other-client current room");
    service
        .repository
        .record_error("client", "first error".to_owned())
        .await
        .expect("record first error");
    service
        .repository
        .record_error("client", "latest error".to_owned())
        .await
        .expect("record latest error");
    service
        .repository
        .record_error("other-client", "other error".to_owned())
        .await
        .expect("record other-client error");
    drop(service);

    let reopened = SearchIndexService::open(path).expect("reopen index");
    let status = reopened
        .status("client".to_owned(), 7)
        .await
        .expect("load status");

    assert_eq!(status.indexed_encrypted_rooms, 1);
    assert_eq!(status.total_encrypted_rooms, 7);
    assert_eq!(status.pending_checkpoints, 1);
    assert_eq!(
        status.current_room_id.as_deref(),
        Some("!active:example.org")
    );
    assert_eq!(status.last_indexed_timestamp, Some(4_242));
    assert_eq!(status.deferred_events, 1);
    assert_eq!(status.error_count, 2);
    assert_eq!(status.last_error.as_deref(), Some("latest error"));

    let response = reopened
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search reopened index");
    let mut event_ids: Vec<_> = response
        .results
        .iter()
        .map(|result| result.event_id.as_str())
        .collect();
    event_ids.sort_unstable();
    assert_eq!(event_ids, ["$active", "$active-duplicate-room"]);
}

#[tokio::test]
async fn service_clones_share_one_mutation_serialization_boundary() {
    let service = SearchIndexService::open(temp_db_path("shared-lock")).expect("open index");
    let service_clone = service.clone();
    let mutation_guard = service.repository.mutation_lock.lock().await;
    let cloned_lock = service_clone.repository.mutation_lock.lock();
    pin_mut!(cloned_lock);

    assert!(
        poll!(&mut cloned_lock).is_pending(),
        "a service clone must share the same mutation serialization boundary"
    );

    drop(mutation_guard);
    drop(cloned_lock.await);
    service_clone
        .repository
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
            "client",
            "!room:example.org",
            "$event",
            4_242,
        ))])
        .await
        .expect("apply serialized mutation");
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search indexed event");
    assert_eq!(response.results.len(), 1);
}

#[tokio::test]
async fn write_transactions_wait_for_concurrent_immediate_writer_to_commit() {
    use std::{
        path::Path,
        sync::mpsc,
        time::{Duration, Instant},
    };

    use rusqlite::Connection;

    fn hold_immediate_writer(path: &Path, hold: Duration) -> std::thread::JoinHandle<Instant> {
        let path = path.to_owned();
        let (locked_tx, locked_rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            let conn = Connection::open(&path).expect("open concurrent writer");
            conn.busy_timeout(Duration::from_secs(5))
                .expect("configure writer busy_timeout");
            conn.execute_batch("BEGIN IMMEDIATE")
                .expect("acquire immediate write lock");
            conn.execute(
                "INSERT INTO search_meta(key, value) VALUES ('lock-probe', '1')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .expect("stage concurrent write");
            locked_tx.send(()).expect("signal write lock acquired");
            std::thread::sleep(hold);
            let before_commit = Instant::now();
            conn.execute_batch("COMMIT")
                .expect("commit concurrent writer");
            before_commit
        });
        locked_rx
            .recv()
            .expect("wait for concurrent writer to acquire lock");
        handle
    }

    let path = temp_db_path("busy-timeout-writers");
    let service = SearchIndexService::open(path.clone()).expect("open index");
    service
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
            "client",
            "!room:example.org",
            "$seed",
            1_000,
        ))])
        .await
        .expect("seed event");
    let hold = Duration::from_millis(60);

    // Reopening (`bootstrap_schema`) must wait instead of failing on read->write upgrade.
    let writer = hold_immediate_writer(&path, hold);
    SearchIndexService::open(path.clone()).expect("reopen while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(
        finished_at >= before_commit,
        "bootstrap_schema must wait until concurrent writer commits"
    );

    // `clear_client_index` (non-empty and empty) must wait on `busy_timeout` and succeed.
    let writer = hold_immediate_writer(&path, hold);
    service
        .repository
        .clear_client_index("client")
        .await
        .expect("clear non-empty client index while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);
    let response = service
        .search(
            "client".to_owned(),
            "needle".to_owned(),
            SearchScope::All,
            10,
        )
        .await
        .expect("search after clear");
    assert!(response.results.is_empty());

    let writer = hold_immediate_writer(&path, hold);
    service
        .repository
        .clear_client_index("client")
        .await
        .expect("clear empty client index while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);

    // `record_error` reads `error_count` before updating `search_meta`.
    let writer = hold_immediate_writer(&path, hold);
    service
        .repository
        .record_error("client", "transient storage failure".to_owned())
        .await
        .expect("record error while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);

    // `apply_mutations` reads existing rows/versions before upserting or redacting.
    let writer = hold_immediate_writer(&path, hold);
    service
        .repository
        .apply_mutations(vec![SearchIndexMutation::Upsert(indexed_event(
            "client",
            "!room:example.org",
            "$after",
            2_000,
        ))])
        .await
        .expect("apply upsert mutation while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);

    // `claim_legacy_projection` reads candidate rows before updating throttles.
    {
        let conn = Connection::open(&path).expect("open for legacy projection seed");
        conn.execute(
            "INSERT INTO search_legacy_projections(client_id, room_id, event_id)
             VALUES ('client', '!room:example.org', '$after')",
            [],
        )
        .expect("seed legacy projection");
    }
    let writer = hold_immediate_writer(&path, hold);
    let claim = service
        .repository
        .claim_legacy_projection(
            "client",
            "!room:example.org",
            vec![("$after".to_owned(), "changed body".to_owned())],
        )
        .await
        .expect("claim legacy projection while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);
    assert!(claim.is_some());

    // `clear_room_index` and `save_history_progress` also wait cleanly.
    let writer = hold_immediate_writer(&path, hold);
    service
        .repository
        .clear_room_index("client", "!room:example.org")
        .await
        .expect("clear room index while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);

    let progress = service
        .repository
        .history_progress("client", "!room:example.org")
        .await
        .expect("load history progress");
    let writer = hold_immediate_writer(&path, hold);
    service
        .repository
        .save_history_progress(
            "client",
            "!room:example.org",
            &crate::search::RoomCrawlCheckpoint::Start,
            &progress,
        )
        .await
        .expect("save history progress while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);

    // Read-only `status` snapshot must NOT block on an active `BEGIN IMMEDIATE` writer.
    let (locked_tx, locked_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let reader_gate_path = path.clone();
    let reader_gate = std::thread::spawn(move || {
        let conn = Connection::open(&reader_gate_path).expect("open status gate writer");
        conn.busy_timeout(Duration::from_secs(5))
            .expect("configure gate busy_timeout");
        conn.execute_batch("BEGIN IMMEDIATE")
            .expect("acquire gate write lock");
        locked_tx.send(()).expect("signal gate locked");
        release_rx.recv().expect("wait for status read to finish");
        conn.execute_batch("COMMIT").expect("commit gate writer");
    });
    locked_rx.recv().expect("wait for gate lock");
    let status = service
        .status("client".to_owned(), 0)
        .await
        .expect("read-only status must succeed while writer holds BEGIN IMMEDIATE");
    assert_eq!(status.error_count, 1);
    assert_eq!(
        status.last_error.as_deref(),
        Some("transient storage failure")
    );
    release_tx.send(()).expect("release status gate writer");
    reader_gate.join().expect("join status gate writer");

    // `retire_account` (`erase_client_index(..., true)`) also waits for concurrent writer.
    let writer = hold_immediate_writer(&path, hold);
    service
        .retire_account("client")
        .expect("retire account while writer is active");
    let finished_at = Instant::now();
    let before_commit = writer.join().expect("join writer");
    assert!(finished_at >= before_commit);
}

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use matrix_sdk::{
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedUserId, UserId, event_id,
        events::{
            AnyGlobalAccountDataEvent,
            receipt::{Receipt, ReceiptThread, ReceiptType},
            room::member::MembershipState,
        },
        mxc_uri, room_id,
        serde::Raw,
        uint, user_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{InvitedRoomBuilder, JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;
use tungstn_ipc_types::{
    TimelineEventReadReceipts, TimelineReadReceiptDelta, TimelineReadReceiptEntry, TimelineScope,
    TimelineView,
};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::*;
use crate::{
    event_bus::{AppEvent, EventBus},
    search::SearchIndexService,
};

const CLIENT_ID: &str = "read-receipts-test-client";

fn search_path() -> PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-read-receipts-test-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}

fn receipt_with_ts(ts: Option<u64>) -> Receipt {
    let mut receipt = Receipt::default();
    receipt.ts = ts.map(|ms| MilliSecondsSinceUnixEpoch(ms.try_into().expect("valid js_int ts")));
    receipt
}

fn ignored_users_account_data(user_ids: &[&str]) -> Raw<AnyGlobalAccountDataEvent> {
    let mut map = serde_json::Map::new();
    for user_id in user_ids {
        map.insert((*user_id).to_owned(), json!({}));
    }
    serde_json::from_value(json!({
        "type": "m.ignored_user_list",
        "content": { "ignored_users": map }
    }))
    .expect("serialize m.ignored_user_list account data")
}

#[test]
fn filters_own_user_sender_and_ignored_users_before_sorting_and_counting() {
    let own = user_id!("@me:example.org");
    let sender = user_id!("@sender:example.org");
    let ignored = user_id!("@ignored:example.org");
    let alice = user_id!("@alice:example.org");
    let bob = user_id!("@bob:example.org");

    let raw: Vec<(OwnedUserId, Receipt)> = vec![
        (own.to_owned(), receipt_with_ts(Some(9_000))),
        (sender.to_owned(), receipt_with_ts(Some(8_000))),
        (ignored.to_owned(), receipt_with_ts(Some(7_000))),
        (bob.to_owned(), receipt_with_ts(Some(1_000))),
        (alice.to_owned(), receipt_with_ts(Some(2_000))),
    ];
    let ignored_set = HashSet::from([ignored.to_string()]);

    let private_only = HashSet::new();

    let sorted = filter_and_sort_receipts(
        raw.iter().map(|(u, r)| (u, r)),
        own.as_str(),
        sender.as_str(),
        &ignored_set,
        &private_only,
    );

    assert_eq!(
        sorted,
        vec![
            EligibleReceipt {
                user_id: alice.to_owned(),
                timestamp_ms: Some(2_000),
            },
            EligibleReceipt {
                user_id: bob.to_owned(),
                timestamp_ms: Some(1_000),
            },
        ]
    );
}

#[test]
fn deterministic_sorting_is_invariant_to_swap_remove_order_and_places_none_last() {
    let own = "@me:example.org";
    let sender = "@sender:example.org";
    let ignored = HashSet::new();

    let order_a: Vec<(OwnedUserId, Receipt)> = vec![
        (
            user_id!("@zoe:example.org").to_owned(),
            receipt_with_ts(None),
        ),
        (
            user_id!("@bob:example.org").to_owned(),
            receipt_with_ts(Some(500)),
        ),
        (
            user_id!("@carol:example.org").to_owned(),
            receipt_with_ts(Some(1_000)),
        ),
        (
            user_id!("@alice:example.org").to_owned(),
            receipt_with_ts(Some(500)),
        ),
        (
            user_id!("@dan:example.org").to_owned(),
            receipt_with_ts(None),
        ),
        (
            user_id!("@erin:example.org").to_owned(),
            receipt_with_ts(Some(0)),
        ),
    ];

    // Simulate `IndexMap::swap_remove`-like permutation of the exact same receipts.
    let order_b: Vec<(OwnedUserId, Receipt)> = vec![
        order_a[4].clone(),
        order_a[3].clone(),
        order_a[5].clone(),
        order_a[0].clone(),
        order_a[2].clone(),
        order_a[1].clone(),
    ];

    let sorted_a = filter_and_sort_receipts(
        order_a.iter().map(|(u, r)| (u, r)),
        own,
        sender,
        &ignored,
        &ignored,
    );
    let sorted_b = filter_and_sort_receipts(
        order_b.iter().map(|(u, r)| (u, r)),
        own,
        sender,
        &ignored,
        &ignored,
    );

    assert_eq!(sorted_a, sorted_b);
    let ids: Vec<(&str, Option<u64>)> = sorted_a
        .iter()
        .map(|entry| (entry.user_id.as_str(), entry.timestamp_ms))
        .collect();
    assert_eq!(
        ids,
        vec![
            ("@carol:example.org", Some(1_000)),
            ("@alice:example.org", Some(500)),
            ("@bob:example.org", Some(500)),
            ("@erin:example.org", Some(0)),
            ("@dan:example.org", None),
            ("@zoe:example.org", None),
        ]
    );
}

#[test]
fn sanitizes_avatar_mxc_urls_and_rejects_untrusted_schemes() {
    assert_eq!(
        sanitize_avatar_mxc(Some("mxc://example.org/valid123")),
        Some("mxc://example.org/valid123".to_owned())
    );
    for invalid in [
        "https://evil.example/avatar.png",
        "http://example.org/a.png",
        "javascript:alert(1)",
        "data:image/png;base64,AAAA",
        "mxc://example.org/",
        "mxc:///missing-server",
        "mxc://no-slash",
        "",
    ] {
        assert_eq!(
            sanitize_avatar_mxc(Some(invalid)),
            None,
            "untrusted or malformed avatar URL `{invalid}` must be rejected"
        );
    }

    let mut member_map = HashMap::new();
    member_map.insert(
        "@alice:example.org".to_owned(),
        (
            "Alice".to_owned(),
            Some("https://evil.example/a.png".to_owned()),
        ),
    );
    member_map.insert(
        "@bob:example.org".to_owned(),
        (
            "@bob:example.org".to_owned(),
            Some("mxc://example.org/bob".to_owned()),
        ),
    );
    let cache = ReceiptProfileCache::from_member_map(&member_map);
    assert_eq!(
        cache.get("@alice:example.org"),
        Some((Some("Alice".to_owned()), None))
    );
    assert_eq!(
        cache.get("@bob:example.org"),
        Some((None, Some("mxc://example.org/bob".to_owned())))
    );
}

#[test]
fn diff_read_receipts_emits_two_deltas_when_reader_moves_from_a_to_b() {
    let bob_summary = TimelineEventReadReceipts {
        readers: vec![TimelineReadReceiptEntry {
            user_id: "@bob:example.org".to_owned(),
            display_name: Some("Bob".to_owned()),
            avatar_url: None,
            timestamp_ms: Some(100),
        }],
        total_count: 1,
    };

    let mut before = HashMap::new();
    before.insert("$event_a:example.org".to_owned(), bob_summary.clone());

    let mut after = HashMap::new();
    after.insert("$event_b:example.org".to_owned(), bob_summary.clone());

    let deltas = diff_read_receipts(&before, &after);
    assert_eq!(
        deltas,
        vec![
            TimelineReadReceiptDelta {
                event_id: "$event_a:example.org".to_owned(),
                receipts: None,
            },
            TimelineReadReceiptDelta {
                event_id: "$event_b:example.org".to_owned(),
                receipts: Some(bob_summary),
            },
        ]
    );

    // Unchanged state produces zero deltas.
    assert!(diff_read_receipts(&after, &after).is_empty());
}

#[test]
fn clamp_page_limit_enforces_server_bounds_and_default() {
    assert_eq!(clamp_read_receipts_page_limit(None), 50);
    assert_eq!(clamp_read_receipts_page_limit(Some(0)), 1);
    assert_eq!(clamp_read_receipts_page_limit(Some(1)), 1);
    assert_eq!(clamp_read_receipts_page_limit(Some(25)), 25);
    assert_eq!(clamp_read_receipts_page_limit(Some(100)), 100);
    assert_eq!(clamp_read_receipts_page_limit(Some(500)), 100);
    assert_eq!(clamp_read_receipts_page_limit(Some(u32::MAX)), 100);
}

#[tokio::test]
async fn live_receipt_move_emits_two_deltas_zero_timeline_updates_and_never_leaks_private_receipts()
{
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!receipt-stream:example.org");
    let room = server.sync_joined_room(&client, rid).await;

    let own = room.own_user_id().to_owned();
    let bob = user_id!("@bob:example.org");
    let carol = user_id!("@carol:example.org");
    let departed = user_id!("@departed:example.org");
    let ev_a = event_id!("$ev_a:example.org");
    let ev_b = event_id!("$ev_b:example.org");

    let f = EventFactory::new().room(rid);
    let initial_receipt = f
        .read_receipts()
        .add_with_timestamp(
            ev_a,
            bob,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(2_000))),
        )
        // Private receipt must NEVER be projected.
        .add_with_timestamp(
            ev_a,
            carol,
            ReceiptType::ReadPrivate,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(3_000))),
        )
        // Departed member (LEAVE membership) resolved strictly via local get_member_no_sync.
        .add_with_timestamp(
            ev_a,
            departed,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(1_000))),
        )
        // Own receipt must NEVER be projected.
        .add_with_timestamp(
            ev_a,
            &own,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(4_000))),
        )
        .into_event();

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_state_event(
                    f.member(bob)
                        .membership(MembershipState::Join)
                        .display_name("Bob")
                        .avatar_url(mxc_uri!("mxc://example.org/bob")),
                )
                .add_state_event(
                    f.member(departed)
                        .membership(MembershipState::Leave)
                        .display_name("Former Member")
                        .avatar_url(mxc_uri!("mxc://example.org/departed")),
                )
                .add_timeline_event(f.text_msg("hello A").sender(&own).event_id(ev_a))
                .add_timeline_event(f.text_msg("hello B").sender(&own).event_id(ev_b))
                .add_receipt(initial_receipt),
        )
        .await;

    // Mock `/members` endpoint during initial `open_timeline` (`build_member_map_for_room`),
    // returning empty so we verify `get_member_no_sync` still resolves from local state store.
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .mount(server.server())
        .await;

    let events = Arc::new(EventBus::new());
    let mut bus_rx = events.subscribe();
    let manager = TimelineManager::new(
        events,
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );

    let opened = manager
        .open_timeline(CLIENT_ID, room.clone(), own.to_string())
        .await
        .expect("open timeline");

    // Initial snapshot has `$ev_a` with Bob + Departed (NOT own user, NOT carol's private receipt).
    let ev_a_receipts = opened
        .read_receipts
        .get(ev_a.as_str())
        .expect("initial receipts for ev_a");
    assert_eq!(ev_a_receipts.total_count, 2);
    let initial_readers: Vec<(&str, Option<&str>, Option<&str>)> = ev_a_receipts
        .readers
        .iter()
        .map(|entry| {
            (
                entry.user_id.as_str(),
                entry.display_name.as_deref(),
                entry.avatar_url.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        initial_readers,
        vec![
            (
                "@bob:example.org",
                Some("Bob"),
                Some("mxc://example.org/bob")
            ),
            (
                "@departed:example.org",
                Some("Former Member"),
                Some("mxc://example.org/departed")
            ),
        ]
    );
    assert!(!opened.read_receipts.contains_key(ev_b.as_str()));

    // Move Bob and Departed from `$ev_a` to `$ev_b`, plus send a private receipt for Carol on `$ev_b`.
    let move_receipt = f
        .read_receipts()
        .add(ev_b, bob, ReceiptType::Read, ReceiptThread::Main)
        .add(ev_b, departed, ReceiptType::Read, ReceiptThread::Main)
        .add(ev_b, carol, ReceiptType::ReadPrivate, ReceiptThread::Main)
        .into_event();
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid).add_receipt(move_receipt),
        )
        .await;

    let mut receipt_updates = Vec::new();
    let mut timeline_updates = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(500), async {
        while receipt_updates.is_empty() {
            match bus_rx.recv().await {
                Ok(AppEvent::TimelineReadReceiptsUpdated {
                    view,
                    generation,
                    updates,
                }) => {
                    assert_eq!(view, opened.view);
                    assert_eq!(generation, opened.generation);
                    receipt_updates.extend(updates);
                }
                Ok(AppEvent::TimelineUpdate { diffs, .. }) => {
                    timeline_updates.extend(diffs);
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    })
    .await;

    // Drain any straggler events briefly to confirm 0 TimelineUpdate diffs were emitted.
    let _ = tokio::time::timeout(Duration::from_millis(100), async {
        while let Ok(event) = bus_rx.recv().await {
            if let AppEvent::TimelineUpdate { diffs, .. } = event {
                timeline_updates.extend(diffs);
            }
        }
    })
    .await;

    assert!(
        timeline_updates.is_empty(),
        "receipt-only move must emit 0 TimelineUpdate diffs, got {timeline_updates:?}"
    );
    assert_eq!(receipt_updates.len(), 2);
    assert_eq!(
        receipt_updates[0],
        TimelineReadReceiptDelta {
            event_id: ev_a.to_string(),
            receipts: None,
        }
    );
    assert_eq!(receipt_updates[1].event_id, ev_b.as_str());
    let moved = receipt_updates[1]
        .receipts
        .as_ref()
        .expect("ev_b has moved receipts");
    assert_eq!(moved.total_count, 2);
    assert!(moved.readers.iter().all(|r| r.user_id != carol.as_str()));

    // Now ignore `@bob:example.org` via sync account data while timeline is open:
    // live_driver must immediately emit a delta removing Bob with 0 TimelineUpdate diffs.
    server
        .mock_sync()
        .ok_and_run(&client, |builder| {
            builder.add_global_account_data(ignored_users_account_data(&[bob.as_str()]));
        })
        .await;

    let mut ignore_deltas = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(500), async {
        while ignore_deltas.is_empty() {
            match bus_rx.recv().await {
                Ok(AppEvent::TimelineReadReceiptsUpdated { updates, .. }) => {
                    ignore_deltas.extend(updates);
                }
                Ok(AppEvent::TimelineUpdate { diffs, .. }) => {
                    timeline_updates.extend(diffs);
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    })
    .await;

    assert!(timeline_updates.is_empty());
    assert_eq!(ignore_deltas.len(), 1);
    assert_eq!(ignore_deltas[0].event_id, ev_b.as_str());
    let after_ignore = ignore_deltas[0]
        .receipts
        .as_ref()
        .expect("departed reader still remains");
    assert_eq!(after_ignore.total_count, 1);
    assert_eq!(after_ignore.readers.len(), 1);
    assert_eq!(after_ignore.readers[0].user_id, departed.as_str());

    opened.subscription.shutdown().await;
}

#[tokio::test]
async fn inline_cap_is_8_with_accurate_total_count_and_get_event_read_receipts_paginates_and_validates()
 {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!many-readers:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();
    let ev = event_id!("$popular:example.org");
    let other_ev = event_id!("$other:example.org");
    let sender = user_id!("@author:example.org");
    let ignored_top = user_id!("@ignored_top:example.org");

    let f = EventFactory::new().room(rid);
    let mut receipt_builder = f.read_receipts();
    // 55 eligible readers with deterministic timestamps 1000..=1054.
    let mut expected_user_ids = Vec::new();
    for i in 0..55u32 {
        let uid: OwnedUserId =
            UserId::parse(format!("@reader_{i:02}:example.org")).expect("valid test user id");
        expected_user_ids.push(uid.clone());
        receipt_builder = receipt_builder.add_with_timestamp(
            ev,
            &uid,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(matrix_sdk::ruma::UInt::from(
                1_000u32 + i,
            ))),
        );
    }
    // Add sender self-receipt and an ignored user with HIGHER timestamps to prove
    // both are excluded BEFORE counting and BEFORE slicing the top-8 inline preview!
    receipt_builder = receipt_builder
        .add_with_timestamp(
            ev,
            sender,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(9_999))),
        )
        .add_with_timestamp(
            ev,
            ignored_top,
            ReceiptType::Read,
            ReceiptThread::Main,
            Some(MilliSecondsSinceUnixEpoch(uint!(9_998))),
        );

    let mut room_builder = JoinedRoomBuilder::new(rid)
        .add_timeline_event(f.text_msg("popular post").sender(sender).event_id(ev))
        .add_receipt(receipt_builder.into_event());
    // Give one reader a real display name and avatar; leave others missing to exercise negative miss caching.
    room_builder = room_builder.add_state_event(
        f.member(&expected_user_ids[54])
            .membership(MembershipState::Join)
            .display_name("Newest Reader")
            .avatar_url(mxc_uri!("mxc://example.org/newest")),
    );

    // Sync m.ignored_user_list first (since Matrix SDK clears room event caches on ignore list updates),
    // then sync the room's message and read receipts.
    server
        .mock_sync()
        .ok_and_run(&client, |builder| {
            builder.add_global_account_data(ignored_users_account_data(&[ignored_top.as_str()]));
        })
        .await;
    server.sync_room(&client, room_builder).await;

    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .mount(server.server())
        .await;

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );
    let opened = manager
        .open_timeline(CLIENT_ID, room.clone(), own.to_string())
        .await
        .expect("open timeline");

    // 1. Inline preview is capped at 8, sorted newest-first, with accurate total_count = 55.
    let inline = opened
        .read_receipts
        .get(ev.as_str())
        .expect("inline receipts present");
    assert_eq!(inline.total_count, 55);
    assert_eq!(inline.readers.len(), MAX_INLINE_READ_RECEIPTS);
    assert_eq!(inline.readers[0].user_id, "@reader_54:example.org");
    assert_eq!(
        inline.readers[0].display_name.as_deref(),
        Some("Newest Reader")
    );
    assert_eq!(
        inline.readers[0].avatar_url.as_deref(),
        Some("mxc://example.org/newest")
    );
    assert_eq!(inline.readers[0].timestamp_ms, Some(1_054));
    assert_eq!(inline.readers[7].user_id, "@reader_47:example.org");
    assert_eq!(inline.readers[7].timestamp_ms, Some(1_047));

    // 2. Paginated command: default limit = 50, has_more = true.
    let page1 = manager
        .get_event_read_receipts(&opened.view, opened.generation, ev.as_str(), 0, None)
        .await
        .expect("first page");
    assert_eq!(page1.total_count, 55);
    assert_eq!(page1.readers.len(), 50);
    assert!(page1.has_more);
    assert_eq!(page1.readers[0].user_id, "@reader_54:example.org");
    assert_eq!(page1.readers[49].user_id, "@reader_05:example.org");

    // Second page: offset = 50, remaining 5, has_more = false.
    let page2 = manager
        .get_event_read_receipts(&opened.view, opened.generation, ev.as_str(), 50, None)
        .await
        .expect("second page");
    assert_eq!(page2.total_count, 55);
    assert_eq!(page2.readers.len(), 5);
    assert!(!page2.has_more);
    assert_eq!(page2.readers[0].user_id, "@reader_04:example.org");
    assert_eq!(page2.readers[4].user_id, "@reader_00:example.org");

    // Limit clamping: 0 -> 1, 500 -> 100 (bounded by total 55).
    let clamped_min = manager
        .get_event_read_receipts(&opened.view, opened.generation, ev.as_str(), 0, Some(0))
        .await
        .expect("min clamped page");
    assert_eq!(clamped_min.readers.len(), 1);
    assert!(clamped_min.has_more);

    let clamped_max = manager
        .get_event_read_receipts(&opened.view, opened.generation, ev.as_str(), 0, Some(500))
        .await
        .expect("max clamped page");
    assert_eq!(clamped_max.readers.len(), 55);
    assert!(!clamped_max.has_more);

    // Offset past end returns empty page cleanly.
    let past_end = manager
        .get_event_read_receipts(&opened.view, opened.generation, ev.as_str(), 999, Some(50))
        .await
        .expect("past-end page");
    assert_eq!(past_end.total_count, 55);
    assert!(past_end.readers.is_empty());
    assert!(!past_end.has_more);

    // 3. Security validations:
    // Reject `$local:*` synthetic IDs.
    assert!(
        manager
            .get_event_read_receipts(&opened.view, opened.generation, "$local:txn-1", 0, None)
            .await
            .is_err()
    );
    // Reject malformed event IDs.
    assert!(
        manager
            .get_event_read_receipts(&opened.view, opened.generation, "not-an-event-id", 0, None)
            .await
            .is_err()
    );
    // Reject stale generation.
    assert!(
        manager
            .get_event_read_receipts(&opened.view, opened.generation + 1, ev.as_str(), 0, None)
            .await
            .is_err()
    );
    // Reject event outside the active timeline view.
    assert!(
        manager
            .get_event_read_receipts(&opened.view, opened.generation, other_ev.as_str(), 0, None)
            .await
            .is_err()
    );

    opened.subscription.shutdown().await;

    // Closed view is rejected.
    assert!(
        manager
            .get_event_read_receipts(&opened.view, opened.generation, ev.as_str(), 0, None)
            .await
            .is_err()
    );

    // Non-joined room is rejected.
    let invited_rid = room_id!("!invited-receipts:example.org");
    let invited_room = server
        .sync_room(&client, InvitedRoomBuilder::new(invited_rid))
        .await;
    let invited_timeline = Arc::new(
        matrix_sdk_ui::timeline::TimelineBuilder::new(&invited_room)
            .build()
            .await
            .expect("invited timeline builds"),
    );
    let invited_view = TimelineView::new(CLIENT_ID, invited_rid.as_str());
    let reservation = manager.sessions.reserve(invited_view.clone());
    let invited_gen = reservation.generation();
    let session = crate::timeline_manager::session::TimelineSession::prepared(
        invited_timeline,
        invited_room,
        invited_gen,
        crate::timeline_manager::timeline_item_id_scope(
            CLIENT_ID,
            invited_rid.as_str(),
            invited_gen.value(),
        ),
    );
    let _ = reservation
        .claim()
        .expect("claim invited")
        .install(session)
        .unwrap_or_else(|_| panic!("install invited"));

    assert!(
        manager
            .get_event_read_receipts(&invited_view, invited_gen.value(), ev.as_str(), 0, None)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn thread_scoped_timeline_exposes_initial_and_paginated_read_receipts() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!thread-receipts:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();
    let bob = user_id!("@bob:example.org");
    let root_ev = event_id!("$thread_root:example.org");
    let reply_ev = event_id!("$thread_reply:example.org");

    let f = EventFactory::new().room(rid);
    let thread_receipt = f
        .read_receipts()
        .add_with_timestamp(
            reply_ev,
            bob,
            ReceiptType::Read,
            ReceiptThread::Thread(root_ev.to_owned()),
            Some(MilliSecondsSinceUnixEpoch(uint!(2_500))),
        )
        .into_event();

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(rid)
                .add_state_event(
                    f.member(bob)
                        .membership(MembershipState::Join)
                        .display_name("Bob")
                        .avatar_url(mxc_uri!("mxc://example.org/bob-thread")),
                )
                .add_timeline_event(f.text_msg("root").sender(&own).event_id(root_ev))
                .add_timeline_event(
                    f.text_msg("reply")
                        .sender(&own)
                        .in_thread(root_ev, root_ev)
                        .event_id(reply_ev),
                )
                .add_receipt(thread_receipt),
        )
        .await;

    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/members$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .mount(server.server())
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v1/rooms/.*/relations/.*$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .mount(server.server())
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/event/.*$"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "not found"
        })))
        .mount(server.server())
        .await;

    let manager = TimelineManager::new(
        Arc::new(EventBus::new()),
        Arc::new(SearchIndexService::open(search_path()).expect("search index opens")),
    );

    let room_open = manager
        .open_timeline(CLIENT_ID, room.clone(), own.to_string())
        .await
        .expect("open room timeline");
    let thread_open = manager
        .open_scoped_timeline(
            CLIENT_ID,
            room.clone(),
            own.to_string(),
            TimelineScope::Thread {
                root_event_id: root_ev.to_string(),
            },
            room_open.generation,
        )
        .await
        .expect("open thread timeline");

    let initial = thread_open
        .read_receipts
        .get(reply_ev.as_str())
        .expect("thread initial receipt on reply");
    assert_eq!(initial.total_count, 1);
    assert_eq!(initial.readers.len(), 1);
    assert_eq!(initial.readers[0].user_id, "@bob:example.org");
    assert_eq!(initial.readers[0].display_name.as_deref(), Some("Bob"));
    assert_eq!(
        initial.readers[0].avatar_url.as_deref(),
        Some("mxc://example.org/bob-thread")
    );
    assert_eq!(initial.readers[0].timestamp_ms, Some(2_500));

    let page = manager
        .get_event_read_receipts(
            &thread_open.view,
            thread_open.generation,
            reply_ev.as_str(),
            0,
            Some(10),
        )
        .await
        .expect("thread paginated receipts");
    assert_eq!(page.total_count, 1);
    assert!(!page.has_more);
    assert_eq!(page.readers, initial.readers);

    thread_open.subscription.shutdown().await;
    room_open.subscription.shutdown().await;
}

#[test]
fn clear_negative_misses_drops_empty_entries_and_retains_positive_profiles() {
    let mut cache = ReceiptProfileCache::default();
    cache.insert("@miss:example.org".to_owned(), None, None);
    cache.insert(
        "@empty_name:example.org".to_owned(),
        Some(String::new()),
        None,
    );
    cache.insert(
        "@name_only:example.org".to_owned(),
        Some("Alice".to_owned()),
        None,
    );
    cache.insert(
        "@avatar_only:example.org".to_owned(),
        None,
        Some("mxc://example.org/bob".to_owned()),
    );
    cache.insert(
        "@both:example.org".to_owned(),
        Some("Carol".to_owned()),
        Some("mxc://example.org/carol".to_owned()),
    );

    cache.clear_negative_misses();

    assert_eq!(cache.get("@miss:example.org"), None);
    assert_eq!(cache.get("@empty_name:example.org"), None);
    assert_eq!(
        cache.get("@name_only:example.org"),
        Some((Some("Alice".to_owned()), None))
    );
    assert_eq!(
        cache.get("@avatar_only:example.org"),
        Some((None, Some("mxc://example.org/bob".to_owned())))
    );
    assert_eq!(
        cache.get("@both:example.org"),
        Some((
            Some("Carol".to_owned()),
            Some("mxc://example.org/carol".to_owned())
        ))
    );
}

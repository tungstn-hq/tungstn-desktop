use std::sync::atomic::Ordering;

use futures_util::StreamExt;
use matrix_sdk::ruma::OwnedRoomId;
use matrix_sdk_test::{InvitedRoomBuilder, LeftRoomBuilder};
use matrix_sdk_ui::room_list_service::ALL_ROOMS_LIST_NAME;
use serde_json::Value;
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::{
    room::{CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE},
    space::{SPACE_BANNER_EVENT_TYPE, SpaceHandle},
    sync::{
        ActiveRoomSubscription, SessionInvalidationDecision, SessionInvalidationHandler,
        SyncService,
    },
};

use super::*;

#[tokio::test]
async fn sdk_upgrade_projects_banner_updates_and_retains_sticky_room_subscriptions() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let session = Arc::new(ClientSession::new(
        TEST_CLIENT_ID.to_owned(),
        client.clone(),
        None,
    ));
    let service = SyncService::new(
        session,
        TEST_CLIENT_ID.to_owned(),
        Arc::new(EventBus::new()),
        Arc::new(
            SearchIndexService::open(temp_path("sdk-upgrade", "sqlite3")).expect("search store"),
        ),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await
    .expect("production sync service builds");
    let first = room_id!("!first:example.org");
    let second = room_id!("!second:example.org");
    assert_eq!(
        service.subscribe_to_active_room(first).await,
        ActiveRoomSubscription::Inactive,
        "inactive observers reject subscriptions"
    );
    service.room_list.observing.store(true, Ordering::Release);
    let room_list = service.native.room_list_service();
    let mut sync = Box::pin(room_list.sync());

    for (round, content) in [
        json!({"url": "mxc://example.org/initial"}),
        json!({"url": "mxc://example.org/updated"}),
        json!({}),
        json!({"url": "mxc://example.org/restarted"}),
    ]
    .into_iter()
    .enumerate()
    {
        if round == 1 {
            assert_eq!(
                service.subscribe_to_active_room(first).await,
                ActiveRoomSubscription::NewlySubscribed
            );
        } else if round == 2 {
            assert_eq!(
                service.subscribe_to_active_room(second).await,
                ActiveRoomSubscription::NewlySubscribed
            );
        } else if round == 3 {
            drop(sync);
            service.room_list.stop_observing().await;
            assert_eq!(
                service.subscribe_to_active_room(first).await,
                ActiveRoomSubscription::Inactive
            );
            service.room_list.observing.store(true, Ordering::Release);
            // Retain joined rooms across restart while re-subscribing to the active room.
            assert!(
                service
                    .subscribe_to_active_room(second)
                    .await
                    .is_subscribed()
            );
            sync = Box::pin(room_list.sync());
        }
        let response_content = content.clone();
        let response = Mock::given(method("POST"))
            .and(path_regex(r"/_matrix/client/unstable/org.matrix.simplified_msc3575/sync$"))
            .respond_with(move |request: &Request| {
                let body: Value = request.body_json().expect("sync request JSON");
                ResponseTemplate::new(200).set_body_json(json!({
                    "txn_id": body["txn_id"],
                    "pos": round.to_string(),
                    "lists": {ALL_ROOMS_LIST_NAME: {"count": 2}},
                    "rooms": {first: {
                        "initial": round == 0,
                        "required_state": [
                            {"type": "m.room.create", "state_key": "", "event_id": "$create", "sender": "@alice:example.org", "origin_server_ts": 1, "content": {"type": "m.space", "room_version": "11"}},
                            {"type": SPACE_BANNER_EVENT_TYPE, "state_key": "", "event_id": format!("$banner{round}"), "sender": "@alice:example.org", "origin_server_ts": round + 2, "content": response_content}
                        ]
                    }}
                }))
            }).expect(1).mount_as_scoped(server.server()).await;

        tokio::time::timeout(Duration::from_secs(5), sync.next())
            .await
            .expect("sync completes")
            .expect("sync stream stays open")
            .expect("sync succeeds");
        let requests = server.received_requests().await.expect("recorded requests");
        let request: Value = requests
            .iter()
            .rev()
            .find(|request| request.method == "POST" && request.url.path().ends_with("/sync"))
            .expect("sync request")
            .body_json()
            .expect("sync JSON");
        if round == 0 {
            assert_eq!(request["conn_id"], "tungstn-main-v6");
            assert!(
                request.get("pos").is_none(),
                "new connection fully hydrates"
            );
            let state = request["lists"][ALL_ROOMS_LIST_NAME]["required_state"]
                .as_array()
                .expect("list required state");
            assert!(state.contains(&json!([SPACE_BANNER_EVENT_TYPE, ""])));
            assert!(state.contains(&json!([CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, ""])));
            assert!(state.contains(&json!([MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE, ""])));
            assert!(state.contains(&json!(["m.image_pack", "*"])));
            assert!(state.contains(&json!(["im.ponies.room_emotes", "*"])));
            assert!(state.contains(&json!(["com.tungstn.emoji.meta", "*"])));
            assert!(state.contains(&json!(["com.tungstn.emoji.repair", "*"])));
        } else if round <= 2 {
            let active = if round == 1 { first } else { second };
            let subscriptions = request["room_subscriptions"]
                .as_object()
                .expect("subscriptions");
            let expected_len = if round == 1 { 1 } else { 2 };
            assert_eq!(
                subscriptions.len(),
                expected_len,
                "switching retains recent joined rooms in the bounded sticky LRU"
            );
            assert!(
                subscriptions.contains_key(first.as_str()),
                "joined room remains subscribed in sticky LRU"
            );
            let state = subscriptions[active.as_str()]["required_state"]
                .as_array()
                .expect("subscription state");
            assert!(state.contains(&json!([SPACE_BANNER_EVENT_TYPE, ""])));
            assert!(state.contains(&json!([CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, ""])));
            assert!(state.contains(&json!([MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE, ""])));
        }
        let room = client.get_room(first).expect("synced space");
        let space = SpaceHandle::from_matrix_room(TEST_CLIENT_ID, room)
            .summary()
            .await;
        assert_eq!(
            space.banner_url.as_deref(),
            content.get("url").and_then(Value::as_str)
        );
        drop(response);
    }
    service.room_list.stop_observing().await;
}

#[tokio::test]
async fn sticky_lru_keeps_recent_joined_rooms_without_re_inserting_or_marking_members_missing()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (observer, _events) = test_service(client.clone()).await?;
    observer.observing.store(true, Ordering::Release);

    let room_a_id = room_id!("!sticky-a:example.org");
    let room_b_id = room_id!("!sticky-b:example.org");
    let room_a = server.sync_joined_room(&client, room_a_id).await;
    let _room_b = server.sync_joined_room(&client, room_b_id).await;

    assert_eq!(
        observer.subscribe_to_active_room(room_a_id).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    assert_eq!(observer.set_room_subscriptions_call_count(), 1);

    // Sync room A's members after initial subscription so we can prove returning to A never
    // re-inserts A as Entry::Vacant (which would call `room.mark_members_missing()`).
    server
        .mock_get_members()
        .ok(Vec::new())
        .mock_once()
        .mount()
        .await;
    room_a.sync_members().await?;
    assert!(room_a.are_members_synced());

    // Switching A -> B retains A in the sticky set and keeps A's members synced.
    assert_eq!(
        observer.subscribe_to_active_room(room_b_id).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    assert_eq!(observer.set_room_subscriptions_call_count(), 2);
    assert_eq!(
        observer.sticky_subscription_ids().await,
        vec![room_b_id.to_owned(), room_a_id.to_owned()]
    );
    assert!(
        room_a.are_members_synced(),
        "retaining room A in sticky subscriptions must not mark its members missing"
    );

    // Switching B -> A is an exact no-op for SDK subscriptions and promotes A back to MRU.
    assert_eq!(
        observer.subscribe_to_active_room(room_a_id).await,
        ActiveRoomSubscription::AlreadySubscribed
    );
    assert_eq!(
        observer.set_room_subscriptions_call_count(),
        2,
        "re-selecting an already-subscribed room must not call set_room_subscriptions"
    );
    assert_eq!(
        observer.sticky_subscription_ids().await,
        vec![room_a_id.to_owned(), room_b_id.to_owned()]
    );
    assert!(
        room_a.are_members_synced(),
        "returning to already-subscribed room A must preserve synced members"
    );

    Ok(())
}

#[tokio::test]
async fn sticky_lru_evicts_least_recently_used_room_when_cap_exceeded() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (observer, _events) = test_service(client.clone()).await?;
    observer.observing.store(true, Ordering::Release);

    let room_ids: Vec<OwnedRoomId> = (0..10)
        .map(|index| {
            OwnedRoomId::try_from(format!("!sticky-cap-{index}:example.org")).expect("room id")
        })
        .collect();
    for room_id in &room_ids {
        server.sync_joined_room(&client, room_id).await;
    }

    for room_id in &room_ids[..MAX_ACTIVE_ROOM_SUBSCRIPTIONS] {
        assert_eq!(
            observer.subscribe_to_active_room(room_id).await,
            ActiveRoomSubscription::NewlySubscribed
        );
    }
    assert_eq!(
        observer.sticky_subscription_ids().await.len(),
        MAX_ACTIVE_ROOM_SUBSCRIPTIONS
    );
    let calls_before_touch = observer.set_room_subscriptions_call_count();

    // Touching room 0 promotes it to MRU without mutating SDK subscriptions, making room 1 LRU.
    assert_eq!(
        observer.subscribe_to_active_room(&room_ids[0]).await,
        ActiveRoomSubscription::AlreadySubscribed
    );
    assert_eq!(
        observer.set_room_subscriptions_call_count(),
        calls_before_touch
    );

    // Subscribing past the cap evicts room 1 (LRU), preserving room 0.
    let overflow_first = &room_ids[MAX_ACTIVE_ROOM_SUBSCRIPTIONS];
    assert_eq!(
        observer.subscribe_to_active_room(overflow_first).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    let after_evict = observer.sticky_subscription_ids().await;
    assert_eq!(after_evict.len(), MAX_ACTIVE_ROOM_SUBSCRIPTIONS);
    assert!(after_evict.contains(&room_ids[0]));
    assert!(after_evict.contains(overflow_first));
    assert!(!after_evict.contains(&room_ids[1]));

    // Subscribing to the next room evicts room 2.
    let overflow_second = &room_ids[MAX_ACTIVE_ROOM_SUBSCRIPTIONS + 1];
    assert_eq!(
        observer.subscribe_to_active_room(overflow_second).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    let after_second_evict = observer.sticky_subscription_ids().await;
    assert_eq!(after_second_evict.len(), MAX_ACTIVE_ROOM_SUBSCRIPTIONS);
    assert!(!after_second_evict.contains(&room_ids[2]));

    // Re-visiting evicted room 1 counts as newly subscribed again.
    assert_eq!(
        observer.subscribe_to_active_room(&room_ids[1]).await,
        ActiveRoomSubscription::NewlySubscribed
    );

    Ok(())
}

#[tokio::test]
async fn space_working_set_holds_active_plus_six_space_rooms_skips_noops_and_respects_evictions()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (observer, _events) = test_service(client.clone()).await?;
    observer.observing.store(true, Ordering::Release);

    let active = room_id!("!tier0-active:example.org");
    let visited_old = room_id!("!tier0-visited-old:example.org");
    let hidden_vault = room_id!("!tier0-vault:example.org");
    let invited = room_id!("!tier0-invited:example.org");
    server.sync_joined_room(&client, active).await;
    server.sync_joined_room(&client, visited_old).await;
    server.sync_joined_room(&client, hidden_vault).await;
    server
        .sync_room(&client, InvitedRoomBuilder::new(invited))
        .await;
    let _vault_guard = observer
        .session
        .pin_pending_vault_room(hidden_vault.to_owned());

    let space_rooms: Vec<OwnedRoomId> = (0..8)
        .map(|i| OwnedRoomId::try_from(format!("!tier0-space-{i}:example.org")).expect("room id"))
        .collect();
    for room_id in &space_rooms {
        server.sync_joined_room(&client, room_id).await;
    }

    // Visit an older room first so sticky LRU has a fallback entry.
    assert_eq!(
        observer.subscribe_to_active_room(visited_old).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    assert!(observer.is_room_subscribed(visited_old));
    assert_eq!(
        observer.subscribe_to_active_room(active).await,
        ActiveRoomSubscription::NewlySubscribed
    );

    // Apply a small space working set (2 space rooms + 1 active) -> visited_old fills remaining slot.
    let small_changed = observer
        .set_space_working_set(
            1,
            Some(active),
            &[
                hidden_vault.to_owned(),
                invited.to_owned(),
                space_rooms[0].clone(),
                space_rooms[1].clone(),
            ],
        )
        .await;
    assert!(small_changed);
    let ids = observer.sticky_subscription_ids().await;
    assert_eq!(
        ids,
        vec![
            active.to_owned(),
            space_rooms[0].clone(),
            space_rooms[1].clone(),
            visited_old.to_owned(),
        ]
    );
    assert!(observer.is_room_subscribed(active));
    assert!(observer.is_room_subscribed(&space_rooms[0]));
    assert!(observer.is_room_subscribed(&space_rooms[1]));
    assert!(observer.is_room_subscribed(visited_old));
    assert!(!observer.is_room_subscribed(hidden_vault));
    assert!(!observer.is_room_subscribed(invited));

    // Repeating the same space working set is an exact no-op (zero SDK calls).
    let calls_before_noop = observer.set_room_subscriptions_call_count();
    let noop_changed = observer
        .set_space_working_set(
            2,
            Some(active),
            &[space_rooms[0].clone(), space_rooms[1].clone()],
        )
        .await;
    assert!(!noop_changed);
    assert_eq!(
        observer.set_room_subscriptions_call_count(),
        calls_before_noop
    );

    // Apply 8 space rooms + 1 active -> hard cap 7 total (active + 6 space rooms).
    assert!(
        observer
            .set_space_working_set(3, Some(active), &space_rooms)
            .await
    );
    let full_ids = observer.sticky_subscription_ids().await;
    assert_eq!(full_ids.len(), MAX_ACTIVE_ROOM_SUBSCRIPTIONS);
    assert_eq!(full_ids[0], active);
    for space_room in &space_rooms[..MAX_SPACE_WORKING_SET_SUBSCRIPTIONS] {
        assert!(observer.is_room_subscribed(space_room));
    }
    assert!(!observer.is_room_subscribed(&space_rooms[6]));
    assert!(!observer.is_room_subscribed(&space_rooms[7]));

    // BUG-3 Race A regression: an in-flight set_space_working_set carrying an older
    // active_room_id (or None) must NEVER clobber the newly opened active room.
    let new_active = &space_rooms[7];
    assert_eq!(
        observer.subscribe_to_active_room(new_active).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    let _ = observer
        .set_space_working_set(4, Some(active), &space_rooms[..6])
        .await;
    assert_eq!(observer.sticky_subscription_ids().await[0], *new_active);
    assert!(observer.is_room_subscribed(new_active));
    let _ = observer
        .set_space_working_set(5, None, &space_rooms[..6])
        .await;
    assert_eq!(observer.sticky_subscription_ids().await[0], *new_active);
    assert!(observer.is_room_subscribed(new_active));

    // BUG-3 Race B regression: an out-of-order lower context_seq must NOT overwrite
    // the newer Tier 0 space working set.
    let calls_before_stale = observer.set_room_subscriptions_call_count();
    let stale_changed = observer
        .set_space_working_set(3, None, &[space_rooms[6].clone()])
        .await;
    assert!(!stale_changed);
    assert_eq!(
        observer.set_room_subscriptions_call_count(),
        calls_before_stale
    );
    assert!(observer.is_room_subscribed(&space_rooms[0]));
    assert!(!observer.is_room_subscribed(&space_rooms[6]));

    // Opening one of the Tier 0 space rooms hits AlreadySubscribed with ZERO SDK call!
    let calls_before_open = observer.set_room_subscriptions_call_count();
    assert_eq!(
        observer.subscribe_to_active_room(&space_rooms[0]).await,
        ActiveRoomSubscription::AlreadySubscribed
    );
    assert_eq!(
        observer.set_room_subscriptions_call_count(),
        calls_before_open
    );

    // Leaving a Tier 0 space room evicts it cleanly.
    observer.evict_room_subscription(&space_rooms[1]).await;
    assert!(!observer.is_room_subscribed(&space_rooms[1]));
    assert!(
        !observer
            .sticky_subscription_ids()
            .await
            .contains(&space_rooms[1])
    );

    Ok(())
}

#[tokio::test]
async fn sticky_lru_evicts_on_leave_vault_non_joined_updates_and_stop_pruning() -> crate::Result<()>
{
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (observer, _events) = test_service(client.clone()).await?;
    observer.observing.store(true, Ordering::Release);

    let joined_keep = room_id!("!sticky-keep:example.org");
    let left_explicit = room_id!("!sticky-left-explicit:example.org");
    let hidden_vault = room_id!("!sticky-vault:example.org");
    let left_via_sync = room_id!("!sticky-left-sync:example.org");
    let removed_via_diff = room_id!("!sticky-diff-removed:example.org");
    let invited_room = room_id!("!sticky-invited:example.org");

    server.sync_joined_room(&client, joined_keep).await;
    server.sync_joined_room(&client, left_explicit).await;
    server.sync_joined_room(&client, hidden_vault).await;
    server.sync_joined_room(&client, left_via_sync).await;
    let diff_removed_room = server.sync_joined_room(&client, removed_via_diff).await;
    server
        .sync_room(&client, InvitedRoomBuilder::new(invited_room))
        .await;

    for room_id in [
        joined_keep,
        left_explicit,
        hidden_vault,
        left_via_sync,
        removed_via_diff,
    ] {
        assert_eq!(
            observer.subscribe_to_active_room(room_id).await,
            ActiveRoomSubscription::NewlySubscribed
        );
    }

    // 1. Explicit leave eviction hook.
    observer.evict_room_subscription(left_explicit).await;
    assert!(
        !observer
            .sticky_subscription_ids()
            .await
            .contains(&left_explicit.to_owned())
    );

    // 2. Hidden vault room reconciliation evicts newly hidden vault rooms.
    let mut last_hidden_ids = observer.session.hidden_vault_room_ids();
    let _vault_guard = observer
        .session
        .pin_pending_vault_room(hidden_vault.to_owned());
    observer
        .reconcile_hidden_vault_rooms(&mut last_hidden_ids)
        .await;
    assert!(
        !observer
            .sticky_subscription_ids()
            .await
            .contains(&hidden_vault.to_owned())
    );
    assert_eq!(
        observer.subscribe_to_active_room(hidden_vault).await,
        ActiveRoomSubscription::Inactive,
        "hidden vault rooms must not be re-added to sticky subscriptions"
    );

    // 3. Room removed/superseded in entries_stream diffs is evicted.
    let mut entries =
        eyeball_im::Vector::from(vec![matrix_sdk_ui::room_list_service::RoomListItem::from(
            diff_removed_room,
        )]);
    observer
        .handle_room_list_diffs(
            vec![eyeball_im::VectorDiff::Remove { index: 0 }],
            &mut entries,
        )
        .await;
    assert!(
        !observer
            .sticky_subscription_ids()
            .await
            .contains(&removed_via_diff.to_owned())
    );

    // 4. Non-joined room observed via entry updates (kicked/banned/left) is evicted.
    let left_room = server
        .sync_room(&client, LeftRoomBuilder::new(left_via_sync))
        .await;
    observer
        .handle_room_list_entry_updates(vec![left_room])
        .await;
    assert!(
        !observer
            .sticky_subscription_ids()
            .await
            .contains(&left_via_sync.to_owned())
    );

    // 5. Active invited room is pruned on stop_observing() while joined rooms are retained.
    assert_eq!(
        observer.subscribe_to_active_room(invited_room).await,
        ActiveRoomSubscription::NewlySubscribed
    );
    assert_eq!(
        observer.sticky_subscription_ids().await,
        vec![invited_room.to_owned(), joined_keep.to_owned()]
    );
    observer.stop_observing().await;
    assert_eq!(
        observer.sticky_subscription_ids().await,
        vec![joined_keep.to_owned()],
        "stop_observing must prune non-joined rooms while retaining joined rooms"
    );

    // 5. After restart, joined_keep is already subscribed without a redundant set_room_subscriptions call.
    let calls_before_restart_select = observer.set_room_subscriptions_call_count();
    observer.observing.store(true, Ordering::Release);
    assert_eq!(
        observer.subscribe_to_active_room(joined_keep).await,
        ActiveRoomSubscription::AlreadySubscribed
    );
    assert_eq!(
        observer.set_room_subscriptions_call_count(),
        calls_before_restart_select
    );

    Ok(())
}

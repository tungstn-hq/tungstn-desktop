use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use matrix_sdk::{
    Room,
    config::RequestConfig,
    ruma::{
        OwnedEventId, OwnedMxcUri, OwnedRoomId, OwnedUserId, RoomId, RoomVersionId, event_id,
        events::room::{create::RoomCreateEventContent, member::MembershipState},
        room::RoomType as MatrixRoomType,
        room_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{InvitedRoomBuilder, JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;
use tungstn_ipc_types::{RoomListStatus, SyncLifecycle, WarmingCandidate, WarmingCandidateKind};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::{
    background_budget::{BackgroundLane, ForegroundPreemptionGate, HomeserverBackgroundBudget},
    client::{ClientManager, ClientRuntime, ClientSession},
    event_bus::{AppEvent, EventBus},
    room::RoomHandle,
    search::SearchIndexService,
    sync::{SessionInvalidationDecision, SessionInvalidationHandler, SyncService},
    timeline_manager::{TimelineManager, TimelineOpenWarmContext, WarmHitTier},
};

use super::{
    MAX_TIER0_SPACE_ROOMS, MAX_TIER1_EVENT_CACHE_ROOMS, MAX_WARMING_SENDER_AVATARS,
    SpaceWarmCoordinator, TIER1_IDLE_TTL, TIER1_MAX_MEMBER_SYNC_ROOM_SIZE,
    TIER1_MEMBER_SYNC_TIMEOUT, TIER1_MIN_VISIBLE_EVENTS,
};

struct TestHarness {
    server: MatrixMockServer,
    client: matrix_sdk::Client,
    session: Arc<ClientSession>,
    events: Arc<EventBus>,
    budget: Arc<HomeserverBackgroundBudget>,
    timelines: Arc<TimelineManager>,
    sync_service: Arc<SyncService>,
    coordinator: Arc<SpaceWarmCoordinator>,
}

async fn build_harness(name: &str, client_id: &str) -> TestHarness {
    build_harness_with_retry(name, client_id, false).await
}

async fn build_harness_with_retry(name: &str, client_id: &str, disable_retry: bool) -> TestHarness {
    let server = MatrixMockServer::new().await;
    let client = if disable_retry {
        server
            .client_builder()
            .on_builder(|b| b.request_config(RequestConfig::new().disable_retry()))
            .build()
            .await
    } else {
        server.client_builder().build().await
    };
    let session = Arc::new(ClientSession::new(
        client_id.to_owned(),
        client.clone(),
        None,
    ));
    let events = Arc::new(EventBus::new());
    let fg = Arc::new(ForegroundPreemptionGate::new());
    let budget = Arc::new(HomeserverBackgroundBudget::new(fg.clone()));
    let search_path = std::env::temp_dir().join(format!(
        "tungstn-space-warming-{name}-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let search = Arc::new(
        SearchIndexService::open_with_budget(search_path, budget.clone()).expect("search index"),
    );
    let timelines = Arc::new(TimelineManager::new_with_foreground_gate(
        events.clone(),
        search.clone(),
        fg,
    ));
    let sync_service = SyncService::new(
        session.clone(),
        client_id.to_owned(),
        events.clone(),
        search,
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await
    .expect("sync service");
    sync_service.set_test_observing(true);
    sync_service.set_test_sync_status(
        SyncLifecycle::Running,
        RoomListStatus::Loaded {
            maximum_number_of_rooms: Some(20),
            visible_entry_count: Some(20),
        },
    );
    let coordinator = Arc::new(SpaceWarmCoordinator::new(
        session.clone(),
        events.clone(),
        budget.clone(),
        timelines.clone(),
    ));

    TestHarness {
        server,
        client,
        session,
        events,
        budget,
        timelines,
        sync_service,
        coordinator,
    }
}

fn text_candidate(room_id: &RoomId, score: f64) -> WarmingCandidate {
    WarmingCandidate {
        room_id: room_id.to_string(),
        kind: WarmingCandidateKind::Text,
        score,
        member_count: 10,
        last_event_ts: Some(1_700_000_000_000),
    }
}

async fn mark_plain_encryption_known(server: &MatrixMockServer, room: &Room) {
    let _guard = server
        .mock_room_state_encryption()
        .plain()
        .mount_as_scoped()
        .await;
    let _ = room.latest_encryption_state().await;
    assert!(!room.encryption_state().is_unknown());
}

async fn wait_until(timeout_dur: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + timeout_dur;
    while tokio::time::Instant::now() < deadline {
        if condition() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    condition()
}

#[tokio::test]
async fn stale_context_seq_and_sync_gate_skip_without_disturbing_active_cycle() {
    let harness = build_harness("stale-and-sync-gate", "client-1").await;
    let rid = room_id!("!room-a:example.org");
    let room = harness.server.sync_joined_room(&harness.client, rid).await;
    mark_plain_encryption_known(&harness.server, &room).await;

    harness
        .server
        .mock_get_members()
        .ok(Vec::new())
        .mount()
        .await;

    // 1. Sync gate rejects when SyncLifecycle != Running.
    harness.sync_service.set_test_sync_status(
        SyncLifecycle::SettingUp,
        RoomListStatus::Loaded {
            maximum_number_of_rooms: Some(1),
            visible_entry_count: Some(1),
        },
    );
    let skipped_lifecycle = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!s1:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(!skipped_lifecycle.accepted);
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);

    // 2. Sync gate rejects when RoomListStatus != Loaded.
    harness
        .sync_service
        .set_test_sync_status(SyncLifecycle::Running, RoomListStatus::NotLoaded);
    let skipped_not_loaded = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            2,
            "space:!s1:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(!skipped_not_loaded.accepted);
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);

    // 3. Running + Loaded accepts seq=5 and warms room A.
    harness.sync_service.set_test_sync_status(
        SyncLifecycle::Running,
        RoomListStatus::Loaded {
            maximum_number_of_rooms: Some(1),
            visible_entry_count: Some(1),
        },
    );
    let accepted = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            5,
            "space:!s1:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(accepted.accepted);
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(rid)
                && harness
                    .timelines
                    .has_warm_timeline("client-1", rid.as_str())
        })
        .await,
        "Tier 1 guard and Tier 2 predictive timeline should warm"
    );

    // 4. Stale seq <= 5 is rejected without clearing Tier 1 guards or predictive lane.
    for stale_seq in [4, 5] {
        let stale = harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                stale_seq,
                "space:!other:example.org".to_owned(),
                None,
                Vec::new(),
            )
            .await;
        assert!(!stale.accepted);
        assert!(harness.coordinator.has_tier1_room(rid));
        assert!(
            harness
                .timelines
                .has_warm_timeline("client-1", rid.as_str())
        );
    }

    // 5. Newer seq=6 while Offline clears predictive guards & predictive lane and skips.
    harness
        .sync_service
        .set_test_sync_status(SyncLifecycle::Offline, RoomListStatus::NotLoaded);
    let offline = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            6,
            "space:!s1:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(!offline.accepted);
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);
    assert!(!harness.timelines.has_predictive_for_client("client-1"));

    harness.coordinator.close().await;
}

#[tokio::test]
async fn tier0_avatars_tier1_tier2_and_open_telemetry_work_end_to_end() {
    let harness = build_harness("e2e-telemetry", "client-1").await;
    let uid = harness.client.user_id().expect("user id").to_owned();

    let active_rid = room_id!("!active:example.org");
    let active_room = harness
        .server
        .sync_joined_room(&harness.client, active_rid)
        .await;
    mark_plain_encryption_known(&harness.server, &active_room).await;

    // Create 10 eligible joined text rooms (exceeds Tier 0 cap 6 and Tier 1 cap 8).
    let mut text_rooms = Vec::new();
    for room_idx in 0..10u32 {
        let rid: OwnedRoomId = format!("!text-{room_idx}:example.org")
            .try_into()
            .expect("room id");
        let f = EventFactory::new().room(&rid);
        let mut builder = JoinedRoomBuilder::new(&rid);
        // Populate 10 distinct sender avatars in each of the top 3 rooms (30 total -> capped at 24).
        if room_idx < 3 {
            for sender_idx in 0..10u32 {
                let sender: OwnedUserId = format!("@u-{room_idx}-{sender_idx}:example.org")
                    .try_into()
                    .expect("user id");
                let avatar: OwnedMxcUri =
                    format!("mxc://example.org/av-{room_idx}-{sender_idx}").into();
                let ev_id: OwnedEventId = format!("$ev-{room_idx}-{sender_idx}:example.org")
                    .try_into()
                    .expect("event id");
                builder = builder
                    .add_state_event(
                        f.member(&sender)
                            .membership(MembershipState::Join)
                            .display_name(format!("User {room_idx}-{sender_idx}"))
                            .avatar_url(avatar),
                    )
                    .add_timeline_event(
                        f.text_msg(format!("hello {sender_idx}"))
                            .sender(&sender)
                            .event_id(ev_id),
                    );
            }
        }
        let room = harness.server.sync_room(&harness.client, builder).await;
        mark_plain_encryption_known(&harness.server, &room).await;
        // Pre-mark members synced so this test stays fast and zero-network for member sync.
        {
            let _members_mock = harness
                .server
                .mock_get_members()
                .ok(Vec::new())
                .mount_as_scoped()
                .await;
            let _ = room.sync_members().await;
        }
        text_rooms.push(room);
    }

    // Create ineligible rooms that must be ignored: voice, space, invited, hidden vault, unknown encryption.
    let voip_rid = room_id!("!voip:example.org");
    let mut voip_create = RoomCreateEventContent::new_v11();
    voip_create.room_type = Some(MatrixRoomType::from("org.matrix.msc3417.call"));
    let voip_f = EventFactory::new().room(voip_rid).sender(&uid);
    harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(voip_rid)
                .add_state_event(voip_f.event(voip_create).state_key("")),
        )
        .await;

    let space_rid = room_id!("!nested-space:example.org");
    let space_f = EventFactory::new().room(space_rid).sender(&uid);
    harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(space_rid)
                .add_state_event(space_f.create(&uid, RoomVersionId::V11).with_space_type()),
        )
        .await;

    let invited_rid = room_id!("!invited:example.org");
    harness
        .server
        .sync_room(&harness.client, InvitedRoomBuilder::new(invited_rid))
        .await;

    let vault_rid = room_id!("!vault:example.org");
    harness
        .server
        .sync_joined_room(&harness.client, vault_rid)
        .await;
    let _vault_guard = harness.session.pin_pending_vault_room(vault_rid.to_owned());

    let unknown_enc_rid = room_id!("!unknown-enc:example.org");
    harness
        .server
        .sync_joined_room(&harness.client, unknown_enc_rid)
        .await;

    // First verify that active, voice, space, invited, hidden vault, and unknown-encryption
    // candidates never acquire Tier 1 guards or Tier 2 predictive timelines.
    let ineligible_res = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!ineligible:example.org".to_owned(),
            Some(active_rid.to_string()),
            vec![
                text_candidate(active_rid, 500.0),
                WarmingCandidate {
                    room_id: voip_rid.to_string(),
                    kind: WarmingCandidateKind::Voice,
                    score: 400.0,
                    member_count: 5,
                    last_event_ts: None,
                },
                text_candidate(space_rid, 390.0),
                text_candidate(invited_rid, 380.0),
                text_candidate(vault_rid, 370.0),
                text_candidate(unknown_enc_rid, 360.0),
            ],
        )
        .await;
    assert!(ineligible_res.accepted);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);
    assert!(!harness.timelines.has_predictive_for_client("client-1"));

    // Build candidate list (> 12 entries to prove defensive truncation <= 12).
    // Negative scores keep this test strictly local-only (zero /messages calls).
    let mut candidates: Vec<WarmingCandidate> = text_rooms
        .iter()
        .map(|room| text_candidate(room.room_id(), -1.0))
        .collect();
    candidates.push(text_candidate(unknown_enc_rid, -1.0));
    candidates.push(WarmingCandidate {
        room_id: voip_rid.to_string(),
        kind: WarmingCandidateKind::Voice,
        score: -1.0,
        member_count: 2,
        last_event_ts: None,
    });
    candidates.push(text_candidate(space_rid, -1.0)); // 13th entry -> truncated!

    // Enforce zero network requests during local avatar collection & negative-score local warms.
    let _no_messages = Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/messages$"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount_as_scoped(harness.server.server())
        .await;

    let rooms_warmed_before_main = harness.coordinator.rooms_warmed();
    let result = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            2,
            "space:!main:example.org".to_owned(),
            Some(active_rid.to_string()),
            candidates,
        )
        .await;
    assert!(result.accepted);

    // 1. Immediate avatar preload returns up to 24 distinct mxc:// URLs across top 3 rooms.
    assert_eq!(result.sender_avatar_urls.len(), MAX_WARMING_SENDER_AVATARS);
    assert_eq!(
        result
            .sender_avatar_urls
            .iter()
            .collect::<HashSet<_>>()
            .len(),
        MAX_WARMING_SENDER_AVATARS
    );

    // 2. Tier 0 holds active + top 6 space text rooms (hard cap 7).
    let subs = harness
        .sync_service
        .sticky_subscription_ids_for_test()
        .await;
    assert_eq!(subs.len(), 7);
    assert_eq!(subs[0], active_rid);
    for room in &text_rooms[..MAX_TIER0_SPACE_ROOMS] {
        assert!(harness.sync_service.is_room_subscribed(room.room_id()));
    }
    assert!(
        !harness
            .sync_service
            .is_room_subscribed(text_rooms[6].room_id())
    );

    // 3. Space switch notified SearchCrawl yield window.
    assert!(harness.budget.search_yield_until().is_some());

    // 4. Wait for background worker to finish Tier 1 (8 guards) + Tier 2 (top 2 predictive timelines).
    assert!(
        wait_until(Duration::from_secs(5), || {
            harness.coordinator.tier1_guard_count() == MAX_TIER1_EVENT_CACHE_ROOMS
                && harness
                    .timelines
                    .has_warm_timeline("client-1", text_rooms[0].room_id().as_str())
                && harness
                    .timelines
                    .has_warm_timeline("client-1", text_rooms[1].room_id().as_str())
        })
        .await,
        "expected 8 Tier 1 guards and 2 Tier 2 predictive timelines"
    );
    assert!(!harness.coordinator.has_tier1_room(text_rooms[8].room_id()));
    assert!(!harness.coordinator.has_tier1_room(unknown_enc_rid));
    assert!(
        !harness
            .timelines
            .has_warm_timeline("client-1", text_rooms[2].room_id().as_str())
    );
    assert_eq!(
        harness.coordinator.rooms_warmed() - rooms_warmed_before_main,
        8
    );
    assert_eq!(harness.coordinator.warmed_rooms_visited(), 0);

    // 5. Opening Tier 2 predictive room logs tier2_predictive and increments warmed_rooms_visited once.
    let res_pred = harness
        .timelines
        .reserve_timeline("client-1", text_rooms[0].room_id().as_str());
    let opened_pred = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_pred,
            RoomHandle::from_matrix_room("client-1", text_rooms[0].clone()),
            false,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: harness
                    .sync_service
                    .is_room_subscribed(text_rooms[0].room_id()),
                was_tier1_cached: harness.coordinator.has_tier1_room(text_rooms[0].room_id()),
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open predictive room");
    assert_eq!(opened_pred.warm_hit_tier, WarmHitTier::Tier2Predictive);
    assert_eq!(harness.coordinator.warmed_rooms_visited(), 1);
    // Closing parks text_rooms[0] into Visited lane; reopening hits tier2_visited without double-counting visit.
    opened_pred.subscription.shutdown().await;
    let res_visited = harness
        .timelines
        .reserve_timeline("client-1", text_rooms[0].room_id().as_str());
    let opened_visited = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_visited,
            RoomHandle::from_matrix_room("client-1", text_rooms[0].clone()),
            false,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: true,
                was_tier1_cached: true,
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open visited room");
    assert_eq!(opened_visited.warm_hit_tier, WarmHitTier::Tier2Visited);
    assert_eq!(
        harness.coordinator.warmed_rooms_visited(),
        1,
        "reopening the same warmed room must not double-count warmed_rooms_visited"
    );
    opened_visited.subscription.shutdown().await;

    // 6. Opening Tier 1 cached room (index 2: not in Tier 2) reports tier1_cache and increments visited.
    let res_t1 = harness
        .timelines
        .reserve_timeline("client-1", text_rooms[2].room_id().as_str());
    let opened_t1 = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_t1,
            RoomHandle::from_matrix_room("client-1", text_rooms[2].clone()),
            false,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: true,
                was_tier1_cached: harness.coordinator.has_tier1_room(text_rooms[2].room_id()),
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open tier1 room");
    assert_eq!(opened_t1.warm_hit_tier, WarmHitTier::Tier1Cache);
    assert_eq!(harness.coordinator.warmed_rooms_visited(), 2);
    opened_t1.subscription.shutdown().await;

    // 7. Opening a Tier 0-only room (e.g. without Tier 1 guard) reports tier0_sub, and cold room reports cold.
    let res_cold = harness
        .timelines
        .reserve_timeline("client-1", text_rooms[9].room_id().as_str());
    let opened_cold = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_cold,
            RoomHandle::from_matrix_room("client-1", text_rooms[9].clone()),
            false,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: false,
                was_tier1_cached: false,
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open cold room");
    assert_eq!(opened_cold.warm_hit_tier, WarmHitTier::Cold);
    assert_eq!(
        harness.coordinator.warmed_rooms_visited(),
        2,
        "unwarmed room must not increment warmed_rooms_visited"
    );
    opened_cold.subscription.shutdown().await;

    harness.coordinator.close().await;
}

#[tokio::test]
async fn tier1_viewport_top_up_runs_once_when_visible_under_15_and_skips_empty_full_or_hit_start() {
    let harness = build_harness("viewport-topup", "client-1").await;
    let uid = harness.client.user_id().expect("user id").to_owned();

    // Room 1: 3 visible text messages + 20 thread replies + prev_batch -> visible_count = 3 (< 15), triggers 1 /messages!
    // Use joined_members_count > 250 on all 4 rooms in this test to isolate viewport top-up (/messages) without member syncs.
    let topup_rid = room_id!("!needs-topup:example.org");
    let f1 = EventFactory::new().room(topup_rid).sender(&uid);
    let mut b1 = JoinedRoomBuilder::new(topup_rid)
        .set_joined_members_count(300)
        .set_timeline_prev_batch("prev-topup");
    let root_id: OwnedEventId = "$root:example.org".try_into().expect("event id");
    b1 = b1.add_timeline_event(f1.text_msg("root").event_id(&root_id));
    for i in 1..3u32 {
        let ev: OwnedEventId = format!("$msg-{i}:example.org")
            .try_into()
            .expect("event id");
        b1 = b1.add_timeline_event(f1.text_msg(format!("msg {i}")).event_id(ev));
    }
    for i in 0..20u32 {
        let ev: OwnedEventId = format!("$thread-{i}:example.org")
            .try_into()
            .expect("event id");
        b1 = b1.add_timeline_event(
            f1.text_msg(format!("thread reply {i}"))
                .in_thread(&root_id, &root_id)
                .event_id(ev),
        );
    }
    let topup_room = harness.server.sync_room(&harness.client, b1).await;
    mark_plain_encryption_known(&harness.server, &topup_room).await;

    // Room 2: empty room (0 visible events) -> MUST NOT call /messages (avoids 3s prev_token stall).
    let empty_rid = room_id!("!empty-room:example.org");
    let empty_room = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(empty_rid).set_joined_members_count(300),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &empty_room).await;

    // Room 3: already has 15 visible events -> MUST NOT call /messages.
    let full_rid = room_id!("!full-room:example.org");
    let f3 = EventFactory::new().room(full_rid).sender(&uid);
    let mut b3 = JoinedRoomBuilder::new(full_rid)
        .set_joined_members_count(300)
        .set_timeline_prev_batch("prev-full");
    for i in 0..TIER1_MIN_VISIBLE_EVENTS {
        let ev: OwnedEventId = format!("$full-{i}:example.org")
            .try_into()
            .expect("event id");
        b3 = b3.add_timeline_event(f3.text_msg(format!("full {i}")).event_id(ev));
    }
    let full_room = harness.server.sync_room(&harness.client, b3).await;
    mark_plain_encryption_known(&harness.server, &full_room).await;

    // Room 4: has 2 messages + m.room.create (hit_start = true) -> MUST NOT call /messages.
    let created_rid = room_id!("!hit-start:example.org");
    let f4 = EventFactory::new().room(created_rid).sender(&uid);
    let created_room = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(created_rid)
                .set_joined_members_count(300)
                .add_timeline_event(f4.create(&uid, RoomVersionId::V11))
                .add_timeline_event(
                    f4.text_msg("first message")
                        .event_id(event_id!("$first-msg:example.org")),
                ),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &created_room).await;

    // Exactly 1 /messages request for !needs-topup, and 0 for every other room!
    let topup_calls = Arc::new(AtomicUsize::new(0));
    let topup_calls_clone = Arc::clone(&topup_calls);
    let _topup_mock = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)needs-topup(%3A|:)example\.org/messages$",
        ))
        .respond_with(move |_req: &wiremock::Request| {
            topup_calls_clone.fetch_add(1, Ordering::SeqCst);
            ResponseTemplate::new(200).set_body_json(json!({
                "start": "prev-topup",
                "chunk": []
            }))
        })
        .expect(1)
        .mount_as_scoped(harness.server.server())
        .await;

    let _no_other_messages = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)(empty-room|full-room|hit-start)(%3A|:)example\.org/messages$",
        ))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount_as_scoped(harness.server.server())
        .await;

    let res = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!topup:example.org".to_owned(),
            None,
            vec![
                text_candidate(topup_rid, 300.0),
                text_candidate(empty_rid, 250.0),
                text_candidate(full_rid, 200.0),
                text_candidate(created_rid, 150.0),
            ],
        )
        .await;
    assert!(res.accepted);

    assert!(
        wait_until(Duration::from_secs(5), || {
            harness.coordinator.tier1_guard_count() == 4 && topup_calls.load(Ordering::SeqCst) == 1
        })
        .await,
        "expected exactly 1 viewport top-up /messages request and 4 Tier 1 guards"
    );

    harness.coordinator.close().await;
}

#[tokio::test]
async fn tier1_member_sync_enforces_250_member_cap() {
    let harness = build_harness("member-cap", "client-1").await;

    let small_rid = room_id!("!small-250:example.org");
    let small_room = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(small_rid)
                .set_joined_members_count(TIER1_MAX_MEMBER_SYNC_ROOM_SIZE as u32),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &small_room).await;

    let large_rid = room_id!("!large-251:example.org");
    let large_room = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(large_rid)
                .set_joined_members_count((TIER1_MAX_MEMBER_SYNC_ROOM_SIZE + 1) as u32),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &large_room).await;

    let _small_members_mock = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)small-250(%3A|:)example\.org/members$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .expect(1)
        .mount_as_scoped(harness.server.server())
        .await;

    let _large_members_mock = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)large-251(%3A|:)example\.org/members$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .expect(0)
        .mount_as_scoped(harness.server.server())
        .await;

    let res = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!members:example.org".to_owned(),
            None,
            vec![
                text_candidate(small_rid, 200.0),
                text_candidate(large_rid, 180.0),
            ],
        )
        .await;
    assert!(res.accepted);

    assert!(
        wait_until(Duration::from_secs(5), || {
            small_room.are_members_synced() && harness.coordinator.tier1_guard_count() == 2
        })
        .await,
        "small room <= 250 members should sync while large room > 250 must skip"
    );
    assert!(!large_room.are_members_synced());

    harness.coordinator.close().await;
}

#[tokio::test]
async fn circuit_open_429_stops_network_warms_immediately() {
    let harness = build_harness_with_retry("circuit-open", "client-1", true).await;

    let r1 = room_id!("!rl-1:example.org");
    let r2 = room_id!("!rl-2:example.org");
    let room1 = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(r1).set_joined_members_count(10),
        )
        .await;
    let room2 = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(r2).set_joined_members_count(10),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &room1).await;
    mark_plain_encryption_known(&harness.server, &room2).await;

    // Room 1 returns 429 M_LIMIT_EXCEEDED (with small retry_after_ms so SDK's
    // internal `request_members` retry_limit(3) finishes quickly while our budget
    // enforces the 60s RATE_LIMIT_MIN_CIRCUIT_COOLDOWN). Room 2 MUST NOT issue
    // any /members call once the shared circuit breaker opens!
    let _rl1 = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)rl-1(%3A|:)example\.org/members$",
        ))
        .respond_with(ResponseTemplate::new(429).set_body_json(json!({
            "errcode": "M_LIMIT_EXCEEDED",
            "error": "Too Many Requests",
            "retry_after_ms": 10
        })))
        .expect(1..=4)
        .mount_as_scoped(harness.server.server())
        .await;

    let _rl2 = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)rl-2(%3A|:)example\.org/members$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .expect(0)
        .mount_as_scoped(harness.server.server())
        .await;

    let res = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!rl:example.org".to_owned(),
            None,
            vec![text_candidate(r1, 200.0), text_candidate(r2, 180.0)],
        )
        .await;
    assert!(res.accepted);

    let origin = HomeserverBackgroundBudget::origin_for_client(&harness.client);
    assert!(
        wait_until(Duration::from_secs(5), || {
            harness.coordinator.tier1_guard_count() == 2
                && harness.budget.is_space_warm_circuit_open(&origin)
        })
        .await,
        "429 on room 1 must trip circuit breaker and skip room 2 network warm"
    );
    assert_eq!(harness.coordinator.rate_limit_429_count(), 1);
    assert!(!room2.are_members_synced());

    // Subsequent space switch while circuit is open performs zero network warms.
    let r3 = room_id!("!rl-3:example.org");
    let room3 = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(r3).set_joined_members_count(10),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &room3).await;
    let _rl3 = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)rl-3(%3A|:)example\.org/members$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "chunk": [] })))
        .expect(0)
        .mount_as_scoped(harness.server.server())
        .await;

    let res2 = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            2,
            "space:!rl-next:example.org".to_owned(),
            None,
            vec![text_candidate(r3, 200.0)],
        )
        .await;
    assert!(res2.accepted);
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(r3)
        })
        .await
    );
    assert!(!room3.are_members_synced());

    harness.coordinator.close().await;
}

#[tokio::test]
async fn foreground_preemption_gate_blocks_tier1_and_tier2_until_idle() {
    let harness = build_harness("fg-preemption", "client-1").await;
    let rid = room_id!("!preempted:example.org");
    let room = harness.server.sync_joined_room(&harness.client, rid).await;
    mark_plain_encryption_known(&harness.server, &room).await;
    {
        let _members = harness
            .server
            .mock_get_members()
            .ok(Vec::new())
            .mount_as_scoped()
            .await;
        let _ = room.sync_members().await;
    }

    // Hold a foreground activity guard before submitting warming context.
    let fg_guard = harness.budget.foreground_gate().enter_foreground();
    let res = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!fg:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(res.accepted);

    // Worker MUST remain paused while foreground activity guard is held.
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);
    assert!(
        !harness
            .timelines
            .has_warm_timeline("client-1", rid.as_str())
    );

    // Releasing the foreground guard lets Tier 1 and Tier 2 complete promptly.
    drop(fg_guard);
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(rid)
                && harness
                    .timelines
                    .has_warm_timeline("client-1", rid.as_str())
        })
        .await,
        "worker should resume and finish Tier 1 + Tier 2 once foreground becomes idle"
    );

    harness.coordinator.close().await;
}

#[tokio::test]
async fn invalidations_space_switch_and_runtime_teardown_drop_tier1_guards_and_predictive_lane() {
    let harness = build_harness("invalidations", "client-1").await;
    harness
        .server
        .mock_get_members()
        .ok(Vec::new())
        .mount()
        .await;
    let r1 = room_id!("!inv-1:example.org");
    let r2 = room_id!("!inv-2:example.org");
    let r3 = room_id!("!inv-3:example.org");
    for rid in [r1, r2, r3] {
        let room = harness.server.sync_joined_room(&harness.client, rid).await;
        mark_plain_encryption_known(&harness.server, &room).await;
    }

    // 1. Space switch drops old space's Tier 1 guards & predictive timelines.
    assert!(
        harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                1,
                "space:!a:example.org".to_owned(),
                None,
                vec![text_candidate(r1, 200.0), text_candidate(r2, 180.0)],
            )
            .await
            .accepted
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(r1)
                && harness.coordinator.has_tier1_room(r2)
                && harness.timelines.has_warm_timeline("client-1", r1.as_str())
        })
        .await
    );

    assert!(
        harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                2,
                "space:!b:example.org".to_owned(),
                None,
                vec![text_candidate(r3, 200.0)],
            )
            .await
            .accepted
    );
    assert!(!harness.coordinator.has_tier1_room(r1));
    assert!(!harness.coordinator.has_tier1_room(r2));
    assert!(!harness.timelines.has_warm_timeline("client-1", r1.as_str()));
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(r3)
                && harness.timelines.has_warm_timeline("client-1", r3.as_str())
        })
        .await
    );

    // 2. ResyncNeeded clears Tier 1 guards + predictive lane.
    harness
        .events
        .emit(AppEvent::ResyncNeeded { missed_events: 5 });
    assert!(
        wait_until(Duration::from_secs(2), || {
            harness.coordinator.tier1_guard_count() == 0
                && !harness.timelines.has_predictive_for_client("client-1")
        })
        .await
    );

    // 3. IgnoredUsersChanged for this client clears Tier 1 guards + predictive lane.
    assert!(
        harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                3,
                "space:!c:example.org".to_owned(),
                None,
                vec![text_candidate(r1, 200.0), text_candidate(r2, 180.0)],
            )
            .await
            .accepted
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.tier1_guard_count() == 2
                && harness.timelines.has_predictive_for_client("client-1")
        })
        .await
    );
    harness.events.emit(AppEvent::IgnoredUsersChanged {
        client_id: "client-1".to_owned(),
        user_ids: vec!["@spam:example.org".to_owned()],
    });
    assert!(
        wait_until(Duration::from_secs(2), || {
            harness.coordinator.tier1_guard_count() == 0
                && !harness.timelines.has_predictive_for_client("client-1")
        })
        .await
    );

    // 4. RoomListEntryRemoved evicts only the removed room.
    assert!(
        harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                4,
                "space:!d:example.org".to_owned(),
                None,
                vec![text_candidate(r1, 200.0), text_candidate(r2, 180.0)],
            )
            .await
            .accepted
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.tier1_guard_count() == 2
                && harness.timelines.has_warm_timeline("client-1", r1.as_str())
                && harness.timelines.has_warm_timeline("client-1", r2.as_str())
        })
        .await
    );
    harness.events.emit(AppEvent::RoomListEntryRemoved {
        client_id: "client-1".to_owned(),
        room_id: r1.to_string(),
    });
    assert!(
        wait_until(Duration::from_secs(2), || {
            !harness.coordinator.has_tier1_room(r1)
                && !harness.timelines.has_warm_timeline("client-1", r1.as_str())
        })
        .await
    );
    assert!(harness.coordinator.has_tier1_room(r2));
    assert!(harness.timelines.has_warm_timeline("client-1", r2.as_str()));

    // 5. ClientRuntime lifecycle ownership: retire_observers + take_and_close_space_service cleanly close coordinator.
    harness.coordinator.close().await;
    let runtime = Arc::new(ClientRuntime::new(
        harness.session.clone(),
        harness.events.clone(),
    ));
    assert!(runtime.try_register_sync_service(harness.sync_service.clone()));
    let runtime_coord = runtime
        .get_or_init_space_warming(harness.budget.clone(), harness.timelines.clone())
        .expect("runtime owns coordinator");
    assert!(
        runtime_coord
            .set_warming_context(
                runtime.sync_service(),
                1,
                "space:!rt:example.org".to_owned(),
                None,
                vec![text_candidate(r1, 200.0)],
            )
            .await
            .accepted
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            runtime_coord.has_tier1_room(r1)
                && harness.timelines.has_warm_timeline("client-1", r1.as_str())
        })
        .await
    );
    drop(runtime.retire_observers());
    assert_eq!(runtime_coord.tier1_guard_count(), 0);
    assert!(!harness.timelines.has_predictive_for_client("client-1"));
    let _ = runtime.take_and_close_space_service().await;
    assert!(runtime.space_warming().is_none());
    assert!(
        runtime
            .get_or_init_space_warming(harness.budget.clone(), harness.timelines.clone())
            .is_none(),
        "closed runtime must refuse to reinitialize SpaceWarmCoordinator"
    );
}

#[tokio::test]
async fn tier1_idle_ttl_120s_drops_retained_guards_automatically() {
    let harness = build_harness("idle-ttl", "client-1").await;
    let rid = room_id!("!idle-room:example.org");
    let room = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(rid).set_joined_members_count(300),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &room).await;

    // Pause Tokio time AFTER mock server HTTP setup so reqwest isn't stalled while
    // advancing the exact 120s TIER1_IDLE_TTL deadline deterministically.
    tokio::time::pause();

    assert!(
        harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                1,
                "space:!idle:example.org".to_owned(),
                None,
                vec![text_candidate(rid, -1.0)],
            )
            .await
            .accepted
    );

    // Let the background worker finish Tier 1 + Tier 2 and enter the 120s idle wait.
    for _ in 0..40 {
        if harness.coordinator.has_tier1_room(rid)
            && harness
                .timelines
                .has_warm_timeline("client-1", rid.as_str())
        {
            break;
        }
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_millis(5)).await;
    }
    assert!(harness.coordinator.has_tier1_room(rid));

    // Before 120s elapses, guard is still retained.
    tokio::time::advance(TIER1_IDLE_TTL - Duration::from_secs(5)).await;
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    assert!(harness.coordinator.has_tier1_room(rid));

    // Once 120s elapses, idle timer drops all retained Tier 1 guards automatically.
    tokio::time::advance(Duration::from_secs(10)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);

    harness.coordinator.close().await;
}

#[tokio::test]
async fn multi_account_isolation_keeps_other_client_guards_and_predictive_lane_intact() {
    let server = MatrixMockServer::new().await;
    let client_a = server.client_builder().build().await;
    let client_b = server.client_builder().build().await;
    let session_a = Arc::new(ClientSession::new(
        "client-a".to_owned(),
        client_a.clone(),
        None,
    ));
    let session_b = Arc::new(ClientSession::new(
        "client-b".to_owned(),
        client_b.clone(),
        None,
    ));
    let events = Arc::new(EventBus::new());
    let fg = Arc::new(ForegroundPreemptionGate::new());
    let budget = Arc::new(HomeserverBackgroundBudget::new(fg.clone()));
    let search_path = std::env::temp_dir().join(format!(
        "tungstn-space-warming-multi-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let search = Arc::new(
        SearchIndexService::open_with_budget(search_path, budget.clone()).expect("search index"),
    );
    let timelines = Arc::new(TimelineManager::new_with_foreground_gate(
        events.clone(),
        search.clone(),
        fg,
    ));

    let sync_a = SyncService::new(
        session_a.clone(),
        "client-a".to_owned(),
        events.clone(),
        search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await
    .expect("sync a");
    let sync_b = SyncService::new(
        session_b.clone(),
        "client-b".to_owned(),
        events.clone(),
        search,
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await
    .expect("sync b");
    for sync in [&sync_a, &sync_b] {
        sync.set_test_observing(true);
        sync.set_test_sync_status(
            SyncLifecycle::Running,
            RoomListStatus::Loaded {
                maximum_number_of_rooms: Some(5),
                visible_entry_count: Some(5),
            },
        );
    }

    let rid = room_id!("!shared-room:example.org");
    let room_a = server.sync_joined_room(&client_a, rid).await;
    let room_b = server.sync_joined_room(&client_b, rid).await;
    mark_plain_encryption_known(&server, &room_a).await;
    mark_plain_encryption_known(&server, &room_b).await;
    {
        let _members = server
            .mock_get_members()
            .ok(Vec::new())
            .mount_as_scoped()
            .await;
        let _ = room_a.sync_members().await;
        let _ = room_b.sync_members().await;
    }

    let coord_a = Arc::new(SpaceWarmCoordinator::new(
        session_a,
        events.clone(),
        budget.clone(),
        timelines.clone(),
    ));
    let coord_b = Arc::new(SpaceWarmCoordinator::new(
        session_b,
        events.clone(),
        budget.clone(),
        timelines.clone(),
    ));

    assert!(
        coord_a
            .set_warming_context(
                Some(sync_a.clone()),
                1,
                "space:!a:example.org".to_owned(),
                None,
                vec![text_candidate(rid, 200.0)],
            )
            .await
            .accepted
    );
    assert!(
        coord_b
            .set_warming_context(
                Some(sync_b.clone()),
                1,
                "space:!b:example.org".to_owned(),
                None,
                vec![text_candidate(rid, 200.0)],
            )
            .await
            .accepted
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            coord_a.has_tier1_room(rid)
                && coord_b.has_tier1_room(rid)
                && timelines.has_warm_timeline("client-a", rid.as_str())
                && timelines.has_warm_timeline("client-b", rid.as_str())
        })
        .await
    );

    // Invalidating/closing client A must NOT disturb client B.
    coord_a.close().await;
    assert_eq!(coord_a.tier1_guard_count(), 0);
    assert!(!timelines.has_predictive_for_client("client-a"));
    assert!(coord_b.has_tier1_room(rid));
    assert!(timelines.has_warm_timeline("client-b", rid.as_str()));

    // IgnoredUsersChanged for client A does not affect client B.
    events.emit(AppEvent::IgnoredUsersChanged {
        client_id: "client-a".to_owned(),
        user_ids: vec!["@x:example.org".to_owned()],
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(coord_b.has_tier1_room(rid));
    assert!(timelines.has_warm_timeline("client-b", rid.as_str()));

    coord_b.close().await;
}

#[tokio::test]
async fn force_refresh_clears_tier1_and_predictive_and_hit_tiers_cover_tier0_and_intent() {
    let harness = build_harness("force-refresh-and-tiers", "client-1").await;
    harness
        .server
        .mock_get_members()
        .ok(Vec::new())
        .mount()
        .await;

    let r_tier0 = room_id!("!tier0-only:example.org");
    let r_intent = room_id!("!intent-hit:example.org");
    let r_pred = room_id!("!pred-force:example.org");
    let room_t0 = harness
        .server
        .sync_joined_room(&harness.client, r_tier0)
        .await;
    let room_intent = harness
        .server
        .sync_joined_room(&harness.client, r_intent)
        .await;
    let room_pred = harness
        .server
        .sync_joined_room(&harness.client, r_pred)
        .await;
    mark_plain_encryption_known(&harness.server, &room_t0).await;
    mark_plain_encryption_known(&harness.server, &room_intent).await;
    mark_plain_encryption_known(&harness.server, &room_pred).await;

    // 1. Opening a room subscribed in Tier 0 (without Tier 1 or Tier 2) reports Tier0Sub.
    assert!(
        harness
            .sync_service
            .set_space_working_set(1, None, &[r_tier0.to_owned()])
            .await
    );
    let res_t0 = harness
        .timelines
        .reserve_timeline("client-1", r_tier0.as_str());
    let opened_t0 = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_t0,
            RoomHandle::from_matrix_room("client-1", room_t0),
            false,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: harness.sync_service.is_room_subscribed(r_tier0),
                was_tier1_cached: false,
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open tier0 room");
    assert_eq!(opened_t0.warm_hit_tier, WarmHitTier::Tier0Sub);
    opened_t0.subscription.shutdown().await;

    // 2. Hover-intent warmed room reports Tier2Intent on open.
    let intent_res = harness
        .timelines
        .warm_room_intent(
            "client-1",
            RoomHandle::from_matrix_room("client-1", room_intent.clone()),
        )
        .await;
    assert!(intent_res.warmed);
    let res_intent = harness
        .timelines
        .reserve_timeline("client-1", r_intent.as_str());
    let opened_intent = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_intent,
            RoomHandle::from_matrix_room("client-1", room_intent),
            false,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: false,
                was_tier1_cached: false,
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open intent room");
    assert_eq!(opened_intent.warm_hit_tier, WarmHitTier::Tier2Intent);
    opened_intent.subscription.shutdown().await;

    // 3. force_refresh clears Tier 1 guards + Space-Predictive lane and reports Cold.
    assert!(
        harness
            .coordinator
            .set_warming_context(
                Some(harness.sync_service.clone()),
                1,
                "space:!force:example.org".to_owned(),
                None,
                vec![text_candidate(r_pred, 200.0)],
            )
            .await
            .accepted
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(r_pred)
                && harness
                    .timelines
                    .has_warm_timeline("client-1", r_pred.as_str())
        })
        .await
    );
    let res_force = harness
        .timelines
        .reserve_timeline("client-1", r_pred.as_str());
    let opened_force = harness
        .timelines
        .open_reserved_timeline_with_warm_context(
            res_force,
            RoomHandle::from_matrix_room("client-1", room_pred),
            true,
            true,
            TimelineOpenWarmContext {
                was_tier0_subscribed: true,
                was_tier1_cached: true,
                space_warming: Some(harness.coordinator.clone()),
            },
        )
        .await
        .expect("open force-refreshed room");
    assert_eq!(opened_force.warm_hit_tier, WarmHitTier::Cold);
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);
    assert!(!harness.timelines.has_predictive_for_client("client-1"));
    opened_force.subscription.shutdown().await;

    harness.coordinator.close().await;
}

#[tokio::test]
async fn inactive_scope_key_deactivates_and_higher_seq_rearms_cleanly() {
    let harness = build_harness("inactive-deact", "client-1").await;
    harness
        .server
        .mock_get_members()
        .ok(Vec::new())
        .mount()
        .await;
    let r1 = room_id!("!deact-r1:example.org");
    let r2 = room_id!("!deact-r2:example.org");
    let room1 = harness.server.sync_joined_room(&harness.client, r1).await;
    let room2 = harness.server.sync_joined_room(&harness.client, r2).await;
    mark_plain_encryption_known(&harness.server, &room1).await;
    mark_plain_encryption_known(&harness.server, &room2).await;

    let res = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!s1:example.org".to_owned(),
            None,
            vec![text_candidate(r1, 200.0), text_candidate(r2, 180.0)],
        )
        .await;
    assert!(res.accepted);
    assert!(harness.sync_service.is_room_subscribed(r1));
    assert!(harness.sync_service.is_room_subscribed(r2));
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(r1)
                && harness.timelines.has_predictive_for_client("client-1")
        })
        .await
    );

    // Switching away sends __inactive__ -> drops Tier 0 space working set,
    // Tier 1 guards, and predictive lane.
    let deact = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            2,
            "__inactive__".to_owned(),
            None,
            Vec::new(),
        )
        .await;
    assert!(!deact.accepted);
    assert_eq!(harness.coordinator.tier1_guard_count(), 0);
    assert!(!harness.timelines.has_predictive_for_client("client-1"));
    assert!(
        !harness.sync_service.is_room_subscribed(r1),
        "__inactive__ must clear Tier 0 space working set subscriptions"
    );
    assert!(
        !harness.sync_service.is_room_subscribed(r2),
        "__inactive__ must clear all Tier 0 space working set subscriptions"
    );
    assert!(
        harness
            .sync_service
            .sticky_subscription_ids_for_test()
            .await
            .is_empty()
    );

    // Switching back with strictly higher context_seq re-warms cleanly.
    let rearm = harness
        .coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            3,
            "space:!s1:example.org".to_owned(),
            None,
            vec![text_candidate(r1, 200.0)],
        )
        .await;
    assert!(rearm.accepted);
    assert!(harness.sync_service.is_room_subscribed(r1));
    assert!(
        wait_until(Duration::from_secs(3), || {
            harness.coordinator.has_tier1_room(r1)
                && harness.timelines.has_predictive_for_client("client-1")
        })
        .await
    );

    harness.coordinator.close().await;
}

#[tokio::test]
async fn tier1_member_sync_times_out_cleanly_and_releases_budget_permit() {
    assert_eq!(TIER1_MEMBER_SYNC_TIMEOUT, Duration::from_secs(10));

    let harness = build_harness_with_retry("member-sync-timeout", "client-1", true).await;
    let coordinator = Arc::new(SpaceWarmCoordinator::with_member_sync_timeout_for_test(
        harness.session.clone(),
        harness.events.clone(),
        harness.budget.clone(),
        harness.timelines.clone(),
        Duration::from_millis(150),
    ));

    let hung_rid = room_id!("!hung-members:example.org");
    let hung_room = harness
        .server
        .sync_room(
            &harness.client,
            JoinedRoomBuilder::new(hung_rid).set_joined_members_count(10),
        )
        .await;
    mark_plain_encryption_known(&harness.server, &hung_room).await;

    let _hung_mock = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/(%21|!)hung-members(%3A|:)example\.org/members$",
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(10))
                .set_body_json(json!({ "chunk": [] })),
        )
        .expect(1)
        .mount_as_scoped(harness.server.server())
        .await;

    let res = coordinator
        .set_warming_context(
            Some(harness.sync_service.clone()),
            1,
            "space:!hung:example.org".to_owned(),
            None,
            vec![text_candidate(hung_rid, 200.0)],
        )
        .await;
    assert!(res.accepted);

    // Tier 2 runs only after Tier 1 (including run_tier1_member_sync) completes,
    // proving the hung /members call timed out cleanly rather than stalling for 10s.
    assert!(
        wait_until(Duration::from_secs(3), || {
            coordinator.has_tier1_room(hung_rid)
                && harness
                    .timelines
                    .has_warm_timeline("client-1", hung_rid.as_str())
        })
        .await,
        "worker must time out hung /members and continue to Tier 2"
    );
    assert!(!hung_room.are_members_synced());

    // BudgetPermit must have been released so another lane can acquire cleanly.
    let origin = HomeserverBackgroundBudget::origin_for_client(&harness.client);
    let permit = tokio::time::timeout(
        Duration::from_secs(2),
        harness.budget.acquire(&origin, BackgroundLane::HoverIntent),
    )
    .await
    .expect("origin budget permit must not remain wedged after member sync timeout")
    .expect("hover intent permit should be granted");
    drop(permit);

    coordinator.close().await;
    harness.coordinator.close().await;
}

#[tokio::test]
async fn multi_account_stale_or_unready_context_returns_skipped_without_invalidating_other_account()
{
    let server = MatrixMockServer::new().await;
    let client_a = server.client_builder().build().await;
    let client_b = server.client_builder().build().await;
    let data_dir = std::env::temp_dir().join(format!(
        "tungstn-space-warming-registry-{}",
        uuid::Uuid::new_v4()
    ));
    let events = Arc::new(EventBus::new());
    let fg = Arc::new(ForegroundPreemptionGate::new());
    let budget = Arc::new(HomeserverBackgroundBudget::new(fg.clone()));
    let search = Arc::new(
        SearchIndexService::open_with_budget(data_dir.join("search.sqlite3"), budget.clone())
            .expect("search index"),
    );
    let timelines = Arc::new(TimelineManager::new_with_foreground_gate(
        events.clone(),
        search.clone(),
        fg,
    ));
    let manager = ClientManager::new(data_dir.clone(), events.clone(), search.clone())
        .expect("client manager");

    let session_a = Arc::new(ClientSession::new(
        "client-a".to_owned(),
        client_a.clone(),
        None,
    ));
    let session_b = Arc::new(ClientSession::new(
        "client-b".to_owned(),
        client_b.clone(),
        None,
    ));
    let runtime_a = manager
        .try_insert_session(session_a.clone())
        .expect("insert client-a");
    let runtime_b = manager
        .try_insert_session(session_b.clone())
        .expect("insert client-b");

    let sync_a = SyncService::new(
        session_a,
        "client-a".to_owned(),
        events.clone(),
        search.clone(),
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await
    .expect("sync a");
    let sync_b = SyncService::new(
        session_b,
        "client-b".to_owned(),
        events.clone(),
        search,
        SessionInvalidationHandler::new(|_| async { SessionInvalidationDecision::Stale }),
    )
    .await
    .expect("sync b");
    for sync in [&sync_a, &sync_b] {
        sync.set_test_observing(true);
        sync.set_test_sync_status(
            SyncLifecycle::Running,
            RoomListStatus::Loaded {
                maximum_number_of_rooms: Some(5),
                visible_entry_count: Some(5),
            },
        );
    }
    assert!(runtime_a.try_register_sync_service(sync_a.clone()));
    assert!(runtime_b.try_register_sync_service(sync_b.clone()));

    let rid = room_id!("!multi-race:example.org");
    let room_a = server.sync_joined_room(&client_a, rid).await;
    let room_b = server.sync_joined_room(&client_b, rid).await;
    mark_plain_encryption_known(&server, &room_a).await;
    mark_plain_encryption_known(&server, &room_b).await;
    {
        let _members = server
            .mock_get_members()
            .ok(Vec::new())
            .mount_as_scoped()
            .await;
        let _ = room_a.sync_members().await;
        let _ = room_b.sync_members().await;
    }

    let auth_a = manager
        .resolve_authenticated_client(Some("client-a"))
        .expect("auth a");
    let auth_b = manager
        .resolve_authenticated_client(Some("client-b"))
        .expect("auth b");

    // 1. Account A warms at seq=5, then deactivates at seq=6.
    assert!(
        auth_a
            .set_warming_context(
                budget.clone(),
                timelines.clone(),
                5,
                "space:!a:example.org".to_owned(),
                None,
                vec![text_candidate(rid, 200.0)],
            )
            .await
            .accepted
    );
    assert!(
        !auth_a
            .set_warming_context(
                budget.clone(),
                timelines.clone(),
                6,
                "__inactive__".to_owned(),
                None,
                Vec::new(),
            )
            .await
            .accepted
    );

    // 2. Account B becomes active and warms Tier 1 + Tier 2.
    let b_res = auth_b
        .set_warming_context(
            budget.clone(),
            timelines.clone(),
            1,
            "space:!b:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(b_res.accepted);
    manager.invalidate_other_clients_space_warming("client-b");
    let coord_b = runtime_b.space_warming().expect("coord b");
    assert!(
        wait_until(Duration::from_secs(3), || {
            coord_b.has_tier1_room(rid) && timelines.has_warm_timeline("client-b", rid.as_str())
        })
        .await
    );

    // 3. Delayed stale seq=5 from Account A is rejected (accepted == false) -> must not invalidate B.
    let stale_a = auth_a
        .set_warming_context(
            budget.clone(),
            timelines.clone(),
            5,
            "space:!a:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(!stale_a.accepted);
    if stale_a.accepted {
        manager.invalidate_other_clients_space_warming("client-a");
    }
    assert!(coord_b.has_tier1_room(rid));
    assert!(timelines.has_warm_timeline("client-b", rid.as_str()));

    // 4. Unready (!sync_ready) seq=7 from Account A is skipped -> must not invalidate B.
    sync_a.set_test_sync_status(SyncLifecycle::Offline, RoomListStatus::NotLoaded);
    let unready_a = auth_a
        .set_warming_context(
            budget.clone(),
            timelines.clone(),
            7,
            "space:!a:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(!unready_a.accepted);
    if unready_a.accepted {
        manager.invalidate_other_clients_space_warming("client-a");
    }
    assert!(coord_b.has_tier1_room(rid));
    assert!(timelines.has_warm_timeline("client-b", rid.as_str()));

    // 5. Genuine accepted live context on Account A invalidates Account B.
    sync_a.set_test_sync_status(
        SyncLifecycle::Running,
        RoomListStatus::Loaded {
            maximum_number_of_rooms: Some(5),
            visible_entry_count: Some(5),
        },
    );
    let live_a = auth_a
        .set_warming_context(
            budget.clone(),
            timelines.clone(),
            8,
            "space:!a:example.org".to_owned(),
            None,
            vec![text_candidate(rid, 200.0)],
        )
        .await;
    assert!(live_a.accepted);
    manager.invalidate_other_clients_space_warming("client-a");
    assert_eq!(coord_b.tier1_guard_count(), 0);
    assert!(!timelines.has_predictive_for_client("client-b"));

    if let Some(coord_a) = runtime_a.space_warming() {
        coord_a.close().await;
    }
    coord_b.close().await;
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn budget_lane_priority_enum_stays_accessible_for_space_warming() {
    assert_eq!(BackgroundLane::SpaceWarm.priority_rank(), 1);
}

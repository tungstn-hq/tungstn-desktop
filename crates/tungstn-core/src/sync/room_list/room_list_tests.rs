use std::{path::PathBuf, sync::Arc, time::Duration};

use matrix_sdk::{
    ruma::{
        event_id,
        events::{Mentions, room::member::MembershipState},
        room_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};
use matrix_sdk_ui::room_list_service::RoomListLoadingState;
use serde_json::json;

use crate::{
    client::ClientSession,
    event_bus::{AppEvent, EventBus},
    search::SearchIndexService,
    sync::RoomListStatus,
};

use super::{
    MAX_ACTIVE_ROOM_SUBSCRIPTIONS, MAX_SPACE_WORKING_SET_SUBSCRIPTIONS,
    NotificationCatchUpGateDecision, NotificationCatchUpSuppression, RoomListObserver,
    notification_catch_up_gate_decision, room_list_status_from_room_list_loading_state,
};

mod latest_event_backfill;
mod latest_events;
mod sdk_upgrade;

const TEST_CLIENT_ID: &str = "room-list-unread-test";

fn temp_path(label: &str, extension: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-room-list-{label}-{}.{}",
        uuid::Uuid::new_v4(),
        extension
    ))
}

async fn test_service(
    client: matrix_sdk::Client,
) -> crate::Result<(RoomListObserver, Arc<EventBus>)> {
    let session = Arc::new(ClientSession::new(TEST_CLIENT_ID.to_owned(), client, None));
    let events = Arc::new(EventBus::new());
    let search = Arc::new(SearchIndexService::open(temp_path("search", "sqlite3"))?);
    let room_list = Arc::new(
        matrix_sdk_ui::room_list_service::RoomListService::new(session.client.clone()).await?,
    );
    let service = RoomListObserver::new(
        session,
        TEST_CLIENT_ID.to_owned(),
        events.clone(),
        search,
        room_list,
    )
    .await;

    Ok((service, events))
}

async fn next_room_list_entry(
    receiver: &mut tokio::sync::broadcast::Receiver<AppEvent>,
) -> crate::room::RoomSummary {
    loop {
        let event = tokio::time::timeout(Duration::from_secs(2), receiver.recv())
            .await
            .expect("room-list entry update should be emitted")
            .expect("room-list event channel should remain open");
        if let AppEvent::RoomListEntryUpdated { room } = event {
            return room;
        }
    }
}

async fn messages_request_count(server: &MatrixMockServer) -> usize {
    server
        .received_requests()
        .await
        .expect("mock server should record requests")
        .iter()
        .filter(|request| {
            request.method.as_str() == "GET" && request.url.path().ends_with("/messages")
        })
        .count()
}

#[tokio::test]
async fn synced_redactions_identify_unloaded_targets_in_plain_and_encrypted_rooms()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    for (id, target, encrypted) in [
        (
            room_id!("!plain:example.org"),
            event_id!("$plain-root"),
            false,
        ),
        (
            room_id!("!encrypted:example.org"),
            event_id!("$encrypted-root"),
            true,
        ),
    ] {
        let room = server.sync_joined_room(&client, id).await;
        let factory = EventFactory::new().room(id).sender(User::Bob);
        if encrypted {
            server
                .sync_room(
                    &client,
                    JoinedRoomBuilder::new(id).add_state_event(factory.room_encryption()),
                )
                .await;
        }
        assert_eq!(room.encryption_state().is_encrypted(), encrypted);
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(id).add_timeline_event(factory.redaction(target)),
            )
            .await;
        let observed = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let AppEvent::RoomEventRedacted {
                    client_id,
                    room_id,
                    event_id,
                } = receiver.recv().await.expect("room observer remains active")
                {
                    break (client_id, room_id, event_id);
                }
            }
        })
        .await
        .expect("synced redaction reaches the directory without a timeline subscription");
        assert_eq!(
            observed,
            (
                TEST_CLIENT_ID.to_owned(),
                id.to_string(),
                target.to_string()
            )
        );
    }
    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn uncertain_receipt_fallback_updates_room_list_without_messages_backfill()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!room-list-unread-fallback:example.org");
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let room = server.sync_joined_room(&client, room_id).await;
    let (room_event_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache should be available")
        .room(room.room_id())
        .await
        .expect("joined room should expose its event cache");
    let (_, mut room_cache_updates) = room_event_cache
        .subscribe()
        .await
        .expect("room event cache should subscribe");

    let own_user_id = client
        .user_id()
        .expect("mock client should be authenticated")
        .to_owned();
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_timeline_event(
                    event_factory
                        .text_msg("hello")
                        .event_id(event_id!("$unread"))
                        .mentions(Mentions::with_user_ids([own_user_id.clone()])),
                )
                .add_state_event(
                    event_factory
                        .member(&own_user_id)
                        .membership(MembershipState::Join)
                        .event_id(event_id!("$own-member")),
                ),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), room_cache_updates.recv())
        .await
        .expect("event cache should process the unread message")
        .expect("room event cache update channel should remain open");

    let server_counts = room.unread_notification_counts();
    let receipt_counts = room.read_receipts();
    assert_eq!(
        (
            server_counts.notification_count,
            server_counts.highlight_count
        ),
        (0, 0),
        "the fixture must exercise receipt fallback rather than server counters"
    );
    assert_eq!(
        (
            receipt_counts.num_notifications,
            receipt_counts.num_mentions
        ),
        (1, 1),
        "the fixture must produce exact fallback badge counts"
    );

    let (service, events) = test_service(client).await?;
    let mut receiver = events.subscribe();
    service.handle_room_list_entry_updates(vec![room]).await;

    let summary = next_room_list_entry(&mut receiver).await;
    assert_eq!(summary.client_id, TEST_CLIENT_ID);
    assert_eq!(summary.room_id, room_id.as_str());
    assert_eq!((summary.unread_count, summary.highlight_count), (1, 1));
    assert_eq!(
        messages_request_count(&server).await,
        0,
        "room-list unread projection must not issue an unrelated /messages backfill"
    );

    Ok(())
}

#[tokio::test]
async fn certain_server_counts_update_room_list_without_messages_backfill() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!room-list-unread-server:example.org");
    let room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id).set_unread_notifications_count(json!({
                "notification_count": 7,
                "highlight_count": 2,
            })),
        )
        .await;

    let (service, events) = test_service(client).await?;
    let mut receiver = events.subscribe();
    service.handle_room_list_entry_updates(vec![room]).await;

    let summary = next_room_list_entry(&mut receiver).await;
    assert_eq!(summary.client_id, TEST_CLIENT_ID);
    assert_eq!(summary.room_id, room_id.as_str());
    assert_eq!((summary.unread_count, summary.highlight_count), (7, 2));
    assert_eq!(messages_request_count(&server).await, 0);

    Ok(())
}

#[test]
fn room_list_loading_state_not_loaded_maps_to_status_not_loaded() {
    assert_eq!(
        room_list_status_from_room_list_loading_state(RoomListLoadingState::NotLoaded, None),
        RoomListStatus::NotLoaded,
    );
}

#[test]
fn room_list_loading_state_loaded_maps_to_status_loaded() {
    assert_eq!(
        room_list_status_from_room_list_loading_state(
            RoomListLoadingState::Loaded {
                maximum_number_of_rooms: Some(12),
            },
            Some(4),
        ),
        RoomListStatus::Loaded {
            maximum_number_of_rooms: Some(12),
            visible_entry_count: Some(4),
        },
    );
}

#[test]
fn loaded_status_does_not_require_visible_count_to_reach_maximum() {
    assert!(matches!(
        room_list_status_from_room_list_loading_state(
            RoomListLoadingState::Loaded {
                maximum_number_of_rooms: Some(12),
            },
            Some(4),
        ),
        RoomListStatus::Loaded { .. }
    ));
}

#[test]
fn notification_gate_suppresses_before_sync_is_live() {
    assert_eq!(
        notification_catch_up_gate_decision(false, 1_000, 1_500, false),
        NotificationCatchUpGateDecision::Suppress(NotificationCatchUpSuppression::SyncNotLive)
    );
}

#[test]
fn notification_gate_reset_state_suppresses_notifications() {
    assert_eq!(
        notification_catch_up_gate_decision(true, 0, 1_500, false),
        NotificationCatchUpGateDecision::Suppress(NotificationCatchUpSuppression::SyncNotLive)
    );
}

#[test]
fn notification_gate_suppresses_events_before_live_watermark() {
    assert_eq!(
        notification_catch_up_gate_decision(true, 2_000, 1_999, false),
        NotificationCatchUpGateDecision::Suppress(
            NotificationCatchUpSuppression::BeforeLiveWatermark
        )
    );
}

#[test]
fn notification_gate_allows_events_at_or_after_live_watermark() {
    assert_eq!(
        notification_catch_up_gate_decision(true, 2_000, 2_000, false),
        NotificationCatchUpGateDecision::Consider
    );
    assert_eq!(
        notification_catch_up_gate_decision(true, 2_000, 2_001, false),
        NotificationCatchUpGateDecision::Consider
    );
}

#[test]
fn notification_gate_suppresses_replacements() {
    assert_eq!(
        notification_catch_up_gate_decision(true, 2_000, 2_001, true),
        NotificationCatchUpGateDecision::Suppress(NotificationCatchUpSuppression::Replacement)
    );
}

#[tokio::test]
async fn pin_state_replacement_reaches_readers_without_an_open_timeline() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();
    let room = room_id!("!pins:example.org");
    for (index, ids) in [
        vec!["$a", "unrecognized", "$b"],
        vec!["$b", "unrecognized", "$a"],
        vec!["$b"],
        vec![],
    ]
    .into_iter()
    .enumerate()
    {
        let event = json!({
            "type":"m.room.pinned_events", "state_key":"", "sender":User::Bob,
            "event_id":format!("$pins-{index}"), "origin_server_ts":index + 1,
            "content":{"pinned":ids}
        });
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room).add_timeline_event(serde_json::from_value::<
                    matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>,
                >(event)?),
            )
            .await;
        let received = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let AppEvent::RoomPinsChanged {
                    client_id,
                    room_id,
                    event_ids,
                } = receiver.recv().await.expect("room observer remains active")
                {
                    assert_eq!(client_id, TEST_CLIENT_ID);
                    assert_eq!(room_id, room.as_str());
                    break event_ids;
                }
            }
        })
        .await
        .expect("pin state updates independent of the timeline");
        assert_eq!(received, ids);
    }
    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn power_level_tag_events_emit_room_updated_only_for_empty_state_key() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();
    let room = room_id!("!tags-sync:example.org");

    // Non-empty state key must not emit RoomUpdated.
    let ignored_event = json!({
        "type": crate::room::CINNY_POWER_LEVEL_TAGS_EVENT_TYPE,
        "state_key": "non-empty",
        "sender": User::Bob,
        "event_id": "$tags-ignored",
        "origin_server_ts": 1,
        "content": { "25": { "name": "Ignored" } }
    });
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room).add_timeline_event(serde_json::from_value::<
                matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>,
            >(ignored_event)?),
        )
        .await;

    let unexpected = tokio::time::timeout(Duration::from_millis(150), async {
        loop {
            if let Ok(AppEvent::RoomUpdated { room_id, .. }) = receiver.recv().await
                && room_id == room.as_str()
            {
                return true;
            }
        }
    })
    .await;
    assert!(
        unexpected.is_err(),
        "non-empty state key must not emit RoomUpdated"
    );

    // Empty state key emits RoomUpdated for both Cinny and MSC3949 event types.
    for (index, event_type) in [
        crate::room::CINNY_POWER_LEVEL_TAGS_EVENT_TYPE,
        crate::room::MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE,
    ]
    .into_iter()
    .enumerate()
    {
        let event = json!({
            "type": event_type,
            "state_key": "",
            "sender": User::Bob,
            "event_id": format!("$tags-valid-{index}"),
            "origin_server_ts": index + 2,
            "content": { "25": { "name": "Helper" } }
        });
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room).add_timeline_event(serde_json::from_value::<
                    matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>,
                >(event)?),
            )
            .await;

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let AppEvent::RoomUpdated { client_id, room_id } =
                    receiver.recv().await.expect("room observer remains active")
                    && room_id == room.as_str()
                {
                    assert_eq!(client_id, TEST_CLIENT_ID);
                    break;
                }
            }
        })
        .await
        .expect("empty-state-key power-level tag event should emit RoomUpdated");
    }

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn hidden_vault_room_is_suppressed_from_room_list_and_removed_on_personal_rooms_sync()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    let vault_id = room_id!("!personal-vault:example.org");
    let visible_id = room_id!("!visible-chat:example.org");
    let vault_room = server.sync_joined_room(&client, vault_id).await;
    let visible_room = server.sync_joined_room(&client, visible_id).await;

    // Syncing com.tungstn.soundboard.personal_rooms marks vault_id hidden and emits RoomListEntryRemoved.
    let global_account_data = serde_json::from_value::<
        matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnyGlobalAccountDataEvent>,
    >(json!({
        "type": crate::soundboard::PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
        "content": {
            "version": 1,
            "default_room_id": vault_id.as_str(),
            "room_ids": [vault_id.as_str()],
        }
    }))?;
    server
        .mock_sync()
        .ok_and_run(&client, move |builder| {
            builder.add_global_account_data(global_account_data);
        })
        .await;

    let removed_room_id = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let AppEvent::RoomListEntryRemoved { client_id, room_id } =
                receiver.recv().await.expect("room observer remains active")
            {
                assert_eq!(client_id, TEST_CLIENT_ID);
                break room_id;
            }
        }
    })
    .await
    .expect("personal_rooms sync should emit RoomListEntryRemoved for newly hidden vault room");
    assert_eq!(removed_room_id, vault_id.as_str());
    assert!(service.session.is_hidden_vault_room(vault_id));

    // Room-list entry updates must skip the hidden vault room and only emit the visible room.
    service
        .handle_room_list_entry_updates(vec![vault_room, visible_room])
        .await;
    let summary = next_room_list_entry(&mut receiver).await;
    assert_eq!(summary.room_id, visible_id.as_str());

    // Redactions in the hidden vault room must not emit RoomEventRedacted.
    let factory = EventFactory::new().room(vault_id).sender(User::Bob);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(vault_id)
                .add_timeline_event(factory.redaction(event_id!("$vault-ev"))),
        )
        .await;
    let unexpected = tokio::time::timeout(Duration::from_millis(150), async {
        loop {
            if let Ok(AppEvent::RoomEventRedacted { room_id, .. }) = receiver.recv().await
                && room_id == vault_id.as_str()
            {
                return true;
            }
        }
    })
    .await;
    assert!(
        unexpected.is_err(),
        "hidden vault room redactions must be suppressed"
    );

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn pending_vault_room_pin_triggers_observer_removal_even_when_replace_persisted_sees_it_already_hidden()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();

    let vault_id = room_id!("!raced-local-vault:example.org");
    let mut hidden_changed = service.session.subscribe_hidden_vault_rooms();
    let mut last_hidden_ids = service.session.hidden_vault_room_ids();
    assert!(last_hidden_ids.is_empty());

    // Simulate `/sync` delivering the new vault room BEFORE `/createRoom` finishes and pins it.
    let vault_room = server.sync_joined_room(&client, vault_id).await;
    service
        .handle_room_list_entry_updates(vec![vault_room])
        .await;
    let leaked_summary = next_room_list_entry(&mut receiver).await;
    assert_eq!(leaked_summary.room_id, vault_id.as_str());

    // `/createRoom` now returns and pins the room as pending-hidden.
    let pending_guard = service.session.pin_pending_vault_room(vault_id.to_owned());
    tokio::time::timeout(Duration::from_secs(1), hidden_changed.changed())
        .await
        .expect("pin_pending_vault_room should wake observer")
        .expect("hidden vault watch channel remains open");

    // Reconciling hidden vault rooms emits RoomListEntryRemoved for the newly hidden room.
    service
        .reconcile_hidden_vault_rooms(&mut last_hidden_ids)
        .await;
    let removed = tokio::time::timeout(Duration::from_secs(1), receiver.recv())
        .await
        .expect("reconciliation should emit removal")
        .expect("event channel open");
    assert!(matches!(
        removed,
        AppEvent::RoomListEntryRemoved { ref client_id, ref room_id }
            if client_id == TEST_CLIENT_ID && room_id == vault_id.as_str()
    ));

    // Later persistence via `replace_hidden_vault_rooms` sees the room already pinned/hidden
    // (`newly_hidden` is empty), proving the observer path closed the `/createRoom` vs `/sync` gap.
    let (newly_hidden, newly_unhidden) = service
        .session
        .replace_hidden_vault_rooms(std::collections::HashSet::from([vault_id.to_owned()]));
    assert!(newly_hidden.is_empty());
    assert!(newly_unhidden.is_empty());
    drop(pending_guard);
    assert!(service.session.is_hidden_vault_room(vault_id));

    Ok(())
}

#[tokio::test]
async fn room_list_diff_batch_coalesces_reorders_and_transient_add_remove() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();

    let first_id = room_id!("!first:example.org");
    let second_id = room_id!("!second:example.org");
    let transient_id = room_id!("!transient:example.org");
    let first = server.sync_joined_room(&client, first_id).await;
    let second = server.sync_joined_room(&client, second_id).await;
    let transient = server.sync_joined_room(&client, transient_id).await;

    let mut entries = eyeball_im::Vector::from(vec![
        matrix_sdk_ui::room_list_service::RoomListItem::from(first),
        matrix_sdk_ui::room_list_service::RoomListItem::from(second.clone()),
    ]);

    // 1. Reorder second -> front in the same batch must not emit RoomListEntryRemoved.
    service
        .handle_room_list_diffs(
            vec![
                eyeball_im::VectorDiff::Remove { index: 1 },
                eyeball_im::VectorDiff::PushFront {
                    value: matrix_sdk_ui::room_list_service::RoomListItem::from(second),
                },
            ],
            &mut entries,
        )
        .await;
    let mut saw_update = false;
    while let Ok(event) = receiver.try_recv() {
        assert!(
            !matches!(event, AppEvent::RoomListEntryRemoved { .. }),
            "reorder in a single batch must not emit RoomListEntryRemoved: {event:?}"
        );
        if let AppEvent::RoomListEntryUpdated { room } = event
            && room.room_id == second_id.as_str()
        {
            saw_update = true;
        }
    }
    assert!(saw_update, "reordered room should still emit an update");

    // 2. Adding and removing a brand-new room in the same batch emits neither removal nor stale update.
    service
        .handle_room_list_diffs(
            vec![
                eyeball_im::VectorDiff::PushBack {
                    value: matrix_sdk_ui::room_list_service::RoomListItem::from(transient),
                },
                eyeball_im::VectorDiff::PopBack,
            ],
            &mut entries,
        )
        .await;
    while let Ok(event) = receiver.try_recv() {
        assert!(
            !matches!(
                event,
                AppEvent::RoomListEntryRemoved { ref room_id, .. } if room_id == transient_id.as_str()
            ) && !matches!(
                event,
                AppEvent::RoomListEntryUpdated { ref room } if room.room_id == transient_id.as_str()
            ),
            "transient add+remove must not emit removal or stale update: {event:?}"
        );
    }

    // 3. Genuine removal of an existing entry emits RoomListEntryRemoved once.
    service
        .handle_room_list_diffs(
            vec![eyeball_im::VectorDiff::Remove { index: 0 }],
            &mut entries,
        )
        .await;
    let mut removed_ids = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        if let AppEvent::RoomListEntryRemoved { room_id, .. } = event {
            removed_ids.push(room_id);
        }
    }
    assert_eq!(removed_ids, vec![second_id.to_string()]);

    Ok(())
}

#[tokio::test]
async fn synced_own_thread_and_unthreaded_receipts_emit_thread_read_receipt_updated()
-> crate::Result<()> {
    use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType};

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    service.register_event_handlers();
    let mut receiver = events.subscribe();

    let rid = room_id!("!receipt-sync:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();
    let peer: matrix_sdk::ruma::OwnedUserId = if own == User::Bob {
        User::Alice.into()
    } else {
        User::Bob.into()
    };
    let root = event_id!("$root-a");
    let reply = event_id!("$reply-a");
    let unthreaded_ev = event_id!("$unthreaded");
    let main_ev = event_id!("$main-ev");
    let peer_ev = event_id!("$peer-ev");

    let receipt = EventFactory::new()
        .room(rid)
        .read_receipts()
        .add(
            reply,
            &own,
            ReceiptType::ReadPrivate,
            ReceiptThread::Thread(root.to_owned()),
        )
        .add(
            unthreaded_ev,
            &own,
            ReceiptType::Read,
            ReceiptThread::Unthreaded,
        )
        .add(main_ev, &own, ReceiptType::Read, ReceiptThread::Main)
        .add(
            peer_ev,
            &peer,
            ReceiptType::Read,
            ReceiptThread::Thread(root.to_owned()),
        )
        .into_event();
    server
        .sync_room(&client, JoinedRoomBuilder::new(rid).add_receipt(receipt))
        .await;

    let mut emitted = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(200), async {
        while emitted.len() < 2 {
            if let Ok(AppEvent::ThreadReadReceiptUpdated {
                client_id,
                room_id,
                root_id,
                event_id,
            }) = receiver.recv().await
            {
                assert_eq!(client_id, TEST_CLIENT_ID);
                assert_eq!(room_id, rid.as_str());
                emitted.push((root_id, event_id));
            }
        }
    })
    .await;
    emitted.sort();
    assert_eq!(
        emitted,
        vec![
            (None, unthreaded_ev.to_string()),
            (Some(root.to_string()), reply.to_string()),
        ]
    );
    // Neither the peer receipt nor the own Main receipt should emit an update.
    while let Ok(event) = receiver.try_recv() {
        assert!(
            !matches!(event, AppEvent::ThreadReadReceiptUpdated { .. }),
            "unexpected receipt event: {event:?}"
        );
    }

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn threaded_reply_does_not_trap_room_unread_fallback_when_threading_is_enabled()
-> crate::Result<()> {
    use matrix_sdk::{
        ThreadingSupport,
        ruma::events::receipt::{ReceiptThread, ReceiptType},
    };

    let server = MatrixMockServer::new().await;
    let client = server
        .client_builder()
        .on_builder(|builder| {
            builder.with_threading_support(ThreadingSupport::Enabled {
                with_subscriptions: false,
            })
        })
        .build()
        .await;
    let room_id = room_id!("!thread-unread-clear:example.org");
    let room = server.sync_joined_room(&client, room_id).await;
    let own_user_id = room.own_user_id().to_owned();
    let event_factory = EventFactory::new().room(room_id).sender(User::Bob);
    let root_id = event_id!("$thread-root");
    let reply_id = event_id!("$thread-reply");
    let main_id = event_id!("$main-unread");

    let (room_event_cache, _drop_handles) = client
        .event_cache()
        .expect("event cache should be available")
        .room(room.room_id())
        .await
        .expect("joined room should expose its event cache");
    let (_, mut room_cache_updates) = room_event_cache
        .subscribe()
        .await
        .expect("room event cache should subscribe");

    // Seed a read thread root and an unread notifying threaded reply (server reports 1/1).
    let main_receipt = EventFactory::new()
        .room(room_id)
        .read_receipts()
        .add(
            root_id,
            &own_user_id,
            ReceiptType::Read,
            ReceiptThread::Main,
        )
        .into_event();
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_state_event(
                    event_factory
                        .member(&own_user_id)
                        .membership(MembershipState::Join)
                        .event_id(event_id!("$own-member")),
                )
                .add_timeline_event(event_factory.text_msg("root").event_id(root_id))
                .add_timeline_event(
                    event_factory
                        .text_msg("rly")
                        .event_id(reply_id)
                        .in_thread(root_id, root_id)
                        .mentions(Mentions::with_user_ids([own_user_id.clone()])),
                )
                .add_receipt(main_receipt)
                .set_unread_notifications_count(json!({
                    "notification_count": 1,
                    "highlight_count": 1,
                })),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), room_cache_updates.recv())
        .await
        .expect("event cache processes threaded reply")
        .expect("room cache channel open");

    let handle = crate::room::RoomHandle::from_matrix_room(TEST_CLIENT_ID, room.clone());
    assert_eq!(handle.unread_counts(), (1, 1));
    assert_eq!(
        (
            room.read_receipts().num_notifications,
            room.read_receipts().num_mentions
        ),
        (0, 0),
        "room-level receipt fallback must exclude threaded replies"
    );

    // Echo the MSC3771 threaded read receipt and cleared server counters.
    let thread_receipt = EventFactory::new()
        .room(room_id)
        .read_receipts()
        .add(
            reply_id,
            &own_user_id,
            ReceiptType::ReadPrivate,
            ReceiptThread::Thread(root_id.to_owned()),
        )
        .into_event();
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_receipt(thread_receipt)
                .set_unread_notifications_count(json!({
                    "notification_count": 0,
                    "highlight_count": 0,
                })),
        )
        .await;
    assert_eq!(
        handle.unread_counts(),
        (0, 0),
        "room unread counts must clear once server clears the read thread"
    );

    // Unthreaded mentions still fall back to local receipt counts when server counts are 0.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_timeline_event(
                    event_factory
                        .text_msg("ping")
                        .event_id(main_id)
                        .mentions(Mentions::with_user_ids([own_user_id.clone()])),
                )
                .set_unread_notifications_count(json!({
                    "notification_count": 0,
                    "highlight_count": 0,
                })),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(2), room_cache_updates.recv())
        .await
        .expect("event cache processes unthreaded mention")
        .expect("room cache channel open");
    assert_eq!(handle.unread_counts(), (1, 1));

    Ok(())
}

#[tokio::test]
async fn thread_list_activity_excludes_own_room_mentions_but_marks_peer_room_mentions()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    let room_id = room_id!("!thread-room-mention:example.org");
    let room = server.sync_joined_room(&client, room_id).await;
    let own_user_id = room.own_user_id().to_owned();
    let root_id = event_id!("$room-mention-root");
    let own_reply_id = event_id!("$own-room-mention-reply");
    let peer_reply_id = event_id!("$peer-room-mention-reply");

    let own_factory = EventFactory::new().room(room_id).sender(&own_user_id);
    let peer_factory = EventFactory::new().room(room_id).sender(User::Bob);

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id)
                .add_timeline_event(
                    own_factory
                        .text_msg("@room own check")
                        .event_id(own_reply_id)
                        .in_thread(root_id, root_id)
                        .mentions(Mentions::with_room_mention()),
                )
                .add_timeline_event(
                    peer_factory
                        .text_msg("@room peer check")
                        .event_id(peer_reply_id)
                        .in_thread(root_id, root_id)
                        .mentions(Mentions::with_room_mention()),
                ),
        )
        .await;

    let mut observed = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), async {
        while observed.len() < 2 {
            if let AppEvent::ThreadListActivity {
                client_id,
                room_id: event_room_id,
                root_id: event_root_id,
                event_id,
                sender_id,
                mentions_user,
                ..
            } = receiver.recv().await.expect("room observer remains active")
            {
                observed.push((
                    client_id,
                    event_room_id,
                    event_root_id,
                    event_id,
                    sender_id,
                    mentions_user,
                ));
            }
        }
    })
    .await
    .expect("both own and peer @room thread replies should emit ThreadListActivity");

    assert_eq!(
        observed,
        vec![
            (
                TEST_CLIENT_ID.to_owned(),
                room_id.to_string(),
                root_id.to_string(),
                Some(own_reply_id.to_string()),
                Some(own_user_id.to_string()),
                false,
            ),
            (
                TEST_CLIENT_ID.to_owned(),
                room_id.to_string(),
                root_id.to_string(),
                Some(peer_reply_id.to_string()),
                Some(User::Bob.as_str().to_owned()),
                true,
            ),
        ]
    );

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn member_events_emit_room_updated_and_suppress_hidden_vault_rooms() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    let visible_room = room_id!("!member-sync:example.org");
    let hidden_vault = room_id!("!hidden-member-vault:example.org");
    server.sync_joined_room(&client, visible_room).await;
    server.sync_joined_room(&client, hidden_vault).await;
    service
        .session
        .replace_hidden_vault_rooms(std::collections::HashSet::from([hidden_vault.to_owned()]));

    // Drain any RoomUpdated events emitted while bootstrapping rooms.
    while receiver.try_recv().is_ok() {}

    let factory = EventFactory::new().room(visible_room).sender(User::Bob);
    let target = matrix_sdk::ruma::owned_user_id!("@charlie:example.org");
    let transitions = [
        ("join", MembershipState::Join, None),
        ("profile", MembershipState::Join, Some("Charlie Updated")),
        ("invite", MembershipState::Invite, None),
        ("knock", MembershipState::Knock, None),
        ("leave", MembershipState::Leave, None),
        ("ban", MembershipState::Ban, None),
    ];

    for (index, (label, membership, display_name)) in transitions.into_iter().enumerate() {
        let mut builder = factory.member(&target).membership(membership).event_id(
            matrix_sdk::ruma::OwnedEventId::try_from(format!("$member-{label}-{index}"))
                .expect("valid synthetic event id"),
        );
        if let Some(name) = display_name {
            builder = builder.display_name(name);
        }
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(visible_room).add_timeline_event(builder),
            )
            .await;

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let AppEvent::RoomUpdated { client_id, room_id } =
                    receiver.recv().await.expect("room observer remains active")
                    && room_id == visible_room.as_str()
                {
                    assert_eq!(client_id, TEST_CLIENT_ID);
                    break;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("member event '{label}' should emit RoomUpdated"));
    }

    // Member events in a hidden vault room must not emit RoomUpdated.
    let vault_factory = EventFactory::new().room(hidden_vault).sender(User::Bob);
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(hidden_vault).add_timeline_event(
                vault_factory
                    .member(&target)
                    .membership(MembershipState::Join)
                    .event_id(event_id!("$vault-member-join")),
            ),
        )
        .await;
    let unexpected = tokio::time::timeout(Duration::from_millis(150), async {
        loop {
            if let Ok(AppEvent::RoomUpdated { room_id, .. }) = receiver.recv().await
                && room_id == hidden_vault.as_str()
            {
                return true;
            }
        }
    })
    .await;
    assert!(
        unexpected.is_err(),
        "hidden vault room member events must not emit RoomUpdated"
    );

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn room_account_data_handlers_emit_read_marker_and_marked_unread_and_skip_hidden_vaults()
-> crate::Result<()> {
    use matrix_sdk::ruma::{events::AnyRoomAccountDataEvent, serde::Raw};

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let visible_room = room_id!("!visible-account-data:example.org");
    let hidden_vault = room_id!("!hidden-vault-account-data:example.org");
    let _ = server.sync_joined_room(&client, visible_room).await;
    let _ = server.sync_joined_room(&client, hidden_vault).await;

    let (service, events) = test_service(client.clone()).await?;
    service
        .session
        .replace_hidden_vault_rooms([hidden_vault.to_owned()].into_iter().collect());
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    let marker_id = event_id!("$synced-fully-read:example.org");
    let fully_read: Raw<AnyRoomAccountDataEvent> = serde_json::from_value(json!({
        "type": "m.fully_read",
        "content": { "event_id": marker_id }
    }))
    .expect("serialize m.fully_read");
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(visible_room).add_account_data(fully_read.clone()),
        )
        .await;

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let AppEvent::RoomReadMarkerUpdated {
                client_id,
                room_id,
                event_id,
            } = receiver.recv().await.expect("observer active")
                && room_id == visible_room.as_str()
            {
                assert_eq!(client_id, TEST_CLIENT_ID);
                assert_eq!(event_id, marker_id.as_str());
                break;
            }
        }
    })
    .await
    .expect("m.fully_read sync emits RoomReadMarkerUpdated");

    let marked_unread_true: Raw<AnyRoomAccountDataEvent> = serde_json::from_value(json!({
        "type": "m.marked_unread",
        "content": { "unread": true }
    }))
    .expect("serialize m.marked_unread true");
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(visible_room).add_account_data(marked_unread_true.clone()),
        )
        .await;

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let AppEvent::RoomListEntryUpdated { room } =
                receiver.recv().await.expect("observer active")
                && room.room_id == visible_room.as_str()
            {
                assert_eq!(room.client_id, TEST_CLIENT_ID);
                assert!(room.is_marked_unread);
                break;
            }
        }
    })
    .await
    .expect("m.marked_unread sync emits RoomListEntryUpdated with is_marked_unread=true");

    // Hidden vault room must emit neither RoomReadMarkerUpdated nor RoomListEntryUpdated.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(hidden_vault)
                .add_account_data(fully_read)
                .add_account_data(marked_unread_true),
        )
        .await;

    let unexpected = tokio::time::timeout(Duration::from_millis(150), async {
        loop {
            match receiver.recv().await {
                Ok(AppEvent::RoomReadMarkerUpdated { room_id, .. })
                    if room_id == hidden_vault.as_str() =>
                {
                    return true;
                }
                Ok(AppEvent::RoomListEntryUpdated { room })
                    if room.room_id == hidden_vault.as_str() =>
                {
                    return true;
                }
                _ => {}
            }
        }
    })
    .await;
    assert!(
        unexpected.is_err(),
        "hidden vault room account data must not emit read marker or room list updates"
    );

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn own_main_timeline_receipt_refreshes_room_summary_without_clearing_threads()
-> crate::Result<()> {
    use matrix_sdk::ruma::events::receipt::{ReceiptThread, ReceiptType};

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let rid = room_id!("!main-receipt-summary:example.org");
    let room = server.sync_joined_room(&client, rid).await;
    let own = room.own_user_id().to_owned();

    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    let main_ev = event_id!("$main-baseline:example.org");
    let receipt = EventFactory::new()
        .room(rid)
        .read_receipts()
        .add(main_ev, &own, ReceiptType::Read, ReceiptThread::Main)
        .into_event();
    server
        .sync_room(&client, JoinedRoomBuilder::new(rid).add_receipt(receipt))
        .await;

    let mut saw_summary = false;
    let _ = tokio::time::timeout(Duration::from_millis(300), async {
        while let Ok(event) = receiver.recv().await {
            assert!(
                !matches!(event, AppEvent::ThreadReadReceiptUpdated { .. }),
                "ReceiptThread::Main must not emit ThreadReadReceiptUpdated: {event:?}"
            );
            if let AppEvent::RoomListEntryUpdated { room } = event
                && room.room_id == rid.as_str()
            {
                saw_summary = true;
                break;
            }
        }
    })
    .await;
    assert!(
        saw_summary,
        "own ReceiptThread::Main receipt should refresh room summary via RoomListEntryUpdated"
    );

    service.stop_event_handlers().await;
    Ok(())
}

#[tokio::test]
async fn room_notification_modes_changed_coalesces_rapid_push_rule_updates() -> crate::Result<()> {
    use matrix_sdk::ruma::{events::AnyGlobalAccountDataEvent, serde::Raw};
    use tokio::sync::watch;

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let service = Arc::new(service);
    let mut receiver = events.subscribe();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let observer = tokio::spawn(service.clone().observe(shutdown_rx));

    // Wait for observe_inner to attach its notification_settings subscriber (signaled by PresenceChanged).
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if matches!(
                receiver.recv().await.expect("event channel open"),
                AppEvent::PresenceChanged { .. }
            ) {
                break;
            }
        }
    })
    .await
    .expect("observer should start and emit initial presence");

    // Emit 4 rapid push-rule account-data updates within < 120ms trailing debounce window.
    for idx in 0..4 {
        let push_rules: Raw<AnyGlobalAccountDataEvent> = serde_json::from_value(json!({
            "type": "m.push_rules",
            "content": {
                "global": {
                    "override": [
                        {
                            "rule_id": format!("!coalesce-{idx}:example.org"),
                            "default": false,
                            "enabled": true,
                            "conditions": [
                                {
                                    "kind": "event_match",
                                    "key": "room_id",
                                    "pattern": format!("!coalesce-{idx}:example.org")
                                }
                            ],
                            "actions": []
                        }
                    ],
                    "content": [],
                    "room": [],
                    "sender": [],
                    "underride": []
                }
            }
        }))?;
        server
            .mock_sync()
            .ok_and_run(&client, move |builder| {
                builder.add_global_account_data(push_rules);
            })
            .await;
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // Collect RoomNotificationModesChanged events over a 350ms window after the burst.
    let mut mode_events = 0usize;
    let _ = tokio::time::timeout(Duration::from_millis(350), async {
        while let Ok(event) = receiver.recv().await {
            if matches!(
                event,
                AppEvent::RoomNotificationModesChanged { ref client_id }
                    if client_id == TEST_CLIENT_ID
            ) {
                mode_events += 1;
            }
        }
    })
    .await;

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(2), observer).await;

    assert_eq!(
        mode_events, 1,
        "burst of 4 push-rule updates within debounce window should coalesce into 1 event"
    );
    Ok(())
}

#[tokio::test]
async fn emoticon_sync_handlers_emit_for_visible_rooms_spaces_and_account_data_only()
-> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let (service, events) = test_service(client.clone()).await?;
    let mut receiver = events.subscribe();
    service.register_event_handlers();

    let joined_room = room_id!("!emote-room:example.org");
    let joined_space = room_id!("!emote-space:example.org");
    let vault_room = room_id!("!emote-vault:example.org");
    let invited_room = room_id!("!emote-invited:example.org");
    let user_id = client.user_id().expect("mock user").to_owned();
    let factory = EventFactory::new().sender(&user_id);

    server.sync_joined_room(&client, joined_room).await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(joined_space).add_state_event(
                factory
                    .create(&user_id, matrix_sdk::ruma::RoomVersionId::V11)
                    .with_space_type(),
            ),
        )
        .await;
    server.sync_joined_room(&client, vault_room).await;
    server
        .sync_room(
            &client,
            matrix_sdk_test::InvitedRoomBuilder::new(invited_room),
        )
        .await;
    assert!(service.session.add_hidden_vault_room(vault_room.to_owned()));

    let state_event = |event_type: &str, state_key: &str, event_id: &str| {
        serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": event_type,
            "state_key": state_key,
            "sender": user_id,
            "event_id": event_id,
            "origin_server_ts": 100,
            "content": { "pack": { "display_name": "Pack" }, "images": {} }
        }))
        .expect("valid raw state event")
    };

    // Vault room and invited room must NOT emit EmoticonsChanged.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(vault_room).add_state_event(state_event(
                crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                "vault-pack",
                "$vault-emote",
            )),
        )
        .await;
    server
        .sync_room(
            &client,
            matrix_sdk_test::InvitedRoomBuilder::new(invited_room).add_state_event(
                serde_json::from_value::<
                    matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnyStrippedStateEvent>,
                >(json!({
                    "type": crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                    "state_key": "invited-pack",
                    "sender": user_id,
                    "content": {}
                }))
                .expect("valid stripped state event"),
            ),
        )
        .await;

    // Joined regular room and joined space emit EmoticonsChanged for all 6 event types.
    let state_types = [
        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
        crate::room::LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
        crate::room::LEGACY_ROOM_EMOTES_EVENT_TYPE,
        crate::room::TUNGSTN_EMOJI_META_EVENT_TYPE,
        crate::room::TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
        crate::room::TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
    ];
    for (idx, event_type) in state_types.iter().enumerate() {
        let ev_id = format!("$emote-room-{idx}");
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(joined_room).add_state_event(state_event(
                    event_type,
                    &format!("pack-{idx}"),
                    &ev_id,
                )),
            )
            .await;
    }
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(joined_space).add_state_event(state_event(
                crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                "space-pack",
                "$emote-space-0",
            )),
        )
        .await;

    // Global account-data events emit EmoticonsChanged with room_id: None.
    for event_type in [
        "m.image_pack.rooms",
        "im.ponies.emote_rooms",
        "im.ponies.user_emotes",
    ] {
        let global_event = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnyGlobalAccountDataEvent>,
        >(json!({
            "type": event_type,
            "content": {}
        }))
        .expect("valid global account data event");
        server
            .mock_sync()
            .ok_and_run(&client, move |builder| {
                builder.add_global_account_data(global_event);
            })
            .await;
    }

    let mut observed = Vec::new();
    let expected_count = state_types.len() + 1 + 3;
    tokio::time::timeout(Duration::from_secs(3), async {
        while observed.len() < expected_count {
            if let AppEvent::EmoticonsChanged { client_id, room_id } =
                receiver.recv().await.expect("event bus open")
            {
                assert_eq!(client_id, TEST_CLIENT_ID);
                observed.push(room_id);
            }
        }
    })
    .await
    .expect("all expected EmoticonsChanged events should arrive");

    assert!(
        observed
            .iter()
            .all(|room_id| room_id.as_deref() != Some(vault_room.as_str())),
        "hidden vault room must never emit EmoticonsChanged"
    );
    assert!(
        observed
            .iter()
            .all(|room_id| room_id.as_deref() != Some(invited_room.as_str())),
        "invited room must never emit EmoticonsChanged"
    );
    assert_eq!(
        observed
            .iter()
            .filter(|room_id| room_id.as_deref() == Some(joined_room.as_str()))
            .count(),
        state_types.len()
    );
    assert_eq!(
        observed
            .iter()
            .filter(|room_id| room_id.as_deref() == Some(joined_space.as_str()))
            .count(),
        1
    );
    assert_eq!(
        observed.iter().filter(|room_id| room_id.is_none()).count(),
        3
    );

    service.stop_event_handlers().await;
    Ok(())
}

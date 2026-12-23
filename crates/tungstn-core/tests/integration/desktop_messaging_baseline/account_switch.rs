use super::*;
use tokio::sync::Notify;
use tungstn_core::{
    event_bus::{AppEvent, EventBus},
    search::SearchIndexService,
    timeline_manager::TimelineManager,
};
use tungstn_ipc_types::{TimelineDiff, TimelineItemData};

fn includes_event(diff: &TimelineDiff, id: &EventId) -> bool {
    let matches = |item: &TimelineItemData| {
        item.as_event().and_then(|e| e.remote_event_id.as_deref()) == Some(id.as_str())
    };
    match diff {
        TimelineDiff::Append { values } | TimelineDiff::Reset { values } => {
            values.iter().any(matches)
        }
        TimelineDiff::PushBack { value }
        | TimelineDiff::PushFront { value }
        | TimelineDiff::Insert { value, .. }
        | TimelineDiff::Set { value, .. } => matches(value),
        _ => false,
    }
}

#[tokio::test]
async fn switching_accounts_during_a_reply_open_retires_only_the_old_generation() {
    let server = MatrixMockServer::new().await;
    let previous = server.client_builder().build().await;
    let next = server
        .client_builder()
        .logged_in_with_token(
            matrix_sdk::test_utils::client::mock_session_tokens().access_token,
            User::Bob.into(),
            "NEXT".into(),
        )
        .build()
        .await;
    let previous_user = previous
        .user_id()
        .expect("previous account is authenticated");
    let next_user = next.user_id().expect("next account is authenticated");
    assert_ne!(previous_user, next_user);
    let id = room_id();
    let previous_room = server.sync_joined_room(&previous, &id).await;
    let next_room = server.sync_joined_room(&next, &id).await;
    server.mock_room_state_encryption().plain().mount().await;
    server.mock_get_members().ok(vec![]).mount().await;

    let (root, target) = (event_id(), event_id());
    let f = EventFactory::new().room(&id).sender(previous_user);
    let reply = || {
        f.text_msg("fixture")
            .event_id(&target)
            .in_thread(&root, &root)
    };
    server
        .mock_room_event()
        .match_event_id()
        .ok(reply().into())
        .mount()
        .await;
    let context = json!({
        "event": reply().into_raw_timeline(),
        "events_before": [], "events_after": [], "state": []
    });
    let requested = Arc::new(Notify::new());
    let signal = requested.clone();
    Mock::given(method("GET"))
        .and(path(format!(
            "/_matrix/client/v3/rooms/{id}/context/{target}"
        )))
        .respond_with(move |_: &Request| {
            signal.notify_one();
            ResponseTemplate::new(200)
                .set_body_json(&context)
                .set_delay(Duration::from_millis(250))
        })
        .mount(&server)
        .await;

    let dir = tempfile::tempdir().expect("create throwaway index directory");
    let bus = Arc::new(EventBus::new());
    let manager = TimelineManager::new(
        bus.clone(),
        Arc::new(
            SearchIndexService::open(dir.path().join("index.sqlite"))
                .expect("open fixture search index"),
        ),
    );
    let mut messages = bus.subscribe();
    let _old_room_worker = manager
        .open_timeline("previous", previous_room.clone(), previous_user.to_string())
        .await
        .expect("open previous account room");
    let pending = manager.open_timeline_around_event(
        "previous",
        previous_room,
        previous_user.to_string(),
        target.as_str(),
        2,
    );
    tokio::pin!(pending);
    tokio::select! {
        biased;
        () = requested.notified() => {}
        _ = &mut pending => panic!("old open finished before the delayed context"),
        () = tokio::time::sleep(WAIT) => panic!("focused open did not request the reply context"),
    }
    // The account switch closes its old room token while the SDK open is still outstanding.
    let barrier = manager.close_timeline("previous", id.as_str()).await;
    let installed = manager
        .open_timeline("next", next_room, next_user.to_string())
        .await
        .expect("install next account room");
    assert!(installed.generation > barrier);
    let late = tokio::time::timeout(WAIT, &mut pending)
        .await
        .expect("late open finished");
    assert!(late.is_err_and(|e| e.to_string().contains("superseded")));
    assert!(!manager.is_open("previous", id.as_str()));
    assert!(manager.is_open("next", id.as_str()));

    let service = active_room_sync(&next).await;
    let rooms = service.room_list_service();
    rooms.set_room_subscriptions(&[&id]).await;
    let mut sync = Box::pin(rooms.sync());
    let marker_id = event_id();
    let marker = f.text_msg("fixture").event_id(&marker_id).into_raw_sync();
    sync_batch(&server, &mut sync, &id, 1, json!([marker])).await;
    tokio::time::timeout(WAIT, async {
        loop {
            if let AppEvent::TimelineUpdate {
                scope: tungstn_ipc_types::TimelineScope::Room,
                client_id,
                room_id,
                generation,
                diffs,
            } = messages.recv().await.expect("room update channel is open")
                && client_id == "next"
                && room_id == id.as_str()
                && generation == installed.generation
                && diffs.iter().any(|diff| includes_event(diff, &marker_id))
            {
                break;
            }
        }
    })
    .await
    .expect("new account worker receives its post-switch room update");
    manager.close_all_timelines().await;
    manager
        .shutdown_indexing()
        .await
        .expect("stop fixture index worker");
}

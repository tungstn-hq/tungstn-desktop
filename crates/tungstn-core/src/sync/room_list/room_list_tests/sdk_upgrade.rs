use std::sync::atomic::Ordering;

use futures_util::StreamExt;
use matrix_sdk_ui::room_list_service::ALL_ROOMS_LIST_NAME;
use serde_json::Value;
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path_regex},
};

use crate::{
    room::{CINNY_POWER_LEVEL_TAGS_EVENT_TYPE, MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE},
    space::{SPACE_BANNER_EVENT_TYPE, SpaceHandle},
    sync::{SessionInvalidationDecision, SessionInvalidationHandler, SyncService},
};

use super::*;

#[tokio::test]
async fn sdk_upgrade_projects_banner_updates_and_replaces_active_room_subscriptions() {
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
    assert!(
        !service.subscribe_to_active_room(first).await,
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
            assert!(service.subscribe_to_active_room(first).await);
        } else if round == 2 {
            assert!(service.subscribe_to_active_room(second).await);
        } else if round == 3 {
            drop(sync);
            service.room_list.stop_observing().await;
            assert!(!service.subscribe_to_active_room(first).await);
            service.room_list.observing.store(true, Ordering::Release);
            // Retain the last active room while the same SDK service restarts.
            assert!(service.subscribe_to_active_room(second).await);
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
            assert_eq!(request["conn_id"], "tungstn-main-v5");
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
        } else if round <= 2 {
            let active = if round == 1 { first } else { second };
            let subscriptions = request["room_subscriptions"]
                .as_object()
                .expect("subscriptions");
            assert_eq!(
                subscriptions.len(),
                1,
                "switching replaces the previous active room"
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

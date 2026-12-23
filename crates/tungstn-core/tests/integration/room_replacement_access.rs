use std::sync::Arc;

use matrix_sdk::{RoomState, config::SyncSettings, ruma::RoomId};
use serde_json::json;
use tempfile::tempdir;
use tungstn_core::{
    client::ClientManager,
    event_bus::{AppEvent, EventBus},
    room::{RoomJoinRule, RoomMembership},
    search::SearchIndexService,
    testing::loopback_fixture,
};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path, path_regex},
};

async fn setup_logged_in_manager() -> (
    MockServer,
    tempfile::TempDir,
    Arc<EventBus>,
    Arc<ClientManager>,
    String,
) {
    let server = MockServer::start().await;
    let endpoint = loopback_fixture::endpoint(*server.address(), false);

    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "versions": ["v1.1", "v1.12", "v1.13", "v1.15"]
        })))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/login"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "user_id": "@alice:home.example",
            "access_token": "test-access-token",
            "device_id": "TESTDEV",
            "home_server": "home.example"
        })))
        .mount(&server)
        .await;

    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/upload"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "one_time_key_counts": {}
        })))
        .mount(&server)
        .await;

    let temp = tempdir().expect("tempdir");
    let events = Arc::new(EventBus::new());
    let search = Arc::new(
        SearchIndexService::open(temp.path().join("search/search-index.sqlite3")).expect("search"),
    );
    let manager = Arc::new(
        ClientManager::new(temp.path().to_path_buf(), events.clone(), search).expect("cm"),
    );

    let login = manager
        .login_password(&endpoint, "@alice:home.example", "secret")
        .await
        .expect("login_password call");
    let client_id = match login {
        tungstn_ipc_types::LoginResult::Success { client_id } => client_id,
        other => panic!("expected login success, got {other:?}"),
    };

    (server, temp, events, manager, client_id)
}

async fn apply_sync(
    server: &MockServer,
    manager: &ClientManager,
    client_id: &str,
    body: serde_json::Value,
) {
    let _guard = Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/sync"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount_as_scoped(server)
        .await;

    let session = manager.get_client(client_id).expect("session");
    let _response = session
        .client
        .sync_once(SyncSettings::default())
        .await
        .expect("sync_once");
}

fn via_servers(request: &wiremock::Request) -> Vec<String> {
    request
        .url
        .query_pairs()
        .filter(|(key, _)| key == "via" || key == "server_name")
        .map(|(_, value)| value.into_owned())
        .collect()
}

#[tokio::test]
async fn predecessor_routing_hints_for_v12_room_id_cover_preview_knock_and_join() {
    let (server, _temp, _events, manager, client_id) = setup_logged_in_manager().await;
    let v12_successor = "!v12OpaqueRoomIdWithoutServerSuffix";

    let mut state_events = vec![
        json!({
            "type": "m.room.create",
            "state_key": "",
            "sender": "@creator:origin.example",
            "event_id": "$create_old",
            "origin_server_ts": 1000,
            "content": { "room_version": "11" }
        }),
        json!({
            "type": "m.room.tombstone",
            "state_key": "",
            "sender": "@upgrader:tombstone.example",
            "event_id": "$tomb_old",
            "origin_server_ts": 2000,
            "content": {
                "body": "Upgraded to v12",
                "replacement_room": v12_successor
            }
        }),
        json!({
            "type": "m.room.member",
            "state_key": "@left-user:left-only.example",
            "sender": "@left-user:left-only.example",
            "event_id": "$member_left",
            "origin_server_ts": 2100,
            "content": { "membership": "leave" }
        }),
    ];

    for idx in 1..=10 {
        state_events.push(json!({
            "type": "m.room.member",
            "state_key": format!("@u{idx}:m{idx}.example"),
            "sender": format!("@u{idx}:m{idx}.example"),
            "event_id": format!("$member_{idx}"),
            "origin_server_ts": 2200 + idx,
            "content": { "membership": "join" }
        }));
    }

    apply_sync(
        &server,
        &manager,
        &client_id,
        json!({
            "next_batch": "s1",
            "rooms": {
                "join": {
                    "!old:origin.example": {
                        "state": { "events": state_events },
                        "timeline": { "events": [] }
                    }
                }
            }
        }),
    )
    .await;

    let preview_mock = Mock::given(method("GET"))
        .and(path(format!(
            "/_matrix/client/v1/room_summary/{v12_successor}"
        )))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": v12_successor,
            "join_rule": "knock",
            "world_readable": false,
            "guest_can_join": false,
            "num_joined_members": 12
        })))
        .mount_as_scoped(&server)
        .await;

    let preview = manager
        .preview_room_by_address(Some(&client_id), v12_successor)
        .await
        .expect("preview v12 successor");
    assert_eq!(preview.join_rule, RoomJoinRule::Knock);

    let preview_reqs = preview_mock.received_requests().await;
    assert_eq!(preview_reqs.len(), 1);
    let preview_via = via_servers(&preview_reqs[0]);
    assert_eq!(preview_via.len(), 8);
    assert_eq!(preview_via[0], "tombstone.example");
    assert_eq!(preview_via[1], "origin.example");
    assert!(
        !preview_via
            .iter()
            .any(|server| server == "left-only.example")
    );

    let knock_mock = Mock::given(method("POST"))
        .and(path(format!("/_matrix/client/v3/knock/{v12_successor}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": v12_successor
        })))
        .mount_as_scoped(&server)
        .await;

    let knocked_id = manager
        .knock_room_by_address(Some(&client_id), v12_successor, None)
        .await
        .expect("knock v12 successor");
    assert_eq!(knocked_id, v12_successor);

    let knock_reqs = knock_mock.received_requests().await;
    assert_eq!(knock_reqs.len(), 1);
    let knock_via = via_servers(&knock_reqs[0]);
    assert_eq!(knock_via.len(), 8);
    assert_eq!(knock_via[0], "tombstone.example");
    assert_eq!(knock_via[1], "origin.example");

    let join_mock = Mock::given(method("POST"))
        .and(path(format!("/_matrix/client/v3/join/{v12_successor}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": v12_successor
        })))
        .mount_as_scoped(&server)
        .await;

    let joined_id = manager
        .join_room_by_address(Some(&client_id), v12_successor)
        .await
        .expect("join v12 successor");
    assert_eq!(joined_id, v12_successor);

    let join_reqs = join_mock.received_requests().await;
    assert_eq!(join_reqs.len(), 1);
    let join_via = via_servers(&join_reqs[0]);
    assert_eq!(join_via.len(), 8);
    assert_eq!(join_via[0], "tombstone.example");
    assert_eq!(join_via[1], "origin.example");
}

#[tokio::test]
async fn preview_preserves_local_knocked_membership_when_summary_omits_membership() {
    let (server, _temp, _events, manager, client_id) = setup_logged_in_manager().await;
    let knocked_room = "!knocked:example.org";

    apply_sync(
        &server,
        &manager,
        &client_id,
        json!({
            "next_batch": "s1",
            "rooms": {
                "knock": {
                    knocked_room: {
                        "knock_state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": { "room_version": "11" }
                                },
                                {
                                    "type": "m.room.join_rules",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": { "join_rule": "knock" }
                                }
                            ]
                        }
                    }
                }
            }
        }),
    )
    .await;

    {
        let _guard = Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v1/room_summary/{knocked_room}"
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": knocked_room,
                "join_rule": "knock",
                "world_readable": false,
                "guest_can_join": false,
                "num_joined_members": 4
            })))
            .mount_as_scoped(&server)
            .await;

        let preview = manager
            .preview_room_by_address(Some(&client_id), knocked_room)
            .await
            .expect("preview with omitted membership");
        assert_eq!(preview.membership, RoomMembership::Knocked);
        assert_eq!(preview.join_rule, RoomJoinRule::Knock);
    }

    {
        let _guard = Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v1/room_summary/{knocked_room}"
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": knocked_room,
                "join_rule": "knock",
                "membership": "leave",
                "world_readable": false,
                "guest_can_join": false,
                "num_joined_members": 4
            })))
            .mount_as_scoped(&server)
            .await;

        let preview = manager
            .preview_room_by_address(Some(&client_id), knocked_room)
            .await
            .expect("preview with explicit leave membership");
        assert_eq!(preview.membership, RoomMembership::Left);
    }
}

#[tokio::test]
async fn cancel_knock_request_emits_removal_and_preserves_joined_predecessor_room() {
    let (server, _temp, events, manager, client_id) = setup_logged_in_manager().await;
    let old_room = "!old:example.org";
    let new_room = "!new:example.org";
    let knocked_space = "!knocked-space:example.org";

    apply_sync(
        &server,
        &manager,
        &client_id,
        json!({
            "next_batch": "s1",
            "rooms": {
                "join": {
                    old_room: {
                        "state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "event_id": "$create_old",
                                    "origin_server_ts": 1000,
                                    "content": { "room_version": "10" }
                                },
                                {
                                    "type": "m.room.tombstone",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "event_id": "$tomb_old",
                                    "origin_server_ts": 2000,
                                    "content": {
                                        "body": "Replaced",
                                        "replacement_room": new_room
                                    }
                                }
                            ]
                        },
                        "timeline": { "events": [] }
                    }
                },
                "knock": {
                    new_room: {
                        "knock_state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": {
                                        "room_version": "11",
                                        "predecessor": {
                                            "room_id": old_room,
                                            "event_id": "$tomb_old"
                                        }
                                    }
                                },
                                {
                                    "type": "m.room.join_rules",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": { "join_rule": "knock" }
                                }
                            ]
                        }
                    },
                    knocked_space: {
                        "knock_state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": {
                                        "room_version": "11",
                                        "type": "m.space"
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        }),
    )
    .await;

    let mut rx = events.subscribe();

    let leave_mock = Mock::given(method("POST"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/leave$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount_as_scoped(&server)
        .await;

    manager
        .cancel_knock_request(&client_id, new_room)
        .await
        .expect("cancel knock on replacement room");

    manager
        .cancel_knock_request(&client_id, knocked_space)
        .await
        .expect("cancel knock on space");

    // Refuses to leave a room that is already Joined rather than Knocked, or cancel twice.
    assert!(
        manager
            .cancel_knock_request(&client_id, old_room)
            .await
            .is_err()
    );
    assert!(
        manager
            .cancel_knock_request(&client_id, new_room)
            .await
            .is_err()
    );

    let leave_paths: Vec<String> = leave_mock
        .received_requests()
        .await
        .into_iter()
        .map(|req| req.url.path().to_owned())
        .collect();
    assert_eq!(
        leave_paths,
        vec![
            format!("/_matrix/client/v3/rooms/{new_room}/leave"),
            format!("/_matrix/client/v3/rooms/{knocked_space}/leave"),
        ]
    );

    let session = manager.get_client(&client_id).expect("session");
    let old_state = session
        .client
        .get_room(RoomId::parse(old_room).expect("old room id").as_ref())
        .map(|room| room.state());
    let space_state = session
        .client
        .get_room(RoomId::parse(knocked_space).expect("space id").as_ref())
        .map(|room| room.state());
    assert_eq!(old_state, Some(RoomState::Joined));
    assert_eq!(space_state, Some(RoomState::Left));

    // Even before the next /sync delivers the leave, preview reports Left (not stale Knocked).
    {
        let _guard = Mock::given(method("GET"))
            .and(path(format!("/_matrix/client/v1/room_summary/{new_room}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": new_room,
                "join_rule": "knock",
                "world_readable": false,
                "guest_can_join": false,
                "num_joined_members": 4
            })))
            .mount_as_scoped(&server)
            .await;

        let preview = manager
            .preview_room_by_address(Some(&client_id), new_room)
            .await
            .expect("preview after cancel knock before sync");
        assert_eq!(preview.membership, RoomMembership::Left);
        assert_eq!(preview.join_rule, RoomJoinRule::Knock);
    }

    let mut saw_room_removed = false;
    let mut saw_space_removed = false;
    while let Ok(event) = rx.try_recv() {
        match event {
            AppEvent::RoomListEntryRemoved {
                client_id: event_client,
                room_id,
            } if event_client == client_id && room_id == new_room => {
                saw_room_removed = true;
            }
            AppEvent::SpaceListEntryRemoved {
                client_id: event_client,
                space_id,
            } if event_client == client_id && space_id == knocked_space => {
                saw_space_removed = true;
            }
            _ => {}
        }
    }
    assert!(
        saw_room_removed,
        "expected RoomListEntryRemoved for {new_room}"
    );
    assert!(
        saw_space_removed,
        "expected SpaceListEntryRemoved for {knocked_space}"
    );
}

#[tokio::test]
async fn multi_device_cancel_then_sync_leave_then_remote_reknock_clears_retraction() {
    let (server, _temp, _events, manager, client_id) = setup_logged_in_manager().await;
    let old_room = "!old-multi:example.org";
    let new_room = "!new-multi:example.org";

    apply_sync(
        &server,
        &manager,
        &client_id,
        json!({
            "next_batch": "s1",
            "rooms": {
                "join": {
                    old_room: {
                        "state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "event_id": "$create_old",
                                    "origin_server_ts": 1000,
                                    "content": { "room_version": "10" }
                                },
                                {
                                    "type": "m.room.tombstone",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "event_id": "$tomb_old",
                                    "origin_server_ts": 2000,
                                    "content": {
                                        "body": "Replaced",
                                        "replacement_room": new_room
                                    }
                                }
                            ]
                        },
                        "timeline": { "events": [] }
                    }
                },
                "knock": {
                    new_room: {
                        "knock_state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": {
                                        "room_version": "11",
                                        "predecessor": {
                                            "room_id": old_room,
                                            "event_id": "$tomb_old"
                                        }
                                    }
                                },
                                {
                                    "type": "m.room.join_rules",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": { "join_rule": "knock" }
                                }
                            ]
                        }
                    }
                }
            }
        }),
    )
    .await;

    let leave_mock = Mock::given(method("POST"))
        .and(path(format!("/_matrix/client/v3/rooms/{new_room}/leave")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount_as_scoped(&server)
        .await;

    manager
        .cancel_knock_request(&client_id, new_room)
        .await
        .expect("initial cancel knock");

    // Device A receives leave via sync, then Device B knocks again without any intervening preview.
    apply_sync(
        &server,
        &manager,
        &client_id,
        json!({
            "next_batch": "s2",
            "rooms": {
                "leave": {
                    new_room: {
                        "state": { "events": [] },
                        "timeline": { "events": [] }
                    }
                }
            }
        }),
    )
    .await;

    apply_sync(
        &server,
        &manager,
        &client_id,
        json!({
            "next_batch": "s3",
            "rooms": {
                "knock": {
                    new_room: {
                        "knock_state": {
                            "events": [
                                {
                                    "type": "m.room.create",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": {
                                        "room_version": "11",
                                        "predecessor": {
                                            "room_id": old_room,
                                            "event_id": "$tomb_old"
                                        }
                                    }
                                },
                                {
                                    "type": "m.room.join_rules",
                                    "state_key": "",
                                    "sender": "@admin:example.org",
                                    "content": { "join_rule": "knock" }
                                }
                            ]
                        }
                    }
                }
            }
        }),
    )
    .await;

    {
        let _guard = Mock::given(method("GET"))
            .and(path(format!("/_matrix/client/v1/room_summary/{new_room}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": new_room,
                "join_rule": "knock",
                "membership": "knock",
                "world_readable": false,
                "guest_can_join": false,
                "num_joined_members": 4
            })))
            .mount_as_scoped(&server)
            .await;

        let preview = manager
            .preview_room_by_address(Some(&client_id), new_room)
            .await
            .expect("preview reflects remote re-knock");
        assert_eq!(preview.membership, RoomMembership::Knocked);
    }

    manager
        .cancel_knock_request(&client_id, new_room)
        .await
        .expect("can cancel remote re-knock");
    assert_eq!(leave_mock.received_requests().await.len(), 2);
}

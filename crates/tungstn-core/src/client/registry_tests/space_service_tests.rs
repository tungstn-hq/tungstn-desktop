use super::*;

#[tokio::test]
async fn concurrent_lookup_is_lazy_and_reuses_one_instance() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    context.register_client(PRIMARY_CLIENT_ID, server.client_builder().build().await);
    let runtime = context
        .manager
        .get_runtime(PRIMARY_CLIENT_ID)
        .expect("registered client runtime");
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    assert!(runtime.initialized_space_service_for_test().await.is_none());

    let (first, second) = tokio::join!(spaces.service_for_test(), spaces.service_for_test(),);
    let first = first?;
    let second = second?;

    assert!(Arc::ptr_eq(&first, &second));
    let registered = runtime
        .initialized_space_service_for_test()
        .await
        .expect("one space service is registered");
    assert!(Arc::ptr_eq(&registered, &first));
    Ok(())
}

#[tokio::test]
async fn closing_an_uninitialized_runtime_prevents_late_startup() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    context.register_client(PRIMARY_CLIENT_ID, server.client_builder().build().await);
    let runtime = context
        .manager
        .get_runtime(PRIMARY_CLIENT_ID)
        .expect("registered client runtime");

    assert!(runtime.take_and_close_space_service().await.is_none());
    assert!(runtime.initialized_space_service_for_test().await.is_none());

    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    let Err(error) = spaces.service_for_test().await else {
        panic!("a closed runtime must reject late SpaceService initialization");
    };
    assert_eq!(
        error.to_string(),
        format!("Client runtime is closed: {PRIMARY_CLIENT_ID}")
    );
    assert!(runtime.initialized_space_service_for_test().await.is_none());
    Ok(())
}

#[tokio::test]
async fn same_id_replacement_owns_a_distinct_service() -> Result<()> {
    let context = TestContext::new()?;
    let first_server = MatrixMockServer::new().await;
    context.register_client(
        PRIMARY_CLIENT_ID,
        first_server.client_builder().build().await,
    );
    let first_runtime = context
        .manager
        .get_runtime(PRIMARY_CLIENT_ID)
        .expect("first client runtime");
    let first_spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    let first_service = first_spaces.service_for_test().await?;
    let first_rail = first_spaces.space_rail_snapshot().await?;

    let replacement_server = MatrixMockServer::new().await;
    let replacement_session = Arc::new(ClientSession::new(
        PRIMARY_CLIENT_ID.to_owned(),
        replacement_server.client_builder().build().await,
        None,
    ));
    let replaced_runtime = context
        .manager
        .replace_session_for_test(replacement_session)
        .expect("first runtime is replaced");
    assert!(Arc::ptr_eq(&replaced_runtime, &first_runtime));

    let second_runtime = context
        .manager
        .get_runtime(PRIMARY_CLIENT_ID)
        .expect("replacement client runtime");
    let second_spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    let second_service = second_spaces.service_for_test().await?;
    let second_rail = second_spaces.space_rail_snapshot().await?;
    assert_eq!(first_rail.client_id, second_rail.client_id);
    assert!(second_rail.generation > first_rail.generation);
    assert_eq!(second_rail.revision, 0);
    assert!(first_spaces.space_rail_snapshot().await.is_err());

    assert!(!Arc::ptr_eq(&first_service, &second_service));
    let first_registered = first_runtime
        .initialized_space_service_for_test()
        .await
        .expect("first service remains associated with the retired runtime");
    assert!(Arc::ptr_eq(&first_registered, &first_service));
    let registered = second_runtime
        .initialized_space_service_for_test()
        .await
        .expect("replacement service is registered");
    assert!(Arc::ptr_eq(&registered, &second_service));
    Ok(())
}

#[tokio::test]
async fn logout_closes_untouched_runtime_before_queued_lookup() -> Result<()> {
    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    context.register_client(PRIMARY_CLIENT_ID, server.client_builder().build().await);
    let runtime = context
        .manager
        .get_runtime(PRIMARY_CLIENT_ID)
        .expect("registered client runtime");
    assert!(runtime.initialized_space_service_for_test().await.is_none());
    server.mock_logout().ok().expect(1).mount().await;

    let transition = context
        .manager
        .session_transitions
        .lock(PRIMARY_CLIENT_ID)
        .await;
    let logout = context.manager.logout(PRIMARY_CLIENT_ID);
    tokio::pin!(logout);
    assert!(futures_util::poll!(&mut logout).is_pending());

    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    let lookup = spaces.service_for_test();
    tokio::pin!(lookup);
    assert!(futures_util::poll!(&mut lookup).is_pending());
    drop(transition);

    logout.await?;
    let Err(error) = lookup.await else {
        panic!("lookup queued after logout must not initialize a detached runtime");
    };
    assert_eq!(
        error.to_string(),
        format!("Client runtime is closed: {PRIMARY_CLIENT_ID}")
    );
    assert!(context.manager.get_runtime(PRIMARY_CLIENT_ID).is_none());

    let Err(error) = runtime.get_or_init_space_service().await else {
        panic!("teardown must close an untouched runtime");
    };
    assert_eq!(
        error.to_string(),
        format!("Client runtime is closed: {PRIMARY_CLIENT_ID}")
    );
    Ok(())
}

#[tokio::test]
async fn rail_reads_and_observes_one_local_projection_outside_the_discovery_lock() -> Result<()> {
    use crate::event_bus::AppEvent;
    use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
    use matrix_sdk::ruma::owned_server_name;

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let parent = room_id!("!parent:example.org");
    let child = room_id!("!child:example.org");
    for id in [parent, child] {
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(id)
                    .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
            )
            .await;
    }
    context.register_client(PRIMARY_CLIENT_ID, client.clone());
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    let mut updates = context.manager.events.subscribe();

    let transition = context
        .manager
        .session_transitions
        .lock(PRIMARY_CLIENT_ID)
        .await;
    let initial = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        spaces.space_rail_snapshot(),
    )
    .await
    .expect("local snapshot must bypass the account transition lock")?;
    assert_eq!(initial.revision, 0);
    assert_eq!(initial.groups.len(), 2);
    assert!(initial.groups.iter().all(|g| g.children.is_empty()));
    assert!(initial.provisional_parents.is_empty());
    drop(transition);

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(parent).add_state_event(
                events
                    .event(SpaceChildEventContent::new(vec![owned_server_name!(
                        "example.org"
                    )]))
                    .state_key(child.as_str()),
            ),
        )
        .await;
    let update = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let AppEvent::SpaceRailUpdated(snapshot) =
                updates.recv().await.expect("runtime event bus open")
            {
                break snapshot;
            }
        }
    })
    .await
    .expect("rail observer must emit an ordered update");
    assert_eq!(update.client_id, PRIMARY_CLIENT_ID);
    assert_eq!(update.generation, initial.generation);
    assert_eq!(update.revision, 1);
    assert_eq!(update.groups.len(), 1);
    assert_eq!(update.groups[0].parent.space_id, parent.as_str());
    assert_eq!(update.groups[0].children[0].space_id, child.as_str());
    assert_eq!(
        context.manager.space_rail_snapshots().await,
        vec![update.clone()]
    );
    assert_eq!(spaces.space_rail_snapshot().await?, update);

    // These HTTP actions update local membership before any subsequent sync.
    server
        .mock_room_leave()
        .ok(parent)
        .mock_once()
        .mount()
        .await;
    client
        .get_room(parent)
        .expect("joined parent")
        .leave()
        .await?;
    let next_groups = async {
        loop {
            if let AppEvent::SpaceRailUpdated(snapshot) = updates.recv().await.expect("rail event")
                && snapshot.groups.len() == 1
                && snapshot.groups[0].parent.space_id == child.as_str()
            {
                break;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), next_groups)
        .await
        .expect("local leave updates the rail before sync");
    assert!(
        spaces
            .space_room_filters()
            .await?
            .iter()
            .all(|row| row.space_id != parent.as_str())
    );
    server.mock_room_join(parent).ok().mock_once().mount().await;
    client.join_room_by_id(parent).await?;
    let rejoined = async {
        loop {
            if let AppEvent::SpaceRailUpdated(snapshot) = updates.recv().await.expect("rail event")
                && snapshot.groups == update.groups
            {
                break;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), rejoined)
        .await
        .expect("local rejoin restores cached children before sync");
    assert!(spaces.space_room_filters().await?.iter().any(|row|
        row.space_id == parent.as_str() && row.room_ids.contains(&child.to_string())));

    let runtime = context
        .manager
        .get_runtime(PRIMARY_CLIENT_ID)
        .expect("registered runtime");
    assert!(
        runtime.take_and_close_space_service().await.is_none(),
        "rail reads release the SDK filter service"
    );
    server.sync_room(&client, LeftRoomBuilder::new(child)).await;
    assert!(updates.try_recv().is_err());
    assert!(spaces.space_rail_snapshot().await.is_err());
    Ok(())
}

#[tokio::test]
async fn rail_persists_and_restores_dragged_roots_from_sqlite() -> Result<()> {
    use matrix_sdk::ruma::{RoomVersionId, events::RoomAccountDataEventType, room_id};
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    let server = MatrixMockServer::new().await;
    let store = tempfile::tempdir()?;
    let a = room_id!("!a:example.org");
    let b = room_id!("!b:example.org");
    let reversed = vec![b.to_string(), a.to_string()];
    let dragged = vec![a.to_string(), b.to_string()];
    let order = |snapshot: tungstn_ipc_types::SpaceRailSnapshot| {
        snapshot
            .groups
            .into_iter()
            .map(|g| g.parent.space_id)
            .collect::<Vec<_>>()
    };
    let generation = {
        let context = TestContext::new()?;
        let client = server
            .client_builder()
            .on_builder(|builder| builder.sqlite_store(store.path(), None))
            .build()
            .await;
        let user = client.user_id().expect("signed in");
        let events = EventFactory::new().sender(user);
        for space in [a, b] {
            server
                .sync_room(
                    &client,
                    JoinedRoomBuilder::new(space)
                        .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
                )
                .await;
        }
        context.register_client(PRIMARY_CLIENT_ID, client);
        let spaces = context
            .manager
            .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
            .spaces();
        let initial = spaces.space_rail_snapshot().await?;
        let generation = initial.generation;
        let _put = server
            .mock_set_room_account_data(RoomAccountDataEventType::SpaceOrder)
            .ok()
            .expect(2)
            .mount_as_scoped()
            .await;
        spaces
            .reorder_space_rail(dragged.clone(), Some(generation))
            .await
            .expect("the current runtime can reorder both joined roots");
        assert_eq!(order(spaces.space_rail_snapshot().await?), dragged);
        generation
    };
    // A new client and service open the same SQLite store, with no sync.
    let context = TestContext::new()?;
    let reopened = server
        .client_builder()
        .on_builder(|builder| builder.sqlite_store(store.path(), None))
        .build()
        .await;
    context.register_client(PRIMARY_CLIENT_ID, reopened);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();
    assert_eq!(order(spaces.space_rail_snapshot().await?), dragged);
    assert!(
        spaces
            .reorder_space_rail(reversed, Some(generation))
            .await
            .is_err()
    );
    assert_eq!(order(spaces.space_rail_snapshot().await?), dragged);
    Ok(())
}

#[tokio::test]
async fn slow_branch_pagination_does_not_block_other_spaces_or_rail_reads() -> Result<()> {
    use std::time::Duration;

    use serde_json::json;
    use tokio::sync::Notify;
    use wiremock::{
        Mock, Respond, ResponseTemplate,
        matchers::{method, path_regex},
    };

    struct NotifyingResponder {
        arrived: Arc<Notify>,
        template: ResponseTemplate,
    }

    impl Respond for NotifyingResponder {
        fn respond(&self, _request: &wiremock::Request) -> ResponseTemplate {
            self.arrived.notify_one();
            self.template.clone()
        }
    }

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let slow_space = room_id!("!slow-space:example.org");
    let fast_space = room_id!("!fast-space:example.org");
    let fast_child = room_id!("!fast-child:example.org");
    let slow_child = room_id!("!slow-child:example.org");

    for id in [slow_space, fast_space] {
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(id)
                    .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
            )
            .await;
    }

    let slow_started = Arc::new(Notify::new());
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*slow-space.*/hierarchy$",
        ))
        .respond_with(NotifyingResponder {
            arrived: slow_started.clone(),
            template: ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(300))
                .set_body_json(json!({
                    "rooms": [
                        {
                            "room_id": slow_space,
                            "num_joined_members": 1,
                            "world_readable": false,
                            "guest_can_join": false,
                            "children_state": []
                        },
                        {
                            "room_id": slow_child,
                            "name": "Slow Child",
                            "num_joined_members": 2,
                            "world_readable": false,
                            "guest_can_join": false,
                            "children_state": []
                        }
                    ]
                })),
        })
        .mount(&server)
        .await;

    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*fast-space.*/hierarchy$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "rooms": [
                {
                    "room_id": fast_space,
                    "num_joined_members": 1,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                },
                {
                    "room_id": fast_child,
                    "name": "Fast Child",
                    "num_joined_members": 3,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                }
            ]
        })))
        .mount(&server)
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    let slow_handle = spaces.clone();
    let slow_task =
        tokio::spawn(async move { slow_handle.open_space_branch(slow_space.as_str()).await });

    tokio::time::timeout(Duration::from_secs(5), slow_started.notified())
        .await
        .expect("slow hierarchy request should start");

    // While `!slow-space` is actively awaiting its HTTP /hierarchy response,
    // other spaces, snapshots, and rail reads must proceed without blocking.
    let fast_snapshot = tokio::time::timeout(
        Duration::from_secs(2),
        spaces.open_space_branch(fast_space.as_str()),
    )
    .await
    .expect("opening a different space must not wait on another space's pagination")?;
    assert_eq!(fast_snapshot.rooms.len(), 1);
    assert_eq!(fast_snapshot.rooms[0].room_id, fast_child.as_str());

    let fast_reread = tokio::time::timeout(
        Duration::from_secs(2),
        spaces.space_branch_snapshot(fast_space.as_str()),
    )
    .await
    .expect("reading branch snapshot must not block on another space's pagination")?;
    assert_eq!(fast_reread.rooms.len(), 1);

    let rail = tokio::time::timeout(Duration::from_secs(2), spaces.space_rail_snapshot())
        .await
        .expect("reading space rail must not block on branch pagination")?;
    assert_eq!(rail.groups.len(), 2);

    let slow_snapshot = tokio::time::timeout(Duration::from_secs(5), slow_task)
        .await
        .expect("slow branch task should complete")
        .expect("slow branch task should not panic")?;
    assert_eq!(slow_snapshot.rooms.len(), 1);
    assert_eq!(slow_snapshot.rooms[0].room_id, slow_child.as_str());
    Ok(())
}

#[tokio::test]
async fn closing_space_branch_cancels_in_flight_pagination_immediately() -> Result<()> {
    use std::time::Duration;

    use serde_json::json;
    use tokio::sync::Notify;
    use wiremock::{
        Mock, Respond, ResponseTemplate,
        matchers::{method, path_regex},
    };

    struct NotifyingResponder {
        arrived: Arc<Notify>,
        template: ResponseTemplate,
    }

    impl Respond for NotifyingResponder {
        fn respond(&self, _request: &wiremock::Request) -> ResponseTemplate {
            self.arrived.notify_one();
            self.template.clone()
        }
    }

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let stalled_space = room_id!("!stalled-space:example.org");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(stalled_space)
                .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
        )
        .await;

    let request_started = Arc::new(Notify::new());
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*stalled-space.*/hierarchy$",
        ))
        .respond_with(NotifyingResponder {
            arrived: request_started.clone(),
            template: ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(30))
                .set_body_json(json!({ "rooms": [] })),
        })
        .mount(&server)
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    let open_handle = spaces.clone();
    let open_task =
        tokio::spawn(async move { open_handle.open_space_branch(stalled_space.as_str()).await });

    tokio::time::timeout(Duration::from_secs(5), request_started.notified())
        .await
        .expect("stalled hierarchy request should start");

    tokio::time::timeout(
        Duration::from_secs(2),
        spaces.close_space_branch(stalled_space.as_str()),
    )
    .await
    .expect("closing a branch must not block on its in-flight pagination")?;

    let err = tokio::time::timeout(Duration::from_secs(2), open_task)
        .await
        .expect("closing a branch must cancel its in-flight pagination immediately")
        .expect("open task should not panic")
        .expect_err("closed branch must return an error");
    assert!(
        err.to_string().contains("Space branch is not open"),
        "unexpected error: {err}"
    );
    Ok(())
}

#[tokio::test]
async fn open_space_branch_probes_and_caches_member_count_for_freshly_joined_space() -> Result<()> {
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let space_id = room_id!("!fresh-branch:example.org");
    let child_id = room_id!("!child-room:example.org");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id)
                .set_joined_members_count(1)
                .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
        )
        .await;

    let room = client.get_room(space_id).expect("synced space");
    assert!(!room.are_members_synced());
    assert_eq!(room.joined_members_count(), 1);

    let _hierarchy_mock = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*fresh-branch.*/hierarchy$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "rooms": [
                {
                    "room_id": space_id,
                    "num_joined_members": 61,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                },
                {
                    "room_id": child_id,
                    "name": "General",
                    "num_joined_members": 12,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                }
            ]
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    let _summary_mock = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": space_id,
            "num_joined_members": 61,
            "world_readable": false,
            "guest_can_join": false,
            "join_rule": "public",
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    let _joined_members_mock = Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/joined_members$"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount_as_scoped(&server)
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    let opened = spaces.open_space_branch(space_id.as_str()).await?;
    assert_eq!(opened.space.num_joined_members, 61);
    assert_eq!(opened.rooms.len(), 1);
    assert_eq!(opened.rooms[0].num_joined_members, 12);

    // Subsequent snapshot and reopen must hit zero additional HTTP endpoints.
    let reread = spaces.space_branch_snapshot(space_id.as_str()).await?;
    assert_eq!(reread.space.num_joined_members, 61);

    let reopened = spaces.open_space_branch(space_id.as_str()).await?;
    assert_eq!(reopened.space.num_joined_members, 61);
    Ok(())
}

#[tokio::test]
async fn open_space_branch_falls_back_to_joined_members_and_reset_refreshes_cache() -> Result<()> {
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let space_id = room_id!("!fallback-branch:example.org");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id)
                .set_joined_members_count(1)
                .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
        )
        .await;

    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*fallback-branch.*/hierarchy$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "rooms": [
                {
                    "room_id": space_id,
                    "num_joined_members": 5,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                }
            ]
        })))
        .mount(&server)
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    {
        let _summary_404 = Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
            ))
            .respond_with(ResponseTemplate::new(404))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let _joined_members = Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/.*/joined_members$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "joined": {
                    "@a:example.org": {},
                    "@b:example.org": {},
                    "@c:example.org": {},
                    "@d:example.org": {},
                    "@e:example.org": {},
                }
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let opened = spaces.open_space_branch(space_id.as_str()).await?;
        assert_eq!(opened.space.num_joined_members, 5);

        // Snapshot makes zero additional HTTP calls.
        let snapshot = spaces.space_branch_snapshot(space_id.as_str()).await?;
        assert_eq!(snapshot.space.num_joined_members, 5);
    }

    // reset_space_branch clears the cached member count and re-probes.
    let _summary_refreshed = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": space_id,
            "num_joined_members": 9,
            "world_readable": false,
            "guest_can_join": false,
            "join_rule": "public",
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    let reset = spaces.reset_space_branch(space_id.as_str()).await?;
    assert_eq!(reset.space.num_joined_members, 9);
    Ok(())
}

#[tokio::test]
async fn open_space_branch_caches_genuine_single_member_space_without_reprobing() -> Result<()> {
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let space_id = room_id!("!personal-space:example.org");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id)
                .set_joined_members_count(1)
                .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
        )
        .await;

    let _hierarchy = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*personal-space.*/hierarchy$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "rooms": [
                {
                    "room_id": space_id,
                    "num_joined_members": 1,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                }
            ]
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    let _summary = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": space_id,
            "num_joined_members": 1,
            "world_readable": false,
            "guest_can_join": false,
            "join_rule": "invite",
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    assert_eq!(
        spaces
            .open_space_branch(space_id.as_str())
            .await?
            .space
            .num_joined_members,
        1
    );
    assert_eq!(
        spaces
            .open_space_branch(space_id.as_str())
            .await?
            .space
            .num_joined_members,
        1
    );
    assert_eq!(
        spaces
            .space_branch_snapshot(space_id.as_str())
            .await?
            .space
            .num_joined_members,
        1
    );
    Ok(())
}

#[tokio::test]
async fn synced_sqlite_members_authority_applies_to_branch_and_settings_with_zero_probe_calls()
-> Result<()> {
    use matrix_sdk::{RoomMemberships, ruma::OwnedUserId};
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let store = tempfile::tempdir()?;
    let client = server
        .client_builder()
        .on_builder(|builder| builder.sqlite_store(store.path(), None))
        .build()
        .await;
    let user = client.user_id().expect("mock user");
    let events = EventFactory::new().sender(user);
    let space_id = room_id!("!synced-branch:example.org");
    let child_id = room_id!("!synced-child:example.org");

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id)
                .set_joined_members_count(1)
                .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(child_id).set_joined_members_count(1),
        )
        .await;

    // Sync 8 joined members into SQLite for the parent space and 4 for the joined child room.
    let space_members = (0..8)
        .map(|idx| {
            let member_id =
                OwnedUserId::try_from(format!("@space-member{idx}:example.org")).expect("user id");
            EventFactory::new()
                .room(space_id)
                .sender(&member_id)
                .member(&member_id)
                .into_raw()
        })
        .collect();
    {
        let _mock = server
            .mock_get_members()
            .ok(space_members)
            .mock_once()
            .mount_as_scoped()
            .await;
        let room = client.get_room(space_id).expect("synced space");
        assert_eq!(room.members(RoomMemberships::JOIN).await?.len(), 8);
        assert!(room.are_members_synced());
        assert_eq!(room.joined_members_count(), 1);
    }

    let child_members = (0..4)
        .map(|idx| {
            let member_id =
                OwnedUserId::try_from(format!("@child-member{idx}:example.org")).expect("user id");
            EventFactory::new()
                .room(child_id)
                .sender(&member_id)
                .member(&member_id)
                .into_raw()
        })
        .collect();
    {
        let _mock = server
            .mock_get_members()
            .ok(child_members)
            .mock_once()
            .mount_as_scoped()
            .await;
        let child_room = client.get_room(child_id).expect("synced child");
        assert_eq!(child_room.members(RoomMemberships::JOIN).await?.len(), 4);
        assert!(child_room.are_members_synced());
        assert_eq!(child_room.joined_members_count(), 1);
    }

    let _hierarchy = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*synced-branch.*/hierarchy$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "rooms": [
                {
                    "room_id": space_id,
                    "num_joined_members": 1,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                },
                {
                    "room_id": child_id,
                    "name": "Synced Child",
                    "num_joined_members": 1,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                }
            ]
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    // Neither /room_summary nor /joined_members may be called once members are synced in SQLite.
    let _summary_forbidden = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
        ))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount_as_scoped(&server)
        .await;
    let _joined_members_forbidden = Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/joined_members$"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount_as_scoped(&server)
        .await;

    let settings_room = client.get_room(space_id).expect("synced space");
    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    let opened = spaces.open_space_branch(space_id.as_str()).await?;
    assert_eq!(opened.space.num_joined_members, 8);
    assert_eq!(opened.rooms.len(), 1);
    assert_eq!(opened.rooms[0].num_joined_members, 4);

    let snapshot = spaces.space_branch_snapshot(space_id.as_str()).await?;
    assert_eq!(snapshot.space.num_joined_members, 8);
    assert_eq!(snapshot.rooms[0].num_joined_members, 4);

    let settings = crate::space::SpaceHandle::from_matrix_room(PRIMARY_CLIENT_ID, settings_room)
        .settings_state()
        .await;
    assert_eq!(settings.member_count, 8);
    Ok(())
}

#[tokio::test]
async fn cached_member_count_clears_on_sdk_change_and_probes_when_lazy_state_has_multiple_members()
-> Result<()> {
    use matrix_sdk::ruma::{OwnedUserId, RoomVersionId, room_id};
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let store = tempfile::tempdir()?;
    let client = server
        .client_builder()
        .on_builder(|builder| builder.sqlite_store(store.path(), None))
        .build()
        .await;
    let user = client.user_id().expect("mock user").to_owned();
    let creator = OwnedUserId::try_from("@creator:example.org").expect("creator id");
    let events = EventFactory::new().sender(&user);
    let space_id = room_id!("!transition-space:example.org");

    // 1) Initial sync has joined_members_count == 0, !are_members_synced(), and 2 lazy-loaded
    //    m.room.member events (creator + self) in state_store.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(space_id)
                .set_joined_members_count(0)
                .add_state_event(
                    events
                        .create(&creator, RoomVersionId::V11)
                        .with_space_type(),
                )
                .add_state_event(EventFactory::new().sender(&creator).member(&creator))
                .add_state_event(EventFactory::new().sender(&user).member(&user)),
        )
        .await;

    let _hierarchy = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v1/rooms/.*transition-space.*/hierarchy$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "rooms": [
                {
                    "room_id": space_id,
                    "num_joined_members": 61,
                    "world_readable": false,
                    "guest_can_join": false,
                    "children_state": []
                }
            ]
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    // Three probes expected across the transitions below:
    //   1. open_space_branch at sdk_count == 0 (despite 2 lazy-loaded member events)
    //   2. open_space_branch after 0 -> 1 sync transition
    //   3. settings_state at sdk_count == 1 (despite 2 lazy-loaded member events)
    let _summary = Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "room_id": space_id,
            "num_joined_members": 61,
            "world_readable": false,
            "guest_can_join": false,
            "join_rule": "public"
        })))
        .expect(3)
        .mount_as_scoped(&server)
        .await;

    let sync_client = client.clone();
    let settings_room = client.get_room(space_id).expect("space room");
    context.register_client(PRIMARY_CLIENT_ID, client);
    let spaces = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?
        .spaces();

    // Probe #1: sdk_count == 0 with 2 lazy-loaded members still probes and gets 61.
    let opened = spaces.open_space_branch(space_id.as_str()).await?;
    assert_eq!(opened.space.num_joined_members, 61);

    // 2) Sync delivers 0 -> 1: reopening must clear stale (61, 0) cache and re-probe (Probe #2).
    server
        .sync_room(
            &sync_client,
            JoinedRoomBuilder::new(space_id).set_joined_members_count(1),
        )
        .await;
    let reopened = spaces.open_space_branch(space_id.as_str()).await?;
    assert_eq!(reopened.space.num_joined_members, 61);

    // Probe #3: settings_state at sdk_count == 1 with 2 lazy-loaded members also probes and gets 61.
    let settings = crate::space::SpaceHandle::from_matrix_room(PRIMARY_CLIENT_ID, settings_room)
        .settings_state()
        .await;
    assert_eq!(settings.member_count, 61);

    // 3) Sync delivers 1 -> 5 (invalidating (61, 1)), then drops 5 -> 1:
    //    snapshot must NOT resurrect 61 (returns local floor 2 because 2 lazy members are stored).
    server
        .sync_room(
            &sync_client,
            JoinedRoomBuilder::new(space_id).set_joined_members_count(5),
        )
        .await;
    let at_five = spaces.space_branch_snapshot(space_id.as_str()).await?;
    assert_eq!(at_five.space.num_joined_members, 5);

    server
        .sync_room(
            &sync_client,
            JoinedRoomBuilder::new(space_id).set_joined_members_count(1),
        )
        .await;
    let back_to_one = spaces.space_branch_snapshot(space_id.as_str()).await?;
    assert_eq!(back_to_one.space.num_joined_members, 2);
    Ok(())
}

#[tokio::test]
async fn joined_ancestor_spaces_orders_closest_first_handles_cycles_and_excludes_vaults()
-> Result<()> {
    use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
    use matrix_sdk::ruma::owned_server_name;

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user").to_owned();
    let events = EventFactory::new().sender(&user);

    let root = room_id!("!root:example.org");
    let sub = room_id!("!sub:example.org");
    let vault_space = room_id!("!vault-space:example.org");
    let child_room = room_id!("!child-room:example.org");

    let child_event = |target: &matrix_sdk::ruma::RoomId| {
        events
            .event(SpaceChildEventContent::new(vec![owned_server_name!(
                "example.org"
            )]))
            .state_key(target.as_str())
    };

    // root -> sub -> child_room, plus cycle sub -> root, plus vault_space -> child_room.
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(root)
                .add_state_event(events.create(&user, RoomVersionId::V11).with_space_type())
                .add_state_event(child_event(sub)),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(sub)
                .add_state_event(events.create(&user, RoomVersionId::V11).with_space_type())
                .add_state_event(child_event(child_room))
                .add_state_event(child_event(root)),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(vault_space)
                .add_state_event(events.create(&user, RoomVersionId::V11).with_space_type())
                .add_state_event(child_event(child_room)),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(child_room)
                .add_state_event(events.create(&user, RoomVersionId::V11)),
        )
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let session = context
        .manager
        .get_client(PRIMARY_CLIENT_ID)
        .expect("primary client");
    assert!(session.add_hidden_vault_room(vault_space.to_owned()));

    let auth = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?;
    let ancestors = auth
        .joined_ancestor_spaces_for_room(child_room.as_str())
        .await?;
    let ancestor_ids: Vec<String> = ancestors.into_iter().map(|s| s.room_id()).collect();

    assert_eq!(
        ancestor_ids,
        vec![sub.to_string(), root.to_string()],
        "closest ancestor (sub) must come before root, cycle ignored, vault excluded"
    );

    // Asking for `sub`'s ancestors must never include `sub` itself.
    let sub_ancestors: Vec<String> = auth
        .joined_ancestor_spaces_for_room(sub.as_str())
        .await?
        .into_iter()
        .map(|s| s.room_id())
        .collect();
    assert_eq!(sub_ancestors, vec![root.to_string()]);
    Ok(())
}

#[tokio::test]
async fn direct_room_requires_reciprocal_space_parent_and_deep_chains_cap_at_16() -> Result<()> {
    use matrix_sdk::ruma::events::space::child::SpaceChildEventContent;
    use matrix_sdk::ruma::events::space::parent::SpaceParentEventContent;
    use matrix_sdk::ruma::{OwnedRoomId, owned_server_name};

    let context = TestContext::new()?;
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user = client.user_id().expect("mock user").to_owned();
    let events = EventFactory::new().sender(&user);

    let dm_unendorsed = room_id!("!dm-unendorsed:example.org");
    let dm_endorsed = room_id!("!dm-endorsed:example.org");
    let attacker_space = room_id!("!attacker-space:example.org");
    let legit_space = room_id!("!legit-space:example.org");

    let child_event = |target: &matrix_sdk::ruma::RoomId| {
        events
            .event(SpaceChildEventContent::new(vec![owned_server_name!(
                "example.org"
            )]))
            .state_key(target.as_str())
    };
    let parent_event = |parent: &matrix_sdk::ruma::RoomId| {
        events
            .event(SpaceParentEventContent::new(vec![owned_server_name!(
                "example.org"
            )]))
            .state_key(parent.as_str())
    };

    // Mark both rooms as direct chats in `m.direct` global account data.
    let direct_event = serde_json::from_value::<
        matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnyGlobalAccountDataEvent>,
    >(serde_json::json!({
        "type": "m.direct",
        "content": {
            "@bob:example.org": [dm_unendorsed.as_str(), dm_endorsed.as_str()]
        }
    }))
    .expect("valid m.direct global account data event");
    server
        .mock_sync()
        .ok_and_run(&client, move |builder| {
            builder.add_global_account_data(direct_event);
        })
        .await;

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(attacker_space)
                .add_state_event(events.create(&user, RoomVersionId::V11).with_space_type())
                .add_state_event(child_event(dm_unendorsed))
                .add_state_event(child_event(dm_endorsed)),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(legit_space)
                .add_state_event(events.create(&user, RoomVersionId::V11).with_space_type())
                .add_state_event(child_event(dm_endorsed)),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(dm_unendorsed)
                .add_state_event(events.create(&user, RoomVersionId::V11)),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(dm_endorsed)
                .add_state_event(events.create(&user, RoomVersionId::V11))
                .add_state_event(parent_event(legit_space)),
        )
        .await;

    // Deep chain: s0 -> s1 -> ... -> s19 -> leaf (20 ancestors, must cap at 16 closest-first).
    let leaf = room_id!("!deep-leaf:example.org");
    let chain: Vec<OwnedRoomId> = (0..20)
        .map(|i| OwnedRoomId::try_from(format!("!deep-s{i}:example.org")).expect("valid space id"))
        .collect();
    for (idx, space_id) in chain.iter().enumerate() {
        let target: &matrix_sdk::ruma::RoomId = if idx + 1 < chain.len() {
            chain[idx + 1].as_ref()
        } else {
            leaf
        };
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .add_state_event(events.create(&user, RoomVersionId::V11).with_space_type())
                    .add_state_event(child_event(target)),
            )
            .await;
    }
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(leaf).add_state_event(events.create(&user, RoomVersionId::V11)),
        )
        .await;

    context.register_client(PRIMARY_CLIENT_ID, client);
    let auth = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?;

    // Unilateral m.space.child pointing at a DM without m.space.parent must yield nothing.
    assert!(
        auth.joined_ancestor_spaces_for_room(dm_unendorsed.as_str())
            .await?
            .is_empty(),
        "malicious space with unilateral m.space.child must not inject into a DM"
    );

    // DM with reciprocal m.space.parent allows ONLY the endorsed space.
    let endorsed_ids: Vec<String> = auth
        .joined_ancestor_spaces_for_room(dm_endorsed.as_str())
        .await?
        .into_iter()
        .map(|s| s.room_id())
        .collect();
    assert_eq!(endorsed_ids, vec![legit_space.to_string()]);

    // Deep chain of 20 ancestors is capped at 16, ordered closest-first (s19..=s4).
    let deep_ids: Vec<String> = auth
        .joined_ancestor_spaces_for_room(leaf.as_str())
        .await?
        .into_iter()
        .map(|s| s.room_id())
        .collect();
    let expected: Vec<String> = (4..20)
        .rev()
        .map(|i| format!("!deep-s{i}:example.org"))
        .collect();
    assert_eq!(deep_ids, expected);

    Ok(())
}

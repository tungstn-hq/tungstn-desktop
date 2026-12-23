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

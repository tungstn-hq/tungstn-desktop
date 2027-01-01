use std::{collections::BTreeSet, sync::Arc};

use matrix_sdk::{
    Client, RoomState,
    ruma::{RoomVersionId, room_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{
    InvitedRoomBuilder, JoinedRoomBuilder, KnockedRoomBuilder, LeftRoomBuilder,
    event_factory::EventFactory,
};
use uuid::Uuid;

use super::resolve_client_id;
use crate::{
    client::{ClientManager, ClientSession},
    error::Result,
    event_bus::EventBus,
    search::SearchIndexService,
};

const PRIMARY_CLIENT_ID: &str = "primary";
const SECONDARY_CLIENT_ID: &str = "secondary";

#[path = "registry_tests/space_service_tests.rs"]
mod space_service_tests;

struct TestContext {
    manager: Arc<ClientManager>,
    data_dir: std::path::PathBuf,
}

impl TestContext {
    fn new() -> Result<Self> {
        let data_dir =
            std::env::temp_dir().join(format!("tungstn-room-lookup-tests-{}", Uuid::new_v4()));
        let search = Arc::new(SearchIndexService::open(
            data_dir.join("search").join("search-index.sqlite3"),
        )?);
        let manager = ClientManager::new(data_dir.clone(), Arc::new(EventBus::new()), search)?;

        Ok(Self {
            manager: Arc::new(manager),
            data_dir,
        })
    }

    fn register_client(&self, client_id: &str, client: Client) {
        assert!(
            self.manager
                .try_insert_session(Arc::new(ClientSession::new(
                    client_id.to_owned(),
                    client,
                    None,
                )))
                .is_some(),
            "test client runtime should be vacant"
        );
    }
}

impl Drop for TestContext {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

async fn client_with_room_state_fixture() -> Client {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let user_id = client
        .user_id()
        .expect("mock client should have a user ID")
        .to_owned();
    let events = EventFactory::new().sender(&user_id);

    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!joined:example.org")),
        )
        .await;
    server
        .sync_room(
            &client,
            InvitedRoomBuilder::new(room_id!("!invited:example.org")),
        )
        .await;
    server
        .sync_room(&client, LeftRoomBuilder::new(room_id!("!left:example.org")))
        .await;
    server
        .sync_room(
            &client,
            KnockedRoomBuilder::new(room_id!("!knocked:example.org")),
        )
        .await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!joined-space:example.org"))
                .add_state_event(events.create(&user_id, RoomVersionId::V1).with_space_type()),
        )
        .await;
    server
        .sync_room(
            &client,
            LeftRoomBuilder::new(room_id!("!left-space:example.org")).add_state_bulk([events
                .create(&user_id, RoomVersionId::V1)
                .with_space_type()
                .into()]),
        )
        .await;

    client
}

async fn client_with_left_room(room_id: &matrix_sdk::ruma::RoomId) -> Client {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    server
        .sync_room(&client, LeftRoomBuilder::new(room_id))
        .await;
    client
}

#[test]
fn resolve_client_id_prefers_requested_id() {
    let available = ["first", "second"];
    assert_eq!(
        resolve_client_id(Some("second"), available.into_iter()).expect("requested client"),
        "second"
    );
}

#[test]
fn resolve_client_id_falls_back_to_first_available() {
    let available = ["first", "second"];
    assert_eq!(
        resolve_client_id(None, available.into_iter()).expect("fallback client"),
        "first"
    );
}

#[test]
fn resolve_client_id_errors_when_no_clients_exist() {
    let error = resolve_client_id(None, std::iter::empty()).expect_err("missing client");
    assert!(error.to_string().contains("No logged-in client"));
}

#[tokio::test]
async fn visible_room_resolution_is_joined_or_invited_non_space_and_client_scoped() -> Result<()> {
    let context = TestContext::new()?;
    context.register_client(PRIMARY_CLIENT_ID, client_with_room_state_fixture().await);
    context.register_client(
        SECONDARY_CLIENT_ID,
        client_with_left_room(room_id!("!joined:example.org")).await,
    );

    let primary = context
        .manager
        .get_client(PRIMARY_CLIENT_ID)
        .expect("primary client should be registered");
    for room_id in [
        room_id!("!joined:example.org"),
        room_id!("!invited:example.org"),
    ] {
        assert!(
            primary.visible_non_space_room(room_id).is_some(),
            "{room_id}"
        );
    }
    for room_id in [
        room_id!("!left:example.org"),
        room_id!("!knocked:example.org"),
        room_id!("!joined-space:example.org"),
        room_id!("!left-space:example.org"),
        room_id!("!unknown:example.org"),
    ] {
        assert!(
            primary.visible_non_space_room(room_id).is_none(),
            "{room_id}"
        );
    }

    let secondary = context
        .manager
        .get_client(SECONDARY_CLIENT_ID)
        .expect("secondary client should be registered");
    assert!(
        secondary
            .visible_non_space_room(room_id!("!joined:example.org"))
            .is_none()
    );
    assert!(
        secondary
            .known_room(room_id!("!joined:example.org"))
            .is_some()
    );

    let primary_rooms = context
        .manager
        .rooms_for_client(PRIMARY_CLIENT_ID)?
        .into_iter()
        .map(|room| room.room_id())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        primary_rooms,
        BTreeSet::from([
            "!invited:example.org".to_owned(),
            "!joined:example.org".to_owned(),
        ])
    );

    Ok(())
}

#[tokio::test]
async fn matrix_room_lookup_knows_all_synced_states_and_space_kind() {
    let session = ClientSession::new(
        PRIMARY_CLIENT_ID.to_owned(),
        client_with_room_state_fixture().await,
        None,
    );

    for (room_id, state, is_space, is_visible_non_space) in [
        (
            room_id!("!joined:example.org"),
            RoomState::Joined,
            false,
            true,
        ),
        (
            room_id!("!invited:example.org"),
            RoomState::Invited,
            false,
            true,
        ),
        (room_id!("!left:example.org"), RoomState::Left, false, false),
        (
            room_id!("!knocked:example.org"),
            RoomState::Knocked,
            false,
            false,
        ),
        (
            room_id!("!joined-space:example.org"),
            RoomState::Joined,
            true,
            false,
        ),
        (
            room_id!("!left-space:example.org"),
            RoomState::Left,
            true,
            false,
        ),
    ] {
        let room = session
            .known_room(room_id)
            .expect("synced room should remain SDK-known");
        assert_eq!(room.state(), state, "{room_id}");
        assert_eq!(room.is_space(), is_space, "{room_id}");
        assert_eq!(
            session.visible_non_space_room(room_id).is_some(),
            is_visible_non_space,
            "{room_id}"
        );
    }

    assert!(
        session
            .known_room(room_id!("!unknown:example.org"))
            .is_none()
    );
    assert!(
        session
            .visible_non_space_room(room_id!("!unknown:example.org"))
            .is_none()
    );
}

#[tokio::test]
async fn hidden_vault_rooms_are_excluded_from_visible_room_resolution_but_remain_known()
-> Result<()> {
    let context = TestContext::new()?;
    context.register_client(PRIMARY_CLIENT_ID, client_with_room_state_fixture().await);

    let primary = context
        .manager
        .get_client(PRIMARY_CLIENT_ID)
        .expect("primary client should be registered");
    let vault_id = room_id!("!joined:example.org");

    assert!(primary.visible_non_space_room(vault_id).is_some());
    assert!(primary.add_hidden_vault_room(vault_id.to_owned()));
    assert!(primary.is_hidden_vault_room(vault_id));

    assert!(primary.visible_non_space_room(vault_id).is_none());
    assert!(primary.known_room(vault_id).is_some());

    let visible_ids = super::visible_rooms(&primary)
        .into_iter()
        .map(|room| room.room_id().to_string())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        visible_ids,
        BTreeSet::from([
            "!invited:example.org".to_owned(),
            "!joined-space:example.org".to_owned(),
        ])
    );

    let client_rooms = context
        .manager
        .rooms_for_client(PRIMARY_CLIENT_ID)?
        .into_iter()
        .map(|room| room.room_id())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        client_rooms,
        BTreeSet::from(["!invited:example.org".to_owned()])
    );

    Ok(())
}

#[tokio::test]
async fn hidden_vault_watch_delivers_pre_await_changes_and_pending_pin_survives_replace()
-> Result<()> {
    use std::collections::HashSet;
    use std::time::Duration;

    let session = ClientSession::new(
        PRIMARY_CLIENT_ID.to_owned(),
        client_with_room_state_fixture().await,
        None,
    );
    let vault_id = room_id!("!pending-vault:example.org").to_owned();

    // Subscribe BEFORE any mutation happens.
    let mut rx = session.subscribe_hidden_vault_rooms();

    // Pin pending vault room BEFORE calling `.changed().await` — watch MUST retain the update.
    let pending_guard = session.pin_pending_vault_room(vault_id.clone());
    assert!(session.is_hidden_vault_room(&vault_id));
    tokio::time::timeout(Duration::from_secs(1), rx.changed())
        .await
        .expect("watch receiver must observe change fired before awaiting")
        .expect("watch sender remains alive");

    // A stale `replace_hidden_vault_rooms` (e.g. from concurrent sync without `vault_id`)
    // MUST NOT unhide the pinned room while `pending_guard` is held.
    let (newly_hidden, newly_unhidden) = session.replace_hidden_vault_rooms(HashSet::new());
    assert!(newly_hidden.is_empty());
    assert!(newly_unhidden.is_empty());
    assert!(session.is_hidden_vault_room(&vault_id));

    // Persist into the committed set before dropping `pending_guard` — remains hidden with zero gap.
    assert!(session.add_hidden_vault_room(vault_id.clone()));
    drop(pending_guard);
    assert!(session.is_hidden_vault_room(&vault_id));

    // A second pending room that is NOT persisted unhides cleanly when its guard drops
    // and notifies subscribers.
    let transient_id = room_id!("!aborted-vault:example.org").to_owned();
    let mut rx_after = session.subscribe_hidden_vault_rooms();
    let transient_guard = session.pin_pending_vault_room(transient_id.clone());
    assert!(session.is_hidden_vault_room(&transient_id));
    rx_after.changed().await.expect("pin notification");
    drop(transient_guard);
    assert!(!session.is_hidden_vault_room(&transient_id));
    tokio::time::timeout(Duration::from_secs(1), rx_after.changed())
        .await
        .expect("drop of unpersisted pin should notify observers")
        .expect("watch sender remains alive");

    Ok(())
}

#[tokio::test]
async fn visible_joined_room_accepts_joined_rooms_and_spaces_but_blocks_vault_and_non_joined()
-> Result<()> {
    let context = TestContext::new()?;
    context.register_client(PRIMARY_CLIENT_ID, client_with_room_state_fixture().await);

    let primary = context
        .manager
        .get_client(PRIMARY_CLIENT_ID)
        .expect("primary client should be registered");
    let auth = context
        .manager
        .resolve_authenticated_client(Some(PRIMARY_CLIENT_ID))?;

    for room_id in [
        room_id!("!joined:example.org"),
        room_id!("!joined-space:example.org"),
    ] {
        assert!(primary.visible_joined_room(room_id).is_some(), "{room_id}");
        assert!(
            auth.visible_joined_room(room_id.as_str()).is_some(),
            "{room_id}"
        );
    }

    for room_id in [
        room_id!("!invited:example.org"),
        room_id!("!left:example.org"),
        room_id!("!knocked:example.org"),
        room_id!("!left-space:example.org"),
        room_id!("!unknown:example.org"),
    ] {
        assert!(primary.visible_joined_room(room_id).is_none(), "{room_id}");
        assert!(
            auth.visible_joined_room(room_id.as_str()).is_none(),
            "{room_id}"
        );
    }
    assert!(auth.visible_joined_room("not-a-room-id").is_none());

    // Hidden vault rooms (both regular rooms and spaces) must be rejected.
    let vault_room = room_id!("!joined:example.org");
    let vault_space = room_id!("!joined-space:example.org");
    assert!(primary.add_hidden_vault_room(vault_room.to_owned()));
    assert!(primary.add_hidden_vault_room(vault_space.to_owned()));
    assert!(primary.visible_joined_room(vault_room).is_none());
    assert!(primary.visible_joined_room(vault_space).is_none());
    assert!(auth.visible_joined_room(vault_room.as_str()).is_none());
    assert!(auth.visible_joined_room(vault_space.as_str()).is_none());

    Ok(())
}

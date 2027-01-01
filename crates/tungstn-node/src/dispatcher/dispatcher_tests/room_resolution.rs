use std::{path::PathBuf, sync::Arc};

use matrix_sdk::{
    RoomState,
    ruma::{OwnedRoomId, RoomVersionId, device_id, user_id},
    test_utils::mocks::{LoginResponseTemplate200, MatrixMockServer},
};
use matrix_sdk_test::{
    InvitedRoomBuilder, JoinedRoomBuilder, KnockedRoomBuilder, LeftRoomBuilder,
    event_factory::EventFactory,
};
use serde_json::{Value, json};
use tungstn_ipc_types::LoginResult;

use super::{super::dispatch, test_state};
use crate::{
    commands::helpers::{
        find_known_room_handle, find_known_space_handle, find_visible_non_space_room_handle,
    },
    error::Result,
    state::AppState,
};

mod attachment_results;
mod event_navigation;
mod pins;
mod space_emoticons;
mod thread_reader;
mod timeline_open_measurement;

const JOINED_ROOM_ID: &str = "!joined:example.org";
const INVITED_ROOM_ID: &str = "!invited:example.org";
const LEFT_ROOM_ID: &str = "!left:example.org";
const KNOCKED_ROOM_ID: &str = "!knocked:example.org";
const JOINED_SPACE_ID: &str = "!joined-space:example.org";
const LEFT_SPACE_ID: &str = "!left-space:example.org";
const DUPLICATE_ROOM_ID: &str = "!duplicate:example.org";
const UNKNOWN_ROOM_ID: &str = "!unknown:example.org";

fn owned_room_id(room_id: &str) -> OwnedRoomId {
    room_id.parse().expect("fixture room ID should be valid")
}

struct RoomResolutionFixture {
    state: Arc<AppState>,
    data_dir: PathBuf,
    primary_server: MatrixMockServer,
    secondary_server: MatrixMockServer,
    primary_client_id: String,
    secondary_client_id: String,
}

impl RoomResolutionFixture {
    async fn new() -> Self {
        let (state, data_dir) = test_state("room-resolution-policy");
        let primary_server = MatrixMockServer::new().await;
        let secondary_server = MatrixMockServer::new().await;
        let primary_client_id = login_client(
            &state,
            &primary_server,
            "primary",
            LoginResponseTemplate200::new(
                "1234",
                device_id!("PRIMARY"),
                user_id!("@primary:localhost"),
            ),
        )
        .await;
        let secondary_client_id = login_client(
            &state,
            &secondary_server,
            "secondary",
            LoginResponseTemplate200::new(
                "1234",
                device_id!("SECONDARY"),
                user_id!("@secondary:localhost"),
            ),
        )
        .await;

        let fixture = Self {
            state,
            data_dir,
            primary_server,
            secondary_server,
            primary_client_id,
            secondary_client_id,
        };
        fixture.populate_rooms().await;
        fixture
    }

    async fn populate_rooms(&self) {
        let primary = self
            .state
            .app
            .clients()
            .get_client(&self.primary_client_id)
            .expect("primary client should be registered");
        let primary_user_id = primary
            .client
            .user_id()
            .expect("primary client should have a user ID")
            .to_owned();
        let events = EventFactory::new().sender(&primary_user_id);

        for room_id in [JOINED_ROOM_ID, DUPLICATE_ROOM_ID] {
            self.primary_server
                .sync_room(
                    &primary.client,
                    JoinedRoomBuilder::new(owned_room_id(room_id)),
                )
                .await;
        }
        self.primary_server
            .sync_room(
                &primary.client,
                InvitedRoomBuilder::new(owned_room_id(INVITED_ROOM_ID)),
            )
            .await;
        self.primary_server
            .sync_room(
                &primary.client,
                LeftRoomBuilder::new(owned_room_id(LEFT_ROOM_ID)),
            )
            .await;
        self.primary_server
            .sync_room(
                &primary.client,
                KnockedRoomBuilder::new(owned_room_id(KNOCKED_ROOM_ID)),
            )
            .await;

        self.primary_server
            .sync_room(
                &primary.client,
                JoinedRoomBuilder::new(owned_room_id(JOINED_SPACE_ID)).add_state_event(
                    events
                        .create(&primary_user_id, RoomVersionId::V1)
                        .with_space_type(),
                ),
            )
            .await;
        self.primary_server
            .sync_room(
                &primary.client,
                LeftRoomBuilder::new(owned_room_id(LEFT_SPACE_ID)).add_state_bulk([events
                    .create(&primary_user_id, RoomVersionId::V1)
                    .with_space_type()
                    .into()]),
            )
            .await;

        let secondary = self
            .state
            .app
            .clients()
            .get_client(&self.secondary_client_id)
            .expect("secondary client should be registered");
        self.secondary_server
            .sync_room(
                &secondary.client,
                LeftRoomBuilder::new(owned_room_id(DUPLICATE_ROOM_ID)),
            )
            .await;

        for (room_id, state, is_space) in [
            (JOINED_ROOM_ID, RoomState::Joined, false),
            (INVITED_ROOM_ID, RoomState::Invited, false),
            (LEFT_ROOM_ID, RoomState::Left, false),
            (KNOCKED_ROOM_ID, RoomState::Knocked, false),
            (JOINED_SPACE_ID, RoomState::Joined, true),
            (LEFT_SPACE_ID, RoomState::Left, true),
            (DUPLICATE_ROOM_ID, RoomState::Joined, false),
        ] {
            let room = primary
                .client
                .get_room(&owned_room_id(room_id))
                .expect("fixture room should be SDK-known");
            assert_eq!(room.state(), state, "{room_id}");
            assert_eq!(room.is_space(), is_space, "{room_id}");
        }
        assert_eq!(
            secondary
                .client
                .get_room(&owned_room_id(DUPLICATE_ROOM_ID))
                .expect("secondary duplicate room should be SDK-known")
                .state(),
            RoomState::Left
        );
    }

    fn cleanup(self) {
        let data_dir = self.data_dir.clone();
        drop(self);
        let _ = std::fs::remove_dir_all(data_dir);
    }
}

async fn login_client(
    state: &AppState,
    server: &MatrixMockServer,
    username: &str,
    response: LoginResponseTemplate200,
) -> String {
    server.mock_versions().ok().mount().await;
    server.mock_login().ok_with(response).mount().await;
    server.mock_upload_keys().ok().mount().await;
    server.mock_query_keys().ok().mount().await;
    let homeserver_url =
        tungstn_core::testing::loopback_fixture::endpoint(*server.server().address(), false);

    match state
        .app
        .clients()
        .login_password(&homeserver_url, username, "password")
        .await
        .expect("mock password login should complete")
    {
        LoginResult::Success { client_id } => client_id,
        result => panic!("unexpected mock login result: {result:?}"),
    }
}

fn serialized_error(kind: &str, message: &str) -> Value {
    json!({
        "kind": kind,
        "code": null,
        "matrixErrorCode": null,
        "httpStatusCode": null,
        "message": message,
    })
}

fn assert_error<T>(result: Result<T>, kind: &str, message: &str) {
    let error = match result {
        Ok(_) => panic!("lookup unexpectedly succeeded"),
        Err(error) => error,
    };
    assert_eq!(
        serde_json::to_value(error).expect("command error should serialize"),
        serialized_error(kind, message)
    );
}

#[tokio::test]
async fn room_resolution_helpers_preserve_policy_scope_and_exact_errors() {
    let fixture = RoomResolutionFixture::new().await;
    let state = &fixture.state;

    for room_id in [JOINED_ROOM_ID, INVITED_ROOM_ID, DUPLICATE_ROOM_ID] {
        let handle = find_visible_non_space_room_handle(state, &fixture.primary_client_id, room_id)
            .expect("visible non-space room should resolve");
        assert_eq!(handle.client_id, fixture.primary_client_id);
        assert_eq!(handle.room_id(), room_id);
    }
    for room_id in [
        LEFT_ROOM_ID,
        KNOCKED_ROOM_ID,
        JOINED_SPACE_ID,
        LEFT_SPACE_ID,
        UNKNOWN_ROOM_ID,
        "not-a-room-id",
    ] {
        assert_error(
            find_visible_non_space_room_handle(state, &fixture.primary_client_id, room_id),
            "RoomNotFound",
            "Room not found",
        );
    }
    assert_error(
        find_visible_non_space_room_handle(state, "missing-client", "not-a-room-id"),
        "RoomNotFound",
        "Room not found",
    );
    assert_error(
        find_visible_non_space_room_handle(state, &fixture.secondary_client_id, DUPLICATE_ROOM_ID),
        "RoomNotFound",
        "Room not found",
    );

    for room_id in [
        JOINED_ROOM_ID,
        INVITED_ROOM_ID,
        LEFT_ROOM_ID,
        KNOCKED_ROOM_ID,
        JOINED_SPACE_ID,
        LEFT_SPACE_ID,
        DUPLICATE_ROOM_ID,
    ] {
        let handle = find_known_room_handle(state, &fixture.primary_client_id, room_id)
            .expect("SDK-known room should resolve");
        assert_eq!(handle.client_id, fixture.primary_client_id);
        assert_eq!(handle.room_id(), room_id);
    }
    let secondary_duplicate =
        find_known_room_handle(state, &fixture.secondary_client_id, DUPLICATE_ROOM_ID)
            .expect("secondary SDK-known duplicate should resolve");
    assert_eq!(secondary_duplicate.client_id, fixture.secondary_client_id);
    assert_error(
        find_known_room_handle(state, "missing-client", "not-a-room-id"),
        "ClientNotFound",
        "Client not found",
    );
    assert_error(
        find_known_room_handle(state, &fixture.primary_client_id, "not-a-room-id"),
        "InvalidArguments",
        "Invalid room ID",
    );
    assert_error(
        find_known_room_handle(state, &fixture.primary_client_id, UNKNOWN_ROOM_ID),
        "RoomNotFound",
        "Room not found",
    );

    for space_id in [JOINED_SPACE_ID, LEFT_SPACE_ID] {
        let handle = find_known_space_handle(state, &fixture.primary_client_id, space_id)
            .expect("SDK-known space should resolve regardless of membership");
        assert_eq!(handle.client_id, fixture.primary_client_id);
    }
    assert_error(
        find_known_space_handle(state, "missing-client", "not-a-room-id"),
        "ClientNotFound",
        "Client not found",
    );
    assert_error(
        find_known_space_handle(state, &fixture.primary_client_id, "not-a-room-id"),
        "InvalidArguments",
        "Invalid space ID",
    );
    assert_error(
        find_known_space_handle(state, &fixture.primary_client_id, UNKNOWN_ROOM_ID),
        "RoomNotFound",
        "Space not found",
    );
    assert_error(
        find_known_space_handle(state, &fixture.primary_client_id, JOINED_ROOM_ID),
        "InvalidArguments",
        "Room is not a space",
    );

    fixture.cleanup();
}

#[tokio::test]
async fn access_setting_commands_preserve_known_room_validation_errors() {
    let fixture = RoomResolutionFixture::new().await;

    for (command, field, value, message) in [
        (
            "set_room_join_rule",
            "joinRule",
            "Custom",
            "Failed to update room access",
        ),
        (
            "set_room_guest_access",
            "guestAccess",
            "Custom",
            "Failed to update guest access",
        ),
        (
            "set_room_history_visibility",
            "historyVisibility",
            "Custom",
            "Failed to update history visibility",
        ),
    ] {
        let mut args = serde_json::Map::from_iter([
            (
                "clientId".to_owned(),
                Value::String(fixture.primary_client_id.clone()),
            ),
            (
                "roomId".to_owned(),
                Value::String(JOINED_ROOM_ID.to_owned()),
            ),
        ]);
        args.insert(field.to_owned(), Value::String(value.to_owned()));

        assert_error(
            dispatch(&fixture.state, command, Value::Object(args)).await,
            "Other",
            message,
        );
    }

    fixture.cleanup();
}

#[tokio::test]
async fn get_event_read_receipts_rejects_spaces_non_visible_rooms_and_unopened_timelines() {
    let fixture = RoomResolutionFixture::new().await;

    // Spaces and non-visible rooms (left/knocked/unknown) must be rejected by
    // `find_visible_non_space_room_handle` before reaching `TimelineManager`.
    for rejected_room_id in [
        JOINED_SPACE_ID,
        LEFT_SPACE_ID,
        LEFT_ROOM_ID,
        KNOCKED_ROOM_ID,
        UNKNOWN_ROOM_ID,
    ] {
        assert_error(
            dispatch(
                &fixture.state,
                "get_event_read_receipts",
                json!({
                    "view": {
                        "clientId": fixture.primary_client_id,
                        "roomId": rejected_room_id,
                        "scope": { "kind": "room" }
                    },
                    "generation": 1,
                    "eventId": "$ev:example.org"
                }),
            )
            .await,
            "RoomNotFound",
            "Room not found",
        );
    }

    // A visible joined room passes the room-visibility guard and hits TimelineManager's
    // active-session and synthetic `$local:*` guards (sanitized to `Other`).
    for event_id in ["$ev:example.org", "$local:txn-1"] {
        assert_error(
            dispatch(
                &fixture.state,
                "get_event_read_receipts",
                json!({
                    "view": {
                        "clientId": fixture.primary_client_id,
                        "roomId": JOINED_ROOM_ID,
                        "scope": { "kind": "room" }
                    },
                    "generation": 1,
                    "eventId": event_id
                }),
            )
            .await,
            "Other",
            "Failed to load read receipts",
        );
    }

    fixture.cleanup();
}

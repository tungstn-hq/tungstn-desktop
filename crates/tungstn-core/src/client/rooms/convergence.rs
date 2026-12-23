use std::time::Duration;

use matrix_sdk::{Client as MatrixClient, ruma::RoomId};

use crate::{
    event_bus::{AppEvent, EventBus},
    room::RoomHandle,
    space::SpaceHandle,
};

const ROOM_REMOTE_ECHO_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) async fn emit_authoritative_room_after_action(
    events: &EventBus,
    client_id: &str,
    client: &MatrixClient,
    room_id: &RoomId,
    action: &'static str,
) {
    let room = match tokio::time::timeout(
        ROOM_REMOTE_ECHO_TIMEOUT,
        client.await_room_remote_echo(room_id),
    )
    .await
    {
        Ok(room) => room,
        Err(_) => {
            tracing::warn!(
                %room_id,
                action,
                timeout_ms = ROOM_REMOTE_ECHO_TIMEOUT.as_millis(),
                "Timed out waiting for the SDK room remote echo; room-list sync will project it"
            );
            return;
        }
    };

    if room.is_space() {
        let space = SpaceHandle::from_matrix_room(client_id, room)
            .summary()
            .await;
        events.emit(AppEvent::SpaceListEntryUpdated { space });
    } else {
        let room = RoomHandle::from_matrix_room(client_id, room)
            .summary()
            .await;
        events.emit(AppEvent::RoomListEntryUpdated { room });
    }
}

pub(super) fn emit_room_or_space_list_entry_removed(
    events: &EventBus,
    client_id: &str,
    room_id: String,
    was_space: bool,
) {
    if was_space {
        events.emit(AppEvent::SpaceListEntryRemoved {
            client_id: client_id.to_owned(),
            space_id: room_id,
        });
    } else {
        events.emit(AppEvent::RoomListEntryRemoved {
            client_id: client_id.to_owned(),
            room_id,
        });
    }
}

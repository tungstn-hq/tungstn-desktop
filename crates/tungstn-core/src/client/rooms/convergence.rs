use std::time::Duration;

use matrix_sdk::{Client as MatrixClient, room::Room as MatrixRoom, ruma::RoomId};

use crate::{
    event_bus::{AppEvent, EventBus},
    room::RoomHandle,
    space::SpaceHandle,
};

const ROOM_REMOTE_ECHO_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const INTERACTIVE_JOIN_REMOTE_ECHO_TIMEOUT: Duration = Duration::from_secs(3);

pub(super) async fn emit_authoritative_room_after_action(
    events: &EventBus,
    client_id: &str,
    client: &MatrixClient,
    room_id: &RoomId,
    action: &'static str,
) {
    emit_authoritative_room_after_action_with_timeout(
        events,
        client_id,
        client,
        room_id,
        action,
        ROOM_REMOTE_ECHO_TIMEOUT,
    )
    .await;
}

pub(super) async fn emit_authoritative_room_after_action_with_timeout(
    events: &EventBus,
    client_id: &str,
    client: &MatrixClient,
    room_id: &RoomId,
    action: &'static str,
    timeout: Duration,
) {
    let room = match tokio::time::timeout(timeout, client.await_room_remote_echo(room_id)).await {
        Ok(room) => room,
        Err(_) => {
            tracing::warn!(
                %room_id,
                action,
                timeout_ms = timeout.as_millis(),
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
            .local_summary()
            .await;
        events.emit(AppEvent::RoomListEntryUpdated { room });
    }
}

pub(super) async fn emit_local_room_or_space_entry(
    events: &EventBus,
    client_id: &str,
    room: MatrixRoom,
) {
    if room.is_space() {
        let space = SpaceHandle::from_matrix_room(client_id, room)
            .summary()
            .await;
        events.emit(AppEvent::SpaceListEntryUpdated { space });
    } else {
        let room = RoomHandle::from_matrix_room(client_id, room)
            .local_summary()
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

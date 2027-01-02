use std::future::Future;

use tungstn_core::client::AuthenticatedClient;
use tungstn_core::room::RoomHandle;
use tungstn_core::space::SpaceHandle;

use crate::error::{CommandError, ErrorKind, Result, project_core_error};
use crate::state::AppState;

pub(crate) fn room_handles_for_client(
    state: &AppState,
    client_id: &str,
) -> Result<Vec<RoomHandle>> {
    state
        .app
        .clients()
        .rooms_for_client(client_id)
        .map_err(project_core_error)
}

pub(crate) fn find_visible_non_space_room_handle(
    state: &AppState,
    client_id: &str,
    room_id: &str,
) -> Result<RoomHandle> {
    state
        .app
        .clients()
        .resolve_authenticated_client(Some(client_id))
        .ok()
        .and_then(|client| client.visible_non_space_room(room_id))
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Room not found"))
}

pub(super) async fn with_visible_non_space_room_handle<T, F, Fut>(
    state: &AppState,
    client_id: &str,
    room_id: &str,
    action: F,
) -> Result<T>
where
    F: FnOnce(RoomHandle) -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let handle = find_visible_non_space_room_handle(state, client_id, room_id)?;
    action(handle).await
}

pub(crate) fn find_visible_joined_room_handle(
    state: &AppState,
    client_id: &str,
    room_id: &str,
) -> Result<RoomHandle> {
    state
        .app
        .clients()
        .resolve_authenticated_client(Some(client_id))
        .ok()
        .and_then(|client| client.visible_joined_room(room_id))
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Room not found"))
}

pub(super) async fn with_visible_joined_room_handle<T, F, Fut>(
    state: &AppState,
    client_id: &str,
    room_id: &str,
    action: F,
) -> Result<T>
where
    F: FnOnce(RoomHandle) -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let handle = find_visible_joined_room_handle(state, client_id, room_id)?;
    action(handle).await
}

/// Resolve both the exact authenticated client generation and a joined non-vault
/// room or space handle once, preventing cross-generation re-resolution.
pub(super) async fn with_visible_joined_room_and_client<T, F, Fut>(
    state: &AppState,
    client_id: &str,
    room_id: &str,
    action: F,
) -> Result<T>
where
    F: FnOnce(AuthenticatedClient, RoomHandle) -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let client = state
        .app
        .clients()
        .resolve_authenticated_client(Some(client_id))
        .ok()
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Room not found"))?;
    let handle = client
        .visible_joined_room(room_id)
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Room not found"))?;
    action(client, handle).await
}

pub(crate) fn find_known_room_handle(
    state: &AppState,
    client_id: &str,
    room_id: &str,
) -> Result<RoomHandle> {
    let client = find_authenticated_client(state, Some(client_id))?;
    client
        .known_room(room_id)
        .map_err(|_| CommandError::invalid_arguments("Invalid room ID"))?
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Room not found"))
}

pub(super) async fn with_known_room_handle<T, F, Fut>(
    state: &AppState,
    client_id: &str,
    room_id: &str,
    action: F,
) -> Result<T>
where
    F: FnOnce(RoomHandle) -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let handle = find_known_room_handle(state, client_id, room_id)?;
    action(handle).await
}

pub(crate) fn find_known_space_handle(
    state: &AppState,
    client_id: &str,
    space_id: &str,
) -> Result<SpaceHandle> {
    let client = find_authenticated_client(state, Some(client_id))?;
    let room = client
        .known_room(space_id)
        .map_err(|_| CommandError::invalid_arguments("Invalid space ID"))?
        .ok_or_else(|| CommandError::new(ErrorKind::RoomNotFound, "Space not found"))?;

    room.space()
        .ok_or_else(|| CommandError::invalid_arguments("Room is not a space"))
}

pub(crate) fn find_authenticated_client(
    state: &AppState,
    client_id: Option<&str>,
) -> Result<AuthenticatedClient> {
    state
        .app
        .clients()
        .resolve_authenticated_client(client_id)
        .map_err(|_| {
            CommandError::new(
                ErrorKind::ClientNotFound,
                if client_id.is_some() {
                    "Client not found"
                } else {
                    "No authenticated client session"
                },
            )
        })
}

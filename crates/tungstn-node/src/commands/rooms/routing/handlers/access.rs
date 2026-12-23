//! Room creation, discovery, and knock registry adapters.

use std::sync::Arc;

use tungstn_ipc_types::{MyProfile, RoomAccessPreview, RoomKnockRequests};

use super::super::requests::{
    CancelRoomJoinRequest, ClientRoomRequest, ClientRoomUserReasonRequest, ClientRoomUserRequest,
    ClientUserRequest, CreateRoomEntryRequest, JoinRoomByAddressRequest, KnockRoomByAddressRequest,
    OptionalClientAddressRequest, OptionalClientRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_create_room_entry(
    state: &Arc<AppState>,
    request: CreateRoomEntryRequest,
) -> Result<String> {
    crate::commands::rooms::create_room_entry(state, request.client_id, request.request).await
}

pub(in crate::commands::rooms::routing) async fn handle_join_room_by_address(
    state: &Arc<AppState>,
    request: JoinRoomByAddressRequest,
) -> Result<String> {
    crate::commands::rooms::join_room_by_address(
        state,
        request.client_id,
        request.address,
        request.operation_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) fn handle_cancel_room_join(
    state: &Arc<AppState>,
    request: CancelRoomJoinRequest,
) -> Result<()> {
    crate::commands::rooms::cancel_room_join(state, request.operation_id)
}

pub(in crate::commands::rooms::routing) async fn handle_preview_room_by_address(
    state: &Arc<AppState>,
    request: OptionalClientAddressRequest,
) -> Result<RoomAccessPreview> {
    crate::commands::rooms::preview_room_by_address(state, request.client_id, request.address).await
}

pub(in crate::commands::rooms::routing) async fn handle_knock_room_by_address(
    state: &Arc<AppState>,
    request: KnockRoomByAddressRequest,
) -> Result<String> {
    crate::commands::rooms::knock_room_by_address(
        state,
        request.client_id,
        request.address,
        request.reason,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_cancel_knock_request(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<()> {
    crate::commands::rooms::cancel_knock_request(state, request.client_id, request.room_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_knock_requests(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomKnockRequests> {
    crate::commands::rooms::get_room_knock_requests(state, request.client_id, request.room_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_accept_knock_request(
    state: &Arc<AppState>,
    request: ClientRoomUserRequest,
) -> Result<()> {
    crate::commands::rooms::accept_knock_request(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_decline_knock_request(
    state: &Arc<AppState>,
    request: ClientRoomUserReasonRequest,
) -> Result<()> {
    crate::commands::rooms::decline_knock_request(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
        request.reason,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_ban_knock_request(
    state: &Arc<AppState>,
    request: ClientRoomUserReasonRequest,
) -> Result<()> {
    crate::commands::rooms::ban_knock_request(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
        request.reason,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_mark_knock_request_seen(
    state: &Arc<AppState>,
    request: ClientRoomUserRequest,
) -> Result<()> {
    crate::commands::rooms::mark_knock_request_seen(
        state,
        request.client_id,
        request.room_id,
        request.user_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_create_direct_message(
    state: &Arc<AppState>,
    request: ClientUserRequest,
) -> Result<String> {
    crate::commands::rooms::create_direct_message(state, request.client_id, request.user_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_get_my_profile(
    state: &Arc<AppState>,
    request: OptionalClientRequest,
) -> Result<MyProfile> {
    crate::commands::rooms::get_my_profile(state, request.client_id).await
}

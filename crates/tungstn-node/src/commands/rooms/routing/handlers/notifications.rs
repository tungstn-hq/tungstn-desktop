//! Notification, bridge, call, and poll registry adapters.

use std::sync::Arc;

use tungstn_ipc_types::{
    PushRule, RoomBridgeState, RoomNotificationSettingsState, RoomPollHistoryState,
};

use super::super::requests::{
    ClientRoomNotificationModeSettingRequest, ClientRoomPushRuleRequest, ClientRoomRequest,
};
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms::routing) async fn handle_get_room_notification_mode(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<PushRule> {
    crate::commands::rooms::get_room_notification_mode(state, request.client_id, request.room_id)
        .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_notification_settings(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomNotificationSettingsState> {
    crate::commands::rooms::get_room_notification_settings(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_notification_setting(
    state: &Arc<AppState>,
    request: ClientRoomNotificationModeSettingRequest,
) -> Result<()> {
    crate::commands::rooms::set_room_notification_setting(
        state,
        request.client_id,
        request.room_id,
        request.mode,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_set_room_notification_mode(
    state: &Arc<AppState>,
    request: ClientRoomPushRuleRequest,
) -> Result<()> {
    crate::commands::rooms::set_room_notification_mode(
        state,
        request.client_id,
        request.room_id,
        request.mode,
    )
    .await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_bridge_state(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomBridgeState> {
    crate::commands::rooms::get_room_bridge_state(state, request.client_id, request.room_id).await
}

pub(in crate::commands::rooms::routing) async fn handle_get_room_poll_history_state(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomPollHistoryState> {
    crate::commands::rooms::get_room_poll_history_state(state, request.client_id, request.room_id)
        .await
}

//! Room moderation policy (`com.tungstn.soundboard.policy`, `state_key: ""`).

use matrix_sdk::{
    room::Room as MatrixRoom,
    ruma::{api::client::state::get_state_event_for_key, events::StateEventType},
};
use serde_json::{Map, Value};
use tungstn_ipc_types::RoomSoundboardPolicy;

use crate::{
    error::{CoreError, Result},
    room::state_event::raw_state_content,
    soundboard::{
        ROOM_SOUNDBOARD_POLICY_EVENT_TYPE, apply_room_soundboard_policy,
        parse_room_soundboard_policy,
    },
};

use super::RoomSettings;

pub(super) async fn can_edit_soundboard_policy(settings: &RoomSettings) -> bool {
    can_edit_room_soundboard_policy(&settings.room).await
}

pub(crate) async fn can_edit_room_soundboard_policy(room: &MatrixRoom) -> bool {
    let power_levels = room.power_levels_or_default().await;
    power_levels.user_can_send_state(
        room.own_user_id(),
        StateEventType::from(ROOM_SOUNDBOARD_POLICY_EVENT_TYPE),
    )
}

/// Fast local state-store read of `com.tungstn.soundboard.policy`, defaulting when absent.
pub(crate) async fn local_soundboard_policy(room: &MatrixRoom) -> RoomSoundboardPolicy {
    let local = room
        .get_state_event(StateEventType::from(ROOM_SOUNDBOARD_POLICY_EVENT_TYPE), "")
        .await
        .ok()
        .flatten()
        .and_then(raw_state_content)
        .and_then(|value| value.as_object().cloned());
    parse_room_soundboard_policy(local.as_ref())
}

async fn fetch_policy_content(room: &MatrixRoom) -> Result<Option<Map<String, Value>>> {
    let request = get_state_event_for_key::v3::Request::new(
        room.room_id().to_owned(),
        StateEventType::from(ROOM_SOUNDBOARD_POLICY_EVENT_TYPE),
        String::new(),
    );
    match room.client().send(request).await {
        Ok(response) => Ok(
            serde_json::from_str::<Value>(response.event_or_content.get())
                .ok()
                .and_then(|value| value.as_object().cloned()),
        ),
        Err(error) => {
            if matches!(
                error.client_api_error_kind(),
                Some(matrix_sdk::ruma::api::error::ErrorKind::NotFound)
            ) {
                return Ok(None);
            }
            tracing::debug!(
                room_id = %room.room_id(),
                error = %error,
                "Falling back to local state store for soundboard policy"
            );
            let local = room
                .get_state_event(StateEventType::from(ROOM_SOUNDBOARD_POLICY_EVENT_TYPE), "")
                .await?;
            Ok(local
                .and_then(raw_state_content)
                .and_then(|value| value.as_object().cloned()))
        }
    }
}

pub(super) async fn soundboard_policy(settings: &RoomSettings) -> Result<RoomSoundboardPolicy> {
    let content = fetch_policy_content(&settings.room).await?;
    Ok(parse_room_soundboard_policy(content.as_ref()))
}

pub(super) async fn set_soundboard_policy(
    settings: &RoomSettings,
    policy: RoomSoundboardPolicy,
) -> Result<RoomSoundboardPolicy> {
    if !can_edit_soundboard_policy(settings).await {
        return Err(CoreError::msg(
            "You do not have permission to edit the room soundboard policy",
        ));
    }
    let existing = fetch_policy_content(&settings.room)
        .await?
        .unwrap_or_default();
    let (updated, normalized) = apply_room_soundboard_policy(existing, policy);
    settings
        .room
        .send_state_event_raw(
            ROOM_SOUNDBOARD_POLICY_EVENT_TYPE,
            "",
            Value::Object(updated),
        )
        .await?;
    Ok(normalized)
}

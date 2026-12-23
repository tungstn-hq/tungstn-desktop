use crate::room::contracts::{
    room_directory_visibility_from_matrix, room_directory_visibility_raw_value,
    room_guest_access_from_matrix, room_history_visibility_from_matrix, room_join_rule_from_matrix,
};
use crate::room::members::permissions_from_power_levels;
use crate::room::{RoomAccessSettingsState, RoomDirectoryVisibility};

use super::RoomSettings;

pub(super) async fn access_state(settings: &RoomSettings) -> RoomAccessSettingsState {
    let join_rule = settings.room.join_rule();
    let guest_access = settings.room.guest_access();
    let history_visibility = settings.room.history_visibility_or_default();
    let power_levels = settings.room.power_levels_or_default().await;
    let permissions = permissions_from_power_levels(
        &power_levels,
        settings.room.own_user_id(),
        settings.room.encryption_state().is_encrypted(),
    );
    let (directory_visibility, directory_visibility_raw, directory_visibility_supported) =
        directory_visibility_state(settings).await;

    RoomAccessSettingsState {
        can_change_directory_visibility: permissions.can_change_visibility
            && directory_visibility_supported,
        permissions,
        join_rule: room_join_rule_from_matrix(join_rule.clone()),
        join_rule_raw: join_rule.as_ref().map(|rule| rule.as_str().to_owned()),
        guest_access: room_guest_access_from_matrix(guest_access.clone()),
        guest_access_raw: guest_access.as_str().to_owned(),
        history_visibility: room_history_visibility_from_matrix(history_visibility.clone()),
        history_visibility_raw: history_visibility.as_str().to_owned(),
        canonical_alias: settings
            .room
            .canonical_alias()
            .map(|alias| alias.to_string()),
        alt_aliases: settings
            .room
            .alt_aliases()
            .into_iter()
            .map(|alias| alias.to_string())
            .collect(),
        permalink: settings
            .room
            .matrix_to_permalink()
            .await
            .ok()
            .map(|uri| uri.to_string()),
        directory_visibility,
        directory_visibility_raw,
        directory_visibility_supported,
        is_encrypted: settings.room.encryption_state().is_encrypted(),
    }
}

async fn directory_visibility_state(
    settings: &RoomSettings,
) -> (RoomDirectoryVisibility, Option<String>, bool) {
    match settings.room.privacy_settings().get_room_visibility().await {
        Ok(visibility) => {
            let visibility = room_directory_visibility_from_matrix(visibility);
            (
                visibility,
                room_directory_visibility_raw_value(visibility).map(ToOwned::to_owned),
                true,
            )
        }
        Err(error) => {
            tracing::warn!(
                room_id = %settings.room_id(),
                error = %error,
                "Failed to fetch room directory visibility"
            );
            (RoomDirectoryVisibility::Unknown, None, false)
        }
    }
}

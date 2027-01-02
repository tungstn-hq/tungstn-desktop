use crate::error::{CoreError, Result};
use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::OwnedRoomAliasId;
use matrix_sdk::ruma::events::StateEventType;
use mime::Mime;
use serde_json::{Value, json};

use crate::client::ClientId;
use crate::room::aliases::{alt_aliases_with, alt_aliases_without};
use crate::room::contracts::{
    room_directory_visibility_to_matrix, room_guest_access_as_matrix_str,
    room_history_visibility_to_matrix, room_join_rule_to_matrix,
};
use crate::room::members::permissions_from_power_levels;
use crate::room::{
    RoomAccessSettingsState, RoomBridgeState, RoomDirectoryVisibility, RoomGuestAccess,
    RoomHistoryVisibility, RoomJoinRule, RoomPollHistoryState,
};

mod access;
mod bridge;
mod poll_history;
mod soundboard_policy;

pub(crate) use soundboard_policy::local_soundboard_policy;

/// Focused room settings API.
///
/// `RoomHandle` keeps compatibility wrappers for existing callers, while new
/// code should prefer obtaining this object via `RoomHandle::settings()`.
pub struct RoomSettings {
    pub(crate) client_id: ClientId,
    pub(crate) room: MatrixRoom,
}

impl RoomSettings {
    pub(crate) fn from_matrix_room(client_id: ClientId, room: MatrixRoom) -> Self {
        Self { client_id, room }
    }

    /// Client id that owns this room settings view.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Matrix room id for this settings view.
    pub fn room_id(&self) -> String {
        self.room.room_id().to_string()
    }

    /// Set the room display name.
    pub async fn set_name(&self, name: &str) -> Result<()> {
        set_name(self, name).await
    }

    /// Set the room topic.
    pub async fn set_topic(&self, topic: &str) -> Result<()> {
        set_topic(self, topic).await
    }

    /// Set or remove the room avatar.
    pub async fn set_avatar(&self, avatar: Option<(Vec<u8>, String)>) -> Result<()> {
        set_avatar_with_policy(
            self,
            avatar,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
    }

    /// Set or remove the room avatar with an explicit image metadata policy.
    pub async fn set_avatar_with_policy(
        &self,
        avatar: Option<(Vec<u8>, String)>,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        set_avatar_with_policy(self, avatar, metadata_policy).await
    }

    pub async fn access_state(&self) -> RoomAccessSettingsState {
        access::access_state(self).await
    }

    pub async fn set_join_rule(&self, join_rule: RoomJoinRule) -> Result<()> {
        set_join_rule(self, join_rule).await
    }

    pub async fn set_guest_access(&self, guest_access: RoomGuestAccess) -> Result<()> {
        set_guest_access(self, guest_access).await
    }

    pub async fn set_history_visibility(
        &self,
        history_visibility: RoomHistoryVisibility,
    ) -> Result<()> {
        set_history_visibility(self, history_visibility).await
    }

    pub async fn enable_encryption(&self) -> Result<()> {
        enable_encryption(self).await
    }

    pub async fn set_canonical_alias(&self, canonical_alias: Option<String>) -> Result<()> {
        set_canonical_alias(self, canonical_alias).await
    }

    pub async fn add_local_alias(&self, alias: String) -> Result<()> {
        add_local_alias(self, alias).await
    }

    pub async fn remove_local_alias(&self, alias: String) -> Result<()> {
        remove_local_alias(self, alias).await
    }

    pub async fn set_directory_visibility(
        &self,
        visibility: RoomDirectoryVisibility,
    ) -> Result<()> {
        set_directory_visibility(self, visibility).await
    }

    pub async fn bridge_state(&self) -> Result<RoomBridgeState> {
        bridge::bridge_state(self).await
    }

    pub async fn poll_history_state(&self) -> Result<RoomPollHistoryState> {
        poll_history::poll_history_state(self).await
    }

    pub async fn soundboard_policy(&self) -> Result<tungstn_ipc_types::RoomSoundboardPolicy> {
        soundboard_policy::soundboard_policy(self).await
    }

    pub async fn local_soundboard_policy(&self) -> tungstn_ipc_types::RoomSoundboardPolicy {
        soundboard_policy::local_soundboard_policy(&self.room).await
    }

    pub async fn can_edit_soundboard_policy(&self) -> bool {
        soundboard_policy::can_edit_soundboard_policy(self).await
    }

    pub async fn set_soundboard_policy(
        &self,
        policy: tungstn_ipc_types::RoomSoundboardPolicy,
    ) -> Result<tungstn_ipc_types::RoomSoundboardPolicy> {
        soundboard_policy::set_soundboard_policy(self, policy).await
    }
}

pub(super) async fn set_name(settings: &RoomSettings, name: &str) -> Result<()> {
    use matrix_sdk::ruma::events::room::name::RoomNameEventContent;

    let content = RoomNameEventContent::new(name.to_string());
    settings.room.send_state_event(content).await?;
    Ok(())
}

pub(super) async fn set_topic(settings: &RoomSettings, topic: &str) -> Result<()> {
    use matrix_sdk::ruma::events::room::topic::RoomTopicEventContent;

    let content = RoomTopicEventContent::new(topic.to_string());
    settings.room.send_state_event(content).await?;
    Ok(())
}

pub(super) async fn set_avatar_with_policy(
    settings: &RoomSettings,
    avatar: Option<(Vec<u8>, String)>,
    metadata_policy: crate::image_upload::ImageMetadataPolicy,
) -> Result<()> {
    match avatar {
        Some((data, mime_type)) => {
            let (data, mime_type) = crate::image_upload::prepare_required_image_with_policy(
                data,
                &mime_type,
                metadata_policy,
            )
            .await?
            .into_parts();
            let mime: Mime = mime_type.parse()?;
            settings.room.upload_avatar(&mime, data, None).await?;
        }
        None => {
            settings.room.remove_avatar().await?;
        }
    }
    Ok(())
}

pub(super) async fn set_join_rule(settings: &RoomSettings, join_rule: RoomJoinRule) -> Result<()> {
    let matrix_rule = room_join_rule_to_matrix(join_rule)
        .ok_or_else(|| CoreError::msg("This room join rule cannot be edited yet"))?;
    settings
        .room
        .privacy_settings()
        .update_join_rule(matrix_rule)
        .await?;
    Ok(())
}

pub(super) async fn set_guest_access(
    settings: &RoomSettings,
    guest_access: RoomGuestAccess,
) -> Result<()> {
    let value = room_guest_access_as_matrix_str(guest_access)
        .ok_or_else(|| CoreError::msg("This guest access value cannot be edited yet"))?;
    settings
        .room
        .send_state_event_raw("m.room.guest_access", "", json!({ "guest_access": value }))
        .await?;
    Ok(())
}

pub(super) async fn set_history_visibility(
    settings: &RoomSettings,
    history_visibility: RoomHistoryVisibility,
) -> Result<()> {
    let matrix_visibility = room_history_visibility_to_matrix(history_visibility)
        .ok_or_else(|| CoreError::msg("This history visibility value cannot be edited yet"))?;
    settings
        .room
        .privacy_settings()
        .update_room_history_visibility(matrix_visibility)
        .await?;
    Ok(())
}

pub(super) async fn enable_encryption(settings: &RoomSettings) -> Result<()> {
    if settings.room.encryption_state().is_encrypted() {
        return Ok(());
    }

    let power_levels = settings.room.power_levels_or_default().await;
    if !power_levels
        .user_can_send_state(settings.room.own_user_id(), StateEventType::RoomEncryption)
    {
        return Err(CoreError::msg(
            "You do not have permission to enable encryption in this room",
        ));
    }

    settings.room.enable_encryption().await?;
    Ok(())
}

pub(super) async fn set_canonical_alias(
    settings: &RoomSettings,
    canonical_alias: Option<String>,
) -> Result<()> {
    let alias = canonical_alias
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::parse)
        .transpose()?;

    settings
        .room
        .privacy_settings()
        .update_canonical_alias(alias, settings.room.alt_aliases())
        .await?;
    Ok(())
}

fn parse_room_alias(alias: &str) -> Result<OwnedRoomAliasId> {
    let trimmed = alias.trim();
    if trimmed.is_empty() {
        return Err(CoreError::msg("Room alias cannot be empty"));
    }

    Ok(trimmed.parse()?)
}

pub(super) async fn add_local_alias(settings: &RoomSettings, alias: String) -> Result<()> {
    let alias = parse_room_alias(&alias)?;
    let privacy_settings = settings.room.privacy_settings();
    let published = privacy_settings
        .publish_room_alias_in_room_directory(&alias)
        .await?;
    if !published {
        return Err(CoreError::msg("Room alias is already in use"));
    }

    privacy_settings
        .update_canonical_alias(
            settings.room.canonical_alias(),
            alt_aliases_with(alias, settings.room.alt_aliases()),
        )
        .await?;
    Ok(())
}

pub(super) async fn remove_local_alias(settings: &RoomSettings, alias: String) -> Result<()> {
    let alias = parse_room_alias(&alias)?;
    let privacy_settings = settings.room.privacy_settings();
    let removed = privacy_settings
        .remove_room_alias_from_room_directory(&alias)
        .await?;
    if !removed {
        return Err(CoreError::msg("Room alias does not exist"));
    }

    let canonical_alias = settings
        .room
        .canonical_alias()
        .filter(|canonical_alias| canonical_alias.as_str() != alias.as_str());
    privacy_settings
        .update_canonical_alias(
            canonical_alias,
            alt_aliases_without(&alias, settings.room.alt_aliases()),
        )
        .await?;
    Ok(())
}

pub(super) async fn set_directory_visibility(
    settings: &RoomSettings,
    visibility: RoomDirectoryVisibility,
) -> Result<()> {
    let power_levels = settings.room.power_levels_or_default().await;
    let permissions = permissions_from_power_levels(
        &power_levels,
        settings.room.own_user_id(),
        settings.room.encryption_state().is_encrypted(),
    );
    if !permissions.can_change_visibility {
        return Err(CoreError::msg(
            "You do not have permission to change room directory visibility",
        ));
    }

    let visibility = room_directory_visibility_to_matrix(visibility)
        .ok_or_else(|| CoreError::msg("This room directory visibility cannot be set"))?;
    settings
        .room
        .privacy_settings()
        .update_room_visibility(visibility)
        .await?;
    Ok(())
}

fn string_value(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

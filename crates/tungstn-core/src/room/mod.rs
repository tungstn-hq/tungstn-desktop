//! Room abstraction.
//!
//! Provides a serializable room summary and room operations,
//! wrapping matrix-sdk's Room type for cross-FFI usage.

pub(crate) mod aliases;
mod contracts;
pub(crate) mod emoticons;
pub(crate) mod members;
mod messaging;
mod settings;
pub(crate) mod soundboard;
pub(crate) mod state_event;
mod summary;
mod upgrade;

#[cfg(test)]
mod capability_tests;

use crate::error::Result;
use matrix_sdk::notification_settings::{IsEncrypted, IsOneToOne, RoomNotificationMode};
use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::RoomVersionId;
use matrix_sdk::ruma::api::client::room::upgrade_room::v3::Request as UpgradeRoomRequest;
use tungstn_ipc_types::{VoipRoomParticipant, notifications as ipc};

use crate::client::ClientId;
use crate::space::SpaceHandle;
use crate::voip::participants::collect_call_memberships;

pub use self::contracts::{
    CreateRoomRequest, KnockRequestSummary, PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput,
    PowerLevelTagSource, RoomAccessPreview, RoomAccessSettingsState, RoomAttachmentUpload,
    RoomBridgeReference, RoomBridgeState, RoomBridgeStateEvent, RoomDirectoryVisibility,
    RoomGuestAccess, RoomHistoryVisibility, RoomJoinRule, RoomKnockRequests, RoomMembership,
    RoomModerationMember, RoomModerationState, RoomPollHistoryAnswer, RoomPollHistoryEntry,
    RoomPollHistoryState, RoomPowerLevelDefaults, RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent,
    RoomPowerLevelState, RoomPowerLevelTags, RoomPowerLevelUser, RoomSummary, RoomUpgradeRelation,
    RoomUploadedAttachment,
};
pub(crate) use self::contracts::{
    room_directory_visibility_from_matrix, room_directory_visibility_raw_value,
    room_directory_visibility_to_matrix, room_upgrade_relation_from_matrix,
};
pub use self::emoticons::RoomEmoticons;
pub use self::members::{MAX_TAG_ICON_BYTES, RoomMembers, ensure_tag_icon_size};
pub use self::messaging::{AttachmentFileUpload, Timeline, UploadProgressCallback};
pub(crate) use self::messaging::{
    build_emote_message_content, build_text_message_content, build_text_message_edit_content,
    build_uploaded_attachment_content, confirmed_room_encryption, sanitize_formatted_body,
};
pub use self::settings::RoomSettings;
pub(crate) use self::settings::local_soundboard_policy;
pub use self::soundboard::{AddSoundboardSoundInput, RoomSoundboard, UpdateSoundboardSoundInput};
pub(crate) use self::summary::local_push_rule_state_with_settings;

pub(crate) const ROOM_IMAGE_PACK_EVENT_TYPE: &str = "m.room.image_pack";
pub(crate) const LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE: &str = "m.image_pack";
pub(crate) const LEGACY_ROOM_EMOTES_EVENT_TYPE: &str = "im.ponies.room_emotes";
pub(crate) const ROOM_IMAGE_PACK_EVENT_TYPES: [&str; 3] = [
    ROOM_IMAGE_PACK_EVENT_TYPE,
    LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
    LEGACY_ROOM_EMOTES_EVENT_TYPE,
];

pub(crate) fn room_image_pack_event_precedence(event_type: &str) -> Option<u8> {
    match event_type {
        ROOM_IMAGE_PACK_EVENT_TYPE => Some(3),
        LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE => Some(2),
        LEGACY_ROOM_EMOTES_EVENT_TYPE => Some(1),
        _ => None,
    }
}
pub(crate) const MATRIX_BRIDGE_EVENT_TYPE: &str = "m.bridge";
pub(crate) const HALF_SHOT_BRIDGE_EVENT_TYPE: &str = "uk.half-shot.bridge";
pub(crate) const TUNGSTN_EMOJI_META_EVENT_TYPE: &str = "com.tungstn.emoji.meta";
pub(crate) const TUNGSTN_EMOJI_REPAIR_EVENT_TYPE: &str = "com.tungstn.emoji.repair";
pub(crate) const TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE: &str = "com.tungstn.emoji.repair_request";
pub(crate) const CINNY_POWER_LEVEL_TAGS_EVENT_TYPE: &str = "in.cinny.room.power_level_tags";
pub(crate) const MSC3949_POWER_LEVEL_TAGS_EVENT_TYPE: &str = "m.room.power_level_tags";

/// Handle to an active room for performing operations.
pub struct RoomHandle {
    pub client_id: ClientId,
    inner: MatrixRoom,
}

impl RoomHandle {
    pub fn from_matrix_room(client_id: &str, room: MatrixRoom) -> Self {
        Self {
            client_id: client_id.to_string(),
            inner: room,
        }
    }

    /// Get this room's Matrix room ID.
    pub fn room_id(&self) -> String {
        self.inner.room_id().to_string()
    }

    /// Get the cached display name of this room, if known.
    pub fn name(&self) -> Option<String> {
        self.inner.name()
    }

    /// Whether this SDK-known room is a Matrix space.
    pub fn is_space(&self) -> bool {
        self.inner.is_space()
    }

    /// Focused space capability when this room has the Matrix space type.
    pub fn space(&self) -> Option<SpaceHandle> {
        self.is_space()
            .then(|| SpaceHandle::from_matrix_room(&self.client_id, self.inner.clone()))
    }

    /// Whether this room is encrypted according to the SDK room state.
    pub fn is_encrypted(&self) -> bool {
        self.inner.encryption_state().is_encrypted()
    }

    /// Whether the SDK cannot yet determine this room's encryption state.
    pub fn is_encryption_unknown(&self) -> bool {
        self.inner.encryption_state().is_unknown()
    }

    pub(crate) fn own_user_id(&self) -> String {
        self.inner.own_user_id().to_string()
    }

    pub(crate) fn matrix_room(&self) -> MatrixRoom {
        self.inner.clone()
    }

    /// Focused API for timeline and message operations in this room.
    pub fn timeline(&self) -> Timeline {
        Timeline::from_matrix_room(self.client_id.clone(), self.inner.clone())
    }

    /// Focused API for member list and power-level operations in this room.
    pub fn room_members(&self) -> RoomMembers {
        RoomMembers::from_matrix_room(self.client_id.clone(), self.inner.clone())
    }

    /// Focused API for room settings operations.
    pub fn settings(&self) -> RoomSettings {
        RoomSettings::from_matrix_room(self.client_id.clone(), self.inner.clone())
    }

    /// Focused API for room emoticon-pack operations.
    pub fn emoticons(&self) -> RoomEmoticons {
        RoomEmoticons::from_matrix_room(self.client_id.clone(), self.inner.clone())
    }

    /// Focused API for room soundboard-pack operations.
    pub fn soundboard(&self) -> RoomSoundboard<'_> {
        RoomSoundboard::new(&self.client_id, &self.inner)
    }

    pub(crate) fn unread_counts(&self) -> (u64, u64) {
        let counts = self.inner.unread_notification_counts();
        if counts.notification_count > 0 || counts.highlight_count > 0 {
            return (counts.notification_count, counts.highlight_count);
        }

        (
            self.inner.num_unread_notifications(),
            self.inner.num_unread_mentions(),
        )
    }

    pub(crate) async fn notification_mode(&self) -> Option<RoomNotificationMode> {
        self.inner.notification_mode().await
    }

    pub async fn push_rule(&self) -> ipc::PushRule {
        crate::notifications::push_rule_from_notification_mode(self.notification_mode().await)
    }

    pub async fn set_push_rule(&self, push_rule: ipc::PushRule) -> Result<()> {
        let mode = crate::notifications::notification_mode_from_push_rule(push_rule);
        let notification_settings = self.inner.client().notification_settings().await;
        notification_settings
            .set_room_notification_mode(self.inner.room_id(), mode)
            .await?;
        Ok(())
    }

    pub async fn notification_settings_state(&self) -> ipc::RoomNotificationSettingsState {
        let notification_settings = self.inner.client().notification_settings().await;
        let user_defined_mode = notification_settings
            .get_user_defined_room_notification_mode(self.inner.room_id())
            .await;
        let is_direct = self.inner.is_direct().await.unwrap_or(false);
        let is_encrypted = self.inner.encryption_state().is_encrypted();
        let default_mode = notification_settings
            .get_default_room_notification_mode(
                IsEncrypted::from(is_encrypted),
                IsOneToOne::from(is_direct),
            )
            .await;
        let effective_mode = user_defined_mode.unwrap_or(default_mode);
        let (notification_count, highlight_count) = self.unread_counts();

        ipc::RoomNotificationSettingsState {
            client_id: self.client_id.clone(),
            room_id: self.inner.room_id().to_string(),
            mode: crate::notifications::notification_setting_from_mode(user_defined_mode),
            default_push_rule: crate::notifications::push_rule_from_notification_mode(Some(
                default_mode,
            )),
            effective_push_rule: crate::notifications::push_rule_from_notification_mode(Some(
                effective_mode,
            )),
            unread_count: notification_count,
            notification_count,
            highlight_count,
            is_direct,
            is_encrypted,
            custom_sound_supported: false,
        }
    }

    pub async fn set_notification_setting(
        &self,
        setting: ipc::RoomNotificationModeSetting,
    ) -> Result<()> {
        let notification_settings = self.inner.client().notification_settings().await;
        match crate::notifications::notification_mode_from_setting(setting) {
            Some(mode) => {
                notification_settings
                    .set_room_notification_mode(self.inner.room_id(), mode)
                    .await?;
            }
            None => {
                notification_settings
                    .delete_user_defined_room_rules(self.inner.room_id())
                    .await?;
            }
        }
        Ok(())
    }

    pub async fn notification_state(&self) -> ipc::RoomNotificationState {
        let (notification_count, highlight_count) = self.unread_counts();
        ipc::RoomNotificationState {
            client_id: self.client_id.clone(),
            room_id: self.inner.room_id().to_string(),
            unread_count: notification_count,
            notification_count,
            highlight_count,
            is_direct: self.inner.is_direct().await.unwrap_or(false),
            push_rule: self.push_rule().await,
        }
    }

    /// Get a serializable summary of this room.
    pub async fn summary(&self) -> RoomSummary {
        summary::build_room_summary(self).await
    }

    /// Get a serializable summary using only locally cached room state (zero network requests).
    pub async fn local_summary(&self) -> RoomSummary {
        summary::build_local_room_summary(self).await
    }

    /// Whether the SDK's local event cache currently holds at least one event for this room.
    pub async fn has_cached_events(&self) -> bool {
        let client = self.inner.client();
        let Some(event_cache) = client.event_cache() else {
            return false;
        };
        let Ok((room_cache, _drop_handles)) = event_cache.room(self.inner.room_id()).await else {
            return false;
        };
        room_cache
            .events()
            .await
            .map(|events| !events.is_empty())
            .unwrap_or(false)
    }

    pub async fn upgrade(&self, new_version: &str) -> Result<String> {
        let new_version = RoomVersionId::try_from(new_version)
            .map_err(|_| crate::error::CoreError::msg("Invalid room version"))?;
        let old_room_id = self.inner.room_id().to_owned();
        let request = UpgradeRoomRequest::new(old_room_id.clone(), new_version);
        let client = self.inner.client();
        let response = client.send(request).await?;
        let replacement_room_id = response.replacement_room;
        upgrade::migrate_parent_space_children(&client, &old_room_id, &replacement_room_id).await;
        Ok(replacement_room_id.to_string())
    }

    /// Get active MatrixRTC memberships with their Matrix and LiveKit identities.
    pub async fn voice_participants(&self) -> Result<Vec<VoipRoomParticipant>> {
        Ok(collect_call_memberships(&self.inner)
            .await
            .into_iter()
            .map(|membership| VoipRoomParticipant {
                user_id: membership.user_id,
                device_id: membership.device_id,
                member_id: membership.member_id,
                participant_identity_hints: membership.participant_identity_hints,
            })
            .collect())
    }
}

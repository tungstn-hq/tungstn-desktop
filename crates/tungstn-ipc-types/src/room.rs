//! Room contracts exposed across the IPC boundary.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomType {
    Default,
    PhotoAlbum,
    Space,
    VoipRoom,
    Calendar,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomVisibility {
    Public,
    Private,
    Restricted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct Permissions {
    pub can_send_message: bool,
    pub can_edit_name: bool,
    pub can_edit_avatar: bool,
    pub can_edit_topic: bool,
    pub can_kick: bool,
    pub can_ban: bool,
    pub can_invite: bool,
    pub can_change_roles: bool,
    pub can_enable_e2ee: bool,
    pub can_change_visibility: bool,
    #[serde(default)]
    pub can_react: bool,
    #[serde(default)]
    pub can_pin_events: bool,
    #[serde(default)]
    pub can_redact_own: bool,
    pub can_redact_others: bool,
    pub can_edit_emoticons: bool,
    pub can_edit_children: bool,
    pub can_upgrade_room: bool,
    #[serde(default)]
    pub can_join_voice: bool,
}

impl Default for Permissions {
    fn default() -> Self {
        Self {
            can_send_message: true,
            can_edit_name: false,
            can_edit_avatar: false,
            can_edit_topic: false,
            can_kick: false,
            can_ban: false,
            can_invite: true,
            can_change_roles: false,
            can_enable_e2ee: false,
            can_change_visibility: false,
            can_react: false,
            can_pin_events: false,
            can_redact_own: false,
            can_redact_others: false,
            can_edit_emoticons: false,
            can_edit_children: false,
            can_upgrade_room: false,
            can_join_voice: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomModerationMember {
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub power_level: Option<i64>,
    pub reason: Option<String>,
    pub acted_by: Option<String>,
    pub acted_by_display_name: Option<String>,
    pub can_mute: bool,
    pub can_unmute: bool,
    pub can_ban: bool,
    pub can_unban: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomModerationState {
    pub muted_users: Vec<RoomModerationMember>,
    pub banned_users: Vec<RoomModerationMember>,
    pub message_send_power_level: i64,
    pub current_user_power_level: Option<i64>,
    pub can_change_power_levels: bool,
    pub can_ban_users: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPowerLevelUser {
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub power_level: i64,
    pub can_edit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPowerLevelEvent {
    pub event_type: String,
    pub power_level: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPowerLevelDefaults {
    pub users_default: i64,
    pub events_default: i64,
    pub state_default: i64,
    pub invite: i64,
    pub kick: i64,
    pub ban: i64,
    pub redact: i64,
    pub notifications_room: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPowerLevelState {
    pub defaults: RoomPowerLevelDefaults,
    pub events: Vec<RoomPowerLevelEvent>,
    pub users: Vec<RoomPowerLevelUser>,
    pub current_user_id: String,
    pub current_user_power_level: Option<i64>,
    pub creator_user_ids: Vec<String>,
    pub current_user_is_creator: bool,
    pub can_edit: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPowerLevelDefaultsPatch {
    pub users_default: Option<i64>,
    pub events_default: Option<i64>,
    pub state_default: Option<i64>,
    pub invite: Option<i64>,
    pub kick: Option<i64>,
    pub ban: Option<i64>,
    pub redact: Option<i64>,
    pub notifications_room: Option<i64>,
}

/// Linkage between Matrix rooms created by room upgrades.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomUpgradeRelation {
    pub predecessor_room_id: Option<String>,
    pub successor_room_id: Option<String>,
    pub successor_reason: Option<String>,
}

/// A normalized bridge protocol, network, or channel reference from bridge room state.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomBridgeReference {
    pub id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub external_url: Option<String>,
}

/// One Matrix bridge info state event attached to a room.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomBridgeStateEvent {
    pub event_type: String,
    pub state_key: String,
    pub sender: Option<String>,
    pub bridgebot: Option<String>,
    pub creator: Option<String>,
    pub protocol: Option<RoomBridgeReference>,
    pub network: Option<RoomBridgeReference>,
    pub channel: Option<RoomBridgeReference>,
}

/// Read-only bridge state shown by room settings.
#[derive(Debug, Clone, Default, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomBridgeState {
    pub events: Vec<RoomBridgeStateEvent>,
}

/// One answer option in a room poll history entry.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPollHistoryAnswer {
    pub id: String,
    pub text: String,
    pub vote_count: u64,
}

/// One poll summary in a room's poll history.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPollHistoryEntry {
    pub event_id: String,
    pub sender_id: String,
    pub timestamp: u64,
    pub question: String,
    pub answers: Vec<RoomPollHistoryAnswer>,
    pub response_count: u64,
    pub has_ended: bool,
}

/// Poll history availability for room settings.
#[derive(Debug, Clone, Default, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomPollHistoryState {
    pub is_supported: bool,
    pub polls: Vec<RoomPollHistoryEntry>,
}

/// The current user's membership state for a room preview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomMembership {
    Joined,
    Invited,
    Knocked,
    Left,
    Banned,
    Unknown,
}

/// Matrix join rule information reduced to stable UI-facing variants.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomJoinRule {
    Public,
    Invite,
    Knock,
    Restricted,
    KnockRestricted,
    Private,
    Custom,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomHistoryVisibility {
    WorldReadable,
    Shared,
    Invited,
    Joined,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomGuestAccess {
    CanJoin,
    Forbidden,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum RoomDirectoryVisibility {
    Public,
    Private,
    Unsupported,
    Unknown,
}

/// Lightweight room summary for the room list (crosses FFI boundary).
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomSummary {
    pub client_id: String,
    pub room_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub topic: Option<String>,
    pub permalink: Option<String>,
    pub room_version: Option<String>,
    pub upgrade: RoomUpgradeRelation,
    pub room_type: RoomType,
    pub membership: RoomMembership,
    pub is_encrypted: bool,
    pub is_direct: bool,
    pub invite_sender_id: Option<String>,
    pub can_invite: bool,
    pub unread_count: u64,
    pub highlight_count: u64,
    #[serde(default)]
    pub is_marked_unread: bool,
    pub last_event_timestamp: Option<u64>,
    pub last_event_preview: Option<String>,
    pub push_rule: crate::PushRule,
    pub member_count: u64,
}

/// User-selected attachment payload for sending into a Matrix room.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomAttachmentUpload {
    pub filename: String,
    pub mime_type: String,
    pub data: Vec<u8>,
}

/// Result of locally preparing (stripping metadata from) a staged attachment
/// before Matrix upload so the user can review removed/retained metadata.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct PreparedAttachmentPreview {
    pub mime_type: String,
    pub size: u64,
    /// Sensitive, local-only information for the pending attachment preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub metadata_removal: Option<ImageMetadataRemoval>,
}

/// Attachment media that has already been uploaded and can be sent as a room message.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomUploadedAttachment {
    pub filename: String,
    pub mime_type: String,
    pub size: u64,
    pub url: Option<String>,
    pub source_json: Option<String>,
    /// Thread uploads keep their source and destination together. Legacy room
    /// senders therefore receive no usable URL from a scoped upload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub thread_file: Option<ThreadFileSource>,
    /// Sensitive, local-only information for the pending attachment preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub metadata_removal: Option<ImageMetadataRemoval>,
}

#[derive(Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ThreadFileSource {
    pub destination: crate::TimelineView,
    pub url: Option<String>,
    pub source_json: Option<String>,
}

impl std::fmt::Debug for ThreadFileSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ThreadFileSource")
            .field("destination", &self.destination)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ImageMetadataRemoval {
    pub removed_count: u32,
    pub details: String,
    pub truncated: bool,
    pub retained_count: u32,
    pub retained_details: String,
    pub retained_truncated: bool,
}

impl std::fmt::Debug for ImageMetadataRemoval {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImageMetadataRemoval")
            .field("removed_count", &self.removed_count)
            .field("truncated", &self.truncated)
            .field("retained_count", &self.retained_count)
            .field("retained_truncated", &self.retained_truncated)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomAccessSettingsState {
    pub permissions: Permissions,
    pub join_rule: RoomJoinRule,
    pub join_rule_raw: Option<String>,
    pub guest_access: RoomGuestAccess,
    pub guest_access_raw: String,
    pub history_visibility: RoomHistoryVisibility,
    pub history_visibility_raw: String,
    pub canonical_alias: Option<String>,
    pub alt_aliases: Vec<String>,
    pub permalink: Option<String>,
    pub directory_visibility: RoomDirectoryVisibility,
    pub directory_visibility_raw: Option<String>,
    pub directory_visibility_supported: bool,
    pub can_change_directory_visibility: bool,
    pub is_encrypted: bool,
}

/// Access information shown before joining or knocking on a room.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomAccessPreview {
    pub client_id: String,
    pub room_id: String,
    pub address: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub topic: Option<String>,
    pub room_type: RoomType,
    pub is_direct: bool,
    pub member_count: u64,
    pub membership: RoomMembership,
    pub join_rule: RoomJoinRule,
    pub join_rule_raw: Option<String>,
    pub allowed_room_ids: Vec<String>,
    pub can_join_restricted: bool,
}

/// A pending request from another user to join a knocked room.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct KnockRequestSummary {
    pub event_id: String,
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub reason: Option<String>,
    pub timestamp: Option<u64>,
    pub is_seen: bool,
}

/// Knock requests plus the current user's moderation capabilities.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomKnockRequests {
    pub requests: Vec<KnockRequestSummary>,
    pub can_accept: bool,
    pub can_decline: bool,
    pub can_ban: bool,
}

/// Request payload for creating a room or space from the UI.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct CreateRoomRequest {
    pub name: String,
    pub topic: Option<String>,
    pub room_type: RoomType,
    pub visibility: RoomVisibility,
    pub enable_e2ee: bool,
    pub room_alias_name: Option<String>,
    pub parent_space_id: Option<String>,
}

#[cfg(test)]
mod wire_contract_tests {
    use serde::{Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};

    use super::{RoomType, RoomVisibility};

    fn assert_round_trip<T>(wire: Value)
    where
        T: Serialize + DeserializeOwned,
    {
        let decoded =
            serde_json::from_value::<T>(wire.clone()).expect("deserialize room wire contract");
        assert_eq!(
            serde_json::to_value(decoded).expect("serialize room wire contract"),
            wire
        );
    }

    #[test]
    fn room_types_preserve_every_variant_spelling() {
        for wire in [
            json!("Default"),
            json!("PhotoAlbum"),
            json!("Space"),
            json!("VoipRoom"),
            json!("Calendar"),
        ] {
            assert_round_trip::<RoomType>(wire);
        }
    }

    #[test]
    fn room_visibilities_preserve_every_variant_spelling() {
        for wire in [json!("Public"), json!("Private"), json!("Restricted")] {
            assert_round_trip::<RoomVisibility>(wire);
        }
    }

    #[test]
    fn room_summary_round_trips_and_defaults_is_marked_unread() {
        let mut wire = json!({
            "client_id": "client-a",
            "room_id": "!room:example.org",
            "display_name": "General",
            "avatar_url": null,
            "topic": null,
            "permalink": null,
            "room_version": "11",
            "upgrade": {
                "predecessor_room_id": null,
                "successor_room_id": null,
                "successor_reason": null
            },
            "room_type": "Default",
            "membership": "Joined",
            "is_encrypted": false,
            "is_direct": false,
            "invite_sender_id": null,
            "can_invite": true,
            "unread_count": 0,
            "highlight_count": 0,
            "is_marked_unread": true,
            "last_event_timestamp": null,
            "last_event_preview": null,
            "push_rule": "Notify",
            "member_count": 2
        });
        assert_round_trip::<super::RoomSummary>(wire.clone());

        wire.as_object_mut()
            .expect("room summary is JSON object")
            .remove("is_marked_unread");
        let legacy: super::RoomSummary =
            serde_json::from_value(wire).expect("legacy room summary without is_marked_unread");
        assert!(!legacy.is_marked_unread);
    }
}

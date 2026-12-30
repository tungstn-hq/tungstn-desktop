//! Space contracts exposed across the IPC boundary.

use serde::{Deserialize, Serialize};

use crate::{
    Permissions, RoomDirectoryVisibility, RoomJoinRule, RoomMembership, RoomType,
    RoomUpgradeRelation,
};

/// Summary of a space for the sidebar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceSummary {
    pub client_id: String,
    pub space_id: String,
    pub display_name: String,
    pub order: Option<String>,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
    pub topic: Option<String>,
    pub permalink: Option<String>,
    pub room_version: Option<String>,
    pub upgrade: RoomUpgradeRelation,
    pub membership: RoomMembership,
}

/// An ordered root and its visible direct subspaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceRailGroup {
    pub parent: SpaceSummary,
    pub children: Vec<SpaceSummary>,
}

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
pub struct RailUnreadCounts {
    pub unread: u64,
    pub highlights: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceRailBadges {
    pub home: RailUnreadCounts,
    pub other_rooms: RailUnreadCounts,
    pub has_other_rooms: bool,
    pub spaces: std::collections::BTreeMap<String, RailUnreadCounts>,
    pub folders: std::collections::BTreeMap<String, RailUnreadCounts>,
    #[serde(default)]
    pub space_notifications: std::collections::BTreeMap<String, crate::SpaceNotificationSummary>,
}

/// Counts are independently revisioned so an ordinary message only transports badges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceRailBadgeSnapshot {
    pub client_id: String,
    pub generation: u64,
    pub revision: u64,
    pub badges: SpaceRailBadges,
}

/// Ready-to-render, replayable projection of one authenticated runtime.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceRailSnapshot {
    pub client_id: String,
    pub generation: u64,
    pub revision: u64,
    pub groups: Vec<SpaceRailGroup>,
    pub provisional_parents: Vec<String>,
    pub badge_snapshot: SpaceRailBadgeSnapshot,
}

/// SDK UI-owned room filter for one joined space navigation scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceRoomFilter {
    pub client_id: String,
    pub space_id: String,
    pub room_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum SpaceJoinRule {
    Public,
    Invite,
    Knock,
    Private,
    Restricted,
    KnockRestricted,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum SpaceHistoryVisibility {
    WorldReadable,
    Shared,
    Invited,
    Joined,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum SpaceGuestAccess {
    CanJoin,
    Forbidden,
    Custom,
}

/// Pagination state for one SDK-owned immediate-child space branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum SpaceBranchPagination {
    Idle { end_reached: bool },
    Loading,
}

/// One SDK-projected room or subspace in a space branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceBranchRoom {
    pub room_id: String,
    pub canonical_alias: Option<String>,
    pub name: Option<String>,
    pub display_name: String,
    pub topic: Option<String>,
    pub avatar_url: Option<String>,
    pub room_type: RoomType,
    pub num_joined_members: u64,
    pub join_rule: RoomJoinRule,
    pub allowed_room_ids: Vec<String>,
    pub world_readable: Option<bool>,
    pub guest_can_join: bool,
    pub is_direct: Option<bool>,
    pub children_count: u64,
    pub membership: RoomMembership,
    pub via: Vec<String>,
    pub suggested: bool,
}

/// Current state of one SDK-owned immediate-child space branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceBranchSnapshot {
    pub client_id: String,
    pub branch_id: String,
    pub space_id: String,
    pub revision: u64,
    pub space: SpaceBranchRoom,
    pub rooms: Vec<SpaceBranchRoom>,
    pub pagination: SpaceBranchPagination,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SpaceSettingsState {
    pub permissions: Permissions,
    pub join_rule: SpaceJoinRule,
    pub join_rule_raw: Option<String>,
    pub guest_access: SpaceGuestAccess,
    pub guest_access_raw: String,
    pub history_visibility: SpaceHistoryVisibility,
    pub history_visibility_raw: String,
    pub canonical_alias: Option<String>,
    pub alt_aliases: Vec<String>,
    pub permalink: Option<String>,
    pub directory_visibility: RoomDirectoryVisibility,
    pub directory_visibility_raw: Option<String>,
    pub directory_visibility_supported: bool,
    pub can_change_directory_visibility: bool,
    pub room_version: Option<String>,
    pub room_type: Option<String>,
    pub upgrade: RoomUpgradeRelation,
    pub member_count: u64,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::{SpaceNotificationMode, SpaceNotificationSummary};

    use super::SpaceRailBadges;

    #[test]
    fn space_rail_badges_defaults_missing_space_notifications_and_round_trips() {
        let legacy: SpaceRailBadges = serde_json::from_value(json!({
            "home": { "unread": 1, "highlights": 0 },
            "other_rooms": { "unread": 0, "highlights": 0 },
            "has_other_rooms": false,
            "spaces": {},
            "folders": {}
        }))
        .expect("legacy SpaceRailBadges should deserialize");
        assert!(legacy.space_notifications.is_empty());

        let populated_wire = json!({
            "home": { "unread": 1, "highlights": 0 },
            "other_rooms": { "unread": 2, "highlights": 1 },
            "has_other_rooms": true,
            "spaces": { "!s:example.org": { "unread": 3, "highlights": 1 } },
            "folders": { "!s:example.org": { "unread": 3, "highlights": 1 } },
            "space_notifications": {
                "!s:example.org": {
                    "mode": "MentionsOnly",
                    "joined_room_count": 2,
                    "all_default": false
                }
            }
        });
        let decoded: SpaceRailBadges =
            serde_json::from_value(populated_wire.clone()).expect("deserialize SpaceRailBadges");
        assert_eq!(
            decoded.space_notifications.get("!s:example.org"),
            Some(&SpaceNotificationSummary {
                mode: SpaceNotificationMode::MentionsOnly,
                joined_room_count: 2,
                all_default: false,
            })
        );
        assert_eq!(
            serde_json::to_value(decoded).expect("serialize SpaceRailBadges"),
            populated_wire
        );
    }
}

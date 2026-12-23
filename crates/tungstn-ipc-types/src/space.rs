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

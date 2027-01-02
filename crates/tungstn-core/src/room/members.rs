mod moderation;
mod power_level_tags;
mod power_levels;

use std::collections::HashMap;

use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::room::RoomMemberRole;
use matrix_sdk::ruma::events::room::member::MembershipState;
use matrix_sdk::ruma::events::room::power_levels::UserPowerLevel;
use matrix_sdk::ruma::events::{MessageLikeEventType, StateEventType};
use matrix_sdk::ruma::{OwnedUserId, int};

pub use self::power_level_tags::{MAX_TAG_ICON_BYTES, ensure_tag_icon_size};
pub(crate) use self::power_level_tags::{
    clear_power_level_tags_miss_cache, clear_power_level_tags_miss_cache_for_client,
};
use self::power_levels::user_power_level_i64;
use crate::client::ClientId;
use crate::error::Result;
use crate::matrix_ops::{room_members_via_ops, room_permissions_via_ops};
use crate::models::member::{MemberInfo, MemberPresence, MemberRole};
use crate::models::permissions::Permissions;
use crate::room::{ROOM_IMAGE_PACK_EVENT_TYPES, RoomMembership};

/// Focused room membership and power-level API.
///
/// `RoomHandle` keeps compatibility wrappers for existing callers, while new
/// code should prefer obtaining this object via `RoomHandle::room_members()`.
pub struct RoomMembers {
    pub(crate) client_id: ClientId,
    pub(crate) room: MatrixRoom,
}

impl RoomMembers {
    pub(crate) fn from_matrix_room(client_id: ClientId, room: MatrixRoom) -> Self {
        Self { client_id, room }
    }

    /// Client id that owns this room membership view.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Matrix room id for this membership view.
    pub fn room_id(&self) -> String {
        self.room.room_id().to_string()
    }

    /// Get the member list (cached if available).
    pub async fn members(&self) -> Result<Vec<MemberInfo>> {
        room_members_via_ops(&self.room).await
    }

    /// Get the current user's permissions in this room.
    pub async fn permissions(&self) -> Permissions {
        room_permissions_via_ops(&self.room).await
    }

    /// Update a room member's role by changing their Matrix power level.
    pub async fn set_member_role(&self, user_id: &str, role: MemberRole) -> Result<()> {
        let user_id: OwnedUserId = user_id.parse()?;
        let users_default = self.room.power_levels_or_default().await.users_default;
        let power_level = match role {
            MemberRole::Administrator => int!(100),
            MemberRole::Moderator => int!(50),
            MemberRole::Member => users_default,
        };

        self.room
            .update_power_levels(vec![(&user_id, power_level)])
            .await?;
        Ok(())
    }
}

fn map_member_role(role: RoomMemberRole) -> MemberRole {
    match role {
        RoomMemberRole::Administrator | RoomMemberRole::Creator => MemberRole::Administrator,
        RoomMemberRole::Moderator => MemberRole::Moderator,
        _ => MemberRole::Member,
    }
}

fn map_member_membership(membership: &MembershipState) -> RoomMembership {
    match membership {
        MembershipState::Join => RoomMembership::Joined,
        MembershipState::Invite => RoomMembership::Invited,
        MembershipState::Knock => RoomMembership::Knocked,
        MembershipState::Leave => RoomMembership::Left,
        MembershipState::Ban => RoomMembership::Banned,
        _ => RoomMembership::Unknown,
    }
}

fn member_map_entry(
    user_id: String,
    display_name: Option<String>,
    avatar_url: Option<String>,
) -> (String, (String, Option<String>)) {
    let name = display_name.unwrap_or_else(|| user_id.clone());
    (user_id, (name, avatar_url))
}

fn member_info_from_parts(
    user_id: String,
    display_name: Option<String>,
    avatar_url: Option<String>,
    role: RoomMemberRole,
    power_level: UserPowerLevel,
    membership: &MembershipState,
) -> MemberInfo {
    let is_creator = matches!(power_level, UserPowerLevel::Infinite);
    MemberInfo {
        user_id,
        display_name,
        avatar_url,
        role: map_member_role(role),
        presence: MemberPresence::Unknown,
        power_level: if is_creator {
            None
        } else {
            user_power_level_i64(power_level)
        },
        is_creator,
        membership: map_member_membership(membership),
    }
}

fn map_member_info(member: matrix_sdk::room::RoomMember) -> MemberInfo {
    let power_level = member.power_level();
    member_info_from_parts(
        member.user_id().to_string(),
        member.display_name().map(|value| value.to_string()),
        member
            .avatar_url()
            .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
        member.suggested_role_for_power_level(),
        power_level,
        member.membership(),
    )
}

pub(super) fn privileged_creator_user_ids(room: &MatrixRoom) -> Vec<OwnedUserId> {
    let privileges_creators = room
        .version()
        .and_then(|version| version.rules())
        .is_some_and(|rules| rules.authorization.explicitly_privilege_room_creators);
    if !privileges_creators {
        return Vec::new();
    }
    let mut creators = room.creators().unwrap_or_default();
    creators.sort();
    creators.dedup();
    creators
}

pub(crate) async fn room_members_from_matrix_room(room: &MatrixRoom) -> Result<Vec<MemberInfo>> {
    let members = room.members(matrix_sdk::RoomMemberships::ACTIVE).await?;
    Ok(members.into_iter().map(map_member_info).collect())
}

pub(crate) fn permissions_from_power_levels(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    user_id: &matrix_sdk::ruma::UserId,
    is_encrypted: bool,
) -> Permissions {
    let message_type = if is_encrypted {
        MessageLikeEventType::RoomEncrypted
    } else {
        MessageLikeEventType::RoomMessage
    };
    Permissions {
        can_send_message: power_levels.user_can_send_message(user_id, message_type),
        can_edit_name: power_levels.user_can_send_state(user_id, StateEventType::RoomName),
        can_edit_avatar: power_levels.user_can_send_state(user_id, StateEventType::RoomAvatar),
        can_edit_topic: power_levels.user_can_send_state(user_id, StateEventType::RoomTopic),
        can_kick: power_levels.user_can_kick(user_id),
        can_ban: power_levels.user_can_ban(user_id),
        can_invite: power_levels.user_can_invite(user_id),
        can_change_roles: power_levels
            .user_can_send_state(user_id, StateEventType::RoomPowerLevels),
        can_enable_e2ee: power_levels.user_can_send_state(user_id, StateEventType::RoomEncryption),
        can_change_visibility: power_levels
            .user_can_send_state(user_id, StateEventType::RoomJoinRules),
        can_react: power_levels.user_can_send_message(user_id, MessageLikeEventType::Reaction),
        can_pin_events: power_levels.user_can_send_state(user_id, StateEventType::RoomPinnedEvents),
        can_redact_own: power_levels.user_can_redact_own_event(user_id),
        can_redact_others: power_levels.user_can_redact_event_of_other(user_id),
        can_edit_emoticons: ROOM_IMAGE_PACK_EVENT_TYPES.iter().any(|event_type| {
            power_levels.user_can_send_state(user_id, StateEventType::from(*event_type))
        }),
        can_edit_children: power_levels.user_can_send_state(user_id, StateEventType::SpaceChild),
        can_upgrade_room: power_levels.user_can_send_state(user_id, StateEventType::RoomTombstone),
        can_join_voice: power_levels.user_can_send_state(user_id, StateEventType::CallMember),
    }
}

pub(crate) async fn build_member_map_for_room(
    room: &MatrixRoom,
) -> HashMap<String, (String, Option<String>)> {
    match room.members(matrix_sdk::RoomMemberships::ACTIVE).await {
        Ok(members) => members
            .into_iter()
            .map(|member| {
                member_map_entry(
                    member.user_id().to_string(),
                    member.display_name().map(|value| value.to_string()),
                    member.avatar_url().and_then(|url| {
                        crate::media::validated_mxc(url.as_str()).map(str::to_owned)
                    }),
                )
            })
            .collect(),
        Err(error) => {
            tracing::warn!("Failed to fetch room members for name resolution: {error}");
            HashMap::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        map_member_membership, map_member_role, member_info_from_parts, member_map_entry,
        permissions_from_power_levels,
    };

    use crate::models::member::{MemberPresence, MemberRole};
    use crate::room::RoomMembership;
    use matrix_sdk::room::RoomMemberRole;
    use matrix_sdk::ruma::events::room::member::MembershipState;
    use matrix_sdk::ruma::events::room::power_levels::{
        RoomPowerLevels, RoomPowerLevelsSource, UserPowerLevel,
    };
    use matrix_sdk::ruma::room_version_rules::AuthorizationRules;
    use matrix_sdk::ruma::{int, owned_user_id};

    #[test]
    fn maps_privileged_matrix_roles_to_member_roles() {
        assert_eq!(
            map_member_role(RoomMemberRole::Administrator),
            MemberRole::Administrator
        );
        assert_eq!(
            map_member_role(RoomMemberRole::Creator),
            MemberRole::Administrator
        );
        assert_eq!(
            map_member_role(RoomMemberRole::Moderator),
            MemberRole::Moderator
        );
    }

    #[test]
    fn defaults_other_matrix_roles_to_member() {
        assert_eq!(map_member_role(RoomMemberRole::User), MemberRole::Member);
    }

    #[test]
    fn member_map_entry_falls_back_to_user_id_when_display_name_missing() {
        let (user_id, (name, avatar_url)) = member_map_entry(
            "@alice:example.com".to_owned(),
            None,
            Some("mxc://avatar".to_owned()),
        );

        assert_eq!(user_id, "@alice:example.com");
        assert_eq!(name, "@alice:example.com");
        assert_eq!(avatar_url.as_deref(), Some("mxc://avatar"));
    }

    #[test]
    fn maps_every_matrix_membership_state_to_room_membership() {
        assert_eq!(
            map_member_membership(&MembershipState::Join),
            RoomMembership::Joined
        );
        assert_eq!(
            map_member_membership(&MembershipState::Invite),
            RoomMembership::Invited
        );
        assert_eq!(
            map_member_membership(&MembershipState::Knock),
            RoomMembership::Knocked
        );
        assert_eq!(
            map_member_membership(&MembershipState::Leave),
            RoomMembership::Left
        );
        assert_eq!(
            map_member_membership(&MembershipState::Ban),
            RoomMembership::Banned
        );
        assert_eq!(
            map_member_membership(&MembershipState::from("org.example.custom")),
            RoomMembership::Unknown
        );
    }

    #[test]
    fn member_info_from_parts_preserves_profile_fields_and_defaults_presence() {
        let member = member_info_from_parts(
            "@alice:example.com".to_owned(),
            Some("Alice".to_owned()),
            Some("mxc://avatar".to_owned()),
            RoomMemberRole::Moderator,
            UserPowerLevel::Int(int!(50)),
            &MembershipState::Join,
        );

        assert_eq!(member.user_id, "@alice:example.com");
        assert_eq!(member.display_name.as_deref(), Some("Alice"));
        assert_eq!(member.avatar_url.as_deref(), Some("mxc://avatar"));
        assert_eq!(member.role, MemberRole::Moderator);
        assert_eq!(member.presence, MemberPresence::Unknown);
        assert_eq!(member.power_level, Some(50));
        assert!(!member.is_creator);
        assert_eq!(member.membership, RoomMembership::Joined);

        let invited = member_info_from_parts(
            "@bob:example.com".to_owned(),
            None,
            None,
            RoomMemberRole::User,
            UserPowerLevel::Int(int!(0)),
            &MembershipState::Invite,
        );
        assert_eq!(invited.membership, RoomMembership::Invited);
    }

    #[test]
    fn room_v12_creator_can_manage_member_roles_without_changing_self() {
        let creator = owned_user_id!("@creator:example.org");
        let power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V12,
            vec![creator.clone()],
        );

        assert!(!power_levels.user_can_change_user_power_level(&creator, &creator));
        assert!(permissions_from_power_levels(&power_levels, &creator, false).can_change_roles);

        let creator_member = member_info_from_parts(
            creator.to_string(),
            Some("Creator".to_owned()),
            None,
            RoomMemberRole::Creator,
            power_levels.for_user(&creator),
            &MembershipState::Join,
        );
        assert_eq!(creator_member.role, MemberRole::Administrator);
        assert_eq!(creator_member.power_level, None);
        assert!(creator_member.is_creator);
        assert_eq!(creator_member.membership, RoomMembership::Joined);
    }

    #[test]
    fn default_member_cannot_manage_member_roles() {
        let member = owned_user_id!("@member:example.org");
        let power_levels =
            RoomPowerLevels::new(RoomPowerLevelsSource::None, &AuthorizationRules::V12, []);

        assert!(!permissions_from_power_levels(&power_levels, &member, false).can_change_roles);
    }

    #[test]
    fn posting_uses_the_power_level_of_the_event_sent_to_the_room() {
        use matrix_sdk::ruma::{events::TimelineEventType, int};
        let member = owned_user_id!("@member:example.org");
        let mut levels =
            RoomPowerLevels::new(RoomPowerLevelsSource::None, &AuthorizationRules::V11, []);
        levels
            .events
            .insert(TimelineEventType::RoomEncrypted, int!(50));
        assert!(permissions_from_power_levels(&levels, &member, false).can_send_message);
        assert!(!permissions_from_power_levels(&levels, &member, true).can_send_message);
        levels.events.clear();
        levels
            .events
            .insert(TimelineEventType::RoomMessage, int!(50));
        assert!(!permissions_from_power_levels(&levels, &member, false).can_send_message);
        assert!(permissions_from_power_levels(&levels, &member, true).can_send_message);
    }

    #[test]
    fn can_join_voice_tracks_call_member_state_power_level_and_mutes() {
        use matrix_sdk::ruma::events::TimelineEventType;

        let member = owned_user_id!("@member:example.org");
        let muted = owned_user_id!("@muted:example.org");
        let moderator = owned_user_id!("@mod:example.org");
        let mut levels =
            RoomPowerLevels::new(RoomPowerLevelsSource::None, &AuthorizationRules::V11, []);
        levels.users.insert(muted.clone(), int!(-1));
        levels.users.insert(moderator.clone(), int!(50));

        // Without an override, org.matrix.msc3401.call.member inherits state_default (50).
        assert!(!permissions_from_power_levels(&levels, &member, false).can_join_voice);
        assert!(!permissions_from_power_levels(&levels, &muted, false).can_join_voice);
        assert!(permissions_from_power_levels(&levels, &moderator, false).can_join_voice);

        // With call.member set to 0, regular members can join while muted users (-1) remain blocked.
        levels.events.insert(TimelineEventType::CallMember, int!(0));
        assert!(permissions_from_power_levels(&levels, &member, false).can_join_voice);
        assert!(!permissions_from_power_levels(&levels, &muted, false).can_join_voice);
        assert!(permissions_from_power_levels(&levels, &moderator, false).can_join_voice);

        // Room v12 privileged creators always retain permission to join voice even with high thresholds.
        let creator = owned_user_id!("@creator:example.org");
        let mut v12_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V12,
            vec![creator.clone()],
        );
        assert!(permissions_from_power_levels(&v12_levels, &creator, false).can_join_voice);
        v12_levels
            .events
            .insert(TimelineEventType::CallMember, int!(100));
        assert!(permissions_from_power_levels(&v12_levels, &creator, false).can_join_voice);
        assert!(!permissions_from_power_levels(&v12_levels, &member, false).can_join_voice);
    }

    #[test]
    fn can_edit_emoticons_accepts_any_of_the_three_room_image_pack_event_types() {
        use crate::room::{
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE, LEGACY_ROOM_EMOTES_EVENT_TYPE,
            ROOM_IMAGE_PACK_EVENT_TYPE,
        };
        use matrix_sdk::ruma::events::TimelineEventType;

        let member = owned_user_id!("@member:example.org");
        let base_levels = || {
            let mut levels =
                RoomPowerLevels::new(RoomPowerLevelsSource::None, &AuthorizationRules::V11, []);
            levels.state_default = int!(50);
            levels.users.insert(member.clone(), int!(10));
            levels
        };

        // None permitted when all inherit state_default (50) > user PL (10).
        assert!(!permissions_from_power_levels(&base_levels(), &member, false).can_edit_emoticons);

        // Permitting any single event type enables `can_edit_emoticons`.
        for allowed_type in [
            ROOM_IMAGE_PACK_EVENT_TYPE,
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
        ] {
            let mut levels = base_levels();
            levels
                .events
                .insert(TimelineEventType::from(allowed_type), int!(10));
            assert!(
                permissions_from_power_levels(&levels, &member, false).can_edit_emoticons,
                "allowing only {allowed_type} must enable can_edit_emoticons"
            );
        }
    }
}

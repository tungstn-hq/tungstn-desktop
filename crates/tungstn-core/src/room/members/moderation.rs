use std::collections::HashMap;

use matrix_sdk::RoomMemberships;
use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::events::room::power_levels::UserPowerLevel;
use matrix_sdk::ruma::events::{StateEventType, TimelineEventType};
use matrix_sdk::ruma::{Int, OwnedUserId, UserId};

use super::power_levels::{power_level_i64, user_power_level_i64};
use super::{RoomMembers, build_member_map_for_room};
use crate::error::{CoreError, Result};
use crate::room::{RoomModerationMember, RoomModerationState};

impl RoomMembers {
    pub async fn moderation_state(&self) -> Result<RoomModerationState> {
        moderation_state_from_matrix_room(&self.room).await
    }

    pub async fn mute_user(&self, user_id: &str) -> Result<()> {
        let power_levels = self.room.power_levels_or_default().await;
        let mute_power_level = message_send_power_level(&power_levels)
            .checked_sub(1)
            .ok_or_else(|| CoreError::msg("Cannot mute below the current message threshold"))?;

        self.set_user_power_level(user_id, Some(mute_power_level))
            .await
    }

    pub async fn unmute_user(&self, user_id: &str) -> Result<()> {
        let power_levels = self.room.power_levels_or_default().await;
        self.set_user_power_level(user_id, Some(message_send_power_level(&power_levels)))
            .await
    }

    pub async fn kick_user(&self, user_id: &str, reason: Option<&str>) -> Result<()> {
        let user_id: OwnedUserId = user_id.parse()?;
        let power_levels = self.room.power_levels_or_default().await;
        if !power_levels.user_can_kick_user(self.room.own_user_id(), &user_id) {
            return Err(CoreError::msg("You cannot kick this user"));
        }

        self.room.kick_user(&user_id, reason).await?;
        Ok(())
    }

    pub async fn ban_user(&self, user_id: &str, reason: Option<&str>) -> Result<()> {
        let user_id: OwnedUserId = user_id.parse()?;
        let power_levels = self.room.power_levels_or_default().await;
        if !power_levels.user_can_ban_user(self.room.own_user_id(), &user_id) {
            return Err(CoreError::msg("You cannot ban this user"));
        }

        self.room.ban_user(&user_id, reason).await?;
        Ok(())
    }

    pub async fn unban_user(&self, user_id: &str) -> Result<()> {
        let user_id: OwnedUserId = user_id.parse()?;
        let power_levels = self.room.power_levels_or_default().await;
        if !power_levels.user_can_ban(self.room.own_user_id()) {
            return Err(CoreError::msg("You cannot unban users in this room"));
        }

        self.room.unban_user(&user_id, None).await?;
        Ok(())
    }
}

fn message_send_power_level(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
) -> i64 {
    power_levels
        .events
        .get(&TimelineEventType::from("m.room.message"))
        .copied()
        .unwrap_or(power_levels.events_default)
        .into()
}

fn can_change_target_power_level(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    own_user_id: &UserId,
    target_user_id: &UserId,
) -> bool {
    target_user_id != own_user_id
        && power_levels.user_can_change_user_power_level(own_user_id, target_user_id)
}

fn member_map_lookup(
    member_map: &HashMap<String, (String, Option<String>)>,
    user_id: &str,
) -> (Option<String>, Option<String>) {
    member_map
        .get(user_id)
        .map(|(display_name, avatar_url)| (Some(display_name.clone()), avatar_url.clone()))
        .unwrap_or((None, None))
}

fn acted_by_display_name(
    member_map: &HashMap<String, (String, Option<String>)>,
    user_id: Option<&str>,
) -> Option<String> {
    user_id.and_then(|user_id| {
        member_map
            .get(user_id)
            .map(|(display_name, _)| display_name.clone())
    })
}

fn muted_member_from_power_level(
    own_user_id: &UserId,
    target_user_id: &UserId,
    power_level: Int,
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    member_map: &HashMap<String, (String, Option<String>)>,
) -> RoomModerationMember {
    let user_id = target_user_id.to_string();
    let (display_name, avatar_url) = member_map_lookup(member_map, &user_id);
    let can_change = can_change_target_power_level(power_levels, own_user_id, target_user_id);

    RoomModerationMember {
        user_id,
        display_name,
        avatar_url,
        power_level: Some(power_level_i64(power_level)),
        reason: None,
        acted_by: None,
        acted_by_display_name: None,
        can_mute: false,
        can_unmute: can_change,
        can_ban: power_levels.user_can_ban_user(own_user_id, target_user_id),
        can_unban: false,
    }
}

fn banned_member_from_room_member(
    own_user_id: &UserId,
    member: matrix_sdk::room::RoomMember,
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    member_map: &HashMap<String, (String, Option<String>)>,
) -> RoomModerationMember {
    banned_member_from_parts(
        own_user_id,
        member.user_id(),
        member.display_name().map(ToOwned::to_owned),
        member
            .avatar_url()
            .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
        member.power_level(),
        member.event().reason().map(ToOwned::to_owned),
        Some(member.event().sender().to_string()),
        power_levels,
        member_map,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "explicit member-event fields keep the SDK-to-moderation projection visible at this private boundary"
)]
fn banned_member_from_parts(
    own_user_id: &UserId,
    user_id: &UserId,
    display_name: Option<String>,
    avatar_url: Option<String>,
    power_level: UserPowerLevel,
    reason: Option<String>,
    acted_by: Option<String>,
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    member_map: &HashMap<String, (String, Option<String>)>,
) -> RoomModerationMember {
    let acted_by_display_name = acted_by_display_name(member_map, acted_by.as_deref());

    RoomModerationMember {
        user_id: user_id.to_string(),
        display_name,
        avatar_url,
        power_level: user_power_level_i64(power_level),
        reason,
        acted_by,
        acted_by_display_name,
        can_mute: false,
        can_unmute: false,
        can_ban: false,
        can_unban: user_id != own_user_id && power_levels.user_can_ban(own_user_id),
    }
}

fn moderation_state_from_parts(
    own_user_id: &UserId,
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    member_map: HashMap<String, (String, Option<String>)>,
    mut banned_users: Vec<RoomModerationMember>,
) -> RoomModerationState {
    let message_send_power_level = message_send_power_level(power_levels);
    let can_change_power_levels =
        power_levels.user_can_send_state(own_user_id, StateEventType::RoomPowerLevels);
    let can_ban_users = power_levels.user_can_ban(own_user_id);
    let mut muted_users = power_levels
        .users
        .iter()
        .filter(|(_, power_level)| power_level_i64(**power_level) < message_send_power_level)
        .map(|(user_id, power_level)| {
            muted_member_from_power_level(
                own_user_id,
                user_id,
                *power_level,
                power_levels,
                &member_map,
            )
        })
        .collect::<Vec<_>>();

    muted_users.sort_by(|left, right| left.user_id.cmp(&right.user_id));
    banned_users.sort_by(|left, right| left.user_id.cmp(&right.user_id));

    RoomModerationState {
        muted_users,
        banned_users,
        message_send_power_level,
        current_user_power_level: user_power_level_i64(power_levels.for_user(own_user_id)),
        can_change_power_levels,
        can_ban_users,
    }
}

async fn moderation_state_from_matrix_room(room: &MatrixRoom) -> Result<RoomModerationState> {
    let power_levels = room.power_levels_or_default().await;
    let member_map = build_member_map_for_room(room).await;
    let banned_users = room
        .members(RoomMemberships::BAN)
        .await?
        .into_iter()
        .map(|member| {
            banned_member_from_room_member(room.own_user_id(), member, &power_levels, &member_map)
        })
        .collect();

    Ok(moderation_state_from_parts(
        room.own_user_id(),
        &power_levels,
        member_map,
        banned_users,
    ))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use matrix_sdk::ruma::events::TimelineEventType;
    use matrix_sdk::ruma::events::room::power_levels::{
        RoomPowerLevels, RoomPowerLevelsSource, UserPowerLevel,
    };
    use matrix_sdk::ruma::room_version_rules::AuthorizationRules;
    use matrix_sdk::ruma::{int, owned_user_id};

    use super::{banned_member_from_parts, message_send_power_level, moderation_state_from_parts};

    #[test]
    fn message_send_power_level_prefers_room_message_event_threshold() {
        let admin = owned_user_id!("@admin:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );
        power_levels.events_default = int!(25);
        power_levels
            .events
            .insert(TimelineEventType::from("m.room.message"), int!(10));

        assert_eq!(message_send_power_level(&power_levels), 10);
    }

    #[test]
    fn message_send_power_level_falls_back_to_events_default() {
        let admin = owned_user_id!("@admin:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );
        power_levels.events_default = int!(25);

        assert_eq!(message_send_power_level(&power_levels), 25);
    }

    #[test]
    fn message_send_power_level_defaults_to_zero() {
        let admin = owned_user_id!("@admin:example.org");
        let power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );

        assert_eq!(message_send_power_level(&power_levels), 0);
    }

    #[test]
    fn moderation_state_lists_users_below_message_threshold_as_muted() {
        let admin = owned_user_id!("@admin:example.org");
        let alice = owned_user_id!("@alice:example.org");
        let bob = owned_user_id!("@bob:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin.clone()],
        );
        power_levels
            .events
            .insert(TimelineEventType::from("m.room.message"), int!(10));
        power_levels.users.insert(alice.clone(), int!(9));
        power_levels.users.insert(bob, int!(10));

        let state = moderation_state_from_parts(
            &admin,
            &power_levels,
            HashMap::from([(alice.to_string(), ("Alice".to_owned(), None))]),
            Vec::new(),
        );

        assert_eq!(state.message_send_power_level, 10);
        assert_eq!(state.current_user_power_level, Some(100));
        assert!(state.can_change_power_levels);
        assert!(state.can_ban_users);
        assert_eq!(state.muted_users.len(), 1);
        assert_eq!(state.muted_users[0].user_id, "@alice:example.org");
        assert_eq!(state.muted_users[0].display_name.as_deref(), Some("Alice"));
        assert_eq!(state.muted_users[0].power_level, Some(9));
        assert!(state.muted_users[0].can_unmute);
    }

    #[test]
    fn banned_member_extraction_preserves_reason_and_actor_display_name() {
        let admin = owned_user_id!("@admin:example.org");
        let alice = owned_user_id!("@alice:example.org");
        let moderator = owned_user_id!("@moderator:example.org");
        let power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin.clone()],
        );
        let member_map = HashMap::from([(
            moderator.to_string(),
            ("Moderator".to_owned(), Some("mxc://moderator".to_owned())),
        )]);

        let member = banned_member_from_parts(
            &admin,
            &alice,
            Some("Alice".to_owned()),
            Some("mxc://alice".to_owned()),
            UserPowerLevel::Int(int!(0)),
            Some("spam".to_owned()),
            Some(moderator.to_string()),
            &power_levels,
            &member_map,
        );

        assert_eq!(member.user_id, "@alice:example.org");
        assert_eq!(member.display_name.as_deref(), Some("Alice"));
        assert_eq!(member.avatar_url.as_deref(), Some("mxc://alice"));
        assert_eq!(member.power_level, Some(0));
        assert_eq!(member.reason.as_deref(), Some("spam"));
        assert_eq!(member.acted_by.as_deref(), Some("@moderator:example.org"));
        assert_eq!(member.acted_by_display_name.as_deref(), Some("Moderator"));
        assert!(member.can_unban);
        assert!(!member.can_ban);
        assert!(!member.can_mute);
        assert!(!member.can_unmute);
    }
}

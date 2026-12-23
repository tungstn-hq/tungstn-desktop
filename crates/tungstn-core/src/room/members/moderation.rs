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
        let target_user_id: OwnedUserId = user_id.parse()?;
        let power_levels = self.room.power_levels_or_default().await;
        if !can_change_target_power_level(&power_levels, self.room.own_user_id(), &target_user_id) {
            return Err(CoreError::msg("You cannot mute this user"));
        }
        let mute_power_level =
            message_send_power_level(&power_levels, self.room.encryption_state().is_encrypted())
                .checked_sub(1)
                .ok_or_else(|| CoreError::msg("Cannot mute below the current message threshold"))?;

        self.set_user_power_level(user_id, Some(mute_power_level))
            .await
    }

    pub async fn unmute_user(&self, user_id: &str) -> Result<()> {
        let target_user_id: OwnedUserId = user_id.parse()?;
        let power_levels = self.room.power_levels_or_default().await;
        let is_encrypted = self.room.encryption_state().is_encrypted();
        if !can_unmute_target_user(
            &power_levels,
            self.room.own_user_id(),
            &target_user_id,
            is_encrypted,
        ) {
            return Err(CoreError::msg("You cannot unmute this user"));
        }
        let target_power_level = unmute_target_power_level(&power_levels, is_encrypted);
        self.set_user_power_level(user_id, target_power_level).await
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
        if !can_unban_target_user(&power_levels, self.room.own_user_id(), &user_id) {
            return Err(CoreError::msg("You cannot unban this user"));
        }

        self.room.unban_user(&user_id, None).await?;
        Ok(())
    }
}

fn message_send_power_level(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    is_encrypted: bool,
) -> i64 {
    let event_type = if is_encrypted {
        TimelineEventType::RoomEncrypted
    } else {
        TimelineEventType::RoomMessage
    };
    power_levels
        .events
        .get(&event_type)
        .copied()
        .unwrap_or(power_levels.events_default)
        .into()
}

fn unmute_target_power_level(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    is_encrypted: bool,
) -> Option<i64> {
    let send_level = message_send_power_level(power_levels, is_encrypted);
    if power_level_i64(power_levels.users_default) >= send_level {
        None
    } else {
        Some(send_level)
    }
}

fn can_unban_target_user(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    own_user_id: &UserId,
    target_user_id: &UserId,
) -> bool {
    target_user_id != own_user_id && power_levels.user_can_unban_user(own_user_id, target_user_id)
}

fn can_change_target_power_level(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    own_user_id: &UserId,
    target_user_id: &UserId,
) -> bool {
    target_user_id != own_user_id
        && power_levels.user_can_change_user_power_level(own_user_id, target_user_id)
}

fn can_unmute_target_user(
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    own_user_id: &UserId,
    target_user_id: &UserId,
    is_encrypted: bool,
) -> bool {
    if !can_change_target_power_level(power_levels, own_user_id, target_user_id) {
        return false;
    }
    let Some(target_level) = unmute_target_power_level(power_levels, is_encrypted) else {
        return true;
    };
    match power_levels.for_user(own_user_id) {
        UserPowerLevel::Infinite => true,
        other => user_power_level_i64(other).is_some_and(|own_level| own_level >= target_level),
    }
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
    is_encrypted: bool,
    member_map: &HashMap<String, (String, Option<String>)>,
) -> RoomModerationMember {
    let user_id = target_user_id.to_string();
    let (display_name, avatar_url) = member_map_lookup(member_map, &user_id);
    let can_unmute =
        can_unmute_target_user(power_levels, own_user_id, target_user_id, is_encrypted);

    RoomModerationMember {
        user_id,
        display_name,
        avatar_url,
        power_level: Some(power_level_i64(power_level)),
        reason: None,
        acted_by: None,
        acted_by_display_name: None,
        can_mute: false,
        can_unmute,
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
        can_unban: can_unban_target_user(power_levels, own_user_id, user_id),
    }
}

fn moderation_state_from_parts(
    own_user_id: &UserId,
    power_levels: &matrix_sdk::ruma::events::room::power_levels::RoomPowerLevels,
    is_encrypted: bool,
    member_map: HashMap<String, (String, Option<String>)>,
    mut banned_users: Vec<RoomModerationMember>,
) -> RoomModerationState {
    let message_send_power_level = message_send_power_level(power_levels, is_encrypted);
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
                is_encrypted,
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
        room.encryption_state().is_encrypted(),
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

    use super::{
        banned_member_from_parts, can_unban_target_user, can_unmute_target_user,
        message_send_power_level, moderation_state_from_parts, unmute_target_power_level,
    };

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
            .insert(TimelineEventType::RoomMessage, int!(10));

        assert_eq!(message_send_power_level(&power_levels, false), 10);
        // Encrypted rooms ignore m.room.message and fall back to events_default when m.room.encrypted is unset.
        assert_eq!(message_send_power_level(&power_levels, true), 25);
    }

    #[test]
    fn message_send_power_level_uses_room_encrypted_for_encrypted_rooms() {
        let admin = owned_user_id!("@admin:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );
        power_levels.events_default = int!(0);
        power_levels
            .events
            .insert(TimelineEventType::RoomMessage, int!(10));
        power_levels
            .events
            .insert(TimelineEventType::RoomEncrypted, int!(50));

        assert_eq!(message_send_power_level(&power_levels, false), 10);
        assert_eq!(message_send_power_level(&power_levels, true), 50);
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

        assert_eq!(message_send_power_level(&power_levels, false), 25);
        assert_eq!(message_send_power_level(&power_levels, true), 25);
    }

    #[test]
    fn message_send_power_level_defaults_to_zero() {
        let admin = owned_user_id!("@admin:example.org");
        let power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );

        assert_eq!(message_send_power_level(&power_levels, false), 0);
        assert_eq!(message_send_power_level(&power_levels, true), 0);
    }

    #[test]
    fn unmute_target_power_level_restores_room_default_or_sets_announcement_threshold() {
        let admin = owned_user_id!("@admin:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );

        // Standard room: users_default (0) >= send_level (0) -> remove explicit mute entry.
        assert_eq!(unmute_target_power_level(&power_levels, false), None);
        assert_eq!(unmute_target_power_level(&power_levels, true), None);

        // Elevated default room: users_default (10) >= send_level (0) -> remove explicit entry.
        power_levels.users_default = int!(10);
        assert_eq!(unmute_target_power_level(&power_levels, false), None);

        // Announcement room (unencrypted): users_default (0) < m.room.message (50) -> set explicit 50.
        power_levels.users_default = int!(0);
        power_levels
            .events
            .insert(TimelineEventType::RoomMessage, int!(50));
        assert_eq!(unmute_target_power_level(&power_levels, false), Some(50));
        // Encrypted room with unset m.room.encrypted falls back to events_default (0) -> None.
        assert_eq!(unmute_target_power_level(&power_levels, true), None);

        // Announcement room (encrypted): users_default (0) < m.room.encrypted (25) -> set explicit 25.
        power_levels
            .events
            .insert(TimelineEventType::RoomEncrypted, int!(25));
        assert_eq!(unmute_target_power_level(&power_levels, true), Some(25));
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
            .insert(TimelineEventType::RoomMessage, int!(10));
        power_levels
            .events
            .insert(TimelineEventType::RoomEncrypted, int!(20));
        power_levels.users.insert(alice.clone(), int!(9));
        power_levels.users.insert(bob.clone(), int!(10));

        let unencrypted_state = moderation_state_from_parts(
            &admin,
            &power_levels,
            false,
            HashMap::from([(alice.to_string(), ("Alice".to_owned(), None))]),
            Vec::new(),
        );

        assert_eq!(unencrypted_state.message_send_power_level, 10);
        assert_eq!(unencrypted_state.current_user_power_level, Some(100));
        assert!(unencrypted_state.can_change_power_levels);
        assert!(unencrypted_state.can_ban_users);
        assert_eq!(unencrypted_state.muted_users.len(), 1);
        assert_eq!(
            unencrypted_state.muted_users[0].user_id,
            "@alice:example.org"
        );
        assert_eq!(
            unencrypted_state.muted_users[0].display_name.as_deref(),
            Some("Alice")
        );
        assert_eq!(unencrypted_state.muted_users[0].power_level, Some(9));
        assert!(unencrypted_state.muted_users[0].can_unmute);

        // In an encrypted room, bob (PL 10) is also below m.room.encrypted (20).
        let encrypted_state = moderation_state_from_parts(
            &admin,
            &power_levels,
            true,
            HashMap::from([
                (alice.to_string(), ("Alice".to_owned(), None)),
                (bob.to_string(), ("Bob".to_owned(), None)),
            ]),
            Vec::new(),
        );
        assert_eq!(encrypted_state.message_send_power_level, 20);
        assert_eq!(encrypted_state.muted_users.len(), 2);
        assert_eq!(encrypted_state.muted_users[1].user_id, "@bob:example.org");
    }

    #[test]
    fn unban_authorization_enforces_ban_kick_and_strictly_higher_power_level() {
        let creator = owned_user_id!("@creator:example.org");
        let co_creator = owned_user_id!("@co-creator:example.org");
        let admin = owned_user_id!("@admin:example.org");
        let mod_a = owned_user_id!("@mod-a:example.org");
        let mod_b = owned_user_id!("@mod-b:example.org");
        let member = owned_user_id!("@member:example.org");

        let mut v11 = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin.clone()],
        );
        v11.ban = int!(50);
        v11.kick = int!(75);
        v11.users.insert(mod_a.clone(), int!(50));
        v11.users.insert(mod_b.clone(), int!(50));

        // PL(mod_a) >= ban (50) is NOT sufficient when PL(mod_a) < kick (75).
        assert!(v11.user_can_ban(&mod_a));
        assert!(!can_unban_target_user(&v11, &mod_a, &member));

        // Once kick == 50, mod_a can unban member (PL 0) but NOT equal-PL peer mod_b or higher admin.
        v11.kick = int!(50);
        assert!(can_unban_target_user(&v11, &mod_a, &member));
        assert!(!can_unban_target_user(&v11, &mod_a, &mod_b));
        assert!(!can_unban_target_user(&v11, &mod_a, &admin));
        assert!(!can_unban_target_user(&v11, &mod_a, &mod_a));

        // PL(mod_a) >= kick (50) is NOT sufficient when PL(mod_a) < ban (75).
        v11.ban = int!(75);
        assert!(!can_unban_target_user(&v11, &mod_a, &member));

        // Room v12: privileged creator (Infinite) can unban PL 100 admin even when ban/kick == 100,
        // cannot unban another privileged creator, and non-creator admin cannot unban a creator.
        let mut v12 = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V12,
            vec![creator.clone(), co_creator.clone()],
        );
        v12.ban = int!(100);
        v12.kick = int!(100);
        v12.users.insert(admin.clone(), int!(100));

        assert!(can_unban_target_user(&v12, &creator, &admin));
        assert!(!can_unban_target_user(&v12, &creator, &co_creator));
        assert!(!can_unban_target_user(&v12, &admin, &creator));

        // banned_member_from_parts surfaces the exact same rule on `can_unban`.
        let peer_banned = banned_member_from_parts(
            &mod_a,
            &mod_b,
            Some("Mod B".to_owned()),
            None,
            v11.for_user(&mod_b),
            None,
            None,
            &v11,
            &HashMap::new(),
        );
        assert!(!peer_banned.can_unban);

        let admin_banned_for_v12_creator = banned_member_from_parts(
            &creator,
            &admin,
            Some("Admin".to_owned()),
            None,
            v12.for_user(&admin),
            None,
            None,
            &v12,
            &HashMap::new(),
        );
        assert!(admin_banned_for_v12_creator.can_unban);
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

    #[test]
    fn announcement_room_unmute_requires_actor_power_at_least_send_threshold() {
        let creator = owned_user_id!("@creator:example.org");
        let mod_user = owned_user_id!("@mod:example.org");
        let speaker_mod = owned_user_id!("@speaker_mod:example.org");
        let muted = owned_user_id!("@muted:example.org");

        let mut v11 = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![creator.clone()],
        );
        v11.users_default = int!(0);
        v11.events
            .insert(TimelineEventType::RoomPowerLevels, int!(50));
        v11.events.insert(TimelineEventType::RoomMessage, int!(75));
        v11.users.insert(mod_user.clone(), int!(50));
        v11.users.insert(speaker_mod.clone(), int!(75));
        v11.users.insert(muted.clone(), int!(-1));

        // Mod (PL 50) can edit m.room.power_levels, but cannot assign send threshold (PL 75).
        assert!(!can_unmute_target_user(&v11, &mod_user, &muted, false));
        let mod_state = moderation_state_from_parts(&mod_user, &v11, false, HashMap::new(), vec![]);
        let muted_for_mod = mod_state
            .muted_users
            .iter()
            .find(|entry| entry.user_id == "@muted:example.org")
            .expect("muted user should appear in moderation state");
        assert!(!muted_for_mod.can_unmute);

        // Speaker mod (PL 75) can assign send threshold (PL 75).
        assert!(can_unmute_target_user(&v11, &speaker_mod, &muted, false));
        let speaker_state =
            moderation_state_from_parts(&speaker_mod, &v11, false, HashMap::new(), vec![]);
        let muted_for_speaker = speaker_state
            .muted_users
            .iter()
            .find(|entry| entry.user_id == "@muted:example.org")
            .expect("muted user should appear in moderation state");
        assert!(muted_for_speaker.can_unmute);

        // Room v12 privileged creator (Infinite) can always unmute even above normal integer thresholds.
        let mut v12 = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V12,
            vec![creator.clone()],
        );
        v12.users_default = int!(0);
        v12.events.insert(TimelineEventType::RoomMessage, int!(100));
        v12.users.insert(muted.clone(), int!(-1));
        assert!(can_unmute_target_user(&v12, &creator, &muted, false));
    }
}

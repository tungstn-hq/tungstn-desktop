use std::collections::{HashMap, HashSet};

use matrix_sdk::ruma::events::room::power_levels::{
    RoomPowerLevels, RoomPowerLevelsEventContent, UserPowerLevel,
};
use matrix_sdk::ruma::events::{StateEventType, TimelineEventType};
use matrix_sdk::ruma::{Int, OwnedUserId, UserId};

use super::{RoomMembers, build_member_map_for_room, privileged_creator_user_ids};
use crate::error::{CoreError, Result};
use crate::room::{
    RoomPowerLevelDefaults, RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent, RoomPowerLevelState,
    RoomPowerLevelUser,
};

impl RoomMembers {
    pub async fn power_level_state(&self) -> Result<RoomPowerLevelState> {
        let power_levels = self.room.power_levels_or_default().await;
        let creator_user_ids = privileged_creator_user_ids(&self.room);
        Ok(power_level_state_from_parts(
            self.room.own_user_id(),
            power_levels,
            build_member_map_for_room(&self.room).await,
            creator_user_ids,
        ))
    }

    pub async fn update_power_level_defaults(
        &self,
        patch: RoomPowerLevelDefaultsPatch,
    ) -> Result<()> {
        let mut power_levels = self.room.power_levels_or_default().await;
        ensure_can_edit_power_levels(&power_levels, self.room.own_user_id())?;

        if let Some(value) = patch.users_default {
            power_levels.users_default = power_level_int(value)?;
        }
        if let Some(value) = patch.events_default {
            power_levels.events_default = power_level_int(value)?;
        }
        if let Some(value) = patch.state_default {
            power_levels.state_default = power_level_int(value)?;
        }
        if let Some(value) = patch.invite {
            power_levels.invite = power_level_int(value)?;
        }
        if let Some(value) = patch.kick {
            power_levels.kick = power_level_int(value)?;
        }
        if let Some(value) = patch.ban {
            power_levels.ban = power_level_int(value)?;
        }
        if let Some(value) = patch.redact {
            power_levels.redact = power_level_int(value)?;
        }
        if let Some(value) = patch.notifications_room {
            power_levels.notifications.room = power_level_int(value)?;
        }

        self.room
            .send_state_event(power_levels_content(power_levels)?)
            .await?;
        Ok(())
    }

    pub async fn set_event_power_level(
        &self,
        event_type: &str,
        power_level: Option<i64>,
    ) -> Result<()> {
        let event_type = event_type.trim();
        if event_type.is_empty() {
            return Err(CoreError::msg("Event type cannot be empty"));
        }

        let mut power_levels = self.room.power_levels_or_default().await;
        ensure_can_edit_power_levels(&power_levels, self.room.own_user_id())?;
        let event_type = TimelineEventType::from(event_type);
        match power_level {
            Some(value) => {
                power_levels
                    .events
                    .insert(event_type, power_level_int(value)?);
            }
            None => {
                power_levels.events.remove(&event_type);
            }
        }

        self.room
            .send_state_event(power_levels_content(power_levels)?)
            .await?;
        Ok(())
    }

    pub async fn set_user_power_level(
        &self,
        user_id: &str,
        power_level: Option<i64>,
    ) -> Result<()> {
        let user_id: OwnedUserId = user_id.parse()?;
        let mut power_levels = self.room.power_levels_or_default().await;
        apply_authorized_user_power_level_patch(
            &mut power_levels,
            self.room.own_user_id(),
            user_id,
            power_level,
        )?;

        self.room
            .send_state_event(power_levels_content(power_levels)?)
            .await?;
        Ok(())
    }
}

pub(super) fn power_level_i64(value: Int) -> i64 {
    value.into()
}

fn power_level_int(value: i64) -> Result<Int> {
    value
        .try_into()
        .map_err(|error| CoreError::msg(format!("Invalid Matrix power level: {error}")))
}

fn apply_authorized_user_power_level_patch(
    power_levels: &mut RoomPowerLevels,
    own_user_id: &UserId,
    user_id: OwnedUserId,
    power_level: Option<i64>,
) -> Result<()> {
    ensure_can_edit_power_levels(power_levels, own_user_id)?;
    if matches!(power_levels.for_user(&user_id), UserPowerLevel::Infinite)
        || !power_levels.user_can_change_user_power_level(own_user_id, &user_id)
    {
        return Err(CoreError::msg("You cannot edit this user's power level"));
    }

    if let Some(value) = power_level {
        let value = power_level_int(value)?;
        if value != power_levels.users_default
            && UserPowerLevel::Int(value) > power_levels.for_user(own_user_id)
        {
            return Err(CoreError::msg(
                "You cannot assign a power level higher than your own",
            ));
        }
    }

    apply_user_power_level_patch(power_levels, user_id, power_level)
}

fn apply_user_power_level_patch(
    power_levels: &mut RoomPowerLevels,
    user_id: OwnedUserId,
    power_level: Option<i64>,
) -> Result<()> {
    if matches!(power_levels.for_user(&user_id), UserPowerLevel::Infinite) {
        return Err(CoreError::msg("You cannot edit this user's power level"));
    }

    match power_level {
        Some(value) => {
            let value = power_level_int(value)?;
            if value == power_levels.users_default {
                power_levels.users.remove(&user_id);
            } else {
                power_levels.users.insert(user_id, value);
            }
        }
        None => {
            power_levels.users.remove(&user_id);
        }
    }
    Ok(())
}

pub(super) fn user_power_level_i64(value: UserPowerLevel) -> Option<i64> {
    match value {
        UserPowerLevel::Infinite => None,
        UserPowerLevel::Int(value) => Some(value.into()),
        _ => None,
    }
}

fn power_levels_content(power_levels: RoomPowerLevels) -> Result<RoomPowerLevelsEventContent> {
    RoomPowerLevelsEventContent::try_from(power_levels)
        .map_err(|error| CoreError::msg(format!("Invalid room power levels: {error}")))
}

fn ensure_can_edit_power_levels(power_levels: &RoomPowerLevels, user_id: &UserId) -> Result<()> {
    if power_levels.user_can_send_state(user_id, StateEventType::RoomPowerLevels) {
        Ok(())
    } else {
        Err(CoreError::msg("You cannot edit room roles"))
    }
}

fn power_level_state_from_parts(
    own_user_id: &UserId,
    power_levels: RoomPowerLevels,
    member_map: HashMap<String, (String, Option<String>)>,
    creators: Vec<OwnedUserId>,
) -> RoomPowerLevelState {
    let can_edit = power_levels.user_can_send_state(own_user_id, StateEventType::RoomPowerLevels);
    let mut creator_user_ids = creators
        .into_iter()
        .map(|user_id| user_id.to_string())
        .collect::<Vec<_>>();
    creator_user_ids.sort();
    creator_user_ids.dedup();
    let creator_set: HashSet<&str> = creator_user_ids.iter().map(String::as_str).collect();
    let current_user_power = power_levels.for_user(own_user_id);
    let current_user_is_creator = matches!(current_user_power, UserPowerLevel::Infinite)
        || creator_set.contains(own_user_id.as_str());
    let mut events = power_levels
        .events
        .iter()
        .map(|(event_type, power_level)| RoomPowerLevelEvent {
            event_type: event_type.to_string(),
            power_level: power_level_i64(*power_level),
        })
        .collect::<Vec<_>>();
    events.sort_by(|a, b| a.event_type.cmp(&b.event_type));

    let mut users = power_levels
        .users
        .iter()
        .filter(|(user_id, _)| !creator_set.contains(user_id.as_str()))
        .map(|(user_id, power_level)| {
            let user_id_string = user_id.to_string();
            let (display_name, avatar_url) = member_map
                .get(&user_id_string)
                .map(|(name, avatar_url)| (Some(name.clone()), avatar_url.clone()))
                .unwrap_or((None, None));
            RoomPowerLevelUser {
                user_id: user_id_string,
                display_name,
                avatar_url,
                power_level: power_level_i64(*power_level),
                can_edit: power_levels.user_can_change_user_power_level(own_user_id, user_id),
            }
        })
        .collect::<Vec<_>>();
    users.sort_by(|a, b| {
        b.power_level
            .cmp(&a.power_level)
            .then_with(|| a.user_id.cmp(&b.user_id))
    });

    RoomPowerLevelState {
        defaults: RoomPowerLevelDefaults {
            users_default: power_level_i64(power_levels.users_default),
            events_default: power_level_i64(power_levels.events_default),
            state_default: power_level_i64(power_levels.state_default),
            invite: power_level_i64(power_levels.invite),
            kick: power_level_i64(power_levels.kick),
            ban: power_level_i64(power_levels.ban),
            redact: power_level_i64(power_levels.redact),
            notifications_room: power_level_i64(power_levels.notifications.room),
        },
        events,
        users,
        current_user_id: own_user_id.to_string(),
        current_user_power_level: user_power_level_i64(current_user_power),
        creator_user_ids,
        current_user_is_creator,
        can_edit,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use matrix_sdk::ruma::events::TimelineEventType;
    use matrix_sdk::ruma::events::room::power_levels::{RoomPowerLevels, RoomPowerLevelsSource};
    use matrix_sdk::ruma::room_version_rules::AuthorizationRules;
    use matrix_sdk::ruma::{int, owned_user_id};

    use super::{
        apply_authorized_user_power_level_patch, apply_user_power_level_patch,
        power_level_state_from_parts, power_levels_content,
    };

    #[test]
    fn power_level_state_exposes_defaults_events_and_explicit_users() {
        let admin = owned_user_id!("@admin:example.org");
        let alice = owned_user_id!("@alice:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin.clone()],
        );
        power_levels.users.insert(alice.clone(), int!(50));
        power_levels
            .events
            .insert(TimelineEventType::from("m.room.topic"), int!(50));

        let state = power_level_state_from_parts(
            &admin,
            power_levels,
            HashMap::from([(
                alice.to_string(),
                ("Alice".to_owned(), Some("mxc://avatar".to_owned())),
            )]),
            Vec::new(),
        );

        assert!(state.can_edit);
        assert_eq!(state.current_user_id, "@admin:example.org");
        assert_eq!(state.current_user_power_level, Some(100));
        assert!(state.creator_user_ids.is_empty());
        assert!(!state.current_user_is_creator);
        assert_eq!(state.defaults.users_default, 0);
        assert_eq!(state.defaults.state_default, 50);
        assert_eq!(state.events[0].event_type, "m.room.topic");
        assert_eq!(state.events[0].power_level, 50);

        let alice_state = state
            .users
            .iter()
            .find(|user| user.user_id == "@alice:example.org")
            .expect("alice should be listed");
        assert_eq!(alice_state.display_name.as_deref(), Some("Alice"));
        assert_eq!(alice_state.avatar_url.as_deref(), Some("mxc://avatar"));
        assert_eq!(alice_state.power_level, 50);
        assert!(alice_state.can_edit);
    }

    #[test]
    fn user_power_level_patch_preserves_unrelated_power_level_keys() {
        let admin = owned_user_id!("@admin:example.org");
        let alice = owned_user_id!("@alice:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin],
        );
        power_levels.events_default = int!(25);
        power_levels.invite = int!(10);
        power_levels
            .events
            .insert(TimelineEventType::from("m.room.topic"), int!(75));

        apply_user_power_level_patch(&mut power_levels, alice.clone(), Some(9))
            .expect("valid patch");

        assert_eq!(power_levels.events_default, int!(25));
        assert_eq!(power_levels.invite, int!(10));
        assert_eq!(
            power_levels
                .events
                .get(&TimelineEventType::from("m.room.topic")),
            Some(&int!(75))
        );
        assert_eq!(power_levels.users.get(&alice), Some(&int!(9)));
    }

    #[test]
    fn user_power_level_patch_removes_default_and_none_entries_from_users_map() {
        let admin = owned_user_id!("@admin:example.org");
        let alice = owned_user_id!("@alice:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V11,
            vec![admin.clone()],
        );
        power_levels.users_default = int!(10);
        power_levels.users.insert(alice.clone(), int!(-1));

        apply_authorized_user_power_level_patch(&mut power_levels, &admin, alice.clone(), None)
            .expect("clearing explicit entry should succeed");
        assert!(!power_levels.users.contains_key(&alice));

        power_levels.users.insert(alice.clone(), int!(-1));
        apply_authorized_user_power_level_patch(&mut power_levels, &admin, alice.clone(), Some(10))
            .expect("setting to users_default should remove redundant entry");
        assert!(!power_levels.users.contains_key(&alice));
    }

    #[test]
    fn user_power_level_patch_rejects_v12_privileged_creators_and_escalation_above_actor() {
        let creator = owned_user_id!("@creator:example.org");
        let admin = owned_user_id!("@admin:example.org");
        let moderator = owned_user_id!("@mod:example.org");
        let alice = owned_user_id!("@alice:example.org");
        let mut power_levels = RoomPowerLevels::new(
            RoomPowerLevelsSource::None,
            &AuthorizationRules::V12,
            vec![creator.clone()],
        );
        power_levels.users.insert(admin.clone(), int!(100));
        power_levels.users.insert(moderator.clone(), int!(50));
        power_levels
            .events
            .insert(TimelineEventType::RoomPowerLevels, int!(50));

        // Neither an admin nor the creator themselves can write a v12 creator into `users`.
        assert!(
            apply_authorized_user_power_level_patch(
                &mut power_levels,
                &admin,
                creator.clone(),
                Some(50),
            )
            .is_err()
        );
        assert!(
            apply_authorized_user_power_level_patch(
                &mut power_levels,
                &creator,
                creator.clone(),
                Some(50),
            )
            .is_err()
        );
        assert!(!power_levels.users.contains_key(&creator));

        // A moderator with PL 50 cannot escalate another user above 50.
        assert!(
            apply_authorized_user_power_level_patch(
                &mut power_levels,
                &moderator,
                alice.clone(),
                Some(75),
            )
            .is_err()
        );

        // A v12 privileged creator has Infinite power level and can assign any valid integer level.
        apply_authorized_user_power_level_patch(
            &mut power_levels,
            &creator,
            alice.clone(),
            Some(100),
        )
        .expect("v12 creator can promote non-creator to PL 100");
        assert_eq!(power_levels.users.get(&alice), Some(&int!(100)));
        assert!(power_levels_content(power_levels).is_ok());
    }
}

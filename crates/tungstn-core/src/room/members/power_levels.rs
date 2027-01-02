use std::collections::{HashMap, HashSet};

use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::ruma::events::room::member::MembershipState;
use matrix_sdk::ruma::events::room::power_levels::{
    RoomPowerLevels, RoomPowerLevelsEventContent, UserPowerLevel,
};
use matrix_sdk::ruma::events::{StateEventType, TimelineEventType};
use matrix_sdk::ruma::{Int, OwnedUserId, UserId};

use super::{RoomMembers, privileged_creator_user_ids};
use crate::error::{CoreError, Result};
use crate::room::{
    RoomPowerLevelDefaults, RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent, RoomPowerLevelState,
    RoomPowerLevelUser,
};

impl RoomMembers {
    pub async fn power_level_state(&self) -> Result<RoomPowerLevelState> {
        let power_levels = self.room.power_levels_or_default().await;
        let creator_user_ids = privileged_creator_user_ids(&self.room);
        let creator_set: HashSet<&UserId> = creator_user_ids
            .iter()
            .map(OwnedUserId::as_ref)
            .collect();
        let target_user_ids: Vec<&UserId> = power_levels
            .users
            .keys()
            .map(OwnedUserId::as_ref)
            .filter(|user_id| !creator_set.contains(user_id))
            .collect();
        let member_map = build_member_map_for_users(&self.room, &target_user_ids).await;
        Ok(power_level_state_from_parts(
            self.room.own_user_id(),
            power_levels,
            member_map,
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

async fn build_member_map_for_users(
    room: &MatrixRoom,
    user_ids: &[&UserId],
) -> HashMap<String, (Option<String>, Option<String>)> {
    let mut member_map = HashMap::new();
    for &user_id in user_ids {
        match room.get_member_no_sync(user_id).await {
            Ok(Some(member))
                if matches!(
                    member.membership(),
                    MembershipState::Join | MembershipState::Invite
                ) =>
            {
                member_map.insert(
                    member.user_id().to_string(),
                    (
                        member.display_name().map(str::to_owned),
                        member.avatar_url().and_then(|url| {
                            crate::media::validated_mxc(url.as_str()).map(str::to_owned)
                        }),
                    ),
                );
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(
                    room_id = %room.room_id(),
                    user_id = %user_id,
                    "Failed to look up cached room member for power-level state: {error}"
                );
            }
        }
    }
    member_map
}

fn power_level_state_from_parts(
    own_user_id: &UserId,
    power_levels: RoomPowerLevels,
    member_map: HashMap<String, (Option<String>, Option<String>)>,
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
                .cloned()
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
                (
                    Some("Alice".to_owned()),
                    Some("mxc://avatar".to_owned()),
                ),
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

    #[tokio::test]
    async fn power_level_state_resolves_explicit_users_via_targeted_no_sync_lookups() {
        use matrix_sdk::{
            ruma::{
                RoomVersionId,
                events::{AnySyncStateEvent, room::member::MembershipState},
                room_id,
                serde::Raw,
            },
            test_utils::mocks::MatrixMockServer,
        };
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use serde_json::json;

        use super::RoomMembers;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client
            .user_id()
            .expect("mock client should have user id")
            .to_owned();
        let alice = owned_user_id!("@alice:example.org");
        let bob = owned_user_id!("@bob:example.org");
        let ghost = owned_user_id!("@ghost:example.org");
        let room_id = room_id!("!pl-targeted-members:example.org");

        // Fail if `power_level_state()` ever falls back to `GET /members`.
        server.mock_get_members().ok(vec![]).expect(0).mount().await;

        let events = EventFactory::new().room(room_id).sender(&own_user_id);
        let power_levels: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
            "type": "m.room.power_levels",
            "state_key": "",
            "event_id": "$pl-targeted",
            "sender": own_user_id,
            "origin_server_ts": 1,
            "content": {
                "users_default": 0,
                "state_default": 50,
                "users": {
                    own_user_id.as_str(): 100,
                    alice.as_str(): 50,
                    bob.as_str(): 25,
                    ghost.as_str(): 10
                }
            }
        }))
        .expect("valid power levels event");

        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(events.create(&own_user_id, RoomVersionId::V11))
                    .add_state_event(
                        events
                            .member(&own_user_id)
                            .membership(MembershipState::Join)
                            .display_name("Owner"),
                    )
                    .add_state_event(
                        EventFactory::new()
                            .room(room_id)
                            .sender(&alice)
                            .member(&alice)
                            .membership(MembershipState::Join)
                            .display_name("Alice")
                            .avatar_url(matrix_sdk::ruma::mxc_uri!("mxc://example.org/alice")),
                    )
                    .add_state_event(
                        EventFactory::new()
                            .room(room_id)
                            .sender(&bob)
                            .member(&bob)
                            .membership(MembershipState::Leave)
                            .display_name("Bob Left"),
                    )
                    .add_state_event(power_levels),
            )
            .await;

        assert!(!room.are_members_synced());
        let state = RoomMembers::from_matrix_room("c1".into(), room)
            .power_level_state()
            .await
            .expect("power_level_state should succeed without syncing members");

        let alice_entry = state
            .users
            .iter()
            .find(|u| u.user_id == alice.as_str())
            .expect("alice listed");
        assert_eq!(alice_entry.display_name.as_deref(), Some("Alice"));
        assert_eq!(
            alice_entry.avatar_url.as_deref(),
            Some("mxc://example.org/alice")
        );
        assert_eq!(alice_entry.power_level, 50);

        // Left user retains explicit PL entry with no active member profile.
        let bob_entry = state
            .users
            .iter()
            .find(|u| u.user_id == bob.as_str())
            .expect("bob listed");
        assert_eq!(bob_entry.display_name, None);
        assert_eq!(bob_entry.avatar_url, None);

        // Uncached user retains explicit PL entry with no profile and triggers zero HTTP calls.
        let ghost_entry = state
            .users
            .iter()
            .find(|u| u.user_id == ghost.as_str())
            .expect("ghost listed");
        assert_eq!(ghost_entry.display_name, None);
        assert_eq!(ghost_entry.avatar_url, None);
    }
}

mod latest_event;

use matrix_sdk::RoomState;

use crate::models::enums::RoomType;
use crate::room::contracts::room_upgrade_relation_from_matrix;
use crate::room::{RoomHandle, RoomMembership, RoomSummary};

async fn display_name(handle: &RoomHandle) -> String {
    handle
        .inner
        .display_name()
        .await
        .map(|name| name.to_string())
        .unwrap_or_else(|_| "Unknown".to_string())
}

async fn member_count(handle: &RoomHandle, sync_members: bool) -> u64 {
    if handle.inner.state() == RoomState::Invited {
        return handle
            .inner
            .joined_members_count()
            .max(handle.inner.active_members_count())
            .max(1);
    }

    let from_state = if sync_members {
        match handle
            .inner
            .members(matrix_sdk::RoomMemberships::JOIN)
            .await
        {
            Ok(members) => members.len() as u64,
            Err(_) => 0,
        }
    } else {
        match handle
            .inner
            .members_no_sync(matrix_sdk::RoomMemberships::JOIN)
            .await
        {
            Ok(members) => members.len() as u64,
            Err(_) => 0,
        }
    };

    from_state
        .max(handle.inner.joined_members_count())
        .max(handle.inner.active_members_count())
        .max(1)
}

fn membership_from_state(state: RoomState) -> RoomMembership {
    match state {
        RoomState::Joined => RoomMembership::Joined,
        RoomState::Invited => RoomMembership::Invited,
        RoomState::Knocked => RoomMembership::Knocked,
        RoomState::Left => RoomMembership::Left,
        RoomState::Banned => RoomMembership::Banned,
    }
}

async fn invite_sender_id(handle: &RoomHandle) -> Option<String> {
    if handle.inner.state() != RoomState::Invited {
        return None;
    }
    let own = handle.inner.own_user_id().to_owned();
    let member = handle.inner.get_member(&own).await.ok().flatten()?;
    Some(member.event().sender().to_string())
}

fn room_type_from_state(room_type: Option<&str>) -> RoomType {
    if room_type == Some("org.matrix.msc3417.call") {
        RoomType::VoipRoom
    } else {
        RoomType::Default
    }
}

fn room_type(handle: &RoomHandle) -> RoomType {
    room_type_from_state(
        handle
            .inner
            .room_type()
            .as_ref()
            .map(|room_type| room_type.as_str()),
    )
}

pub async fn build_room_summary(handle: &RoomHandle) -> RoomSummary {
    build_room_summary_inner(handle, true).await
}

pub(crate) async fn build_local_room_summary(handle: &RoomHandle) -> RoomSummary {
    build_room_summary_inner(handle, false).await
}

async fn local_push_rule(handle: &RoomHandle) -> tungstn_ipc_types::PushRule {
    use matrix_sdk::{
        notification_settings::{IsEncrypted, IsOneToOne},
        ruma::events::push_rules::PushRulesEventContent,
    };

    if handle.inner.state() != RoomState::Joined {
        return crate::notifications::push_rule_from_notification_mode(None);
    }

    let mode = if let Some(cached) = handle.inner.cached_user_defined_notification_mode() {
        Some(cached)
    } else if handle
        .inner
        .client()
        .account()
        .account_data::<PushRulesEventContent>()
        .await
        .ok()
        .flatten()
        .is_some()
    {
        let notification_settings = handle.inner.client().notification_settings().await;
        if let Some(user_defined) = notification_settings
            .get_user_defined_room_notification_mode(handle.inner.room_id())
            .await
        {
            Some(user_defined)
        } else {
            let is_encrypted = handle.inner.encryption_state().is_encrypted();
            let is_one_to_one = handle.inner.active_members_count() == 2;
            Some(
                notification_settings
                    .get_default_room_notification_mode(
                        IsEncrypted::from(is_encrypted),
                        IsOneToOne::from(is_one_to_one),
                    )
                    .await,
            )
        }
    } else {
        None
    };

    crate::notifications::push_rule_from_notification_mode(mode)
}

async fn build_room_summary_inner(handle: &RoomHandle, sync_members: bool) -> RoomSummary {
    let (unread_count, highlight_count) = handle.unread_counts();
    let (last_event_timestamp, last_event_preview) = latest_event::fields(handle).await;
    let can_invite = if handle.inner.state() == RoomState::Joined {
        if sync_members {
            handle.room_members().permissions().await.can_invite
        } else {
            let power_levels = handle.inner.power_levels_or_default().await;
            crate::room::members::permissions_from_power_levels(
                &power_levels,
                handle.inner.own_user_id(),
                handle.inner.encryption_state().is_encrypted(),
            )
            .can_invite
        }
    } else {
        false
    };
    let push_rule = if sync_members {
        handle.push_rule().await
    } else {
        local_push_rule(handle).await
    };

    RoomSummary {
        client_id: handle.client_id.clone(),
        room_id: handle.inner.room_id().to_string(),
        display_name: display_name(handle).await,
        avatar_url: handle
            .inner
            .avatar_url()
            .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
        topic: handle.inner.topic(),
        permalink: handle
            .inner
            .matrix_to_permalink()
            .await
            .ok()
            .map(|uri| uri.to_string()),
        room_version: handle
            .inner
            .version()
            .as_ref()
            .map(|version| version.to_string()),
        upgrade: room_upgrade_relation_from_matrix(&handle.inner),
        room_type: room_type(handle),
        membership: membership_from_state(handle.inner.state()),
        is_encrypted: handle.inner.encryption_state().is_encrypted(),
        is_direct: handle.inner.is_direct().await.unwrap_or(false),
        invite_sender_id: invite_sender_id(handle).await,
        can_invite,
        unread_count,
        highlight_count,
        is_marked_unread: handle.inner.is_marked_unread(),
        last_event_timestamp,
        last_event_preview,
        push_rule,
        member_count: member_count(handle, sync_members).await,
    }
}

#[cfg(test)]
mod tests {
    use crate::models::enums::RoomType;

    use super::room_type_from_state;

    #[test]
    fn room_type_from_state_maps_call_rooms_to_voip() {
        assert_eq!(
            room_type_from_state(Some("org.matrix.msc3417.call")),
            RoomType::VoipRoom
        );
    }

    #[test]
    fn room_type_from_state_defaults_for_missing_or_unknown_types() {
        assert_eq!(room_type_from_state(None), RoomType::Default);
        assert_eq!(
            room_type_from_state(Some("org.matrix.other")),
            RoomType::Default
        );
    }
}

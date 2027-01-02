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

    let joined_count = handle.inner.joined_members_count();
    let from_state = if sync_members {
        match handle
            .inner
            .members(matrix_sdk::RoomMemberships::JOIN)
            .await
        {
            Ok(members) => members.len() as u64,
            Err(_) => 0,
        }
    } else if joined_count > 0 {
        0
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
        .max(joined_count)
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
    let member = handle.inner.get_member_no_sync(&own).await.ok().flatten()?;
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

pub(super) async fn build_room_summary(handle: &RoomHandle) -> RoomSummary {
    build_room_summary_inner(handle, true).await
}

pub(crate) async fn build_local_room_summary(handle: &RoomHandle) -> RoomSummary {
    build_room_summary_inner(handle, false).await
}

pub(crate) async fn local_push_rule_state_with_settings(
    room: &matrix_sdk::Room,
    notification_settings: &matrix_sdk::notification_settings::NotificationSettings,
) -> (tungstn_ipc_types::PushRule, bool) {
    use matrix_sdk::notification_settings::{IsEncrypted, IsOneToOne};

    if room.state() != RoomState::Joined {
        return (
            crate::notifications::push_rule_from_notification_mode(None),
            false,
        );
    }

    if let Some(user_defined) = notification_settings
        .get_user_defined_room_notification_mode(room.room_id())
        .await
    {
        return (
            crate::notifications::push_rule_from_notification_mode(Some(user_defined)),
            true,
        );
    }

    let is_encrypted = room.encryption_state().is_encrypted();
    let is_one_to_one = room.active_members_count() == 2;
    let default_mode = notification_settings
        .get_default_room_notification_mode(
            IsEncrypted::from(is_encrypted),
            IsOneToOne::from(is_one_to_one),
        )
        .await;
    (
        crate::notifications::push_rule_from_notification_mode(Some(default_mode)),
        false,
    )
}

async fn local_push_rule_state(room: &matrix_sdk::Room) -> (tungstn_ipc_types::PushRule, bool) {
    use matrix_sdk::ruma::events::push_rules::PushRulesEventContent;

    if room.state() != RoomState::Joined {
        return (
            crate::notifications::push_rule_from_notification_mode(None),
            false,
        );
    }

    if room
        .client()
        .account()
        .account_data::<PushRulesEventContent>()
        .await
        .ok()
        .flatten()
        .is_some()
    {
        let notification_settings = room.client().notification_settings().await;
        return local_push_rule_state_with_settings(room, &notification_settings).await;
    }

    if let Some(cached) = room.cached_user_defined_notification_mode() {
        return (
            crate::notifications::push_rule_from_notification_mode(Some(cached)),
            true,
        );
    }

    (
        crate::notifications::push_rule_from_notification_mode(None),
        false,
    )
}

async fn local_push_rule(handle: &RoomHandle) -> tungstn_ipc_types::PushRule {
    local_push_rule_state(&handle.inner).await.0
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

    #[tokio::test]
    async fn local_push_rule_state_distinguishes_default_and_user_defined_without_http() {
        use matrix_sdk::{
            ruma::{events::AnyGlobalAccountDataEvent, room_id, serde::Raw},
            test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;
        use tungstn_ipc_types::PushRule;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!local-push-rule:example.org");
        let room = server.sync_joined_room(&client, rid).await;

        let before_default = server
            .received_requests()
            .await
            .expect("recorded requests")
            .len();
        assert_eq!(
            super::local_push_rule_state(&room).await,
            (PushRule::Notify, false)
        );
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("recorded requests")
                .len(),
            before_default,
            "local_push_rule_state must not issue HTTP requests on default state"
        );

        let push_rules: Raw<AnyGlobalAccountDataEvent> = serde_json::from_value(json!({
            "type": "m.push_rules",
            "content": {
                "global": {
                    "override": [
                        {
                            "rule_id": rid.as_str(),
                            "default": false,
                            "enabled": true,
                            "conditions": [
                                {
                                    "kind": "event_match",
                                    "key": "room_id",
                                    "pattern": rid.as_str()
                                }
                            ],
                            "actions": []
                        }
                    ],
                    "content": [],
                    "room": [],
                    "sender": [],
                    "underride": []
                }
            }
        }))
        .expect("valid m.push_rules");
        server
            .mock_sync()
            .ok_and_run(&client, move |builder| {
                builder.add_global_account_data(push_rules);
            })
            .await;

        let before_override = server
            .received_requests()
            .await
            .expect("recorded requests")
            .len();
        assert_eq!(
            super::local_push_rule_state(&room).await,
            (PushRule::DontNotify, true)
        );
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("recorded requests")
                .len(),
            before_override,
            "local_push_rule_state must not issue HTTP requests on user-defined rules"
        );
    }

    #[tokio::test]
    async fn local_summary_resolves_invite_sender_without_members_http() {
        use matrix_sdk::{
            ruma::{events::AnyStrippedStateEvent, room_id, serde::Raw, user_id},
            test_utils::mocks::MatrixMockServer,
        };
        use matrix_sdk_test::InvitedRoomBuilder;
        use serde_json::json;

        use crate::room::RoomHandle;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!invited-world-readable:example.org");
        let inviter = user_id!("@bob:example.org");
        let own = client.user_id().expect("logged-in user").to_owned();

        let history_visibility: Raw<AnyStrippedStateEvent> = serde_json::from_value(json!({
            "type": "m.room.history_visibility",
            "state_key": "",
            "sender": inviter,
            "content": { "history_visibility": "world_readable" },
        }))
        .expect("valid stripped history visibility");
        let invite_member: Raw<AnyStrippedStateEvent> = serde_json::from_value(json!({
            "type": "m.room.member",
            "state_key": own,
            "sender": inviter,
            "content": { "membership": "invite" },
        }))
        .expect("valid stripped invite member");

        let room = server
            .sync_room(
                &client,
                InvitedRoomBuilder::new(rid)
                    .add_state_event(history_visibility)
                    .add_state_event(invite_member),
            )
            .await;

        let before = server
            .received_requests()
            .await
            .expect("recorded requests")
            .len();
        let summary = RoomHandle::from_matrix_room("test-client", room)
            .local_summary()
            .await;

        assert_eq!(summary.invite_sender_id.as_deref(), Some(inviter.as_str()));
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("recorded requests")
                .len(),
            before,
            "local_summary must not issue GET /members for invited rooms"
        );
    }

    #[tokio::test]
    async fn local_summary_uses_joined_members_count_without_members_http() {
        use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
        use matrix_sdk_test::JoinedRoomBuilder;
        use serde_json::json;

        use crate::room::RoomHandle;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!joined-count-local:example.org");

        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(rid)
                    .set_room_summary(json!({ "m.joined_member_count": 42 })),
            )
            .await;

        let before = server
            .received_requests()
            .await
            .expect("recorded requests")
            .len();
        let summary = RoomHandle::from_matrix_room("test-client", room)
            .local_summary()
            .await;

        assert_eq!(summary.member_count, 42);
        assert_eq!(
            server
                .received_requests()
                .await
                .expect("recorded requests")
                .len(),
            before,
            "local_summary must not issue GET /members for joined rooms"
        );
    }

    #[tokio::test]
    async fn has_cached_events_reflects_event_cache_contents() {
        use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
        use matrix_sdk_test::{JoinedRoomBuilder, User, event_factory::EventFactory};

        use crate::room::RoomHandle;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let rid = room_id!("!cached-events-check:example.org");
        let room = server.sync_joined_room(&client, rid).await;
        let handle = RoomHandle::from_matrix_room("test-client", room);

        assert!(!handle.has_cached_events().await);

        let factory = EventFactory::new().room(rid).sender(User::Bob);
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(rid).add_timeline_event(factory.text_msg("hello")),
            )
            .await;

        assert!(handle.has_cached_events().await);
    }
}

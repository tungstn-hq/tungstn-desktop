use matrix_sdk::room::Room as MatrixRoom;

use crate::error::Result;
use crate::models::member::MemberInfo;
use crate::models::permissions::Permissions;
use crate::room::members::{permissions_from_power_levels, room_members_from_matrix_room};

#[expect(
    async_fn_in_trait,
    reason = "current callers await these in-workspace Matrix adapters directly and do not require a configurable Send bound on their returned futures"
)]
pub trait MatrixRoomOps: Clone + Send + Sync + 'static {
    fn matrix_room_id(&self) -> String;
    fn matrix_own_user_id(&self) -> String;
    async fn active_members(&self) -> Result<Vec<MemberInfo>>;
    async fn permissions(&self) -> Permissions;
}

impl MatrixRoomOps for MatrixRoom {
    fn matrix_room_id(&self) -> String {
        self.room_id().to_string()
    }

    fn matrix_own_user_id(&self) -> String {
        self.own_user_id().to_string()
    }

    async fn active_members(&self) -> Result<Vec<MemberInfo>> {
        room_members_from_matrix_room(self).await
    }

    async fn permissions(&self) -> Permissions {
        let power_levels = self.power_levels_or_default().await;
        let mut permissions = permissions_from_power_levels(
            &power_levels,
            self.own_user_id(),
            self.encryption_state().is_encrypted(),
        );
        permissions.can_pin_events &= self.state() == matrix_sdk::RoomState::Joined;

        permissions
    }
}

pub trait MatrixClientOps: Clone + Send + Sync + 'static {
    fn user_id(&self) -> Option<String>;
    fn get_joined_room_ids(&self) -> Vec<String>;
}

impl MatrixClientOps for matrix_sdk::Client {
    fn user_id(&self) -> Option<String> {
        self.user_id().map(|id| id.to_string())
    }

    fn get_joined_room_ids(&self) -> Vec<String> {
        self.rooms()
            .into_iter()
            .filter(|room| room.state() == matrix_sdk::RoomState::Joined)
            .map(|room| room.room_id().to_string())
            .collect()
    }
}

pub(crate) async fn room_members_via_ops<R: MatrixRoomOps>(room: &R) -> Result<Vec<MemberInfo>> {
    room.active_members().await
}

pub(crate) async fn room_permissions_via_ops<R: MatrixRoomOps>(room: &R) -> Permissions {
    room.permissions().await
}

#[cfg(test)]
mod tests {
    use super::{MatrixClientOps, room_members_via_ops, room_permissions_via_ops};
    use crate::models::member::{MemberInfo, MemberPresence, MemberRole};
    use crate::models::permissions::Permissions;
    use crate::testing::{FakeMatrixClient, FakeRoom};

    fn member(user_id: &str, display_name: &str) -> MemberInfo {
        MemberInfo {
            user_id: user_id.to_string(),
            display_name: Some(display_name.to_string()),
            avatar_url: Some(format!("mxc://example.org/{display_name}")),
            role: MemberRole::Member,
            presence: MemberPresence::Unknown,
            power_level: Some(0),
            is_creator: false,
            membership: crate::room::RoomMembership::Joined,
        }
    }

    #[tokio::test]
    async fn room_members_via_ops_uses_fake_room_members() {
        let room = FakeRoom::new("!room:example.org", "@self:example.org").with_members(vec![
            member("@alice:example.org", "Alice"),
            member("@bob:example.org", "Bob"),
        ]);

        let members = room_members_via_ops(&room)
            .await
            .expect("fake members should load");

        assert_eq!(members.len(), 2);
        assert_eq!(members[0].user_id, "@alice:example.org");
        assert_eq!(members[0].display_name.as_deref(), Some("Alice"));
        assert_eq!(
            members[1].avatar_url.as_deref(),
            Some("mxc://example.org/Bob")
        );
    }

    #[tokio::test]
    async fn room_members_via_ops_propagates_fake_room_errors() {
        let room = FakeRoom::new("!room:example.org", "@self:example.org")
            .with_member_error("members unavailable");

        let error = room_members_via_ops(&room)
            .await
            .expect_err("fake error should propagate");

        assert!(error.to_string().contains("members unavailable"));
    }

    #[tokio::test]
    async fn room_permissions_via_ops_uses_fake_permissions() {
        let expected = Permissions {
            can_send_message: true,
            can_edit_name: true,
            can_edit_avatar: false,
            can_edit_topic: true,
            can_kick: false,
            can_ban: false,
            can_invite: true,
            can_change_roles: false,
            can_enable_e2ee: true,
            can_change_visibility: false,
            can_react: true,
            can_pin_events: true,
            can_redact_own: true,
            can_redact_others: true,
            can_edit_emoticons: true,
            can_edit_children: false,
            can_upgrade_room: false,
            can_join_voice: true,
        };
        let room = FakeRoom::new("!room:example.org", "@self:example.org")
            .with_permissions(expected.clone());

        let permissions = room_permissions_via_ops(&room).await;

        assert_eq!(permissions, expected);
    }

    #[test]
    fn fake_client_ops_return_user_and_joined_rooms() {
        let client = FakeMatrixClient {
            user_id: Some("@self:example.org".to_string()),
            joined_room_ids: vec!["!a:example.org".to_string(), "!b:example.org".to_string()],
        };

        assert_eq!(client.user_id().as_deref(), Some("@self:example.org"));
        assert_eq!(
            client.get_joined_room_ids(),
            vec!["!a:example.org", "!b:example.org"]
        );
    }

    #[tokio::test]
    async fn matrix_room_permissions_reads_local_power_levels_without_syncing_members() {
        use matrix_sdk::{
            ruma::{
                RoomVersionId,
                events::{AnySyncStateEvent, room::member::MembershipState},
                room_id,
                serde::Raw,
            },
            test_utils::mocks::MatrixMockServer,
        };
        use matrix_sdk_test::{InvitedRoomBuilder, JoinedRoomBuilder, event_factory::EventFactory};
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client
            .user_id()
            .expect("mock client should have user id")
            .to_owned();

        // Fail the test if `permissions()` ever triggers `GET /members`.
        server.mock_get_members().ok(vec![]).expect(0).mount().await;

        let joined_id = room_id!("!perms-joined:example.org");
        let events = EventFactory::new().room(joined_id).sender(&own_user_id);
        let power_levels: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
            "type": "m.room.power_levels",
            "state_key": "",
            "event_id": "$pl-joined",
            "sender": own_user_id,
            "origin_server_ts": 1,
            "content": {
                "users_default": 0,
                "state_default": 50,
                "events": {
                    "im.ponies.room_emotes": 10,
                    "m.room.pinned_events": 10
                },
                "users": {
                    own_user_id.as_str(): 10
                }
            }
        }))
        .expect("valid power levels event");

        let joined_room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(joined_id)
                    .add_state_event(events.create(&own_user_id, RoomVersionId::V11))
                    .add_state_event(
                        events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    )
                    .add_state_event(power_levels),
            )
            .await;

        assert!(!joined_room.are_members_synced());
        let perms = room_permissions_via_ops(&joined_room).await;
        assert!(perms.can_edit_emoticons);
        assert!(perms.can_pin_events);
        assert!(!perms.can_edit_name);

        // Invited rooms must also never sync members and must disallow pinning.
        let invited_id = room_id!("!perms-invited:example.org");
        let invited_room = server
            .sync_room(&client, InvitedRoomBuilder::new(invited_id))
            .await;
        let invited_perms = room_permissions_via_ops(&invited_room).await;
        assert!(!invited_perms.can_pin_events);
    }
}

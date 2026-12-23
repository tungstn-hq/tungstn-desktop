//! Power-level, moderation, and membership request contracts.

mod client_room_user_role_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) user_id: String,
        pub(in crate::commands::rooms::routing) role: tungstn_ipc_types::MemberRole,
    }
}
pub(in crate::commands::rooms::routing) use client_room_user_role_request::A as ClientRoomUserRoleRequest;

mod client_room_power_patch_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) patch:
            tungstn_ipc_types::RoomPowerLevelDefaultsPatch,
    }
}
pub(in crate::commands::rooms::routing) use client_room_power_patch_request::A as ClientRoomPowerPatchRequest;

mod client_room_event_power_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) event_type: String,
        pub(in crate::commands::rooms::routing) power_level: Option<i64>,
    }
}
pub(in crate::commands::rooms::routing) use client_room_event_power_request::A as ClientRoomEventPowerRequest;

mod client_room_user_power_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) user_id: String,
        pub(in crate::commands::rooms::routing) power_level: Option<i64>,
    }
}
pub(in crate::commands::rooms::routing) use client_room_user_power_request::A as ClientRoomUserPowerRequest;

mod client_room_power_level_tags_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) tags: Vec<tungstn_ipc_types::PowerLevelTagInput>,
    }
}
pub(in crate::commands::rooms::routing) use client_room_power_level_tags_request::A as ClientRoomPowerLevelTagsRequest;

mod client_room_power_level_tag_icon_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) bytes: Vec<u8>,
        pub(in crate::commands::rooms::routing) mime_type: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_power_level_tag_icon_request::A as ClientRoomPowerLevelTagIconRequest;

mod client_room_power_level_tag_icon_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) path: String,
        pub(in crate::commands::rooms::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) skip_metadata_stripping: bool,
    }
}
pub(in crate::commands::rooms::routing) use client_room_power_level_tag_icon_file_request::A as ClientRoomPowerLevelTagIconFileRequest;

mod client_room_user_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) user_id: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_user_request::A as ClientRoomUserRequest;

mod client_room_user_reason_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) user_id: String,
        pub(in crate::commands::rooms::routing) reason: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use client_room_user_reason_request::A as ClientRoomUserReasonRequest;

mod decline_invite_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        #[serde(default)]
        pub(in crate::commands::rooms::routing) block_sender: bool,
    }
}
pub(in crate::commands::rooms::routing) use decline_invite_request::A as DeclineInviteRequest;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn positional_string_fields_keep_power_and_moderation_wire_order() {
        let role: ClientRoomUserRoleRequest = serde_json::from_value(json!([
            "role-client",
            "role-room",
            "role-user",
            "Moderator"
        ]))
        .expect("role request");
        assert_eq!(role.client_id, "role-client");
        assert_eq!(role.room_id, "role-room");
        assert_eq!(role.user_id, "role-user");

        let patch: ClientRoomPowerPatchRequest = serde_json::from_value(json!([
            "patch-client",
            "patch-room",
            { "users_default": 17 }
        ]))
        .expect("power patch request");
        assert_eq!(patch.client_id, "patch-client");
        assert_eq!(patch.room_id, "patch-room");

        let event: ClientRoomEventPowerRequest =
            serde_json::from_value(json!(["event-client", "event-room", "event-type", 51]))
                .expect("event power request");
        assert_eq!(event.client_id, "event-client");
        assert_eq!(event.room_id, "event-room");
        assert_eq!(event.event_type, "event-type");

        let user: ClientRoomUserPowerRequest =
            serde_json::from_value(json!(["power-client", "power-room", "power-user", 52]))
                .expect("user power request");
        assert_eq!(user.client_id, "power-client");
        assert_eq!(user.room_id, "power-room");
        assert_eq!(user.user_id, "power-user");

        let tags: ClientRoomPowerLevelTagsRequest = serde_json::from_value(json!([
            "tags-client",
            "tags-room",
            [{
                "level": 25,
                "name": "Helper",
                "color": "#30a46c",
                "icon": { "kind": "emoji", "value": "🛠️" }
            }]
        ]))
        .expect("power level tags request");
        assert_eq!(tags.client_id, "tags-client");
        assert_eq!(tags.room_id, "tags-room");
        assert_eq!(tags.tags.len(), 1);
        assert_eq!(tags.tags[0].level, 25);

        let icon: ClientRoomPowerLevelTagIconRequest =
            serde_json::from_value(json!(["icon-client", "icon-room", [1, 2, 3], "image/png"]))
                .expect("power level tag icon request");
        assert_eq!(icon.client_id, "icon-client");
        assert_eq!(icon.room_id, "icon-room");
        assert_eq!(icon.bytes, vec![1, 2, 3]);
        assert_eq!(icon.mime_type, "image/png");

        let moderation: ClientRoomUserRequest = serde_json::from_value(json!([
            "moderation-client",
            "moderation-room",
            "moderation-user"
        ]))
        .expect("moderation user request");
        assert_eq!(moderation.client_id, "moderation-client");
        assert_eq!(moderation.room_id, "moderation-room");
        assert_eq!(moderation.user_id, "moderation-user");

        let reason: ClientRoomUserReasonRequest = serde_json::from_value(json!([
            "reason-client",
            "reason-room",
            "reason-user",
            "reason"
        ]))
        .expect("user reason request");
        assert_eq!(reason.client_id, "reason-client");
        assert_eq!(reason.room_id, "reason-room");
        assert_eq!(reason.user_id, "reason-user");
        assert_eq!(reason.reason.as_deref(), Some("reason"));

        let decline: DeclineInviteRequest =
            serde_json::from_value(json!(["decline-client", "decline-room", true]))
                .expect("decline invite request");
        assert_eq!(decline.client_id, "decline-client");
        assert_eq!(decline.room_id, "decline-room");
        assert!(decline.block_sender);
    }
}

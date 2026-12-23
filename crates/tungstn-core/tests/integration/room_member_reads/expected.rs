use matrix_sdk::ruma::UserId;
use serde_json::{Value, json};
use tungstn_core::models::permissions::Permissions;

use super::{ADMIN_USER_ID, BANNED_USER_ID, INVITED_USER_ID, MEMBER_USER_ID, MODERATOR_USER_ID};

pub(crate) fn expected_members(own_user_id: &UserId) -> Value {
    json!([
        {
            "avatar_url": "mxc://example.org/admin",
            "display_name": "Admin",
            "is_creator": false,
            "membership": "Joined",
            "power_level": 100,
            "presence": "Unknown",
            "role": "Administrator",
            "user_id": ADMIN_USER_ID,
        },
        {
            "avatar_url": "mxc://example.org/invited",
            "display_name": "Invited User",
            "is_creator": false,
            "membership": "Invited",
            "power_level": 0,
            "presence": "Unknown",
            "role": "Member",
            "user_id": INVITED_USER_ID,
        },
        {
            "avatar_url": "mxc://example.org/member",
            "display_name": "Member",
            "is_creator": false,
            "membership": "Joined",
            "power_level": 1,
            "presence": "Unknown",
            "role": "Member",
            "user_id": MEMBER_USER_ID,
        },
        {
            "avatar_url": "mxc://example.org/moderator",
            "display_name": "Moderator",
            "is_creator": false,
            "membership": "Joined",
            "power_level": 50,
            "presence": "Unknown",
            "role": "Moderator",
            "user_id": MODERATOR_USER_ID,
        },
        {
            "avatar_url": null,
            "display_name": "Current User",
            "is_creator": false,
            "membership": "Joined",
            "power_level": 70,
            "presence": "Unknown",
            "role": "Moderator",
            "user_id": own_user_id,
        },
    ])
}

pub(crate) fn expected_permissions() -> Permissions {
    Permissions {
        can_send_message: true,
        can_edit_name: true,
        can_edit_avatar: false,
        can_edit_topic: true,
        can_kick: false,
        can_ban: true,
        can_invite: true,
        can_change_roles: false,
        can_enable_e2ee: true,
        can_change_visibility: true,
        can_react: false,
        can_pin_events: true,
        can_redact_own: false,
        can_redact_others: false,
        can_edit_emoticons: true,
        can_edit_children: true,
        can_upgrade_room: false,
        can_join_voice: false,
    }
}

pub(crate) fn expected_moderation_state(own_user_id: &UserId) -> Value {
    json!({
        "banned_users": [{
            "acted_by": own_user_id,
            "acted_by_display_name": "Current User",
            "avatar_url": "mxc://example.org/banned",
            "can_ban": false,
            "can_mute": false,
            // Matrix spec unban (`ban` -> `leave`) requires PL >= ban (70) AND PL >= kick (71).
            "can_unban": false,
            "can_unmute": false,
            "display_name": "Banned User",
            "power_level": 40,
            "reason": "Repeated abuse",
            "user_id": BANNED_USER_ID,
        }],
        "can_ban_users": true,
        "can_change_power_levels": false,
        "current_user_power_level": 70,
        "message_send_power_level": 60,
        "muted_users": [
            {
                "acted_by": null,
                "acted_by_display_name": null,
                "avatar_url": null,
                "can_ban": true,
                "can_mute": false,
                "can_unban": false,
                "can_unmute": false,
                "display_name": null,
                "power_level": 40,
                "reason": null,
                "user_id": BANNED_USER_ID,
            },
            {
                "acted_by": null,
                "acted_by_display_name": null,
                "avatar_url": "mxc://example.org/member",
                "can_ban": true,
                "can_mute": false,
                "can_unban": false,
                "can_unmute": false,
                "display_name": "Member",
                "power_level": 1,
                "reason": null,
                "user_id": MEMBER_USER_ID,
            },
            {
                "acted_by": null,
                "acted_by_display_name": null,
                "avatar_url": "mxc://example.org/moderator",
                "can_ban": true,
                "can_mute": false,
                "can_unban": false,
                "can_unmute": false,
                "display_name": "Moderator",
                "power_level": 50,
                "reason": null,
                "user_id": MODERATOR_USER_ID,
            },
        ],
    })
}

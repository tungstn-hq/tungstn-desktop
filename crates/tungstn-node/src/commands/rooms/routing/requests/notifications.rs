//! Room notification request contracts.

mod client_room_notification_mode_setting_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) mode:
            tungstn_ipc_types::RoomNotificationModeSetting,
    }
}
pub(in crate::commands::rooms::routing) use client_room_notification_mode_setting_request::A as ClientRoomNotificationModeSettingRequest;

mod client_room_push_rule_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) mode: tungstn_ipc_types::PushRule,
    }
}
pub(in crate::commands::rooms::routing) use client_room_push_rule_request::A as ClientRoomPushRuleRequest;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn positional_string_fields_keep_notification_wire_order() {
        let setting: ClientRoomNotificationModeSettingRequest =
            serde_json::from_value(json!(["setting-client", "setting-room", "MentionsOnly"]))
                .expect("notification setting request");
        assert_eq!(setting.client_id, "setting-client");
        assert_eq!(setting.room_id, "setting-room");

        let mode: ClientRoomPushRuleRequest =
            serde_json::from_value(json!(["mode-client", "mode-room", "DontNotify"]))
                .expect("notification mode request");
        assert_eq!(mode.client_id, "mode-client");
        assert_eq!(mode.room_id, "mode-room");
    }
}

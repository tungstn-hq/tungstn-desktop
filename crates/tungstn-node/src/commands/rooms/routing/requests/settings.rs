//! Room settings request contracts.

mod client_room_name_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) name: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_name_request::A as ClientRoomNameRequest;

mod client_room_topic_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) topic: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_topic_request::A as ClientRoomTopicRequest;

mod set_room_avatar_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) avatar_bytes: Option<Vec<u8>>,
        pub(in crate::commands::rooms::routing) avatar_mime_type: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use set_room_avatar_request::A as SetRoomAvatarRequest;

mod set_room_avatar_file_request {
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
pub(in crate::commands::rooms::routing) use set_room_avatar_file_request::A as SetRoomAvatarFileRequest;

mod client_room_version_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) new_version: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_version_request::A as ClientRoomVersionRequest;

mod client_room_join_rule_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) join_rule: tungstn_ipc_types::RoomJoinRule,
    }
}
pub(in crate::commands::rooms::routing) use client_room_join_rule_request::A as ClientRoomJoinRuleRequest;

mod client_room_guest_access_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) guest_access: tungstn_ipc_types::RoomGuestAccess,
    }
}
pub(in crate::commands::rooms::routing) use client_room_guest_access_request::A as ClientRoomGuestAccessRequest;

mod client_room_history_visibility_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) history_visibility:
            tungstn_ipc_types::RoomHistoryVisibility,
    }
}
pub(in crate::commands::rooms::routing) use client_room_history_visibility_request::A as ClientRoomHistoryVisibilityRequest;

mod client_room_canonical_alias_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) canonical_alias: Option<String>,
    }
}
pub(in crate::commands::rooms::routing) use client_room_canonical_alias_request::A as ClientRoomCanonicalAliasRequest;

mod client_room_alias_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) alias: String,
    }
}
pub(in crate::commands::rooms::routing) use client_room_alias_request::A as ClientRoomAliasRequest;

mod client_room_directory_visibility_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::rooms::routing) struct A {
        pub(in crate::commands::rooms::routing) client_id: String,
        pub(in crate::commands::rooms::routing) room_id: String,
        pub(in crate::commands::rooms::routing) visibility:
            tungstn_ipc_types::RoomDirectoryVisibility,
    }
}
pub(in crate::commands::rooms::routing) use client_room_directory_visibility_request::A as ClientRoomDirectoryVisibilityRequest;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn positional_string_fields_keep_settings_wire_order() {
        let name: ClientRoomNameRequest =
            serde_json::from_value(json!(["name-client", "name-room", "name"]))
                .expect("name request");
        assert_eq!(
            (name.client_id, name.room_id, name.name),
            ("name-client".into(), "name-room".into(), "name".into())
        );

        let topic: ClientRoomTopicRequest =
            serde_json::from_value(json!(["topic-client", "topic-room", "topic"]))
                .expect("topic request");
        assert_eq!(
            (topic.client_id, topic.room_id, topic.topic),
            ("topic-client".into(), "topic-room".into(), "topic".into())
        );

        let avatar: SetRoomAvatarRequest = serde_json::from_value(json!([
            "avatar-client",
            "avatar-room",
            [7, 11],
            "image/sentinel"
        ]))
        .expect("avatar request");
        assert_eq!(avatar.client_id, "avatar-client");
        assert_eq!(avatar.room_id, "avatar-room");
        assert_eq!(avatar.avatar_bytes.as_deref(), Some([7, 11].as_slice()));
        assert_eq!(avatar.avatar_mime_type.as_deref(), Some("image/sentinel"));

        let version: ClientRoomVersionRequest =
            serde_json::from_value(json!(["version-client", "version-room", "version"]))
                .expect("version request");
        assert_eq!(version.client_id, "version-client");
        assert_eq!(version.room_id, "version-room");
        assert_eq!(version.new_version, "version");

        let join_rule: ClientRoomJoinRuleRequest =
            serde_json::from_value(json!(["join-client", "join-room", "Knock"]))
                .expect("join rule request");
        assert_eq!(join_rule.client_id, "join-client");
        assert_eq!(join_rule.room_id, "join-room");

        let guest_access: ClientRoomGuestAccessRequest =
            serde_json::from_value(json!(["guest-client", "guest-room", "CanJoin"]))
                .expect("guest access request");
        assert_eq!(guest_access.client_id, "guest-client");
        assert_eq!(guest_access.room_id, "guest-room");

        let history: ClientRoomHistoryVisibilityRequest =
            serde_json::from_value(json!(["history-client", "history-room", "WorldReadable"]))
                .expect("history visibility request");
        assert_eq!(history.client_id, "history-client");
        assert_eq!(history.room_id, "history-room");

        let alias: ClientRoomAliasRequest =
            serde_json::from_value(json!(["alias-client", "alias-room", "alias"]))
                .expect("alias request");
        assert_eq!(alias.client_id, "alias-client");
        assert_eq!(alias.room_id, "alias-room");
        assert_eq!(alias.alias, "alias");

        let canonical: ClientRoomCanonicalAliasRequest = serde_json::from_value(json!([
            "canonical-client",
            "canonical-room",
            "canonical-alias"
        ]))
        .expect("canonical alias request");
        assert_eq!(canonical.client_id, "canonical-client");
        assert_eq!(canonical.room_id, "canonical-room");
        assert_eq!(
            canonical.canonical_alias.as_deref(),
            Some("canonical-alias")
        );

        let directory: ClientRoomDirectoryVisibilityRequest =
            serde_json::from_value(json!(["directory-client", "directory-room", "Public"]))
                .expect("directory visibility request");
        assert_eq!(directory.client_id, "directory-client");
        assert_eq!(directory.room_id, "directory-room");
    }
}

use serde_json::json;

use super::super::{
    ADD_ROOM_LOCAL_ALIAS, CommandCase, ENABLE_ROOM_ENCRYPTION, GET_ROOM_ACCESS_SETTINGS,
    REMOVE_ROOM_LOCAL_ALIAS, SET_ROOM_AVATAR, SET_ROOM_CANONICAL_ALIAS,
    SET_ROOM_DIRECTORY_VISIBILITY, SET_ROOM_GUEST_ACCESS, SET_ROOM_HISTORY_VISIBILITY,
    SET_ROOM_JOIN_RULE, SET_ROOM_NAME, SET_ROOM_TOPIC, UPGRADE_ROOM, error,
};

pub(super) fn command_cases() -> Vec<CommandCase> {
    vec![
        string_value_case(SET_ROOM_NAME, "name", "General"),
        string_value_case(SET_ROOM_TOPIC, "topic", "A room topic"),
        CommandCase::new(
            SET_ROOM_AVATAR,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "avatarBytes": [0, 127, 255],
                "avatarMimeType": "image/png"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                [0, 127, 255],
                "image/png"
            ]),
            client_not_found(),
        ),
        string_value_case(UPGRADE_ROOM, "newVersion", "11"),
        client_room_case(GET_ROOM_ACCESS_SETTINGS),
        enum_value_case(SET_ROOM_JOIN_RULE, "joinRule", "Knock"),
        enum_value_case(SET_ROOM_GUEST_ACCESS, "guestAccess", "CanJoin"),
        enum_value_case(
            SET_ROOM_HISTORY_VISIBILITY,
            "historyVisibility",
            "WorldReadable",
        ),
        client_room_case(ENABLE_ROOM_ENCRYPTION),
        CommandCase::new(
            SET_ROOM_CANONICAL_ALIAS,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "canonicalAlias": "#general:example.org"
            }),
            json!([
                "missing-client",
                "!room:example.org",
                "#general:example.org"
            ]),
            client_not_found(),
        ),
        string_value_case(ADD_ROOM_LOCAL_ALIAS, "alias", "#local:example.org"),
        string_value_case(REMOVE_ROOM_LOCAL_ALIAS, "alias", "#local:example.org"),
        enum_value_case(SET_ROOM_DIRECTORY_VISIBILITY, "visibility", "Public"),
    ]
}

fn client_not_found() -> super::super::ExpectedOutcome {
    error("ClientNotFound", "Client not found")
}

fn client_room_case(command: &'static str) -> CommandCase {
    CommandCase::new(
        command,
        json!({ "clientId": "missing-client", "roomId": "!room:example.org" }),
        json!(["missing-client", "!room:example.org"]),
        client_not_found(),
    )
}

fn string_value_case(
    command: &'static str,
    field: &'static str,
    value: &'static str,
) -> CommandCase {
    value_case(command, field, json!(value))
}

fn enum_value_case(command: &'static str, field: &'static str, value: &'static str) -> CommandCase {
    value_case(command, field, json!(value))
}

fn value_case(command: &'static str, field: &'static str, value: serde_json::Value) -> CommandCase {
    let mut object = serde_json::Map::from_iter([
        ("clientId".to_owned(), json!("missing-client")),
        ("roomId".to_owned(), json!("!room:example.org")),
    ]);
    object.insert(field.to_owned(), value.clone());
    CommandCase::new(
        command,
        serde_json::Value::Object(object),
        json!(["missing-client", "!room:example.org", value]),
        client_not_found(),
    )
}

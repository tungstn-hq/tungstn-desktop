use serde_json::json;

use super::{
    ADD_GLOBAL_EMOTICON_PACK, CREATE_ACCOUNT_EMOTICON, CREATE_ACCOUNT_EMOTICON_PACK, CommandCase,
    DELETE_ACCOUNT_EMOTICON, DELETE_ACCOUNT_EMOTICON_PACK, GET_ACCOUNT_EMOTICON_STATE,
    REMOVE_GLOBAL_EMOTICON_PACK, UPDATE_ACCOUNT_EMOTICON, UPDATE_ACCOUNT_EMOTICON_PACK,
};

pub(super) fn command_cases() -> [CommandCase; 9] {
    [
        CommandCase {
            command: GET_ACCOUNT_EMOTICON_STATE,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            dto_name: "A",
            handler_error: "Failed to load account emoticons",
        },
        CommandCase {
            command: CREATE_ACCOUNT_EMOTICON_PACK,
            object_args: json!({
                "clientId": "missing-client",
                "name": "Pack",
                "usage": "Emoji"
            }),
            positional_args: json!(["missing-client", "Pack", "Emoji", null, null]),
            arity: 5,
            dto_name: "A",
            handler_error: "Failed to create emoji pack",
        },
        CommandCase {
            command: UPDATE_ACCOUNT_EMOTICON_PACK,
            object_args: json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
            positional_args: json!(["missing-client", "pack", "Pack", "Emoji", null, null]),
            arity: 6,
            dto_name: "A",
            handler_error: "Failed to update emoji pack",
        },
        CommandCase {
            command: DELETE_ACCOUNT_EMOTICON_PACK,
            object_args: json!({
                "clientId": "missing-client",
                "stateKey": "pack"
            }),
            positional_args: json!(["missing-client", "pack"]),
            arity: 2,
            dto_name: "A",
            handler_error: "Failed to delete emoji pack",
        },
        CommandCase {
            command: CREATE_ACCOUNT_EMOTICON,
            object_args: json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [0, 255],
                "mimeType": "image/png"
            }),
            positional_args: json!([
                "missing-client",
                "pack",
                "wave",
                "Emoji",
                [0, 255],
                "image/png"
            ]),
            arity: 6,
            dto_name: "A",
            handler_error: "Failed to create emoji",
        },
        CommandCase {
            command: UPDATE_ACCOUNT_EMOTICON,
            object_args: json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            positional_args: json!(["missing-client", "pack", "old", "wave", "Emoji", null, null]),
            arity: 7,
            dto_name: "UpdateAccountEmoticonRequest",
            handler_error: "Failed to update emoji",
        },
        CommandCase {
            command: DELETE_ACCOUNT_EMOTICON,
            object_args: json!({
                "clientId": "missing-client",
                "stateKey": "pack",
                "shortcode": "wave"
            }),
            positional_args: json!(["missing-client", "pack", "wave"]),
            arity: 3,
            dto_name: "A",
            handler_error: "Failed to delete emoji",
        },
        CommandCase {
            command: REMOVE_GLOBAL_EMOTICON_PACK,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "stateKey": "pack"
            }),
            positional_args: json!(["missing-client", "!room:example.org", "pack"]),
            arity: 3,
            dto_name: "A",
            handler_error: "Failed to remove favorite pack",
        },
        CommandCase {
            command: ADD_GLOBAL_EMOTICON_PACK,
            object_args: json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "stateKey": "pack"
            }),
            positional_args: json!(["missing-client", "!room:example.org", "pack"]),
            arity: 3,
            dto_name: "A",
            handler_error: "Failed to add favorite pack",
        },
    ]
}

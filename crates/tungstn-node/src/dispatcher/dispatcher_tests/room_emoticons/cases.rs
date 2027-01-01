use serde_json::{Value, json};

use super::{
    CREATE_ROOM_EMOTICON, CREATE_ROOM_EMOTICON_PACK, CommandCase, DELETE_ROOM_EMOTICON,
    DELETE_ROOM_EMOTICON_METADATA, DELETE_ROOM_EMOTICON_PACK, DELETE_ROOM_EMOTICON_REPAIR,
    DELETE_ROOM_EMOTICON_REPAIR_REQUEST, GET_ROOM_EMOTICON_STATE, MIGRATE_ROOM_EMOTICON_PACK,
    PUBLISH_ROOM_REPAIR_LOCATION, RECORD_ROOM_EMOTICON_FETCH_FAILURE,
    RECORD_ROOM_EMOTICON_VALIDATED, RELINK_ROOM_EMOTICON_METADATA, REQUEST_ROOM_EMOTICON_REPAIR,
    SYNTHESIZE_ROOM_MISSING_EMOTICON_SIDECARS, UPDATE_ROOM_EMOTICON, UPDATE_ROOM_EMOTICON_PACK,
    UPSERT_ROOM_EMOTICON_METADATA, UPSERT_ROOM_EMOTICON_REPAIR, room_not_found,
};

const CLIENT_ID: &str = "missing-client";
const ROOM_ID: &str = "!missing:example.org";
const EMOJI_ID: &str = "emoji-1";

pub(super) fn metadata() -> Value {
    json!({
        "emoji_id": EMOJI_ID,
        "pack_ref": {
            "room_id": ROOM_ID,
            "pack_state_key": "pack",
            "image_key": "wave"
        },
        "shortcode": "wave",
        "sha256": "base64:hash",
        "mime": "image/png",
        "width": 64,
        "height": null,
        "deleted": false
    })
}

pub(super) fn repair() -> Value {
    json!({
        "emoji_id": EMOJI_ID,
        "sha256": "base64:hash",
        "mxc_url": "mxc://example.org/wave",
        "mirrors": ["mxc://mirror.example.org/wave"],
        "uploaded_by": "@alice:example.org",
        "uploaded_at": 10,
        "verified_at": null
    })
}

pub(super) fn command_cases() -> [CommandCase; 19] {
    [
        CommandCase {
            command: GET_ROOM_EMOTICON_STATE,
            object_args: json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            positional_args: json!([CLIENT_ID, ROOM_ID]),
            dto_name: "A",
            min_arity: 2,
            max_arity: 2,
            outcome: room_not_found(),
        },
        CommandCase {
            command: CREATE_ROOM_EMOTICON_PACK,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "name": "Pack",
                "usage": "Emoji"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, "Pack", "Emoji", null, null]),
            dto_name: "A",
            min_arity: 6,
            max_arity: 6,
            outcome: room_not_found(),
        },
        CommandCase {
            command: UPDATE_ROOM_EMOTICON_PACK,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "name": "Pack",
                "usage": "Emoji"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, "pack", "Pack", "Emoji", null, null]),
            dto_name: "UpdateRoomEmoticonPackRequest",
            min_arity: 7,
            max_arity: 7,
            outcome: room_not_found(),
        },
        CommandCase {
            command: DELETE_ROOM_EMOTICON_PACK,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, "pack"]),
            dto_name: "A",
            min_arity: 3,
            max_arity: 3,
            outcome: room_not_found(),
        },
        CommandCase {
            command: MIGRATE_ROOM_EMOTICON_PACK,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, "pack"]),
            dto_name: "A",
            min_arity: 3,
            max_arity: 3,
            outcome: room_not_found(),
        },
        CommandCase {
            command: CREATE_ROOM_EMOTICON,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave",
                "usage": "Emoji",
                "data": [0, 255],
                "mimeType": "image/png"
            }),
            positional_args: json!([
                CLIENT_ID,
                ROOM_ID,
                "pack",
                "wave",
                "Emoji",
                [0, 255],
                "image/png"
            ]),
            dto_name: "CreateRoomEmoticonRequest",
            min_arity: 7,
            max_arity: 7,
            outcome: room_not_found(),
        },
        CommandCase {
            command: UPDATE_ROOM_EMOTICON,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "previousShortcode": "old",
                "shortcode": "wave",
                "usage": "Emoji"
            }),
            positional_args: json!([
                CLIENT_ID, ROOM_ID, "pack", "old", "wave", "Emoji", null, null
            ]),
            dto_name: "UpdateRoomEmoticonRequest",
            min_arity: 8,
            max_arity: 8,
            outcome: room_not_found(),
        },
        CommandCase {
            command: DELETE_ROOM_EMOTICON,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "stateKey": "pack",
                "shortcode": "wave"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, "pack", "wave"]),
            dto_name: "A",
            min_arity: 4,
            max_arity: 4,
            outcome: room_not_found(),
        },
        CommandCase {
            command: UPSERT_ROOM_EMOTICON_METADATA,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "metadata": metadata()
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, metadata()]),
            dto_name: "A",
            min_arity: 3,
            max_arity: 3,
            outcome: room_not_found(),
        },
        CommandCase {
            command: DELETE_ROOM_EMOTICON_METADATA,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": EMOJI_ID
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, EMOJI_ID]),
            dto_name: "A",
            min_arity: 3,
            max_arity: 3,
            outcome: room_not_found(),
        },
        CommandCase {
            command: UPSERT_ROOM_EMOTICON_REPAIR,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "repair": repair()
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, repair()]),
            dto_name: "A",
            min_arity: 3,
            max_arity: 3,
            outcome: room_not_found(),
        },
        command_case_with_emoji_id(DELETE_ROOM_EMOTICON_REPAIR),
        command_case_with_emoji_id(REQUEST_ROOM_EMOTICON_REPAIR),
        command_case_with_emoji_id(DELETE_ROOM_EMOTICON_REPAIR_REQUEST),
        CommandCase {
            command: SYNTHESIZE_ROOM_MISSING_EMOTICON_SIDECARS,
            object_args: json!({ "clientId": CLIENT_ID, "roomId": ROOM_ID }),
            positional_args: json!([CLIENT_ID, ROOM_ID]),
            dto_name: "A",
            min_arity: 2,
            max_arity: 2,
            outcome: room_not_found(),
        },
        CommandCase {
            command: PUBLISH_ROOM_REPAIR_LOCATION,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": EMOJI_ID,
                "mxcUrl": "mxc://example.org/wave"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, EMOJI_ID, "mxc://example.org/wave", []]),
            dto_name: "A",
            min_arity: 4,
            max_arity: 5,
            outcome: room_not_found(),
        },
        CommandCase {
            command: RELINK_ROOM_EMOTICON_METADATA,
            object_args: json!({
                "clientId": CLIENT_ID,
                "roomId": ROOM_ID,
                "emojiId": EMOJI_ID,
                "newImageKey": "wave-2"
            }),
            positional_args: json!([CLIENT_ID, ROOM_ID, EMOJI_ID, "wave-2"]),
            dto_name: "A",
            min_arity: 4,
            max_arity: 4,
            outcome: room_not_found(),
        },
        local_record_case(RECORD_ROOM_EMOTICON_FETCH_FAILURE),
        local_record_case(RECORD_ROOM_EMOTICON_VALIDATED),
    ]
}

fn command_case_with_emoji_id(command: &'static str) -> CommandCase {
    CommandCase {
        command,
        object_args: json!({
            "clientId": CLIENT_ID,
            "roomId": ROOM_ID,
            "emojiId": EMOJI_ID
        }),
        positional_args: json!([CLIENT_ID, ROOM_ID, EMOJI_ID]),
        dto_name: "A",
        min_arity: 3,
        max_arity: 3,
        outcome: room_not_found(),
    }
}

fn local_record_case(command: &'static str) -> CommandCase {
    CommandCase {
        command,
        object_args: json!({
            "clientId": CLIENT_ID,
            "roomId": ROOM_ID,
            "emojiId": EMOJI_ID,
            "url": null
        }),
        positional_args: json!([CLIENT_ID, ROOM_ID, EMOJI_ID, null]),
        dto_name: "A",
        min_arity: 4,
        max_arity: 4,
        outcome: room_not_found(),
    }
}

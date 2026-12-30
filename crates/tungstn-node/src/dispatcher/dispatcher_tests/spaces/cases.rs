use serde_json::json;

use super::{
    ADD_SPACE_CHILD, ADD_SPACE_LOCAL_ALIAS, BAN_SPACE_USER, CLOSE_SPACE_BRANCH, CommandCase,
    ExpectedOutcome, GET_SPACE_BRANCH_SNAPSHOT, GET_SPACE_MEMBERS, GET_SPACE_MODERATION_STATE,
    GET_SPACE_RAIL_SNAPSHOT, GET_SPACE_ROOM_FILTERS, GET_SPACE_SETTINGS, GET_SPACES,
    KICK_SPACE_USER, MUTE_SPACE_USER, OPEN_SPACE_BRANCH, PAGINATE_SPACE_BRANCH, REMOVE_SPACE_CHILD,
    REMOVE_SPACE_LOCAL_ALIAS, RESET_SPACE_BRANCH, SET_SPACE_AVATAR, SET_SPACE_BANNER,
    SET_SPACE_CANONICAL_ALIAS, SET_SPACE_DIRECTORY_VISIBILITY, SET_SPACE_GUEST_ACCESS,
    SET_SPACE_HISTORY_VISIBILITY, SET_SPACE_JOIN_RULE, SET_SPACE_NOTIFICATION_SETTING,
    SET_SPACE_ORDER, UNBAN_SPACE_USER, UNMUTE_SPACE_USER,
};

fn client_not_found() -> ExpectedOutcome {
    ExpectedOutcome::Error {
        kind: "ClientNotFound",
        message: "Client not found",
    }
}

fn other(message: &'static str) -> ExpectedOutcome {
    ExpectedOutcome::Error {
        kind: "Other",
        message,
    }
}

pub(super) fn command_cases() -> Vec<CommandCase> {
    list_and_child_cases()
        .into_iter()
        .chain(member_and_moderation_cases())
        .chain(settings_mutation_cases())
        .chain(branch_cases())
        .collect()
}

fn list_and_child_cases() -> [CommandCase; 6] {
    [
        CommandCase {
            command: GET_SPACES,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: GET_SPACE_RAIL_SNAPSHOT,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: GET_SPACE_ROOM_FILTERS,
            object_args: json!({ "clientId": "missing-client" }),
            positional_args: json!(["missing-client"]),
            arity: 1,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: SET_SPACE_ORDER,
            object_args: json!({
                "clientId": "missing-client",
                "orderedSpaceIds": []
            }),
            positional_args: json!(["missing-client", []]),
            arity: 2,
            outcome: ExpectedOutcome::Success(json!(null)),
        },
        CommandCase {
            command: ADD_SPACE_CHILD,
            object_args: json!({
                "clientId": "missing-client",
                "parentSpaceId": "!parent:example.org",
                "childId": "!child:example.org"
            }),
            positional_args: json!([
                "missing-client",
                "!parent:example.org",
                "!child:example.org"
            ]),
            arity: 3,
            outcome: other("Failed to add room to space"),
        },
        CommandCase {
            command: REMOVE_SPACE_CHILD,
            object_args: json!({
                "clientId": "missing-client",
                "parentSpaceId": "!parent:example.org",
                "childId": "!child:example.org"
            }),
            positional_args: json!([
                "missing-client",
                "!parent:example.org",
                "!child:example.org"
            ]),
            arity: 3,
            outcome: other("Failed to remove room from space"),
        },
    ]
}

fn member_and_moderation_cases() -> [CommandCase; 8] {
    [
        CommandCase {
            command: GET_SPACE_SETTINGS,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: client_not_found(),
        },
        CommandCase {
            command: GET_SPACE_MEMBERS,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: client_not_found(),
        },
        CommandCase {
            command: GET_SPACE_MODERATION_STATE,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: client_not_found(),
        },
        CommandCase {
            command: MUTE_SPACE_USER,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "@alice:example.org"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: UNMUTE_SPACE_USER,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "@alice:example.org"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: KICK_SPACE_USER,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org"
            }),
            positional_args: json!([
                "missing-client",
                "!space:example.org",
                "@alice:example.org",
                null
            ]),
            arity: 4,
            outcome: client_not_found(),
        },
        CommandCase {
            command: BAN_SPACE_USER,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org"
            }),
            positional_args: json!([
                "missing-client",
                "!space:example.org",
                "@alice:example.org",
                null
            ]),
            arity: 4,
            outcome: client_not_found(),
        },
        CommandCase {
            command: UNBAN_SPACE_USER,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "@alice:example.org"]),
            arity: 3,
            outcome: client_not_found(),
        },
    ]
}

fn settings_mutation_cases() -> [CommandCase; 10] {
    [
        CommandCase {
            command: SET_SPACE_AVATAR,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", null, null]),
            arity: 4,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_BANNER,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", null, null]),
            arity: 4,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_JOIN_RULE,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "joinRule": "Public"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "Public"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_GUEST_ACCESS,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "guestAccess": "CanJoin"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "CanJoin"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_HISTORY_VISIBILITY,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "historyVisibility": "WorldReadable"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "WorldReadable"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_CANONICAL_ALIAS,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", null]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: ADD_SPACE_LOCAL_ALIAS,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "alias": "#space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "#space:example.org"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: REMOVE_SPACE_LOCAL_ALIAS,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "alias": "#space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "#space:example.org"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_DIRECTORY_VISIBILITY,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "visibility": "Private"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "Private"]),
            arity: 3,
            outcome: client_not_found(),
        },
        CommandCase {
            command: SET_SPACE_NOTIFICATION_SETTING,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "mode": "DontNotify"
            }),
            positional_args: json!(["missing-client", "!space:example.org", "DontNotify"]),
            arity: 3,
            outcome: client_not_found(),
        },
    ]
}

fn branch_cases() -> [CommandCase; 5] {
    [
        CommandCase {
            command: OPEN_SPACE_BRANCH,
            object_args: json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: GET_SPACE_BRANCH_SNAPSHOT,
            object_args: json!({
                "clientId": "missing-client",
                "branchId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: PAGINATE_SPACE_BRANCH,
            object_args: json!({
                "clientId": "missing-client",
                "branchId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: RESET_SPACE_BRANCH,
            object_args: json!({
                "clientId": "missing-client",
                "branchId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: other("Client not found: missing-client"),
        },
        CommandCase {
            command: CLOSE_SPACE_BRANCH,
            object_args: json!({
                "clientId": "missing-client",
                "branchId": "!space:example.org"
            }),
            positional_args: json!(["missing-client", "!space:example.org"]),
            arity: 2,
            outcome: other("Client not found: missing-client"),
        },
    ]
}

use serde_json::{Value, json};

use super::{
    BAN_SPACE_USER, GET_SPACES, KICK_SPACE_USER, SET_SPACE_AVATAR, SET_SPACE_CANONICAL_ALIAS,
    SET_SPACE_DIRECTORY_VISIBILITY, SET_SPACE_GUEST_ACCESS, SET_SPACE_HISTORY_VISIBILITY,
    SET_SPACE_JOIN_RULE, SET_SPACE_NOTIFICATION_SETTING, SET_SPACE_ORDER, assert_invalid_arguments,
    command_cases, test_state,
};

#[tokio::test]
async fn request_dtos_preserve_anonymous_struct_diagnostics() {
    let (state, data_dir) = test_state("spaces-request-contract");

    for case in command_cases() {
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        )
        .await;

        let mut snake_case = case
            .object_args
            .as_object()
            .expect("fixture should be an object")
            .clone();
        let client_id = snake_case
            .remove("clientId")
            .expect("fixture should contain clientId");
        snake_case.insert("client_id".to_owned(), client_id);
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Object(snake_case),
            "Invalid arguments: missing field `clientId`",
        )
        .await;

        let mut underlength = case
            .positional_args
            .as_array()
            .expect("fixture should be positional")
            .clone();
        assert_eq!(underlength.len(), case.arity, "{}", case.command);
        underlength.pop();
        let element_suffix = if case.arity == 1 {
            "element"
        } else {
            "elements"
        };
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(underlength),
            &format!(
                "Invalid arguments: invalid length {}, expected struct A with {} {element_suffix}",
                case.arity - 1,
                case.arity
            ),
        )
        .await;

        let mut overlength = case
            .positional_args
            .as_array()
            .expect("fixture should be positional")
            .clone();
        overlength.push(json!("extra"));
        assert_invalid_arguments(
            &state,
            case.command,
            Value::Array(overlength),
            &format!(
                "Invalid arguments: invalid length {}, expected fewer elements in array",
                case.arity + 1
            ),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn top_level_scalars_and_common_fields_preserve_exact_diagnostics() {
    let (state, data_dir) = test_state("spaces-scalar-contract");

    for (args, expected_message) in [
        (
            json!(true),
            "Invalid arguments: invalid type: boolean `true`, expected struct A",
        ),
        (
            json!(42),
            "Invalid arguments: invalid type: integer `42`, expected struct A",
        ),
        (
            json!("ignored"),
            "Invalid arguments: invalid type: string \"ignored\", expected struct A",
        ),
        (
            json!({ "clientId": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, GET_SPACES, args, expected_message).await;
    }

    for (args, expected_message) in [
        (
            json!({
                "clientId": "missing-client",
                "orderedSpaceIds": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a sequence",
        ),
        (
            json!({
                "clientId": "missing-client",
                "orderedSpaceIds": ["!space:example.org", 42]
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, SET_SPACE_ORDER, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn optional_string_and_byte_fields_preserve_exact_diagnostics() {
    let (state, data_dir) = test_state("spaces-option-field-contract");

    for (command, args, expected_message) in [
        (
            KICK_SPACE_USER,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org",
                "reason": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            BAN_SPACE_USER,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "userId": "@alice:example.org",
                "reason": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            SET_SPACE_CANONICAL_ALIAS,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "canonicalAlias": false
            }),
            "Invalid arguments: invalid type: boolean `false`, expected a string",
        ),
        (
            SET_SPACE_AVATAR,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "avatarBytes": "AAE=",
                "avatarMimeType": "image/png"
            }),
            "Invalid arguments: invalid type: string \"AAE=\", expected a sequence",
        ),
        (
            SET_SPACE_AVATAR,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "avatarBytes": [0, 256],
                "avatarMimeType": "image/png"
            }),
            "Invalid arguments: invalid value: integer `256`, expected u8",
        ),
        (
            SET_SPACE_AVATAR,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "avatarMimeType": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn enum_fields_preserve_exact_variant_diagnostics() {
    let (state, data_dir) = test_state("spaces-enum-diagnostic-contract");

    for (command, args, expected_message) in [
        (
            SET_SPACE_JOIN_RULE,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "joinRule": "public"
            }),
            "Invalid arguments: unknown variant `public`, expected one of `Public`, `Invite`, `Knock`, `Private`, `Restricted`, `KnockRestricted`, `Custom`",
        ),
        (
            SET_SPACE_GUEST_ACCESS,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "guestAccess": "can_join"
            }),
            "Invalid arguments: unknown variant `can_join`, expected one of `CanJoin`, `Forbidden`, `Custom`",
        ),
        (
            SET_SPACE_HISTORY_VISIBILITY,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "historyVisibility": "shared"
            }),
            "Invalid arguments: unknown variant `shared`, expected one of `WorldReadable`, `Shared`, `Invited`, `Joined`, `Custom`",
        ),
        (
            SET_SPACE_DIRECTORY_VISIBILITY,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "visibility": "private"
            }),
            "Invalid arguments: unknown variant `private`, expected one of `Public`, `Private`, `Unsupported`, `Unknown`",
        ),
        (
            SET_SPACE_NOTIFICATION_SETTING,
            json!({
                "clientId": "missing-client",
                "spaceId": "!space:example.org",
                "mode": "muted"
            }),
            "Invalid arguments: unknown variant `muted`, expected one of `Default`, `Notify`, `MentionsOnly`, `DontNotify`",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

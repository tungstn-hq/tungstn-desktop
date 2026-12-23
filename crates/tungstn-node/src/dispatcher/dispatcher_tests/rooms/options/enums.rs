use serde_json::json;

use super::super::{
    CREATE_ROOM_ENTRY, SET_MEMBER_ROLE, SET_ROOM_DIRECTORY_VISIBILITY, SET_ROOM_GUEST_ACCESS,
    SET_ROOM_HISTORY_VISIBILITY, SET_ROOM_JOIN_RULE, SET_ROOM_NOTIFICATION_MODE,
    SET_ROOM_NOTIFICATION_SETTING, test_state,
};
use super::assert_decodes_to_fixture_outcome;

#[tokio::test]
async fn member_roles_preserve_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("base-room-member-role-enums");

    for role in ["Administrator", "Moderator", "Member"] {
        assert_decodes_to_fixture_outcome(
            &state,
            SET_MEMBER_ROLE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "userId": "@alice:example.org",
                "role": role
            }),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn create_room_types_and_visibilities_preserve_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("base-room-create-enums");

    for room_type in ["Default", "PhotoAlbum", "Space", "VoipRoom", "Calendar"] {
        assert_decodes_to_fixture_outcome(
            &state,
            CREATE_ROOM_ENTRY,
            json!({
                "clientId": "missing-client",
                "request": {
                    "name": "Room",
                    "room_type": room_type,
                    "visibility": "Private",
                    "enable_e2ee": true
                }
            }),
        )
        .await;
    }

    for visibility in ["Public", "Private", "Restricted"] {
        assert_decodes_to_fixture_outcome(
            &state,
            CREATE_ROOM_ENTRY,
            json!({
                "clientId": "missing-client",
                "request": {
                    "name": "Room",
                    "room_type": "Default",
                    "visibility": visibility,
                    "enable_e2ee": true,
                    "room_alias_name": "room"
                }
            }),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn room_access_enums_preserve_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("base-room-access-enums");

    for (command, field, variants) in [
        (
            SET_ROOM_JOIN_RULE,
            "joinRule",
            &[
                "Public",
                "Invite",
                "Knock",
                "Restricted",
                "KnockRestricted",
                "Private",
                "Custom",
                "Unknown",
            ][..],
        ),
        (
            SET_ROOM_GUEST_ACCESS,
            "guestAccess",
            &["CanJoin", "Forbidden", "Custom"][..],
        ),
        (
            SET_ROOM_HISTORY_VISIBILITY,
            "historyVisibility",
            &["WorldReadable", "Shared", "Invited", "Joined", "Custom"][..],
        ),
        (
            SET_ROOM_DIRECTORY_VISIBILITY,
            "visibility",
            &["Public", "Private", "Unsupported", "Unknown"][..],
        ),
    ] {
        for variant in variants {
            let mut args = json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org"
            });
            args[field] = json!(variant);
            assert_decodes_to_fixture_outcome(&state, command, args).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn notification_enums_preserve_every_legacy_variant_spelling() {
    let (state, data_dir) = test_state("base-room-notification-enums");

    for mode in ["Default", "Notify", "MentionsOnly", "DontNotify"] {
        assert_decodes_to_fixture_outcome(
            &state,
            SET_ROOM_NOTIFICATION_SETTING,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "mode": mode
            }),
        )
        .await;
    }

    for mode in ["Notify", "MentionsOnly", "DontNotify"] {
        assert_decodes_to_fixture_outcome(
            &state,
            SET_ROOM_NOTIFICATION_MODE,
            json!({
                "clientId": "missing-client",
                "roomId": "!room:example.org",
                "mode": mode
            }),
        )
        .await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

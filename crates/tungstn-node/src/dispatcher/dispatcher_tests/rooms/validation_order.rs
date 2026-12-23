//! Deterministic handler validation-order coverage for Base Rooms commands.

use serde_json::{Value, json};

use super::{
    ADD_ROOM_LOCAL_ALIAS, CREATE_ROOM_ENTRY, DISCARD_LOCAL_MESSAGE, GET_ROOM, GET_ROOM_PERMISSIONS,
    JOIN_ROOM_BY_ADDRESS, KNOCK_ROOM_BY_ADDRESS, PREVIEW_ROOM_BY_ADDRESS, RETRY_LOCAL_MESSAGE,
    SEND_MESSAGE, UPLOAD_ATTACHMENT, UPLOAD_ATTACHMENT_FILE, assert_invalid_arguments,
    assert_outcome, error, test_state,
};

fn create_room_request(visibility: &str, room_alias_name: Value) -> Value {
    json!({
        "name": "General",
        "topic": null,
        "room_type": "Default",
        "visibility": visibility,
        "enable_e2ee": true,
        "room_alias_name": room_alias_name,
        "parent_space_id": null
    })
}

#[tokio::test]
async fn visible_room_lookup_precedes_client_and_room_id_validation() {
    let (state, data_dir) = test_state("base-room-visible-lookup-order");
    let expected = error("RoomNotFound", "Room not found");

    assert_outcome(
        &state,
        GET_ROOM,
        json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
        &expected,
    )
    .await;
    assert_outcome(
        &state,
        SEND_MESSAGE,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "body": "hello"
        }),
        &expected,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn matrix_room_lookup_resolves_client_before_room_id() {
    let (state, data_dir) = test_state("base-room-client-lookup-order");
    let expected = error("ClientNotFound", "Client not found");

    assert_outcome(
        &state,
        GET_ROOM_PERMISSIONS,
        json!({ "clientId": "missing-client", "roomId": "not-a-room-id" }),
        &expected,
    )
    .await;
    assert_outcome(
        &state,
        ADD_ROOM_LOCAL_ALIAS,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "alias": "not-a-room-alias"
        }),
        &expected,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn attachment_base64_validation_precedes_room_lookup() {
    let (state, data_dir) = test_state("base-room-base64-order");

    assert_invalid_arguments(
        &state,
        UPLOAD_ATTACHMENT,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "filename": "image.png",
            "mimeType": "image/png",
            "dataBase64": "***"
        }),
        "Invalid attachment data",
    )
    .await;

    let expected = error("RoomNotFound", "Room not found");
    assert_outcome(
        &state,
        UPLOAD_ATTACHMENT,
        json!({
            "clientId": "missing-client",
            "roomId": "not-a-room-id",
            "filename": "image.png",
            "mimeType": "image/png",
            "dataBase64": "AAE="
        }),
        &expected,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn attachment_file_checks_precede_room_lookup() {
    let (state, data_dir) = test_state("base-room-file-order");
    let staged_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&staged_job).expect("create staged upload dir");
    let missing_path = staged_job.join("missing.png");
    let outside_path = data_dir.join("source");
    std::fs::write(&outside_path, [0_u8, 1]).expect("write outside attachment fixture");
    let valid_path = staged_job.join("source");
    std::fs::write(&valid_path, [0_u8, 1]).expect("write attachment fixture");

    for path in [
        "invalid\0path".to_owned(),
        missing_path.to_string_lossy().into_owned(),
        outside_path.to_string_lossy().into_owned(),
        data_dir.to_string_lossy().into_owned(),
    ] {
        assert_invalid_arguments(
            &state,
            UPLOAD_ATTACHMENT_FILE,
            file_upload_args(path),
            "Staged upload file is unavailable",
        )
        .await;
    }

    let expected = error("ClientNotFound", "Client not found");
    assert_outcome(
        &state,
        UPLOAD_ATTACHMENT_FILE,
        file_upload_args(valid_path.to_string_lossy().into_owned()),
        &expected,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn staged_emoticon_and_tag_icon_file_checks_precede_room_and_client_lookup() {
    let (state, data_dir) = test_state("staged-emoticon-tag-icon-order");
    let staged_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&staged_job).expect("create staged upload dir");
    let outside_path = data_dir.join("source");
    std::fs::write(&outside_path, b"GIF89a").expect("write outside fixture");
    let valid_path = staged_job.join("source");
    std::fs::write(&valid_path, b"GIF89a").expect("write valid staged fixture");

    let oversized_job = data_dir
        .join("desktop-uploads")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&oversized_job).expect("create oversized dir");
    let oversized_path = oversized_job.join("source");
    std::fs::File::create(&oversized_path)
        .expect("create oversized file")
        .set_len((tungstn_core::emoticons::MAX_EMOTICON_BYTES as u64) + 1)
        .expect("size oversized file");

    let build_cases = |path: String| -> Vec<(&'static str, Value, (&'static str, &'static str))> {
        vec![
            (
                "upload_power_level_tag_icon_file",
                json!({
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "path": path,
                    "mimeType": "image/png"
                }),
                ("ClientNotFound", "Client not found"),
            ),
            (
                "create_room_emoticon_pack_file",
                json!({
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "name": "Pack",
                    "usage": "All",
                    "path": path,
                    "mimeType": "image/png"
                }),
                ("RoomNotFound", "Room not found"),
            ),
            (
                "update_room_emoticon_pack_file",
                json!({
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "stateKey": "pack",
                    "name": "Pack",
                    "usage": "All",
                    "path": path,
                    "mimeType": "image/png"
                }),
                ("RoomNotFound", "Room not found"),
            ),
            (
                "create_room_emoticon_file",
                json!({
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "stateKey": "pack",
                    "shortcode": "wave",
                    "usage": "Emoji",
                    "path": path,
                    "mimeType": "image/png"
                }),
                ("RoomNotFound", "Room not found"),
            ),
            (
                "update_room_emoticon_file",
                json!({
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "stateKey": "pack",
                    "previousShortcode": "wave",
                    "shortcode": "hi",
                    "usage": "Emoji",
                    "path": path,
                    "mimeType": "image/png"
                }),
                ("RoomNotFound", "Room not found"),
            ),
        ]
    };

    for bad_path in [
        "invalid\0path".to_owned(),
        outside_path.to_string_lossy().into_owned(),
        staged_job.join("missing").to_string_lossy().into_owned(),
    ] {
        for (command, args, _) in build_cases(bad_path) {
            assert_invalid_arguments(&state, command, args, "Staged upload file is unavailable")
                .await;
        }
    }

    for (command, args, _) in build_cases(oversized_path.to_string_lossy().into_owned()) {
        let err = crate::dispatcher::dispatch(&state, command, args)
            .await
            .expect_err("oversized staged file must fail before lookup");
        assert!(matches!(
            err.kind,
            tungstn_ipc_types::ErrorKind::InvalidArguments
        ));
        if command == "upload_power_level_tag_icon_file" {
            assert_eq!(err.message, "Role icon images cannot exceed 8 MiB");
        } else {
            assert_eq!(
                err.code,
                Some(tungstn_ipc_types::CommandErrorCode::EmoticonTooLarge)
            );
        }
    }

    for (command, args, (expected_kind, expected_message)) in
        build_cases(valid_path.to_string_lossy().into_owned())
    {
        let expected = error(expected_kind, expected_message);
        assert_outcome(&state, command, args, &expected).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

fn file_upload_args(path: String) -> Value {
    json!({
        "clientId": "missing-client",
        "roomId": "not-a-room-id",
        "path": path,
        "filename": "image.png",
        "mimeType": "image/png"
    })
}

#[tokio::test]
async fn public_room_alias_validation_precedes_client_lookup() {
    let (state, data_dir) = test_state("base-room-alias-order");

    for alias in [Value::Null, json!("   ")] {
        assert_invalid_arguments(
            &state,
            CREATE_ROOM_ENTRY,
            json!({
                "clientId": "missing-client",
                "request": create_room_request("Public", alias)
            }),
            "Public rooms need a room address.",
        )
        .await;
    }

    let expected = error(
        "Other",
        "Failed to create room or space: Client not found: missing-client",
    );
    assert_outcome(
        &state,
        CREATE_ROOM_ENTRY,
        json!({
            "clientId": "missing-client",
            "request": create_room_request("Public", json!("general"))
        }),
        &expected,
    )
    .await;

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn address_commands_project_parse_and_session_failures_to_exact_messages() {
    let (state, data_dir) = test_state("base-room-address-order");

    for (address, expected_kind) in [
        ("not-a-room-address", "InvalidArguments"),
        ("!room:example.org", "Other"),
    ] {
        for (command, message) in [
            (
                JOIN_ROOM_BY_ADDRESS,
                "Failed to join room. Check the address and try again.",
            ),
            (
                PREVIEW_ROOM_BY_ADDRESS,
                "Failed to load room access details. Check the address and try again.",
            ),
            (
                KNOCK_ROOM_BY_ADDRESS,
                "Failed to request access. Check the address and try again.",
            ),
        ] {
            let expected = error(expected_kind, message);
            let args = if command == KNOCK_ROOM_BY_ADDRESS {
                json!({
                    "clientId": "missing-client",
                    "address": address,
                    "reason": "Please let me in"
                })
            } else {
                json!({ "clientId": "missing-client", "address": address })
            };
            assert_outcome(&state, command, args, &expected).await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn retry_and_discard_fail_at_timeline_lookup_before_transaction_handling() {
    let (state, data_dir) = test_state("base-room-local-echo-order");

    for (command, message) in [
        (RETRY_LOCAL_MESSAGE, "Failed to retry message"),
        (DISCARD_LOCAL_MESSAGE, "Failed to discard message"),
    ] {
        let expected = error("Other", message);
        for transaction_id in ["", "not-a-transaction-id"] {
            assert_outcome(
                &state,
                command,
                json!({
                    "clientId": "missing-client",
                    "roomId": "not-a-room-id",
                    "transactionId": transaction_id
                }),
                &expected,
            )
            .await;
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

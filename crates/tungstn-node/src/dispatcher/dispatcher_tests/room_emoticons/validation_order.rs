use serde_json::{Value, json};

use super::{
    RECORD_ROOM_EMOTICON_FETCH_FAILURE, RECORD_ROOM_EMOTICON_VALIDATED, assert_outcome,
    command_cases, room_not_found, test_state,
};

#[tokio::test]
async fn room_lookup_precedes_inner_identifier_media_and_sidecar_validation() {
    let (state, data_dir) = test_state("room-emoticon-room-lookup-order");

    for case in command_cases().into_iter().take(16) {
        let mut args = case.object_args;
        args["clientId"] = json!("not-a-client-id");
        args["roomId"] = json!("not-a-room-id");
        if args.get("mimeType").is_some() {
            args["mimeType"] = json!("not a MIME type");
        }
        if args.get("avatarMimeType").is_some() {
            args["avatarMimeType"] = json!("not a MIME type");
        }
        if args.get("mxcUrl").is_some() {
            args["mxcUrl"] = json!("not-an-mxc-url");
        }
        if args.get("metadata").is_some() {
            args["metadata"]["emoji_id"] = json!("");
            args["metadata"]["pack_ref"]["room_id"] = json!("not-a-room-id");
            args["metadata"]["sha256"] = json!("not-a-hash");
        }
        if args.get("repair").is_some() {
            args["repair"]["emoji_id"] = json!("");
            args["repair"]["mxc_url"] = json!("not-an-mxc-url");
            args["repair"]["uploaded_by"] = json!("not-a-user-id");
        }

        assert_outcome(&state, case.command, args, &room_not_found()).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn healing_record_commands_reject_unknown_rooms_without_writing_store() {
    let (state, data_dir) = test_state("room-emoticon-healing-forwarding");
    let healing = &state.app.emoji_healing();

    let fetch_args = json!([
        "fetch-client",
        "fetch-room",
        "fetch-emoji",
        "mxc://bad.example.org/fetch"
    ]);
    assert_outcome(
        &state,
        RECORD_ROOM_EMOTICON_FETCH_FAILURE,
        fetch_args,
        &room_not_found(),
    )
    .await;
    assert!(
        healing
            .get("fetch-client", "fetch-room", "fetch-emoji")
            .is_none(),
        "unknown/non-joined rooms must never write to emoji_healing"
    );

    assert_outcome(
        &state,
        RECORD_ROOM_EMOTICON_VALIDATED,
        json!([
            "validated-client",
            "validated-room",
            "validated-emoji",
            "mxc://good.example.org/validated"
        ]),
        &room_not_found(),
    )
    .await;
    assert!(
        healing
            .get("validated-client", "validated-room", "validated-emoji")
            .is_none(),
        "unknown/non-joined rooms must never write to emoji_healing"
    );

    for (command, emoji_id) in [
        (RECORD_ROOM_EMOTICON_FETCH_FAILURE, "omitted-fetch"),
        (RECORD_ROOM_EMOTICON_VALIDATED, "omitted-validated"),
    ] {
        let mut args = json!({
            "clientId": "option-client",
            "roomId": "option-room",
            "emojiId": emoji_id
        });
        assert_outcome(&state, command, args.clone(), &room_not_found()).await;
        args["url"] = Value::Null;
        assert_outcome(&state, command, args, &room_not_found()).await;
        assert!(
            healing
                .get("option-client", "option-room", emoji_id)
                .is_none()
        );
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

use serde_json::{Value, json};

use super::{
    RECORD_ROOM_EMOTICON_FETCH_FAILURE, RECORD_ROOM_EMOTICON_VALIDATED, assert_outcome,
    command_cases, room_not_found, test_state, unit_success,
};
use crate::dispatcher::dispatch;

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
async fn healing_record_commands_preserve_local_store_key_and_url_forwarding() {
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
        &unit_success(),
    )
    .await;
    let fetch = healing
        .get("fetch-client", "fetch-room", "fetch-emoji")
        .expect("the exact positional healing key should be recorded");
    assert!(fetch.last_fetch_failed_at.is_some());
    assert_eq!(fetch.bad_candidate_urls, ["mxc://bad.example.org/fetch"]);
    assert!(
        healing
            .get("fetch-room", "fetch-client", "fetch-emoji")
            .is_none(),
        "same-typed client and room fields must not be transposed"
    );
    assert!(
        healing
            .get("fetch-client", "fetch-emoji", "fetch-room")
            .is_none(),
        "same-typed room and emoji fields must not be transposed"
    );

    dispatch(
        &state,
        RECORD_ROOM_EMOTICON_FETCH_FAILURE,
        json!({
            "clientId": "validated-client",
            "roomId": "validated-room",
            "emojiId": "validated-emoji",
            "url": "mxc://good.example.org/validated"
        }),
    )
    .await
    .expect("fetch failure should seed the validation record");
    let failed_at = healing
        .get("validated-client", "validated-room", "validated-emoji")
        .and_then(|record| record.last_fetch_failed_at)
        .expect("failure timestamp should be recorded");

    assert_outcome(
        &state,
        RECORD_ROOM_EMOTICON_VALIDATED,
        json!([
            "validated-client",
            "validated-room",
            "validated-emoji",
            "mxc://good.example.org/validated"
        ]),
        &unit_success(),
    )
    .await;
    let validated = healing
        .get("validated-client", "validated-room", "validated-emoji")
        .expect("the exact validated healing key should be recorded");
    assert_eq!(validated.last_fetch_failed_at, None);
    let validated_at = validated
        .last_validated_at
        .expect("validation timestamp should be recorded");
    assert!(validated_at >= failed_at);
    assert_eq!(
        validated.last_validated_url.as_deref(),
        Some("mxc://good.example.org/validated")
    );
    assert!(validated.bad_candidate_urls.is_empty());

    for (command, emoji_id) in [
        (RECORD_ROOM_EMOTICON_FETCH_FAILURE, "omitted-fetch"),
        (RECORD_ROOM_EMOTICON_VALIDATED, "omitted-validated"),
    ] {
        let mut args = json!({
            "clientId": "option-client",
            "roomId": "option-room",
            "emojiId": emoji_id
        });
        assert_outcome(&state, command, args.clone(), &unit_success()).await;
        args["url"] = Value::Null;
        assert_outcome(&state, command, args, &unit_success()).await;
        let record = healing
            .get("option-client", "option-room", emoji_id)
            .expect("omitted and null URLs should still write a record");
        if command == RECORD_ROOM_EMOTICON_FETCH_FAILURE {
            assert!(record.last_fetch_failed_at.is_some());
            assert!(record.bad_candidate_urls.is_empty());
        } else {
            assert!(record.last_validated_at.is_some());
            assert_eq!(record.last_validated_url, None);
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

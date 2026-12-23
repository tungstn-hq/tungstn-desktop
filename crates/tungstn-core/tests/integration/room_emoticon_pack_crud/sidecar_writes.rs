use super::support::EmoticonPackFixture;
use serde_json::{Value, json};
use tungstn_core::{
    emoticons::{EmoticonPackRef, TungstnEmojiMeta, TungstnEmojiRepair},
    error::CoreError,
    room::RoomHandle,
};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

const ROOM_ID: &str = "!emoticon-packs:example.org";
const EMOJI_ID: &str = "emoji-1";
const META_EVENT_TYPE: &str = "com.tungstn.emoji.meta";
const REPAIR_EVENT_TYPE: &str = "com.tungstn.emoji.repair";
const REPAIR_REQUEST_EVENT_TYPE: &str = "com.tungstn.emoji.repair_request";
const SIDECAR_WRITE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.(meta|repair|repair_request)/.*$";
const REPAIR_WRITE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.repair/.*$";
const REPAIR_REQUEST_WRITE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.repair_request/.*$";

fn metadata() -> TungstnEmojiMeta {
    TungstnEmojiMeta {
        emoji_id: EMOJI_ID.to_owned(),
        pack_ref: EmoticonPackRef {
            room_id: ROOM_ID.to_owned(),
            pack_state_key: "pack".to_owned(),
            image_key: "wave".to_owned(),
        },
        shortcode: "wave".to_owned(),
        sha256: "base64:metadata-hash".to_owned(),
        mime: "image/png".to_owned(),
        width: Some(64),
        height: None,
        deleted: false,
    }
}

fn repair() -> TungstnEmojiRepair {
    TungstnEmojiRepair {
        emoji_id: EMOJI_ID.to_owned(),
        sha256: "base64:repair-hash".to_owned(),
        mxc_url: "mxc://example.org/repaired".to_owned(),
        mirrors: vec![
            "mxc://mirror-a.example.org/repaired".to_owned(),
            "mxc://mirror-b.example.org/repaired".to_owned(),
        ],
        uploaded_by: "@alice:example.org".to_owned(),
        uploaded_at: i64::MIN,
        verified_at: None,
    }
}

fn expected_repair_body() -> Value {
    json!({
        "emoji_id": EMOJI_ID,
        "sha256": "base64:repair-hash",
        "mxc_url": "mxc://example.org/repaired",
        "mirrors": [
            "mxc://mirror-a.example.org/repaired",
            "mxc://mirror-b.example.org/repaired",
        ],
        "uploaded_by": "@alice:example.org",
        "uploaded_at": i64::MIN,
        "verified_at": null,
    })
}

fn expected_successful_writes() -> Vec<(String, Value)> {
    vec![
        (
            format!("{META_EVENT_TYPE}/{EMOJI_ID}"),
            json!({
                "emoji_id": EMOJI_ID,
                "pack_ref": {
                    "room_id": ROOM_ID,
                    "pack_state_key": "pack",
                    "image_key": "wave",
                },
                "shortcode": "wave",
                "sha256": "base64:metadata-hash",
                "mime": "image/png",
                "width": 64,
                "height": null,
                "deleted": false,
            }),
        ),
        (format!("{META_EVENT_TYPE}/{EMOJI_ID}"), json!({})),
        (
            format!("{REPAIR_EVENT_TYPE}/{EMOJI_ID}"),
            expected_repair_body(),
        ),
        (format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), json!({})),
        (format!("{REPAIR_EVENT_TYPE}/{EMOJI_ID}"), json!({})),
        (format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), json!({})),
    ]
}

async fn mock_write_response(
    fixture: &EmoticonPackFixture,
    path: &str,
    response: ResponseTemplate,
    expected_requests: u64,
) {
    Mock::given(method("PUT"))
        .and(path_regex(path))
        .respond_with(response)
        .expect(expected_requests)
        .mount(&fixture.server)
        .await;
}

async fn exercise_successful_writes(handle: &RoomHandle) {
    handle
        .emoticons()
        .upsert_metadata(metadata())
        .await
        .expect("metadata upsert should succeed");
    handle
        .emoticons()
        .delete_metadata(EMOJI_ID)
        .await
        .expect("metadata deletion should succeed");
    handle
        .emoticons()
        .upsert_repair(repair())
        .await
        .expect("repair upsert and request cleanup should succeed");
    handle
        .emoticons()
        .delete_repair(EMOJI_ID)
        .await
        .expect("repair deletion should succeed");
    handle
        .emoticons()
        .delete_repair_request(EMOJI_ID)
        .await
        .expect("repair-request deletion should succeed");
}

#[tokio::test]
async fn focused_sidecar_writes_preserve_exact_successful_state_traffic() {
    let fixture = EmoticonPackFixture::joined().await;
    mock_write_response(
        &fixture,
        SIDECAR_WRITE_PATH,
        ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$sidecar-state" })),
        6,
    )
    .await;

    exercise_successful_writes(&fixture.handle).await;

    assert_eq!(fixture.state_writes().await, expected_successful_writes());
}

#[tokio::test]
async fn focused_sidecar_writes_preserve_both_repair_failure_boundaries() {
    const FIRST_ERROR: &str = "Emoticon repair writes are disabled";
    const CLEANUP_ERROR: &str = "Emoticon repair-request cleanup is disabled";

    let first_failure = EmoticonPackFixture::joined().await;
    mock_write_response(
        &first_failure,
        REPAIR_WRITE_PATH,
        matrix_error(FIRST_ERROR),
        1,
    )
    .await;
    let error = first_failure
        .handle
        .emoticons()
        .upsert_repair(repair())
        .await
        .expect_err("repair write rejection should propagate");
    assert_matrix_error(error, FIRST_ERROR);
    assert_eq!(
        first_failure.state_writes().await,
        vec![(
            format!("{REPAIR_EVENT_TYPE}/{EMOJI_ID}"),
            expected_repair_body(),
        )],
        "a failed repair write must not tombstone the request"
    );

    let cleanup_failure = EmoticonPackFixture::joined().await;
    mock_write_response(
        &cleanup_failure,
        REPAIR_WRITE_PATH,
        ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$repair-state" })),
        1,
    )
    .await;
    mock_write_response(
        &cleanup_failure,
        REPAIR_REQUEST_WRITE_PATH,
        matrix_error(CLEANUP_ERROR),
        1,
    )
    .await;
    let error = cleanup_failure
        .handle
        .emoticons()
        .upsert_repair(repair())
        .await
        .expect_err("repair-request cleanup rejection should propagate");
    assert_matrix_error(error, CLEANUP_ERROR);
    assert_eq!(
        cleanup_failure.state_writes().await,
        vec![
            (
                format!("{REPAIR_EVENT_TYPE}/{EMOJI_ID}"),
                expected_repair_body(),
            ),
            (format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), json!({}),),
        ],
        "the successful repair write should remain before cleanup fails"
    );
}

fn matrix_error(message: &str) -> ResponseTemplate {
    ResponseTemplate::new(403).set_body_json(json!({
        "errcode": "M_FORBIDDEN",
        "error": message,
    }))
}

fn assert_matrix_error(error: CoreError, expected_message: &str) {
    let display = error.to_string();
    let CoreError::MatrixApi { kind, code, msg } = error else {
        panic!("the focused API should retain Matrix API classification");
    };
    assert_eq!(kind, "M_FORBIDDEN", "Matrix error kind");
    assert_eq!(code.as_deref(), Some("403"), "HTTP status");
    assert_eq!(msg, expected_message, "Matrix error message");
    assert_eq!(
        display,
        format!("matrix API error (M_FORBIDDEN): {expected_message}"),
        "displayed Matrix error"
    );
}

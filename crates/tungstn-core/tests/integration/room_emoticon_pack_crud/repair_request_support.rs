use super::support::{EmoticonPackFixture, ROOM_STATE_PATH};
use serde_json::{Value, json};
use tungstn_core::error::CoreError;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

pub(super) const ROOM_ID: &str = "!emoticon-packs:example.org";
pub(super) const EMOJI_ID: &str = "emoji-1";
pub(super) const META_EVENT_TYPE: &str = "com.tungstn.emoji.meta";
pub(super) const REPAIR_EVENT_TYPE: &str = "com.tungstn.emoji.repair";
pub(super) const REPAIR_REQUEST_EVENT_TYPE: &str = "com.tungstn.emoji.repair_request";
pub(super) const REPAIR_REQUEST_WRITE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.repair_request/emoji-1$";

pub(super) fn metadata_event(fixture: &EmoticonPackFixture) -> Value {
    fixture.state_event(
        META_EVENT_TYPE,
        EMOJI_ID,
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
            "height": 32,
            "deleted": false,
        }),
    )
}

pub(super) fn repair_event(fixture: &EmoticonPackFixture) -> Value {
    fixture.state_event(
        REPAIR_EVENT_TYPE,
        EMOJI_ID,
        json!({
            "emoji_id": EMOJI_ID,
            "sha256": "base64:metadata-hash",
            "mxc_url": "mxc://example.org/repaired-wave",
            "mirrors": ["mxc://mirror.example.org/repaired-wave"],
            "uploaded_by": "@repairer:example.org",
            "uploaded_at": 8,
            "verified_at": 9,
        }),
    )
}

pub(super) fn request_event(
    fixture: &EmoticonPackFixture,
    claimed_by: Option<&str>,
    claimed_until: Option<i64>,
    last_error: Option<&str>,
) -> Value {
    fixture.state_event(
        REPAIR_REQUEST_EVENT_TYPE,
        EMOJI_ID,
        json!({
            "emoji_id": EMOJI_ID,
            "sha256": "base64:metadata-hash",
            "requested_by": "@requester:example.org",
            "requested_at": 10,
            "last_known_url": "mxc://example.org/original-wave",
            "attempts": 3,
            "claimed_by": claimed_by,
            "claimed_until": claimed_until,
            "last_error": last_error,
        }),
    )
}

pub(super) async fn mock_room_state(fixture: &EmoticonPackFixture, events: Vec<Value>) {
    Mock::given(method("GET"))
        .and(path_regex(ROOM_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(events))
        .mount(&fixture.server)
        .await;
}

pub(super) async fn mock_repair_request_write(
    fixture: &EmoticonPackFixture,
    response: ResponseTemplate,
) {
    Mock::given(method("PUT"))
        .and(path_regex(REPAIR_REQUEST_WRITE_PATH))
        .respond_with(response)
        .expect(1)
        .mount(&fixture.server)
        .await;
}

pub(super) fn successful_write() -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$repair-request" }))
}

pub(super) fn matrix_error(message: &str) -> ResponseTemplate {
    ResponseTemplate::new(403).set_body_json(json!({
        "errcode": "M_FORBIDDEN",
        "error": message,
    }))
}

pub(super) fn assert_matrix_error(error: CoreError, expected_message: &str) {
    let display = error.to_string();
    let CoreError::MatrixApi { kind, code, msg } = error else {
        panic!("the focused API should retain Matrix API classification");
    };
    assert_eq!(kind, "M_FORBIDDEN");
    assert_eq!(code.as_deref(), Some("403"));
    assert_eq!(msg, expected_message);
    assert_eq!(
        display,
        format!("matrix API error (M_FORBIDDEN): {expected_message}")
    );
}

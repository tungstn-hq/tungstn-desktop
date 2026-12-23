use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::{
    repair_request_support::{EMOJI_ID, META_EVENT_TYPE},
    support::EmoticonPackFixture,
};

pub(super) const REPAIRED_MXC: &str = "mxc://example.org/published-wave";
pub(super) const REPAIR_MIRRORS: [&str; 2] = [
    "mxc://mirror-a.example.org/published-wave",
    "mxc://mirror-b.example.org/published-wave",
];

const SIDECAR_WRITE_PATH: &str = r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.(meta|repair|repair_request)/emoji-1$";
const METADATA_WRITE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.meta/emoji-1$";

pub(super) fn expected_relinked_metadata() -> Value {
    json!({
        "emoji_id": EMOJI_ID,
        "pack_ref": {
            "room_id": "!emoticon-packs:example.org",
            "pack_state_key": "pack",
            "image_key": "renamed-wave",
        },
        "shortcode": "renamed-wave",
        "sha256": "base64:metadata-hash",
        "mime": "image/png",
        "width": 64,
        "height": 32,
        "deleted": false,
    })
}

pub(super) async fn mock_sidecar_writes(fixture: &EmoticonPackFixture, expected: u64) {
    mock_write(
        fixture,
        SIDECAR_WRITE_PATH,
        ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$resolution" })),
        expected,
    )
    .await;
}

pub(super) async fn mock_metadata_write(fixture: &EmoticonPackFixture, response: ResponseTemplate) {
    mock_write(fixture, METADATA_WRITE_PATH, response, 1).await;
}

async fn mock_write(
    fixture: &EmoticonPackFixture,
    path: &str,
    response: ResponseTemplate,
    expected: u64,
) {
    Mock::given(method("PUT"))
        .and(path_regex(path))
        .respond_with(response)
        .expect(expected)
        .mount(&fixture.server)
        .await;
}

pub(super) fn deleted_metadata_event(fixture: &EmoticonPackFixture) -> Value {
    let mut event = super::repair_request_support::metadata_event(fixture);
    event["content"]["deleted"] = json!(true);
    event
}

pub(super) fn metadata_write_path() -> String {
    format!("{META_EVENT_TYPE}/{EMOJI_ID}")
}

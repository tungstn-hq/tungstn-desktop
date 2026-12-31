use chrono::Utc;
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::{
    item_support::{
        META_EVENT_TYPE, REPAIR_EVENT_TYPE, REPAIR_REQUEST_EVENT_TYPE, assert_matrix_error,
        matrix_error, mock_all_state_writes, mock_room_state, sha256,
    },
    support::{EmoticonPackFixture, STABLE_PACK_EVENT_TYPE},
};

const PACK_STATE_KEY: &str = "cats";
const ROOM_ID: &str = "!emoticon-packs:example.org";
const PNG_BYTES: &[u8] = &[
    0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', // PNG signature
    0, 0, 0, 13, // IHDR length
    b'I', b'H', b'D', b'R', // IHDR chunk type
    0, 0, 0, 1, // width = 1
    0, 0, 0, 1, // height = 1
    8, 6, 0, 0, 0, // 8-bit RGBA
    0x1f, 0x15, 0xc4, 0x89, // IHDR CRC
    0, 0, 0, 0, // IEND length
    b'I', b'E', b'N', b'D', // IEND chunk type
    0xae, 0x42, 0x60, 0x82, // IEND CRC
];

fn pack_event(fixture: &EmoticonPackFixture, images: Value) -> Value {
    fixture.state_event(
        STABLE_PACK_EVENT_TYPE,
        PACK_STATE_KEY,
        json!({
            "images": images,
            "pack": { "display_name": "Cats" },
        }),
    )
}

fn covered_metadata_event(fixture: &EmoticonPackFixture) -> Value {
    fixture.state_event(
        META_EVENT_TYPE,
        "te_covered",
        json!({
            "emoji_id": "te_covered",
            "pack_ref": {
                "room_id": ROOM_ID,
                "pack_state_key": PACK_STATE_KEY,
                "image_key": "a-covered",
            },
            "shortcode": "a-covered",
            "sha256": "base64:covered",
            "mime": "image/webp",
            "width": 32,
            "height": 24,
            "deleted": false,
        }),
    )
}

async fn mock_media(fixture: &EmoticonPackFixture, media_id: &str, response: ResponseTemplate) {
    let path = format!(r"^/_matrix/(client/v1/media|media/v3)/download/example\.org/{media_id}$");
    Mock::given(method("GET"))
        .and(path_regex(path))
        .respond_with(response)
        .expect(1)
        .mount(&fixture.server)
        .await;
}

async fn mock_metadata_rejection(fixture: &EmoticonPackFixture, message: &str) {
    Mock::given(method("PUT"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.meta/te_[0-9a-f]{32}$",
        ))
        .respond_with(matrix_error(message))
        .expect(1)
        .mount(&fixture.server)
        .await;
}

async fn media_requests(fixture: &EmoticonPackFixture) -> Vec<String> {
    fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests")
        .into_iter()
        .filter(|request| request.method.as_str() == "GET")
        .filter_map(|request| {
            request
                .url
                .path()
                .split_once("/download/")
                .map(|(_, media)| media.to_string())
        })
        .collect()
}

fn generated_id(writes: &[(String, Value)]) -> String {
    let emoji_id = writes[0]
        .0
        .strip_prefix(&format!("{META_EVENT_TYPE}/"))
        .expect("first synthesis write should be metadata");
    let uuid = emoji_id
        .strip_prefix("te_")
        .expect("generated emoji ID should use the te_ prefix");
    assert_eq!(uuid.len(), 32, "generated emoji ID UUID width");
    assert!(
        uuid.bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "generated emoji ID should contain lowercase hexadecimal UUID digits"
    );
    emoji_id.to_string()
}

fn expected_metadata(emoji_id: &str, image_key: &str) -> Value {
    json!({
        "emoji_id": emoji_id,
        "pack_ref": {
            "room_id": ROOM_ID,
            "pack_state_key": PACK_STATE_KEY,
            "image_key": image_key,
        },
        "shortcode": image_key,
        "sha256": sha256(PNG_BYTES),
        "mime": "image/png",
        "width": null,
        "height": null,
        "deleted": false,
    })
}

fn assert_metadata_write(writes: &[(String, Value)], image_key: &str) -> String {
    assert!(!writes.is_empty(), "synthesis should attempt metadata");
    let emoji_id = generated_id(writes);
    assert_eq!(writes[0].1, expected_metadata(&emoji_id, image_key));
    emoji_id
}

fn assert_success_writes(writes: Vec<(String, Value)>, own_user_id: &str, before: i64, after: i64) {
    assert_eq!(writes.len(), 3, "one synthesized sidecar write group");
    let emoji_id = assert_metadata_write(&writes, "c-missing");

    assert_eq!(writes[1].0, format!("{REPAIR_EVENT_TYPE}/{emoji_id}"));
    let uploaded_at = writes[1].1["uploaded_at"]
        .as_i64()
        .expect("repair upload time should be an integer");
    assert!((before..=after).contains(&uploaded_at));
    assert_eq!(writes[1].1["verified_at"].as_i64(), Some(uploaded_at));
    assert_eq!(
        writes[1].1,
        json!({
            "emoji_id": emoji_id,
            "sha256": sha256(PNG_BYTES),
            "mxc_url": "mxc://example.org/missing-png",
            "mirrors": [],
            "uploaded_by": own_user_id,
            "uploaded_at": uploaded_at,
            "verified_at": uploaded_at,
        })
    );
    assert_eq!(
        writes[2],
        (format!("{REPAIR_REQUEST_EVENT_TYPE}/{emoji_id}"), json!({}),)
    );
}

async fn assert_successful_synthesis() {
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(
        &fixture,
        vec![
            pack_event(
                &fixture,
                json!({
                    "a-covered": { "url": "mxc://example.org/covered" },
                    "b-unavailable": { "url": "mxc://example.org/unavailable" },
                    "c-missing": { "url": "mxc://example.org/missing-png" },
                }),
            ),
            covered_metadata_event(&fixture),
        ],
    )
    .await;
    mock_media(
        &fixture,
        "missing-png",
        ResponseTemplate::new(200).set_body_bytes(PNG_BYTES),
    )
    .await;
    mock_media(
        &fixture,
        "unavailable",
        ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "Media not found",
        })),
    )
    .await;
    mock_all_state_writes(&fixture, 3).await;

    let before = Utc::now().timestamp_millis();
    let count = fixture
        .handle
        .emoticons()
        .synthesize_missing_sidecars()
        .await
        .expect("available missing media should synthesize");
    let after = Utc::now().timestamp_millis();
    assert_eq!(count, 1, "unavailable and covered siblings are excluded");

    let media = media_requests(&fixture).await;
    assert_eq!(
        media,
        vec!["example.org/unavailable", "example.org/missing-png"]
    );
    assert_success_writes(
        fixture.state_writes().await,
        fixture.own_user_id(),
        before,
        after,
    );
}

#[tokio::test]
async fn focused_sidecar_synthesis_preserves_media_skip_and_write_contract() {
    assert_successful_synthesis().await;
}

async fn assert_rejected_metadata_synthesis() {
    const ERROR: &str = "Emoji metadata writes are disabled";
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(
        &fixture,
        vec![pack_event(
            &fixture,
            json!({
                "a-failing": { "url": "mxc://example.org/failing" },
                "b-later": { "url": "mxc://example.org/later" },
            }),
        )],
    )
    .await;
    mock_media(
        &fixture,
        "failing",
        ResponseTemplate::new(200).set_body_bytes(PNG_BYTES),
    )
    .await;
    mock_metadata_rejection(&fixture, ERROR).await;

    let error = fixture
        .handle
        .emoticons()
        .synthesize_missing_sidecars()
        .await
        .expect_err("rejected metadata should stop synthesis");
    assert_matrix_error(error, ERROR);
    let media = media_requests(&fixture).await;
    assert_eq!(media, vec!["example.org/failing"]);

    let writes = fixture.state_writes().await;
    assert_eq!(writes.len(), 1, "repair and request writes must not follow");
    assert_metadata_write(&writes, "a-failing");
}

#[tokio::test]
async fn focused_sidecar_synthesis_preserves_metadata_failure_boundary() {
    assert_rejected_metadata_synthesis().await;
}

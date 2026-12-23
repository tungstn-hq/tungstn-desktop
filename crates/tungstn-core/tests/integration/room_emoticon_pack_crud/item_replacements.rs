use serde_json::json;
use tungstn_core::emoticons::EmoticonUsage;

use super::{
    item_support::{
        META_EVENT_TYPE, Mutation, REPAIR_EVENT_TYPE, REPAIR_REQUEST_EVENT_TYPE, UPLOADED_MXC,
        mock_all_state_writes, mock_room_state, mutation_trace, normalize_generated_sidecar,
        sha256,
    },
    support::{EmoticonPackFixture, LEGACY_PACK_EVENT_TYPE},
};

const PACK_STATE_KEY: &str = "Cats";
const ROOM_ID: &str = "!emoticon-packs:example.org";

async fn replacement_trace() -> Vec<Mutation> {
    let fixture = EmoticonPackFixture::joined().await;
    let events = vec![
        fixture.state_event(
            LEGACY_PACK_EVENT_TYPE,
            PACK_STATE_KEY,
            json!({
                "images": {
                    "old": {
                        "display_name": "Old",
                        "org.example.image": { "keep": true },
                        "url": "mxc://example.org/old",
                        "usage": ["emoticon"],
                    },
                    "stay": { "url": "mxc://example.org/stay" },
                },
                "org.example.top": "keep",
                "pack": { "display_name": "Cats", "org.example.pack": 11 },
            }),
        ),
        fixture.state_event(
            META_EVENT_TYPE,
            "te_old",
            json!({
                "deleted": false,
                "emoji_id": "te_old",
                "height": 24,
                "mime": "image/gif",
                "pack_ref": {
                    "image_key": "old",
                    "pack_state_key": PACK_STATE_KEY,
                    "room_id": ROOM_ID,
                },
                "sha256": "base64:old",
                "shortcode": "old",
                "width": 24,
            }),
        ),
    ];
    mock_room_state(&fixture, events).await;
    fixture.mock_media_uploads(1).await;
    mock_all_state_writes(&fixture, 5).await;

    fixture
        .handle
        .emoticons()
        .update(
            PACK_STATE_KEY,
            "old",
            "new",
            EmoticonUsage::Sticker,
            Some((
                include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png")
                    .to_vec(),
                "image/png".to_string(),
            )),
        )
        .await
        .expect("replacement update should succeed");

    let mut trace = mutation_trace(&fixture).await;
    normalize_generated_sidecar(&mut trace, fixture.own_user_id());
    trace
}

#[tokio::test]
async fn focused_item_replacement_preserves_legacy_content_and_write_order() {
    let trace = replacement_trace().await;
    let digest = sha256(include_bytes!(
        "../../../../tungstn-image-upload/tests/fixtures/plain.png"
    ));
    assert_eq!(
        trace,
        vec![
            Mutation::Upload {
                mime_type: "image/png".to_string(),
                body: include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png")
                    .to_vec(),
            },
            Mutation::State {
                path: "im.ponies.room_emotes/Cats".to_string(),
                body: json!({
                    "images": {
                        "new": {
                            "display_name": "new",
                            "org.example.image": { "keep": true },
                            "url": UPLOADED_MXC,
                            "usage": ["sticker"],
                        },
                        "stay": { "url": "mxc://example.org/stay" },
                    },
                    "org.example.top": "keep",
                    "pack": { "display_name": "Cats", "org.example.pack": 11 },
                }),
            },
            Mutation::State {
                path: format!("{META_EVENT_TYPE}/<emoji-id>"),
                body: json!({
                    "deleted": false,
                    "emoji_id": "<emoji-id>",
                    "height": null,
                    "mime": "image/png",
                    "pack_ref": {
                        "image_key": "new",
                        "pack_state_key": PACK_STATE_KEY,
                        "room_id": ROOM_ID,
                    },
                    "sha256": digest,
                    "shortcode": "new",
                    "width": null,
                }),
            },
            Mutation::State {
                path: format!("{REPAIR_EVENT_TYPE}/<emoji-id>"),
                body: json!({
                    "emoji_id": "<emoji-id>",
                    "mirrors": [],
                    "mxc_url": UPLOADED_MXC,
                    "sha256": sha256(include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png")),
                    "uploaded_at": 0,
                    "uploaded_by": "<own-user-id>",
                    "verified_at": null,
                }),
            },
            Mutation::State {
                path: format!("{REPAIR_REQUEST_EVENT_TYPE}/<emoji-id>"),
                body: json!({}),
            },
            Mutation::State {
                path: format!("{META_EVENT_TYPE}/te_old"),
                body: json!({}),
            },
        ]
    );
}

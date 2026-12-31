use serde_json::json;
use tungstn_core::emoticons::EmoticonUsage;

use super::{
    item_support::{
        META_EVENT_TYPE, Mutation, REPAIR_EVENT_TYPE, REPAIR_REQUEST_EVENT_TYPE, UPLOADED_MXC,
        mock_all_state_writes, mock_room_state, mutation_trace, normalize_generated_sidecar,
        sha256,
    },
    support::{
        EmoticonPackFixture, LEGACY_MSC2545_PACK_EVENT_TYPE, LEGACY_PACK_EVENT_TYPE,
        STABLE_PACK_EVENT_TYPE,
    },
};

const PACK_STATE_KEY: &str = "Cats";
const ROOM_ID: &str = "!emoticon-packs:example.org";

async fn stable_create_trace(bytes: Vec<u8>) -> Vec<Mutation> {
    let fixture = EmoticonPackFixture::joined().await;
    let events = vec![fixture.state_event(
        STABLE_PACK_EVENT_TYPE,
        PACK_STATE_KEY,
        json!({
            "images": {
                "wave": {
                    "display_name": "Wave",
                    "org.example.image": { "keep": true },
                    "url": "mxc://example.org/wave",
                },
            },
            "org.example.top": { "keep": true },
            "pack": {
                "display_name": "Cats",
                "org.example.pack": "keep",
                "usage": ["sticker"],
            },
        }),
    )];
    mock_room_state(&fixture, events).await;
    fixture.mock_media_uploads(1).await;
    mock_all_state_writes(&fixture, 4).await;

    fixture
        .handle
        .emoticons()
        .create(
            PACK_STATE_KEY,
            "party",
            EmoticonUsage::Sticker,
            bytes,
            "image/png".to_string(),
        )
        .await
        .expect("item creation should succeed");

    let mut trace = mutation_trace(&fixture).await;
    normalize_generated_sidecar(&mut trace, fixture.own_user_id());
    trace
}

#[tokio::test]
async fn focused_item_create_preserves_stable_content_and_order() {
    let bytes =
        include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png").to_vec();
    let expected_size = bytes.len() as u64;
    let trace = stable_create_trace(bytes.clone()).await;
    let digest = sha256(&bytes);
    assert_eq!(
        trace,
        vec![
            Mutation::Upload {
                mime_type: "image/png".to_string(),
                body: bytes,
            },
            Mutation::State {
                path: "m.room.image_pack/Cats".to_string(),
                body: json!({
                    "images": {
                        "party": {
                            "body": "party",
                            "info": {
                                "mimetype": "image/png",
                                "size": expected_size,
                            },
                            "url": UPLOADED_MXC,
                        },
                        "wave": {
                            "display_name": "Wave",
                            "org.example.image": { "keep": true },
                            "url": "mxc://example.org/wave",
                        },
                    },
                    "org.example.top": { "keep": true },
                    "pack": {
                        "display_name": "Cats",
                        "org.example.pack": "keep",
                        "usage": ["sticker"],
                    },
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
                        "image_key": "party",
                        "pack_state_key": PACK_STATE_KEY,
                        "room_id": ROOM_ID,
                    },
                    "sha256": digest,
                    "shortcode": "party",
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
        ]
    );
}

#[tokio::test]
async fn item_descriptors_and_repair_hash_use_the_sanitized_upload() {
    let original = include_bytes!("../../../../tungstn-image-upload/tests/fixtures/private.png");
    let trace = stable_create_trace(original.to_vec()).await;
    let Mutation::Upload { mime_type, body } = &trace[0] else {
        panic!("image upload must precede descriptor publication");
    };
    assert_eq!(mime_type, "image/png");
    assert_ne!(body, original);
    assert!(!body.windows(7).any(|part| part == b"PRIVATE"));
    let digest = sha256(body);
    assert_ne!(digest, sha256(original));
    for event in [META_EVENT_TYPE, REPAIR_EVENT_TYPE] {
        let body = trace
            .iter()
            .find_map(|mutation| match mutation {
                Mutation::State { path, body } if path.starts_with(event) => Some(body),
                _ => None,
            })
            .expect("published descriptor");
        assert_eq!(body["sha256"], digest);
    }
}

async fn legacy_rename_trace() -> Vec<Mutation> {
    let fixture = EmoticonPackFixture::joined().await;
    let events = vec![
        fixture.state_event(
            LEGACY_PACK_EVENT_TYPE,
            PACK_STATE_KEY,
            json!({
                "images": {
                    "old": {
                        "display_name": "Old",
                        "org.example.image": "keep",
                        "url": "mxc://example.org/old",
                        "usage": ["emoticon"],
                    },
                    "wave": { "url": "mxc://example.org/wave" },
                },
                "org.example.top": 7,
                "pack": {
                    "display_name": "Cats",
                    "org.example.pack": true,
                },
            }),
        ),
        fixture.state_event(
            META_EVENT_TYPE,
            "te_existing",
            json!({
                "deleted": false,
                "emoji_id": "te_existing",
                "height": 48,
                "mime": "image/webp",
                "pack_ref": {
                    "image_key": "old",
                    "pack_state_key": PACK_STATE_KEY,
                    "room_id": ROOM_ID,
                },
                "sha256": "base64:existing",
                "shortcode": "old",
                "width": 32,
            }),
        ),
    ];
    mock_room_state(&fixture, events).await;
    mock_all_state_writes(&fixture, 2).await;

    fixture
        .handle
        .emoticons()
        .update(
            PACK_STATE_KEY,
            "old",
            "renamed",
            EmoticonUsage::Sticker,
            None,
        )
        .await
        .expect("legacy item rename should succeed");
    mutation_trace(&fixture).await
}

#[tokio::test]
async fn focused_item_update_preserves_legacy_content_and_sidecar_identity() {
    let trace = legacy_rename_trace().await;
    assert_eq!(
        trace,
        vec![
            Mutation::State {
                path: "im.ponies.room_emotes/Cats".to_string(),
                body: json!({
                    "images": {
                        "renamed": {
                            "display_name": "renamed",
                            "org.example.image": "keep",
                            "url": "mxc://example.org/old",
                            "usage": ["sticker"],
                        },
                        "wave": { "url": "mxc://example.org/wave" },
                    },
                    "org.example.top": 7,
                    "pack": {
                        "display_name": "Cats",
                        "org.example.pack": true,
                    },
                }),
            },
            Mutation::State {
                path: format!("{META_EVENT_TYPE}/te_existing"),
                body: json!({
                    "deleted": false,
                    "emoji_id": "te_existing",
                    "height": 48,
                    "mime": "image/webp",
                    "pack_ref": {
                        "image_key": "renamed",
                        "pack_state_key": PACK_STATE_KEY,
                        "room_id": ROOM_ID,
                    },
                    "sha256": "base64:existing",
                    "shortcode": "renamed",
                    "width": 32,
                }),
            },
        ]
    );
}

async fn stable_delete_trace() -> Vec<Mutation> {
    let fixture = EmoticonPackFixture::joined().await;
    let events = vec![
        fixture.state_event(
            STABLE_PACK_EVENT_TYPE,
            PACK_STATE_KEY,
            json!({
                "images": {
                    "remove": {
                        "display_name": "Remove",
                        "url": "mxc://example.org/remove",
                    },
                    "stay": {
                        "org.example.image": true,
                        "url": "mxc://example.org/stay",
                    },
                },
                "org.example.top": "keep",
                "pack": { "display_name": "Cats", "org.example.pack": 9 },
            }),
        ),
        fixture.state_event(
            META_EVENT_TYPE,
            "te_remove",
            json!({
                "emoji_id": "te_remove",
                "mime": "image/png",
                "pack_ref": {
                    "image_key": "remove",
                    "pack_state_key": PACK_STATE_KEY,
                    "room_id": ROOM_ID,
                },
                "sha256": "base64:remove",
            }),
        ),
    ];
    mock_room_state(&fixture, events).await;
    mock_all_state_writes(&fixture, 2).await;

    fixture
        .handle
        .emoticons()
        .delete(PACK_STATE_KEY, "remove")
        .await
        .expect("item deletion should succeed");
    mutation_trace(&fixture).await
}

#[tokio::test]
async fn focused_item_delete_preserves_siblings_and_tombstone_order() {
    let trace = stable_delete_trace().await;
    assert_eq!(
        trace,
        vec![
            Mutation::State {
                path: "m.room.image_pack/Cats".to_string(),
                body: json!({
                    "images": {
                        "stay": {
                            "org.example.image": true,
                            "url": "mxc://example.org/stay",
                        },
                    },
                    "org.example.top": "keep",
                    "pack": { "display_name": "Cats", "org.example.pack": 9 },
                }),
            },
            Mutation::State {
                path: format!("{META_EVENT_TYPE}/te_remove"),
                body: json!({}),
            },
        ]
    );
}

#[tokio::test]
async fn focused_item_update_on_legacy_msc2545_writes_in_place_and_keeps_sidecars() {
    let fixture = EmoticonPackFixture::joined().await;
    let events = vec![
        fixture.state_event(
            LEGACY_MSC2545_PACK_EVENT_TYPE,
            PACK_STATE_KEY,
            json!({
                "images": {
                    "old": {
                        "display_name": "Old",
                        "order": 1,
                        "url": "mxc://example.org/old",
                    },
                },
                "pack": {
                    "attribution": "legacy",
                    "display_name": "Cats",
                },
            }),
        ),
        fixture.state_event(
            META_EVENT_TYPE,
            "te_msc",
            json!({
                "deleted": false,
                "emoji_id": "te_msc",
                "height": 48,
                "mime": "image/png",
                "pack_ref": {
                    "image_key": "old",
                    "pack_state_key": PACK_STATE_KEY,
                    "room_id": ROOM_ID,
                },
                "sha256": "base64:msc",
                "shortcode": "old",
                "width": 48,
            }),
        ),
    ];
    mock_room_state(&fixture, events).await;
    mock_all_state_writes(&fixture, 2).await;

    fixture
        .handle
        .emoticons()
        .update(PACK_STATE_KEY, "old", "renamed", EmoticonUsage::Emoji, None)
        .await
        .expect("legacy m.image_pack item rename should succeed");

    assert_eq!(
        mutation_trace(&fixture).await,
        vec![
            Mutation::State {
                path: "m.image_pack/Cats".to_string(),
                body: json!({
                    "images": {
                        "renamed": {
                            "display_name": "renamed",
                            "order": 1,
                            "url": "mxc://example.org/old",
                        },
                    },
                    "pack": {
                        "attribution": "legacy",
                        "display_name": "Cats",
                    },
                }),
            },
            Mutation::State {
                path: format!("{META_EVENT_TYPE}/te_msc"),
                body: json!({
                    "deleted": false,
                    "emoji_id": "te_msc",
                    "height": 48,
                    "mime": "image/png",
                    "pack_ref": {
                        "image_key": "renamed",
                        "pack_state_key": PACK_STATE_KEY,
                        "room_id": ROOM_ID,
                    },
                    "sha256": "base64:msc",
                    "shortcode": "renamed",
                    "width": 48,
                }),
            },
        ]
    );
}

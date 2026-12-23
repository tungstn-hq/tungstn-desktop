mod item_mutation_failures;
mod item_mutations;
mod item_replacements;
mod item_support;
mod metadata_relink;
mod repair_publication;
mod repair_request_failures;
mod repair_request_lifecycle;
mod repair_request_support;
mod repair_resolution_support;
mod sidecar_synthesis;
mod sidecar_writes;
mod state_reads;
mod support;

use serde_json::{Value, json};
use support::*;
use tungstn_core::emoticons::EmoticonUsage;

async fn assert_create_contract(
    state_events: impl Fn(&EmoticonPackFixture) -> Vec<Value>,
    expected_path: &str,
) {
    let fixture = EmoticonPackFixture::joined().await;
    fixture.mock_room_state(state_events(&fixture), 1).await;
    fixture.mock_state_writes(1).await;
    fixture
        .handle
        .emoticons()
        .create_pack("  Cats \n", EmoticonUsage::Emoji, None)
        .await
        .expect("focused pack creation should preserve the characterized contract");

    assert_eq!(
        fixture.state_writes().await,
        vec![(
            expected_path.to_string(),
            json!({
                "pack": {
                    "display_name": "Cats",
                    "usage": ["emoticon"],
                },
            }),
        )]
    );
}

#[tokio::test]
async fn pack_creation_preserves_tombstone_reuse_and_collision_suffixing() {
    assert_create_contract(
        |fixture| {
            vec![
                fixture.state_event(
                    STABLE_PACK_EVENT_TYPE,
                    "Cats",
                    json!({ "pack": { "display_name": "Existing" } }),
                ),
                fixture.state_event(LEGACY_PACK_EVENT_TYPE, "Archived", json!({})),
            ]
        },
        "m.image_pack/Archived",
    )
    .await;

    assert_create_contract(
        |fixture| {
            vec![
                fixture.state_event(
                    STABLE_PACK_EVENT_TYPE,
                    "Cats",
                    json!({ "pack": { "display_name": "Existing" } }),
                ),
                fixture.state_event(
                    LEGACY_PACK_EVENT_TYPE,
                    "Cats 2",
                    json!({ "pack": { "display_name": "Legacy" } }),
                ),
            ]
        },
        "m.image_pack/Cats%203",
    )
    .await;
}

#[tokio::test]
async fn pack_creation_uploads_the_exact_avatar_before_writing_its_mxc_uri() {
    let fixture = EmoticonPackFixture::joined().await;
    fixture.mock_room_state(Vec::new(), 1).await;
    fixture.mock_media_uploads(1).await;
    fixture.mock_state_writes(1).await;
    let avatar_bytes =
        include_bytes!("../../../tungstn-image-upload/tests/fixtures/plain.png").to_vec();

    fixture
        .handle
        .emoticons()
        .create_pack(
            "Avatar pack",
            EmoticonUsage::All,
            Some((avatar_bytes.clone(), "image/png".to_string())),
        )
        .await
        .expect("focused avatar pack creation should preserve the characterized contract");

    assert_eq!(
        fixture.media_uploads().await,
        vec![("image/png".to_string(), avatar_bytes)]
    );
    assert_eq!(
        fixture.state_writes().await,
        vec![(
            "m.image_pack/Avatar%20pack".to_string(),
            json!({
                "pack": {
                    "avatar_url": "mxc://example.org/pack-avatar",
                    "display_name": "Avatar pack",
                    "usage": ["emoticon", "sticker"],
                },
            }),
        )]
    );
}

#[tokio::test]
async fn pack_update_preserves_legacy_type_and_unrelated_content() {
    let fixture = EmoticonPackFixture::joined().await;
    let existing = json!({
        "images": {
            "wave": {
                "body": "Wave body",
                "display_name": "Wave",
                "url": "mxc://example.org/wave",
            },
        },
        "pack": {
            "avatar_url": "mxc://example.org/avatar",
            "display_name": "Old name",
            "org.example.pack_field": { "keep": true },
            "usage": ["emoticon"],
        },
        "org.example.top_level": ["keep", 7],
    });
    fixture
        .mock_room_state(
            vec![fixture.state_event(LEGACY_PACK_EVENT_TYPE, "retro", existing.clone())],
            1,
        )
        .await;
    fixture.mock_state_writes(1).await;

    fixture
        .handle
        .emoticons()
        .update_pack("retro", "  Updated retro \n", EmoticonUsage::Sticker, None)
        .await
        .expect("focused legacy pack update should preserve the characterized contract");

    let mut expected = existing;
    expected["pack"]["display_name"] = json!("Updated retro");
    expected["pack"]["usage"] = json!(["sticker"]);
    assert_eq!(
        fixture.state_writes().await,
        vec![("im.ponies.room_emotes/retro".to_string(), expected)]
    );
}

#[tokio::test]
async fn missing_updates_and_invalid_mime_fail_without_side_effects() {
    let missing_fixture = EmoticonPackFixture::joined().await;
    missing_fixture.mock_room_state(Vec::new(), 1).await;

    let error = missing_fixture
        .handle
        .emoticons()
        .update_pack("missing", "Missing", EmoticonUsage::All, None)
        .await
        .expect_err("missing pack update should fail");
    assert_eq!(error.to_string(), "Emoticon pack not found");
    assert!(missing_fixture.state_writes().await.is_empty());
    assert_eq!(missing_fixture.upload_request_count().await, 0);

    let invalid_mime_fixture = EmoticonPackFixture::joined().await;
    invalid_mime_fixture.mock_room_state(Vec::new(), 1).await;
    invalid_mime_fixture
        .handle
        .emoticons()
        .create_pack(
            "Invalid media",
            EmoticonUsage::All,
            Some((vec![1, 2, 3], "not a mime".to_string())),
        )
        .await
        .expect_err("invalid MIME should fail before upload or state mutation");
    assert!(invalid_mime_fixture.state_writes().await.is_empty());
    assert_eq!(invalid_mime_fixture.upload_request_count().await, 0);
}

#[tokio::test]
async fn pack_deletion_preserves_legacy_and_missing_event_type_selection() {
    let legacy_fixture = EmoticonPackFixture::joined().await;
    legacy_fixture
        .mock_room_state(
            vec![legacy_fixture.state_event(
                LEGACY_PACK_EVENT_TYPE,
                "retro",
                json!({ "pack": { "display_name": "Retro" } }),
            )],
            1,
        )
        .await;
    legacy_fixture.mock_state_writes(1).await;
    legacy_fixture
        .handle
        .emoticons()
        .delete_pack("retro")
        .await
        .expect("focused legacy pack deletion should succeed");
    assert_eq!(
        legacy_fixture.state_writes().await,
        vec![("im.ponies.room_emotes/retro".to_string(), json!({}))]
    );

    let missing_fixture = EmoticonPackFixture::joined().await;
    missing_fixture.mock_room_state(Vec::new(), 1).await;
    missing_fixture.mock_state_writes(1).await;
    missing_fixture
        .handle
        .emoticons()
        .delete_pack("missing")
        .await
        .expect("focused missing pack deletion should remain idempotent");
    assert_eq!(
        missing_fixture.state_writes().await,
        vec![("m.image_pack/missing".to_string(), json!({}))]
    );
}

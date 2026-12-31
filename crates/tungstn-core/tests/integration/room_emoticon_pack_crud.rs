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

use matrix_sdk::ruma::events::room::image_pack::{PackUsage, RoomImagePackEventContent};
use serde_json::{Value, json};
use support::*;
use tungstn_core::emoticons::EmoticonUsage;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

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
                "images": {},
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
                    json!({ "images": {}, "pack": { "display_name": "Existing" } }),
                ),
                fixture.state_event(LEGACY_PACK_EVENT_TYPE, "Archived", json!({})),
            ]
        },
        "m.room.image_pack/Archived",
    )
    .await;

    assert_create_contract(
        |fixture| {
            vec![
                fixture.state_event(
                    STABLE_PACK_EVENT_TYPE,
                    "Cats",
                    json!({ "images": {}, "pack": { "display_name": "Existing" } }),
                ),
                fixture.state_event(
                    LEGACY_PACK_EVENT_TYPE,
                    "Cats 2",
                    json!({ "pack": { "display_name": "Legacy" } }),
                ),
            ]
        },
        "m.room.image_pack/Cats%203",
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
    let writes = fixture.state_writes().await;
    assert_eq!(
        writes,
        vec![(
            "m.room.image_pack/Avatar%20pack".to_string(),
            json!({
                "images": {},
                "pack": {
                    "avatar_url": "mxc://example.org/pack-avatar",
                    "display_name": "Avatar pack",
                    "usage": ["emoticon", "sticker"],
                },
            }),
        )]
    );

    // Verify Matrix v1.19 Ruma round-trip deserialization for an empty pack.
    let parsed: RoomImagePackEventContent =
        serde_json::from_value(writes[0].1.clone()).expect("empty v1.19 pack must parse with Ruma");
    assert!(parsed.images.is_empty());
    assert_eq!(parsed.pack.display_name.as_deref(), Some("Avatar pack"));
    assert_eq!(
        parsed.pack.avatar_url.as_ref().map(|uri| uri.as_str()),
        Some("mxc://example.org/pack-avatar")
    );
    assert!(parsed.pack.usage.contains(&PackUsage::Emoticon));
    assert!(parsed.pack.usage.contains(&PackUsage::Sticker));
}

#[tokio::test]
async fn populated_v119_room_image_pack_deserializes_with_ruma() {
    let fixture = EmoticonPackFixture::joined().await;
    let image_bytes =
        include_bytes!("../../../tungstn-image-upload/tests/fixtures/plain.png").to_vec();
    let expected_size = image_bytes.len() as u64;

    fixture
        .mock_room_state(
            vec![fixture.state_event(
                STABLE_PACK_EVENT_TYPE,
                "Cats",
                json!({
                    "images": {},
                    "pack": {
                        "attribution": "Cat Studio",
                        "display_name": "Cats",
                        "usage": ["emoticon", "sticker"],
                    },
                }),
            )],
            1,
        )
        .await;
    fixture.mock_media_uploads(1).await;
    item_support::mock_all_state_writes(&fixture, 4).await;

    fixture
        .handle
        .emoticons()
        .create(
            "Cats",
            "party",
            EmoticonUsage::All,
            image_bytes,
            "image/png".to_string(),
        )
        .await
        .expect("populated v1.19 item creation should succeed");

    let writes = fixture.state_writes().await;
    let pack_write = writes
        .iter()
        .find(|(path, _)| path == "m.room.image_pack/Cats")
        .expect("m.room.image_pack write should exist");
    let parsed: RoomImagePackEventContent = serde_json::from_value(pack_write.1.clone()).expect(
        "populated v1.19 pack must deserialize cleanly into Ruma RoomImagePackEventContent",
    );
    assert_eq!(parsed.pack.display_name.as_deref(), Some("Cats"));
    assert_eq!(parsed.pack.attribution.as_deref(), Some("Cat Studio"));
    let party = parsed
        .images
        .get("party")
        .expect("party image should be present");
    assert_eq!(party.url.as_str(), "mxc://example.org/pack-avatar");
    assert_eq!(party.body.as_deref(), Some("party"));
    let info = party.info.as_ref().expect("image info should be present");
    assert_eq!(info.mimetype.as_deref(), Some("image/png"));
    assert_eq!(info.size.map(u64::from), Some(expected_size));
}

#[tokio::test]
async fn pack_creation_falls_back_to_permitted_event_type_in_custom_power_level_rooms() {
    // Only legacy m.image_pack is permitted for PL 50 (m.room.image_pack requires PL 100).
    let msc2545_fixture = EmoticonPackFixture::joined_with_power_levels(
        50,
        100,
        vec![
            (STABLE_PACK_EVENT_TYPE, 100),
            (LEGACY_MSC2545_PACK_EVENT_TYPE, 50),
            (LEGACY_PACK_EVENT_TYPE, 0),
        ],
    )
    .await;
    msc2545_fixture.mock_room_state(Vec::new(), 1).await;
    msc2545_fixture.mock_state_writes(1).await;
    msc2545_fixture
        .handle
        .emoticons()
        .create_pack("Draft", EmoticonUsage::Emoji, None)
        .await
        .expect("custom-PL room should fall back to m.image_pack");
    assert_eq!(
        msc2545_fixture.state_writes().await,
        vec![(
            "m.image_pack/Draft".to_string(),
            json!({
                "images": {},
                "pack": {
                    "display_name": "Draft",
                    "usage": ["emoticon"],
                },
            }),
        )]
    );

    // Only im.ponies.room_emotes is permitted for PL 50.
    let ponies_fixture = EmoticonPackFixture::joined_with_power_levels(
        50,
        100,
        vec![
            (STABLE_PACK_EVENT_TYPE, 100),
            (LEGACY_MSC2545_PACK_EVENT_TYPE, 100),
            (LEGACY_PACK_EVENT_TYPE, 50),
        ],
    )
    .await;
    ponies_fixture.mock_room_state(Vec::new(), 1).await;
    ponies_fixture.mock_state_writes(1).await;
    ponies_fixture
        .handle
        .emoticons()
        .create_pack("Retro", EmoticonUsage::Sticker, None)
        .await
        .expect("custom-PL room should fall back to im.ponies.room_emotes");
    assert_eq!(
        ponies_fixture.state_writes().await,
        vec![(
            "im.ponies.room_emotes/Retro".to_string(),
            json!({
                "images": {},
                "pack": {
                    "display_name": "Retro",
                    "usage": ["sticker"],
                },
            }),
        )]
    );
}

#[tokio::test]
async fn pack_update_preserves_legacy_types_and_unrelated_content() {
    for legacy_type in [LEGACY_PACK_EVENT_TYPE, LEGACY_MSC2545_PACK_EVENT_TYPE] {
        let fixture = EmoticonPackFixture::joined().await;
        let existing = json!({
            "images": {
                "wave": {
                    "body": "Wave body",
                    "display_name": "Wave",
                    "order": 3,
                    "url": "mxc://example.org/wave",
                },
            },
            "pack": {
                "attribution": "Original author",
                "avatar_url": "mxc://example.org/avatar",
                "display_name": "Old name",
                "org.example.pack_field": { "keep": true },
                "usage": ["emoticon"],
            },
            "org.example.top_level": ["keep", 7],
        });
        fixture
            .mock_room_state(
                vec![fixture.state_event(legacy_type, "retro", existing.clone())],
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
            vec![(format!("{legacy_type}/retro"), expected)]
        );
    }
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
        vec![("m.room.image_pack/missing".to_string(), json!({}))]
    );
}

#[tokio::test]
async fn multi_copy_pack_deletion_tombstones_winner_first_then_permitted_shadowed_copies() {
    // When all 3 copies exist and are permitted, tombstones write in precedence order.
    let fixture = EmoticonPackFixture::joined().await;
    fixture
        .mock_room_state(
            vec![
                fixture.state_event_with_ts(
                    LEGACY_PACK_EVENT_TYPE,
                    "Cats",
                    10,
                    json!({ "pack": { "display_name": "Ponies Cats" } }),
                ),
                fixture.state_event_with_ts(
                    LEGACY_MSC2545_PACK_EVENT_TYPE,
                    "Cats",
                    20,
                    json!({ "pack": { "display_name": "Draft Cats" } }),
                ),
                fixture.state_event_with_ts(
                    STABLE_PACK_EVENT_TYPE,
                    "Cats",
                    30,
                    json!({ "images": {}, "pack": { "display_name": "V119 Cats" } }),
                ),
            ],
            1,
        )
        .await;
    fixture.mock_state_writes(3).await;

    fixture
        .handle
        .emoticons()
        .delete_pack("Cats")
        .await
        .expect("multi-copy pack deletion should tombstone all live copies");
    assert_eq!(
        fixture.state_writes().await,
        vec![
            ("m.room.image_pack/Cats".to_string(), json!({})),
            ("m.image_pack/Cats".to_string(), json!({})),
            ("im.ponies.room_emotes/Cats".to_string(), json!({})),
        ]
    );

    // When custom PL permits m.room.image_pack (50) and m.image_pack (50) but denies
    // im.ponies.room_emotes (100), only permitted copies are tombstoned.
    let partial_fixture = EmoticonPackFixture::joined_with_power_levels(
        50,
        100,
        vec![
            (STABLE_PACK_EVENT_TYPE, 50),
            (LEGACY_MSC2545_PACK_EVENT_TYPE, 50),
            (LEGACY_PACK_EVENT_TYPE, 100),
        ],
    )
    .await;
    partial_fixture
        .mock_room_state(
            vec![
                partial_fixture.state_event_with_ts(
                    STABLE_PACK_EVENT_TYPE,
                    "Cats",
                    30,
                    json!({ "images": {}, "pack": { "display_name": "V119 Cats" } }),
                ),
                partial_fixture.state_event_with_ts(
                    LEGACY_MSC2545_PACK_EVENT_TYPE,
                    "Cats",
                    20,
                    json!({ "pack": { "display_name": "Draft Cats" } }),
                ),
                partial_fixture.state_event_with_ts(
                    LEGACY_PACK_EVENT_TYPE,
                    "Cats",
                    10,
                    json!({ "pack": { "display_name": "Ponies Cats" } }),
                ),
            ],
            1,
        )
        .await;
    partial_fixture.mock_state_writes(2).await;

    partial_fixture
        .handle
        .emoticons()
        .delete_pack("Cats")
        .await
        .expect("partial-permission multi-copy deletion should succeed");
    assert_eq!(
        partial_fixture.state_writes().await,
        vec![
            ("m.room.image_pack/Cats".to_string(), json!({})),
            ("m.image_pack/Cats".to_string(), json!({})),
        ]
    );

    // If the winning copy write fails, the error propagates and secondary copies are untouched.
    let failing_fixture = EmoticonPackFixture::joined().await;
    failing_fixture
        .mock_room_state(
            vec![
                failing_fixture.state_event_with_ts(
                    STABLE_PACK_EVENT_TYPE,
                    "Cats",
                    30,
                    json!({ "images": {}, "pack": { "display_name": "V119 Cats" } }),
                ),
                failing_fixture.state_event_with_ts(
                    LEGACY_PACK_EVENT_TYPE,
                    "Cats",
                    10,
                    json!({ "pack": { "display_name": "Ponies Cats" } }),
                ),
            ],
            1,
        )
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*/state/m\.room\.image_pack/Cats$",
        ))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "errcode": "M_FORBIDDEN",
            "error": "Cannot delete pack",
        })))
        .expect(1)
        .mount(&failing_fixture.server)
        .await;

    let err = failing_fixture
        .handle
        .emoticons()
        .delete_pack("Cats")
        .await
        .expect_err("winning copy delete rejection must propagate");
    assert!(err.to_string().contains("Cannot delete pack"));
    assert_eq!(
        failing_fixture.state_writes().await,
        vec![("m.room.image_pack/Cats".to_string(), json!({}))]
    );
}

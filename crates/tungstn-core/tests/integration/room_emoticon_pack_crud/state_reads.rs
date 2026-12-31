use serde_json::{Value, json};
use tungstn_core::emoticons::{EmoticonUsage, RoomEmoticonState};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::support::{
    EmoticonPackFixture, LEGACY_MSC2545_PACK_EVENT_TYPE, LEGACY_PACK_EVENT_TYPE, ROOM_STATE_PATH,
    STABLE_PACK_EVENT_TYPE,
};

const META_EVENT_TYPE: &str = "com.tungstn.emoji.meta";
const REPAIR_EVENT_TYPE: &str = "com.tungstn.emoji.repair";
const REPAIR_REQUEST_EVENT_TYPE: &str = "com.tungstn.emoji.repair_request";
const ROOM_ID: &str = "!emoticon-packs:example.org";

#[tokio::test]
async fn focused_state_read_preserves_mixed_pack_and_sidecar_projection() {
    let fixture = EmoticonPackFixture::joined_with_local_state(local_pack_state()).await;
    fixture
        .mock_room_state(mixed_state_events(&fixture), 1)
        .await;

    let state = fixture
        .handle
        .emoticons()
        .state()
        .await
        .expect("room emoticon state should load");
    assert_mixed_projection(&state);
}

#[tokio::test]
async fn focused_state_read_preserves_sdk_local_state_fallback() {
    let fixture = EmoticonPackFixture::joined_with_local_state(local_pack_state()).await;
    Mock::given(method("GET"))
        .and(path_regex(ROOM_STATE_PATH))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "errcode": "M_FORBIDDEN",
            "error": "Room state is unavailable",
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let state = fixture
        .handle
        .emoticons()
        .state()
        .await
        .expect("SDK local state should be used after a homeserver rejection");
    assert_eq!(state.packs.len(), 1, "local pack fallback");
    assert_eq!(state.packs[0].state_key, "local-pack");
    assert_eq!(state.packs[0].name, "Locally cached");
    assert_eq!(state.packs[0].emoticons[0].shortcode, "cached");
    assert_eq!(state.image_packs.len(), 1, "local image-pack fallback");
    assert!(state.emoji_meta.is_empty(), "local meta fallback");
    assert!(state.emoji_repairs.is_empty(), "local repair fallback");
    assert!(state.repair_requests.is_empty(), "local request fallback");
}

fn local_pack_state() -> Vec<(String, String, Value)> {
    vec![(
        STABLE_PACK_EVENT_TYPE.to_owned(),
        "local-pack".to_owned(),
        json!({
            "pack": {
                "display_name": "Locally cached",
                "usage": ["emoticon"],
            },
            "images": {
                "cached": { "url": "mxc://example.org/cached" },
            },
        }),
    )]
}

fn mixed_state_events(fixture: &EmoticonPackFixture) -> Vec<Value> {
    vec![
        fixture.state_event(
            STABLE_PACK_EVENT_TYPE,
            "z-cats",
            json!({
                "pack": {
                    "avatar_url": "mxc://example.org/cat-avatar",
                    "display_name": "Cats",
                    "usage": ["emoticon"],
                },
                "images": {
                    "cat": {
                        "body": "Cat",
                        "url": "mxc://example.org/original-cat",
                    },
                    "dog": {
                        "url": "mxc://example.org/dog",
                    },
                },
            }),
        ),
        fixture.state_event(
            LEGACY_PACK_EVENT_TYPE,
            "a-legacy",
            json!({
                "pack": { "usage": ["sticker"] },
                "images": {
                    "lizard": { "url": "mxc://example.org/lizard" },
                },
            }),
        ),
        fixture.state_event(
            META_EVENT_TYPE,
            "te_cat",
            json!({
                "emoji_id": "te_cat",
                "pack_ref": {
                    "room_id": ROOM_ID,
                    "pack_state_key": "z-cats",
                    "image_key": "cat",
                },
                "shortcode": "cat",
                "sha256": "sha-cat",
                "mime": "image/png",
                "width": 32,
                "height": 24,
                "deleted": false,
            }),
        ),
        fixture.state_event(
            META_EVENT_TYPE,
            "te_orphan",
            json!({
                "emoji_id": "te_orphan",
                "pack_ref": {
                    "room_id": ROOM_ID,
                    "pack_state_key": "z-cats",
                    "image_key": "ghost",
                },
                "shortcode": "ghost",
                "sha256": "sha-ghost",
                "mime": "image/webp",
                "deleted": false,
            }),
        ),
        fixture.state_event(
            REPAIR_EVENT_TYPE,
            "te_cat",
            json!({
                "emoji_id": "te_cat",
                "sha256": "sha-cat",
                "mxc_url": "mxc://example.org/repaired-cat",
                "mirrors": ["mxc://mirror.example.org/cat", "https://cdn.example.org/cat"],
                "uploaded_by": fixture.own_user_id(),
                "uploaded_at": 7,
                "verified_at": 8,
            }),
        ),
        fixture.state_event(
            REPAIR_REQUEST_EVENT_TYPE,
            "te_cat",
            json!({
                "emoji_id": "te_cat",
                "sha256": "sha-cat",
                "requested_by": "@bob:example.org",
                "requested_at": 9,
                "last_known_url": "mxc://example.org/original-cat",
                "attempts": 2,
                "claimed_by": fixture.own_user_id(),
                "claimed_until": 10,
                "last_error": "transient",
            }),
        ),
        fixture.state_event(META_EVENT_TYPE, "deleted", json!({})),
        fixture.state_event("m.room.topic", "", json!({ "topic": "ignored" })),
    ]
}

fn assert_mixed_projection(state: &RoomEmoticonState) {
    assert!(!state.can_edit, "edit authority");
    assert!(!state.can_repair, "repair authority");
    assert_eq!(
        state
            .packs
            .iter()
            .map(|pack| pack.state_key.as_str())
            .collect::<Vec<_>>(),
        vec!["a-legacy", "z-cats"],
        "pack ordering and legacy inclusion"
    );

    let cats = &state.packs[1];
    assert_eq!(cats.name, "Cats");
    assert_eq!(
        cats.avatar_url.as_deref(),
        Some("mxc://example.org/cat-avatar")
    );
    assert_eq!(cats.usage, EmoticonUsage::Emoji);
    assert_eq!(cats.emoticons.len(), 2);

    let cat = cats
        .emoticons
        .iter()
        .find(|emoticon| emoticon.shortcode == "cat")
        .expect("cat emoticon should be projected");
    assert_eq!(cat.image.url, "mxc://example.org/original-cat");
    assert_eq!(cat.url, "mxc://example.org/repaired-cat");
    assert_eq!(cat.emoji_id.as_deref(), Some("te_cat"));
    assert_eq!(cat.sha256.as_deref(), Some("sha-cat"));
    assert_eq!(cat.mime.as_deref(), Some("image/png"));
    assert_eq!((cat.width, cat.height), (Some(32), Some(24)));
    assert_eq!(
        cat.repair_url.as_deref(),
        Some("mxc://example.org/repaired-cat")
    );
    assert_eq!(cat.repair_mirrors, vec!["mxc://mirror.example.org/cat"]);
    assert!(!cat.missing_sidecar);

    let dog = cats
        .emoticons
        .iter()
        .find(|emoticon| emoticon.shortcode == "dog")
        .expect("dog emoticon should be projected");
    assert!(dog.missing_sidecar);
    assert_eq!(dog.url, "mxc://example.org/dog");

    assert_eq!(state.emoji_meta.len(), 2, "parsed metadata");
    assert_eq!(state.emoji_repairs.len(), 1, "parsed repairs");
    assert_eq!(state.repair_requests.len(), 1, "parsed requests");
    assert_eq!(state.repair_requests[0].attempts, 2);
    assert_eq!(
        state
            .missing_sidecars
            .iter()
            .map(|pack_ref| (
                pack_ref.pack_state_key.as_str(),
                pack_ref.image_key.as_str()
            ))
            .collect::<Vec<_>>(),
        vec![("a-legacy", "lizard"), ("z-cats", "dog")],
        "missing sidecars"
    );
    assert_eq!(state.orphaned_meta.len(), 1, "orphaned metadata");
    assert_eq!(state.orphaned_meta[0].emoji_id, "te_orphan");
}

#[tokio::test]
async fn unnamed_default_pack_falls_back_to_room_name_and_avatar_and_respects_three_way_merge() {
    let fixture = EmoticonPackFixture::joined_with_local_state(vec![
        (
            "m.room.name".to_owned(),
            String::new(),
            json!({ "name": "Cozy Lounge" }),
        ),
        (
            "m.room.avatar".to_owned(),
            String::new(),
            json!({ "url": "mxc://example.org/lounge-avatar" }),
        ),
    ])
    .await;

    fixture
        .mock_room_state(
            vec![
                // Unnamed default v1.19 pack (`state_key == ""`) without display_name/avatar_url.
                fixture.state_event_with_ts(
                    STABLE_PACK_EVENT_TYPE,
                    "",
                    100,
                    json!({
                        "images": {
                            "wave": { "url": "mxc://example.org/wave", "body": "Wave" },
                        },
                    }),
                ),
                // Shadowed legacy pack (v1.19 tombstone ts=200 >= legacy ts=100).
                fixture.state_event_with_ts(
                    LEGACY_PACK_EVENT_TYPE,
                    "deleted-pack",
                    100,
                    json!({
                        "pack": { "display_name": "Zombie" },
                        "images": { "z": { "url": "mxc://example.org/z" } },
                    }),
                ),
                fixture.state_event_with_ts(STABLE_PACK_EVENT_TYPE, "deleted-pack", 200, json!({})),
                // Legacy m.image_pack coexisting alongside v1.19.
                fixture.state_event_with_ts(
                    LEGACY_MSC2545_PACK_EVENT_TYPE,
                    "draft-pack",
                    50,
                    json!({
                        "pack": { "display_name": "Draft Pack" },
                        "images": { "d": { "url": "mxc://example.org/d" } },
                    }),
                ),
            ],
            1,
        )
        .await;

    let state = fixture
        .handle
        .emoticons()
        .state()
        .await
        .expect("room emoticon state should resolve 3-way merge and unnamed fallbacks");

    assert_eq!(
        state
            .packs
            .iter()
            .map(|pack| (pack.state_key.as_str(), pack.name.as_str()))
            .collect::<Vec<_>>(),
        vec![("", "Cozy Lounge"), ("draft-pack", "Draft Pack")],
        "shadowed pack must be excluded and unnamed default pack must inherit room name"
    );
    assert_eq!(
        state.packs[0].avatar_url.as_deref(),
        Some("mxc://example.org/lounge-avatar"),
        "unnamed default pack must inherit validated room avatar"
    );
}

#[tokio::test]
async fn unnamed_default_pack_uses_room_emotes_fallback_when_room_has_no_name() {
    let fixture = EmoticonPackFixture::joined().await;
    fixture
        .mock_room_state(
            vec![fixture.state_event(
                STABLE_PACK_EVENT_TYPE,
                "",
                json!({
                    "images": {
                        "hi": { "url": "mxc://example.org/hi" },
                    },
                }),
            )],
            1,
        )
        .await;

    let state = fixture
        .handle
        .emoticons()
        .state()
        .await
        .expect("unnamed pack without room name should fall back to Room Emotes");

    assert_eq!(state.packs.len(), 1);
    assert_eq!(state.packs[0].state_key, "");
    assert_eq!(state.packs[0].name, "Room Emotes");
    assert!(state.packs[0].avatar_url.is_none());
}

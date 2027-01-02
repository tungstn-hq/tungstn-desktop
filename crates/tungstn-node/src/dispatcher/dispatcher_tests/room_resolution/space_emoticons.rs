use base64::{Engine as _, engine::general_purpose::STANDARD};
use matrix_sdk::ruma::{
    RoomVersionId, events::space::child::SpaceChildEventContent, owned_server_name,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::json;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::{RoomResolutionFixture, dispatch, owned_room_id, serialized_error};

const ROOT_SPACE_ID: &str = "!emote-root-space:example.org";
const SUB_SPACE_ID: &str = "!emote-sub-space:example.org";
const CHILD_ROOM_ID: &str = "!emote-child-room:example.org";

// Valid 1x1 transparent PNG (67 bytes) and its verified prefixed-base64 SHA-256.
const TINY_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const TINY_PNG_SHA256: &str = "base64:Q3OcVm4m/Xy4j2nThk6jR0A3L17pmsrBaeCQvv+85cY=";

fn tiny_png_bytes() -> Vec<u8> {
    let bytes = STANDARD
        .decode(TINY_PNG_BASE64)
        .expect("valid base64 fixture png");
    assert!(
        tungstn_core::emoticons::verify_sha256(&bytes, TINY_PNG_SHA256),
        "fixture SHA-256 must match decoded PNG bytes"
    );
    bytes
}

async fn sync_space_hierarchy_and_packs(fixture: &RoomResolutionFixture) {
    let session = fixture
        .state
        .app
        .clients()
        .get_client(&fixture.primary_client_id)
        .expect("primary client registered");
    let user_id = session
        .client
        .user_id()
        .expect("primary user id")
        .to_owned();
    let events = EventFactory::new().sender(&user_id);

    let child_event = |target: &str| {
        events
            .event(SpaceChildEventContent::new(vec![owned_server_name!(
                "example.org"
            )]))
            .state_key(target)
    };
    let room_name = |name: &str| {
        serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.room.name",
            "state_key": "",
            "sender": user_id,
            "event_id": format!("$name-{name}"),
            "origin_server_ts": 100,
            "content": { "name": name }
        }))
        .expect("valid room name event")
    };
    let image_pack_event = |state_key: &str, display_name: &str, shortcode: &str, mxc: &str| {
        serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.room.image_pack",
            "state_key": state_key,
            "sender": user_id,
            "event_id": format!("$pack-{state_key}-{shortcode}"),
            "origin_server_ts": 100,
            "content": {
                "pack": { "display_name": display_name, "usage": ["emoticon"] },
                "images": {
                    shortcode: { "url": mxc, "body": shortcode }
                }
            }
        }))
        .expect("valid image pack event")
    };
    let emoji_meta_event = |room_id: &str, state_key: &str, shortcode: &str, emoji_id: &str| {
        serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "com.tungstn.emoji.meta",
            "state_key": emoji_id,
            "sender": user_id,
            "event_id": format!("$meta-{emoji_id}"),
            "origin_server_ts": 100,
            "content": {
                "emoji_id": emoji_id,
                "pack_ref": {
                    "room_id": room_id,
                    "pack_state_key": state_key,
                    "image_key": shortcode,
                },
                "shortcode": shortcode,
                "sha256": TINY_PNG_SHA256,
                "mime": "image/png",
                "deleted": false
            }
        }))
        .expect("valid emoji meta event")
    };

    // root -> sub -> child_room, with cycle sub -> root.
    fixture
        .primary_server
        .sync_room(
            &session.client,
            JoinedRoomBuilder::new(owned_room_id(ROOT_SPACE_ID))
                .add_state_event(
                    events
                        .create(&user_id, RoomVersionId::V11)
                        .with_space_type(),
                )
                .add_state_event(room_name("Root Space"))
                .add_state_event(child_event(SUB_SPACE_ID))
                .add_state_event(image_pack_event(
                    "root-pack",
                    "Root Pack",
                    "root_blob",
                    "mxc://example.org/root-blob",
                ))
                .add_state_event(emoji_meta_event(
                    ROOT_SPACE_ID,
                    "root-pack",
                    "root_blob",
                    "te_root_blob",
                )),
        )
        .await;
    fixture
        .primary_server
        .sync_room(
            &session.client,
            JoinedRoomBuilder::new(owned_room_id(SUB_SPACE_ID))
                .add_state_event(
                    events
                        .create(&user_id, RoomVersionId::V11)
                        .with_space_type(),
                )
                .add_state_event(room_name("Sub Space"))
                .add_state_event(child_event(CHILD_ROOM_ID))
                .add_state_event(child_event(ROOT_SPACE_ID))
                .add_state_event(image_pack_event(
                    "sub-pack",
                    "Sub Pack",
                    "sub_blob",
                    "mxc://example.org/sub-blob",
                ))
                .add_state_event(emoji_meta_event(
                    SUB_SPACE_ID,
                    "sub-pack",
                    "sub_blob",
                    "te_sub_blob",
                )),
        )
        .await;
    fixture
        .primary_server
        .sync_room(
            &session.client,
            JoinedRoomBuilder::new(owned_room_id(CHILD_ROOM_ID))
                .add_state_event(events.create(&user_id, RoomVersionId::V11))
                .add_state_event(image_pack_event(
                    "room-pack",
                    "Room Pack",
                    "room_blob",
                    "mxc://example.org/room-blob",
                ))
                .add_state_event(emoji_meta_event(
                    CHILD_ROOM_ID,
                    "room-pack",
                    "room_blob",
                    "te_room_blob",
                )),
        )
        .await;
}

#[tokio::test]
async fn room_emoticon_state_includes_closest_first_parent_space_packs_isolates_cache_and_allows_joined_spaces()
 {
    let fixture = RoomResolutionFixture::new().await;
    sync_space_hierarchy_and_packs(&fixture).await;

    // Ancestor spaces MUST be read strictly from local state:
    // - `ROOT_SPACE_ID` is only ever read as an ancestor (0 HTTP `/state` calls).
    // - `SUB_SPACE_ID` is queried directly twice below (once by `get_room_emoticon_state`
    //   and once by `create_room_emoticon_pack`); returning 404 (non-retried) proves it is
    //   hit 0 times when read as an ancestor of `CHILD_ROOM_ID`.
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*emote-root-space.*/state$",
        ))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&fixture.primary_server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*emote-sub-space.*/state$",
        ))
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({ "errcode": "M_NOT_FOUND", "error": "not found" })),
        )
        .expect(3) // 1 direct get_room_emoticon_state + 1 create + 1 migrate (0 as ancestor)
        .mount(&fixture.primary_server)
        .await;

    // Force `get_state_events` HTTP on the target room itself to fail so
    // `read_emoticon_state_events` falls back cleanly to synced local state.
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*emote-child-room.*/state$",
        ))
        .respond_with(ResponseTemplate::new(500))
        .mount(&fixture.primary_server)
        .await;

    // Cache the shared SHA-256 blob ONLY inside `CHILD_ROOM_ID`'s room emoji cache.
    // Parent space packs sharing the same SHA-256 must NOT falsely inherit the child room's cache.
    Mock::given(method("GET"))
        .and(path_regex(
            r"^/_matrix/(client/v1|media/v3)/media/download/",
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "image/png")
                .set_body_bytes(tiny_png_bytes()),
        )
        .mount(&fixture.primary_server)
        .await;
    let cached_count = fixture
        .state
        .app
        .clients()
        .eagerly_cache_room_emoji(&fixture.primary_client_id, CHILD_ROOM_ID)
        .await
        .expect("eagerly caching child room emoji should succeed");
    assert_eq!(cached_count, 1);

    let response = dispatch(
        &fixture.state,
        "get_room_emoticon_state",
        json!({
            "clientId": fixture.primary_client_id,
            "roomId": CHILD_ROOM_ID,
        }),
    )
    .await
    .expect("get_room_emoticon_state should succeed for child room");

    // Own pack stays in `packs` and references `CHILD_ROOM_ID`'s local emoji cache.
    assert_eq!(response["packs"].as_array().expect("packs array").len(), 1);
    assert_eq!(response["packs"][0]["state_key"], "room-pack");
    assert_eq!(
        response["packs"][0]["emoticons"][0]["has_local_verified_copy"],
        true
    );
    let child_local_url = response["packs"][0]["emoticons"][0]["local_url"]
        .as_str()
        .expect("child emoticon should have local_url");
    let parsed_child_url = url::Url::parse(child_local_url).expect("valid local_url");
    assert!(
        parsed_child_url
            .query_pairs()
            .any(|(k, v)| k == "roomId" && v == CHILD_ROOM_ID),
        "child local_url must be scoped to child room: {child_local_url}"
    );

    // `parent_space_packs` contains Sub Space before Root Space (closest ancestor first),
    // deduplicated by (room_id, pack_state_key), with cycles ignored.
    let parent_packs = response["parent_space_packs"]
        .as_array()
        .expect("parent_space_packs array");
    let parent_room_ids: Vec<&str> = parent_packs
        .iter()
        .map(|entry| entry["room_id"].as_str().expect("room_id string"))
        .collect();
    assert_eq!(
        parent_room_ids,
        vec![SUB_SPACE_ID, ROOT_SPACE_ID],
        "expected closest ancestor first with no duplicates"
    );
    assert_eq!(parent_packs[0]["room_name"], "Sub Space");
    assert_eq!(parent_packs[0]["pack_state_key"], "sub-pack");
    assert_eq!(parent_packs[1]["room_name"], "Root Space");
    assert_eq!(parent_packs[1]["pack_state_key"], "root-pack");

    // Neither space pack may inherit the child room's local emoji cache copy.
    for entry in parent_packs {
        assert_eq!(
            entry["pack"]["emoticons"][0]["has_local_verified_copy"], false,
            "space pack {} must not leak child room cache",
            entry["room_id"]
        );
        assert!(
            entry["pack"]["emoticons"][0]["local_url"].is_null(),
            "space pack {} must not expose child room local_url",
            entry["room_id"]
        );
    }

    // Joined Space itself can read its own emoticon state AND sees Root Space in parent_space_packs.
    let space_state = dispatch(
        &fixture.state,
        "get_room_emoticon_state",
        json!({
            "clientId": fixture.primary_client_id,
            "roomId": SUB_SPACE_ID,
        }),
    )
    .await
    .expect("get_room_emoticon_state should succeed directly on a joined Space");
    assert_eq!(space_state["packs"][0]["state_key"], "sub-pack");
    let space_parent_ids: Vec<&str> = space_state["parent_space_packs"]
        .as_array()
        .expect("space parent_space_packs")
        .iter()
        .map(|entry| entry["room_id"].as_str().expect("room_id string"))
        .collect();
    assert_eq!(space_parent_ids, vec![ROOT_SPACE_ID]);

    // Joined Space can create an emoticon pack via `create_room_emoticon_pack`.
    Mock::given(method("PUT"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*emote-sub-space.*/state/m\.room\.image_pack/.*$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event_id": "$created-space-pack"
        })))
        .expect(1)
        .mount(&fixture.primary_server)
        .await;

    dispatch(
        &fixture.state,
        "create_room_emoticon_pack",
        json!({
            "clientId": fixture.primary_client_id,
            "roomId": SUB_SPACE_ID,
            "name": "Space Stickers",
            "usage": "Sticker",
            "avatarBytes": null,
            "avatarMimeType": null,
        }),
    )
    .await
    .expect("create_room_emoticon_pack should succeed on a joined Space");

    // `migrate_room_emoticon_pack` also permits joined Spaces (idempotent when already v1.19).
    dispatch(
        &fixture.state,
        "migrate_room_emoticon_pack",
        json!({
            "clientId": fixture.primary_client_id,
            "roomId": SUB_SPACE_ID,
            "stateKey": "sub-pack",
        }),
    )
    .await
    .expect("migrate_room_emoticon_pack should succeed on a joined Space");

    // Healing record commands succeed on joined rooms/spaces and preserve key ordering,
    // while rejecting non-joined rooms without mutating `emoji_healing`.
    dispatch(
        &fixture.state,
        "record_room_emoticon_fetch_failure",
        json!([
            fixture.primary_client_id,
            CHILD_ROOM_ID,
            "te_room_blob",
            "mxc://bad.example.org/fetch"
        ]),
    )
    .await
    .expect("fetch failure should succeed for joined room");
    let fetch = fixture
        .state
        .app
        .emoji_healing()
        .get(&fixture.primary_client_id, CHILD_ROOM_ID, "te_room_blob")
        .expect("fetch failure record written");
    assert!(fetch.last_fetch_failed_at.is_some());
    assert_eq!(fetch.bad_candidate_urls, ["mxc://bad.example.org/fetch"]);

    dispatch(
        &fixture.state,
        "record_room_emoticon_validated",
        json!([
            fixture.primary_client_id,
            CHILD_ROOM_ID,
            "te_room_blob",
            "mxc://bad.example.org/fetch"
        ]),
    )
    .await
    .expect("validation should succeed for joined room");
    let validated = fixture
        .state
        .app
        .emoji_healing()
        .get(&fixture.primary_client_id, CHILD_ROOM_ID, "te_room_blob")
        .expect("validated record written");
    assert_eq!(validated.last_fetch_failed_at, None);
    assert_eq!(
        validated.last_validated_url.as_deref(),
        Some("mxc://bad.example.org/fetch")
    );
    assert!(validated.bad_candidate_urls.is_empty());

    let denied_heal = dispatch(
        &fixture.state,
        "record_room_emoticon_fetch_failure",
        json!([
            fixture.primary_client_id,
            super::INVITED_ROOM_ID,
            "te_invited",
            "mxc://bad.example.org/invited"
        ]),
    )
    .await
    .expect_err("non-joined room must not write healing state");
    assert_eq!(
        serde_json::to_value(denied_heal).expect("serialize error"),
        serialized_error("RoomNotFound", "Room not found"),
    );
    assert!(
        fixture
            .state
            .app
            .emoji_healing()
            .get(
                &fixture.primary_client_id,
                super::INVITED_ROOM_ID,
                "te_invited"
            )
            .is_none()
    );

    // Non-joined rooms (invited, left, unknown) still return RoomNotFound.
    for denied_room_id in [
        super::INVITED_ROOM_ID,
        super::LEFT_ROOM_ID,
        super::UNKNOWN_ROOM_ID,
    ] {
        let error = dispatch(
            &fixture.state,
            "get_room_emoticon_state",
            json!({
                "clientId": fixture.primary_client_id,
                "roomId": denied_room_id,
            }),
        )
        .await
        .expect_err("non-joined room must be rejected");
        assert_eq!(
            serde_json::to_value(error).expect("serialize error"),
            serialized_error("RoomNotFound", "Room not found"),
            "unexpected error for {denied_room_id}"
        );
    }

    fixture.cleanup();
}

#[tokio::test]
async fn room_emoticon_state_local_only_skips_room_state_http_and_includes_parent_space_packs() {
    let fixture = RoomResolutionFixture::new().await;
    sync_space_hierarchy_and_packs(&fixture).await;

    // With `localOnly: true`, ZERO `/state` HTTP requests may fire for the target room or ancestors.
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/state$"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&fixture.primary_server)
        .await;

    let response = dispatch(
        &fixture.state,
        "get_room_emoticon_state",
        json!({
            "clientId": fixture.primary_client_id,
            "roomId": CHILD_ROOM_ID,
            "localOnly": true,
        }),
    )
    .await
    .expect("localOnly get_room_emoticon_state should succeed without HTTP");

    assert_eq!(response["packs"].as_array().expect("packs array").len(), 1);
    assert_eq!(response["packs"][0]["state_key"], "room-pack");
    let parent_room_ids: Vec<&str> = response["parent_space_packs"]
        .as_array()
        .expect("parent_space_packs array")
        .iter()
        .map(|entry| entry["room_id"].as_str().expect("room_id string"))
        .collect();
    assert_eq!(parent_room_ids, vec![SUB_SPACE_ID, ROOT_SPACE_ID]);

    fixture.cleanup();
}

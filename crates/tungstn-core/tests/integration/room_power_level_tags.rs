use std::sync::atomic::{AtomicU64, Ordering};

use matrix_sdk::{
    ruma::{
        OwnedRoomId, RoomVersionId,
        events::{AnySyncStateEvent, room::member::MembershipState},
        room_id,
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use serde_json::{Value, json};
use tungstn_core::{
    error::{CoreError, PowerLevelTagError},
    room::{PowerLevelTagIcon, PowerLevelTagInput, PowerLevelTagSource, RoomHandle},
};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

const CINNY_STATE_PATH: &str =
    r"^/_matrix/client/v3/rooms/.*/state/in\.cinny\.room\.power_level_tags/$";
const MSC3949_STATE_PATH: &str = r"^/_matrix/client/v3/rooms/.*/state/m\.room\.power_level_tags/$";

// Minimal valid 1x1 RGBA PNG image for upload verification.
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0,
    0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99, 0x3D, 0x1D, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

struct TagsFixture {
    server: MatrixMockServer,
    handle: RoomHandle,
}

fn raw_state(event_type: &str, sender: &str, content: Value) -> Raw<AnySyncStateEvent> {
    serde_json::from_value(json!({
        "content": content,
        "event_id": format!("${event_type}:example.org"),
        "origin_server_ts": 10,
        "sender": sender,
        "state_key": "",
        "type": event_type,
    }))
    .expect("valid raw state event")
}

static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

async fn setup_room(
    own_level: i64,
    tag_event_required_level: Option<i64>,
    cinny_state: Option<Value>,
    msc_state: Option<Value>,
) -> TagsFixture {
    let fixture_id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = OwnedRoomId::try_from(format!("!power-level-tags-{fixture_id}:example.org"))
        .expect("valid test room id");
    let own_user_id = client
        .user_id()
        .expect("mock client should have user id")
        .to_owned();
    let events = EventFactory::new().room(&room_id).sender(&own_user_id);

    let mut events_map = json!({
        "m.room.power_levels": 100
    });
    if let Some(level) = tag_event_required_level {
        events_map["in.cinny.room.power_level_tags"] = json!(level);
    }

    let power_levels = raw_state(
        "m.room.power_levels",
        own_user_id.as_str(),
        json!({
            "users_default": 0,
            "state_default": 50,
            "events": events_map,
            "users": {
                own_user_id.as_str(): own_level,
            }
        }),
    );

    let mut builder = JoinedRoomBuilder::new(&room_id)
        .add_state_event(events.create(&own_user_id, RoomVersionId::V11))
        .add_state_event(
            events
                .member(&own_user_id)
                .membership(MembershipState::Join),
        )
        .add_state_event(power_levels);

    if let Some(content) = cinny_state {
        builder = builder.add_state_event(raw_state(
            "in.cinny.room.power_level_tags",
            own_user_id.as_str(),
            content,
        ));
    }
    if let Some(content) = msc_state {
        builder = builder.add_state_event(raw_state(
            "m.room.power_level_tags",
            own_user_id.as_str(),
            content,
        ));
    }

    server.sync_room(&client, builder).await;
    let room = client
        .get_room(&room_id)
        .expect("mock sync should populate room");

    TagsFixture {
        server,
        handle: RoomHandle::from_matrix_room(&format!("client-tags-{fixture_id}"), room),
    }
}

#[tokio::test]
async fn reads_synced_cinny_tags_without_network_fallback() {
    let fixture = setup_room(
        100,
        None,
        Some(json!({
            "25": { "name": "Helper", "icon": { "key": "🛠️" } },
            "100": { "name": "Admin", "color": "#e5484d" }
        })),
        Some(json!({
            "100": { "name": "MSC Admin" }
        })),
    )
    .await;

    let result = fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect("synced tags should load");

    assert_eq!(result.source, PowerLevelTagSource::Cinny);
    assert!(result.can_edit);
    assert_eq!(result.tags.len(), 2);
    assert_eq!(result.tags[0].level, 100);
    assert_eq!(result.tags[0].name, "Admin");
    assert_eq!(result.tags[0].color.as_deref(), Some("#e5484d"));
    assert_eq!(result.tags[1].level, 25);
    assert_eq!(result.tags[1].name, "Helper");
    assert_eq!(
        result.tags[1].icon,
        Some(PowerLevelTagIcon::Emoji {
            value: "🛠️".to_owned()
        })
    );

    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("requests recorded");
    assert!(
        requests
            .iter()
            .all(|req| !req.url.path().contains("/state/")),
        "synced state must not issue fallback state GET requests"
    );
}

#[tokio::test]
async fn falls_back_to_server_and_caches_negative_result_per_room() {
    let fixture = setup_room(25, Some(25), None, None).await;

    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "Event not found"
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(MSC3949_STATE_PATH))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "Event not found"
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let first = fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect("first miss should succeed");
    assert_eq!(first.source, PowerLevelTagSource::None);
    assert!(first.tags.is_empty());
    // Member at level 25 can edit tags when in.cinny.room.power_level_tags is set to 25,
    // even though m.room.power_levels requires 100.
    assert!(first.can_edit);

    let second = fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect("cached miss should succeed without hitting server again");
    assert_eq!(second.source, PowerLevelTagSource::None);
    assert!(second.tags.is_empty());
}

#[tokio::test]
async fn falls_back_to_server_msc3949_when_cinny_is_missing() {
    let fixture = setup_room(0, None, None, None).await;

    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "Event not found"
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(MSC3949_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "50": { "name": "Guide", "color": "#30a46c" }
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let result = fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect("server MSC fallback should succeed");

    assert_eq!(result.source, PowerLevelTagSource::Msc3949);
    assert!(!result.can_edit);
    assert_eq!(result.tags.len(), 1);
    assert_eq!(result.tags[0].level, 50);
    assert_eq!(result.tags[0].name, "Guide");
}

#[tokio::test]
async fn set_power_level_tags_merges_unknown_fields_and_drops_only_removed_keys() {
    let fixture = setup_room(100, None, None, None).await;

    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "x_unknown_top": "keep",
            "100": {
                "name": "Admin",
                "color": "#e5484d",
                "x_custom": 42
            },
            "25": {
                "name": "Temporary"
            }
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event_id": "$saved-tags"
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    fixture
        .handle
        .room_members()
        .set_power_level_tags(vec![
            PowerLevelTagInput {
                level: 100,
                name: "Owner".to_owned(),
                color: Some("#e5484d".to_owned()),
                icon: None,
            },
            PowerLevelTagInput {
                level: 50,
                name: "Moderator".to_owned(),
                color: Some("#30a46c".to_owned()),
                icon: Some(PowerLevelTagIcon::Emoji {
                    value: "🛡️".to_owned(),
                }),
            },
        ])
        .await
        .expect("tag save should succeed");

    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("requests recorded");
    let put_body: Value = requests
        .iter()
        .find(|req| {
            req.method.as_str() == "PUT"
                && req
                    .url
                    .path()
                    .ends_with("/state/in.cinny.room.power_level_tags/")
        })
        .expect("PUT request should be recorded")
        .body_json()
        .expect("PUT body is JSON");

    assert_eq!(
        put_body,
        json!({
            "x_unknown_top": "keep",
            "100": {
                "name": "Owner",
                "color": "#e5484d",
                "x_custom": 42
            },
            "50": {
                "name": "Moderator",
                "color": "#30a46c",
                "icon": { "key": "🛡️" }
            }
        })
    );
}

#[tokio::test]
async fn set_power_level_tags_rejects_invalid_inputs_and_unauthorized_users() {
    let admin_fixture = setup_room(100, None, None, None).await;
    let dup_error = admin_fixture
        .handle
        .room_members()
        .set_power_level_tags(vec![
            PowerLevelTagInput {
                level: 25,
                name: "Helper".to_owned(),
                color: None,
                icon: None,
            },
            PowerLevelTagInput {
                level: 25,
                name: "Guide".to_owned(),
                color: None,
                icon: None,
            },
        ])
        .await
        .expect_err("duplicate level should fail");
    assert!(matches!(
        dup_error,
        CoreError::InvalidPowerLevelTag(PowerLevelTagError::DuplicateLevel { level: 25 })
    ));

    let member_fixture = setup_room(0, None, None, None).await;
    let forbidden = member_fixture
        .handle
        .room_members()
        .set_power_level_tags(vec![PowerLevelTagInput {
            level: 25,
            name: "Helper".to_owned(),
            color: None,
            icon: None,
        }])
        .await
        .expect_err("unauthorized user should fail");
    assert!(matches!(
        forbidden,
        CoreError::InvalidPowerLevelTag(PowerLevelTagError::Forbidden)
    ));
}

#[tokio::test]
async fn upload_power_level_tag_icon_uploads_prepared_image_and_returns_mxc() {
    let fixture = setup_room(100, None, None, None).await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v1/media/config$"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "m.upload.size": 1_000_000 })),
        )
        .mount(&fixture.server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"^/_matrix/media/v3/upload$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "content_uri": "mxc://example.org/tag-icon-1"
        })))
        .expect(1)
        .mount(&fixture.server)
        .await;

    let mxc = fixture
        .handle
        .room_members()
        .upload_power_level_tag_icon(TINY_PNG.to_vec(), "image/png")
        .await
        .expect("icon upload should succeed");

    assert_eq!(mxc, "mxc://example.org/tag-icon-1");
}

#[tokio::test]
async fn upload_power_level_tag_icon_rejects_oversized_payload_before_uploading() {
    let fixture = setup_room(100, None, None, None).await;
    let oversized = vec![0u8; tungstn_core::room::MAX_TAG_ICON_BYTES + 1];

    let err = fixture
        .handle
        .room_members()
        .upload_power_level_tag_icon(oversized, "image/png")
        .await
        .expect_err("tag icon over 8 MiB must fail");

    assert!(matches!(
        err,
        CoreError::InvalidPowerLevelTag(PowerLevelTagError::IconTooLarge { max, current })
            if max == tungstn_core::room::MAX_TAG_ICON_BYTES as u64
                && current == (tungstn_core::room::MAX_TAG_ICON_BYTES + 1) as u64
    ));
}

#[tokio::test]
async fn server_fallback_errors_do_not_poison_miss_cache_and_empty_cinny_stops_fallback() {
    // 1. Transient HTTP 500 must fail and NOT populate the session miss cache.
    let retry_fixture = setup_room(100, None, None, None).await;
    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "Internal server error"
        })))
        .up_to_n_times(1)
        .expect(1)
        .mount(&retry_fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "50": { "name": "Recovered" }
        })))
        .expect(1)
        .mount(&retry_fixture.server)
        .await;

    retry_fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect_err("HTTP 500 should surface error");
    let recovered = retry_fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect("subsequent call must retry instead of hitting miss cache");
    assert_eq!(recovered.source, PowerLevelTagSource::Cinny);
    assert_eq!(recovered.tags.len(), 1);
    assert_eq!(recovered.tags[0].name, "Recovered");

    // 2. Server-fallback empty {} for Cinny stops fallback to MSC3949.
    let empty_fixture = setup_room(100, None, None, None).await;
    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&empty_fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(MSC3949_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "50": { "name": "ShouldNotFallback" }
        })))
        .expect(0)
        .mount(&empty_fixture.server)
        .await;

    let empty = empty_fixture
        .handle
        .room_members()
        .power_level_tags()
        .await
        .expect("empty Cinny object should succeed");
    assert_eq!(empty.source, PowerLevelTagSource::Cinny);
    assert!(empty.tags.is_empty());
}

#[tokio::test]
async fn migrates_msc3949_unknown_fields_on_write_and_grants_v12_creator_can_edit() {
    // 1. Saving when only MSC3949 exists on server preserves unknown fields in the Cinny PUT body.
    let migrate_fixture = setup_room(100, None, None, None).await;
    Mock::given(method("GET"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_NOT_FOUND",
            "error": "Not found"
        })))
        .expect(1)
        .mount(&migrate_fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(MSC3949_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "x_msc_top": true,
            "50": { "name": "Guide", "x_msc_entry": "keep" }
        })))
        .expect(1)
        .mount(&migrate_fixture.server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(CINNY_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event_id": "$migrated"
        })))
        .expect(1)
        .mount(&migrate_fixture.server)
        .await;

    migrate_fixture
        .handle
        .room_members()
        .set_power_level_tags(vec![PowerLevelTagInput {
            level: 50,
            name: "Moderator".to_owned(),
            color: None,
            icon: None,
        }])
        .await
        .expect("MSC migration write should succeed");

    let requests = migrate_fixture
        .server
        .received_requests()
        .await
        .expect("requests recorded");
    let put_body: Value = requests
        .iter()
        .find(|req| req.method.as_str() == "PUT")
        .expect("PUT request recorded")
        .body_json()
        .expect("PUT JSON");
    assert_eq!(
        put_body,
        json!({
            "x_msc_top": true,
            "50": { "name": "Moderator", "x_msc_entry": "keep" }
        })
    );

    // 2. v12 privileged creator omitted from `users` still gets `can_edit: true`.
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!v12-tags:example.org");
    let own_user_id = client.user_id().expect("user id").to_owned();
    let events = EventFactory::new().room(room_id).sender(&own_user_id);
    let power_levels = raw_state(
        "m.room.power_levels",
        own_user_id.as_str(),
        json!({
            "users_default": 0,
            "state_default": 100,
            "users": {}
        }),
    );
    let builder = JoinedRoomBuilder::new(room_id)
        .add_state_event(events.create(&own_user_id, RoomVersionId::V12))
        .add_state_event(
            events
                .member(&own_user_id)
                .membership(MembershipState::Join),
        )
        .add_state_event(power_levels)
        .add_state_event(raw_state(
            "in.cinny.room.power_level_tags",
            own_user_id.as_str(),
            json!({ "50": { "name": "Moderator" } }),
        ));
    server.sync_room(&client, builder).await;
    let room = client.get_room(room_id).expect("v12 room synced");
    let handle = RoomHandle::from_matrix_room("client-v12-tags", room);
    let tags = handle
        .room_members()
        .power_level_tags()
        .await
        .expect("v12 creator should read tags");
    assert!(tags.can_edit);
}

#[tokio::test]
async fn synced_room_skips_404_when_room_list_loaded_while_unsynced_and_stripped_still_fetch() {
    use matrix_sdk::{
        deserialized_responses::RawAnySyncOrStrippedState,
        ruma::events::{AnyStrippedStateEvent, StateEventType},
    };
    use matrix_sdk_test::InvitedRoomBuilder;

    // 1. Synced joined room with `room_list_loaded = true` skips remote 404 fallback.
    let fixture = setup_room(100, None, None, None).await;
    {
        let _no_cinny = Mock::given(method("GET"))
            .and(path_regex(CINNY_STATE_PATH))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "Not found"
            })))
            .expect(0)
            .mount_as_scoped(&fixture.server)
            .await;
        let _no_msc = Mock::given(method("GET"))
            .and(path_regex(MSC3949_STATE_PATH))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "Not found"
            })))
            .expect(0)
            .mount_as_scoped(&fixture.server)
            .await;

        let skipped = fixture
            .handle
            .room_members()
            .power_level_tags_with_sync_status(true)
            .await
            .expect("loaded + synced room skips 404 fallback");
        assert_eq!(skipped.source, PowerLevelTagSource::None);
        assert!(skipped.tags.is_empty());
    }

    // Same room with `room_list_loaded = false` MUST still fall back remotely.
    {
        let _fetch_cinny = Mock::given(method("GET"))
            .and(path_regex(CINNY_STATE_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "50": { "name": "Mod" }
            })))
            .expect(1)
            .mount_as_scoped(&fixture.server)
            .await;

        let fetched = fixture
            .handle
            .room_members()
            .power_level_tags_with_sync_status(false)
            .await
            .expect("unloaded room list must still fetch");
        assert_eq!(fetched.source, PowerLevelTagSource::Cinny);
        assert_eq!(fetched.tags.len(), 1);
        assert_eq!(fetched.tags[0].name, "Mod");
    }

    // 2. Newly joined room (`SyncInfo::NoState`) MUST still fetch even when `room_list_loaded = true`.
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let own_user_id = client.user_id().expect("user id").to_owned();
    let unsynced_room_id = room_id!("!tags-newly-joined:example.org");
    let unsynced_room = {
        let _join = Mock::given(method("POST"))
            .and(path_regex(r"^/_matrix/client/(?:v3|r0)/rooms/[^/]*/join$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": unsynced_room_id
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        client
            .join_room_by_id(unsynced_room_id)
            .await
            .expect("join room by id")
    };
    assert!(
        !unsynced_room.is_state_partially_or_fully_synced(),
        "newly joined room must have NoState before sync"
    );
    let unsynced_handle = RoomHandle::from_matrix_room("client-tags-unsynced", unsynced_room);
    {
        let _fetch_cinny = Mock::given(method("GET"))
            .and(path_regex(CINNY_STATE_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "50": { "name": "NewlyJoinedMod" }
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let fetched = unsynced_handle
            .room_members()
            .power_level_tags_with_sync_status(true)
            .await
            .expect("unsynced joined room must still fetch");
        assert_eq!(fetched.source, PowerLevelTagSource::Cinny);
        assert_eq!(fetched.tags[0].name, "NewlyJoinedMod");
    }

    // 3. Accepted invite retaining local `Stripped(_)` state MUST still fetch even when `room_list_loaded = true`.
    let stripped_room_id = room_id!("!tags-stripped:example.org");
    let stripped_tag_event: Raw<AnyStrippedStateEvent> = serde_json::from_value(json!({
        "type": "in.cinny.room.power_level_tags",
        "state_key": "",
        "sender": own_user_id,
        "content": null
    }))
    .expect("valid stripped state event");
    let invited_room = server
        .sync_room(
            &client,
            InvitedRoomBuilder::new(stripped_room_id).add_state_event(stripped_tag_event),
        )
        .await;
    {
        let _join = Mock::given(method("POST"))
            .and(path_regex(r"^/_matrix/client/(?:v3|r0)/rooms/[^/]*/join$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": stripped_room_id
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        invited_room.join().await.expect("accept invite");
    }
    let accepted_room = client.get_room(stripped_room_id).expect("accepted room");
    assert!(
        matches!(
            accepted_room
                .get_state_event(StateEventType::from("in.cinny.room.power_level_tags"), "")
                .await
                .expect("read local state"),
            Some(RawAnySyncOrStrippedState::Stripped(_))
        ),
        "accepted invite before sync retains stripped tag state"
    );
    let stripped_handle = RoomHandle::from_matrix_room("client-tags-stripped", accepted_room);
    {
        let _fetch_cinny = Mock::given(method("GET"))
            .and(path_regex(CINNY_STATE_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "75": { "name": "FreshAfterInvite" }
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let fetched = stripped_handle
            .room_members()
            .power_level_tags_with_sync_status(true)
            .await
            .expect("stripped room must never skip remote fallback");
        assert_eq!(fetched.source, PowerLevelTagSource::Cinny);
        assert_eq!(fetched.tags[0].name, "FreshAfterInvite");
    }
}

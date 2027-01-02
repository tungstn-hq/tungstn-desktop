use std::collections::HashMap;

use crate::emoticons::{
    Emoticon, EmoticonPack, EmoticonPackRef, ImagePack, RoomEmoticonState, TungstnEmojiMeta,
    TungstnEmojiRepair,
    content::{resolve_room_pack_avatar_url, resolve_room_pack_display_name},
};
use crate::error::Result;

use super::RoomEmoticons;

mod events;
mod sidecars;

pub(crate) use events::{ParsedStateEvent, resolve_room_pack_content_for_key};
pub(super) use events::{
    get_room_pack_content, get_room_pack_contents_for_key, next_pack_state_key,
    preferred_create_pack_event_type, resolve_winning_live_pack_from_copies,
    room_image_pack_state_events,
};
use events::{
    image_packs_with_event_type_from_state_events, read_emoticon_state_events,
    read_local_emoticon_state_events,
};
pub(super) use sidecars::can_repair_emoticons;
pub(crate) use sidecars::parse_repair;
use sidecars::{
    detect_orphaned_meta, metadata_by_pack_ref, repairs_by_emoji_id, sidecars_from_state_events,
};

#[derive(Clone, Copy)]
struct RoomPackContext<'a> {
    room_id: &'a str,
    room_name: Option<&'a str>,
    room_avatar_url: Option<&'a str>,
}

fn build_emoticon_pack(
    room: RoomPackContext<'_>,
    image_pack: ImagePack,
    event_type: Option<String>,
    meta_by_ref: &HashMap<(String, String), TungstnEmojiMeta>,
    repair_by_emoji_id: &HashMap<String, TungstnEmojiRepair>,
    missing_sidecars: &mut Vec<EmoticonPackRef>,
) -> EmoticonPack {
    let RoomPackContext {
        room_id,
        room_name,
        room_avatar_url,
    } = room;
    let name = resolve_room_pack_display_name(
        image_pack.display_name.as_deref(),
        room_name,
        &image_pack.state_key,
    );
    let avatar_url =
        resolve_room_pack_avatar_url(image_pack.avatar_url.as_deref(), room_avatar_url);
    let usage = image_pack.usage;

    let emoticons = image_pack
        .images
        .iter()
        .map(|image| {
            let pack_ref = EmoticonPackRef {
                room_id: room_id.to_string(),
                pack_state_key: image_pack.state_key.clone(),
                image_key: image.key.clone(),
            };
            let meta = meta_by_ref
                .get(&(pack_ref.pack_state_key.clone(), pack_ref.image_key.clone()))
                .cloned();
            let repair = meta
                .as_ref()
                .and_then(|meta| repair_by_emoji_id.get(&meta.emoji_id))
                .cloned();

            if meta.is_none() {
                missing_sidecars.push(pack_ref.clone());
            }

            Emoticon {
                shortcode: image.key.clone(),
                url: repair
                    .as_ref()
                    .map(|repair| repair.mxc_url.clone())
                    .unwrap_or_else(|| image.url.clone()),
                display_name: image.display_name.clone(),
                body: image.body.clone(),
                usage,
                image: image.clone(),
                emoji_id: meta.as_ref().map(|meta| meta.emoji_id.clone()),
                pack_ref: meta
                    .as_ref()
                    .map(|meta| meta.pack_ref.clone())
                    .or(Some(pack_ref)),
                sha256: meta.as_ref().map(|meta| meta.sha256.clone()),
                mime: meta.as_ref().map(|meta| meta.mime.clone()),
                width: meta.as_ref().and_then(|meta| meta.width),
                height: meta.as_ref().and_then(|meta| meta.height),
                repair_url: repair.as_ref().map(|repair| repair.mxc_url.clone()),
                repair_mirrors: repair.map(|repair| repair.mirrors).unwrap_or_default(),
                local_url: None,
                has_local_verified_copy: false,
                last_fetch_failed_at: None,
                last_validated_at: None,
                last_validated_url: None,
                last_request_opened_at: None,
                last_request_claimed_at: None,
                last_repair_published_at: None,
                bad_candidate_urls: Vec::new(),
                bad_publishers: Vec::new(),
                missing_sidecar: meta.is_none(),
            }
        })
        .collect();

    EmoticonPack {
        id: image_pack.id.clone(),
        state_key: image_pack.state_key.clone(),
        name,
        avatar_url,
        usage,
        emoticons,
        image_pack,
        event_type,
    }
}

/// Build emoticon packs purely from the local Matrix state store (no HTTP
/// requests and no power-level queries). Used for ancestor Space inheritance.
pub(crate) async fn get_local_emoticon_packs(handle: &RoomEmoticons) -> Result<Vec<EmoticonPack>> {
    let state_events = read_local_emoticon_state_events(handle).await?;
    let image_packs_with_type = image_packs_with_event_type_from_state_events(&state_events);
    if image_packs_with_type.is_empty() {
        return Ok(Vec::new());
    }
    let sidecars = sidecars_from_state_events(&state_events);

    let room_id = handle.room_id();
    let room_name = handle.room.name();
    let room_avatar_url = handle.room.avatar_url().map(|url| url.to_string());
    let meta_by_ref = metadata_by_pack_ref(&room_id, &sidecars.emoji_meta);
    let repair_by_emoji_id = repairs_by_emoji_id(&sidecars.emoji_repairs);

    let mut missing_sidecars = Vec::new();
    let room_context = RoomPackContext {
        room_id: &room_id,
        room_name: room_name.as_deref(),
        room_avatar_url: room_avatar_url.as_deref(),
    };
    Ok(image_packs_with_type
        .into_iter()
        .map(|(image_pack, event_type)| {
            build_emoticon_pack(
                room_context,
                image_pack,
                Some(event_type),
                &meta_by_ref,
                &repair_by_emoji_id,
                &mut missing_sidecars,
            )
        })
        .collect())
}

async fn build_emoticon_state(
    handle: &RoomEmoticons,
    state_events: &[ParsedStateEvent],
) -> RoomEmoticonState {
    let image_packs_with_type = image_packs_with_event_type_from_state_events(state_events);
    let sidecars = sidecars_from_state_events(state_events);

    let room_id = handle.room_id();
    let room_name = handle.room.name();
    let room_avatar_url = handle.room.avatar_url().map(|url| url.to_string());
    let meta_by_ref = metadata_by_pack_ref(&room_id, &sidecars.emoji_meta);
    let repair_by_emoji_id = repairs_by_emoji_id(&sidecars.emoji_repairs);

    let mut missing_sidecars = Vec::new();
    let room_context = RoomPackContext {
        room_id: &room_id,
        room_name: room_name.as_deref(),
        room_avatar_url: room_avatar_url.as_deref(),
    };
    let packs = image_packs_with_type
        .into_iter()
        .map(|(image_pack, event_type)| {
            build_emoticon_pack(
                room_context,
                image_pack,
                Some(event_type),
                &meta_by_ref,
                &repair_by_emoji_id,
                &mut missing_sidecars,
            )
        })
        .collect::<Vec<_>>();
    let image_packs = packs
        .iter()
        .map(|pack| pack.image_pack.clone())
        .collect::<Vec<_>>();

    let orphaned_meta = detect_orphaned_meta(&room_id, &image_packs, &sidecars.emoji_meta);

    RoomEmoticonState {
        can_edit: events::can_edit_emoticons(handle).await,
        can_repair: can_repair_emoticons(handle).await,
        packs,
        image_packs,
        emoji_meta: sidecars.emoji_meta,
        emoji_repairs: sidecars.emoji_repairs,
        repair_requests: sidecars.repair_requests,
        missing_sidecars,
        orphaned_meta,
        parent_space_packs: Vec::new(),
    }
}

/// Build emoticon state strictly from the local Matrix state store with no
/// homeserver `/state` or `/members` HTTP requests.
pub(crate) async fn get_local_emoticon_state(handle: &RoomEmoticons) -> Result<RoomEmoticonState> {
    let state_events = read_local_emoticon_state_events(handle).await?;
    Ok(build_emoticon_state(handle, &state_events).await)
}

pub(crate) async fn get_emoticon_state(handle: &RoomEmoticons) -> Result<RoomEmoticonState> {
    let state_events = read_emoticon_state_events(handle).await?;
    Ok(build_emoticon_state(handle, &state_events).await)
}

#[cfg(test)]
mod characterization {
    use super::*;
    use crate::emoticons::{EmoticonUsage, ImagePackImage};

    fn image_pack() -> ImagePack {
        ImagePack {
            id: "fun".to_owned(),
            state_key: "fun".to_owned(),
            display_name: None,
            avatar_url: None,
            usage: EmoticonUsage::All,
            images: vec![ImagePackImage {
                key: "blobcat".to_owned(),
                url: "mxc://example/blobcat".to_owned(),
                display_name: None,
                body: None,
                order: None,
            }],
            order: None,
        }
    }

    fn metadata() -> TungstnEmojiMeta {
        TungstnEmojiMeta {
            emoji_id: "te_blobcat".to_owned(),
            pack_ref: EmoticonPackRef {
                room_id: "!room:example.org".to_owned(),
                pack_state_key: "fun".to_owned(),
                image_key: "blobcat".to_owned(),
            },
            shortcode: "blobcat".to_owned(),
            sha256: "base64:blobcat".to_owned(),
            mime: "image/webp".to_owned(),
            width: None,
            height: None,
            deleted: false,
        }
    }

    #[test]
    fn missing_sidecar_is_exactly_the_absence_of_active_pack_reference_metadata() {
        let metadata = metadata();
        let metadata_key = ("fun".to_owned(), "blobcat".to_owned());
        let repairs = HashMap::new();

        let mut missing = Vec::new();
        let with_metadata = build_emoticon_pack(
            RoomPackContext {
                room_id: "!room:example.org",
                room_name: None,
                room_avatar_url: None,
            },
            image_pack(),
            None,
            &HashMap::from([(metadata_key, metadata)]),
            &repairs,
            &mut missing,
        );
        assert!(!with_metadata.emoticons[0].missing_sidecar);
        assert_eq!(
            with_metadata.emoticons[0].emoji_id.as_deref(),
            Some("te_blobcat")
        );
        assert!(missing.is_empty());

        let mut missing = Vec::new();
        let without_metadata = build_emoticon_pack(
            RoomPackContext {
                room_id: "!room:example.org",
                room_name: None,
                room_avatar_url: None,
            },
            image_pack(),
            None,
            &HashMap::new(),
            &repairs,
            &mut missing,
        );
        assert!(without_metadata.emoticons[0].missing_sidecar);
        assert!(without_metadata.emoticons[0].emoji_id.is_none());
        assert_eq!(
            missing,
            vec![EmoticonPackRef {
                room_id: "!room:example.org".to_owned(),
                pack_state_key: "fun".to_owned(),
                image_key: "blobcat".to_owned(),
            }]
        );
    }

    #[test]
    fn unnamed_default_pack_falls_back_to_room_name_and_validated_room_avatar() {
        let unnamed = ImagePack {
            id: String::new(),
            state_key: String::new(),
            display_name: None,
            avatar_url: None,
            usage: EmoticonUsage::All,
            images: Vec::new(),
            order: None,
        };
        let mut missing = Vec::new();
        let pack = build_emoticon_pack(
            RoomPackContext {
                room_id: "!room:example.org",
                room_name: Some("Lounge"),
                room_avatar_url: Some("mxc://example.org/room-avatar"),
            },
            unnamed.clone(),
            None,
            &HashMap::new(),
            &HashMap::new(),
            &mut missing,
        );
        assert_eq!(pack.name, "Lounge");
        assert_eq!(
            pack.avatar_url.as_deref(),
            Some("mxc://example.org/room-avatar")
        );

        let fallback = build_emoticon_pack(
            RoomPackContext {
                room_id: "!room:example.org",
                room_name: None,
                room_avatar_url: Some("https://invalid.example.org/avatar"),
            },
            unnamed,
            None,
            &HashMap::new(),
            &HashMap::new(),
            &mut missing,
        );
        assert_eq!(fallback.name, "Room Emotes");
        assert!(fallback.avatar_url.is_none());
    }

    #[tokio::test]
    async fn local_state_reads_synced_state_without_http_while_remote_state_fetches_server() {
        use matrix_sdk::{
            ruma::{
                RoomVersionId,
                events::{AnySyncStateEvent, room::member::MembershipState},
                room_id,
                serde::Raw,
            },
            test_utils::mocks::MatrixMockServer,
        };
        use matrix_sdk_test::{
            InvitedRoomBuilder, JoinedRoomBuilder, LeftRoomBuilder, event_factory::EventFactory,
        };
        use serde_json::json;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path_regex},
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client
            .user_id()
            .expect("mock client should have user id")
            .to_owned();

        // Neither local_state nor remote state nor permission checks may trigger `GET /members`.
        server.mock_get_members().ok(vec![]).expect(0).mount().await;

        let joined_id = room_id!("!emoticon-local-joined:example.org");
        let events = EventFactory::new().room(joined_id).sender(&own_user_id);
        let power_levels: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
            "type": "m.room.power_levels",
            "state_key": "",
            "event_id": "$pl-emote",
            "sender": own_user_id,
            "origin_server_ts": 1,
            "content": {
                "users_default": 0,
                "state_default": 50,
                "events": {
                    "m.room.image_pack": 20,
                    "com.tungstn.emoji.repair": 20
                },
                "users": {
                    own_user_id.as_str(): 20
                }
            }
        }))
        .expect("valid power levels event");
        let local_pack: Raw<AnySyncStateEvent> = serde_json::from_value(json!({
            "type": "m.room.image_pack",
            "state_key": "local-pack",
            "event_id": "$pack-local",
            "sender": own_user_id,
            "origin_server_ts": 2,
            "content": {
                "pack": { "display_name": "Local Pack", "usage": ["emoticon"] },
                "images": {
                    "wave": { "url": "mxc://example.org/local-wave" }
                }
            }
        }))
        .expect("valid local image pack event");

        let joined_room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(joined_id)
                    .add_state_event(events.create(&own_user_id, RoomVersionId::V11))
                    .add_state_event(
                        events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    )
                    .add_state_event(power_levels)
                    .add_state_event(local_pack),
            )
            .await;

        // Mount a `/state` mock expecting EXACTLY 1 request (from `state()`, NEVER from `local_state()`).
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/.*emoticon-local-joined.*/state$",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {
                    "type": "m.room.image_pack",
                    "state_key": "remote-pack",
                    "event_id": "$pack-remote",
                    "sender": own_user_id,
                    "origin_server_ts": 3,
                    "content": {
                        "pack": { "display_name": "Remote Pack", "usage": ["emoticon"] },
                        "images": {
                            "sparkle": { "url": "mxc://example.org/remote-sparkle" }
                        }
                    }
                }
            ])))
            .expect(1)
            .mount(&server)
            .await;

        let joined_handle = RoomEmoticons::from_matrix_room("c1".into(), joined_room);
        let local = joined_handle
            .local_state()
            .await
            .expect("local_state should read synced state without HTTP");
        assert!(local.can_edit);
        assert!(local.can_repair);
        assert_eq!(local.packs.len(), 1);
        assert_eq!(local.packs[0].state_key, "local-pack");

        let remote = joined_handle
            .state()
            .await
            .expect("state() must remain remote-first");
        assert!(remote.can_edit);
        assert!(remote.can_repair);
        assert_eq!(remote.packs.len(), 1);
        assert_eq!(remote.packs[0].state_key, "remote-pack");

        // Invited and Left rooms must return `false` for can_edit/can_repair without syncing members.
        let invited_room = server
            .sync_room(
                &client,
                InvitedRoomBuilder::new(room_id!("!emoticon-invited:example.org")),
            )
            .await;
        let invited_handle = RoomEmoticons::from_matrix_room("c1".into(), invited_room);
        assert!(!events::can_edit_emoticons(&invited_handle).await);
        assert!(!can_repair_emoticons(&invited_handle).await);

        let left_room = server
            .sync_room(
                &client,
                LeftRoomBuilder::new(room_id!("!emoticon-left:example.org")),
            )
            .await;
        let left_handle = RoomEmoticons::from_matrix_room("c1".into(), left_room);
        assert!(!events::can_edit_emoticons(&left_handle).await);
        assert!(!can_repair_emoticons(&left_handle).await);
    }
}

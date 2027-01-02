use matrix_sdk::ruma::events::StateEventType;
use serde_json::{Map, Value, json};

use crate::emoticons::{
    EmoticonPackRef, EmoticonUsage, TungstnEmojiMeta,
    content::{apply_pack_content, parse_image_pack_order},
    ensure_emoticon_size,
};
use crate::error::Result;
use crate::image_upload::ImageMetadataPolicy;
use crate::room::{ROOM_IMAGE_PACK_EVENT_TYPE, ROOM_IMAGE_PACK_EVENT_TYPES};

use super::super::state::{
    get_emoticon_state, get_room_pack_content, get_room_pack_contents_for_key, next_pack_state_key,
    preferred_create_pack_event_type, resolve_winning_live_pack_from_copies,
    room_image_pack_state_events,
};
use super::{
    RoomEmoticons, delete_emoticon_metadata, send_state_event_raw, upsert_emoticon_metadata,
    upsert_emoticon_repair,
};
use support::{
    EmoticonImageInfo, delete_emoticon_content, insert_emoticon_content, new_meta,
    repair_for_upload, update_emoticon_content, upload_emoticon_media,
};

mod support;

async fn prepare_emoticon_image(
    bytes: Vec<u8>,
    mime_type: &str,
    metadata_policy: ImageMetadataPolicy,
) -> Result<crate::image_upload::PreparedMedia> {
    ensure_emoticon_size(bytes.len())?;
    let prepared =
        crate::image_upload::prepare_required_image_with_policy(bytes, mime_type, metadata_policy)
            .await?;
    ensure_emoticon_size(prepared.bytes.len())?;
    Ok(prepared)
}

pub(crate) async fn create_emoticon_pack(
    handle: &RoomEmoticons,
    name: &str,
    usage: EmoticonUsage,
    avatar: Option<(Vec<u8>, String)>,
) -> Result<()> {
    create_emoticon_pack_with_policy(handle, name, usage, avatar, ImageMetadataPolicy::Strip).await
}

pub(crate) async fn create_emoticon_pack_with_policy(
    handle: &RoomEmoticons,
    name: &str,
    usage: EmoticonUsage,
    avatar: Option<(Vec<u8>, String)>,
    metadata_policy: ImageMetadataPolicy,
) -> Result<()> {
    if let Some((bytes, _)) = avatar.as_ref() {
        ensure_emoticon_size(bytes.len())?;
    }
    let state_key = next_pack_state_key(&room_image_pack_state_events(handle).await?, name);
    let avatar_url = match avatar {
        Some((bytes, mime_type)) => {
            let prepared = prepare_emoticon_image(bytes, &mime_type, metadata_policy).await?;
            Some(upload_emoticon_media(handle, &prepared).await?)
        }
        None => None,
    };

    let event_type = preferred_create_pack_event_type(handle).await;
    let mut content = apply_pack_content(Map::new(), name, usage, avatar_url);
    content
        .entry("images".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    send_state_event_raw(handle, event_type, &state_key, Value::Object(content)).await
}

pub(crate) async fn update_emoticon_pack(
    handle: &RoomEmoticons,
    state_key: &str,
    name: &str,
    usage: EmoticonUsage,
    avatar: Option<(Vec<u8>, String)>,
) -> Result<()> {
    update_emoticon_pack_with_policy(
        handle,
        state_key,
        name,
        usage,
        avatar,
        ImageMetadataPolicy::Strip,
    )
    .await
}

pub(crate) async fn update_emoticon_pack_with_policy(
    handle: &RoomEmoticons,
    state_key: &str,
    name: &str,
    usage: EmoticonUsage,
    avatar: Option<(Vec<u8>, String)>,
    metadata_policy: ImageMetadataPolicy,
) -> Result<()> {
    if let Some((bytes, _)) = avatar.as_ref() {
        ensure_emoticon_size(bytes.len())?;
    }
    let Some(existing) = get_room_pack_content(handle, state_key).await? else {
        return Err(crate::error::CoreError::msg(
            "Emoticon pack not found".to_string(),
        ));
    };

    let avatar_url = match avatar {
        Some((bytes, mime_type)) => {
            let prepared = prepare_emoticon_image(bytes, &mime_type, metadata_policy).await?;
            Some(upload_emoticon_media(handle, &prepared).await?)
        }
        None => None,
    };

    let mut content = apply_pack_content(existing.content, name, usage, avatar_url);
    if existing.event_type == ROOM_IMAGE_PACK_EVENT_TYPE {
        content
            .entry("images".to_string())
            .or_insert_with(|| Value::Object(Map::new()));
    }

    send_state_event_raw(
        handle,
        &existing.event_type,
        state_key,
        Value::Object(content),
    )
    .await
}

pub(crate) async fn delete_emoticon_pack(handle: &RoomEmoticons, state_key: &str) -> Result<()> {
    let copies = get_room_pack_contents_for_key(handle, state_key).await?;
    let power_levels = handle.room.power_levels_or_default().await;
    let own_user_id = handle.room.own_user_id();
    let can_send = |event_type: &str| {
        power_levels.user_can_send_state(own_user_id, StateEventType::from(event_type))
    };

    let winning_live = resolve_winning_live_pack_from_copies(&copies)
        .or_else(|| copies.iter().find(|copy| !copy.content.is_empty()));

    let Some(winner) = winning_live else {
        let target_event_type = copies
            .iter()
            .map(|copy| copy.event_type.as_str())
            .find(|event_type| can_send(event_type))
            .or_else(|| {
                ROOM_IMAGE_PACK_EVENT_TYPES
                    .iter()
                    .copied()
                    .find(|event_type| can_send(event_type))
            })
            .unwrap_or(ROOM_IMAGE_PACK_EVENT_TYPE);
        return send_state_event_raw(handle, target_event_type, state_key, json!({})).await;
    };

    send_state_event_raw(handle, &winner.event_type, state_key, json!({})).await?;

    for copy in &copies {
        if copy.content.is_empty() || copy.event_type == winner.event_type {
            continue;
        }
        if !can_send(&copy.event_type) {
            continue;
        }
        if let Err(error) =
            send_state_event_raw(handle, &copy.event_type, state_key, json!({})).await
        {
            tracing::warn!(
                room_id = %handle.room_id(),
                state_key,
                event_type = %copy.event_type,
                error = %error,
                "Failed to tombstone shadowed image pack copy during pack deletion"
            );
        }
    }

    Ok(())
}

/// Normalize and sanitize a legacy image pack's JSON content into Matrix v1.19
/// `m.room.image_pack` shape before writing under the migrating moderator's sender.
///
/// Validates `pack.avatar_url` and `images[k].url` via `validated_mxc` (dropping invalid
/// avatar URLs and invalid/non-object image entries), validates `pack.order` and
/// `images[k].order` via `parse_image_pack_order`, ensures `"images"` is a JSON object,
/// strips per-image `"usage"` (disallowed in v1.19), and preserves benign metadata.
fn prepare_v119_pack_content(mut content: Map<String, Value>) -> Map<String, Value> {
    if let Some(pack_value) = content.get_mut("pack") {
        if let Some(pack) = pack_value.as_object_mut() {
            if pack.get("avatar_url").is_some_and(|value| {
                value
                    .as_str()
                    .and_then(crate::media::validated_mxc)
                    .is_none()
            }) {
                pack.remove("avatar_url");
            }
            if pack
                .get("order")
                .is_some_and(|value| parse_image_pack_order(Some(value)).is_none())
            {
                pack.remove("order");
            }
        } else {
            content.remove("pack");
        }
    }

    let raw_images = match content.remove("images") {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    let mut sanitized_images = Map::new();
    for (key, value) in raw_images {
        let Value::Object(mut image) = value else {
            continue;
        };
        let valid_url = image
            .get("url")
            .and_then(Value::as_str)
            .and_then(crate::media::validated_mxc)
            .is_some();
        if !valid_url {
            continue;
        }
        if image
            .get("order")
            .is_some_and(|value| parse_image_pack_order(Some(value)).is_none())
        {
            image.remove("order");
        }
        image.remove("usage");
        sanitized_images.insert(key, Value::Object(image));
    }
    content.insert("images".to_string(), Value::Object(sanitized_images));
    content
}

/// Upgrade a legacy room image pack (`m.image_pack` or `im.ponies.room_emotes`) at `state_key`
/// to canonical Matrix v1.19 `m.room.image_pack`.
///
/// Writes `m.room.image_pack` first so readers always observe a live pack, then best-effort
/// tombstones lower-precedence live copies when the caller has send-state permission for them.
/// Sidecars (`com.tungstn.emoji.*`) remain valid without rewriting because `EmoticonPackRef`
/// is event-type-agnostic.
pub(crate) async fn migrate_emoticon_pack(handle: &RoomEmoticons, state_key: &str) -> Result<()> {
    let copies = get_room_pack_contents_for_key(handle, state_key).await?;
    let Some(winner) = resolve_winning_live_pack_from_copies(&copies) else {
        return Err(crate::error::CoreError::InvalidInput(
            "Emoji pack not found".to_string(),
        ));
    };

    if winner.event_type == ROOM_IMAGE_PACK_EVENT_TYPE {
        return Ok(());
    }

    let power_levels = handle.room.power_levels_or_default().await;
    let own_user_id = handle.room.own_user_id();
    let can_send = |event_type: &str| {
        power_levels.user_can_send_state(own_user_id, StateEventType::from(event_type))
    };
    if !can_send(ROOM_IMAGE_PACK_EVENT_TYPE) {
        return Err(crate::error::CoreError::InvalidInput(
            "You do not have permission to upgrade this pack to m.room.image_pack".to_string(),
        ));
    }

    let migrated = prepare_v119_pack_content(winner.content.clone());
    send_state_event_raw(
        handle,
        ROOM_IMAGE_PACK_EVENT_TYPE,
        state_key,
        Value::Object(migrated),
    )
    .await?;

    for copy in &copies {
        if copy.content.is_empty() || copy.event_type == ROOM_IMAGE_PACK_EVENT_TYPE {
            continue;
        }
        if !can_send(&copy.event_type) {
            continue;
        }
        if let Err(error) =
            send_state_event_raw(handle, &copy.event_type, state_key, json!({})).await
        {
            tracing::warn!(
                room_id = %handle.room_id(),
                state_key,
                event_type = %copy.event_type,
                error = %error,
                "Failed to tombstone legacy image pack copy after v1.19 migration"
            );
        }
    }

    Ok(())
}

pub(crate) async fn create_emoticon(
    handle: &RoomEmoticons,
    state_key: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    data: Vec<u8>,
    mime_type: String,
) -> Result<()> {
    create_emoticon_with_policy(
        handle,
        state_key,
        shortcode,
        usage,
        data,
        mime_type,
        ImageMetadataPolicy::Strip,
    )
    .await
}

pub(crate) async fn create_emoticon_with_policy(
    handle: &RoomEmoticons,
    state_key: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    data: Vec<u8>,
    mime_type: String,
    metadata_policy: ImageMetadataPolicy,
) -> Result<()> {
    ensure_emoticon_size(data.len())?;
    let Some(existing) = get_room_pack_content(handle, state_key).await? else {
        return Err(crate::error::CoreError::msg(
            "Emoticon pack not found".to_string(),
        ));
    };

    let prepared = prepare_emoticon_image(data, &mime_type, metadata_policy).await?;
    let image_info = EmoticonImageInfo::from_prepared(&prepared);
    let url = upload_emoticon_media(handle, &prepared).await?;
    let (data, mime_type) = prepared.into_parts();
    send_state_event_raw(
        handle,
        &existing.event_type,
        state_key,
        Value::Object(insert_emoticon_content(
            existing.content,
            shortcode,
            usage,
            url.clone(),
            Some(&image_info),
            &existing.event_type,
        )),
    )
    .await?;

    let meta = new_meta(handle, state_key, shortcode, &data, &mime_type);
    upsert_emoticon_metadata(handle, meta.clone()).await?;
    upsert_emoticon_repair(handle, repair_for_upload(handle, &meta, url)).await
}

pub(crate) async fn update_emoticon(
    handle: &RoomEmoticons,
    state_key: &str,
    previous_shortcode: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    data: Option<(Vec<u8>, String)>,
) -> Result<()> {
    update_emoticon_with_policy(
        handle,
        state_key,
        previous_shortcode,
        shortcode,
        usage,
        data,
        ImageMetadataPolicy::Strip,
    )
    .await
}

pub(crate) async fn update_emoticon_with_policy(
    handle: &RoomEmoticons,
    state_key: &str,
    previous_shortcode: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    data: Option<(Vec<u8>, String)>,
    metadata_policy: ImageMetadataPolicy,
) -> Result<()> {
    if let Some((bytes, _)) = data.as_ref() {
        ensure_emoticon_size(bytes.len())?;
    }
    let Some(existing) = get_room_pack_content(handle, state_key).await? else {
        return Err(crate::error::CoreError::msg(
            "Emoticon pack not found".to_string(),
        ));
    };

    let state = get_emoticon_state(handle).await?;
    let previous = state
        .packs
        .iter()
        .find(|pack| pack.state_key == state_key)
        .and_then(|pack| {
            pack.emoticons
                .iter()
                .find(|emoticon| emoticon.shortcode == previous_shortcode)
        })
        .cloned();

    let prepared = match data {
        Some((bytes, mime_type)) => {
            Some(prepare_emoticon_image(bytes, &mime_type, metadata_policy).await?)
        }
        None => None,
    };
    let image_info = prepared.as_ref().map(EmoticonImageInfo::from_prepared);
    let url = match prepared.as_ref() {
        Some(prepared) => Some(upload_emoticon_media(handle, prepared).await?),
        None => None,
    };
    let data = prepared.map(crate::image_upload::PreparedMedia::into_parts);

    send_state_event_raw(
        handle,
        &existing.event_type,
        state_key,
        Value::Object(update_emoticon_content(
            existing.content,
            previous_shortcode,
            shortcode,
            usage,
            url.clone(),
            image_info.as_ref(),
            &existing.event_type,
        )?),
    )
    .await?;

    match (previous, data) {
        (Some(previous), Some((bytes, mime_type))) => {
            let meta = new_meta(handle, state_key, shortcode, &bytes, &mime_type);
            upsert_emoticon_metadata(handle, meta.clone()).await?;
            upsert_emoticon_repair(
                handle,
                repair_for_upload(handle, &meta, url.expect("uploaded url exists")),
            )
            .await?;
            if let Some(emoji_id) = previous.emoji_id {
                delete_emoticon_metadata(handle, &emoji_id).await?;
            }
        }
        (Some(previous), None) => {
            if let Some(emoji_id) = previous.emoji_id {
                upsert_emoticon_metadata(
                    handle,
                    TungstnEmojiMeta {
                        emoji_id: emoji_id.clone(),
                        pack_ref: EmoticonPackRef {
                            room_id: handle.room_id(),
                            pack_state_key: state_key.to_string(),
                            image_key: shortcode.to_string(),
                        },
                        shortcode: shortcode.to_string(),
                        sha256: previous.sha256.unwrap_or_default(),
                        mime: previous
                            .mime
                            .unwrap_or_else(|| "application/octet-stream".to_string()),
                        width: previous.width,
                        height: previous.height,
                        deleted: false,
                    },
                )
                .await?;
            }
        }
        (None, Some((bytes, mime_type))) => {
            let meta = new_meta(handle, state_key, shortcode, &bytes, &mime_type);
            upsert_emoticon_metadata(handle, meta.clone()).await?;
            upsert_emoticon_repair(
                handle,
                repair_for_upload(handle, &meta, url.expect("uploaded url exists")),
            )
            .await?;
        }
        (None, None) => {}
    }

    Ok(())
}

pub(crate) async fn delete_emoticon(
    handle: &RoomEmoticons,
    state_key: &str,
    shortcode: &str,
) -> Result<()> {
    let Some(existing) = get_room_pack_content(handle, state_key).await? else {
        return Err(crate::error::CoreError::msg(
            "Emoticon pack not found".to_string(),
        ));
    };

    let state = get_emoticon_state(handle).await?;
    let emoji_id = state
        .packs
        .iter()
        .find(|pack| pack.state_key == state_key)
        .and_then(|pack| {
            pack.emoticons
                .iter()
                .find(|emoticon| emoticon.shortcode == shortcode)
        })
        .and_then(|emoticon| emoticon.emoji_id.clone());

    send_state_event_raw(
        handle,
        &existing.event_type,
        state_key,
        Value::Object(delete_emoticon_content(existing.content, shortcode)),
    )
    .await?;

    if let Some(emoji_id) = emoji_id {
        delete_emoticon_metadata(handle, &emoji_id).await?;
    }

    Ok(())
}

#[cfg(test)]
mod migrate_tests {
    use matrix_sdk::{
        ruma::{RoomVersionId, event_id, room_id},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::{Value, json};
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::{migrate_emoticon_pack, prepare_v119_pack_content};
    use crate::room::{
        LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE, LEGACY_ROOM_EMOTES_EVENT_TYPE,
        ROOM_IMAGE_PACK_EVENT_TYPE, TUNGSTN_EMOJI_META_EVENT_TYPE, emoticons::RoomEmoticons,
    };

    async fn mock_room_state_response(server: &MatrixMockServer, events: Value) {
        Mock::given(method("GET"))
            .and(path_regex(r"/rooms/.*/state$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(events))
            .mount(server.server())
            .await;
    }

    async fn mock_put_state(server: &MatrixMockServer, event_id_str: &str) {
        Mock::given(method("PUT"))
            .and(path_regex(r"/rooms/.*/state/"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": event_id_str })),
            )
            .mount(server.server())
            .await;
    }

    fn state_event(event_type: &str, state_key: &str, ts: i64, content: Value) -> Value {
        json!({
            "type": event_type,
            "state_key": state_key,
            "event_id": format!("${event_type}_{state_key}_{ts}"),
            "sender": "@owner:example.org",
            "origin_server_ts": ts,
            "content": content,
        })
    }

    fn power_levels_event(
        own_user: &matrix_sdk::ruma::UserId,
        events: Value,
        state_default: i64,
    ) -> matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent> {
        serde_json::from_value(json!({
            "type": "m.room.power_levels",
            "state_key": "",
            "event_id": "$pl",
            "sender": own_user,
            "origin_server_ts": 1,
            "content": {
                "users": { own_user.as_str(): 50 },
                "state_default": state_default,
                "events": events,
            },
        }))
        .expect("valid power levels event")
    }

    async fn setup_handle(
        server: &MatrixMockServer,
        events_pl: Value,
        state_default: i64,
    ) -> RoomEmoticons {
        let client = server.client_builder().build().await;
        let room_id = room_id!("!migrate:example.org");
        let own_user = client.user_id().expect("own user").to_owned();
        let factory = EventFactory::new().room(room_id);
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(
                        factory
                            .create(&own_user, RoomVersionId::V11)
                            .sender(&own_user),
                    )
                    .add_state_bulk([power_levels_event(&own_user, events_pl, state_default)]),
            )
            .await;
        RoomEmoticons::from_matrix_room("client".to_owned(), room)
    }

    #[test]
    fn prepare_v119_pack_content_ensures_images_strips_item_usage_and_keeps_unknown_fields() {
        let content = json!({
            "pack": {
                "display_name": "Legacy",
                "avatar_url": "https://evil.example.org/tracker.png",
                "attribution": "artist",
                "order": "01"
            },
            "images": {
                "cat": {
                    "url": "mxc://example.org/cat",
                    "usage": ["emoticon"],
                    "order": "02",
                    "body": "cat",
                    "display_name": "Cat",
                    "info": { "mimetype": "image/png" }
                },
                "bad_order": {
                    "url": "mxc://example.org/dog",
                    "order": "bad\norder"
                },
                "bad_url": {
                    "url": "https://not-mxc.example.org/bad.png"
                },
                "missing_url": {
                    "body": "no url"
                },
                "non_object": "not an image object"
            }
        })
        .as_object()
        .expect("object")
        .clone();

        let prepared = prepare_v119_pack_content(content);
        assert_eq!(prepared["pack"]["attribution"], "artist");
        assert_eq!(prepared["pack"]["order"], "01");
        assert!(prepared["pack"].get("avatar_url").is_none());

        let images = prepared["images"].as_object().expect("images object");
        assert_eq!(images.len(), 2);
        assert_eq!(images["cat"]["url"], "mxc://example.org/cat");
        assert_eq!(images["cat"]["order"], "02");
        assert_eq!(images["cat"]["body"], "cat");
        assert_eq!(images["cat"]["display_name"], "Cat");
        assert_eq!(images["cat"]["info"], json!({ "mimetype": "image/png" }));
        assert!(images["cat"].get("usage").is_none());

        assert_eq!(images["bad_order"]["url"], "mxc://example.org/dog");
        assert!(images["bad_order"].get("order").is_none());

        assert!(!images.contains_key("bad_url"));
        assert!(!images.contains_key("missing_url"));
        assert!(!images.contains_key("non_object"));

        // Invalid pack.order and non-string/overlong pack.avatar_url are also stripped.
        let invalid_pack = json!({
            "pack": {
                "avatar_url": 42,
                "order": "🚀"
            },
            "images": {}
        })
        .as_object()
        .expect("object")
        .clone();
        let sanitized_invalid_pack = prepare_v119_pack_content(invalid_pack);
        assert!(sanitized_invalid_pack["pack"].get("avatar_url").is_none());
        assert!(sanitized_invalid_pack["pack"].get("order").is_none());

        let without_images = json!({ "pack": { "display_name": "Empty" } })
            .as_object()
            .expect("object")
            .clone();
        let prepared_empty = prepare_v119_pack_content(without_images);
        assert_eq!(prepared_empty["images"], json!({}));

        let non_object_pack = json!({
            "pack": "not an object",
            "images": {}
        })
        .as_object()
        .expect("object")
        .clone();
        let prepared_non_object_pack = prepare_v119_pack_content(non_object_pack);
        assert!(!prepared_non_object_pack.contains_key("pack"));
    }

    #[tokio::test]
    async fn migrate_upgrades_ponies_and_msc2545_writes_v119_first_and_keeps_sidecars() {
        for legacy_type in [
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
        ] {
            let server = MatrixMockServer::new().await;
            let handle = setup_handle(&server, json!({}), 50).await;

            let legacy_event = state_event(
                legacy_type,
                "cats",
                100,
                json!({
                    "pack": { "display_name": "Cats", "order": "03", "attribution": "alice" },
                    "images": {
                        "blobcat": {
                            "url": "mxc://example.org/blobcat",
                            "usage": ["emoticon"],
                            "order": "01"
                        }
                    }
                }),
            );
            let sidecar_event = state_event(
                TUNGSTN_EMOJI_META_EVENT_TYPE,
                "te_1",
                101,
                json!({
                    "emoji_id": "te_1",
                    "pack_ref": {
                        "room_id": handle.room_id(),
                        "pack_state_key": "cats",
                        "image_key": "blobcat"
                    },
                    "shortcode": "blobcat",
                    "sha256": "base64:abc",
                    "mime": "image/png",
                    "deleted": false
                }),
            );
            mock_room_state_response(&server, json!([legacy_event, sidecar_event.clone()])).await;
            mock_put_state(&server, event_id!("$ok").as_str()).await;

            // Verify EmoticonPack.event_type reflects the legacy type before migration.
            let before = handle.state().await.expect("state before migration");
            assert_eq!(before.packs.len(), 1);
            assert_eq!(before.packs[0].event_type.as_deref(), Some(legacy_type));
            assert_eq!(before.packs[0].image_pack.order.as_deref(), Some("03"));
            assert_eq!(
                before.packs[0].emoticons[0].emoji_id.as_deref(),
                Some("te_1")
            );

            migrate_emoticon_pack(&handle, "cats")
                .await
                .expect("migration should succeed");

            let puts: Vec<_> = server
                .received_requests()
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|req| req.method.as_str() == "PUT")
                .collect();
            assert_eq!(puts.len(), 2, "expected v1.19 write then legacy tombstone");
            assert!(
                puts[0]
                    .url
                    .path()
                    .ends_with(&format!("/state/{ROOM_IMAGE_PACK_EVENT_TYPE}/cats")),
                "first PUT must write m.room.image_pack, got {}",
                puts[0].url.path()
            );
            let migrated_body: Value =
                serde_json::from_slice(&puts[0].body).expect("valid migrated JSON");
            assert_eq!(migrated_body["pack"]["order"], "03");
            assert_eq!(migrated_body["pack"]["attribution"], "alice");
            assert!(migrated_body["images"].is_object());
            assert!(migrated_body["images"]["blobcat"].get("usage").is_none());
            assert_eq!(migrated_body["images"]["blobcat"]["order"], "01");

            assert!(
                puts[1]
                    .url
                    .path()
                    .ends_with(&format!("/state/{legacy_type}/cats")),
                "second PUT must tombstone legacy event type, got {}",
                puts[1].url.path()
            );
            let tombstone_body: Value =
                serde_json::from_slice(&puts[1].body).expect("valid tombstone JSON");
            assert_eq!(tombstone_body, json!({}));

            // Verify sidecar still joins seamlessly against the upgraded pack.
            let after_server = MatrixMockServer::new().await;
            let after_handle = setup_handle(&after_server, json!({}), 50).await;
            let mut sidecar_after = sidecar_event;
            sidecar_after["content"]["pack_ref"]["room_id"] = json!(after_handle.room_id());
            mock_room_state_response(
                &after_server,
                json!([
                    state_event(ROOM_IMAGE_PACK_EVENT_TYPE, "cats", 200, migrated_body),
                    tombstone_body
                        .is_object()
                        .then(|| state_event(legacy_type, "cats", 201, json!({})))
                        .expect("tombstone"),
                    sidecar_after,
                ]),
            )
            .await;
            let after = after_handle.state().await.expect("state after migration");
            assert_eq!(after.packs.len(), 1);
            assert_eq!(
                after.packs[0].event_type.as_deref(),
                Some(ROOM_IMAGE_PACK_EVENT_TYPE)
            );
            assert_eq!(
                after.packs[0].emoticons[0].emoji_id.as_deref(),
                Some("te_1")
            );
            assert!(!after.packs[0].emoticons[0].missing_sidecar);
        }
    }

    #[tokio::test]
    async fn migrate_is_idempotent_for_v119_and_fails_cleanly_when_missing_or_unauthorized() {
        // 1. Idempotent when already m.room.image_pack.
        let server = MatrixMockServer::new().await;
        let handle = setup_handle(&server, json!({}), 50).await;
        mock_room_state_response(
            &server,
            json!([state_event(
                ROOM_IMAGE_PACK_EVENT_TYPE,
                "canonical",
                100,
                json!({ "pack": { "display_name": "Canonical" }, "images": {} })
            )]),
        )
        .await;
        migrate_emoticon_pack(&handle, "canonical")
            .await
            .expect("already canonical migration is a no-op");
        let puts = server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|req| req.method.as_str() == "PUT")
            .count();
        assert_eq!(puts, 0);

        // 2. Missing pack returns InvalidInput.
        let err = migrate_emoticon_pack(&handle, "does-not-exist")
            .await
            .expect_err("missing pack must fail");
        assert!(matches!(err, crate::error::CoreError::InvalidInput(_)));

        // 3. Lacking power level for m.room.image_pack fails without writing.
        let unauth_server = MatrixMockServer::new().await;
        let unauth_handle = setup_handle(
            &unauth_server,
            json!({
                ROOM_IMAGE_PACK_EVENT_TYPE: 100,
                LEGACY_ROOM_EMOTES_EVENT_TYPE: 50,
            }),
            50,
        )
        .await;
        mock_room_state_response(
            &unauth_server,
            json!([state_event(
                LEGACY_ROOM_EMOTES_EVENT_TYPE,
                "legacy",
                100,
                json!({ "pack": { "display_name": "Legacy" }, "images": {} })
            )]),
        )
        .await;
        let err = migrate_emoticon_pack(&unauth_handle, "legacy")
            .await
            .expect_err("unauthorized migration must fail");
        assert!(matches!(err, crate::error::CoreError::InvalidInput(_)));
        let unauth_puts = unauth_server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|req| req.method.as_str() == "PUT")
            .count();
        assert_eq!(unauth_puts, 0);
    }
}

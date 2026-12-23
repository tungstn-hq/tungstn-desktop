use serde_json::{Map, Value, json};

use crate::emoticons::{
    EmoticonPackRef, EmoticonUsage, TungstnEmojiMeta, content::apply_pack_content,
    ensure_emoticon_size,
};
use crate::error::Result;
use crate::image_upload::ImageMetadataPolicy;
use crate::room::ROOM_IMAGE_PACK_EVENT_TYPE;

use super::super::state::{
    get_emoticon_state, get_room_pack_content, next_pack_state_key, room_image_pack_state_events,
};
use super::{
    RoomEmoticons, delete_emoticon_metadata, send_state_event_raw, upsert_emoticon_metadata,
    upsert_emoticon_repair,
};
use support::{
    delete_emoticon_content, insert_emoticon_content, new_meta, repair_for_upload,
    update_emoticon_content, upload_emoticon_media,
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

pub async fn create_emoticon_pack(
    handle: &RoomEmoticons,
    name: &str,
    usage: EmoticonUsage,
    avatar: Option<(Vec<u8>, String)>,
) -> Result<()> {
    create_emoticon_pack_with_policy(handle, name, usage, avatar, ImageMetadataPolicy::Strip).await
}

pub async fn create_emoticon_pack_with_policy(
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

    let content = apply_pack_content(Map::new(), name, usage, avatar_url);
    send_state_event_raw(
        handle,
        ROOM_IMAGE_PACK_EVENT_TYPE,
        &state_key,
        Value::Object(content),
    )
    .await
}

pub async fn update_emoticon_pack(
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

pub async fn update_emoticon_pack_with_policy(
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

    send_state_event_raw(
        handle,
        &existing.event_type,
        state_key,
        Value::Object(apply_pack_content(
            existing.content,
            name,
            usage,
            avatar_url,
        )),
    )
    .await
}

pub async fn delete_emoticon_pack(handle: &RoomEmoticons, state_key: &str) -> Result<()> {
    let event_type = get_room_pack_content(handle, state_key)
        .await?
        .map(|existing| existing.event_type)
        .unwrap_or_else(|| ROOM_IMAGE_PACK_EVENT_TYPE.to_string());

    send_state_event_raw(handle, &event_type, state_key, json!({})).await
}

pub async fn create_emoticon(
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

pub async fn create_emoticon_with_policy(
    handle: &RoomEmoticons,
    state_key: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    data: Vec<u8>,
    mime_type: String,
    metadata_policy: ImageMetadataPolicy,
) -> Result<()> {
    ensure_emoticon_size(data.len())?;
    let event_type = get_room_pack_content(handle, state_key)
        .await?
        .map(|existing| existing.event_type)
        .unwrap_or_else(|| ROOM_IMAGE_PACK_EVENT_TYPE.to_string());
    let content = get_room_pack_content(handle, state_key)
        .await?
        .map(|existing| existing.content)
        .ok_or_else(|| anyhow::anyhow!("Emoticon pack not found"))?;

    let prepared = prepare_emoticon_image(data, &mime_type, metadata_policy).await?;
    let url = upload_emoticon_media(handle, &prepared).await?;
    let (data, mime_type) = prepared.into_parts();
    send_state_event_raw(
        handle,
        &event_type,
        state_key,
        Value::Object(insert_emoticon_content(
            content,
            shortcode,
            usage,
            url.clone(),
            &event_type,
        )),
    )
    .await?;

    let meta = new_meta(handle, state_key, shortcode, &data, &mime_type);
    upsert_emoticon_metadata(handle, meta.clone()).await?;
    upsert_emoticon_repair(handle, repair_for_upload(handle, &meta, url)).await
}

pub async fn update_emoticon(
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

pub async fn update_emoticon_with_policy(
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

pub async fn delete_emoticon(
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

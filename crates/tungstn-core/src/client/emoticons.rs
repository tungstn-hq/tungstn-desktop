use crate::client::ClientSession;
use crate::error::{CoreError, Result};
use crate::room::emoticons::parse_repair;
use matrix_sdk::ruma::{
    OwnedRoomId,
    api::client::config::set_global_account_data,
    events::{AnyGlobalAccountDataEventContent, GlobalAccountDataEventType},
    serde::Raw,
};
use mime::Mime;
use serde_json::{Map, Value, json};
use std::sync::Arc;

use crate::{
    client::{AccountEmoticonState, ClientManager, GlobalEmoticonPack},
    emoji_cache::{
        EmojiCacheStats, MAX_ROOM_BLOBS, RoomEmojiCache, fetch_emoticon_media, sha256_to_hex,
    },
    emoji_healing::EmojiHealingRecord,
    emoticons::{
        AccountImagePackRoomRef, EmojiRepairRunResult, Emoticon, EmoticonPack, EmoticonPackRef,
        EmoticonUsage, ImagePack, ImagePackImage, TungstnEmojiMeta, TungstnEmojiRepair, best_url,
        content::{apply_pack_content, object_field, usage_from_content, usage_to_value},
        ensure_emoticon_size, verify_sha256,
    },
    image_upload::ImageMetadataPolicy,
    room::{
        LEGACY_ROOM_EMOTES_EVENT_TYPE, ROOM_IMAGE_PACK_EVENT_TYPE, RoomHandle,
        TUNGSTN_EMOJI_META_EVENT_TYPE, TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
        state_event::{raw_state_content, state_content_objects_for_type},
    },
};

const USER_EMOTES_EVENT_TYPE: &str = "im.ponies.user_emotes";
const LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE: &str = "im.ponies.emote_rooms";
const IMAGE_PACK_ROOMS_EVENT_TYPE: &str = "m.image_pack.rooms";
const REPAIR_WORKER_PUBLISH_SUPPRESSION_MS: i64 = 30 * 60 * 1000;
const REPAIR_WORKER_FAILURE_BACKOFF_MS: i64 = 5 * 60 * 1000;
const MAX_REPAIRS_PER_PASS: usize = 16;

fn emote_pack_from_state_key(
    room_id: Option<&str>,
    state_key: String,
    content: &Map<String, Value>,
    meta: &[TungstnEmojiMeta],
    repairs: &[TungstnEmojiRepair],
) -> Option<EmoticonPack> {
    if content.is_empty() {
        return None;
    }

    let pack = content.get("pack").and_then(Value::as_object);
    let name = pack
        .and_then(|pack| pack.get("display_name"))
        .and_then(Value::as_str)
        .unwrap_or(&state_key)
        .to_string();
    let avatar_url = pack
        .and_then(|pack| pack.get("avatar_url"))
        .and_then(Value::as_str)
        .and_then(crate::media::validated_mxc)
        .map(ToString::to_string);
    let usage = usage_from_content(pack.and_then(|pack| pack.get("usage")), EmoticonUsage::All);

    let images = content
        .get("images")
        .and_then(Value::as_object)
        .map(|images| {
            images
                .iter()
                .filter_map(|(key, value)| {
                    let image = value.as_object()?;
                    let url = crate::media::validated_mxc(image.get("url")?.as_str()?)?.to_owned();
                    Some(ImagePackImage {
                        key: key.clone(),
                        url,
                        display_name: image
                            .get("display_name")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                        body: image
                            .get("body")
                            .and_then(Value::as_str)
                            .map(ToString::to_string),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let image_pack = ImagePack {
        id: state_key.clone(),
        state_key: state_key.clone(),
        display_name: Some(name.clone()),
        avatar_url: avatar_url.clone(),
        usage,
        images: images.clone(),
    };

    let emoticons = images
        .into_iter()
        .map(|image| {
            let joined_meta = room_id.and_then(|room_id| {
                meta.iter().find(|meta| {
                    !meta.deleted
                        && meta.pack_ref.room_id == room_id
                        && meta.pack_ref.pack_state_key == state_key
                        && meta.pack_ref.image_key == image.key
                })
            });
            let repair = joined_meta.and_then(|meta| {
                repairs
                    .iter()
                    .find(|repair| repair.emoji_id == meta.emoji_id)
            });

            Emoticon {
                shortcode: image.key.clone(),
                url: repair
                    .map(|repair| repair.mxc_url.clone())
                    .unwrap_or_else(|| image.url.clone()),
                display_name: image.display_name.clone(),
                body: image.body.clone(),
                usage,
                image: image.clone(),
                emoji_id: joined_meta.map(|meta| meta.emoji_id.clone()),
                pack_ref: room_id.map(|room_id| EmoticonPackRef {
                    room_id: room_id.to_string(),
                    pack_state_key: state_key.clone(),
                    image_key: image.key.clone(),
                }),
                sha256: joined_meta.map(|meta| meta.sha256.clone()),
                mime: joined_meta.map(|meta| meta.mime.clone()),
                width: joined_meta.and_then(|meta| meta.width),
                height: joined_meta.and_then(|meta| meta.height),
                repair_url: repair.map(|repair| repair.mxc_url.clone()),
                repair_mirrors: repair
                    .map(|repair| repair.mirrors.clone())
                    .unwrap_or_default(),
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
                missing_sidecar: room_id.is_some() && joined_meta.is_none(),
            }
        })
        .collect();

    Some(EmoticonPack {
        id: state_key.clone(),
        state_key,
        name,
        avatar_url,
        usage,
        emoticons,
        image_pack,
    })
}

fn insert_emoticon_content(
    mut content: Map<String, Value>,
    shortcode: &str,
    usage: EmoticonUsage,
    url: String,
) -> Map<String, Value> {
    let mut images = object_field(&mut content, "images");
    let mut emote = Map::new();
    emote.insert(
        "display_name".to_string(),
        Value::String(shortcode.trim().to_string()),
    );
    emote.insert("url".to_string(), Value::String(url));
    if let Some(usage) = usage_to_value(usage, true) {
        emote.insert("usage".to_string(), usage);
    }

    images.insert(shortcode.trim().to_string(), Value::Object(emote));
    content.insert("images".to_string(), Value::Object(images));
    content
}

fn update_emoticon_content(
    mut content: Map<String, Value>,
    previous_shortcode: &str,
    shortcode: &str,
    usage: EmoticonUsage,
    url: Option<String>,
) -> Result<Map<String, Value>> {
    let mut images = object_field(&mut content, "images");
    let Some(existing) = images.remove(previous_shortcode) else {
        return Err(crate::error::CoreError::msg(
            "Emoticon not found".to_string(),
        ));
    };

    let mut emote = existing.as_object().cloned().unwrap_or_default();
    emote.insert(
        "display_name".to_string(),
        Value::String(shortcode.trim().to_string()),
    );
    if let Some(usage) = usage_to_value(usage, true) {
        emote.insert("usage".to_string(), usage);
    } else {
        emote.remove("usage");
    }
    if let Some(url) = url {
        emote.insert("url".to_string(), Value::String(url));
    }

    images.insert(shortcode.trim().to_string(), Value::Object(emote));
    content.insert("images".to_string(), Value::Object(images));
    Ok(content)
}

fn delete_emoticon_content(mut content: Map<String, Value>, shortcode: &str) -> Map<String, Value> {
    let mut images = object_field(&mut content, "images");
    images.remove(shortcode);
    content.insert("images".to_string(), Value::Object(images));
    content
}

fn account_data_event_type(name: &str) -> GlobalAccountDataEventType {
    GlobalAccountDataEventType::from(name.to_owned())
}

fn parse_map(value: Option<Value>) -> Map<String, Value> {
    value
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn next_pack_state_key(content: &Map<String, Value>, name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "Pack".to_string();
    }

    let mut candidate = trimmed.to_string();
    let mut suffix = 2;
    while content.contains_key(&candidate) {
        candidate = format!("{trimmed} {suffix}");
        suffix += 1;
    }
    candidate
}

async fn fetch_account_data_content(
    manager: &ClientManager,
    client_id: &str,
    event_type: &str,
) -> Result<Map<String, Value>> {
    let session = manager.resolve_session(Some(client_id))?;
    let raw = session
        .client
        .account()
        .fetch_account_data(account_data_event_type(event_type))
        .await?;

    Ok(parse_map(
        raw.map(|content| content.deserialize_as::<Value>())
            .transpose()?,
    ))
}

async fn set_account_data_content(
    manager: &ClientManager,
    client_id: &str,
    event_type: &str,
    content: Map<String, Value>,
) -> Result<set_global_account_data::v3::Response> {
    let session = manager.resolve_session(Some(client_id))?;
    session
        .client
        .account()
        .set_account_data_raw(
            account_data_event_type(event_type),
            Raw::<AnyGlobalAccountDataEventContent>::from_json_string(serde_json::to_string(
                &Value::Object(content),
            )?)?
            .cast_unchecked(),
        )
        .await
        .map_err(Into::into)
}

async fn upload_media(
    manager: &ClientManager,
    client_id: &str,
    data: Vec<u8>,
    mime_type: &str,
    expected_hash: Option<&str>,
    metadata_policy: ImageMetadataPolicy,
) -> Result<String> {
    ensure_emoticon_size(data.len())?;
    let session = manager.resolve_session(Some(client_id))?;
    upload_image_with_client(
        &session.client,
        data,
        mime_type,
        expected_hash,
        metadata_policy,
    )
    .await
}

async fn upload_image_with_client(
    client: &matrix_sdk::Client,
    data: Vec<u8>,
    mime_type: &str,
    expected_hash: Option<&str>,
    metadata_policy: ImageMetadataPolicy,
) -> Result<String> {
    ensure_emoticon_size(data.len())?;
    let (data, mime_type) =
        crate::image_upload::prepare_required_image_with_policy(data, mime_type, metadata_policy)
            .await?
            .into_parts();
    ensure_emoticon_size(data.len())?;
    if expected_hash.is_some_and(|hash| !verify_sha256(&data, hash)) {
        return Err(crate::image_upload::PreparationError::Unsupported.into());
    }
    let mime: Mime = mime_type.parse()?;
    let response = client.media().upload(&mime, data, None).await?;
    Ok(response.content_uri.to_string())
}

fn owned_packs_from_content(content: &Map<String, Value>) -> Vec<EmoticonPack> {
    content
        .iter()
        .filter_map(|(state_key, value)| {
            value.as_object().and_then(|content| {
                emote_pack_from_state_key(None, state_key.clone(), content, &[], &[])
            })
        })
        .collect()
}

fn parse_meta(content: &Map<String, Value>, state_key: &str) -> Option<TungstnEmojiMeta> {
    let pack_ref = content.get("pack_ref")?.as_object()?;
    Some(TungstnEmojiMeta {
        emoji_id: content
            .get("emoji_id")
            .and_then(Value::as_str)
            .unwrap_or(state_key)
            .to_string(),
        pack_ref: EmoticonPackRef {
            room_id: pack_ref.get("room_id")?.as_str()?.to_string(),
            pack_state_key: pack_ref.get("pack_state_key")?.as_str()?.to_string(),
            image_key: pack_ref
                .get("image_key")
                .or_else(|| pack_ref.get("shortcode"))?
                .as_str()?
                .to_string(),
        },
        shortcode: content
            .get("shortcode")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        sha256: content.get("sha256")?.as_str()?.to_string(),
        mime: content.get("mime")?.as_str()?.to_string(),
        width: content
            .get("width")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok()),
        height: content
            .get("height")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok()),
        deleted: content
            .get("deleted")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

fn parse_room_references(content: &Map<String, Value>) -> Vec<AccountImagePackRoomRef> {
    content
        .get("rooms")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|rooms| {
            rooms.iter().flat_map(|(room_id, pack_refs)| {
                pack_refs
                    .as_object()
                    .into_iter()
                    .flat_map(move |pack_refs| {
                        pack_refs
                            .keys()
                            .map(move |state_key| AccountImagePackRoomRef {
                                room_id: room_id.clone(),
                                pack_state_key: state_key.clone(),
                            })
                    })
            })
        })
        .collect()
}

async fn fetch_room_state_object(
    room: &matrix_sdk::room::Room,
    event_type: &str,
    state_key: &str,
) -> Result<Option<Map<String, Value>>> {
    let event = room
        .get_state_event(
            matrix_sdk::ruma::events::StateEventType::from(event_type),
            state_key,
        )
        .await?;

    Ok(event
        .and_then(raw_state_content)
        .and_then(|value| value.as_object().cloned()))
}

/// Enumerate emoji that need to be downloaded and cached.
///
/// Given a resolved set of packs and a reference to the local emoji cache,
/// returns a deduplicated list of `(url, sha256)` pairs for every emoticon that:
///
/// - carries a Tungstn sidecar `sha256` (i.e. its identity is known), and
/// - is not already stored in `emoji_cache`.
///
/// Deduplication is by sha256: if two emoticons share the same content hash,
/// only one download is needed regardless of how many packs reference it.
/// The URL chosen is whatever [`best_url`] returns for the first occurrence.
fn collect_uncached_emoji<'a>(
    packs: &'a [EmoticonPack],
    emoji_cache: &RoomEmojiCache,
) -> Vec<(&'a str, &'a str)> {
    let mut seen = std::collections::HashSet::new();
    let mut pending = Vec::new();

    for pack in packs {
        for emoticon in &pack.emoticons {
            let Some(ref sha256) = emoticon.sha256 else {
                continue;
            };
            if sha256_to_hex(sha256).is_none() || emoji_cache.has(sha256) {
                continue;
            }
            // Insert returns false if the value was already present.
            if let Some(url) = crate::media::validated_mxc(best_url(emoticon))
                && seen.insert(sha256.as_str())
            {
                pending.push((url, sha256.as_str()));
                if pending.len() == MAX_ROOM_BLOBS {
                    return pending;
                }
            }
        }
    }

    pending
}

impl ClientManager {
    pub async fn get_account_emoticon_state(
        &self,
        client_id: &str,
    ) -> Result<AccountEmoticonState> {
        let session = self.resolve_session(Some(client_id))?;
        let owned_content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        let owned_packs = owned_packs_from_content(&owned_content);
        let owned_image_packs = owned_packs
            .iter()
            .map(|pack| pack.image_pack.clone())
            .collect();

        let image_pack_rooms_content =
            match fetch_account_data_content(self, client_id, IMAGE_PACK_ROOMS_EVENT_TYPE).await {
                Ok(content) => content,
                Err(_) => {
                    fetch_account_data_content(
                        self,
                        client_id,
                        LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE,
                    )
                    .await?
                }
            };
        let room_references = parse_room_references(&image_pack_rooms_content);

        let mut global_packs = Vec::new();
        let mut emoji_meta = Vec::new();
        let mut emoji_repairs = Vec::new();

        for reference in &room_references {
            let Ok(room_id_owned) = OwnedRoomId::try_from(reference.room_id.clone()) else {
                continue;
            };
            let Some(room) = session.client.get_room(&room_id_owned) else {
                continue;
            };

            let content = match fetch_room_state_object(
                &room,
                ROOM_IMAGE_PACK_EVENT_TYPE,
                &reference.pack_state_key,
            )
            .await?
            {
                Some(content) => Some(content),
                None => {
                    fetch_room_state_object(
                        &room,
                        LEGACY_ROOM_EMOTES_EVENT_TYPE,
                        &reference.pack_state_key,
                    )
                    .await?
                }
            };

            let Some(content) = content else {
                continue;
            };

            let room_meta = state_content_objects_for_type(&room, TUNGSTN_EMOJI_META_EVENT_TYPE)
                .await?
                .into_iter()
                .filter_map(|(state_key, content)| parse_meta(&content, &state_key))
                .collect::<Vec<_>>();
            let room_repairs =
                state_content_objects_for_type(&room, TUNGSTN_EMOJI_REPAIR_EVENT_TYPE)
                    .await?
                    .into_iter()
                    .filter_map(|(state_key, content)| parse_repair(&content, &state_key))
                    .collect::<Vec<_>>();

            emoji_meta.extend(room_meta.iter().cloned());
            emoji_repairs.extend(room_repairs.iter().cloned());

            let Some(pack) = emote_pack_from_state_key(
                Some(&reference.room_id),
                reference.pack_state_key.clone(),
                &content,
                &room_meta,
                &room_repairs,
            ) else {
                continue;
            };

            global_packs.push(GlobalEmoticonPack {
                room_id: reference.room_id.clone(),
                room_name: room.cached_display_name().map(|name| name.to_string()),
                pack_state_key: reference.pack_state_key.clone(),
                pack,
            });
        }

        Ok(AccountEmoticonState {
            can_create_pack: owned_packs.is_empty(),
            owned_packs,
            global_packs,
            owned_image_packs,
            room_references,
            emoji_meta,
            emoji_repairs,
        })
    }

    pub async fn create_account_emoticon_pack(
        &self,
        client_id: &str,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        self.create_account_emoticon_pack_with_policy(
            client_id,
            name,
            usage,
            avatar,
            ImageMetadataPolicy::Strip,
        )
        .await
    }

    pub async fn create_account_emoticon_pack_with_policy(
        &self,
        client_id: &str,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
        metadata_policy: ImageMetadataPolicy,
    ) -> Result<()> {
        if let Some((bytes, _)) = avatar.as_ref() {
            ensure_emoticon_size(bytes.len())?;
        }
        let mut content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        let state_key = next_pack_state_key(&content, name);
        let avatar_url = match avatar {
            Some((bytes, mime_type)) => {
                Some(upload_media(self, client_id, bytes, &mime_type, None, metadata_policy).await?)
            }
            None => None,
        };

        content.insert(
            state_key,
            Value::Object(apply_pack_content(Map::new(), name, usage, avatar_url)),
        );
        set_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE, content).await?;
        Ok(())
    }

    pub async fn update_account_emoticon_pack(
        &self,
        client_id: &str,
        state_key: &str,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        self.update_account_emoticon_pack_with_policy(
            client_id,
            state_key,
            name,
            usage,
            avatar,
            ImageMetadataPolicy::Strip,
        )
        .await
    }

    pub async fn update_account_emoticon_pack_with_policy(
        &self,
        client_id: &str,
        state_key: &str,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
        metadata_policy: ImageMetadataPolicy,
    ) -> Result<()> {
        if let Some((bytes, _)) = avatar.as_ref() {
            ensure_emoticon_size(bytes.len())?;
        }
        let mut content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        let Some(existing) = content
            .remove(state_key)
            .and_then(|value| value.as_object().cloned())
        else {
            return Err(crate::error::CoreError::msg(
                "Emoticon pack not found".to_string(),
            ));
        };

        let avatar_url = match avatar {
            Some((bytes, mime_type)) => {
                Some(upload_media(self, client_id, bytes, &mime_type, None, metadata_policy).await?)
            }
            None => None,
        };

        content.insert(
            state_key.to_string(),
            Value::Object(apply_pack_content(existing, name, usage, avatar_url)),
        );
        set_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE, content).await?;
        Ok(())
    }

    pub async fn delete_account_emoticon_pack(
        &self,
        client_id: &str,
        state_key: &str,
    ) -> Result<()> {
        let mut content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        content.remove(state_key);
        set_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE, content).await?;
        Ok(())
    }

    pub async fn create_account_emoticon(
        &self,
        client_id: &str,
        state_key: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Vec<u8>,
        mime_type: String,
    ) -> Result<()> {
        self.create_account_emoticon_with_policy(
            client_id,
            state_key,
            shortcode,
            usage,
            data,
            mime_type,
            ImageMetadataPolicy::Strip,
        )
        .await
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "Mirrors create_account_emoticon with an explicit image metadata policy"
    )]
    pub async fn create_account_emoticon_with_policy(
        &self,
        client_id: &str,
        state_key: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Vec<u8>,
        mime_type: String,
        metadata_policy: ImageMetadataPolicy,
    ) -> Result<()> {
        ensure_emoticon_size(data.len())?;
        let mut content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        let Some(existing) = content
            .remove(state_key)
            .and_then(|value| value.as_object().cloned())
        else {
            return Err(crate::error::CoreError::msg(
                "Emoticon pack not found".to_string(),
            ));
        };
        let url = upload_media(self, client_id, data, &mime_type, None, metadata_policy).await?;
        content.insert(
            state_key.to_string(),
            Value::Object(insert_emoticon_content(existing, shortcode, usage, url)),
        );
        set_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE, content).await?;
        Ok(())
    }

    pub async fn update_account_emoticon(
        &self,
        client_id: &str,
        state_key: &str,
        previous_shortcode: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        self.update_account_emoticon_with_policy(
            client_id,
            state_key,
            previous_shortcode,
            shortcode,
            usage,
            data,
            ImageMetadataPolicy::Strip,
        )
        .await
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "Mirrors update_account_emoticon with an explicit image metadata policy"
    )]
    pub async fn update_account_emoticon_with_policy(
        &self,
        client_id: &str,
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
        let mut content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        let Some(existing) = content
            .remove(state_key)
            .and_then(|value| value.as_object().cloned())
        else {
            return Err(crate::error::CoreError::msg(
                "Emoticon pack not found".to_string(),
            ));
        };

        let url = match data {
            Some((bytes, mime_type)) => {
                Some(upload_media(self, client_id, bytes, &mime_type, None, metadata_policy).await?)
            }
            None => None,
        };
        let next_content =
            update_emoticon_content(existing, previous_shortcode, shortcode, usage, url)?;
        content.insert(state_key.to_string(), Value::Object(next_content));
        set_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE, content).await?;
        Ok(())
    }

    pub async fn delete_account_emoticon(
        &self,
        client_id: &str,
        state_key: &str,
        shortcode: &str,
    ) -> Result<()> {
        let mut content =
            fetch_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE).await?;
        let Some(existing) = content
            .remove(state_key)
            .and_then(|value| value.as_object().cloned())
        else {
            return Err(crate::error::CoreError::msg(
                "Emoticon pack not found".to_string(),
            ));
        };

        content.insert(
            state_key.to_string(),
            Value::Object(delete_emoticon_content(existing, shortcode)),
        );
        set_account_data_content(self, client_id, USER_EMOTES_EVENT_TYPE, content).await?;
        Ok(())
    }

    pub async fn add_global_emoticon_pack(
        &self,
        client_id: &str,
        room_id: &str,
        state_key: &str,
    ) -> Result<()> {
        let mut content = fetch_account_data_content(self, client_id, IMAGE_PACK_ROOMS_EVENT_TYPE)
            .await
            .unwrap_or_default();
        let mut rooms = object_field(&mut content, "rooms");
        let mut pack_refs = rooms
            .remove(room_id)
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        pack_refs.insert(state_key.to_string(), json!({}));
        rooms.insert(room_id.to_string(), Value::Object(pack_refs));
        content.insert("rooms".to_string(), Value::Object(rooms));
        set_account_data_content(self, client_id, IMAGE_PACK_ROOMS_EVENT_TYPE, content).await?;
        Ok(())
    }

    fn emoji_store_path(&self, session: &ClientSession) -> Result<std::path::PathBuf> {
        crate::auth::session_store_path(&self.data_dir, &session.id, session.store_id.as_ref())
    }

    pub fn room_emoji_cache(&self, client_id: &str, room_id: &str) -> Result<RoomEmojiCache> {
        let session = self.resolve_session(Some(client_id))?;
        Ok(RoomEmojiCache::new(
            &self.emoji_store_path(&session)?,
            room_id,
        ))
    }

    pub fn cached_room_emoji(
        &self,
        client_id: &str,
        room_id: &str,
        sha256: &str,
    ) -> Result<Option<Vec<u8>>> {
        let session = self.resolve_session(Some(client_id))?;
        let id = OwnedRoomId::try_from(room_id)?;
        if session.visible_non_space_room(&id).is_none() {
            return Ok(None);
        }
        RoomEmojiCache::new(&self.emoji_store_path(&session)?, room_id).get_bytes(sha256)
    }

    /// Aggregate diagnostics across signed-in accounts, without sharing cache entries.
    pub fn get_emoji_cache_stats(&self) -> EmojiCacheStats {
        let mut total = EmojiCacheStats {
            cached_count: 0,
            total_size_bytes: 0,
        };
        for runtime in self.runtimes.read().values() {
            if let Ok(stats) = self
                .emoji_store_path(&runtime.session())
                .and_then(|path| crate::emoji_cache::account_stats(&path))
            {
                total.cached_count = total.cached_count.saturating_add(stats.cached_count);
                total.total_size_bytes = total
                    .total_size_bytes
                    .saturating_add(stats.total_size_bytes);
            }
        }
        total
    }

    /// Download and cache every emoji in the given room's effective pack set
    /// that has a Tungstn sidecar with a known sha256 and is not already cached.
    ///
    /// Returns the count of newly cached blobs.  Emoji that fail to download or
    /// whose bytes do not match the declared hash are silently skipped so that
    /// a single bad entry does not abort the whole enumeration.
    pub async fn eagerly_cache_room_emoji(&self, client_id: &str, room_id: &str) -> Result<u32> {
        let session = self.resolve_session(Some(client_id))?;
        let room_id_owned = OwnedRoomId::try_from(room_id.to_string())?;
        let Some(room) = session.visible_non_space_room(&room_id_owned) else {
            return Err(crate::error::CoreError::msg(format!(
                "Room not found: {room_id}"
            )));
        };

        let cache = RoomEmojiCache::new(&self.emoji_store_path(&session)?, room_id);
        let slots = cache.available_slots()?;
        if slots == 0 {
            return Ok(0);
        }
        let handle = RoomHandle::from_matrix_room(client_id, room);
        let emoticon_state = handle.emoticons().state().await?;
        let pending = collect_uncached_emoji(&emoticon_state.packs, &cache);
        let mut cached_count = 0;
        for (url, sha256) in pending.into_iter().take(slots) {
            let (bytes, _) = match fetch_emoticon_media(&session.client, url).await {
                Ok(image) => image,
                Err(error) => {
                    tracing::debug!(url, %error, "Skipping unavailable emoji");
                    continue;
                }
            };
            // Retiring a generation and writing its files share this lock. A late
            // download must never recreate a store that has already been erased.
            let _transition = self.session_transitions.lock(client_id).await;
            if !self
                .get_client(client_id)
                .is_some_and(|current| Arc::ptr_eq(&current, &session))
            {
                break;
            }
            match cache.put(sha256, &bytes) {
                Ok(written) => cached_count += u32::from(written),
                Err(error) => tracing::debug!(url, %error, "Skipping invalid or over-quota emoji"),
            }
        }
        Ok(cached_count)
    }

    pub async fn run_emoji_repair_worker(
        &self,
        client_id: Option<&str>,
        emoji_healing: &crate::emoji_healing::EmojiHealingStore,
    ) -> Result<EmojiRepairRunResult> {
        let client_ids = match client_id {
            Some(client_id) => vec![client_id.to_string()],
            None => self.client_ids(),
        };

        let mut total = EmojiRepairRunResult::default();
        let mut remaining = MAX_REPAIRS_PER_PASS;
        for client_id in client_ids {
            if remaining == 0 {
                break;
            }
            let next = self
                .run_client_emoji_repair_worker(&client_id, emoji_healing, &mut remaining)
                .await?;
            merge_repair_run_result(&mut total, next);
        }
        Ok(total)
    }

    async fn run_client_emoji_repair_worker(
        &self,
        client_id: &str,
        emoji_healing: &crate::emoji_healing::EmojiHealingStore,
        remaining: &mut usize,
    ) -> Result<EmojiRepairRunResult> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let store_path = self.emoji_store_path(&session)?;
        let Ok(_worker) = runtime.emoji_repair_lock.try_lock() else {
            return Ok(EmojiRepairRunResult::default());
        };
        let joined_rooms = session
            .client
            .joined_rooms()
            .into_iter()
            .filter(|room| !room.is_space() && !session.is_hidden_vault_room(room.room_id()))
            .collect::<Vec<_>>();

        let mut total = EmojiRepairRunResult::default();
        for room in joined_rooms {
            if *remaining == 0 {
                break;
            }
            let cache = RoomEmojiCache::new(&store_path, room.room_id().as_str());
            let work = self.run_room_emoji_repair_worker(
                client_id,
                RoomHandle::from_matrix_room(client_id, room),
                &cache,
                emoji_healing,
                remaining,
            );
            let next = tokio::select! {
                biased;
                () = runtime.retired.cancelled() => break,
                result = work => result?,
            };
            merge_repair_run_result(&mut total, next);
        }

        Ok(total)
    }

    async fn run_room_emoji_repair_worker(
        &self,
        client_id: &str,
        handle: RoomHandle,
        emoji_cache: &RoomEmojiCache,
        emoji_healing: &crate::emoji_healing::EmojiHealingStore,
        remaining: &mut usize,
    ) -> Result<EmojiRepairRunResult> {
        let emoticons = handle.emoticons();
        let state = emoticons.state().await?;
        let mut result = EmojiRepairRunResult::default();
        let own_user_id = handle.own_user_id();

        if !state.can_repair {
            result.skipped_count = state.repair_requests.len() as u32;
            return Ok(result);
        }

        let room_id = handle.room_id();
        for request in state.repair_requests {
            if *remaining == 0 {
                break;
            }
            let healing = emoji_healing.get(client_id, &handle.room_id(), &request.emoji_id);
            if should_skip_repair_attempt(healing.as_ref(), &own_user_id) {
                result.skipped_count = result.skipped_count.saturating_add(1);
                continue;
            }

            let Some(meta) = matching_repair_meta(&state.emoji_meta, &room_id, &request) else {
                result.skipped_count = result.skipped_count.saturating_add(1);
                continue;
            };
            let Some(bytes) = emoji_cache.get_bytes(&request.sha256)? else {
                result.skipped_count = result.skipped_count.saturating_add(1);
                continue;
            };
            *remaining -= 1;
            let Ok(claim) = emoticons.claim_repair_request(&request.emoji_id).await else {
                result.skipped_count = result.skipped_count.saturating_add(1);
                continue;
            };
            if claim.sha256 != request.sha256 {
                continue;
            }
            result.claimed_count = result.claimed_count.saturating_add(1);
            let _ =
                emoji_healing.note_request_claimed(client_id, &handle.room_id(), &request.emoji_id);

            let uploaded_url = match upload_image_with_client(
                &handle.matrix_room().client(),
                bytes,
                &meta.mime,
                Some(&request.sha256),
                ImageMetadataPolicy::Strip,
            )
            .await
            {
                Ok(url) => url,
                Err(error) => {
                    let error_code = classify_repair_error(RepairFailurePhase::Upload, &error);
                    tracing::warn!(
                        emoji_id = %request.emoji_id,
                        error_code,
                        "emoji repair upload failed"
                    );
                    let _ = emoji_healing.note_repair_error(
                        client_id,
                        &handle.room_id(),
                        &request.emoji_id,
                        Some(own_user_id.clone()),
                    );
                    let _ = emoticons
                        .mark_repair_request_error(&request.emoji_id, error_code.to_owned())
                        .await;
                    result.failed_count = result.failed_count.saturating_add(1);
                    continue;
                }
            };

            match emoticons
                .publish_repair_location(&request.emoji_id, uploaded_url, Vec::new())
                .await
            {
                Ok(()) => {
                    let _ = emoji_healing.note_repair_published(
                        client_id,
                        &handle.room_id(),
                        &request.emoji_id,
                        Some(own_user_id.clone()),
                    );
                    result.published_count = result.published_count.saturating_add(1);
                }
                Err(error) => {
                    let error_code = classify_repair_error(RepairFailurePhase::Publish, &error);
                    tracing::warn!(
                        emoji_id = %request.emoji_id,
                        error_code,
                        "emoji repair publish failed"
                    );
                    let _ = emoji_healing.note_repair_error(
                        client_id,
                        &handle.room_id(),
                        &request.emoji_id,
                        Some(own_user_id.clone()),
                    );
                    let _ = emoticons
                        .mark_repair_request_error(&request.emoji_id, error_code.to_owned())
                        .await;
                    result.failed_count = result.failed_count.saturating_add(1);
                }
            }
        }

        Ok(result)
    }

    pub async fn remove_global_emoticon_pack(
        &self,
        client_id: &str,
        room_id: &str,
        state_key: &str,
    ) -> Result<()> {
        let mut content = fetch_account_data_content(self, client_id, IMAGE_PACK_ROOMS_EVENT_TYPE)
            .await
            .unwrap_or_else(|_| Map::new());
        let mut rooms = object_field(&mut content, "rooms");
        let mut pack_refs = rooms
            .remove(room_id)
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();

        pack_refs.remove(state_key);
        if !pack_refs.is_empty() {
            rooms.insert(room_id.to_string(), Value::Object(pack_refs));
        }
        content.insert("rooms".to_string(), Value::Object(rooms));
        set_account_data_content(self, client_id, IMAGE_PACK_ROOMS_EVENT_TYPE, content).await?;
        Ok(())
    }
}

#[derive(Clone, Copy, Debug)]
enum RepairFailurePhase {
    Upload,
    Publish,
}

fn classify_repair_error(phase: RepairFailurePhase, error: &CoreError) -> &'static str {
    match error {
        CoreError::ImagePreparation(_) => "image_preparation_failed",
        CoreError::MatrixRateLimited { .. } => "rate_limited",
        CoreError::MatrixApi { kind, .. } if kind == "M_LIMIT_EXCEEDED" => "rate_limited",
        CoreError::MatrixApi { kind, .. } if kind == "M_FORBIDDEN" => "permission_denied",
        _ => match phase {
            RepairFailurePhase::Upload => "upload_failed",
            RepairFailurePhase::Publish => "publish_failed",
        },
    }
}

fn matching_repair_meta<'a>(
    metadata: &'a [TungstnEmojiMeta],
    room_id: &str,
    request: &crate::emoticons::TungstnEmojiRepairRequest,
) -> Option<&'a TungstnEmojiMeta> {
    metadata.iter().find(|meta| {
        !meta.deleted
            && meta.pack_ref.room_id == room_id
            && meta.emoji_id == request.emoji_id
            && meta.sha256 == request.sha256
    })
}

fn merge_repair_run_result(total: &mut EmojiRepairRunResult, next: EmojiRepairRunResult) {
    total.claimed_count = total.claimed_count.saturating_add(next.claimed_count);
    total.published_count = total.published_count.saturating_add(next.published_count);
    total.failed_count = total.failed_count.saturating_add(next.failed_count);
    total.skipped_count = total.skipped_count.saturating_add(next.skipped_count);
}

fn should_skip_repair_attempt(healing: Option<&EmojiHealingRecord>, own_user_id: &str) -> bool {
    let Some(healing) = healing else {
        return false;
    };
    let now = chrono::Utc::now().timestamp_millis();

    if healing
        .last_repair_published_at
        .is_some_and(|published_at| {
            now.saturating_sub(published_at) < REPAIR_WORKER_PUBLISH_SUPPRESSION_MS
        })
    {
        return true;
    }

    healing
        .bad_publishers
        .iter()
        .any(|publisher| publisher == own_user_id)
        && healing.last_request_claimed_at.is_some_and(|claimed_at| {
            now.saturating_sub(claimed_at) < REPAIR_WORKER_FAILURE_BACKOFF_MS
        })
}

#[cfg(test)]
mod tests {
    use base64::{Engine as _, engine::general_purpose};
    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::{
        REPAIR_WORKER_FAILURE_BACKOFF_MS, REPAIR_WORKER_PUBLISH_SUPPRESSION_MS, apply_pack_content,
        collect_uncached_emoji, insert_emoticon_content, next_pack_state_key,
        parse_room_references, should_skip_repair_attempt, update_emoticon_content,
        usage_from_content,
    };
    use crate::emoji_cache::RoomEmojiCache;
    use crate::emoji_healing::EmojiHealingRecord;
    use crate::emoticons::{Emoticon, EmoticonPack, EmoticonUsage, ImagePack, ImagePackImage};

    #[test]
    fn account_usage_from_content_prefers_explicit_entries() {
        assert_eq!(
            usage_from_content(Some(&json!(["emoticon"])), EmoticonUsage::All),
            EmoticonUsage::Emoji
        );
        assert_eq!(
            usage_from_content(Some(&json!(["sticker"])), EmoticonUsage::All),
            EmoticonUsage::Sticker
        );
        assert_eq!(
            usage_from_content(
                Some(&json!(["emoticon", "sticker"])),
                EmoticonUsage::Inherit
            ),
            EmoticonUsage::All
        );
    }

    #[test]
    fn account_usage_from_content_falls_back_for_missing_or_unknown_values() {
        assert_eq!(
            usage_from_content(None, EmoticonUsage::Inherit),
            EmoticonUsage::Inherit
        );
        assert_eq!(
            usage_from_content(Some(&json!(["custom"])), EmoticonUsage::Sticker),
            EmoticonUsage::Sticker
        );
        assert_eq!(
            usage_from_content(Some(&json!("emoticon")), EmoticonUsage::Emoji),
            EmoticonUsage::Emoji
        );
    }

    #[test]
    fn account_pack_content_preserves_fields_and_maps_inherit_to_all() {
        let content = json!({
            "pack": {
                "display_name": "Old",
                "custom": true
            },
            "images": {
                ":cat:": {
                    "url": "mxc://cat"
                }
            }
        })
        .as_object()
        .expect("object")
        .clone();

        let updated = apply_pack_content(
            content,
            " New Name ",
            EmoticonUsage::Inherit,
            Some("mxc://new/avatar".to_owned()),
        );

        assert_eq!(updated["pack"]["display_name"], "New Name");
        assert_eq!(updated["pack"]["usage"], json!(["emoticon", "sticker"]));
        assert_eq!(updated["pack"]["avatar_url"], "mxc://new/avatar");
        assert_eq!(updated["pack"]["custom"], true);
        assert!(updated.get("images").is_some());
    }

    #[test]
    fn account_item_content_preserves_inherit_and_explicit_usage_policy() {
        let inserted = insert_emoticon_content(
            serde_json::Map::new(),
            " :wave: ",
            EmoticonUsage::Inherit,
            "mxc://wave".to_owned(),
        );
        assert!(inserted["images"][":wave:"].get("usage").is_none());

        let updated =
            update_emoticon_content(inserted, ":wave:", ":hello:", EmoticonUsage::All, None)
                .expect("existing account emoticon");

        assert!(updated["images"].get(":wave:").is_none());
        assert_eq!(
            updated["images"][":hello:"]["usage"],
            json!(["emoticon", "sticker"])
        );
        assert_eq!(updated["images"][":hello:"]["url"], "mxc://wave");
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    fn make_sha256(data: &[u8]) -> String {
        let hash = Sha256::digest(data);
        format!("base64:{}", general_purpose::STANDARD.encode(hash))
    }

    fn test_cache(suffix: &str) -> (RoomEmojiCache, std::path::PathBuf) {
        let name = format!(
            "tungstn_emoticons_test_{suffix}_{:?}",
            std::thread::current().id()
        );
        let name = name.replace(|c: char| !c.is_alphanumeric() && c != '_', "_");
        let dir = std::env::temp_dir().join(name);
        let cache = RoomEmojiCache::new(&dir, "!room:example.org");
        (cache, dir)
    }

    fn make_emoticon(shortcode: &str, url: &str, sha256: Option<&str>) -> Emoticon {
        Emoticon {
            shortcode: shortcode.to_string(),
            url: url.to_string(),
            display_name: None,
            body: None,
            usage: EmoticonUsage::Emoji,
            image: ImagePackImage {
                key: shortcode.to_string(),
                url: url.to_string(),
                display_name: None,
                body: None,
            },
            emoji_id: None,
            pack_ref: None,
            sha256: sha256.map(|s| s.to_string()),
            mime: None,
            width: None,
            height: None,
            repair_url: None,
            repair_mirrors: vec![],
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
            missing_sidecar: sha256.is_none(),
        }
    }

    fn make_pack(id: &str, emoticons: Vec<Emoticon>) -> EmoticonPack {
        EmoticonPack {
            id: id.to_string(),
            state_key: id.to_string(),
            name: id.to_string(),
            avatar_url: None,
            usage: EmoticonUsage::Emoji,
            emoticons,
            image_pack: ImagePack {
                id: id.to_string(),
                state_key: id.to_string(),
                display_name: None,
                avatar_url: None,
                usage: EmoticonUsage::Emoji,
                images: vec![],
            },
        }
    }

    // ── Enumeration integration tests ─────────────────────────────────────────

    #[test]
    fn metadata_and_room_provenance_must_match_the_repair_request() {
        let request: crate::emoticons::TungstnEmojiRepairRequest = serde_json::from_value(json!({
            "emoji_id":"emoji", "sha256":make_sha256(b"GIF89a"), "requested_by":"@alice:test", "requested_at":0, "attempts":1
        })).expect("valid repair request fixture");
        let mut meta: crate::emoticons::TungstnEmojiMeta = serde_json::from_value(json!({
            "emoji_id":"emoji", "sha256":request.sha256, "shortcode":"e", "mime":"image/gif", "deleted":false,
            "pack_ref":{"room_id":"!one:test", "pack_state_key":"p", "image_key":"e"}
        })).expect("valid emoji meta fixture");
        let matches = |meta: &crate::emoticons::TungstnEmojiMeta| {
            super::matching_repair_meta(std::slice::from_ref(meta), "!one:test", &request).is_some()
        };
        assert!(matches(&meta));
        assert!(super::matching_repair_meta(&[], "!one:test", &request).is_none());
        assert!(
            super::matching_repair_meta(std::slice::from_ref(&meta), "!two:test", &request)
                .is_none()
        );
        meta.deleted = true;
        assert!(!matches(&meta));
        meta.deleted = false;
        meta.sha256 = make_sha256(b"GIF89aother");
        assert!(!matches(&meta));
    }

    #[test]
    fn account_pack_and_repair_locations_only_include_valid_media() {
        for length in [250, 253] {
            let name = format!(
                "{}.{}.{}.{}",
                "a".repeat(63),
                "b".repeat(63),
                "c".repeat(63),
                "d".repeat(length - 192)
            );
            let invalid = format!("mxc://{name}/emoji");
            let good = "mxc://example.org/ok";
            let pack = json!({"pack":{"avatar_url":invalid}, "images":{"a":{"url":invalid}, "b":{"url":good}}});
            let pack = super::emote_pack_from_state_key(
                None,
                "p".into(),
                pack.as_object().expect("pack JSON must be an object"),
                &[],
                &[],
            )
            .expect("pack fixture should parse");
            assert!(pack.avatar_url.is_none());
            assert_eq!(pack.emoticons.len(), 1);
            let mut repair = json!({"sha256":"unused","mxc_url":good,"mirrors":[good, invalid],"uploaded_by":"@test:server","uploaded_at":0});
            let parsed = super::parse_repair(
                repair.as_object().expect("repair JSON must be an object"),
                "e",
            )
            .expect("valid repair fixture should parse");
            assert_eq!(parsed.mirrors, [good]);
            repair["mxc_url"] = json!(invalid);
            assert!(
                super::parse_repair(
                    repair.as_object().expect("repair JSON must be an object"),
                    "e",
                )
                .is_none()
            );
            let cache_root = tempfile::tempdir().expect("create temporary cache root");
            let cache = RoomEmojiCache::new(cache_root.path(), "!room:server");
            let pending = [make_pack(
                "p",
                vec![make_emoticon("e", &invalid, Some(&make_sha256(b"x")))],
            )];
            assert!(collect_uncached_emoji(&pending, &cache).is_empty());
        }
    }

    #[test]
    fn enumerates_emoticons_with_sha256_not_in_cache() {
        let (cache, dir) = test_cache("enumerate_basic");

        let sha = make_sha256(b"blobcat bytes");
        let packs = vec![make_pack(
            "fun",
            vec![make_emoticon(
                "blobcat",
                "mxc://example.org/abc",
                Some(&sha),
            )],
        )];

        let pending = collect_uncached_emoji(&packs, &cache);

        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, "mxc://example.org/abc");
        assert_eq!(pending[0].1, sha);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_emoticons_without_sha256_sidecar() {
        let (cache, dir) = test_cache("enumerate_no_sha");

        let packs = vec![make_pack(
            "fun",
            vec![make_emoticon("blobcat", "mxc://example.org/abc", None)],
        )];

        let pending = collect_uncached_emoji(&packs, &cache);
        assert!(pending.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    const VALID_CACHED_GIF: &[u8] = &[
        b'G', b'I', b'F', b'8', b'9', b'a', 1, 0, 1, 0, 0, 0, 0, // header + 1x1 LSD
        0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, // 1x1 image descriptor
        2, 2, 0x4C, 1, 0,    // LZW data + sub-block terminator
        0x3B, // trailer
    ];

    #[test]
    fn skips_emoticons_already_in_cache() {
        let (cache, dir) = test_cache("enumerate_cached");

        let data = VALID_CACHED_GIF;
        let sha = make_sha256(data);
        cache.put(&sha, data).expect("pre-populate cache");

        let packs = vec![make_pack(
            "fun",
            vec![make_emoticon(
                "blobcat",
                "mxc://example.org/abc",
                Some(&sha),
            )],
        )];

        let pending = collect_uncached_emoji(&packs, &cache);
        assert!(
            pending.is_empty(),
            "cached entry should not appear in pending"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deduplicates_emoticons_sharing_the_same_sha256() {
        let (cache, dir) = test_cache("enumerate_dedup");

        let sha = make_sha256(b"shared content");
        let packs = vec![
            make_pack(
                "pack_a",
                vec![make_emoticon("blob", "mxc://example.org/abc", Some(&sha))],
            ),
            make_pack(
                "pack_b",
                vec![make_emoticon("blob2", "mxc://example.org/def", Some(&sha))],
            ),
        ];

        let pending = collect_uncached_emoji(&packs, &cache);

        assert_eq!(
            pending.len(),
            1,
            "same sha256 across two packs must appear only once"
        );
        // First occurrence wins for the URL.
        assert_eq!(pending[0].0, "mxc://example.org/abc");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mixed_pack_enumerates_only_uncached_entries_with_sha256() {
        let (cache, dir) = test_cache("enumerate_mixed");

        let cached_data = VALID_CACHED_GIF;
        let cached_sha = make_sha256(cached_data);
        cache.put(&cached_sha, cached_data).expect("pre-populate");

        let uncached_sha = make_sha256(b"not yet cached");

        let packs = vec![make_pack(
            "fun",
            vec![
                make_emoticon("cached_one", "mxc://example.org/c1", Some(&cached_sha)),
                make_emoticon("no_sidecar", "mxc://example.org/ns", None),
                make_emoticon("needs_cache", "mxc://example.org/nc", Some(&uncached_sha)),
            ],
        )];

        let pending = collect_uncached_emoji(&packs, &cache);

        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, "mxc://example.org/nc");
        assert_eq!(pending[0].1, uncached_sha);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_recent_publish_attempts_from_persisted_healing_state() {
        let now = chrono::Utc::now().timestamp_millis();
        let healing = EmojiHealingRecord {
            last_repair_published_at: Some(now - (REPAIR_WORKER_PUBLISH_SUPPRESSION_MS / 2)),
            ..EmojiHealingRecord::default()
        };

        assert!(should_skip_repair_attempt(
            Some(&healing),
            "@alice:example.org"
        ));
    }

    #[test]
    fn skips_recent_failures_for_same_publisher() {
        let now = chrono::Utc::now().timestamp_millis();
        let healing = EmojiHealingRecord {
            last_request_claimed_at: Some(now - (REPAIR_WORKER_FAILURE_BACKOFF_MS / 2)),
            bad_publishers: vec!["@alice:example.org".to_string()],
            ..EmojiHealingRecord::default()
        };

        assert!(should_skip_repair_attempt(
            Some(&healing),
            "@alice:example.org"
        ));
        assert!(!should_skip_repair_attempt(
            Some(&healing),
            "@bob:example.org"
        ));
    }

    // ── Existing tests ────────────────────────────────────────────────────────

    #[test]
    fn next_pack_state_key_avoids_existing_keys() {
        let content = json!({
            "Personal": {},
            "Personal 2": {},
        });

        let next = next_pack_state_key(content.as_object().expect("object"), "Personal");
        assert_eq!(next, "Personal 3");
    }

    #[test]
    fn parse_room_references_flattens_room_and_state_keys() {
        let content = json!({
            "rooms": {
                "!a:example.org": {
                    "fun": {},
                    "work": {}
                }
            }
        });

        let refs = parse_room_references(content.as_object().expect("object"));
        assert_eq!(refs.len(), 2);
        assert!(refs.iter().any(|entry| entry.pack_state_key == "fun"));
        assert!(refs.iter().any(|entry| entry.pack_state_key == "work"));
    }

    #[tokio::test]
    async fn upload_image_with_client_rejects_emoticons_over_eight_mib() {
        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let oversized = vec![0u8; crate::emoticons::MAX_EMOTICON_BYTES + 1];

        let err = super::upload_image_with_client(
            &client,
            oversized,
            "image/png",
            None,
            crate::image_upload::ImageMetadataPolicy::Strip,
        )
        .await
        .expect_err("oversized emoticon upload must fail before hitting network");

        assert!(matches!(
            err,
            crate::error::CoreError::EmoticonTooLarge { max, current }
                if max == crate::emoticons::MAX_EMOTICON_BYTES as u64
                    && current == (crate::emoticons::MAX_EMOTICON_BYTES + 1) as u64
        ));
    }

    #[test]
    fn classify_repair_error_returns_only_static_codes_without_leaking_urls_or_os_errors() {
        use super::{RepairFailurePhase, classify_repair_error};
        use crate::error::CoreError;

        let network = CoreError::Network(
            "https://hs.internal/_matrix/media/v3/upload?access_token=secret: dns error".to_owned(),
        );
        let io_err = CoreError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "/home/alice/.local/share/tungstn/secret.png",
        ));
        let rate_limited = CoreError::MatrixApi {
            kind: "M_LIMIT_EXCEEDED".to_owned(),
            code: Some("429".to_owned()),
            msg: "Too Many Requests from https://hs.internal".to_owned(),
        };
        let forbidden = CoreError::MatrixApi {
            kind: "M_FORBIDDEN".to_owned(),
            code: Some("403".to_owned()),
            msg: "Not allowed in !secret:hs.internal".to_owned(),
        };
        let img_prep =
            CoreError::ImagePreparation(crate::image_upload::PreparationError::Unsupported);

        assert_eq!(
            classify_repair_error(RepairFailurePhase::Upload, &network),
            "upload_failed"
        );
        assert_eq!(
            classify_repair_error(RepairFailurePhase::Publish, &network),
            "publish_failed"
        );
        assert_eq!(
            classify_repair_error(RepairFailurePhase::Upload, &io_err),
            "upload_failed"
        );
        assert_eq!(
            classify_repair_error(RepairFailurePhase::Upload, &rate_limited),
            "rate_limited"
        );
        assert_eq!(
            classify_repair_error(RepairFailurePhase::Publish, &forbidden),
            "permission_denied"
        );
        assert_eq!(
            classify_repair_error(RepairFailurePhase::Upload, &img_prep),
            "image_preparation_failed"
        );
    }
}

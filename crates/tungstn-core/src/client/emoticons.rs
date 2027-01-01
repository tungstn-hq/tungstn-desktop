use crate::client::ClientSession;
use crate::error::{CoreError, Result};
use crate::room::emoticons::{ParsedStateEvent, parse_repair, resolve_room_pack_content_for_key};
use matrix_sdk::RoomState;
use matrix_sdk::ruma::{
    OwnedRoomId, RoomId,
    api::{
        client::{
            config::set_global_account_data,
            state::get_state_event_for_key::v3::{
                Request as GetStateEventForKeyRequest, StateEventFormat,
            },
        },
        error::ErrorKind,
    },
    events::{AnyGlobalAccountDataEventContent, GlobalAccountDataEventType, StateEventType},
    serde::Raw,
};
use mime::Mime;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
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
        content::{
            apply_pack_content, image_pack_order_key, object_field, parse_image_pack_order,
            resolve_room_pack_avatar_url, resolve_room_pack_display_name, sort_emoticon_packs,
            sort_image_pack_images, usage_from_content, usage_to_value,
        },
        ensure_emoticon_size, verify_sha256,
    },
    image_upload::ImageMetadataPolicy,
    room::{
        ROOM_IMAGE_PACK_EVENT_TYPES, RoomHandle, TUNGSTN_EMOJI_META_EVENT_TYPE,
        TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
        state_event::{raw_state_content_and_ts, state_content_objects_for_type},
    },
};

pub(crate) const USER_EMOTES_EVENT_TYPE: &str = "im.ponies.user_emotes";
pub(crate) const LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE: &str = "im.ponies.emote_rooms";
pub(crate) const IMAGE_PACK_ROOMS_EVENT_TYPE: &str = "m.image_pack.rooms";
const MAX_GLOBAL_PACK_SERVER_FALLBACKS: usize = 32;
const REPAIR_WORKER_PUBLISH_SUPPRESSION_MS: i64 = 30 * 60 * 1000;
const REPAIR_WORKER_FAILURE_BACKOFF_MS: i64 = 5 * 60 * 1000;
const MAX_REPAIRS_PER_PASS: usize = 16;

#[derive(Clone, Copy)]
struct PackRoomContext<'a> {
    room_id: Option<&'a str>,
    room_name: Option<&'a str>,
    room_avatar_url: Option<&'a str>,
}

fn emote_pack_from_state_key(
    room: PackRoomContext<'_>,
    state_key: String,
    event_type: Option<String>,
    content: &Map<String, Value>,
    meta: &[TungstnEmojiMeta],
    repairs: &[TungstnEmojiRepair],
) -> Option<EmoticonPack> {
    let PackRoomContext {
        room_id,
        room_name,
        room_avatar_url,
    } = room;
    if content.is_empty() {
        return None;
    }

    let pack = content.get("pack").and_then(Value::as_object);
    let raw_display_name = pack
        .and_then(|pack| pack.get("display_name"))
        .and_then(Value::as_str);
    let raw_avatar_url = pack
        .and_then(|pack| pack.get("avatar_url"))
        .and_then(Value::as_str);
    let order = parse_image_pack_order(pack.and_then(|pack| pack.get("order")));
    let name = if room_id.is_some() {
        resolve_room_pack_display_name(raw_display_name, room_name, &state_key)
    } else {
        raw_display_name
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(&state_key)
            .to_string()
    };
    let avatar_url = if room_id.is_some() {
        resolve_room_pack_avatar_url(raw_avatar_url, room_avatar_url)
    } else {
        raw_avatar_url
            .and_then(crate::media::validated_mxc)
            .map(ToString::to_string)
    };
    let usage = usage_from_content(pack.and_then(|pack| pack.get("usage")), EmoticonUsage::All);

    let mut images = content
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
                        order: parse_image_pack_order(image.get("order")),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    sort_image_pack_images(&mut images);

    let image_pack = ImagePack {
        id: state_key.clone(),
        state_key: state_key.clone(),
        display_name: Some(name.clone()),
        avatar_url: avatar_url.clone(),
        usage,
        images: images.clone(),
        order,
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
        event_type,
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
    let mut packs = content
        .iter()
        .filter_map(|(state_key, value)| {
            value.as_object().and_then(|content| {
                emote_pack_from_state_key(
                    PackRoomContext {
                        room_id: None,
                        room_name: None,
                        room_avatar_url: None,
                    },
                    state_key.clone(),
                    Some(USER_EMOTES_EVENT_TYPE.to_string()),
                    content,
                    &[],
                    &[],
                )
            })
        })
        .collect::<Vec<_>>();
    sort_emoticon_packs(&mut packs);
    packs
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

fn merge_room_references(
    canonical: &Map<String, Value>,
    legacy: &Map<String, Value>,
) -> Vec<AccountImagePackRoomRef> {
    let mut seen = HashSet::<(String, String)>::new();
    let mut merged = Vec::new();

    for reference in parse_room_references(canonical)
        .into_iter()
        .chain(parse_room_references(legacy))
    {
        if seen.insert((reference.room_id.clone(), reference.pack_state_key.clone())) {
            merged.push(reference);
        }
    }

    merged
}

fn remove_room_reference_from_content(
    content: &mut Map<String, Value>,
    room_id: &str,
    state_key: &str,
) -> bool {
    let Some(rooms) = content.get_mut("rooms").and_then(Value::as_object_mut) else {
        return false;
    };
    let Some(pack_refs) = rooms.get_mut(room_id).and_then(Value::as_object_mut) else {
        return false;
    };
    let removed = pack_refs.remove(state_key).is_some();
    if removed && pack_refs.is_empty() {
        rooms.remove(room_id);
    }
    removed
}

async fn local_pack_events_for_key(
    room: &matrix_sdk::room::Room,
    state_key: &str,
) -> Result<Vec<ParsedStateEvent>> {
    let mut events = Vec::new();

    for event_type in ROOM_IMAGE_PACK_EVENT_TYPES {
        let Some(raw) = room
            .get_state_event(StateEventType::from(event_type), state_key)
            .await?
        else {
            continue;
        };
        let Some((content, origin_server_ts)) = raw_state_content_and_ts(raw) else {
            continue;
        };
        events.push(ParsedStateEvent {
            event_type: event_type.to_string(),
            state_key: state_key.to_string(),
            content,
            origin_server_ts,
        });
    }

    Ok(events)
}

fn parse_targeted_state_event_response(
    event_type: &str,
    state_key: &str,
    body: Map<String, Value>,
) -> Option<ParsedStateEvent> {
    if body.get("type").and_then(Value::as_str) == Some(event_type)
        && body.get("state_key").and_then(Value::as_str) == Some(state_key)
    {
        let content = body.get("content").and_then(Value::as_object)?.clone();
        let origin_server_ts = body.get("origin_server_ts").and_then(Value::as_i64);
        return Some(ParsedStateEvent {
            event_type: event_type.to_string(),
            state_key: state_key.to_string(),
            content,
            origin_server_ts,
        });
    }

    Some(ParsedStateEvent {
        event_type: event_type.to_string(),
        state_key: state_key.to_string(),
        content: body,
        origin_server_ts: None,
    })
}

async fn fetch_targeted_pack_events_for_key(
    room: &matrix_sdk::room::Room,
    state_key: &str,
) -> Vec<ParsedStateEvent> {
    let mut events = Vec::new();
    let mut saw_higher_tombstone = false;

    for event_type in ROOM_IMAGE_PACK_EVENT_TYPES {
        let mut request = GetStateEventForKeyRequest::new(
            room.room_id().to_owned(),
            StateEventType::from(event_type),
            state_key.to_owned(),
        );
        request.format = StateEventFormat::Event;

        match room.client().send(request).await {
            Ok(response) => {
                let Ok(body) = response
                    .into_content()
                    .deserialize_as_unchecked::<Map<String, Value>>()
                else {
                    continue;
                };
                let Some(parsed) = parse_targeted_state_event_response(event_type, state_key, body)
                else {
                    continue;
                };
                let is_live = !parsed.content.is_empty();
                events.push(parsed);

                if is_live && !saw_higher_tombstone {
                    break;
                }
                if !is_live {
                    saw_higher_tombstone = true;
                }
            }
            Err(error) => {
                if error.client_api_error_kind() == Some(&ErrorKind::NotFound) {
                    continue;
                }
                tracing::warn!(
                    room_id = %room.room_id(),
                    event_type,
                    state_key,
                    error = %error,
                    "Failed to fetch targeted room image pack state event; skipping pack fallback"
                );
                break;
            }
        }
    }

    events
}

async fn resolve_global_pack_content(
    room: &matrix_sdk::room::Room,
    state_key: &str,
    server_fallbacks_remaining: &mut usize,
) -> Result<Option<(String, Map<String, Value>)>> {
    let local_events = local_pack_events_for_key(room, state_key).await?;
    if !local_events.is_empty() {
        return Ok(resolve_room_pack_content_for_key(&local_events, state_key)
            .filter(|pack| !pack.content.is_empty())
            .map(|pack| (pack.event_type, pack.content)));
    }

    if *server_fallbacks_remaining == 0 {
        tracing::debug!(
            room_id = %room.room_id(),
            state_key,
            limit = MAX_GLOBAL_PACK_SERVER_FALLBACKS,
            "Skipping global image pack server fallback because per-request budget is exhausted"
        );
        return Ok(None);
    }
    *server_fallbacks_remaining -= 1;

    let server_events = fetch_targeted_pack_events_for_key(room, state_key).await;
    Ok(resolve_room_pack_content_for_key(&server_events, state_key)
        .filter(|pack| !pack.content.is_empty())
        .map(|pack| (pack.event_type, pack.content)))
}

async fn load_room_sidecars(
    room: &matrix_sdk::room::Room,
) -> Result<(Vec<TungstnEmojiMeta>, Vec<TungstnEmojiRepair>)> {
    let room_meta = state_content_objects_for_type(room, TUNGSTN_EMOJI_META_EVENT_TYPE)
        .await?
        .into_iter()
        .filter_map(|(state_key, content)| parse_meta(&content, &state_key))
        .collect();
    let room_repairs = state_content_objects_for_type(room, TUNGSTN_EMOJI_REPAIR_EVENT_TYPE)
        .await?
        .into_iter()
        .filter_map(|(state_key, content)| parse_repair(&content, &state_key))
        .collect();
    Ok((room_meta, room_repairs))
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
    async fn fetch_merged_room_references(
        &self,
        client_id: &str,
    ) -> Result<Vec<AccountImagePackRoomRef>> {
        let canonical =
            fetch_account_data_content(self, client_id, IMAGE_PACK_ROOMS_EVENT_TYPE).await;
        let legacy =
            fetch_account_data_content(self, client_id, LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE).await;

        let (canonical_content, legacy_content) = match (canonical, legacy) {
            (Ok(canonical), Ok(legacy)) => (canonical, legacy),
            (Ok(canonical), Err(error)) => {
                tracing::warn!(
                    error = %error,
                    "Failed to fetch legacy im.ponies.emote_rooms account data; using m.image_pack.rooms only"
                );
                (canonical, Map::new())
            }
            (Err(error), Ok(legacy)) => {
                tracing::warn!(
                    error = %error,
                    "Failed to fetch m.image_pack.rooms account data; falling back to im.ponies.emote_rooms"
                );
                (Map::new(), legacy)
            }
            (Err(error), Err(_)) => return Err(error),
        };

        Ok(merge_room_references(&canonical_content, &legacy_content))
    }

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

        let room_references = self
            .fetch_merged_room_references(client_id)
            .await?
            .into_iter()
            .filter(|reference| {
                <&RoomId>::try_from(reference.room_id.as_str())
                    .map(|room_id| !session.is_hidden_vault_room(room_id))
                    .unwrap_or(true)
            })
            .collect::<Vec<_>>();

        let mut server_fallbacks_remaining = MAX_GLOBAL_PACK_SERVER_FALLBACKS;
        let mut resolved_packs = Vec::new();

        for reference in &room_references {
            let Ok(room_id) = <&RoomId>::try_from(reference.room_id.as_str()) else {
                continue;
            };
            let Some(room) = session.client.get_room(room_id) else {
                continue;
            };
            if room.state() != RoomState::Joined || session.is_hidden_vault_room(room.room_id()) {
                continue;
            }

            let Some(content) = resolve_global_pack_content(
                &room,
                &reference.pack_state_key,
                &mut server_fallbacks_remaining,
            )
            .await?
            else {
                continue;
            };

            resolved_packs.push((reference, room, content));
        }

        let mut room_sidecars_cache =
            HashMap::<OwnedRoomId, (Vec<TungstnEmojiMeta>, Vec<TungstnEmojiRepair>)>::new();
        let mut global_packs = Vec::new();
        let mut emoji_meta = Vec::new();
        let mut emoji_repairs = Vec::new();

        for (reference, room, (event_type, content)) in resolved_packs {
            let room_id = room.room_id();
            if !room_sidecars_cache.contains_key(room_id) {
                let (room_meta, room_repairs) = load_room_sidecars(&room).await?;
                emoji_meta.extend(room_meta.iter().cloned());
                emoji_repairs.extend(room_repairs.iter().cloned());
                room_sidecars_cache.insert(room_id.to_owned(), (room_meta, room_repairs));
            }

            let (room_meta, room_repairs) = &room_sidecars_cache[room_id];
            let room_name = room.name();
            let room_avatar_url = room.avatar_url().map(|url| url.to_string());

            let Some(pack) = emote_pack_from_state_key(
                PackRoomContext {
                    room_id: Some(&reference.room_id),
                    room_name: room_name.as_deref(),
                    room_avatar_url: room_avatar_url.as_deref(),
                },
                reference.pack_state_key.clone(),
                Some(event_type),
                &content,
                room_meta,
                room_repairs,
            ) else {
                continue;
            };

            global_packs.push(GlobalEmoticonPack {
                room_id: reference.room_id.clone(),
                room_name: room
                    .cached_display_name()
                    .map(|name| name.to_string())
                    .or(room_name),
                pack_state_key: reference.pack_state_key.clone(),
                pack,
            });
        }
        global_packs.sort_by(|left, right| {
            (
                image_pack_order_key(left.pack.image_pack.order.as_deref(), &left.pack_state_key),
                left.room_id.as_str(),
            )
                .cmp(&(
                    image_pack_order_key(
                        right.pack.image_pack.order.as_deref(),
                        &right.pack_state_key,
                    ),
                    right.room_id.as_str(),
                ))
        });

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
        let session = self.resolve_session(Some(client_id))?;
        let room_id_owned = OwnedRoomId::try_from(room_id)?;
        if session.is_hidden_vault_room(&room_id_owned) {
            return Err(CoreError::msg(format!("Room not found: {room_id}")));
        }
        let Some(room) = session.client.get_room(&room_id_owned) else {
            return Err(CoreError::msg(format!("Room not found: {room_id}")));
        };
        if room.state() != RoomState::Joined {
            return Err(CoreError::msg(format!("Room is not joined: {room_id}")));
        }
        session
            .client
            .account()
            .set_image_pack_enabled_globally(&room_id_owned, state_key, true)
            .await?;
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
        let session = self.resolve_session(Some(client_id))?;
        let room_id_owned = OwnedRoomId::try_from(room_id)?;
        session
            .client
            .account()
            .set_image_pack_enabled_globally(&room_id_owned, state_key, false)
            .await?;

        match fetch_account_data_content(self, client_id, LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE)
            .await
        {
            Ok(mut legacy_content) => {
                if remove_room_reference_from_content(&mut legacy_content, room_id, state_key) {
                    set_account_data_content(
                        self,
                        client_id,
                        LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE,
                        legacy_content,
                    )
                    .await?;
                }
            }
            Err(error) => {
                tracing::warn!(
                    room_id,
                    state_key,
                    error = %error,
                    "Failed to fetch legacy im.ponies.emote_rooms while removing global pack"
                );
            }
        }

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
                order: None,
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
                order: None,
            },
            event_type: None,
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
                super::PackRoomContext {
                    room_id: None,
                    room_name: None,
                    room_avatar_url: None,
                },
                "p".into(),
                None,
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

    #[test]
    fn merge_room_references_puts_canonical_first_and_deduplicates_legacy() {
        let canonical = json!({
            "rooms": {
                "!a:example.org": { "alpha": {} },
                "!b:example.org": { "shared": {} }
            }
        });
        let legacy = json!({
            "rooms": {
                "!b:example.org": { "shared": {}, "legacy_only": {} },
                "!c:example.org": { "retro": {} }
            }
        });

        let merged = super::merge_room_references(
            canonical.as_object().expect("canonical object"),
            legacy.as_object().expect("legacy object"),
        );

        let pairs = merged
            .iter()
            .map(|entry| (entry.room_id.as_str(), entry.pack_state_key.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            pairs,
            vec![
                ("!a:example.org", "alpha"),
                ("!b:example.org", "shared"),
                ("!b:example.org", "legacy_only"),
                ("!c:example.org", "retro"),
            ]
        );
    }

    #[test]
    fn remove_room_reference_from_content_drops_empty_rooms_and_preserves_siblings() {
        let mut content = json!({
            "rooms": {
                "!a:example.org": { "one": {} },
                "!b:example.org": { "keep": {}, "drop": {} }
            },
            "custom": true
        })
        .as_object()
        .expect("object")
        .clone();

        assert!(!super::remove_room_reference_from_content(
            &mut content,
            "!missing:example.org",
            "x"
        ));
        assert!(super::remove_room_reference_from_content(
            &mut content,
            "!a:example.org",
            "one"
        ));
        assert!(content["rooms"].get("!a:example.org").is_none());

        assert!(super::remove_room_reference_from_content(
            &mut content,
            "!b:example.org",
            "drop"
        ));
        assert_eq!(content["rooms"]["!b:example.org"], json!({ "keep": {} }));
        assert_eq!(content["custom"], true);
    }

    struct GlobalPackTestContext {
        manager: std::sync::Arc<crate::client::ClientManager>,
        data_dir: std::path::PathBuf,
    }

    impl GlobalPackTestContext {
        fn new() -> Self {
            let data_dir = std::env::temp_dir().join(format!(
                "tungstn-global-emoticons-test-{}",
                uuid::Uuid::new_v4()
            ));
            let search = std::sync::Arc::new(
                crate::search::SearchIndexService::open(
                    data_dir.join("search").join("search-index.sqlite3"),
                )
                .expect("open test search index"),
            );
            let manager = crate::client::ClientManager::new(
                data_dir.clone(),
                std::sync::Arc::new(crate::EventBus::new()),
                search,
            )
            .expect("create test client manager");
            Self {
                manager: std::sync::Arc::new(manager),
                data_dir,
            }
        }

        fn register_client(
            &self,
            client_id: &str,
            client: matrix_sdk::Client,
        ) -> std::sync::Arc<crate::client::ClientSession> {
            let session = std::sync::Arc::new(crate::client::ClientSession::new(
                client_id.to_owned(),
                client,
                None,
            ));
            assert!(self.manager.try_insert_session(session.clone()).is_some());
            session
        }
    }

    impl Drop for GlobalPackTestContext {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.data_dir);
        }
    }

    async fn mount_account_data_store(
        server: &matrix_sdk::test_utils::mocks::MatrixMockServer,
        initial: Vec<(&str, serde_json::Value)>,
    ) -> std::sync::Arc<parking_lot::Mutex<std::collections::HashMap<String, serde_json::Value>>>
    {
        use wiremock::{
            Mock, Request, ResponseTemplate,
            matchers::{method, path_regex},
        };

        let store = std::sync::Arc::new(parking_lot::Mutex::new(
            initial
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v))
                .collect::<std::collections::HashMap<_, _>>(),
        ));

        let get_store = std::sync::Arc::clone(&store);
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/account_data/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let event_type = req
                    .url
                    .path_segments()
                    .and_then(|mut s| s.next_back())
                    .unwrap_or_default();
                let guard = get_store.lock();
                if let Some(value) = guard.get(event_type) {
                    ResponseTemplate::new(200).set_body_json(value.clone())
                } else {
                    ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND",
                        "error": "Account data not found"
                    }))
                }
            })
            .mount(server)
            .await;

        let put_store = std::sync::Arc::clone(&store);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/account_data/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let event_type = req
                    .url
                    .path_segments()
                    .and_then(|mut s| s.next_back())
                    .unwrap_or_default()
                    .to_owned();
                let body: serde_json::Value = req
                    .body_json()
                    .expect("account data PUT body should be JSON");
                put_store.lock().insert(event_type, body);
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(server)
            .await;

        store
    }

    fn raw_sync_state(
        event_type: &str,
        state_key: &str,
        origin_server_ts: i64,
        sender: &matrix_sdk::ruma::UserId,
        content: serde_json::Value,
    ) -> matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent> {
        serde_json::from_value(json!({
            "content": content,
            "event_id": format!("${event_type}-{state_key}-{origin_server_ts}:example.org"),
            "origin_server_ts": origin_server_ts,
            "sender": sender.as_str(),
            "state_key": state_key,
            "type": event_type,
        }))
        .expect("valid raw sync state event")
    }

    #[tokio::test]
    async fn account_emoticon_state_reads_legacy_emote_rooms_when_canonical_returns_404() {
        use matrix_sdk::ruma::{RoomVersionId, events::room::member::MembershipState, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("mock user id").to_owned();
        let room_id = room_id!("!legacy-global:example.org");
        let events = EventFactory::new().room(room_id).sender(&own_user_id);

        let room = JoinedRoomBuilder::new(room_id)
            .add_state_event(events.create(&own_user_id, RoomVersionId::V1))
            .add_state_event(
                events
                    .member(&own_user_id)
                    .membership(MembershipState::Join),
            )
            .add_state_event(raw_sync_state(
                crate::room::LEGACY_ROOM_EMOTES_EVENT_TYPE,
                "retro",
                100,
                &own_user_id,
                json!({
                    "pack": { "display_name": "Retro Pack" },
                    "images": { "cat": { "url": "mxc://example.org/cat" } },
                }),
            ));
        server.sync_room(&client, room).await;

        // `m.image_pack.rooms` is absent (404); `im.ponies.emote_rooms` must still be read!
        mount_account_data_store(
            &server,
            vec![(
                super::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE,
                json!({
                    "rooms": {
                        "!legacy-global:example.org": { "retro": {} }
                    }
                }),
            )],
        )
        .await;

        let ctx = GlobalPackTestContext::new();
        ctx.register_client("client-a", client);

        let state = ctx
            .manager
            .get_account_emoticon_state("client-a")
            .await
            .expect("account emoticon state should load from legacy im.ponies.emote_rooms");

        assert_eq!(state.room_references.len(), 1);
        assert_eq!(state.global_packs.len(), 1);
        assert_eq!(state.global_packs[0].room_id, "!legacy-global:example.org");
        assert_eq!(state.global_packs[0].pack_state_key, "retro");
        assert_eq!(state.global_packs[0].pack.name, "Retro Pack");
    }

    #[tokio::test]
    async fn account_emoticon_state_filters_to_joined_non_vault_rooms_only() {
        use matrix_sdk::ruma::{RoomVersionId, events::room::member::MembershipState, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{
            InvitedRoomBuilder, JoinedRoomBuilder, LeftRoomBuilder, SyncResponseBuilder,
            event_factory::EventFactory,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("mock user id").to_owned();

        let joined_id = room_id!("!joined-ok:example.org");
        let vault_id = room_id!("!hidden-vault:example.org");
        let invited_id = room_id!("!invited-room:example.org");
        let left_id = room_id!("!left-room:example.org");

        let pack_content = |name: &str| {
            json!({
                "pack": { "display_name": name },
                "images": { "wave": { "url": "mxc://example.org/wave" } },
            })
        };

        let joined_events = EventFactory::new().room(joined_id).sender(&own_user_id);
        let vault_events = EventFactory::new().room(vault_id).sender(&own_user_id);
        let left_events = EventFactory::new().room(left_id).sender(&own_user_id);

        let mut sync_builder = SyncResponseBuilder::new();
        sync_builder
            .add_joined_room(
                JoinedRoomBuilder::new(joined_id)
                    .add_state_event(joined_events.create(&own_user_id, RoomVersionId::V1))
                    .add_state_event(
                        joined_events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    )
                    .add_state_event(raw_sync_state(
                        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                        "ok",
                        10,
                        &own_user_id,
                        pack_content("Joined Pack"),
                    )),
            )
            .add_joined_room(
                JoinedRoomBuilder::new(vault_id)
                    .add_state_event(vault_events.create(&own_user_id, RoomVersionId::V1))
                    .add_state_event(
                        vault_events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    )
                    .add_state_event(raw_sync_state(
                        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                        "secret",
                        10,
                        &own_user_id,
                        pack_content("Vault Pack"),
                    )),
            )
            .add_invited_room(InvitedRoomBuilder::new(invited_id))
            .add_left_room(
                LeftRoomBuilder::new(left_id).add_state_bulk([
                    left_events
                        .create(&own_user_id, RoomVersionId::V1)
                        .into_raw_sync_state(),
                    raw_sync_state(
                        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                        "old",
                        10,
                        &own_user_id,
                        pack_content("Left Pack"),
                    ),
                ]),
            );

        server
            .mock_sync()
            .ok_and_run(&client, |builder| {
                *builder = sync_builder;
            })
            .await;

        mount_account_data_store(
            &server,
            vec![(
                super::IMAGE_PACK_ROOMS_EVENT_TYPE,
                json!({
                    "rooms": {
                        "!joined-ok:example.org": { "ok": {} },
                        "!hidden-vault:example.org": { "secret": {} },
                        "!invited-room:example.org": { "inv": {} },
                        "!left-room:example.org": { "old": {} },
                    }
                }),
            )],
        )
        .await;

        let ctx = GlobalPackTestContext::new();
        let session = ctx.register_client("client-a", client);
        session.add_hidden_vault_room(vault_id.to_owned());

        let state = ctx
            .manager
            .get_account_emoticon_state("client-a")
            .await
            .expect("account emoticon state should filter non-joined and vault rooms");

        assert_eq!(state.global_packs.len(), 1);
        assert_eq!(state.global_packs[0].room_id, "!joined-ok:example.org");
        assert_eq!(state.global_packs[0].pack.name, "Joined Pack");

        // Hidden vault rooms must be filtered out of `room_references`, while
        // non-joined non-vault stale references remain visible so users can remove them.
        let ref_rooms = state
            .room_references
            .iter()
            .map(|entry| entry.room_id.as_str())
            .collect::<Vec<_>>();
        assert!(!ref_rooms.contains(&"!hidden-vault:example.org"));
        assert_eq!(
            ref_rooms,
            vec![
                "!invited-room:example.org",
                "!joined-ok:example.org",
                "!left-room:example.org",
            ]
        );
    }

    #[tokio::test]
    async fn account_emoticon_state_uses_targeted_single_state_fallback_without_full_room_state() {
        use matrix_sdk::ruma::{RoomVersionId, events::room::member::MembershipState, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{
            JoinedRoomBuilder, SyncResponseBuilder, event_factory::EventFactory,
        };
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path, path_regex, query_param},
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("mock user id").to_owned();

        let local_room_id = room_id!("!local-room:example.org");
        let remote_room_id = room_id!("!remote-room:example.org");

        let local_events = EventFactory::new().room(local_room_id).sender(&own_user_id);
        let remote_events = EventFactory::new()
            .room(remote_room_id)
            .sender(&own_user_id);

        let mut sync_builder = SyncResponseBuilder::new();
        sync_builder
            .add_joined_room(
                JoinedRoomBuilder::new(local_room_id)
                    .add_state_event(local_events.create(&own_user_id, RoomVersionId::V1))
                    .add_state_event(
                        local_events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    )
                    .add_state_event(raw_sync_state(
                        "m.room.name",
                        "",
                        1,
                        &own_user_id,
                        json!({ "name": "Local Lounge" }),
                    ))
                    .add_state_event(raw_sync_state(
                        "m.room.avatar",
                        "",
                        2,
                        &own_user_id,
                        json!({ "url": "mxc://example.org/lounge-avatar" }),
                    ))
                    // Unnamed default pack (`state_key == ""`) present locally.
                    .add_state_event(raw_sync_state(
                        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                        "",
                        10,
                        &own_user_id,
                        json!({
                            "images": { "hi": { "url": "mxc://example.org/hi", "body": "hi" } },
                        }),
                    ))
                    // Shadowed local legacy pack (v1.19 tombstone ts=200 >= ponies ts=100).
                    .add_state_event(raw_sync_state(
                        crate::room::LEGACY_ROOM_EMOTES_EVENT_TYPE,
                        "shadowed",
                        100,
                        &own_user_id,
                        json!({
                            "pack": { "display_name": "Dead" },
                            "images": { "x": { "url": "mxc://example.org/x" } },
                        }),
                    ))
                    .add_state_event(raw_sync_state(
                        crate::room::ROOM_IMAGE_PACK_EVENT_TYPE,
                        "shadowed",
                        200,
                        &own_user_id,
                        json!({}),
                    ))
                    // Legacy-only tombstone (`im.ponies.room_emotes == {}`) must NOT trigger server fallback retries.
                    .add_state_event(raw_sync_state(
                        crate::room::LEGACY_ROOM_EMOTES_EVENT_TYPE,
                        "legacy-tombstone",
                        250,
                        &own_user_id,
                        json!({}),
                    )),
            )
            .add_joined_room(
                JoinedRoomBuilder::new(remote_room_id)
                    .add_state_event(remote_events.create(&own_user_id, RoomVersionId::V1))
                    .add_state_event(
                        remote_events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    )
                    .add_state_event(raw_sync_state(
                        crate::room::TUNGSTN_EMOJI_META_EVENT_TYPE,
                        "te_alpha",
                        70,
                        &own_user_id,
                        json!({
                            "emoji_id": "te_alpha",
                            "pack_ref": {
                                "room_id": "!remote-room:example.org",
                                "pack_state_key": "alpha",
                                "image_key": "a"
                            },
                            "shortcode": "a",
                            "sha256": "base64:alpha",
                            "mime": "image/png",
                            "deleted": false
                        }),
                    )),
            );

        server
            .mock_sync()
            .ok_and_run(&client, |builder| {
                *builder = sync_builder;
            })
            .await;

        // Full-room `/state` MUST NEVER be called by `get_account_emoticon_state`.
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/.*/state$"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;

        // Local room must NOT receive ANY state requests (including for legacy-only tombstones).
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/!local-room:example\.org/state/.*$",
            ))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;

        let not_found = || {
            ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "State event not found",
            }))
        };

        // `"alpha"` resolves on first targeted lookup (`m.room.image_pack`, full `?format=event` response) and short-circuits.
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/m.room.image_pack/alpha",
            ))
            .and(query_param("format", "event"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "type": "m.room.image_pack",
                "state_key": "alpha",
                "origin_server_ts": 50,
                "sender": own_user_id.as_str(),
                "event_id": "$alpha:example.org",
                "content": {
                    "pack": { "display_name": "Remote Alpha" },
                    "images": { "a": { "url": "mxc://example.org/a", "body": "a" } }
                }
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/m.image_pack/alpha",
            ))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;

        // `"beta"` 404s on `m.room.image_pack`, resolves on `m.image_pack` using bare content (older server ignoring `?format=event`), and short-circuits before ponies.
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/m.room.image_pack/beta",
            ))
            .and(query_param("format", "event"))
            .respond_with(not_found())
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/m.image_pack/beta",
            ))
            .and(query_param("format", "event"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "pack": { "display_name": "Remote Beta" },
                "images": { "b": { "url": "mxc://example.org/b" } }
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/im.ponies.room_emotes/beta",
            ))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount(&server)
            .await;

        // `"dead"` has a newer `m.room.image_pack` tombstone (ts=150) shadowing `im.ponies.room_emotes` (ts=100).
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/m.room.image_pack/dead",
            ))
            .and(query_param("format", "event"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "type": "m.room.image_pack",
                "state_key": "dead",
                "origin_server_ts": 150,
                "sender": own_user_id.as_str(),
                "event_id": "$dead-tomb:example.org",
                "content": {}
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/m.image_pack/dead",
            ))
            .and(query_param("format", "event"))
            .respond_with(not_found())
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v3/rooms/!remote-room:example.org/state/im.ponies.room_emotes/dead",
            ))
            .and(query_param("format", "event"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "type": "im.ponies.room_emotes",
                "state_key": "dead",
                "origin_server_ts": 100,
                "sender": own_user_id.as_str(),
                "event_id": "$dead-old:example.org",
                "content": {
                    "pack": { "display_name": "Dead" },
                    "images": { "d": { "url": "mxc://example.org/d" } }
                }
            })))
            .expect(1)
            .mount(&server)
            .await;

        mount_account_data_store(
            &server,
            vec![
                (
                    super::IMAGE_PACK_ROOMS_EVENT_TYPE,
                    json!({
                        "rooms": {
                            "!local-room:example.org": {
                                "": {},
                                "legacy-tombstone": {},
                                "shadowed": {}
                            },
                            "!remote-room:example.org": { "alpha": {}, "dead": {} }
                        }
                    }),
                ),
                (
                    super::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE,
                    json!({
                        "rooms": {
                            "!remote-room:example.org": { "alpha": {}, "beta": {} }
                        }
                    }),
                ),
            ],
        )
        .await;

        let ctx = GlobalPackTestContext::new();
        ctx.register_client("client-a", client);

        let state = ctx
            .manager
            .get_account_emoticon_state("client-a")
            .await
            .expect("global packs should resolve locally and via targeted state fallback");

        let resolved = state
            .global_packs
            .iter()
            .map(|entry| {
                (
                    entry.room_id.as_str(),
                    entry.pack_state_key.as_str(),
                    entry.pack.name.as_str(),
                    entry.pack.avatar_url.as_deref(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            resolved,
            vec![
                (
                    "!local-room:example.org",
                    "",
                    "Local Lounge",
                    Some("mxc://example.org/lounge-avatar"),
                ),
                ("!remote-room:example.org", "alpha", "Remote Alpha", None),
                ("!remote-room:example.org", "beta", "Remote Beta", None),
            ]
        );
        // Sidecars from local room store should be included once (not duplicated for alpha+beta).
        assert_eq!(state.emoji_meta.len(), 1);
        assert_eq!(state.emoji_meta[0].emoji_id, "te_alpha");
        assert_eq!(
            state.global_packs[1].pack.emoticons[0].emoji_id.as_deref(),
            Some("te_alpha")
        );
    }

    #[tokio::test]
    async fn account_emoticon_state_bounds_targeted_server_fallbacks_per_request() {
        use matrix_sdk::ruma::{RoomVersionId, events::room::member::MembershipState, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path_regex},
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("mock user id").to_owned();
        let room_id = room_id!("!many-packs:example.org");
        let events = EventFactory::new().room(room_id).sender(&own_user_id);

        let room = JoinedRoomBuilder::new(room_id)
            .add_state_event(events.create(&own_user_id, RoomVersionId::V1))
            .add_state_event(
                events
                    .member(&own_user_id)
                    .membership(MembershipState::Join),
            );
        server.sync_room(&client, room).await;

        let total_packs = super::MAX_GLOBAL_PACK_SERVER_FALLBACKS + 5;
        let mut pack_refs = serde_json::Map::new();
        for idx in 0..total_packs {
            pack_refs.insert(format!("pack-{idx:02}"), json!({}));
        }

        mount_account_data_store(
            &server,
            vec![(
                super::IMAGE_PACK_ROOMS_EVENT_TYPE,
                json!({
                    "rooms": {
                        "!many-packs:example.org": serde_json::Value::Object(pack_refs)
                    }
                }),
            )],
        )
        .await;

        // Every targeted `m.room.image_pack/{key}` succeeds (1 request per fallback pack);
        // wiremock enforces at most MAX_GLOBAL_PACK_SERVER_FALLBACKS requests.
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/!many-packs:example\.org/state/m\.room\.image_pack/pack-[0-9]+$",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "pack": { "display_name": "Remote" },
                "images": { "x": { "url": "mxc://example.org/x" } }
            })))
            .expect(super::MAX_GLOBAL_PACK_SERVER_FALLBACKS as u64)
            .mount(&server)
            .await;

        let ctx = GlobalPackTestContext::new();
        ctx.register_client("client-a", client);

        let state = ctx
            .manager
            .get_account_emoticon_state("client-a")
            .await
            .expect("bounded global pack fallback should succeed");

        assert_eq!(
            state.global_packs.len(),
            super::MAX_GLOBAL_PACK_SERVER_FALLBACKS
        );
    }

    #[tokio::test]
    async fn add_and_remove_global_pack_uses_sdk_and_cleans_legacy_emote_rooms() {
        use matrix_sdk::ruma::{RoomVersionId, events::room::member::MembershipState, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("mock user id").to_owned();
        let room_a = room_id!("!room-a:example.org");
        let events = EventFactory::new().room(room_a).sender(&own_user_id);
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_a)
                    .add_state_event(events.create(&own_user_id, RoomVersionId::V1))
                    .add_state_event(
                        events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    ),
            )
            .await;

        let store = mount_account_data_store(
            &server,
            vec![(
                super::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE,
                json!({
                    "rooms": {
                        "!room-a:example.org": { "cats": {} },
                        "!room-b:example.org": { "keep": {} }
                    }
                }),
            )],
        )
        .await;

        let ctx = GlobalPackTestContext::new();
        ctx.register_client("client-a", client);

        // Add via `set_image_pack_enabled_globally`.
        ctx.manager
            .add_global_emoticon_pack("client-a", "!room-a:example.org", "cats")
            .await
            .expect("adding global pack for joined room should succeed");

        assert_eq!(
            store.lock().get(super::IMAGE_PACK_ROOMS_EVENT_TYPE),
            Some(&json!({
                "rooms": {
                    "!room-a:example.org": { "cats": {} }
                }
            }))
        );

        // Remove must remove from BOTH `m.image_pack.rooms` and legacy `im.ponies.emote_rooms`.
        ctx.manager
            .remove_global_emoticon_pack("client-a", "!room-a:example.org", "cats")
            .await
            .expect("removing global pack should succeed");

        assert_eq!(
            store.lock().get(super::IMAGE_PACK_ROOMS_EVENT_TYPE),
            Some(&json!({ "rooms": {} }))
        );
        assert_eq!(
            store
                .lock()
                .get(super::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE),
            Some(&json!({
                "rooms": {
                    "!room-b:example.org": { "keep": {} }
                }
            }))
        );

        // Removing a pack when `im.ponies.emote_rooms` is absent must not create it.
        store
            .lock()
            .remove(super::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE);
        ctx.manager
            .remove_global_emoticon_pack("client-a", "!room-b:example.org", "keep")
            .await
            .expect("removing when legacy event absent should succeed");
        assert!(
            !store
                .lock()
                .contains_key(super::LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE)
        );
    }

    #[tokio::test]
    async fn add_global_emoticon_pack_rejects_vault_and_non_joined_rooms() {
        use matrix_sdk::ruma::{RoomVersionId, events::room::member::MembershipState, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{
            InvitedRoomBuilder, JoinedRoomBuilder, LeftRoomBuilder, SyncResponseBuilder,
            event_factory::EventFactory,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own_user_id = client.user_id().expect("mock user id").to_owned();

        let vault_id = room_id!("!vault:example.org");
        let invited_id = room_id!("!invited:example.org");
        let left_id = room_id!("!left:example.org");

        let vault_events = EventFactory::new().room(vault_id).sender(&own_user_id);
        let left_events = EventFactory::new().room(left_id).sender(&own_user_id);

        let mut sync_builder = SyncResponseBuilder::new();
        sync_builder
            .add_joined_room(
                JoinedRoomBuilder::new(vault_id)
                    .add_state_event(vault_events.create(&own_user_id, RoomVersionId::V1))
                    .add_state_event(
                        vault_events
                            .member(&own_user_id)
                            .membership(MembershipState::Join),
                    ),
            )
            .add_invited_room(InvitedRoomBuilder::new(invited_id))
            .add_left_room(
                LeftRoomBuilder::new(left_id).add_state_bulk([left_events
                    .create(&own_user_id, RoomVersionId::V1)
                    .into_raw_sync_state()]),
            );

        server
            .mock_sync()
            .ok_and_run(&client, |builder| {
                *builder = sync_builder;
            })
            .await;

        let store = mount_account_data_store(&server, Vec::new()).await;

        let ctx = GlobalPackTestContext::new();
        let session = ctx.register_client("client-a", client);
        session.add_hidden_vault_room(vault_id.to_owned());

        for (rejected_room, label) in [
            ("!vault:example.org", "hidden vault room"),
            ("!invited:example.org", "invited room"),
            ("!left:example.org", "left room"),
            ("!unknown:example.org", "unknown room"),
        ] {
            let err = ctx
                .manager
                .add_global_emoticon_pack("client-a", rejected_room, "pack")
                .await
                .expect_err(&format!("add_global_emoticon_pack must reject {label}"));
            assert!(
                !err.to_string().is_empty(),
                "error message for {label} should be descriptive"
            );
        }

        assert!(
            store.lock().is_empty(),
            "rejected global pack additions must never mutate account data"
        );
    }
}

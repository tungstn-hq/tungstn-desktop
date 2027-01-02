//! Account-level soundboard orchestration: personal vault lifecycle, subscriptions,
//! preferences, room/Space aggregation, verified disk caching, and prefetch.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use matrix_sdk::{
    Room as MatrixRoom, RoomState,
    deserialized_responses::RawAnySyncOrStrippedState,
    ruma::{
        OwnedRoomId, OwnedUserId, UserId,
        api::client::{
            room::{
                Visibility as MatrixVisibility,
                create_room::v3::{
                    CreationContent, Request as MatrixCreateRoomRequest, RoomPreset,
                },
            },
            state::get_state_event_for_key,
        },
        events::{
            AnyGlobalAccountDataEventContent, GlobalAccountDataEventType, InitialStateEvent,
            StateEventType,
            room::{
                EncryptedFile,
                guest_access::{GuestAccess, RoomGuestAccessEventContent},
                history_visibility::{HistoryVisibility, RoomHistoryVisibilityEventContent},
            },
        },
        serde::Raw,
    },
};
use mime::Mime;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tungstn_ipc_types::{
    AccountSoundboardState, RoomSoundboardPolicy, RoomSoundboardState, SharedSoundboardPackResult,
    SoundboardPack, SoundboardPackScope, SoundboardPreferences, SoundboardPrefetchItem,
    SoundboardPrefetchResult, SoundboardShareInviteFailure, SubscribedSoundboardPackRef,
};

use crate::{
    client::{ClientManager, ClientSession, PendingVaultRoomGuard},
    error::{CoreError, Result, SoundboardErrorCode},
    event_bus::{AppEvent, EventBus},
    media::validated_mxc,
    room::{
        AddSoundboardSoundInput, RoomHandle, UpdateSoundboardSoundInput,
        soundboard::{
            can_edit_room_soundboard_for_scope, fetch_single_pack_content,
            find_local_encrypted_soundboard_file, find_remote_encrypted_soundboard_file,
            prepare_pack_avatar, read_local_room_soundboard_packs, send_pack_content_for_room,
            validate_create_pack_metadata,
        },
    },
    soundboard::{
        ACTIVE_SOUNDBOARD_WRITE_PROTOCOL, MAX_SOUNDBOARD_SHARE_INVITES,
        PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE, PERSONAL_VAULT_LOW_PRIORITY_ORDER,
        PERSONAL_VAULT_ROOM_NAME, PERSONAL_VAULT_ROOM_TOPIC, PersonalSoundboardRoomsData,
        SHARED_SOUNDBOARD_ROOM_TOPIC, SHARED_SOUNDBOARD_ROOM_TYPE, SOUNDBOARD_EXT_SHARED_ROOM_ID,
        SOUNDBOARD_PREFERENCES_EVENT_TYPE, SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE,
        SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE, SoundboardWriteProtocol, VaultResolution,
        VaultRoomObservedState, add_soundboard_room_ref, apply_personal_soundboard_rooms,
        apply_soundboard_preferences, merge_soundboard_rooms_account_data,
        parse_personal_soundboard_rooms, parse_sha256_digest, parse_soundboard_pack,
        parse_soundboard_preferences, parse_soundboard_room_refs, prepare_shared_pack_content,
        remove_soundboard_room_entries, remove_soundboard_room_ref, resolve_vault_state,
        set_pack_shared_room_id, strip_control_chars,
    },
    soundboard_cache::{
        CachedSoundboardAudio, InFlightAcquire, SoundboardCache, SoundboardDownloadPriority,
        fetch_and_decrypt_soundboard_audio, fetch_soundboard_audio,
        fetch_soundboard_audio_with_priority,
    },
    soundboard_defaults::{
        BUILTIN_SOUNDBOARD_ROOM_ID, builtin_soundboard_packs, find_builtin_clip_by_mxc,
        find_builtin_clip_by_sha256, is_builtin_soundboard_mxc, read_builtin_soundboard_audio,
    },
};

/// Maximum number of unique clips queued by a single `prefetch_soundboard_pack` call.
const MAX_PREFETCH_BATCH_ITEMS: usize = 64;
/// Account-scoped persistence file caching lazy homeserver uploads for built-in clips.
const BUILTIN_UPLOADS_FILENAME: &str = "soundboard-builtin-uploads.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct BuiltinSoundboardUploadsFile {
    version: u32,
    homeserver: String,
    uploads: BTreeMap<String, BuiltinSoundboardUploadEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BuiltinSoundboardUploadEntry {
    sha256: String,
    mxc: String,
}

fn read_cached_builtin_upload_mxc(
    cache_path: &Path,
    homeserver: &str,
    shortcode: &str,
    expected_sha256: &str,
) -> Option<String> {
    let raw = fs::read(cache_path).ok()?;
    let parsed: BuiltinSoundboardUploadsFile = serde_json::from_slice(&raw).ok()?;
    if parsed.homeserver != homeserver {
        return None;
    }
    let entry = parsed.uploads.get(shortcode)?;
    if entry.sha256 != expected_sha256 {
        return None;
    }
    validated_mxc(&entry.mxc).map(ToOwned::to_owned)
}

fn load_builtin_uploads_for_homeserver(
    cache_path: &Path,
    homeserver: &str,
) -> BuiltinSoundboardUploadsFile {
    fs::read(cache_path)
        .ok()
        .and_then(|raw| serde_json::from_slice::<BuiltinSoundboardUploadsFile>(&raw).ok())
        .filter(|parsed| parsed.homeserver == homeserver)
        .unwrap_or_else(|| BuiltinSoundboardUploadsFile {
            version: 1,
            homeserver: homeserver.to_owned(),
            uploads: BTreeMap::new(),
        })
}

fn global_account_data_type(event_type: &str) -> GlobalAccountDataEventType {
    GlobalAccountDataEventType::from(event_type.to_owned())
}

fn parse_raw_object_optional(
    raw: Option<Raw<AnyGlobalAccountDataEventContent>>,
) -> Result<Option<Map<String, Value>>> {
    let Some(content) = raw else {
        return Ok(None);
    };
    let value = content.deserialize_as::<Value>()?;
    Ok(Some(value.as_object().cloned().unwrap_or_default()))
}

async fn fetch_account_data_optional_authoritative(
    session: &ClientSession,
    event_type: &str,
) -> Result<Option<Map<String, Value>>> {
    let raw = session
        .client
        .account()
        .fetch_account_data(global_account_data_type(event_type))
        .await?;
    parse_raw_object_optional(raw)
}

async fn fetch_account_data_authoritative(
    session: &ClientSession,
    event_type: &str,
) -> Result<Map<String, Value>> {
    Ok(
        fetch_account_data_optional_authoritative(session, event_type)
            .await?
            .unwrap_or_default(),
    )
}

async fn fetch_account_data_optional_best_effort(
    session: &ClientSession,
    event_type: &str,
) -> Result<Option<Map<String, Value>>> {
    let kind = global_account_data_type(event_type);
    match session
        .client
        .account()
        .fetch_account_data(kind.clone())
        .await
    {
        Ok(raw) => parse_raw_object_optional(raw),
        Err(error) => {
            tracing::warn!(
                client_id = %session.id,
                event_type,
                %error,
                "Failed to fetch soundboard account data from homeserver; falling back to local store"
            );
            let local = session.client.account().account_data_raw(kind).await?;
            parse_raw_object_optional(local)
        }
    }
}

pub(super) async fn fetch_account_data_best_effort(
    session: &ClientSession,
    event_type: &str,
) -> Result<Map<String, Value>> {
    Ok(fetch_account_data_optional_best_effort(session, event_type)
        .await?
        .unwrap_or_default())
}

async fn set_account_data_map(
    session: &ClientSession,
    event_type: &str,
    content: Map<String, Value>,
) -> Result<()> {
    let raw = Raw::<AnyGlobalAccountDataEventContent>::from_json_string(serde_json::to_string(
        &Value::Object(content),
    )?)?
    .cast_unchecked();
    session
        .client
        .account()
        .set_account_data_raw(global_account_data_type(event_type), raw)
        .await?;
    Ok(())
}

pub(super) async fn fetch_soundboard_rooms_best_effort(
    session: &ClientSession,
) -> Result<Map<String, Value>> {
    let stable =
        fetch_account_data_optional_best_effort(session, SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE)
            .await?;
    if stable.is_some() {
        return Ok(merge_soundboard_rooms_account_data(stable, None));
    }
    let unstable =
        fetch_account_data_optional_best_effort(session, SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE)
            .await?;
    Ok(merge_soundboard_rooms_account_data(None, unstable))
}

async fn fetch_soundboard_rooms_authoritative(
    session: &ClientSession,
) -> Result<Map<String, Value>> {
    let stable =
        fetch_account_data_optional_authoritative(session, SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE)
            .await?;
    if stable.is_some() {
        return Ok(merge_soundboard_rooms_account_data(stable, None));
    }
    let unstable =
        fetch_account_data_optional_authoritative(session, SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE)
            .await?;
    Ok(merge_soundboard_rooms_account_data(None, unstable))
}

async fn set_soundboard_rooms_map(
    session: &ClientSession,
    content: Map<String, Value>,
) -> Result<()> {
    set_soundboard_rooms_map_with_protocol(session, content, ACTIVE_SOUNDBOARD_WRITE_PROTOCOL).await
}

async fn set_soundboard_rooms_map_with_protocol(
    session: &ClientSession,
    content: Map<String, Value>,
    protocol: SoundboardWriteProtocol,
) -> Result<()> {
    for event_type in protocol.soundboard_rooms_write_event_types() {
        set_account_data_map(session, event_type, content.clone()).await?;
    }
    if protocol == SoundboardWriteProtocol::StableOnly
        && let Ok(Some(mut stale_unstable)) =
            fetch_account_data_optional_authoritative(session, SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE)
                .await
        && !parse_soundboard_room_refs(&stale_unstable).is_empty()
    {
        stale_unstable.insert("rooms".to_owned(), Value::Object(Map::new()));
        set_account_data_map(
            session,
            SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE,
            stale_unstable,
        )
        .await?;
    }
    Ok(())
}

fn build_shared_soundboard_room_create_request(
    display_name: &str,
) -> Result<MatrixCreateRoomRequest> {
    let mut request = MatrixCreateRoomRequest::new();
    let cleaned_name = strip_control_chars(display_name);
    let room_name = if cleaned_name.is_empty() {
        "Soundboard".to_owned()
    } else {
        format!("Soundboard: {cleaned_name}")
    };
    request.name = Some(room_name);
    request.topic = Some(SHARED_SOUNDBOARD_ROOM_TOPIC.to_owned());
    request.visibility = MatrixVisibility::Private;
    request.preset = Some(RoomPreset::PrivateChat);
    let creation_content: CreationContent =
        serde_json::from_value(json!({ "type": SHARED_SOUNDBOARD_ROOM_TYPE }))?;
    request.creation_content = Some(Raw::new(&creation_content)?);
    request.initial_state.push(
        InitialStateEvent::with_empty_state_key(RoomHistoryVisibilityEventContent::new(
            HistoryVisibility::Joined,
        ))
        .to_raw_any(),
    );
    request.initial_state.push(
        InitialStateEvent::with_empty_state_key(RoomGuestAccessEventContent::new(
            GuestAccess::Forbidden,
        ))
        .to_raw_any(),
    );

    // Use `power_level_content_override` without a `users` map so Matrix automatically grants
    // full power levels to the creator on room versions v1-v11 AND complies with MSC4289
    // privileged-creator rules on room version v12 (which rejects `users: { creator: 100 }`
    // with HTTP 403 `M_FORBIDDEN`), while keeping invited members read-only (`users_default: 0`,
    // `state_default: 50`).
    request.power_level_content_override = Some(serde_json::from_value(json!({
        "state_default": 50,
        "users_default": 0,
    }))?);
    Ok(request)
}

async fn room_create_type_matches_shared_soundboard(room: &MatrixRoom) -> bool {
    if let Some(room_type) = room.room_type() {
        return room_type.as_str() == SHARED_SOUNDBOARD_ROOM_TYPE;
    }
    if let Ok(Some(raw)) = room.get_state_event(StateEventType::RoomCreate, "").await {
        let value = match raw {
            RawAnySyncOrStrippedState::Sync(sync_raw) => sync_raw.deserialize_as::<Value>().ok(),
            RawAnySyncOrStrippedState::Stripped(stripped_raw) => {
                stripped_raw.deserialize_as::<Value>().ok()
            }
        };
        if let Some(content_type) = value
            .as_ref()
            .and_then(|ev| ev.get("content"))
            .and_then(|c| c.get("type"))
            .and_then(Value::as_str)
        {
            return content_type == SHARED_SOUNDBOARD_ROOM_TYPE;
        }
        // `m.room.create` is synced locally and explicitly has no `type` field -> untyped room.
        if value.is_some() {
            return false;
        }
    }
    // Local store has not synced `m.room.create` yet: query the homeserver authoritatively.
    let request = get_state_event_for_key::v3::Request::new(
        room.room_id().to_owned(),
        StateEventType::RoomCreate,
        String::new(),
    );
    let Ok(response) = room.client().send(request).await else {
        return false;
    };
    serde_json::from_str::<Value>(response.event_or_content.get())
        .ok()
        .and_then(|content| {
            content
                .get("type")
                .or_else(|| content.get("content").and_then(|c| c.get("type")))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .as_deref()
        == Some(SHARED_SOUNDBOARD_ROOM_TYPE)
}

async fn is_verified_shared_soundboard_room(
    session: &ClientSession,
    candidate: &MatrixRoom,
) -> bool {
    // Never reuse any encrypted room (or a room whose synced type is not our shared-pack type).
    if candidate.encryption_state().is_encrypted() {
        return false;
    }
    if let Some(room_type) = candidate.room_type()
        && room_type.as_str() != SHARED_SOUNDBOARD_ROOM_TYPE
    {
        return false;
    }

    // Immediate pre-`/sync` repeat shares of a room just created by this process via
    // `build_shared_soundboard_room_create_request` may reuse it even before `/sync` delivers
    // `m.room.create` and `m.room.encryption` absence.
    if session.is_created_shared_soundboard_room(candidate.room_id()) {
        return true;
    }

    // For persisted or externally-modified `shared_room_id` pointers, fail closed unless BOTH:
    // 1. Encryption is confirmed disabled (`Ok(false)` — rejects encrypted and unknown states), and
    // 2. Immutable `m.room.create.type` equals `SHARED_SOUNDBOARD_ROOM_TYPE`.
    if !matches!(
        crate::room::confirmed_room_encryption(candidate).await,
        Ok(false)
    ) {
        return false;
    }
    room_create_type_matches_shared_soundboard(candidate).await
}

fn sanitize_share_invite_error(error: &CoreError) -> String {
    match error {
        CoreError::MatrixApi { kind, .. } => match kind.as_str() {
            "M_FORBIDDEN" => "Permission denied".to_owned(),
            "M_NOT_FOUND" => "User not found".to_owned(),
            "M_LIMIT_EXCEEDED" => "Rate limited by homeserver".to_owned(),
            _ => "Could not invite user".to_owned(),
        },
        CoreError::MatrixRateLimited { .. } => "Rate limited by homeserver".to_owned(),
        CoreError::UserAlreadyInRoom(_) => "User is already in the shared pack room".to_owned(),
        CoreError::UserAlreadyInvited(_) => "User is already invited".to_owned(),
        _ => "Could not invite user".to_owned(),
    }
}

async fn room_create_origin_server_ts(room: &MatrixRoom) -> Option<u64> {
    let raw = room
        .get_state_event(StateEventType::RoomCreate, "")
        .await
        .ok()
        .flatten()?;
    match raw {
        RawAnySyncOrStrippedState::Sync(sync_raw) => {
            sync_raw.get_field::<u64>("origin_server_ts").ok().flatten()
        }
        RawAnySyncOrStrippedState::Stripped(_) => None,
    }
}

pub(super) async fn observe_vault_rooms(
    session: &ClientSession,
    personal_rooms: &PersonalSoundboardRoomsData,
) -> VaultResolution {
    let mut observations = Vec::with_capacity(personal_rooms.room_ids.len());
    for room_id in &personal_rooms.room_ids {
        let state = match OwnedRoomId::try_from(room_id.as_str())
            .ok()
            .and_then(|owned| session.known_room(&owned))
        {
            Some(room) if room.state() == RoomState::Joined => VaultRoomObservedState::Joined {
                create_origin_server_ts: room_create_origin_server_ts(&room).await,
            },
            _ => VaultRoomObservedState::LeftOrMissing,
        };
        observations.push((room_id.clone(), state));
    }
    resolve_vault_state(&observations)
}

fn build_personal_vault_create_request() -> MatrixCreateRoomRequest {
    let mut request = MatrixCreateRoomRequest::new();
    request.name = Some(PERSONAL_VAULT_ROOM_NAME.to_owned());
    request.topic = Some(PERSONAL_VAULT_ROOM_TOPIC.to_owned());
    request.visibility = MatrixVisibility::Private;
    request.preset = Some(RoomPreset::PrivateChat);
    // Keep creation_content omitted (standard untyped room) and intentionally unencrypted
    // so non-Tungstn Matrix clients treat it cleanly as a regular low-priority room.
    request.initial_state.push(
        InitialStateEvent::with_empty_state_key(RoomHistoryVisibilityEventContent::new(
            HistoryVisibility::Joined,
        ))
        .to_raw_any(),
    );
    request.initial_state.push(
        InitialStateEvent::with_empty_state_key(RoomGuestAccessEventContent::new(
            GuestAccess::Forbidden,
        ))
        .to_raw_any(),
    );
    request
}

async fn create_personal_vault_room(
    session: &ClientSession,
    events: &EventBus,
) -> Result<(MatrixRoom, PendingVaultRoomGuard)> {
    let request = build_personal_vault_create_request();
    let created_room = session.client.create_room(request).await?;
    let room_id = created_room.room_id().to_owned();

    // Pin hidden immediately so neither a concurrent account-state refresh nor a stale
    // `com.tungstn.soundboard.personal_rooms` sync can unhide this room mid-provisioning.
    let pending_guard = session.pin_pending_vault_room(room_id.clone());
    // Emit an immediate removal in case `/sync` projected the room before `/createRoom` returned.
    events.emit(AppEvent::RoomListEntryRemoved {
        client_id: session.id.clone(),
        room_id: room_id.to_string(),
    });

    if let Err(error) = created_room
        .set_is_low_priority(true, Some(PERSONAL_VAULT_LOW_PRIORITY_ORDER))
        .await
    {
        tracing::warn!(
            client_id = %session.id,
            room_id = %room_id,
            %error,
            "Failed to tag personal soundboard vault room as m.lowpriority"
        );
    }

    Ok((created_room, pending_guard))
}

fn resolve_joined_non_vault_room(session: &ClientSession, room_id: &str) -> Result<MatrixRoom> {
    let parsed = OwnedRoomId::try_from(room_id)
        .map_err(|_| CoreError::msg(format!("Invalid room ID: {room_id}")))?;
    let room = session
        .known_room(&parsed)
        .filter(|room| {
            room.state() == RoomState::Joined && !session.is_hidden_vault_room(room.room_id())
        })
        .ok_or_else(|| CoreError::msg(format!("Room not found: {room_id}")))?;
    Ok(room)
}

fn resolve_joined_vault_room(session: &ClientSession, room_id: &str) -> Result<MatrixRoom> {
    let parsed = OwnedRoomId::try_from(room_id)
        .map_err(|_| CoreError::msg(format!("Invalid vault room ID: {room_id}")))?;
    let room = session
        .known_room(&parsed)
        .filter(|room| room.state() == RoomState::Joined)
        .ok_or_else(|| {
            CoreError::msg(format!(
                "Personal soundboard vault room not joined: {room_id}"
            ))
        })?;
    Ok(room)
}

async fn find_vault_room_for_pack(
    session: &ClientSession,
    resolution: &VaultResolution,
    pack_key: &str,
) -> Result<MatrixRoom> {
    let mut candidate_ids = Vec::with_capacity(resolution.joined_vault_room_ids.len());
    if let Some(default_id) = &resolution.default_vault_room_id {
        candidate_ids.push(default_id.as_str());
    }
    for room_id in &resolution.joined_vault_room_ids {
        if resolution.default_vault_room_id.as_deref() != Some(room_id.as_str()) {
            candidate_ids.push(room_id.as_str());
        }
    }

    for room_id in candidate_ids {
        let Ok(room) = resolve_joined_vault_room(session, room_id) else {
            continue;
        };
        let handle = RoomHandle::from_matrix_room(&session.id, room.clone());
        if handle
            .soundboard()
            .pack_by_key(pack_key, SoundboardPackScope::Personal)
            .await?
            .is_some()
        {
            return Ok(room);
        }
    }

    Err(CoreError::msg(format!(
        "Personal soundboard pack '{pack_key}' not found"
    )))
}

pub(super) async fn collect_personal_packs(
    session: &ClientSession,
    resolution: &VaultResolution,
) -> Result<Vec<SoundboardPack>> {
    let mut packs = Vec::new();
    for room_id in &resolution.joined_vault_room_ids {
        let Ok(room) = resolve_joined_vault_room(session, room_id) else {
            continue;
        };
        let handle = RoomHandle::from_matrix_room(&session.id, room);
        let mut room_packs = handle
            .soundboard()
            .packs(SoundboardPackScope::Personal)
            .await?;
        packs.append(&mut room_packs);
    }
    packs.sort_by(|left, right| {
        let left_is_default = resolution.default_vault_room_id.as_deref() == Some(&left.room_id);
        let right_is_default = resolution.default_vault_room_id.as_deref() == Some(&right.room_id);
        right_is_default
            .cmp(&left_is_default)
            .then_with(|| left.pack_key.cmp(&right.pack_key))
            .then_with(|| left.room_id.cmp(&right.room_id))
    });
    Ok(packs)
}

pub(super) async fn collect_subscribed_packs(
    session: &ClientSession,
    subscribed_refs: &[SubscribedSoundboardPackRef],
) -> Vec<SoundboardPack> {
    let mut keys_by_room: HashMap<&str, HashSet<&str>> = HashMap::new();
    for pack_ref in subscribed_refs {
        keys_by_room
            .entry(pack_ref.room_id.as_str())
            .or_default()
            .insert(pack_ref.pack_key.as_str());
    }

    let mut packs = Vec::new();
    for (room_id, wanted_keys) in keys_by_room {
        let Ok(owned) = OwnedRoomId::try_from(room_id) else {
            continue;
        };
        let Some(room) = session
            .known_room(&owned)
            .filter(|room| room.state() == RoomState::Joined)
        else {
            continue;
        };
        let handle = RoomHandle::from_matrix_room(&session.id, room);
        match handle
            .soundboard()
            .packs(SoundboardPackScope::Subscribed)
            .await
        {
            Ok(room_packs) => {
                packs.extend(
                    room_packs
                        .into_iter()
                        .filter(|pack| wanted_keys.contains(pack.pack_key.as_str())),
                );
            }
            Err(error) => {
                tracing::debug!(
                    client_id = %session.id,
                    room_id,
                    %error,
                    "Skipping unavailable subscribed soundboard room"
                );
            }
        }
    }

    packs.sort_by(|left, right| {
        left.room_id
            .cmp(&right.room_id)
            .then_with(|| left.pack_key.cmp(&right.pack_key))
    });
    packs
}

pub(super) fn filter_non_vault_refs(
    all_refs: Vec<SubscribedSoundboardPackRef>,
    vault_room_ids: &HashSet<String>,
) -> Vec<SubscribedSoundboardPackRef> {
    let mut filtered = all_refs
        .into_iter()
        .filter(|pack_ref| !vault_room_ids.contains(&pack_ref.room_id))
        .collect::<Vec<_>>();
    filtered.sort_by(|left, right| {
        left.room_id
            .cmp(&right.room_id)
            .then_with(|| left.pack_key.cmp(&right.pack_key))
    });
    filtered
}

impl ClientManager {
    fn soundboard_store_path(&self, session: &ClientSession) -> Result<PathBuf> {
        crate::auth::session_store_path(&self.data_dir, &session.id, session.store_id.as_ref())
    }

    fn soundboard_cache_for_session(&self, session: &ClientSession) -> Result<SoundboardCache> {
        Ok(SoundboardCache::new(&self.soundboard_store_path(session)?))
    }

    pub(super) fn sync_session_hidden_vault_rooms(
        &self,
        session: &ClientSession,
        personal_rooms: &PersonalSoundboardRoomsData,
    ) {
        let next = personal_rooms
            .room_ids
            .iter()
            .filter_map(|id| OwnedRoomId::try_from(id.as_str()).ok())
            .collect::<HashSet<_>>();
        let (newly_hidden, _) = session.replace_hidden_vault_rooms(next);
        for room_id in newly_hidden {
            self.events.emit(AppEvent::RoomListEntryRemoved {
                client_id: session.id.clone(),
                room_id: room_id.to_string(),
            });
        }
    }

    /// Return the account's full soundboard state: personal vault status & packs,
    /// subscribed room packs, and synced preferences.
    pub async fn get_account_soundboard_state(
        &self,
        client_id: &str,
    ) -> Result<AccountSoundboardState> {
        let session = self.resolve_session(Some(client_id))?;
        let personal_raw =
            fetch_account_data_best_effort(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE).await?;
        let rooms_raw = fetch_soundboard_rooms_best_effort(&session).await?;
        let prefs_raw =
            fetch_account_data_best_effort(&session, SOUNDBOARD_PREFERENCES_EVENT_TYPE).await?;

        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        self.sync_session_hidden_vault_rooms(&session, &personal_rooms);

        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let personal_packs = collect_personal_packs(&session, &resolution).await?;

        let vault_room_set: HashSet<String> = personal_rooms.room_ids.iter().cloned().collect();
        let all_refs = parse_soundboard_room_refs(&rooms_raw);
        let subscribed_refs = filter_non_vault_refs(all_refs, &vault_room_set);
        let subscribed_packs = collect_subscribed_packs(&session, &subscribed_refs).await;
        let preferences = parse_soundboard_preferences(&prefs_raw);

        Ok(AccountSoundboardState {
            vault_status: resolution.vault_status,
            default_vault_room_id: resolution.default_vault_room_id,
            vault_room_ids: personal_rooms.room_ids,
            missing_vault_room_ids: resolution.missing_vault_room_ids,
            personal_packs,
            subscribed_packs,
            subscribed_refs,
            builtin_packs: builtin_soundboard_packs(),
            preferences,
        })
    }

    /// Create a personal soundboard pack, lazily provisioning a private unencrypted vault room
    /// on first creation.
    pub async fn create_personal_soundboard_pack(
        &self,
        client_id: &str,
        pack_key: Option<&str>,
        display_name: &str,
        avatar_bytes: Option<Vec<u8>>,
        attribution: Option<&str>,
    ) -> Result<AccountSoundboardState> {
        // Pre-validate all inputs (pack key, display name, attribution, 48 KiB ceiling, and avatar
        // image decoding) BEFORE provisioning a personal vault room or uploading media.
        validate_create_pack_metadata(pack_key, display_name, avatar_bytes.is_some(), attribution)?;
        let prepared_avatar = match avatar_bytes {
            Some(bytes) => Some(prepare_pack_avatar(bytes).await?),
            None => None,
        };

        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        self.sync_session_hidden_vault_rooms(&session, &personal_rooms);

        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = match resolution.default_vault_room_id.as_deref() {
            Some(room_id) => resolve_joined_vault_room(&session, room_id)?,
            None => {
                let (created, pending_guard) =
                    create_personal_vault_room(&session, &self.events).await?;
                let created_owned = created.room_id().to_owned();
                let created_id = created_owned.to_string();
                let mut next_room_ids = personal_rooms.room_ids.clone();
                if !next_room_ids.iter().any(|existing| existing == &created_id) {
                    next_room_ids.push(created_id.clone());
                }
                let updated_personal = apply_personal_soundboard_rooms(
                    personal_raw,
                    Some(&created_id),
                    &next_room_ids,
                );
                set_account_data_map(
                    &session,
                    PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
                    updated_personal,
                )
                .await?;
                session.add_hidden_vault_room(created_owned);
                drop(pending_guard);
                created
            }
        };

        let vault_room_id = vault_room.room_id().to_string();
        let created_pack = RoomHandle::from_matrix_room(&session.id, vault_room)
            .soundboard()
            .create_pack_with_prepared_avatar(
                pack_key,
                display_name,
                prepared_avatar,
                attribution,
                SoundboardPackScope::Personal,
            )
            .await?;

        let rooms_raw = fetch_soundboard_rooms_authoritative(&session).await?;
        let updated_rooms =
            add_soundboard_room_ref(rooms_raw, &vault_room_id, &created_pack.pack_key);
        set_soundboard_rooms_map(&session, updated_rooms).await?;

        drop(_vault_guard);
        self.get_account_soundboard_state(client_id).await
    }

    /// Update metadata on an existing personal soundboard pack.
    pub async fn update_personal_soundboard_pack(
        &self,
        client_id: &str,
        pack_key: &str,
        display_name: Option<&str>,
        avatar_bytes: Option<Option<Vec<u8>>>,
        attribution: Option<Option<&str>>,
    ) -> Result<AccountSoundboardState> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = find_vault_room_for_pack(&session, &resolution, pack_key).await?;

        RoomHandle::from_matrix_room(&session.id, vault_room)
            .soundboard()
            .update_pack(
                pack_key,
                display_name,
                avatar_bytes,
                attribution,
                SoundboardPackScope::Personal,
            )
            .await?;

        drop(_vault_guard);
        self.get_account_soundboard_state(client_id).await
    }

    /// Delete (tombstone `{}`) a personal soundboard pack and remove it from
    /// `moe.crafty.soundboard_rooms`.
    pub async fn delete_personal_soundboard_pack(
        &self,
        client_id: &str,
        pack_key: &str,
    ) -> Result<AccountSoundboardState> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = find_vault_room_for_pack(&session, &resolution, pack_key).await?;
        let vault_room_id = vault_room.room_id().to_string();

        RoomHandle::from_matrix_room(&session.id, vault_room)
            .soundboard()
            .delete_pack(pack_key, SoundboardPackScope::Personal)
            .await?;

        let rooms_raw = fetch_soundboard_rooms_authoritative(&session).await?;
        let updated_rooms = remove_soundboard_room_ref(rooms_raw, &vault_room_id, pack_key);
        set_soundboard_rooms_map(&session, updated_rooms).await?;

        drop(_vault_guard);
        self.get_account_soundboard_state(client_id).await
    }

    /// Add an unlinked audio clip to a personal soundboard pack.
    pub async fn add_personal_soundboard_sound(
        &self,
        client_id: &str,
        pack_key: &str,
        input: AddSoundboardSoundInput,
    ) -> Result<SoundboardPack> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = find_vault_room_for_pack(&session, &resolution, pack_key).await?;

        RoomHandle::from_matrix_room(&session.id, vault_room)
            .soundboard()
            .add_sound(pack_key, input, SoundboardPackScope::Personal)
            .await
    }

    /// Update an existing clip in a personal soundboard pack.
    pub async fn update_personal_soundboard_sound(
        &self,
        client_id: &str,
        pack_key: &str,
        previous_shortcode: &str,
        input: UpdateSoundboardSoundInput,
    ) -> Result<SoundboardPack> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = find_vault_room_for_pack(&session, &resolution, pack_key).await?;

        RoomHandle::from_matrix_room(&session.id, vault_room)
            .soundboard()
            .update_sound(
                pack_key,
                previous_shortcode,
                input,
                SoundboardPackScope::Personal,
            )
            .await
    }

    /// Delete a clip from a personal soundboard pack.
    pub async fn delete_personal_soundboard_sound(
        &self,
        client_id: &str,
        pack_key: &str,
        shortcode: &str,
    ) -> Result<SoundboardPack> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = find_vault_room_for_pack(&session, &resolution, pack_key).await?;

        RoomHandle::from_matrix_room(&session.id, vault_room)
            .soundboard()
            .delete_sound(pack_key, shortcode, SoundboardPackScope::Personal)
            .await
    }

    /// Recovery action when a personal vault room was left or lost: provisions a fresh private
    /// vault room and optionally prunes dead vault references from account data.
    pub async fn recreate_personal_soundboard_vault(
        &self,
        client_id: &str,
        purge_missing_refs: bool,
    ) -> Result<AccountSoundboardState> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let missing_set: HashSet<String> = resolution.missing_vault_room_ids.into_iter().collect();

        let (created, pending_guard) = create_personal_vault_room(&session, &self.events).await?;
        let created_owned = created.room_id().to_owned();
        let created_id = created_owned.to_string();

        let mut next_room_ids = if purge_missing_refs {
            resolution.joined_vault_room_ids
        } else {
            personal_rooms.room_ids
        };
        if !next_room_ids.iter().any(|existing| existing == &created_id) {
            next_room_ids.push(created_id.clone());
        }

        let updated_personal =
            apply_personal_soundboard_rooms(personal_raw, Some(&created_id), &next_room_ids);
        set_account_data_map(
            &session,
            PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
            updated_personal,
        )
        .await?;
        session.add_hidden_vault_room(created_owned);
        drop(pending_guard);

        if purge_missing_refs && !missing_set.is_empty() {
            let rooms_raw = fetch_soundboard_rooms_authoritative(&session).await?;
            let updated_rooms = remove_soundboard_room_entries(rooms_raw, &missing_set);
            set_soundboard_rooms_map(&session, updated_rooms).await?;
        }

        drop(_vault_guard);
        self.get_account_soundboard_state(client_id).await
    }

    /// Share a personal soundboard pack with friends by creating or syncing a dedicated
    /// private, unencrypted shareable Matrix room (NEVER inviting friends into the hidden
    /// Personal Soundboard vault room).
    pub async fn share_personal_soundboard_pack(
        &self,
        client_id: &str,
        pack_key: &str,
        invite_user_ids: Vec<String>,
    ) -> Result<SharedSoundboardPackResult> {
        let pack_key = pack_key.trim();
        if pack_key.is_empty() {
            return Err(CoreError::InvalidInput(
                "Soundboard pack key cannot be empty".to_owned(),
            ));
        }

        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let own_user_id = session.client.user_id().map(ToOwned::to_owned);

        let mut seen_invites = HashSet::new();
        let mut validated_invites: Vec<OwnedUserId> = Vec::new();
        for raw in invite_user_ids {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed = UserId::parse(trimmed).map_err(|_| {
                CoreError::InvalidInput(format!("Invalid Matrix user ID: {trimmed}"))
            })?;
            if own_user_id.as_deref() == Some(parsed.as_ref()) {
                continue;
            }
            if seen_invites.insert(parsed.clone()) {
                if validated_invites.len() >= MAX_SOUNDBOARD_SHARE_INVITES {
                    return Err(CoreError::InvalidInput(format!(
                        "You can invite at most {MAX_SOUNDBOARD_SHARE_INVITES} users at a time"
                    )));
                }
                validated_invites.push(parsed);
            }
        }

        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let personal_rooms = parse_personal_soundboard_rooms(&personal_raw);
        self.sync_session_hidden_vault_rooms(&session, &personal_rooms);
        let vault_room_set: HashSet<String> = personal_rooms.room_ids.iter().cloned().collect();

        let resolution = observe_vault_rooms(&session, &personal_rooms).await;
        let vault_room = find_vault_room_for_pack(&session, &resolution, pack_key)
            .await
            .map_err(|_| {
                CoreError::InvalidInput(format!("Personal soundboard pack '{pack_key}' not found"))
            })?;

        let vault_pack_content = fetch_single_pack_content(&vault_room, pack_key)
            .await?
            .filter(|content| !content.is_empty())
            .ok_or_else(|| {
                CoreError::InvalidInput(format!("Personal soundboard pack '{pack_key}' not found"))
            })?;

        let share_content = prepare_shared_pack_content(&vault_pack_content)?;
        let display_name = parse_soundboard_pack(
            vault_room.room_id().as_str(),
            pack_key,
            SoundboardPackScope::Personal,
            true,
            &vault_pack_content,
        )
        .and_then(|pack| pack.display_name)
        .unwrap_or_else(|| pack_key.to_owned());

        let existing_shared_room = vault_pack_content
            .get(SOUNDBOARD_EXT_SHARED_ROOM_ID)
            .and_then(Value::as_str)
            .and_then(|id| OwnedRoomId::try_from(id).ok())
            .filter(|existing_id| {
                !vault_room_set.contains(existing_id.as_str())
                    && !session.is_hidden_vault_room(existing_id)
            })
            .and_then(|existing_id| {
                session
                    .known_room(&existing_id)
                    .filter(|room| room.state() == RoomState::Joined && !room.is_space())
            });

        let mut reused_room = None;
        if let Some(candidate) = existing_shared_room
            && is_verified_shared_soundboard_room(&session, &candidate).await
        {
            // If local power levels are already synced and explicitly deny editing, replace the
            // shareable room. If power levels have not synced yet (e.g. an immediate repeat share
            // right after `create_room` before `/sync` delivers `m.room.power_levels`), attempt to
            // publish the updated pack directly and only create a replacement room on explicit
            // `M_FORBIDDEN` / `M_NOT_FOUND`.
            let local_explicitly_denied = match candidate.power_levels().await {
                Ok(_) => {
                    !can_edit_room_soundboard_for_scope(&candidate, SoundboardPackScope::Room).await
                }
                Err(_) => false,
            };
            if !local_explicitly_denied {
                match send_pack_content_for_room(&candidate, pack_key, &share_content).await {
                    Ok(()) => reused_room = Some(candidate),
                    Err(CoreError::RoomNotFound(_)) => {}
                    Err(CoreError::MatrixApi { ref kind, .. })
                        if kind == "M_FORBIDDEN" || kind == "M_NOT_FOUND" => {}
                    Err(error) => return Err(error),
                }
            }
        }

        let (target_room, created_room) = match reused_room {
            Some(room) => (room, false),
            None => {
                // Pre-check that recording `com.tungstn.soundboard.shared_room_id` on the personal
                // vault pack fits within the 48 KiB state-event ceiling before creating a new room.
                let _ = set_pack_shared_room_id(
                    vault_pack_content.clone(),
                    "!placeholder000000000000000000000000:placeholder.invalid",
                )?;

                let request = build_shared_soundboard_room_create_request(&display_name)?;
                let created_room = session.client.create_room(request).await?;
                session.record_created_shared_soundboard_room(created_room.room_id().to_owned());

                // Guardrail: shareable rooms are NEVER personal vault rooms.
                let created_room_id = created_room.room_id().to_string();
                send_pack_content_for_room(&created_room, pack_key, &share_content).await?;

                let updated_vault_content =
                    set_pack_shared_room_id(vault_pack_content, &created_room_id)?;
                send_pack_content_for_room(&vault_room, pack_key, &updated_vault_content).await?;

                (created_room, true)
            }
        };

        // Defense-in-depth: never invite anyone into a personal vault room.
        if vault_room_set.contains(target_room.room_id().as_str())
            || session.is_hidden_vault_room(target_room.room_id())
        {
            return Err(CoreError::msg(
                "Refusing to invite users to a personal soundboard vault room",
            ));
        }

        let mut invited_user_ids = Vec::with_capacity(validated_invites.len());
        let mut failed_invites = Vec::new();
        for user_id in validated_invites {
            match target_room.invite_user_by_id(&user_id).await {
                Ok(()) => invited_user_ids.push(user_id.to_string()),
                Err(error) => {
                    let core_error = CoreError::from(error);
                    tracing::warn!(
                        client_id = %session.id,
                        room_id = %target_room.room_id(),
                        user_id = %user_id,
                        %core_error,
                        "Failed to invite user to shared soundboard pack room"
                    );
                    failed_invites.push(SoundboardShareInviteFailure {
                        user_id: user_id.to_string(),
                        message: sanitize_share_invite_error(&core_error),
                    });
                }
            }
        }

        Ok(SharedSoundboardPackResult {
            room_id: target_room.room_id().to_string(),
            pack_key: pack_key.to_owned(),
            created_room,
            invited_user_ids,
            failed_invites,
        })
    }

    /// Subscribe to a room's soundboard pack in `moe.crafty.soundboard_rooms` / `m.soundboard.rooms`.
    pub async fn subscribe_soundboard_pack(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
    ) -> Result<Vec<SubscribedSoundboardPackRef>> {
        if room_id == BUILTIN_SOUNDBOARD_ROOM_ID {
            return Err(CoreError::msg(
                "Built-in soundboard packs are already available globally",
            ));
        }
        let parsed = OwnedRoomId::try_from(room_id)
            .map_err(|_| CoreError::msg(format!("Invalid room ID: {room_id}")))?;
        let pack_key = pack_key.trim();
        if pack_key.is_empty() {
            return Err(CoreError::msg("Soundboard pack key cannot be empty"));
        }

        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        if session.is_hidden_vault_room(&parsed) {
            return Err(CoreError::msg(
                "Personal vault packs are indexed automatically",
            ));
        }

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let vault_room_set: HashSet<String> = parse_personal_soundboard_rooms(&personal_raw)
            .room_ids
            .into_iter()
            .collect();
        if vault_room_set.contains(room_id) {
            return Err(CoreError::msg(
                "Personal vault packs are indexed automatically",
            ));
        }

        // Strict room-only scoping: disallow subscribing to packs containing encrypted clips.
        if let Some(target_room) = session
            .known_room(&parsed)
            .filter(|room| room.state() == RoomState::Joined)
            && let Some(pack) = RoomHandle::from_matrix_room(&session.id, target_room)
                .soundboard()
                .pack_by_key(pack_key, SoundboardPackScope::Subscribed)
                .await?
            && pack.sounds.iter().any(|item| item.has_encrypted_file)
        {
            return Err(CoreError::InvalidInput(
                "Encrypted room soundboard packs are restricted to their room and cannot be subscribed to globally".to_owned(),
            ));
        }

        let rooms_raw = fetch_soundboard_rooms_authoritative(&session).await?;
        let updated = add_soundboard_room_ref(rooms_raw, room_id, pack_key);
        let refs = filter_non_vault_refs(parse_soundboard_room_refs(&updated), &vault_room_set);
        set_soundboard_rooms_map(&session, updated).await?;
        Ok(refs)
    }

    /// Unsubscribe from a room's soundboard pack in `moe.crafty.soundboard_rooms` / `m.soundboard.rooms`.
    pub async fn unsubscribe_soundboard_pack(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
    ) -> Result<Vec<SubscribedSoundboardPackRef>> {
        if room_id == BUILTIN_SOUNDBOARD_ROOM_ID {
            return Err(CoreError::msg(
                "Built-in soundboard packs cannot be unsubscribed",
            ));
        }
        let parsed = OwnedRoomId::try_from(room_id)
            .map_err(|_| CoreError::msg(format!("Invalid room ID: {room_id}")))?;
        let pack_key = pack_key.trim();
        if pack_key.is_empty() {
            return Err(CoreError::msg("Soundboard pack key cannot be empty"));
        }

        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let _vault_guard = runtime.soundboard_vault_lock.lock().await;

        if session.is_hidden_vault_room(&parsed) {
            return Err(CoreError::msg(
                "Personal vault packs cannot be unsubscribed directly",
            ));
        }

        let personal_raw =
            fetch_account_data_authoritative(&session, PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE)
                .await?;
        let vault_room_set: HashSet<String> = parse_personal_soundboard_rooms(&personal_raw)
            .room_ids
            .into_iter()
            .collect();
        if vault_room_set.contains(room_id) {
            return Err(CoreError::msg(
                "Personal vault packs cannot be unsubscribed directly",
            ));
        }

        let rooms_raw = fetch_soundboard_rooms_authoritative(&session).await?;
        let updated = remove_soundboard_room_ref(rooms_raw, room_id, pack_key);
        let refs = filter_non_vault_refs(parse_soundboard_room_refs(&updated), &vault_room_set);
        set_soundboard_rooms_map(&session, updated).await?;
        Ok(refs)
    }

    /// Persist synced soundboard preferences (`com.tungstn.soundboard.preferences`).
    pub async fn set_soundboard_preferences(
        &self,
        client_id: &str,
        preferences: SoundboardPreferences,
    ) -> Result<SoundboardPreferences> {
        let session = self.resolve_session(Some(client_id))?;
        let existing =
            fetch_account_data_authoritative(&session, SOUNDBOARD_PREFERENCES_EVENT_TYPE).await?;
        let (updated, normalized) = apply_soundboard_preferences(existing, &preferences);
        set_account_data_map(&session, SOUNDBOARD_PREFERENCES_EVENT_TYPE, updated).await?;
        Ok(normalized)
    }

    /// Return room soundboard packs, joined parent Space packs, edit capabilities, and room policy.
    pub async fn get_room_soundboard_state(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<RoomSoundboardState> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        let is_encrypted_room = if room.is_space() {
            false
        } else {
            match crate::room::confirmed_room_encryption(&room).await {
                Ok(encrypted) => encrypted,
                Err(error) => {
                    tracing::debug!(
                        client_id = %session.id,
                        room_id,
                        %error,
                        "Could not confirm room encryption state for soundboard; falling back to local state"
                    );
                    room.encryption_state().is_encrypted()
                }
            }
        };

        let handle = RoomHandle::from_matrix_room(&session.id, room);
        let soundboard = handle.soundboard();
        let can_edit = soundboard.can_edit().await;
        let packs = soundboard.packs(SoundboardPackScope::Room).await?;

        let settings = handle.settings();
        let can_edit_policy = settings.can_edit_soundboard_policy().await;
        let policy = settings.soundboard_policy().await?;

        let parent_spaces = match runtime.joined_parent_spaces_for_room(room_id).await {
            Ok(spaces) => spaces,
            Err(error) => {
                tracing::debug!(
                    client_id = %session.id,
                    room_id,
                    %error,
                    "Failed to resolve parent spaces for room soundboard state"
                );
                Vec::new()
            }
        };

        let mut parent_space_packs = Vec::new();
        for space in parent_spaces {
            let space_id = space.room_id().to_owned();
            let space_handle = RoomHandle::from_matrix_room(&session.id, space);
            match space_handle
                .soundboard()
                .packs(SoundboardPackScope::ParentSpace)
                .await
            {
                Ok(mut space_packs) => parent_space_packs.append(&mut space_packs),
                Err(error) => {
                    tracing::debug!(
                        client_id = %session.id,
                        space_id = %space_id,
                        %error,
                        "Failed to read parent Space soundboard packs"
                    );
                }
            }
        }

        Ok(RoomSoundboardState {
            room_id: room_id.to_owned(),
            is_encrypted_room,
            can_edit,
            can_edit_policy,
            packs,
            parent_space_packs,
            policy,
        })
    }

    /// Create a soundboard pack in a joined room or Space.
    pub async fn create_room_soundboard_pack(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: Option<&str>,
        display_name: &str,
        avatar_bytes: Option<Vec<u8>>,
        attribution: Option<&str>,
    ) -> Result<RoomSoundboardState> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .soundboard()
            .create_pack(
                pack_key,
                display_name,
                avatar_bytes,
                attribution,
                SoundboardPackScope::Room,
            )
            .await?;
        self.get_room_soundboard_state(client_id, room_id).await
    }

    /// Update metadata on a soundboard pack in a joined room or Space.
    pub async fn update_room_soundboard_pack(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
        display_name: Option<&str>,
        avatar_bytes: Option<Option<Vec<u8>>>,
        attribution: Option<Option<&str>>,
    ) -> Result<RoomSoundboardState> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .soundboard()
            .update_pack(
                pack_key,
                display_name,
                avatar_bytes,
                attribution,
                SoundboardPackScope::Room,
            )
            .await?;
        self.get_room_soundboard_state(client_id, room_id).await
    }

    /// Delete (tombstone `{}`) a soundboard pack in a joined room or Space.
    pub async fn delete_room_soundboard_pack(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
    ) -> Result<RoomSoundboardState> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .soundboard()
            .delete_pack(pack_key, SoundboardPackScope::Room)
            .await?;
        self.get_room_soundboard_state(client_id, room_id).await
    }

    /// Upload and add a sound clip to a room or Space soundboard pack.
    pub async fn add_room_soundboard_sound(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
        input: AddSoundboardSoundInput,
    ) -> Result<SoundboardPack> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .soundboard()
            .add_sound(pack_key, input, SoundboardPackScope::Room)
            .await
    }

    /// Update an existing clip in a room or Space soundboard pack.
    pub async fn update_room_soundboard_sound(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
        previous_shortcode: &str,
        input: UpdateSoundboardSoundInput,
    ) -> Result<SoundboardPack> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .soundboard()
            .update_sound(
                pack_key,
                previous_shortcode,
                input,
                SoundboardPackScope::Room,
            )
            .await
    }

    /// Delete a clip from a room or Space soundboard pack.
    pub async fn delete_room_soundboard_sound(
        &self,
        client_id: &str,
        room_id: &str,
        pack_key: &str,
        shortcode: &str,
    ) -> Result<SoundboardPack> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .soundboard()
            .delete_sound(pack_key, shortcode, SoundboardPackScope::Room)
            .await
    }

    /// Update `com.tungstn.soundboard.policy` for a joined room.
    pub async fn set_room_soundboard_policy(
        &self,
        client_id: &str,
        room_id: &str,
        policy: RoomSoundboardPolicy,
    ) -> Result<RoomSoundboardPolicy> {
        let session = self.resolve_session(Some(client_id))?;
        let room = resolve_joined_non_vault_room(&session, room_id)?;
        RoomHandle::from_matrix_room(&session.id, room)
            .settings()
            .set_soundboard_policy(policy)
            .await
    }

    /// Fast local-state collect of every `mxc://` URL present in `room_id`'s and its joined
    /// parent Spaces' `moe.crafty.room_soundboard` packs (used for `allow_external_sounds` checks).
    #[cfg_attr(
        not(test),
        expect(
            dead_code,
            reason = "Consumed by WS3 VoIP MediaSessionActor for allow_external_sounds policy enforcement"
        )
    )]
    pub(crate) async fn read_local_allowed_soundboard_mxcs(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<HashSet<String>> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let parsed = OwnedRoomId::try_from(room_id)
            .map_err(|_| CoreError::msg(format!("Invalid room ID: {room_id}")))?;

        let mut allowed = HashSet::new();
        if let Some(room) = session
            .known_room(&parsed)
            .filter(|room| room.state() == RoomState::Joined)
        {
            for pack in
                read_local_room_soundboard_packs(&room, SoundboardPackScope::Room, false).await?
            {
                for item in pack.sounds {
                    if !item.url.is_empty() {
                        allowed.insert(item.url);
                    }
                }
            }
        }

        if let Ok(parent_spaces) = runtime.joined_parent_spaces_for_room(room_id).await {
            for space in parent_spaces {
                if let Ok(packs) = read_local_room_soundboard_packs(
                    &space,
                    SoundboardPackScope::ParentSpace,
                    false,
                )
                .await
                {
                    for pack in packs {
                        for item in pack.sounds {
                            if !item.url.is_empty() && !item.has_encrypted_file {
                                allowed.insert(item.url);
                            }
                        }
                    }
                }
            }
        }

        Ok(allowed)
    }

    async fn lookup_local_encrypted_soundboard_file(
        &self,
        client_id: &str,
        room_id: &str,
        mxc: &str,
    ) -> Result<Option<EncryptedFile>> {
        let session = self.resolve_session(Some(client_id))?;
        let Ok(parsed) = OwnedRoomId::try_from(room_id) else {
            return Ok(None);
        };
        let Some(room) = session.known_room(&parsed).filter(|room| {
            room.state() == RoomState::Joined
                && !room.is_space()
                && !session.is_hidden_vault_room(room.room_id())
        }) else {
            return Ok(None);
        };
        find_local_encrypted_soundboard_file(&room, mxc).await
    }

    async fn lookup_remote_encrypted_soundboard_file(
        &self,
        client_id: &str,
        room_id: &str,
        mxc: &str,
    ) -> Result<Option<EncryptedFile>> {
        let session = self.resolve_session(Some(client_id))?;
        let Ok(parsed) = OwnedRoomId::try_from(room_id) else {
            return Ok(None);
        };
        let Some(room) = session.known_room(&parsed).filter(|room| {
            room.state() == RoomState::Joined
                && !room.is_space()
                && !session.is_hidden_vault_room(room.room_id())
        }) else {
            return Ok(None);
        };
        find_remote_encrypted_soundboard_file(&room, mxc).await
    }

    /// Read a verified soundboard clip from the account's disk cache, fetching over MSC3916 on
    /// cache miss and coalescing concurrent downloads for the same `(client_id, cache_key)`.
    ///
    /// When `room_id` is supplied and `mxc` resolves to a strict-E2EE `EncryptedFile` sound
    /// entry in that room's packs, the ciphertext is downloaded bounded to 1 MiB and decrypted
    /// in RAM only — decrypted strict-E2EE audio is NEVER written to the unencrypted disk cache.
    pub async fn read_cached_soundboard_audio(
        &self,
        client_id: &str,
        mxc: &str,
        sha256: Option<&str>,
        room_id: Option<&str>,
    ) -> Result<CachedSoundboardAudio> {
        let session = self.resolve_session(Some(client_id))?;
        let mxc =
            validated_mxc(mxc).ok_or_else(|| CoreError::msg("Invalid soundboard media URL"))?;

        let trimmed_room_id = room_id.map(str::trim).filter(|id| !id.is_empty());
        if let Some(room_id) = trimmed_room_id
            && let Some(encrypted_file) = self
                .lookup_local_encrypted_soundboard_file(client_id, room_id, mxc)
                .await?
        {
            return fetch_and_decrypt_soundboard_audio(&session.client, encrypted_file, sha256)
                .await;
        }

        if let Some(builtin) = read_builtin_soundboard_audio(mxc, sha256)? {
            return Ok(builtin);
        }

        let key_hex = SoundboardCache::cache_key_hex(mxc, sha256)?;
        let cache = self.soundboard_cache_for_session(&session)?;

        for _ in 0..3 {
            if let Some(hit) = cache.get_cached(mxc, sha256)? {
                return Ok(hit);
            }

            match self
                .soundboard_inflight
                .acquire_or_wait(client_id, &key_hex)
            {
                InFlightAcquire::Leader(_guard) => {
                    if let Some(hit) = cache.get_cached(mxc, sha256)? {
                        return Ok(hit);
                    }
                    let fetched = match fetch_soundboard_audio(&session.client, mxc, sha256).await {
                        Ok(audio) => audio,
                        Err(
                            err @ CoreError::Soundboard {
                                code:
                                    SoundboardErrorCode::UnsupportedAudio
                                    | SoundboardErrorCode::HashMismatch,
                                ..
                            },
                        ) if trimmed_room_id.is_some() => {
                            if let Some(room_id) = trimmed_room_id
                                && let Some(encrypted_file) = self
                                    .lookup_remote_encrypted_soundboard_file(
                                        client_id, room_id, mxc,
                                    )
                                    .await?
                            {
                                return fetch_and_decrypt_soundboard_audio(
                                    &session.client,
                                    encrypted_file,
                                    sha256,
                                )
                                .await;
                            }
                            return Err(err);
                        }
                        Err(error) => return Err(error),
                    };
                    self.persist_cached_soundboard_audio(
                        client_id,
                        &session,
                        &cache,
                        mxc,
                        sha256,
                        &fetched.bytes,
                    )
                    .await?;
                    return Ok(fetched);
                }
                InFlightAcquire::Waiter(mut done_rx) => {
                    let _ = done_rx.wait_for(|done| *done).await;
                }
            }
        }

        let fetched = fetch_soundboard_audio(&session.client, mxc, sha256).await?;
        self.persist_cached_soundboard_audio(
            client_id,
            &session,
            &cache,
            mxc,
            sha256,
            &fetched.bytes,
        )
        .await?;
        Ok(fetched)
    }

    async fn persist_cached_soundboard_audio(
        &self,
        client_id: &str,
        session: &Arc<ClientSession>,
        cache: &SoundboardCache,
        mxc: &str,
        sha256: Option<&str>,
        bytes: &[u8],
    ) -> Result<()> {
        // Retiring a session and writing cache files share this lock so a late download
        // can never recreate a retired account's storage directory.
        let _transition = self.session_transitions.lock(client_id).await;
        if !self
            .get_client(client_id)
            .is_some_and(|current| Arc::ptr_eq(&current, session))
        {
            return Err(CoreError::ClientNotFound(client_id.to_owned()));
        }
        cache.put_cached(mxc, sha256, bytes)?;
        Ok(())
    }

    /// Resolve a bundled built-in soundboard MXC to an unlinked Matrix media URI on the
    /// account's homeserver, uploading the clip lazily at most once per `(homeserver, sha256)`
    /// and caching the resulting MXC inside the account's private storage directory.
    ///
    /// Returns `Ok(None)` when `mxc` is not a known built-in soundboard clip.
    pub async fn resolve_or_upload_builtin_soundboard_mxc(
        &self,
        client_id: &str,
        mxc: &str,
    ) -> Result<Option<(String, String)>> {
        let Some(clip) = find_builtin_clip_by_mxc(mxc) else {
            return Ok(None);
        };
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let store_path = self.soundboard_store_path(&session)?;
        let cache_path = store_path.join(BUILTIN_UPLOADS_FILENAME);
        let homeserver = session.client.homeserver().to_string();

        if let Some(cached_mxc) =
            read_cached_builtin_upload_mxc(&cache_path, &homeserver, clip.shortcode, &clip.sha256)
        {
            return Ok(Some((cached_mxc, clip.sha256.clone())));
        }

        let _upload_guard = runtime.soundboard_builtin_upload_lock.lock().await;
        if let Some(cached_mxc) =
            read_cached_builtin_upload_mxc(&cache_path, &homeserver, clip.shortcode, &clip.sha256)
        {
            return Ok(Some((cached_mxc, clip.sha256.clone())));
        }

        let mime: Mime = "audio/ogg".parse()?;
        let response = session
            .client
            .media()
            .upload(&mime, clip.bytes.to_vec(), None)
            .await?;
        let uploaded_mxc = validated_mxc(response.content_uri.as_str())
            .ok_or_else(|| CoreError::msg("Homeserver returned an invalid soundboard media URL"))?
            .to_owned();

        let _transition = self.session_transitions.lock(client_id).await;
        if self
            .get_client(client_id)
            .is_some_and(|current| Arc::ptr_eq(&current, &session))
        {
            let mut file_data = load_builtin_uploads_for_homeserver(&cache_path, &homeserver);
            file_data.version = 1;
            file_data.homeserver = homeserver;
            file_data.uploads.insert(
                clip.shortcode.to_owned(),
                BuiltinSoundboardUploadEntry {
                    sha256: clip.sha256.clone(),
                    mxc: uploaded_mxc.clone(),
                },
            );
            if let Ok(encoded) = serde_json::to_vec(&file_data)
                && let Err(error) = crate::private_storage::atomic_write(&cache_path, &encoded)
            {
                tracing::warn!(
                    client_id = %session.id,
                    shortcode = clip.shortcode,
                    %error,
                    "Failed to persist built-in soundboard upload cache"
                );
            }
        }

        Ok(Some((uploaded_mxc, clip.sha256.clone())))
    }

    /// Queue non-blocking background prefetches for soundboard clips not yet cached or in-flight.
    pub fn prefetch_soundboard_pack(
        self: &Arc<Self>,
        client_id: &str,
        items: Vec<SoundboardPrefetchItem>,
    ) -> Result<SoundboardPrefetchResult> {
        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let cache = self.soundboard_cache_for_session(&session)?;

        let mut seen_keys = HashSet::new();
        let mut to_queue = Vec::new();

        for item in items {
            if to_queue.len() >= MAX_PREFETCH_BATCH_ITEMS {
                break;
            }
            if validated_mxc(&item.mxc).is_none() {
                continue;
            }
            if is_builtin_soundboard_mxc(&item.mxc)
                || item
                    .sha256
                    .as_deref()
                    .and_then(find_builtin_clip_by_sha256)
                    .is_some()
            {
                continue;
            }
            if item
                .sha256
                .as_deref()
                .is_some_and(|digest| parse_sha256_digest(digest).is_none())
            {
                continue;
            }
            let Ok(key_hex) = SoundboardCache::cache_key_hex(&item.mxc, item.sha256.as_deref())
            else {
                continue;
            };
            if !seen_keys.insert(key_hex.clone()) {
                continue;
            }
            if cache.has(&item.mxc, item.sha256.as_deref())
                || self.soundboard_inflight.is_in_flight(client_id, &key_hex)
            {
                continue;
            }
            to_queue.push((item.mxc, item.sha256, key_hex));
        }

        let queued = u32::try_from(to_queue.len()).unwrap_or(u32::MAX);
        for (mxc, sha256, key_hex) in to_queue {
            let manager = Arc::clone(self);
            let session = Arc::clone(&session);
            let cache = cache.clone();
            let retired = runtime.retired.clone();
            let cid = client_id.to_owned();
            tokio::spawn(async move {
                if retired.is_cancelled() || cache.has(&mxc, sha256.as_deref()) {
                    return;
                }
                let InFlightAcquire::Leader(_guard) =
                    manager.soundboard_inflight.acquire_or_wait(&cid, &key_hex)
                else {
                    return;
                };
                if retired.is_cancelled() || cache.has(&mxc, sha256.as_deref()) {
                    return;
                }
                let fetched = tokio::select! {
                    biased;
                    () = retired.cancelled() => return,
                    result = fetch_soundboard_audio_with_priority(
                        &session.client,
                        &mxc,
                        sha256.as_deref(),
                        SoundboardDownloadPriority::Prefetch,
                    ) => {
                        match result {
                            Ok(audio) => audio,
                            Err(error) => {
                                tracing::debug!(
                                    client_id = %cid,
                                    mxc = %mxc,
                                    %error,
                                    "Soundboard prefetch skipped unavailable clip"
                                );
                                return;
                            }
                        }
                    }
                };
                let _transition = manager.session_transitions.lock(&cid).await;
                if retired.is_cancelled()
                    || !manager
                        .get_client(&cid)
                        .is_some_and(|current| Arc::ptr_eq(&current, &session))
                {
                    return;
                }
                if let Err(error) = cache.put_cached(&mxc, sha256.as_deref(), &fetched.bytes) {
                    tracing::debug!(
                        client_id = %cid,
                        mxc = %mxc,
                        %error,
                        "Soundboard prefetch failed to persist clip"
                    );
                }
            });
        }

        Ok(SoundboardPrefetchResult { queued })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use matrix_sdk::{
        Client,
        ruma::{RoomVersionId, room_id},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, LeftRoomBuilder, event_factory::EventFactory};
    use serde_json::{Value, json};
    use tungstn_ipc_types::{
        PersonalSoundboardVaultStatus, RoomSoundboardPolicy, SoundboardPackScope,
        SoundboardPrefetchItem,
    };
    use uuid::Uuid;
    use wiremock::{
        Mock, Request, ResponseTemplate,
        matchers::{method, path, path_regex},
    };

    use crate::{
        client::{ClientManager, ClientSession},
        error::Result,
        event_bus::EventBus,
        search::SearchIndexService,
        soundboard::{
            PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE, PERSONAL_VAULT_LOW_PRIORITY_ORDER,
            PERSONAL_VAULT_ROOM_NAME, PERSONAL_VAULT_ROOM_TOPIC, ROOM_SOUNDBOARD_EVENT_TYPE,
            SHARED_SOUNDBOARD_ROOM_TYPE, SOUNDBOARD_PREFERENCES_EVENT_TYPE,
            SOUNDBOARD_ROOMS_EVENT_TYPE, format_sha256_digest,
        },
    };

    struct SoundboardTestContext {
        manager: Arc<ClientManager>,
        data_dir: std::path::PathBuf,
    }

    impl SoundboardTestContext {
        fn new() -> Result<Self> {
            let data_dir =
                std::env::temp_dir().join(format!("tungstn-soundboard-client-{}", Uuid::new_v4()));
            let search = Arc::new(SearchIndexService::open(
                data_dir.join("search").join("search-index.sqlite3"),
            )?);
            let manager = ClientManager::new(data_dir.clone(), Arc::new(EventBus::new()), search)?;
            Ok(Self {
                manager: Arc::new(manager),
                data_dir,
            })
        }

        fn register_client(&self, client_id: &str, client: Client) {
            assert!(
                self.manager
                    .try_insert_session(Arc::new(ClientSession::new(
                        client_id.to_owned(),
                        client,
                        None,
                    )))
                    .is_some()
            );
        }
    }

    impl Drop for SoundboardTestContext {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.data_dir);
        }
    }

    fn decode_url_segment(segment: &str) -> String {
        let bytes = segment.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut idx = 0;
        while idx < bytes.len() {
            if bytes[idx] == b'%'
                && idx + 2 < bytes.len()
                && let Ok(hex) = std::str::from_utf8(&bytes[idx + 1..idx + 3])
                && let Ok(val) = u8::from_str_radix(hex, 16)
            {
                out.push(val);
                idx += 3;
                continue;
            }
            out.push(bytes[idx]);
            idx += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    async fn mount_in_memory_account_data(
        server: &MatrixMockServer,
        initial: Vec<(&str, Value)>,
    ) -> Arc<parking_lot::Mutex<std::collections::HashMap<String, Value>>> {
        let store = Arc::new(parking_lot::Mutex::new(
            initial
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v))
                .collect::<std::collections::HashMap<_, _>>(),
        ));

        let get_store = Arc::clone(&store);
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
            .mount(server.server())
            .await;

        let put_store = Arc::clone(&store);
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
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                put_store.lock().insert(event_type, body);
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(server.server())
            .await;

        store
    }

    #[tokio::test]
    async fn lazy_vault_creation_provisions_private_unencrypted_low_priority_hidden_room()
    -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let account_data = mount_in_memory_account_data(&server, Vec::new()).await;

        let captured_create_body: Arc<parking_lot::Mutex<Option<Value>>> =
            Arc::new(parking_lot::Mutex::new(None));
        let create_body_sink = Arc::clone(&captured_create_body);
        let vault_room_id = "!new-vault:example.org";
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(move |req: &Request| {
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                *create_body_sink.lock() = Some(body);
                ResponseTemplate::new(200).set_body_json(json!({ "room_id": vault_room_id }))
            })
            .mount(server.server())
            .await;

        let captured_tag_body: Arc<parking_lot::Mutex<Option<Value>>> =
            Arc::new(parking_lot::Mutex::new(None));
        let tag_body_sink = Arc::clone(&captured_tag_body);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/rooms/[^/]+/tags/m\.lowpriority$",
            ))
            .respond_with(move |req: &Request| {
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                *tag_body_sink.lock() = Some(body);
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(server.server())
            .await;

        let state_store: Arc<parking_lot::Mutex<Vec<Value>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));
        let state_get = Arc::clone(&state_store);
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state$"))
            .respond_with(move |_req: &Request| {
                ResponseTemplate::new(200).set_body_json(state_get.lock().clone())
            })
            .mount(server.server())
            .await;

        let state_put = Arc::clone(&state_store);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/moe\.crafty\.room_soundboard/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let state_key = req
                    .url
                    .path_segments()
                    .and_then(|mut s| s.next_back())
                    .unwrap_or_default()
                    .to_owned();
                let content: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                state_put.lock().push(json!({
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE,
                    "state_key": state_key,
                    "content": content,
                }));
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$pack-ev" }))
            })
            .mount(server.server())
            .await;

        // Reading account state before creating any pack MUST NOT create a vault room.
        let initial = ctx.manager.get_account_soundboard_state("alice").await?;
        assert_eq!(
            initial.vault_status,
            PersonalSoundboardVaultStatus::NotCreated
        );
        assert!(captured_create_body.lock().is_none());

        // Creating the first personal pack lazily provisions the vault room.
        let created = ctx
            .manager
            .create_personal_soundboard_pack("alice", Some("memes"), "Meme Pack", None, None)
            .await?;

        assert_eq!(created.vault_status, PersonalSoundboardVaultStatus::Ready);
        assert_eq!(
            created.default_vault_room_id.as_deref(),
            Some(vault_room_id)
        );
        assert_eq!(created.personal_packs.len(), 1);
        assert_eq!(created.personal_packs[0].pack_key, "memes");
        assert_eq!(
            created.personal_packs[0].scope,
            SoundboardPackScope::Personal
        );

        // Verify vault creation payload: private, unencrypted, untyped, joined history, forbidden guests.
        let create_body = captured_create_body
            .lock()
            .clone()
            .expect("createRoom should be called once");
        assert_eq!(create_body["name"], json!(PERSONAL_VAULT_ROOM_NAME));
        assert_eq!(create_body["topic"], json!(PERSONAL_VAULT_ROOM_TOPIC));
        // Ruma omits `visibility: "private"` on the wire because `"private"` is the Matrix default.
        assert!(
            create_body.get("visibility").is_none()
                || create_body["visibility"] == json!("private"),
            "vault room visibility must be private (default or explicit): {create_body}"
        );
        assert_eq!(create_body["preset"], json!("private_chat"));
        assert!(create_body.get("creation_content").is_none());
        let initial_state = create_body["initial_state"]
            .as_array()
            .expect("initial_state array");
        assert!(
            !initial_state
                .iter()
                .any(|ev| ev["type"] == "m.room.encryption")
        );
        assert!(initial_state.iter().any(|ev| {
            ev["type"] == "m.room.history_visibility"
                && ev["content"]["history_visibility"] == "joined"
        }));
        assert!(initial_state.iter().any(|ev| {
            ev["type"] == "m.room.guest_access" && ev["content"]["guest_access"] == "forbidden"
        }));

        // Verify m.lowpriority tag with order 0.99.
        let tag_body = captured_tag_body
            .lock()
            .clone()
            .expect("m.lowpriority tag should be written");
        assert_eq!(tag_body["order"], json!(PERSONAL_VAULT_LOW_PRIORITY_ORDER));

        // Verify vault room is hidden from visible rooms immediately.
        let session = ctx.manager.get_client("alice").expect("alice session");
        assert!(session.is_hidden_vault_room(room_id!("!new-vault:example.org")));
        assert!(ctx.manager.rooms_for_client("alice")?.is_empty());

        // Verify both personal_rooms and moe.crafty.soundboard_rooms were written.
        let data = account_data.lock();
        assert_eq!(
            data[PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE]["default_room_id"],
            json!(vault_room_id)
        );
        assert!(
            data[SOUNDBOARD_ROOMS_EVENT_TYPE]["rooms"][vault_room_id]
                .get("memes")
                .is_some()
        );
        Ok(())
    }

    #[tokio::test]
    async fn left_vault_is_not_wiped_and_recreate_honors_purge_missing_refs() -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let dead_vault = room_id!("!dead-vault:example.org");
        server
            .sync_room(&client, LeftRoomBuilder::new(dead_vault))
            .await;

        let account_data = mount_in_memory_account_data(
            &server,
            vec![
                (
                    PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
                    json!({
                        "version": 1,
                        "default_room_id": dead_vault.as_str(),
                        "room_ids": [dead_vault.as_str()]
                    }),
                ),
                (
                    SOUNDBOARD_ROOMS_EVENT_TYPE,
                    json!({
                        "rooms": {
                            dead_vault.as_str(): { "old": {} },
                            "!squad:example.org": { "default": {} }
                        }
                    }),
                ),
            ],
        )
        .await;

        let create_counter = Arc::new(AtomicUsize::new(0));
        let create_counter_hook = Arc::clone(&create_counter);
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(move |_req: &Request| {
                let n = create_counter_hook.fetch_add(1, Ordering::SeqCst) + 1;
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "room_id": format!("!fresh-vault-{n}:example.org") }))
            })
            .mount(server.server())
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/rooms/[^/]+/tags/m\.lowpriority$",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(server.server())
            .await;

        // Reading state detects LeftOrMissing and MUST NOT silently wipe refs.
        let state = ctx.manager.get_account_soundboard_state("alice").await?;
        assert_eq!(
            state.vault_status,
            PersonalSoundboardVaultStatus::LeftOrMissing
        );
        assert_eq!(state.default_vault_room_id, None);
        assert_eq!(state.missing_vault_room_ids, vec![dead_vault.as_str()]);
        assert_eq!(state.subscribed_refs.len(), 1);
        assert!(
            account_data.lock()[SOUNDBOARD_ROOMS_EVENT_TYPE]["rooms"]
                .get(dead_vault.as_str())
                .is_some()
        );

        // Recreate with purge_missing_refs = false keeps dead refs intact.
        let kept = ctx
            .manager
            .recreate_personal_soundboard_vault("alice", false)
            .await?;
        assert_eq!(
            kept.vault_status,
            PersonalSoundboardVaultStatus::LeftOrMissing
        );
        assert_eq!(
            kept.default_vault_room_id.as_deref(),
            Some("!fresh-vault-1:example.org")
        );
        assert_eq!(kept.missing_vault_room_ids, vec![dead_vault.as_str()]);
        assert!(
            account_data.lock()[SOUNDBOARD_ROOMS_EVENT_TYPE]["rooms"]
                .get(dead_vault.as_str())
                .is_some()
        );

        // Recreate with purge_missing_refs = true prunes dead refs while preserving subscribed rooms.
        let purged = ctx
            .manager
            .recreate_personal_soundboard_vault("alice", true)
            .await?;
        assert_eq!(purged.vault_status, PersonalSoundboardVaultStatus::Ready);
        assert!(purged.missing_vault_room_ids.is_empty());
        let rooms_after = &account_data.lock()[SOUNDBOARD_ROOMS_EVENT_TYPE]["rooms"];
        assert!(rooms_after.get(dead_vault.as_str()).is_none());
        assert!(rooms_after.get("!squad:example.org").is_some());
        Ok(())
    }

    #[tokio::test]
    async fn multi_device_vault_tie_break_selects_earliest_room_create_ts_and_merges_packs()
    -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let newer = room_id!("!aaa-newer:example.org");
        let older = room_id!("!zzz-older:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(newer)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11).server_ts(5_000)),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(older)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11).server_ts(1_000)),
            )
            .await;

        let _ = mount_in_memory_account_data(
            &server,
            vec![(
                PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
                json!({
                    "version": 1,
                    "default_room_id": newer.as_str(),
                    "room_ids": [newer.as_str(), older.as_str()]
                }),
            )],
        )
        .await;

        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state",
                newer.as_str()
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE,
                    "state_key": "beta",
                    "content": { "pack": { "display_name": "Beta" }, "sounds": {} }
                }
            ])))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state",
                older.as_str()
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE,
                    "state_key": "alpha",
                    "content": { "pack": { "display_name": "Alpha" }, "sounds": {} }
                }
            ])))
            .mount(server.server())
            .await;

        let state = ctx.manager.get_account_soundboard_state("alice").await?;
        assert_eq!(state.vault_status, PersonalSoundboardVaultStatus::Ready);
        assert_eq!(state.default_vault_room_id.as_deref(), Some(older.as_str()));
        assert_eq!(state.personal_packs.len(), 2);
        assert_eq!(state.personal_packs[0].room_id, older.as_str());
        assert_eq!(state.personal_packs[1].room_id, newer.as_str());
        Ok(())
    }

    #[tokio::test]
    async fn preferences_and_room_policy_preserve_unknown_fields() -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let account_data = mount_in_memory_account_data(
            &server,
            vec![(
                SOUNDBOARD_PREFERENCES_EVENT_TYPE,
                json!({
                    "version": 1,
                    "favorites": [],
                    "default_entrance": null,
                    "room_entrances": {},
                    "com.example.keep": true
                }),
            )],
        )
        .await;

        let updated = ctx
            .manager
            .set_soundboard_preferences(
                "alice",
                tungstn_ipc_types::SoundboardPreferences {
                    version: 0,
                    favorites: vec![tungstn_ipc_types::SoundboardFavoriteRef {
                        room_id: "!r:example.org".to_owned(),
                        pack_key: "default".to_owned(),
                        shortcode: "horn".to_owned(),
                    }],
                    default_entrance: None,
                    room_entrances: Default::default(),
                },
            )
            .await?;
        assert_eq!(updated.version, 1);
        assert_eq!(updated.favorites.len(), 1);
        assert_eq!(
            account_data.lock()[SOUNDBOARD_PREFERENCES_EVENT_TYPE]["com.example.keep"],
            json!(true)
        );

        let policy_default = RoomSoundboardPolicy::default();
        assert!(policy_default.enabled);
        assert!(policy_default.allow_external_sounds);
        assert_eq!(policy_default.play_power_level, 0);
        Ok(())
    }

    #[tokio::test]
    async fn prefetch_deduplicates_skips_cached_and_coalesces_downloads() -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        server.mock_versions().ok().mount().await;

        let clip_a =
            crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged("clip-a", 160);
        let sha_a = format_sha256_digest(&clip_a);
        let clip_b =
            crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged("clip-b", 160);
        let sha_b = format_sha256_digest(&clip_b);

        let hits_b = Arc::new(AtomicUsize::new(0));
        let hits_b_hook = Arc::clone(&hits_b);
        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/download/example.org/clipB"))
            .respond_with(move |_req: &Request| {
                hits_b_hook.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200).set_body_bytes(clip_b.clone())
            })
            .mount(server.server())
            .await;

        // Pre-populate clip A in the account cache so prefetch must skip it.
        let session = ctx.manager.get_client("alice").expect("session");
        let cache = ctx.manager.soundboard_cache_for_session(&session)?;
        cache.put_cached("mxc://example.org/clipA", Some(&sha_a), &clip_a)?;

        let result = ctx.manager.prefetch_soundboard_pack(
            "alice",
            vec![
                SoundboardPrefetchItem {
                    mxc: "mxc://example.org/clipA".to_owned(),
                    sha256: Some(sha_a),
                },
                SoundboardPrefetchItem {
                    mxc: "mxc://example.org/clipB".to_owned(),
                    sha256: Some(sha_b.clone()),
                },
                // Duplicate in batch must be deduplicated.
                SoundboardPrefetchItem {
                    mxc: "mxc://example.org/clipB".to_owned(),
                    sha256: Some(sha_b.clone()),
                },
                // Invalid URI must be skipped.
                SoundboardPrefetchItem {
                    mxc: "https://evil.example/a.ogg".to_owned(),
                    sha256: None,
                },
            ],
        )?;
        assert_eq!(result.queued, 1);

        // Concurrent read of clipB should return verified audio with only 1 network hit total.
        let fetched = ctx
            .manager
            .read_cached_soundboard_audio("alice", "mxc://example.org/clipB", Some(&sha_b), None)
            .await?;
        assert_eq!(fetched.content_type, "audio/ogg");
        assert_eq!(fetched.sha256, sha_b);
        assert_eq!(hits_b.load(Ordering::SeqCst), 1);

        // Subsequent prefetch sees clipB cached and queues 0.
        let second = ctx.manager.prefetch_soundboard_pack(
            "alice",
            vec![SoundboardPrefetchItem {
                mxc: "mxc://example.org/clipB".to_owned(),
                sha256: Some(sha_b),
            }],
        )?;
        assert_eq!(second.queued, 0);
        Ok(())
    }

    #[tokio::test]
    async fn room_state_merges_parent_space_packs_local_allowlist_and_subscriptions() -> Result<()>
    {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let space_id = room_id!("!squad-space:example.org");
        let voice_room_id = room_id!("!voice-channel:example.org");

        let space_pack = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": ROOM_SOUNDBOARD_EVENT_TYPE,
            "state_key": "space-pack",
            "sender": user_id,
            "event_id": "$space-pack-ev",
            "origin_server_ts": 100,
            "content": {
                "pack": { "display_name": "Space Pack" },
                "sounds": {
                    "fanfare": { "url": "mxc://example.org/space-fanfare", "body": "Fanfare" }
                }
            }
        }))?;
        let space_child = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.space.child",
            "state_key": voice_room_id.as_str(),
            "sender": user_id,
            "event_id": "$space-child-ev",
            "origin_server_ts": 101,
            "content": { "via": ["example.org"] }
        }))?;
        let room_pack = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": ROOM_SOUNDBOARD_EVENT_TYPE,
            "state_key": "room-pack",
            "sender": user_id,
            "event_id": "$room-pack-ev",
            "origin_server_ts": 102,
            "content": {
                "pack": { "display_name": "Room Pack" },
                "sounds": {
                    "horn": { "url": "mxc://example.org/room-horn", "body": "Room Horn" }
                }
            }
        }))?;

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(space_child)
                    .add_state_event(space_pack),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(room_pack),
            )
            .await;

        let _account_data = mount_in_memory_account_data(&server, Vec::new()).await;

        // Mock /state fallback failure (500) so room/Space reads also prove local-store fallback,
        // and mock 404 for policy so defaults apply.
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state$"))
            .respond_with(ResponseTemplate::new(500).set_body_json(json!({
                "errcode": "M_UNKNOWN",
                "error": "transient"
            })))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/com\.tungstn\.soundboard\.policy/$",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "missing"
            })))
            .mount(server.server())
            .await;

        let room_state = ctx
            .manager
            .get_room_soundboard_state("alice", voice_room_id.as_str())
            .await?;
        assert_eq!(room_state.packs.len(), 1);
        assert_eq!(room_state.packs[0].pack_key, "room-pack");
        assert_eq!(room_state.packs[0].scope, SoundboardPackScope::Room);
        assert_eq!(room_state.parent_space_packs.len(), 1);
        assert_eq!(room_state.parent_space_packs[0].pack_key, "space-pack");
        assert_eq!(
            room_state.parent_space_packs[0].scope,
            SoundboardPackScope::ParentSpace
        );
        assert_eq!(room_state.policy, RoomSoundboardPolicy::default());

        let allowed = ctx
            .manager
            .read_local_allowed_soundboard_mxcs("alice", voice_room_id.as_str())
            .await?;
        assert!(allowed.contains("mxc://example.org/room-horn"));
        assert!(allowed.contains("mxc://example.org/space-fanfare"));

        // Subscriptions add & remove room packs cleanly.
        let sub = ctx
            .manager
            .subscribe_soundboard_pack("alice", voice_room_id.as_str(), "room-pack")
            .await?;
        assert_eq!(sub.len(), 1);
        assert_eq!(sub[0].room_id, voice_room_id.as_str());
        assert_eq!(sub[0].pack_key, "room-pack");

        let unsub = ctx
            .manager
            .unsubscribe_soundboard_pack("alice", voice_room_id.as_str(), "room-pack")
            .await?;
        assert!(unsub.is_empty());

        Ok(())
    }

    #[tokio::test]
    async fn create_personal_pack_prevalidates_before_vault_creation_and_blocks_vault_unsubscribe()
    -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let create_hits = Arc::new(AtomicUsize::new(0));
        let create_hits_hook = Arc::clone(&create_hits);
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(move |_req: &Request| {
                create_hits_hook.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "room_id": "!unexpected:example.org" }))
            })
            .mount(server.server())
            .await;

        let vault_id = "!existing-vault:example.org";
        let _account_data = mount_in_memory_account_data(
            &server,
            vec![(
                PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
                json!({
                    "version": 1,
                    "default_room_id": vault_id,
                    "room_ids": [vault_id]
                }),
            )],
        )
        .await;

        // Invalid pack key, blank display name, and corrupt avatar bytes MUST fail BEFORE creating a vault room.
        assert!(
            ctx.manager
                .create_personal_soundboard_pack(
                    "alice",
                    Some("bad key!"),
                    "Valid Name",
                    None,
                    None
                )
                .await
                .is_err()
        );
        assert!(
            ctx.manager
                .create_personal_soundboard_pack("alice", Some("ok"), "  \n\t ", None, None)
                .await
                .is_err()
        );
        assert!(
            ctx.manager
                .create_personal_soundboard_pack(
                    "alice",
                    Some("ok"),
                    "Valid Name",
                    Some(b"<svg>not-an-image</svg>".to_vec()),
                    None,
                )
                .await
                .is_err()
        );
        assert_eq!(
            create_hits.load(Ordering::SeqCst),
            0,
            "invalid inputs must fail before lazily provisioning a personal vault room"
        );

        // Both subscribe and unsubscribe MUST reject personal vault room IDs.
        assert!(
            ctx.manager
                .subscribe_soundboard_pack("alice", vault_id, "memes")
                .await
                .is_err()
        );
        assert!(
            ctx.manager
                .unsubscribe_soundboard_pack("alice", vault_id, "memes")
                .await
                .is_err()
        );
        Ok(())
    }

    #[tokio::test]
    async fn joined_parent_spaces_for_room_ignores_self_referential_space_cycles() -> Result<()> {
        // Pure filter-level verification: self-loop and mutual-cycle filters never return `room_id`
        // as its own parent while preserving distinct parent spaces in deduplicated order.
        let synthetic_filters = vec![
            tungstn_ipc_types::SpaceRoomFilter {
                client_id: "alice".to_owned(),
                space_id: "!cycle-a:example.org".to_owned(),
                room_ids: vec![
                    "!cycle-a:example.org".to_owned(),
                    "!cycle-b:example.org".to_owned(),
                ],
            },
            tungstn_ipc_types::SpaceRoomFilter {
                client_id: "alice".to_owned(),
                space_id: "!cycle-b:example.org".to_owned(),
                room_ids: vec![
                    "!cycle-a:example.org".to_owned(),
                    "!cycle-b:example.org".to_owned(),
                ],
            },
            tungstn_ipc_types::SpaceRoomFilter {
                client_id: "alice".to_owned(),
                space_id: "!cycle-b:example.org".to_owned(),
                room_ids: vec!["!cycle-a:example.org".to_owned()],
            },
        ];
        assert_eq!(
            crate::client::runtime::parent_space_ids_from_filters(
                &synthetic_filters,
                "!cycle-a:example.org"
            ),
            vec!["!cycle-b:example.org".to_owned()]
        );
        assert_eq!(
            crate::client::runtime::parent_space_ids_from_filters(
                &synthetic_filters,
                "!cycle-b:example.org"
            ),
            vec!["!cycle-a:example.org".to_owned()]
        );

        // End-to-end SDK SpaceService verification with self-loop (A -> A), mutual cycle (A <-> B),
        // and a child voice channel (A -> V).
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let space_a = room_id!("!cycle-a:example.org");
        let space_b = room_id!("!cycle-b:example.org");
        let voice_room = room_id!("!voice-in-cycle:example.org");

        let child_link = |target: &matrix_sdk::ruma::RoomId, event_id: &str| {
            serde_json::from_value::<
                matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
            >(json!({
                "type": "m.space.child",
                "state_key": target.as_str(),
                "sender": user_id,
                "event_id": event_id,
                "origin_server_ts": 100,
                "content": { "via": ["example.org"] }
            }))
            .expect("valid m.space.child event")
        };

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_a)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(child_link(space_a, "$self-a"))
                    .add_state_event(child_link(space_b, "$a-to-b"))
                    .add_state_event(child_link(voice_room, "$a-to-voice")),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_b)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(child_link(space_a, "$b-to-a")),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(voice_room)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let runtime = ctx.manager.resolve_runtime(Some("alice"))?;
        let parents_of_a = runtime
            .joined_parent_spaces_for_room(space_a.as_str())
            .await?;
        let parents_of_b = runtime
            .joined_parent_spaces_for_room(space_b.as_str())
            .await?;
        let parents_of_voice = runtime
            .joined_parent_spaces_for_room(voice_room.as_str())
            .await?;

        assert!(
            parents_of_a.iter().all(|room| room.room_id() != space_a),
            "space A must never appear as its own parent space"
        );
        assert!(
            parents_of_b.iter().all(|room| room.room_id() != space_b),
            "space B must never appear as its own parent space"
        );
        assert!(
            parents_of_voice
                .iter()
                .any(|room| room.room_id() == space_a),
            "voice room inside space A should still discover parent space A"
        );

        Ok(())
    }

    #[tokio::test]
    async fn create_personal_vault_room_emits_room_list_removal_immediately() -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());
        let mut events_rx = ctx.manager.events.subscribe();

        let vault_id = room_id!("!raced-vault:example.org");
        let _account_data = mount_in_memory_account_data(&server, Vec::new()).await;

        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": vault_id.as_str()
            })))
            .mount(server.server())
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/rooms/[^/]+/tags/m\.lowpriority$",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(server.server())
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/moe\.crafty\.room_soundboard/",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event_id": "$pack-ev"
            })))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(server.server())
            .await;

        // Pre-sync the room into the client so `create_room` resolves the joined room handle
        // (mirroring the race where `/sync` delivered the newly created room before `/createRoom` returned).
        server.sync_joined_room(&client, vault_id).await;

        let _state = ctx
            .manager
            .create_personal_soundboard_pack("alice", Some("default"), "My Sounds", None, None)
            .await?;

        let mut saw_removal = false;
        while let Ok(event) = events_rx.try_recv() {
            if let crate::event_bus::AppEvent::RoomListEntryRemoved { client_id, room_id } = event
                && client_id == "alice"
                && room_id == vault_id.as_str()
            {
                saw_removal = true;
                break;
            }
        }
        assert!(
            saw_removal,
            "vault creation must emit RoomListEntryRemoved even when replace_persisted later sees the room already hidden"
        );
        Ok(())
    }

    #[tokio::test]
    async fn prefetch_soundboard_pack_caps_batch_size_at_64_unique_items() -> Result<()> {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client);
        server.mock_versions().ok().mount().await;
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v1/media/download/example\.org/clip-",
            ))
            .respond_with(ResponseTemplate::new(404))
            .mount(server.server())
            .await;

        let mut items = Vec::with_capacity(105);
        for index in 0..100 {
            items.push(SoundboardPrefetchItem {
                mxc: format!("mxc://example.org/clip-{index}"),
                sha256: None,
            });
        }
        // Add duplicates at the end to verify deduplication + cap.
        for index in 0..5 {
            items.push(SoundboardPrefetchItem {
                mxc: format!("mxc://example.org/clip-{index}"),
                sha256: None,
            });
        }

        let result = ctx.manager.prefetch_soundboard_pack("alice", items)?;
        assert_eq!(result.queued, 64);
        Ok(())
    }

    #[tokio::test]
    async fn account_data_dual_read_gives_stable_precedence_and_stable_only_clears_stale_unstable()
    -> Result<()> {
        use super::{SoundboardWriteProtocol, set_soundboard_rooms_map_with_protocol};
        use crate::soundboard::{
            SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE, SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let account_data = mount_in_memory_account_data(
            &server,
            vec![(
                SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE,
                json!({
                    "org.example.keep": true,
                    "rooms": {
                        "!unstable-room:example.org": { "legacy_pack": {} }
                    }
                }),
            )],
        )
        .await;

        // 1. When `m.soundboard.rooms` is absent, read falls back cleanly to `moe.crafty.soundboard_rooms`.
        let unstable_only = ctx.manager.get_account_soundboard_state("alice").await?;
        assert_eq!(unstable_only.subscribed_refs.len(), 1);
        assert_eq!(
            unstable_only.subscribed_refs[0].room_id,
            "!unstable-room:example.org"
        );
        assert_eq!(unstable_only.subscribed_refs[0].pack_key, "legacy_pack");

        // 2. Once `m.soundboard.rooms` exists, it is authoritative and MUST NOT resurrect stale unstable refs.
        account_data.lock().insert(
            SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE.to_owned(),
            json!({
                "rooms": {
                    "!stable-room:example.org": { "stable_pack": {} }
                }
            }),
        );
        let stable_wins = ctx.manager.get_account_soundboard_state("alice").await?;
        assert_eq!(stable_wins.subscribed_refs.len(), 1);
        assert_eq!(
            stable_wins.subscribed_refs[0].room_id,
            "!stable-room:example.org"
        );
        assert_eq!(stable_wins.subscribed_refs[0].pack_key, "stable_pack");

        // 3. Explicit empty `m.soundboard.rooms` (`{"rooms":{}}`) suppresses stale unstable subscriptions (`[]`).
        account_data.lock().insert(
            SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE.to_owned(),
            json!({ "rooms": {} }),
        );
        let cleared_state = ctx.manager.get_account_soundboard_state("alice").await?;
        assert!(
            cleared_state.subscribed_refs.is_empty(),
            "empty stable m.soundboard.rooms must NOT resurrect deleted unstable subscriptions"
        );

        // 4. Verify `DualWrite` writes both, and `StableOnly` clears stale non-empty unstable rooms to `{}`.
        let session = ctx.manager.resolve_session(Some("alice"))?;
        account_data.lock().clear();
        let payload: serde_json::Map<String, Value> = serde_json::from_value(json!({
            "rooms": { "!r:example.org": { "p": {} } }
        }))?;
        set_soundboard_rooms_map_with_protocol(
            &session,
            payload.clone(),
            SoundboardWriteProtocol::DualWrite,
        )
        .await?;
        assert!(
            account_data
                .lock()
                .contains_key(SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE)
        );
        assert!(
            account_data
                .lock()
                .contains_key(SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE)
        );

        // Seed stale unstable alongside empty StableOnly write (simulating unsubscribing the last pack).
        account_data.lock().insert(
            SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE.to_owned(),
            json!({
                "org.example.preserved": "yes",
                "rooms": { "!legacy:example.org": { "old": {} } }
            }),
        );
        let empty_payload: serde_json::Map<String, Value> =
            serde_json::from_value(json!({ "rooms": {} }))?;
        set_soundboard_rooms_map_with_protocol(
            &session,
            empty_payload,
            SoundboardWriteProtocol::StableOnly,
        )
        .await?;
        assert_eq!(
            account_data.lock()[SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE],
            json!({ "rooms": {} })
        );
        assert_eq!(
            account_data.lock()[SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE]["rooms"],
            json!({}),
            "StableOnly write must clear stale non-empty unstable rooms so legacy clients see empty state too"
        );
        assert_eq!(
            account_data.lock()[SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE]["org.example.preserved"],
            "yes"
        );

        let after_delete = ctx.manager.get_account_soundboard_state("alice").await?;
        assert!(after_delete.subscribed_refs.is_empty());

        // When no unstable entry exists, StableOnly MUST NOT create one.
        account_data.lock().clear();
        set_soundboard_rooms_map_with_protocol(
            &session,
            payload,
            SoundboardWriteProtocol::StableOnly,
        )
        .await?;
        assert!(
            account_data
                .lock()
                .contains_key(SOUNDBOARD_ROOMS_EVENT_TYPE_STABLE)
        );
        assert!(
            !account_data
                .lock()
                .contains_key(SOUNDBOARD_ROOMS_EVENT_TYPE_UNSTABLE)
        );
        Ok(())
    }

    #[tokio::test]
    async fn strict_e2ee_room_packs_upload_encrypt_decrypt_ram_only_and_block_subscriptions()
    -> Result<()> {
        use std::collections::HashMap;

        use crate::error::CoreError;
        use crate::room::{AddSoundboardSoundInput, UpdateSoundboardSoundInput};
        use crate::soundboard::MAX_SOUNDBOARD_STATE_BYTES;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());
        server.mock_versions().ok().mount().await;
        server
            .mock_authenticated_media_config()
            .ok_default()
            .mount()
            .await;

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let e2ee_room_id = room_id!("!secret-voice:example.org");
        let plain_room_id = room_id!("!public-voice:example.org");
        let space_id = room_id!("!secret-space:example.org");

        let encryption_event = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.room.encryption",
            "state_key": "",
            "sender": user_id,
            "event_id": "$enc-ev",
            "origin_server_ts": 100,
            "content": { "algorithm": "m.megolm.v1.aes-sha2" }
        }))?;
        let space_enc_event = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.room.encryption",
            "state_key": "",
            "sender": user_id,
            "event_id": "$space-enc-ev",
            "origin_server_ts": 100,
            "content": { "algorithm": "m.megolm.v1.aes-sha2" }
        }))?;

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(e2ee_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(encryption_event),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(plain_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11)),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(space_enc_event),
            )
            .await;

        let _account_data = mount_in_memory_account_data(&server, Vec::new()).await;

        // In-memory room state store + media store for upload/download verification.
        let room_states: Arc<parking_lot::Mutex<HashMap<(String, String), Value>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::from([
                (
                    (e2ee_room_id.to_string(), "default".to_owned()),
                    json!({ "pack": { "display_name": "Secret Pack" }, "sounds": {} }),
                ),
                (
                    (plain_room_id.to_string(), "default".to_owned()),
                    json!({ "pack": { "display_name": "Public Pack" }, "sounds": {} }),
                ),
                (
                    (space_id.to_string(), "default".to_owned()),
                    json!({ "pack": { "display_name": "Space Pack" }, "sounds": {} }),
                ),
                (
                    (e2ee_room_id.to_string(), "almost_full".to_owned()),
                    json!({
                        "pack": { "display_name": "Full" },
                        "pad": "x".repeat(MAX_SOUNDBOARD_STATE_BYTES - 300),
                        "sounds": {}
                    }),
                ),
            ])));
        let uploaded_media: Arc<parking_lot::Mutex<HashMap<String, Vec<u8>>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::new()));
        let upload_counter = Arc::new(AtomicUsize::new(0));

        // Mock m.room.encryption state query for confirmed_room_encryption.
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state/m.room.encryption/",
                e2ee_room_id.as_str()
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "algorithm": "m.megolm.v1.aes-sha2"
            })))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state/m.room.encryption/",
                plain_room_id.as_str()
            )))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "Unencrypted"
            })))
            .mount(server.server())
            .await;

        // Mock policy 404 (defaults).
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/com\.tungstn\.soundboard\.policy/$",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "missing"
            })))
            .mount(server.server())
            .await;

        // Mock room /state and single-key state GET/PUT.
        let states_for_all = Arc::clone(&room_states);
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state$"))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let list: Vec<Value> = states_for_all
                    .lock()
                    .iter()
                    .filter(|((r, _), _)| r == &room_segment)
                    .map(|((_, key), content)| {
                        json!({
                            "type": ROOM_SOUNDBOARD_EVENT_TYPE,
                            "state_key": key,
                            "content": content,
                        })
                    })
                    .collect();
                ResponseTemplate::new(200).set_body_json(Value::Array(list))
            })
            .mount(server.server())
            .await;

        let states_for_get = Arc::clone(&room_states);
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/(moe\.crafty\.room_soundboard|m\.room\.soundboard)/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let event_type = segments[7];
                let state_key = decode_url_segment(segments[8]);
                if event_type == ROOM_SOUNDBOARD_EVENT_TYPE
                    && let Some(content) = states_for_get.lock().get(&(room_segment, state_key))
                {
                    ResponseTemplate::new(200).set_body_json(content.clone())
                } else {
                    ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND",
                        "error": "not found"
                    }))
                }
            })
            .mount(server.server())
            .await;

        let states_for_put = Arc::clone(&room_states);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/moe\.crafty\.room_soundboard/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let state_key = decode_url_segment(segments[8]);
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                states_for_put
                    .lock()
                    .insert((room_segment, state_key), body);
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$put-ev" }))
            })
            .mount(server.server())
            .await;

        let media_for_upload = Arc::clone(&uploaded_media);
        let counter_for_upload = Arc::clone(&upload_counter);
        Mock::given(method("POST"))
            .and(path("/_matrix/media/v3/upload"))
            .respond_with(move |req: &Request| {
                let id = counter_for_upload.fetch_add(1, Ordering::SeqCst) + 1;
                let media_id = format!("enc-{id}");
                media_for_upload
                    .lock()
                    .insert(media_id.clone(), req.body.clone());
                ResponseTemplate::new(200).set_body_json(
                    json!({ "content_uri": format!("mxc://example.org/{media_id}") }),
                )
            })
            .mount(server.server())
            .await;

        let media_for_download = Arc::clone(&uploaded_media);
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v1/media/download/example\.org/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let media_id = req.url.path().rsplit('/').next().unwrap_or_default();
                if let Some(bytes) = media_for_download.lock().get(media_id) {
                    ResponseTemplate::new(200).set_body_bytes(bytes.clone())
                } else {
                    ResponseTemplate::new(404)
                }
            })
            .mount(server.server())
            .await;

        // 1. `get_room_soundboard_state` accurately reports `is_encrypted_room`.
        let e2ee_state = ctx
            .manager
            .get_room_soundboard_state("alice", e2ee_room_id.as_str())
            .await?;
        assert!(e2ee_state.is_encrypted_room);
        let plain_state = ctx
            .manager
            .get_room_soundboard_state("alice", plain_room_id.as_str())
            .await?;
        assert!(!plain_state.is_encrypted_room);
        let space_state = ctx
            .manager
            .get_room_soundboard_state("alice", space_id.as_str())
            .await?;
        assert!(!space_state.is_encrypted_room);

        let plaintext_ogg = crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged(
            "strict-e2ee-secret",
            192,
        );
        let plaintext_sha = format_sha256_digest(&plaintext_ogg);

        // 2. Rejects `encrypt_audio: Some(true)` on unencrypted room & Space BEFORE uploading media.
        for bad_room in [plain_room_id.as_str(), space_id.as_str()] {
            let err = ctx
                .manager
                .add_room_soundboard_sound(
                    "alice",
                    bad_room,
                    "default",
                    AddSoundboardSoundInput {
                        shortcode: "nope".to_owned(),
                        body: "Nope".to_owned(),
                        audio_bytes: plaintext_ogg.clone(),
                        emoji: None,
                        emoji_url: None,
                        volume: 1.0,
                        duration_ms: Some(1000),
                        encrypt_audio: Some(true),
                    },
                )
                .await
                .expect_err("encrypted upload on non-E2EE room or Space must fail");
            assert!(matches!(err, CoreError::InvalidInput(_)));
        }
        assert_eq!(upload_counter.load(Ordering::SeqCst), 0);

        // 3. Pre-validates 48 KiB state limit with ~450-byte EncryptedFile placeholder BEFORE uploading media.
        let err = ctx
            .manager
            .add_room_soundboard_sound(
                "alice",
                e2ee_room_id.as_str(),
                "almost_full",
                AddSoundboardSoundInput {
                    shortcode: "overflow".to_owned(),
                    body: "Overflow".to_owned(),
                    audio_bytes: plaintext_ogg.clone(),
                    emoji: None,
                    emoji_url: None,
                    volume: 1.0,
                    duration_ms: Some(1000),
                    encrypt_audio: Some(true),
                },
            )
            .await
            .expect_err("near-full pack must fail state limit BEFORE upload");
        assert!(matches!(
            err,
            CoreError::Soundboard {
                code: crate::error::SoundboardErrorCode::StateLimitExceeded,
                ..
            }
        ));
        assert_eq!(
            upload_counter.load(Ordering::SeqCst),
            0,
            "media upload must NOT happen when pre-check exceeds 48 KiB"
        );

        // 4. Upload strict-E2EE clip into confirmed E2EE room.
        let pack = ctx
            .manager
            .add_room_soundboard_sound(
                "alice",
                e2ee_room_id.as_str(),
                "default",
                AddSoundboardSoundInput {
                    shortcode: "whisper".to_owned(),
                    body: "Secret Whisper".to_owned(),
                    audio_bytes: plaintext_ogg.clone(),
                    emoji: Some("🔒".to_owned()),
                    emoji_url: None,
                    volume: 0.85,
                    duration_ms: Some(1200),
                    encrypt_audio: Some(true),
                },
            )
            .await?;
        assert_eq!(pack.sounds.len(), 1);
        let item = &pack.sounds[0];
        assert!(item.has_encrypted_file);
        assert_eq!(item.url, "mxc://example.org/enc-1");
        assert_eq!(item.sha256.as_deref(), Some(plaintext_sha.as_str()));

        // Verify uploaded bytes are ciphertext (NOT plaintext) and state event omits top-level `url`.
        assert_ne!(
            uploaded_media.lock().get("enc-1").expect("uploaded blob"),
            &plaintext_ogg
        );
        let stored_entry = room_states.lock()
            [&(e2ee_room_id.to_string(), "default".to_owned())]["sounds"]["whisper"]
            .clone();
        assert!(stored_entry.get("url").is_none());
        assert!(stored_entry.get("file").is_some());
        assert_eq!(stored_entry["com.tungstn.soundboard.sha256"], plaintext_sha);

        // 5. Read via `read_cached_soundboard_audio(..., Some(e2ee_room_id))`:
        //    returns exact decrypted plaintext AND writes ZERO files to on-disk SoundboardCache!
        let decrypted = ctx
            .manager
            .read_cached_soundboard_audio(
                "alice",
                "mxc://example.org/enc-1",
                Some(&plaintext_sha),
                Some(e2ee_room_id.as_str()),
            )
            .await?;
        assert_eq!(decrypted.bytes, plaintext_ogg);
        assert_eq!(decrypted.content_type, "audio/ogg");
        assert_eq!(decrypted.sha256, plaintext_sha);

        let session = ctx.manager.get_client("alice").expect("session");
        let cache = ctx.manager.soundboard_cache_for_session(&session)?;
        assert!(
            !cache.has("mxc://example.org/enc-1", Some(&plaintext_sha)),
            "decrypted strict-E2EE audio must NEVER be persisted to on-disk SoundboardCache"
        );
        if cache.dir().exists() {
            assert_eq!(
                std::fs::read_dir(cache.dir())?.count(),
                0,
                "soundboard-cache directory must stay completely empty after strict-E2EE playback"
            );
        }

        // 6. Strict room-only scoping: subscribing to a pack containing an encrypted clip MUST fail.
        let sub_err = ctx
            .manager
            .subscribe_soundboard_pack("alice", e2ee_room_id.as_str(), "default")
            .await
            .expect_err("subscribing to strict-E2EE pack must be rejected");
        assert!(matches!(sub_err, CoreError::InvalidInput(_)));

        // 7. Update encryption lifecycle:
        //    - toggling encryption mode without replacement audio fails with InvalidInput;
        let toggle_err = ctx
            .manager
            .update_room_soundboard_sound(
                "alice",
                e2ee_room_id.as_str(),
                "default",
                "whisper",
                UpdateSoundboardSoundInput {
                    encrypt_audio: Some(false),
                    ..UpdateSoundboardSoundInput::default()
                },
            )
            .await
            .expect_err("changing encrypt_audio without audio_bytes must fail");
        assert!(matches!(toggle_err, CoreError::InvalidInput(_)));

        //    - replacing audio with `encrypt_audio: None` preserves encryption;
        let updated_ogg = crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged(
            "updated-secret",
            192,
        );
        let preserved = ctx
            .manager
            .update_room_soundboard_sound(
                "alice",
                e2ee_room_id.as_str(),
                "default",
                "whisper",
                UpdateSoundboardSoundInput {
                    audio_bytes: Some(updated_ogg.clone()),
                    encrypt_audio: None,
                    ..UpdateSoundboardSoundInput::default()
                },
            )
            .await?;
        assert!(preserved.sounds[0].has_encrypted_file);
        assert_ne!(
            uploaded_media.lock().get("enc-2").expect("re-encrypted"),
            &updated_ogg
        );

        //    - replacing audio with `encrypt_audio: Some(false)` switches to plaintext and removes `file`.
        let decrypted_switch = ctx
            .manager
            .update_room_soundboard_sound(
                "alice",
                e2ee_room_id.as_str(),
                "default",
                "whisper",
                UpdateSoundboardSoundInput {
                    audio_bytes: Some(updated_ogg.clone()),
                    encrypt_audio: Some(false),
                    ..UpdateSoundboardSoundInput::default()
                },
            )
            .await?;
        assert!(!decrypted_switch.sounds[0].has_encrypted_file);
        assert_eq!(
            uploaded_media
                .lock()
                .get("enc-3")
                .expect("plaintext upload"),
            &updated_ogg
        );
        let switched_entry = room_states.lock()[&(e2ee_room_id.to_string(), "default".to_owned())]
            ["sounds"]["whisper"]
            .clone();
        assert!(switched_entry.get("file").is_none());
        assert_eq!(switched_entry["url"], "mxc://example.org/enc-3");

        Ok(())
    }

    #[tokio::test]
    async fn share_personal_soundboard_pack_creates_readonly_room_syncs_reuses_and_protects_vault()
    -> Result<()> {
        use std::collections::HashMap;

        use crate::error::CoreError;
        use crate::soundboard::{
            PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE, SHARED_SOUNDBOARD_ROOM_TOPIC,
            SOUNDBOARD_EXT_SHARED_ROOM_ID,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let vault_room_id = room_id!("!private-vault:example.org");
        let shared_room_id = room_id!("!shared-pack-room:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(vault_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let account_data = mount_in_memory_account_data(
            &server,
            vec![(
                PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE,
                json!({
                    "version": 1,
                    "default_room_id": vault_room_id.as_str(),
                    "room_ids": [vault_room_id.as_str()]
                }),
            )],
        )
        .await;

        let room_states: Arc<parking_lot::Mutex<HashMap<(String, String), Value>>> =
            Arc::new(parking_lot::Mutex::new(HashMap::from([
                (
                    (vault_room_id.to_string(), "empty_pack".to_owned()),
                    json!({ "pack": { "display_name": "Empty" }, "sounds": {} }),
                ),
                (
                    (vault_room_id.to_string(), "memes".to_owned()),
                    json!({
                        "pack": { "display_name": "My Memes" },
                        "sounds": {
                            "horn": {
                                "url": "mxc://example.org/horn",
                                "body": "Air Horn",
                                "info": { "mimetype": "audio/ogg", "size": 1234 }
                            }
                        }
                    }),
                ),
            ])));

        let captured_creates: Arc<parking_lot::Mutex<Vec<Value>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));
        let invited_calls: Arc<parking_lot::Mutex<Vec<(String, String)>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));

        let states_for_all = Arc::clone(&room_states);
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state$"))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let list: Vec<Value> = states_for_all
                    .lock()
                    .iter()
                    .filter(|((r, _), _)| r == &room_segment)
                    .map(|((_, key), content)| {
                        json!({
                            "type": ROOM_SOUNDBOARD_EVENT_TYPE,
                            "state_key": key,
                            "content": content,
                        })
                    })
                    .collect();
                ResponseTemplate::new(200).set_body_json(Value::Array(list))
            })
            .mount(server.server())
            .await;

        let states_for_get = Arc::clone(&room_states);
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/(moe\.crafty\.room_soundboard|m\.room\.soundboard)/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let event_type = segments[7];
                let state_key = decode_url_segment(segments[8]);
                if event_type == ROOM_SOUNDBOARD_EVENT_TYPE
                    && let Some(content) = states_for_get.lock().get(&(room_segment, state_key))
                {
                    ResponseTemplate::new(200).set_body_json(content.clone())
                } else {
                    ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND",
                        "error": "not found"
                    }))
                }
            })
            .mount(server.server())
            .await;

        let states_for_put = Arc::clone(&room_states);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/moe\.crafty\.room_soundboard/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let state_key = decode_url_segment(segments[8]);
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                states_for_put
                    .lock()
                    .insert((room_segment, state_key), body);
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$put-ev" }))
            })
            .mount(server.server())
            .await;

        // Emulate Matrix Room Version 12 (MSC4289): reject HTTP 403 M_FORBIDDEN if `users` is
        // sent inside `power_level_content_override` or an `m.room.power_levels` initial_state event.
        let creates_sink = Arc::clone(&captured_creates);
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(move |req: &Request| {
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                let override_has_users = body
                    .get("power_level_content_override")
                    .and_then(|v| v.get("users"))
                    .is_some();
                let initial_pl_has_users = body
                    .get("initial_state")
                    .and_then(Value::as_array)
                    .is_some_and(|events| {
                        events.iter().any(|ev| {
                            ev.get("type").and_then(Value::as_str) == Some("m.room.power_levels")
                                && ev.get("content").and_then(|c| c.get("users")).is_some()
                        })
                    });
                if override_has_users || initial_pl_has_users {
                    return ResponseTemplate::new(403).set_body_json(json!({
                        "errcode": "M_FORBIDDEN",
                        "error": "Room version 12 forbids setting creator in m.room.power_levels.users"
                    }));
                }
                creates_sink.lock().push(body);
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "room_id": shared_room_id.as_str() }))
            })
            .mount(server.server())
            .await;

        let invites_sink = Arc::clone(&invited_calls);
        Mock::given(method("POST"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/invite$"))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                let target = body["user_id"].as_str().unwrap_or_default().to_owned();
                invites_sink.lock().push((room_segment, target.clone()));
                if target == "@unreachable:bad.invalid" {
                    ResponseTemplate::new(403).set_body_json(json!({
                        "errcode": "M_FORBIDDEN",
                        "error": "User does not accept invites"
                    }))
                } else {
                    ResponseTemplate::new(200).set_body_json(json!({}))
                }
            })
            .mount(server.server())
            .await;

        // 1. Pre-validation rejects invalid MXID, >50 invites, empty pack key, missing pack, and 0-sound pack
        //    BEFORE calling `/createRoom`.
        assert!(matches!(
            ctx.manager
                .share_personal_soundboard_pack("alice", "memes", vec!["not-an-mxid".to_owned()])
                .await,
            Err(CoreError::InvalidInput(_))
        ));
        let too_many: Vec<String> = (0..51).map(|i| format!("@user{i}:example.org")).collect();
        assert!(matches!(
            ctx.manager
                .share_personal_soundboard_pack("alice", "memes", too_many)
                .await,
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            ctx.manager
                .share_personal_soundboard_pack("alice", " ", Vec::new())
                .await,
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            ctx.manager
                .share_personal_soundboard_pack("alice", "does_not_exist", Vec::new())
                .await,
            Err(CoreError::InvalidInput(_))
        ));
        assert!(matches!(
            ctx.manager
                .share_personal_soundboard_pack("alice", "empty_pack", Vec::new())
                .await,
            Err(CoreError::InvalidInput(_))
        ));
        assert!(
            captured_creates.lock().is_empty(),
            "invalid share inputs must fail before calling createRoom"
        );

        // 2. First share creates a dedicated private unencrypted read-only room, invites deduplicated
        //    friends (skipping self), reports partial failure, and records `shared_room_id` on vault pack.
        let first = ctx
            .manager
            .share_personal_soundboard_pack(
                "alice",
                "memes",
                vec![
                    user_id.to_string(),
                    "@bob:example.org".to_owned(),
                    "@bob:example.org".to_owned(),
                    "@unreachable:bad.invalid".to_owned(),
                ],
            )
            .await?;
        assert!(first.created_room);
        assert_eq!(first.room_id, shared_room_id.as_str());
        assert_eq!(first.pack_key, "memes");
        assert_eq!(first.invited_user_ids, vec!["@bob:example.org"]);
        assert_eq!(first.failed_invites.len(), 1);
        assert_eq!(first.failed_invites[0].user_id, "@unreachable:bad.invalid");
        assert_eq!(
            first.failed_invites[0].message, "Permission denied",
            "per-invite error must be sanitized rather than exposing raw homeserver error strings"
        );

        // Inspect `/createRoom` payload: private, unencrypted, immutable shared-pack room type,
        // v12-safe `power_level_content_override` (state_default: 50, users_default: 0, NO `users` map).
        let create_payload = captured_creates.lock()[0].clone();
        assert_eq!(create_payload["preset"], "private_chat");
        assert_eq!(create_payload["name"], "Soundboard: My Memes");
        assert_eq!(create_payload["topic"], SHARED_SOUNDBOARD_ROOM_TOPIC);
        assert_eq!(
            create_payload["creation_content"]["type"],
            SHARED_SOUNDBOARD_ROOM_TYPE
        );
        let initial_state = create_payload["initial_state"]
            .as_array()
            .expect("initial_state array");
        assert!(
            !initial_state
                .iter()
                .any(|ev| ev["type"] == "m.room.encryption"),
            "shareable pack room must be unencrypted"
        );
        assert!(initial_state.iter().any(|ev| {
            ev["type"] == "m.room.history_visibility"
                && ev["content"]["history_visibility"] == "joined"
        }));
        assert!(initial_state.iter().any(|ev| {
            ev["type"] == "m.room.guest_access" && ev["content"]["guest_access"] == "forbidden"
        }));
        assert!(
            !initial_state
                .iter()
                .any(|ev| ev["type"] == "m.room.power_levels"),
            "read-only power levels must use power_level_content_override rather than initial_state"
        );
        let pl_override = create_payload
            .get("power_level_content_override")
            .expect("power_level_content_override present");
        assert_eq!(pl_override["state_default"], 50);
        assert_eq!(pl_override["users_default"], 0);
        assert!(
            pl_override.get("users").is_none(),
            "power_level_content_override must omit users for Matrix room v12 compatibility"
        );

        // Verify vault protection invariants:
        // - NEVER invited anyone to the private vault room;
        assert!(
            invited_calls
                .lock()
                .iter()
                .all(|(room, _)| room == shared_room_id.as_str()),
            "invites MUST target only the shareable room, never the private vault"
        );
        // - NEVER added shareable room to `com.tungstn.soundboard.personal_rooms`;
        let personal_room_ids =
            account_data.lock()[PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE]["room_ids"]
                .as_array()
                .expect("room_ids")
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>();
        assert_eq!(personal_room_ids, vec![vault_room_id.as_str()]);
        // - Vault pack has `shared_room_id` persisted; shared room copy strips `shared_room_id`.
        assert_eq!(
            room_states.lock()[&(vault_room_id.to_string(), "memes".to_owned())]
                [SOUNDBOARD_EXT_SHARED_ROOM_ID],
            shared_room_id.as_str()
        );
        assert!(
            room_states.lock()[&(shared_room_id.to_string(), "memes".to_owned())]
                .get(SOUNDBOARD_EXT_SHARED_ROOM_ID)
                .is_none()
        );

        // `get_account_soundboard_state` exposes `shared_room_id` on the personal pack.
        let acct_state = ctx.manager.get_account_soundboard_state("alice").await?;
        let memes_pack = acct_state
            .personal_packs
            .iter()
            .find(|p| p.pack_key == "memes")
            .expect("memes pack");
        assert_eq!(
            memes_pack.shared_room_id.as_deref(),
            Some(shared_room_id.as_str())
        );

        // 3. Immediate repeat share BEFORE `/sync` delivers `m.room.power_levels` MUST reuse the
        //    freshly created shareable room (`created_room == false`) without creating a duplicate!
        room_states
            .lock()
            .get_mut(&(vault_room_id.to_string(), "memes".to_owned()))
            .expect("vault memes")
            .as_object_mut()
            .expect("obj")["sounds"]
            .as_object_mut()
            .expect("sounds")
            .insert(
                "drum".to_owned(),
                json!({ "url": "mxc://example.org/drum", "body": "Drum" }),
            );

        let immediate_repeat = ctx
            .manager
            .share_personal_soundboard_pack("alice", "memes", vec!["@carol:example.org".to_owned()])
            .await?;
        assert!(
            !immediate_repeat.created_room,
            "immediate repeat share before /sync must reuse existing room instead of duplicating"
        );
        assert_eq!(immediate_repeat.room_id, shared_room_id.as_str());
        assert_eq!(
            immediate_repeat.invited_user_ids,
            vec!["@carol:example.org"]
        );
        assert_eq!(
            captured_creates.lock().len(),
            1,
            "re-sharing before /sync must not call createRoom a second time"
        );
        assert!(
            room_states.lock()[&(shared_room_id.to_string(), "memes".to_owned())]["sounds"]
                .get("drum")
                .is_some(),
            "new sound from vault pack must sync to the shareable room before /sync"
        );

        // 4. Subsequent repeat share AFTER `/sync` delivers `m.room.create` with the immutable
        //    `SHARED_SOUNDBOARD_ROOM_TYPE` also reuses cleanly.
        let shared_create_ev = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.room.create",
            "state_key": "",
            "sender": user_id,
            "event_id": "$shared-create",
            "origin_server_ts": 200,
            "content": {
                "room_version": "11",
                "type": SHARED_SOUNDBOARD_ROOM_TYPE
            }
        }))?;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(shared_room_id).add_state_event(shared_create_ev),
            )
            .await;
        let after_sync = ctx
            .manager
            .share_personal_soundboard_pack("alice", "memes", Vec::new())
            .await?;
        assert!(!after_sync.created_room);
        assert_eq!(after_sync.room_id, shared_room_id.as_str());
        assert_eq!(captured_creates.lock().len(), 1);

        Ok(())
    }

    #[tokio::test]
    async fn strict_e2ee_decryption_rejects_parent_space_and_vault_and_preserves_hash_mismatch()
    -> Result<()> {
        use std::io::Read;

        use matrix_sdk_base::crypto::AttachmentEncryptor;

        use crate::error::{CoreError, SoundboardErrorCode};

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());
        server.mock_versions().ok().mount().await;

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let space_id = room_id!("!parent-space:example.org");
        let child_room_id = room_id!("!child-voice:example.org");
        let vault_room_id = room_id!("!hidden-vault:example.org");

        // Encrypt a clip and place its `EncryptedFile` into BOTH the parent Space and hidden vault room.
        let secret_ogg = crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged(
            "space-and-vault-secret",
            192,
        );
        let secret_sha = format_sha256_digest(&secret_ogg);
        let mut cursor = std::io::Cursor::new(&secret_ogg);
        let mut encryptor = AttachmentEncryptor::new(&mut cursor);
        let mut secret_ciphertext = Vec::new();
        encryptor.read_to_end(&mut secret_ciphertext)?;
        let mut file_json = serde_json::to_value(encryptor.finish())?;
        file_json.as_object_mut().expect("obj").insert(
            "url".to_owned(),
            Value::String("mxc://example.org/space-secret".to_owned()),
        );

        let make_pack_ev = |event_id: &str, file: Value| {
            serde_json::from_value::<
                matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
            >(json!({
                "type": ROOM_SOUNDBOARD_EVENT_TYPE,
                "state_key": "default",
                "sender": user_id,
                "event_id": event_id,
                "origin_server_ts": 100,
                "content": {
                    "pack": { "display_name": "Pack" },
                    "sounds": {
                        "sec": {
                            "file": file,
                            "body": "Secret",
                            "com.tungstn.soundboard.sha256": secret_sha
                        }
                    }
                }
            }))
            .expect("pack state event")
        };
        let space_child_ev = serde_json::from_value::<
            matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
        >(json!({
            "type": "m.space.child",
            "state_key": child_room_id.as_str(),
            "sender": user_id,
            "event_id": "$space-child",
            "origin_server_ts": 101,
            "content": { "via": ["example.org"] }
        }))?;

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .add_state_event(
                        events
                            .create(&user_id, RoomVersionId::V11)
                            .with_space_type(),
                    )
                    .add_state_event(space_child_ev)
                    .add_state_event(make_pack_ev("$space-sec", file_json.clone())),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(child_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11)),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(vault_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(make_pack_ev("$vault-sec", file_json)),
            )
            .await;

        let session = ctx.manager.resolve_session(Some("alice"))?;
        session.add_hidden_vault_room(vault_room_id.to_owned());

        // Mock /state returning empty for child room and returning the encrypted pack for Space/vault.
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state",
                child_room_id.as_str()
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
            .mount(server.server())
            .await;

        let plain_ogg = crate::soundboard_audio_bounds::test_fixtures::valid_ogg_opus_tagged(
            "normal-plaintext",
            192,
        );
        let wrong_sha = format_sha256_digest(b"OggS-different-audio");
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/space-secret",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(secret_ciphertext))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/plain-clip",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(plain_ogg))
            .mount(server.server())
            .await;

        // 1. Child room MUST NOT decrypt an encrypted clip stored in its parent Space!
        let child_err = ctx
            .manager
            .read_cached_soundboard_audio(
                "alice",
                "mxc://example.org/space-secret",
                Some(&secret_sha),
                Some(child_room_id.as_str()),
            )
            .await
            .expect_err("child room must not decrypt encrypted clip from parent Space");
        assert!(matches!(
            child_err,
            CoreError::Soundboard {
                code: SoundboardErrorCode::UnsupportedAudio,
                ..
            }
        ));

        // 2. Direct lookup against Space room ID or hidden vault room ID MUST refuse decryption too!
        for forbidden_room in [space_id.as_str(), vault_room_id.as_str()] {
            let err = ctx
                .manager
                .read_cached_soundboard_audio(
                    "alice",
                    "mxc://example.org/space-secret",
                    Some(&secret_sha),
                    Some(forbidden_room),
                )
                .await
                .expect_err("Space and hidden vault rooms must never decrypt strict-E2EE clips");
            assert!(matches!(
                err,
                CoreError::Soundboard {
                    code: SoundboardErrorCode::UnsupportedAudio,
                    ..
                }
            ));
        }

        // 3. When `room_id` is supplied for a plaintext clip whose SHA-256 does not match,
        //    `read_cached_soundboard_audio` MUST preserve `HashMismatch` (NOT mask as `UnsupportedAudio`).
        let hash_err = ctx
            .manager
            .read_cached_soundboard_audio(
                "alice",
                "mxc://example.org/plain-clip",
                Some(&wrong_sha),
                Some(child_room_id.as_str()),
            )
            .await
            .expect_err("wrong sha256 on plaintext clip must fail");
        assert!(
            matches!(
                hash_err,
                CoreError::Soundboard {
                    code: SoundboardErrorCode::HashMismatch,
                    ..
                }
            ),
            "expected HashMismatch to be preserved when room_id is supplied, got {hash_err:?}"
        );

        Ok(())
    }

    #[tokio::test]
    async fn share_personal_soundboard_pack_refuses_tampered_shared_room_id_for_e2ee_or_untyped_chat_rooms()
    -> Result<()> {
        use parking_lot::Mutex;
        use std::collections::HashMap;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client.clone());
        server.mock_versions().ok().mount().await;

        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let vault_room_id = room_id!("!vault-tamper:example.org");
        let e2ee_chat_id = room_id!("!private-e2ee-chat:example.org");
        let untyped_chat_id = room_id!("!untyped-private-chat:example.org");
        let fresh_shared_1 = room_id!("!fresh-shared-1:example.org");
        let fresh_shared_2 = room_id!("!fresh-shared-2:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(vault_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11)),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(e2ee_chat_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(events.room_encryption()),
            )
            .await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(untyped_chat_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11)),
            )
            .await;

        let account_data = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
        account_data.lock().insert(
            PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE.to_owned(),
            json!({ "room_ids": [vault_room_id.as_str()] }),
        );
        let room_states = Arc::new(Mutex::new(HashMap::<(String, String), Value>::new()));
        let state_writes = Arc::new(Mutex::new(Vec::<String>::new()));
        let invite_targets = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let create_counter = Arc::new(AtomicUsize::new(0));

        // Seed two vault packs whose `com.tungstn.soundboard.shared_room_id` has been tampered
        // to point at (a) a private E2EE chat room and (b) an untyped unencrypted private chat room.
        room_states.lock().insert(
            (vault_room_id.to_string(), "pack_e2ee_target".to_owned()),
            json!({
                "pack": { "display_name": "Pack A" },
                "com.tungstn.soundboard.shared_room_id": e2ee_chat_id.as_str(),
                "sounds": { "horn": { "url": "mxc://example.org/horn", "body": "Horn" } }
            }),
        );
        room_states.lock().insert(
            (vault_room_id.to_string(), "pack_untyped_target".to_owned()),
            json!({
                "pack": { "display_name": "Pack B" },
                "com.tungstn.soundboard.shared_room_id": untyped_chat_id.as_str(),
                "sounds": { "bell": { "url": "mxc://example.org/bell", "body": "Bell" } }
            }),
        );

        let acct_get = Arc::clone(&account_data);
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/account_data/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let event_type =
                    decode_url_segment(req.url.path().rsplit('/').next().unwrap_or_default());
                match acct_get.lock().get(&event_type).cloned() {
                    Some(content) => ResponseTemplate::new(200).set_body_json(content),
                    None => ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND",
                        "error": "Account data not found"
                    })),
                }
            })
            .mount(server.server())
            .await;

        let states_get = Arc::clone(&room_states);
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/[^/]+/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let event_type = decode_url_segment(segments[7]);
                let state_key = decode_url_segment(segments[8]);
                if event_type != ROOM_SOUNDBOARD_EVENT_TYPE {
                    return ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND",
                        "error": "Not found"
                    }));
                }
                match states_get.lock().get(&(room_segment, state_key)).cloned() {
                    Some(content) => ResponseTemplate::new(200).set_body_json(content),
                    None => ResponseTemplate::new(404).set_body_json(json!({
                        "errcode": "M_NOT_FOUND",
                        "error": "Not found"
                    })),
                }
            })
            .mount(server.server())
            .await;

        let states_put = Arc::clone(&room_states);
        let writes_sink = Arc::clone(&state_writes);
        Mock::given(method("PUT"))
            .and(path_regex(
                r"^/_matrix/client/v3/rooms/[^/]+/state/[^/]+/[^/]+$",
            ))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let state_key = decode_url_segment(segments[8]);
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                writes_sink.lock().push(room_segment.clone());
                states_put.lock().insert((room_segment, state_key), body);
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$ev" }))
            })
            .mount(server.server())
            .await;

        let counter_hook = Arc::clone(&create_counter);
        Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(move |_req: &Request| {
                let idx = counter_hook.fetch_add(1, Ordering::SeqCst);
                let next_id = if idx == 0 {
                    fresh_shared_1.as_str()
                } else {
                    fresh_shared_2.as_str()
                };
                ResponseTemplate::new(200).set_body_json(json!({ "room_id": next_id }))
            })
            .mount(server.server())
            .await;

        let invites_sink = Arc::clone(&invite_targets);
        Mock::given(method("POST"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/invite$"))
            .respond_with(move |req: &Request| {
                let segments: Vec<&str> = req.url.path().split('/').collect();
                let room_segment = decode_url_segment(segments[5]);
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(json!({}));
                let target = body["user_id"].as_str().unwrap_or_default().to_owned();
                invites_sink.lock().push((room_segment, target));
                ResponseTemplate::new(200).set_body_json(json!({}))
            })
            .mount(server.server())
            .await;

        // 1. Tampered pointer to E2EE private chat room must be rejected; creates fresh shared room.
        let res_a = ctx
            .manager
            .share_personal_soundboard_pack(
                "alice",
                "pack_e2ee_target",
                vec!["@friend:example.org".to_owned()],
            )
            .await?;
        assert!(res_a.created_room);
        assert_eq!(res_a.room_id, fresh_shared_1.as_str());

        // 2. Tampered pointer to untyped unencrypted private chat room must ALSO be rejected.
        let res_b = ctx
            .manager
            .share_personal_soundboard_pack(
                "alice",
                "pack_untyped_target",
                vec!["@friend:example.org".to_owned()],
            )
            .await?;
        assert!(res_b.created_room);
        assert_eq!(res_b.room_id, fresh_shared_2.as_str());

        // Neither victim chat room ever received a state write or an invite!
        for victim in [e2ee_chat_id.as_str(), untyped_chat_id.as_str()] {
            assert!(
                !state_writes.lock().iter().any(|r| r == victim),
                "victim room {victim} must never receive soundboard state writes"
            );
            assert!(
                !invite_targets.lock().iter().any(|(r, _)| r == victim),
                "victim room {victim} must never receive share invites"
            );
        }

        Ok(())
    }

    #[tokio::test]
    async fn builtin_tungstn_pack_is_exposed_read_from_ram_and_lazily_uploaded_once() -> Result<()>
    {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let ctx = SoundboardTestContext::new()?;
        ctx.register_client("alice", client);
        server.mock_versions().ok().mount().await;

        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/v3/user/[^/]+/account_data/[^/]+$",
            ))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({
                "errcode": "M_NOT_FOUND",
                "error": "Account data not found"
            })))
            .mount(server.server())
            .await;

        Mock::given(method("GET"))
            .and(path("/_matrix/client/v1/media/config"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "m.upload.size": 1_048_576 })),
            )
            .mount(server.server())
            .await;

        let upload_hits = Arc::new(AtomicUsize::new(0));
        let upload_hits_hook = Arc::clone(&upload_hits);
        Mock::given(method("POST"))
            .and(path_regex(r"^/_matrix/media/v3/upload"))
            .respond_with(move |_req: &Request| {
                let n = upload_hits_hook.fetch_add(1, Ordering::SeqCst);
                ResponseTemplate::new(200).set_body_json(
                    json!({ "content_uri": format!("mxc://example.org/builtin-up-{n}") }),
                )
            })
            .mount(server.server())
            .await;

        // 1. Account soundboard state exposes the built-in Tungstn pack even with no vault room.
        let state = ctx.manager.get_account_soundboard_state("alice").await?;
        assert_eq!(
            state.vault_status,
            PersonalSoundboardVaultStatus::NotCreated
        );
        assert_eq!(state.builtin_packs.len(), 1);
        let pack = &state.builtin_packs[0];
        assert_eq!(pack.display_name.as_deref(), Some("Tungstn"));
        assert_eq!(pack.scope, SoundboardPackScope::BuiltIn);
        assert!(!pack.can_edit);
        assert_eq!(pack.sounds.len(), 9);

        let airhorn = pack
            .sounds
            .iter()
            .find(|item| item.shortcode == "airhorn")
            .expect("airhorn clip in Tungstn pack");
        let airhorn_sha = airhorn.sha256.as_deref().expect("airhorn sha256");

        // 2. Direct read and federated sha256 fast-path both resolve from RAM with zero network downloads.
        let direct = ctx
            .manager
            .read_cached_soundboard_audio("alice", &airhorn.url, Some(airhorn_sha), None)
            .await?;
        assert_eq!(direct.content_type, "audio/ogg");
        assert_eq!(direct.sha256, airhorn_sha);
        assert!(!direct.bytes.is_empty());

        let fast_path = ctx
            .manager
            .read_cached_soundboard_audio(
                "alice",
                "mxc://peer.example.org/federated-airhorn",
                Some(airhorn_sha),
                None,
            )
            .await?;
        assert_eq!(fast_path.bytes, direct.bytes);

        // 3. Prefetch skips built-in MXCs and built-in digests cleanly.
        let prefetch = ctx.manager.prefetch_soundboard_pack(
            "alice",
            vec![
                SoundboardPrefetchItem {
                    mxc: airhorn.url.clone(),
                    sha256: airhorn.sha256.clone(),
                },
                SoundboardPrefetchItem {
                    mxc: "mxc://peer.example.org/federated-airhorn".to_owned(),
                    sha256: airhorn.sha256.clone(),
                },
            ],
        )?;
        assert_eq!(prefetch.queued, 0);

        // 4. Lazy upload uploads once and caches across repeat triggers.
        let (uploaded_first, digest_first) = ctx
            .manager
            .resolve_or_upload_builtin_soundboard_mxc("alice", &airhorn.url)
            .await?
            .expect("built-in upload resolved");
        assert_eq!(uploaded_first, "mxc://example.org/builtin-up-0");
        assert_eq!(digest_first, airhorn_sha);
        assert_eq!(upload_hits.load(Ordering::SeqCst), 1);

        let (uploaded_second, digest_second) = ctx
            .manager
            .resolve_or_upload_builtin_soundboard_mxc("alice", &airhorn.url)
            .await?
            .expect("cached built-in upload resolved");
        assert_eq!(uploaded_second, uploaded_first);
        assert_eq!(digest_second, airhorn_sha);
        assert_eq!(upload_hits.load(Ordering::SeqCst), 1);

        // 5. Subscribe / unsubscribe reject the synthetic built-in room ID.
        assert!(
            ctx.manager
                .subscribe_soundboard_pack(
                    "alice",
                    crate::soundboard_defaults::BUILTIN_SOUNDBOARD_ROOM_ID,
                    "tungstn",
                )
                .await
                .is_err()
        );
        assert!(
            ctx.manager
                .unsubscribe_soundboard_pack(
                    "alice",
                    crate::soundboard_defaults::BUILTIN_SOUNDBOARD_ROOM_ID,
                    "tungstn",
                )
                .await
                .is_err()
        );

        Ok(())
    }
}

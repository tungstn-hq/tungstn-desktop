//! Focused room/Space/vault `moe.crafty.room_soundboard` / `m.room.soundboard` state CRUD capability.

use std::collections::{HashMap, HashSet};

use matrix_sdk::{
    room::Room as MatrixRoom,
    ruma::{
        api::client::state::{get_state_event_for_key, get_state_events},
        events::{StateEventType, room::EncryptedFile},
    },
};
use mime::Mime;
use serde_json::{Map, Value, json};
use tungstn_ipc_types::{SoundboardPack, SoundboardPackScope};

use crate::{
    error::{CoreError, Result, SoundboardErrorCode},
    media::detect_image_mime,
    room::{
        confirmed_room_encryption,
        state_event::{raw_state_content, state_content_objects_for_type},
    },
    soundboard::{
        ACTIVE_SOUNDBOARD_WRITE_PROTOCOL, MAX_SOUNDBOARD_UPLOAD_BYTES,
        ROOM_SOUNDBOARD_EVENT_TYPE_STABLE, ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE, SoundEntryCreate,
        SoundEntryMedia, SoundEntryUpdate, SoundboardWriteProtocol, apply_pack_metadata,
        ensure_state_size_limit, find_encrypted_file_in_pack_content, format_sha256_digest,
        insert_sound_entry, is_valid_create_shortcode, is_valid_pack_key,
        merge_soundboard_state_maps, parse_soundboard_pack, placeholder_encrypted_file_json,
        remove_sound_entry, slugify_pack_key, sound_entry_has_encrypted_file, update_sound_entry,
        validate_create_body, validate_emoji,
    },
    soundboard_audio_bounds::{SoundboardAudioBoundsError, validate_soundboard_audio_container},
};

/// Input for adding a new sound clip to a soundboard pack.
#[derive(Debug, Clone)]
pub struct AddSoundboardSoundInput {
    pub shortcode: String,
    pub body: String,
    pub audio_bytes: Vec<u8>,
    pub duration_ms: Option<u64>,
    pub emoji: Option<String>,
    pub emoji_url: Option<String>,
    pub volume: f32,
    pub encrypt_audio: Option<bool>,
}

/// Input for updating an existing sound clip in a soundboard pack.
#[derive(Debug, Clone, Default)]
pub struct UpdateSoundboardSoundInput {
    pub new_shortcode: Option<String>,
    pub body: Option<String>,
    pub audio_bytes: Option<Vec<u8>>,
    pub duration_ms: Option<Option<u64>>,
    pub emoji: Option<Option<String>>,
    pub emoji_url: Option<Option<String>>,
    pub volume: Option<f32>,
    pub encrypt_audio: Option<bool>,
}

/// Pre-validated and prepared pack avatar image ready for media upload.
pub(crate) struct PreparedPackAvatar {
    data: Vec<u8>,
    mime_type: String,
}

const PLACEHOLDER_AVATAR_MXC: &str = "mxc://placeholder.invalid/000000000000000000000000";

/// Validate and prepare a pack avatar image before any room creation or media upload.
pub(crate) async fn prepare_pack_avatar(avatar_bytes: Vec<u8>) -> Result<PreparedPackAvatar> {
    let detected_mime = detect_image_mime(&avatar_bytes);
    if !matches!(
        detected_mime,
        "image/jpeg" | "image/png" | "image/gif" | "image/webp"
    ) {
        return Err(CoreError::ImagePreparation(
            crate::image_upload::PreparationError::Unsupported,
        ));
    }
    let (data, mime_type) =
        crate::image_upload::prepare_required_image(avatar_bytes, detected_mime)
            .await?
            .into_parts();
    Ok(PreparedPackAvatar { data, mime_type })
}

/// Validate pack-creation metadata (`pack_key`, `display_name`, `attribution`, and 48 KiB
/// serialized ceiling) before provisioning a vault room or uploading an avatar.
pub(crate) fn validate_create_pack_metadata(
    pack_key: Option<&str>,
    display_name: &str,
    has_avatar: bool,
    attribution: Option<&str>,
) -> Result<()> {
    if let Some(explicit) = pack_key.map(str::trim).filter(|key| !key.is_empty())
        && !is_valid_pack_key(explicit)
    {
        return Err(CoreError::msg(
            "Soundboard pack key must match ^[a-zA-Z0-9_-]{1,64}$",
        ));
    }
    let placeholder_avatar = has_avatar.then(|| Some(PLACEHOLDER_AVATAR_MXC.to_owned()));
    let _ = apply_pack_metadata(
        Map::new(),
        Some(display_name),
        placeholder_avatar,
        attribution.map(Some),
    )?;
    Ok(())
}

/// Focused room soundboard-pack API borrowed from a [`crate::room::RoomHandle`].
pub struct RoomSoundboard<'a> {
    client_id: &'a str,
    room: &'a MatrixRoom,
}

impl<'a> RoomSoundboard<'a> {
    pub(crate) fn new(client_id: &'a str, room: &'a MatrixRoom) -> Self {
        Self { client_id, room }
    }

    /// Client id that owns this room soundboard view.
    pub fn client_id(&self) -> &str {
        self.client_id
    }

    /// Matrix room id for this soundboard view.
    pub fn room_id(&self) -> String {
        self.room.room_id().to_string()
    }

    /// Whether the local user can publish `moe.crafty.room_soundboard` state events in this room.
    pub async fn can_edit(&self) -> bool {
        can_edit_room_soundboard_for_scope(self.room, SoundboardPackScope::Room).await
    }

    /// Read all active (non-tombstoned) soundboard packs in this room, fetching authoritative
    /// room state from the homeserver with local state-store fallback.
    pub async fn packs(&self, scope: SoundboardPackScope) -> Result<Vec<SoundboardPack>> {
        let can_edit = can_edit_room_soundboard_for_scope(self.room, scope).await;
        let state_map = fetch_room_soundboard_state_map(self.room).await?;
        Ok(parse_sorted_packs(
            self.room.room_id().as_str(),
            scope,
            can_edit,
            &state_map,
        ))
    }

    /// Read a single active soundboard pack by `pack_key` (`state_key`).
    pub async fn pack_by_key(
        &self,
        pack_key: &str,
        scope: SoundboardPackScope,
    ) -> Result<Option<SoundboardPack>> {
        let can_edit = can_edit_room_soundboard_for_scope(self.room, scope).await;
        let Some(content) = fetch_single_pack_content(self.room, pack_key).await? else {
            return Ok(None);
        };
        Ok(parse_soundboard_pack(
            self.room.room_id().as_str(),
            pack_key,
            scope,
            can_edit,
            &content,
        ))
    }

    /// Create a new soundboard pack in this room.
    pub async fn create_pack(
        &self,
        pack_key: Option<&str>,
        display_name: &str,
        avatar_bytes: Option<Vec<u8>>,
        attribution: Option<&str>,
        scope: SoundboardPackScope,
    ) -> Result<SoundboardPack> {
        validate_create_pack_metadata(pack_key, display_name, avatar_bytes.is_some(), attribution)?;
        self.require_can_edit(scope).await?;
        let prepared_avatar = match avatar_bytes {
            Some(bytes) => Some(prepare_pack_avatar(bytes).await?),
            None => None,
        };
        self.create_pack_with_prepared_avatar(
            pack_key,
            display_name,
            prepared_avatar,
            attribution,
            scope,
        )
        .await
    }

    pub(crate) async fn create_pack_with_prepared_avatar(
        &self,
        pack_key: Option<&str>,
        display_name: &str,
        prepared_avatar: Option<PreparedPackAvatar>,
        attribution: Option<&str>,
        scope: SoundboardPackScope,
    ) -> Result<SoundboardPack> {
        validate_create_pack_metadata(
            pack_key,
            display_name,
            prepared_avatar.is_some(),
            attribution,
        )?;
        self.require_can_edit(scope).await?;
        let existing_map = fetch_room_soundboard_state_map(self.room).await?;
        let active_keys: HashSet<String> = existing_map
            .iter()
            .filter(|(_, content)| !content.is_empty())
            .map(|(key, _)| key.clone())
            .collect();

        let target_key = match pack_key.map(str::trim).filter(|key| !key.is_empty()) {
            Some(explicit) => {
                if active_keys.contains(explicit) {
                    return Err(CoreError::msg(format!(
                        "Soundboard pack '{explicit}' already exists"
                    )));
                }
                explicit.to_owned()
            }
            None => slugify_pack_key(display_name, &active_keys),
        };

        let avatar_url = match prepared_avatar {
            Some(prepared) => Some(upload_prepared_pack_avatar(self.room, prepared).await?),
            None => None,
        };

        let content = apply_pack_metadata(
            Map::new(),
            Some(display_name),
            avatar_url.map(Some),
            attribution.map(Some),
        )?;

        self.send_pack_content(&target_key, &content).await?;
        parse_soundboard_pack(
            self.room.room_id().as_str(),
            &target_key,
            scope,
            true,
            &content,
        )
        .ok_or_else(|| CoreError::msg("Created soundboard pack could not be parsed"))
    }

    /// Update an existing soundboard pack's metadata in place, preserving all unknown fields
    /// and existing sounds.
    pub async fn update_pack(
        &self,
        pack_key: &str,
        display_name: Option<&str>,
        avatar_bytes: Option<Option<Vec<u8>>>,
        attribution: Option<Option<&str>>,
        scope: SoundboardPackScope,
    ) -> Result<SoundboardPack> {
        self.require_can_edit(scope).await?;
        let existing = fetch_single_pack_content(self.room, pack_key)
            .await?
            .filter(|content| !content.is_empty())
            .ok_or_else(|| CoreError::msg(format!("Soundboard pack '{pack_key}' not found")))?;

        // Pre-validate metadata and 48 KiB state limit BEFORE preparing/uploading any avatar.
        let placeholder_avatar_update = match &avatar_bytes {
            Some(Some(_)) => Some(Some(PLACEHOLDER_AVATAR_MXC.to_owned())),
            Some(None) => Some(None),
            None => None,
        };
        let _ = apply_pack_metadata(
            existing.clone(),
            display_name,
            placeholder_avatar_update,
            attribution,
        )?;

        let avatar_update = match avatar_bytes {
            Some(Some(bytes)) => {
                let prepared = prepare_pack_avatar(bytes).await?;
                Some(Some(
                    upload_prepared_pack_avatar(self.room, prepared).await?,
                ))
            }
            Some(None) => Some(None),
            None => None,
        };

        let updated = apply_pack_metadata(existing, display_name, avatar_update, attribution)?;
        self.send_pack_content(pack_key, &updated).await?;
        parse_soundboard_pack(
            self.room.room_id().as_str(),
            pack_key,
            scope,
            true,
            &updated,
        )
        .ok_or_else(|| CoreError::msg("Updated soundboard pack could not be parsed"))
    }

    /// Delete (tombstone with `{}`) a soundboard pack in this room.
    pub async fn delete_pack(&self, pack_key: &str, scope: SoundboardPackScope) -> Result<()> {
        self.require_can_edit(scope).await?;
        delete_pack_with_protocol(self.room, pack_key, ACTIVE_SOUNDBOARD_WRITE_PROTOCOL).await
    }

    /// Upload an audio clip (unlinked plaintext, or strict-E2EE `EncryptedFile` when
    /// `encrypt_audio == Some(true)` in a confirmed E2EE room) and add it to `pack_key`.
    pub async fn add_sound(
        &self,
        pack_key: &str,
        input: AddSoundboardSoundInput,
        scope: SoundboardPackScope,
    ) -> Result<SoundboardPack> {
        self.require_can_edit(scope).await?;
        let encrypt_audio = input.encrypt_audio.unwrap_or(false);
        if encrypt_audio {
            require_strict_e2ee_room(self.room, scope).await?;
        }

        let existing = fetch_single_pack_content(self.room, pack_key)
            .await?
            .filter(|content| !content.is_empty())
            .ok_or_else(|| CoreError::msg(format!("Soundboard pack '{pack_key}' not found")))?;

        let (mime_str, size, sha256) = validate_upload_audio(&input.audio_bytes)?;
        if !is_valid_create_shortcode(&input.shortcode) {
            return Err(CoreError::msg(
                "Soundboard shortcode must match ^[a-zA-Z0-9_-]{1,64}$",
            ));
        }
        let _ = validate_create_body(&input.body)?;
        if let Some(emoji) = input.emoji.as_deref()
            && !emoji.trim().is_empty()
            && validate_emoji(emoji).is_none()
        {
            return Err(CoreError::msg(
                "Soundboard emoji must be a single Unicode grapheme up to 16 UTF-8 bytes",
            ));
        }
        if let Some(emoji_url) = input.emoji_url.as_deref()
            && !emoji_url.trim().is_empty()
            && crate::media::validated_mxc(emoji_url.trim()).is_none()
        {
            return Err(CoreError::msg("Invalid soundboard emoji_url mxc:// URI"));
        }

        // Pre-validate the 48 KiB state limit before uploading media to avoid orphan uploads.
        let placeholder_media = if encrypt_audio {
            SoundEntryMedia::EncryptedFile(placeholder_encrypted_file_json())
        } else {
            SoundEntryMedia::PlainUrl(
                "mxc://placeholder.invalid/000000000000000000000000".to_owned(),
            )
        };
        let _ = insert_sound_entry(
            existing.clone(),
            SoundEntryCreate {
                shortcode: input.shortcode.clone(),
                media: placeholder_media,
                body: input.body.clone(),
                mimetype: mime_str.to_owned(),
                size,
                duration_ms: input.duration_ms,
                emoji: input.emoji.clone(),
                emoji_url: input.emoji_url.clone(),
                volume: input.volume,
                sha256: sha256.clone(),
            },
        )?;

        let uploaded_media = if encrypt_audio {
            SoundEntryMedia::EncryptedFile(
                upload_encrypted_audio(self.room, input.audio_bytes).await?,
            )
        } else {
            SoundEntryMedia::PlainUrl(
                upload_unlinked_audio(self.room, mime_str, input.audio_bytes).await?,
            )
        };

        let updated = insert_sound_entry(
            existing,
            SoundEntryCreate {
                shortcode: input.shortcode,
                media: uploaded_media,
                body: input.body,
                mimetype: mime_str.to_owned(),
                size,
                duration_ms: input.duration_ms,
                emoji: input.emoji,
                emoji_url: input.emoji_url,
                volume: input.volume,
                sha256,
            },
        )?;

        self.send_pack_content(pack_key, &updated).await?;
        parse_soundboard_pack(
            self.room.room_id().as_str(),
            pack_key,
            scope,
            true,
            &updated,
        )
        .ok_or_else(|| CoreError::msg("Updated soundboard pack could not be parsed"))
    }

    /// Update an existing sound entry in place (optionally replacing its audio blob).
    pub async fn update_sound(
        &self,
        pack_key: &str,
        previous_shortcode: &str,
        input: UpdateSoundboardSoundInput,
        scope: SoundboardPackScope,
    ) -> Result<SoundboardPack> {
        self.require_can_edit(scope).await?;
        if input.encrypt_audio == Some(true) {
            require_strict_e2ee_room(self.room, scope).await?;
        }

        let existing = fetch_single_pack_content(self.room, pack_key)
            .await?
            .filter(|content| !content.is_empty())
            .ok_or_else(|| CoreError::msg(format!("Soundboard pack '{pack_key}' not found")))?;

        let existing_is_encrypted = sound_entry_has_encrypted_file(&existing, previous_shortcode);

        let (url, encrypted_file, mimetype, size, sha256) = match input.audio_bytes {
            Some(audio_bytes) => {
                let should_encrypt = input.encrypt_audio.unwrap_or(existing_is_encrypted);
                if should_encrypt {
                    require_strict_e2ee_room(self.room, scope).await?;
                }
                let (mime_str, size, sha256) = validate_upload_audio(&audio_bytes)?;
                // Pre-validate metadata, shortcode collisions, and 48 KiB state ceiling before upload.
                let (placeholder_url, placeholder_file) = if should_encrypt {
                    (None, Some(placeholder_encrypted_file_json()))
                } else {
                    (
                        Some("mxc://placeholder.invalid/000000000000000000000000".to_owned()),
                        None,
                    )
                };
                let _ = update_sound_entry(
                    existing.clone(),
                    previous_shortcode,
                    SoundEntryUpdate {
                        new_shortcode: input.new_shortcode.clone(),
                        url: placeholder_url,
                        encrypted_file: placeholder_file,
                        body: input.body.clone(),
                        mimetype: Some(mime_str.to_owned()),
                        size: Some(size),
                        duration_ms: input.duration_ms,
                        emoji: input.emoji.clone(),
                        emoji_url: input.emoji_url.clone(),
                        volume: input.volume,
                        sha256: Some(sha256.clone()),
                    },
                )?;
                if should_encrypt {
                    let file_value = upload_encrypted_audio(self.room, audio_bytes).await?;
                    (
                        None,
                        Some(file_value),
                        Some(mime_str.to_owned()),
                        Some(size),
                        Some(sha256),
                    )
                } else {
                    let mxc_url = upload_unlinked_audio(self.room, mime_str, audio_bytes).await?;
                    (
                        Some(mxc_url),
                        None,
                        Some(mime_str.to_owned()),
                        Some(size),
                        Some(sha256),
                    )
                }
            }
            None => {
                if let Some(requested_encrypt) = input.encrypt_audio
                    && requested_encrypt != existing_is_encrypted
                {
                    return Err(CoreError::InvalidInput(
                        "Upload a replacement audio file to change encryption mode".to_owned(),
                    ));
                }
                (None, None, None, None, None)
            }
        };

        let updated = update_sound_entry(
            existing,
            previous_shortcode,
            SoundEntryUpdate {
                new_shortcode: input.new_shortcode,
                url,
                encrypted_file,
                body: input.body,
                mimetype,
                size,
                duration_ms: input.duration_ms,
                emoji: input.emoji,
                emoji_url: input.emoji_url,
                volume: input.volume,
                sha256,
            },
        )?;

        self.send_pack_content(pack_key, &updated).await?;
        parse_soundboard_pack(
            self.room.room_id().as_str(),
            pack_key,
            scope,
            true,
            &updated,
        )
        .ok_or_else(|| CoreError::msg("Updated soundboard pack could not be parsed"))
    }

    /// Delete a sound entry from `pack_key`, preserving all other sounds and unknown fields.
    pub async fn delete_sound(
        &self,
        pack_key: &str,
        shortcode: &str,
        scope: SoundboardPackScope,
    ) -> Result<SoundboardPack> {
        self.require_can_edit(scope).await?;
        let existing = fetch_single_pack_content(self.room, pack_key)
            .await?
            .filter(|content| !content.is_empty())
            .ok_or_else(|| CoreError::msg(format!("Soundboard pack '{pack_key}' not found")))?;

        let updated = remove_sound_entry(existing, shortcode)?;
        self.send_pack_content(pack_key, &updated).await?;
        parse_soundboard_pack(
            self.room.room_id().as_str(),
            pack_key,
            scope,
            true,
            &updated,
        )
        .ok_or_else(|| CoreError::msg("Updated soundboard pack could not be parsed"))
    }

    async fn require_can_edit(&self, scope: SoundboardPackScope) -> Result<()> {
        if !can_edit_room_soundboard_for_scope(self.room, scope).await {
            return Err(CoreError::msg(
                "You do not have permission to edit soundboard packs in this room",
            ));
        }
        Ok(())
    }

    async fn send_pack_content(&self, pack_key: &str, content: &Map<String, Value>) -> Result<()> {
        send_pack_content_for_room(self.room, pack_key, content).await
    }
}

async fn require_strict_e2ee_room(room: &MatrixRoom, scope: SoundboardPackScope) -> Result<()> {
    if scope != SoundboardPackScope::Room {
        return Err(CoreError::InvalidInput(
            "Encrypted soundboard audio is only supported in encrypted rooms, not personal vault packs".to_owned(),
        ));
    }
    if room.is_space() {
        return Err(CoreError::InvalidInput(
            "Encrypted soundboard audio is restricted to encrypted rooms and cannot be uploaded to a Space".to_owned(),
        ));
    }
    let is_encrypted = confirmed_room_encryption(room).await.map_err(|_| {
        CoreError::InvalidInput(
            "Encrypted soundboard audio requires confirmed room encryption state".to_owned(),
        )
    })?;
    if !is_encrypted {
        return Err(CoreError::InvalidInput(
            "Encrypted soundboard audio can only be uploaded to an end-to-end encrypted room"
                .to_owned(),
        ));
    }
    Ok(())
}

pub(crate) async fn send_pack_content_for_room(
    room: &MatrixRoom,
    pack_key: &str,
    content: &Map<String, Value>,
) -> Result<()> {
    send_pack_content_with_protocol(room, pack_key, content, ACTIVE_SOUNDBOARD_WRITE_PROTOCOL).await
}

pub(crate) async fn send_pack_content_with_protocol(
    room: &MatrixRoom,
    pack_key: &str,
    content: &Map<String, Value>,
    protocol: SoundboardWriteProtocol,
) -> Result<()> {
    ensure_state_size_limit(content)?;
    for event_type in protocol.room_soundboard_write_event_types() {
        room.send_state_event_raw(event_type, pack_key, Value::Object(content.clone()))
            .await?;
    }
    Ok(())
}

pub(crate) async fn delete_pack_with_protocol(
    room: &MatrixRoom,
    pack_key: &str,
    protocol: SoundboardWriteProtocol,
) -> Result<()> {
    for event_type in protocol.room_soundboard_write_event_types() {
        room.send_state_event_raw(event_type, pack_key, json!({}))
            .await?;
    }
    if protocol == SoundboardWriteProtocol::StableOnly {
        let unstable_exists =
            fetch_single_pack_content_for_type(room, ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE, pack_key)
                .await
                .ok()
                .flatten()
                .is_some_and(|content| !content.is_empty());
        if unstable_exists {
            room.send_state_event_raw(ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE, pack_key, json!({}))
                .await?;
        }
    }
    Ok(())
}

async fn read_local_room_soundboard_state_map(
    room: &MatrixRoom,
) -> Result<HashMap<String, Map<String, Value>>> {
    let unstable_entries =
        state_content_objects_for_type(room, ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE).await?;
    let stable_entries =
        state_content_objects_for_type(room, ROOM_SOUNDBOARD_EVENT_TYPE_STABLE).await?;

    let mut unstable_map = HashMap::with_capacity(unstable_entries.len());
    for (state_key, content) in unstable_entries {
        unstable_map.insert(state_key, content);
    }

    let mut stable_map = HashMap::with_capacity(stable_entries.len());
    for (state_key, content) in stable_entries {
        stable_map.insert(state_key, content);
    }

    Ok(merge_soundboard_state_maps(stable_map, unstable_map))
}

/// Fast local-state read of all active soundboard packs (`m.room.soundboard` +
/// `moe.crafty.room_soundboard` with strict stable-over-unstable precedence, zero network).
pub(crate) async fn read_local_room_soundboard_packs(
    room: &MatrixRoom,
    scope: SoundboardPackScope,
    can_edit: bool,
) -> Result<Vec<SoundboardPack>> {
    let state_map = read_local_room_soundboard_state_map(room).await?;
    Ok(parse_sorted_packs(
        room.room_id().as_str(),
        scope,
        can_edit,
        &state_map,
    ))
}

/// Look up a typed [`EncryptedFile`] for `mxc` across all local soundboard packs in `room`.
pub(crate) async fn find_local_encrypted_soundboard_file(
    room: &MatrixRoom,
    mxc: &str,
) -> Result<Option<EncryptedFile>> {
    let state_map = read_local_room_soundboard_state_map(room).await?;
    Ok(find_encrypted_file_in_state_map(&state_map, mxc))
}

/// Fetch room state and look up a typed [`EncryptedFile`] for `mxc` (fallback for freshly
/// uploaded strict-E2EE clips before `/sync` populates the local state store).
pub(crate) async fn find_remote_encrypted_soundboard_file(
    room: &MatrixRoom,
    mxc: &str,
) -> Result<Option<EncryptedFile>> {
    let state_map = fetch_room_soundboard_state_map(room).await?;
    Ok(find_encrypted_file_in_state_map(&state_map, mxc))
}

fn find_encrypted_file_in_state_map(
    state_map: &HashMap<String, Map<String, Value>>,
    mxc: &str,
) -> Option<EncryptedFile> {
    let mut keys: Vec<&String> = state_map.keys().collect();
    keys.sort();
    for key in keys {
        if let Some(content) = state_map.get(key)
            && !content.is_empty()
            && let Some(file) = find_encrypted_file_in_pack_content(content, mxc)
        {
            return Some(file);
        }
    }
    None
}

pub(crate) async fn can_edit_room_soundboard_for_scope(
    room: &MatrixRoom,
    scope: SoundboardPackScope,
) -> bool {
    let write_types = ACTIVE_SOUNDBOARD_WRITE_PROTOCOL.room_soundboard_write_event_types();
    if let Ok(power_levels) = room.power_levels().await {
        return write_types.iter().all(|event_type| {
            power_levels.user_can_send_state(room.own_user_id(), StateEventType::from(*event_type))
        });
    }
    if scope == SoundboardPackScope::Personal {
        return room.state() == matrix_sdk::RoomState::Joined;
    }
    let power_levels = room.power_levels_or_default().await;
    write_types.iter().all(|event_type| {
        power_levels.user_can_send_state(room.own_user_id(), StateEventType::from(*event_type))
    })
}

fn parse_sorted_packs(
    room_id: &str,
    scope: SoundboardPackScope,
    can_edit: bool,
    state_map: &HashMap<String, Map<String, Value>>,
) -> Vec<SoundboardPack> {
    let mut packs = state_map
        .iter()
        .filter_map(|(pack_key, content)| {
            parse_soundboard_pack(room_id, pack_key, scope, can_edit, content)
        })
        .collect::<Vec<_>>();
    packs.sort_by(|left, right| left.pack_key.cmp(&right.pack_key));
    packs
}

async fn fetch_room_soundboard_state_map(
    room: &MatrixRoom,
) -> Result<HashMap<String, Map<String, Value>>> {
    let server_result = room
        .client()
        .send(get_state_events::v3::Request::new(
            room.room_id().to_owned(),
        ))
        .await;

    match server_result {
        Ok(response) => {
            let mut stable_map = HashMap::new();
            let mut unstable_map = HashMap::new();
            for raw in response.room_state {
                let Some(event_type) = raw.get_field::<String>("type").ok().flatten() else {
                    continue;
                };
                if event_type != ROOM_SOUNDBOARD_EVENT_TYPE_STABLE
                    && event_type != ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE
                {
                    continue;
                }
                let Some(state_key) = raw.get_field::<String>("state_key").ok().flatten() else {
                    continue;
                };
                let Some(content) = raw
                    .get_field::<Value>("content")
                    .ok()
                    .flatten()
                    .and_then(|value| value.as_object().cloned())
                else {
                    continue;
                };
                if event_type == ROOM_SOUNDBOARD_EVENT_TYPE_STABLE {
                    stable_map.insert(state_key, content);
                } else {
                    unstable_map.insert(state_key, content);
                }
            }
            Ok(merge_soundboard_state_maps(stable_map, unstable_map))
        }
        Err(error) => {
            tracing::warn!(
                room_id = %room.room_id(),
                error = %error,
                "Failed to fetch room soundboard state from homeserver; falling back to local state store"
            );
            read_local_room_soundboard_state_map(room).await
        }
    }
}

async fn fetch_single_pack_content_for_type(
    room: &MatrixRoom,
    event_type: &str,
    pack_key: &str,
) -> Result<Option<Map<String, Value>>> {
    let request = get_state_event_for_key::v3::Request::new(
        room.room_id().to_owned(),
        StateEventType::from(event_type),
        pack_key.to_owned(),
    );
    match room.client().send(request).await {
        Ok(response) => Ok(
            serde_json::from_str::<Value>(response.event_or_content.get())
                .ok()
                .and_then(|value| value.as_object().cloned()),
        ),
        Err(error) => {
            if matches!(
                error.client_api_error_kind(),
                Some(matrix_sdk::ruma::api::error::ErrorKind::NotFound)
            ) {
                return Ok(None);
            }
            tracing::debug!(
                room_id = %room.room_id(),
                event_type,
                pack_key,
                error = %error,
                "Falling back to local state store for soundboard pack"
            );
            let local = room
                .get_state_event(StateEventType::from(event_type), pack_key)
                .await?;
            Ok(local
                .and_then(raw_state_content)
                .and_then(|value| value.as_object().cloned()))
        }
    }
}

pub(crate) async fn fetch_single_pack_content(
    room: &MatrixRoom,
    pack_key: &str,
) -> Result<Option<Map<String, Value>>> {
    // Stable takes strict precedence over unstable, INCLUDING explicit `{}` tombstones,
    // so deleting a migrated pack never resurrects a stale unstable copy.
    if let Some(stable) =
        fetch_single_pack_content_for_type(room, ROOM_SOUNDBOARD_EVENT_TYPE_STABLE, pack_key)
            .await?
    {
        return Ok(Some(stable));
    }
    fetch_single_pack_content_for_type(room, ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE, pack_key).await
}

fn validate_upload_audio(bytes: &[u8]) -> Result<(&'static str, u64, String)> {
    if bytes.is_empty() {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::UnsupportedAudio,
            "Soundboard audio clip cannot be empty",
        ));
    }
    if bytes.len() > MAX_SOUNDBOARD_UPLOAD_BYTES {
        return Err(CoreError::soundboard(
            SoundboardErrorCode::PayloadTooLarge,
            format!("Soundboard upload exceeds the {MAX_SOUNDBOARD_UPLOAD_BYTES}-byte limit"),
        ));
    }
    let mime_str = validate_soundboard_audio_container(bytes).map_err(|err| match err {
        SoundboardAudioBoundsError::UnsupportedContainer(msg) => {
            CoreError::soundboard(SoundboardErrorCode::UnsupportedAudio, msg)
        }
        SoundboardAudioBoundsError::ExceedsBounds(msg) => {
            CoreError::soundboard(SoundboardErrorCode::PayloadTooLarge, msg)
        }
    })?;
    let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let sha256 = format_sha256_digest(bytes);
    Ok((mime_str, size, sha256))
}

/// Upload audio **unlinked** via `POST /_matrix/media/v3/upload` so future MSC3911 room-bound
/// ACLs on private vault rooms never block call peers from downloading clips.
async fn upload_unlinked_audio(
    room: &MatrixRoom,
    mime_str: &str,
    audio_bytes: Vec<u8>,
) -> Result<String> {
    let mime: Mime = mime_str.parse()?;
    let response = room
        .client()
        .media()
        .upload(&mime, audio_bytes, None)
        .await?;
    Ok(response.content_uri.to_string())
}

/// Encrypt and upload audio via Matrix attachment encryption (`AES-256-CTR + SHA-256`)
/// for strict-E2EE room-only soundboard packs.
async fn upload_encrypted_audio(room: &MatrixRoom, audio_bytes: Vec<u8>) -> Result<Value> {
    let mut cursor = std::io::Cursor::new(audio_bytes);
    let encrypted_file = room.client().upload_encrypted_file(&mut cursor).await?;
    Ok(serde_json::to_value(&encrypted_file)?)
}

async fn upload_prepared_pack_avatar(
    room: &MatrixRoom,
    prepared: PreparedPackAvatar,
) -> Result<String> {
    let mime: Mime = prepared.mime_type.parse()?;
    let response = room
        .client()
        .media()
        .upload(&mime, prepared.data, None)
        .await?;
    Ok(response.content_uri.to_string())
}

#[cfg(test)]
mod tests {
    use super::validate_upload_audio;
    use crate::error::{CoreError, SoundboardErrorCode};
    use crate::soundboard::MAX_SOUNDBOARD_UPLOAD_BYTES;

    #[test]
    fn upload_audio_validator_enforces_512_kib_and_magic_bytes() {
        // Exact 512 KiB valid stereo 48 kHz 16-bit WAV (~2.73 s).
        let frames = u32::try_from((MAX_SOUNDBOARD_UPLOAD_BYTES - 44) / 4).expect("frames");
        let mut ok = crate::soundboard_audio_bounds::test_fixtures::valid_wav(48_000, 2, frames);
        assert_eq!(ok.len(), MAX_SOUNDBOARD_UPLOAD_BYTES);
        let (mime, size, sha) = validate_upload_audio(&ok).expect("512 KiB WAV must pass");
        assert_eq!(mime, "audio/wav");
        assert_eq!(size, MAX_SOUNDBOARD_UPLOAD_BYTES as u64);
        assert!(sha.starts_with("base64:"));

        ok.push(0x22);
        assert!(matches!(
            validate_upload_audio(&ok),
            Err(CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            })
        ));
        assert!(matches!(
            validate_upload_audio(b"<svg/>"),
            Err(CoreError::Soundboard {
                code: SoundboardErrorCode::UnsupportedAudio,
                ..
            })
        ));
        let flac_bomb = crate::soundboard_audio_bounds::test_fixtures::build_flac(
            48_000,
            2,
            48_000 * 3600,
            1,
            0x0C,
        );
        assert!(matches!(
            validate_upload_audio(&flac_bomb),
            Err(CoreError::Soundboard {
                code: SoundboardErrorCode::PayloadTooLarge,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn dual_read_precedence_tombstone_suppression_and_write_protocol_modes()
    -> crate::error::Result<()> {
        use std::sync::Arc;

        use matrix_sdk::ruma::{RoomVersionId, room_id};
        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
        use parking_lot::Mutex;
        use serde_json::{Map, Value, json};
        use tungstn_ipc_types::SoundboardPackScope;
        use wiremock::{
            Mock, Request, ResponseTemplate,
            matchers::{method, path, path_regex},
        };

        use super::{
            delete_pack_with_protocol, fetch_room_soundboard_state_map, fetch_single_pack_content,
            find_local_encrypted_soundboard_file, read_local_room_soundboard_packs,
            send_pack_content_with_protocol,
        };
        use crate::soundboard::{
            ROOM_SOUNDBOARD_EVENT_TYPE_STABLE, ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
            SoundboardWriteProtocol, placeholder_encrypted_file_json,
        };

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user_id = client.user_id().expect("user id").to_owned();
        let events = EventFactory::new().sender(&user_id);
        let target_room_id = room_id!("!dual-read:example.org");

        let encrypted_placeholder = placeholder_encrypted_file_json();
        let encrypted_mxc = encrypted_placeholder["url"]
            .as_str()
            .expect("placeholder url")
            .to_owned();

        let make_state_event = |ev_type: &str, key: &str, id: &str, content: Value| {
            serde_json::from_value::<
                matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncStateEvent>,
            >(json!({
                "type": ev_type,
                "state_key": key,
                "sender": user_id,
                "event_id": id,
                "origin_server_ts": 100,
                "content": content,
            }))
            .expect("raw state event")
        };

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(target_room_id)
                    .add_state_event(events.create(&user_id, RoomVersionId::V11))
                    .add_state_event(make_state_event(
                        ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
                        "legacy",
                        "$ev-legacy",
                        json!({
                            "pack": { "display_name": "Legacy Pack" },
                            "sounds": {
                                "sec": { "file": encrypted_placeholder, "body": "Sec" }
                            }
                        }),
                    ))
                    .add_state_event(make_state_event(
                        ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
                        "migrated",
                        "$ev-migrated-u",
                        json!({ "pack": { "display_name": "Stale Unstable" }, "sounds": {} }),
                    ))
                    .add_state_event(make_state_event(
                        ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
                        "migrated",
                        "$ev-migrated-s",
                        json!({ "pack": { "display_name": "Authoritative Stable" }, "sounds": {} }),
                    ))
                    .add_state_event(make_state_event(
                        ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
                        "tombstoned",
                        "$ev-tomb-u",
                        json!({ "pack": { "display_name": "Stale Zombie" }, "sounds": {} }),
                    ))
                    .add_state_event(make_state_event(
                        ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
                        "tombstoned",
                        "$ev-tomb-s",
                        json!({}),
                    )),
            )
            .await;

        let room = client.get_room(target_room_id).expect("joined room");

        // 1. Local state dual-read: stable wins over unstable, and stable `{}` tombstone hides zombie.
        let local_packs =
            read_local_room_soundboard_packs(&room, SoundboardPackScope::Room, true).await?;
        let names: Vec<(&str, Option<&str>)> = local_packs
            .iter()
            .map(|p| (p.pack_key.as_str(), p.display_name.as_deref()))
            .collect();
        assert_eq!(
            names,
            vec![
                ("legacy", Some("Legacy Pack")),
                ("migrated", Some("Authoritative Stable")),
            ]
        );

        let found_enc = find_local_encrypted_soundboard_file(&room, &encrypted_mxc)
            .await?
            .expect("must find encrypted file in local pack");
        assert_eq!(found_enc.url.as_str(), encrypted_mxc);

        // 2. Remote `/state` dual-read matches same precedence and tombstone suppression.
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state",
                target_room_id.as_str()
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
                    "state_key": "migrated",
                    "content": { "pack": { "display_name": "Stale" }, "sounds": {} }
                },
                {
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
                    "state_key": "migrated",
                    "content": { "pack": { "display_name": "Fresh Stable" }, "sounds": {} }
                },
                {
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE,
                    "state_key": "tombstoned",
                    "content": { "pack": { "display_name": "Zombie" }, "sounds": {} }
                },
                {
                    "type": ROOM_SOUNDBOARD_EVENT_TYPE_STABLE,
                    "state_key": "tombstoned",
                    "content": {}
                }
            ])))
            .mount(server.server())
            .await;
        let remote_map = fetch_room_soundboard_state_map(&room).await?;
        assert_eq!(
            remote_map["migrated"]["pack"]["display_name"],
            "Fresh Stable"
        );
        assert!(remote_map["tombstoned"].is_empty());

        // 3. `fetch_single_pack_content`: stable `{}` tombstone returns `Some({})` and NEVER falls back to unstable.
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state/{}/tombstoned",
                target_room_id.as_str(),
                ROOM_SOUNDBOARD_EVENT_TYPE_STABLE
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path(format!(
                "/_matrix/client/v3/rooms/{}/state/{}/tombstoned",
                target_room_id.as_str(),
                ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE
            )))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "pack": { "display_name": "Stale Unstable" },
                "sounds": {}
            })))
            .mount(server.server())
            .await;
        let single_tomb = fetch_single_pack_content(&room, "tombstoned")
            .await?
            .expect("stable tombstone present");
        assert!(single_tomb.is_empty());

        // 4. Write-protocol modes: UnstableOnly, DualWrite, StableOnly (+ unstable tombstone on delete).
        let recorded_puts: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded_puts_hook = Arc::clone(&recorded_puts);
        Mock::given(method("PUT"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/[^/]+/state/"))
            .respond_with(move |req: &Request| {
                let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
                recorded_puts_hook
                    .lock()
                    .push((req.url.path().to_owned(), body));
                ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$put-ev" }))
            })
            .mount(server.server())
            .await;

        let sample_content: Map<String, Value> =
            serde_json::from_value(json!({ "pack": { "display_name": "P" }, "sounds": {} }))?;

        send_pack_content_with_protocol(
            &room,
            "p1",
            &sample_content,
            SoundboardWriteProtocol::UnstableOnly,
        )
        .await?;
        assert_eq!(recorded_puts.lock().len(), 1);
        assert!(
            recorded_puts.lock()[0]
                .0
                .ends_with(&format!("/state/{ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE}/p1"))
        );

        recorded_puts.lock().clear();
        send_pack_content_with_protocol(
            &room,
            "p2",
            &sample_content,
            SoundboardWriteProtocol::DualWrite,
        )
        .await?;
        assert_eq!(recorded_puts.lock().len(), 2);
        assert!(
            recorded_puts.lock()[0]
                .0
                .ends_with(&format!("/state/{ROOM_SOUNDBOARD_EVENT_TYPE_STABLE}/p2"))
        );
        assert!(
            recorded_puts.lock()[1]
                .0
                .ends_with(&format!("/state/{ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE}/p2"))
        );

        // StableOnly delete tombstones stable AND tombstones stale unstable when unstable is non-empty.
        recorded_puts.lock().clear();
        delete_pack_with_protocol(&room, "tombstoned", SoundboardWriteProtocol::StableOnly).await?;
        let deletes = recorded_puts.lock().clone();
        assert_eq!(deletes.len(), 2);
        assert!(deletes[0].0.ends_with(&format!(
            "/state/{ROOM_SOUNDBOARD_EVENT_TYPE_STABLE}/tombstoned"
        )));
        assert_eq!(deletes[0].1, json!({}));
        assert!(deletes[1].0.ends_with(&format!(
            "/state/{ROOM_SOUNDBOARD_EVENT_TYPE_UNSTABLE}/tombstoned"
        )));
        assert_eq!(deletes[1].1, json!({}));

        Ok(())
    }
}

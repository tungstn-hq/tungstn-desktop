//! Room & Space soundboard pack CRUD and room policy commands.

use tungstn_core::room::{AddSoundboardSoundInput, UpdateSoundboardSoundInput};
use tungstn_ipc_types::{
    RoomSoundboardPolicy, RoomSoundboardState, SoundboardPack, SoundboardPickerCatalog,
};

use crate::commands::error_projection::{map_soundboard_error, sanitize_err};
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn get_room_soundboard_state(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<RoomSoundboardState> {
    state
        .app
        .clients()
        .get_room_soundboard_state(&client_id, &room_id)
        .await
        .map_err(sanitize_err("Failed to load room soundboard state"))
}

pub(super) async fn get_soundboard_picker_catalog(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<SoundboardPickerCatalog> {
    state
        .app
        .clients()
        .get_soundboard_picker_catalog(&client_id, &room_id)
        .await
        .map_err(sanitize_err("Failed to load soundboard picker catalog"))
}

pub(super) async fn create_room_soundboard_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: Option<String>,
    display_name: String,
    avatar_bytes: Option<Vec<u8>>,
    attribution: Option<String>,
) -> Result<RoomSoundboardState> {
    state
        .app
        .clients()
        .create_room_soundboard_pack(
            &client_id,
            &room_id,
            pack_key.as_deref(),
            &display_name,
            avatar_bytes,
            attribution.as_deref(),
        )
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to create room soundboard pack",
                "Failed to create room soundboard pack",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the typed update_room_soundboard_pack IPC contract"
)]
pub(super) async fn update_room_soundboard_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
    display_name: Option<String>,
    avatar_bytes: Option<Vec<u8>>,
    clear_avatar: bool,
    attribution: Option<String>,
) -> Result<RoomSoundboardState> {
    let avatar_update = if clear_avatar {
        Some(None)
    } else {
        avatar_bytes.map(Some)
    };
    let attribution_update = attribution
        .as_deref()
        .map(|value| (!value.trim().is_empty()).then_some(value));

    state
        .app
        .clients()
        .update_room_soundboard_pack(
            &client_id,
            &room_id,
            &pack_key,
            display_name.as_deref(),
            avatar_update,
            attribution_update,
        )
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to update room soundboard pack",
                "Failed to update room soundboard pack",
            )
        })
}

pub(super) async fn delete_room_soundboard_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
) -> Result<RoomSoundboardState> {
    state
        .app
        .clients()
        .delete_room_soundboard_pack(&client_id, &room_id, &pack_key)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to delete room soundboard pack",
                "Failed to delete room soundboard pack",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the typed add_room_soundboard_sound IPC contract"
)]
pub(super) async fn add_room_soundboard_sound(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
    shortcode: String,
    body: String,
    audio_bytes: Vec<u8>,
    duration_ms: Option<u64>,
    emoji: Option<String>,
    emoji_url: Option<String>,
    volume: Option<f32>,
    encrypt_audio: Option<bool>,
) -> Result<SoundboardPack> {
    let input = AddSoundboardSoundInput {
        shortcode,
        body,
        audio_bytes,
        duration_ms,
        emoji,
        emoji_url,
        volume: volume.unwrap_or(1.0),
        encrypt_audio,
    };
    state
        .app
        .clients()
        .add_room_soundboard_sound(&client_id, &room_id, &pack_key, input)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to add room soundboard sound",
                "Failed to add room soundboard sound",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the typed update_room_soundboard_sound IPC contract"
)]
pub(super) async fn update_room_soundboard_sound(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
    shortcode: String,
    new_shortcode: Option<String>,
    body: Option<String>,
    audio_bytes: Option<Vec<u8>>,
    duration_ms: Option<u64>,
    emoji: Option<String>,
    clear_emoji: bool,
    emoji_url: Option<String>,
    clear_emoji_url: bool,
    volume: Option<f32>,
    encrypt_audio: Option<bool>,
) -> Result<SoundboardPack> {
    let input = UpdateSoundboardSoundInput {
        new_shortcode,
        body,
        audio_bytes,
        duration_ms: duration_ms.map(Some),
        emoji: if clear_emoji {
            Some(None)
        } else {
            emoji.map(Some)
        },
        emoji_url: if clear_emoji_url {
            Some(None)
        } else {
            emoji_url.map(Some)
        },
        volume,
        encrypt_audio,
    };
    state
        .app
        .clients()
        .update_room_soundboard_sound(&client_id, &room_id, &pack_key, &shortcode, input)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to update room soundboard sound",
                "Failed to update room soundboard sound",
            )
        })
}

pub(super) async fn delete_room_soundboard_sound(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
    shortcode: String,
) -> Result<SoundboardPack> {
    state
        .app
        .clients()
        .delete_room_soundboard_sound(&client_id, &room_id, &pack_key, &shortcode)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to delete room soundboard sound",
                "Failed to delete room soundboard sound",
            )
        })
}

pub(super) async fn set_room_soundboard_policy(
    state: &AppState,
    client_id: String,
    room_id: String,
    policy: RoomSoundboardPolicy,
) -> Result<RoomSoundboardPolicy> {
    state
        .app
        .clients()
        .set_room_soundboard_policy(&client_id, &room_id, policy)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to update room soundboard policy",
                "Failed to update room soundboard policy",
            )
        })
}

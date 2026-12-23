//! Account-level soundboard commands (personal vault packs, subscriptions, preferences, recovery).

use tungstn_core::room::{AddSoundboardSoundInput, UpdateSoundboardSoundInput};
use tungstn_ipc_types::{
    AccountSoundboardState, SharedSoundboardPackResult, SoundboardPack, SoundboardPreferences,
    SubscribedSoundboardPackRef,
};

use crate::commands::error_projection::{map_soundboard_error, sanitize_err};
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn get_account_soundboard_state(
    state: &AppState,
    client_id: String,
) -> Result<AccountSoundboardState> {
    state
        .app
        .clients()
        .get_account_soundboard_state(&client_id)
        .await
        .map_err(sanitize_err("Failed to load account soundboard state"))
}

pub(super) async fn create_personal_soundboard_pack(
    state: &AppState,
    client_id: String,
    pack_key: Option<String>,
    display_name: String,
    avatar_bytes: Option<Vec<u8>>,
    attribution: Option<String>,
) -> Result<AccountSoundboardState> {
    state
        .app
        .clients()
        .create_personal_soundboard_pack(
            &client_id,
            pack_key.as_deref(),
            &display_name,
            avatar_bytes,
            attribution.as_deref(),
        )
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to create personal soundboard pack",
                "Failed to create personal soundboard pack",
            )
        })
}

pub(super) async fn update_personal_soundboard_pack(
    state: &AppState,
    client_id: String,
    pack_key: String,
    display_name: Option<String>,
    avatar_bytes: Option<Vec<u8>>,
    clear_avatar: bool,
    attribution: Option<String>,
) -> Result<AccountSoundboardState> {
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
        .update_personal_soundboard_pack(
            &client_id,
            &pack_key,
            display_name.as_deref(),
            avatar_update,
            attribution_update,
        )
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to update personal soundboard pack",
                "Failed to update personal soundboard pack",
            )
        })
}

pub(super) async fn delete_personal_soundboard_pack(
    state: &AppState,
    client_id: String,
    pack_key: String,
) -> Result<AccountSoundboardState> {
    state
        .app
        .clients()
        .delete_personal_soundboard_pack(&client_id, &pack_key)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to delete personal soundboard pack",
                "Failed to delete personal soundboard pack",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the typed add_personal_soundboard_sound IPC contract"
)]
pub(super) async fn add_personal_soundboard_sound(
    state: &AppState,
    client_id: String,
    pack_key: String,
    shortcode: String,
    body: String,
    audio_bytes: Vec<u8>,
    duration_ms: Option<u64>,
    emoji: Option<String>,
    emoji_url: Option<String>,
    volume: Option<f32>,
) -> Result<SoundboardPack> {
    let input = AddSoundboardSoundInput {
        shortcode,
        body,
        audio_bytes,
        duration_ms,
        emoji,
        emoji_url,
        volume: volume.unwrap_or(1.0),
        encrypt_audio: None,
    };
    state
        .app
        .clients()
        .add_personal_soundboard_sound(&client_id, &pack_key, input)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to add personal soundboard sound",
                "Failed to add personal soundboard sound",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the typed update_personal_soundboard_sound IPC contract"
)]
pub(super) async fn update_personal_soundboard_sound(
    state: &AppState,
    client_id: String,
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
        encrypt_audio: None,
    };
    state
        .app
        .clients()
        .update_personal_soundboard_sound(&client_id, &pack_key, &shortcode, input)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to update personal soundboard sound",
                "Failed to update personal soundboard sound",
            )
        })
}

pub(super) async fn delete_personal_soundboard_sound(
    state: &AppState,
    client_id: String,
    pack_key: String,
    shortcode: String,
) -> Result<SoundboardPack> {
    state
        .app
        .clients()
        .delete_personal_soundboard_sound(&client_id, &pack_key, &shortcode)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to delete personal soundboard sound",
                "Failed to delete personal soundboard sound",
            )
        })
}

pub(super) async fn subscribe_soundboard_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
) -> Result<Vec<SubscribedSoundboardPackRef>> {
    state
        .app
        .clients()
        .subscribe_soundboard_pack(&client_id, &room_id, &pack_key)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to subscribe to soundboard pack",
                "Failed to subscribe to soundboard pack",
            )
        })
}

pub(super) async fn unsubscribe_soundboard_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    pack_key: String,
) -> Result<Vec<SubscribedSoundboardPackRef>> {
    state
        .app
        .clients()
        .unsubscribe_soundboard_pack(&client_id, &room_id, &pack_key)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to unsubscribe from soundboard pack",
                "Failed to unsubscribe from soundboard pack",
            )
        })
}

pub(super) async fn set_soundboard_preferences(
    state: &AppState,
    client_id: String,
    preferences: SoundboardPreferences,
) -> Result<SoundboardPreferences> {
    state
        .app
        .clients()
        .set_soundboard_preferences(&client_id, preferences)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to update soundboard preferences",
                "Failed to update soundboard preferences",
            )
        })
}

pub(super) async fn recreate_personal_soundboard_vault(
    state: &AppState,
    client_id: String,
    purge_missing_refs: bool,
) -> Result<AccountSoundboardState> {
    state
        .app
        .clients()
        .recreate_personal_soundboard_vault(&client_id, purge_missing_refs)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to recreate personal soundboard vault",
                "Failed to recreate personal soundboard vault",
            )
        })
}

pub(super) async fn share_personal_soundboard_pack(
    state: &AppState,
    client_id: String,
    pack_key: String,
    invite_user_ids: Vec<String>,
) -> Result<SharedSoundboardPackResult> {
    state
        .app
        .clients()
        .share_personal_soundboard_pack(&client_id, &pack_key, invite_user_ids)
        .await
        .map_err(|error| {
            map_soundboard_error(
                error,
                "Failed to share personal soundboard pack",
                "Failed to share personal soundboard pack",
            )
        })
}

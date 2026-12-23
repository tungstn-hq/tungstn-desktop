//! Room soundboard pack and policy commands.

use std::sync::Arc;

use tungstn_ipc_types::{
    RoomSoundboardPolicy, RoomSoundboardState, SoundboardPack, SoundboardPickerCatalog,
};

use super::requests::ClientRoomRequest;
use crate::error::Result;
use crate::state::AppState;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateRoomSoundboardPackRequest {
    client_id: String,
    room_id: String,
    #[serde(default)]
    pack_key: Option<String>,
    display_name: String,
    #[serde(default)]
    avatar_bytes: Option<Vec<u8>>,
    #[serde(default)]
    attribution: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRoomSoundboardPackRequest {
    client_id: String,
    room_id: String,
    pack_key: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    avatar_bytes: Option<Vec<u8>>,
    #[serde(default)]
    clear_avatar: Option<bool>,
    #[serde(default)]
    attribution: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteRoomSoundboardPackRequest {
    client_id: String,
    room_id: String,
    pack_key: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddRoomSoundboardSoundRequest {
    client_id: String,
    room_id: String,
    pack_key: String,
    shortcode: String,
    body: String,
    audio_bytes: Vec<u8>,
    #[serde(default)]
    duration_ms: Option<u64>,
    #[serde(default)]
    emoji: Option<String>,
    #[serde(default)]
    emoji_url: Option<String>,
    #[serde(default)]
    volume: Option<f32>,
    #[serde(default)]
    encrypt_audio: Option<bool>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRoomSoundboardSoundRequest {
    client_id: String,
    room_id: String,
    pack_key: String,
    shortcode: String,
    #[serde(default)]
    new_shortcode: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    audio_bytes: Option<Vec<u8>>,
    #[serde(default)]
    duration_ms: Option<u64>,
    #[serde(default)]
    emoji: Option<String>,
    #[serde(default)]
    clear_emoji: Option<bool>,
    #[serde(default)]
    emoji_url: Option<String>,
    #[serde(default)]
    clear_emoji_url: Option<bool>,
    #[serde(default)]
    volume: Option<f32>,
    #[serde(default)]
    encrypt_audio: Option<bool>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteRoomSoundboardSoundRequest {
    client_id: String,
    room_id: String,
    pack_key: String,
    shortcode: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRoomSoundboardPolicyRequest {
    client_id: String,
    room_id: String,
    policy: RoomSoundboardPolicy,
}

async fn handle_get_room_soundboard_state(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<RoomSoundboardState> {
    crate::commands::rooms::soundboard::get_room_soundboard_state(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

async fn handle_get_soundboard_picker_catalog(
    state: &Arc<AppState>,
    request: ClientRoomRequest,
) -> Result<SoundboardPickerCatalog> {
    crate::commands::rooms::soundboard::get_soundboard_picker_catalog(
        state,
        request.client_id,
        request.room_id,
    )
    .await
}

async fn handle_create_room_soundboard_pack(
    state: &Arc<AppState>,
    request: CreateRoomSoundboardPackRequest,
) -> Result<RoomSoundboardState> {
    crate::commands::rooms::soundboard::create_room_soundboard_pack(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
        request.display_name,
        request.avatar_bytes,
        request.attribution,
    )
    .await
}

async fn handle_update_room_soundboard_pack(
    state: &Arc<AppState>,
    request: UpdateRoomSoundboardPackRequest,
) -> Result<RoomSoundboardState> {
    crate::commands::rooms::soundboard::update_room_soundboard_pack(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
        request.display_name,
        request.avatar_bytes,
        request.clear_avatar.unwrap_or(false),
        request.attribution,
    )
    .await
}

async fn handle_delete_room_soundboard_pack(
    state: &Arc<AppState>,
    request: DeleteRoomSoundboardPackRequest,
) -> Result<RoomSoundboardState> {
    crate::commands::rooms::soundboard::delete_room_soundboard_pack(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
    )
    .await
}

async fn handle_add_room_soundboard_sound(
    state: &Arc<AppState>,
    request: AddRoomSoundboardSoundRequest,
) -> Result<SoundboardPack> {
    crate::commands::rooms::soundboard::add_room_soundboard_sound(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
        request.shortcode,
        request.body,
        request.audio_bytes,
        request.duration_ms,
        request.emoji,
        request.emoji_url,
        request.volume,
        request.encrypt_audio,
    )
    .await
}

async fn handle_update_room_soundboard_sound(
    state: &Arc<AppState>,
    request: UpdateRoomSoundboardSoundRequest,
) -> Result<SoundboardPack> {
    crate::commands::rooms::soundboard::update_room_soundboard_sound(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
        request.shortcode,
        request.new_shortcode,
        request.body,
        request.audio_bytes,
        request.duration_ms,
        request.emoji,
        request.clear_emoji.unwrap_or(false),
        request.emoji_url,
        request.clear_emoji_url.unwrap_or(false),
        request.volume,
        request.encrypt_audio,
    )
    .await
}

async fn handle_delete_room_soundboard_sound(
    state: &Arc<AppState>,
    request: DeleteRoomSoundboardSoundRequest,
) -> Result<SoundboardPack> {
    crate::commands::rooms::soundboard::delete_room_soundboard_sound(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
        request.shortcode,
    )
    .await
}

async fn handle_set_room_soundboard_policy(
    state: &Arc<AppState>,
    request: SetRoomSoundboardPolicyRequest,
) -> Result<RoomSoundboardPolicy> {
    crate::commands::rooms::soundboard::set_room_soundboard_policy(
        state,
        request.client_id,
        request.room_id,
        request.policy,
    )
    .await
}

crate::command_registry::declare_async_commands! {
    GET_ROOM_SOUNDBOARD_STATE {
        visibility: Public,
        id: "get_room_soundboard_state",
        request: ClientRoomRequest,
        response: RoomSoundboardState,
        handler: handle_get_room_soundboard_state
    },
    GET_SOUNDBOARD_PICKER_CATALOG {
        visibility: Public,
        id: "get_soundboard_picker_catalog",
        request: ClientRoomRequest,
        response: SoundboardPickerCatalog,
        handler: handle_get_soundboard_picker_catalog
    },
    CREATE_ROOM_SOUNDBOARD_PACK {
        visibility: Public,
        id: "create_room_soundboard_pack",
        request: CreateRoomSoundboardPackRequest,
        response: RoomSoundboardState,
        handler: handle_create_room_soundboard_pack
    },
    UPDATE_ROOM_SOUNDBOARD_PACK {
        visibility: Public,
        id: "update_room_soundboard_pack",
        request: UpdateRoomSoundboardPackRequest,
        response: RoomSoundboardState,
        handler: handle_update_room_soundboard_pack
    },
    DELETE_ROOM_SOUNDBOARD_PACK {
        visibility: Public,
        id: "delete_room_soundboard_pack",
        request: DeleteRoomSoundboardPackRequest,
        response: RoomSoundboardState,
        handler: handle_delete_room_soundboard_pack
    },
    ADD_ROOM_SOUNDBOARD_SOUND {
        visibility: Public,
        id: "add_room_soundboard_sound",
        request: AddRoomSoundboardSoundRequest,
        response: SoundboardPack,
        handler: handle_add_room_soundboard_sound
    },
    UPDATE_ROOM_SOUNDBOARD_SOUND {
        visibility: Public,
        id: "update_room_soundboard_sound",
        request: UpdateRoomSoundboardSoundRequest,
        response: SoundboardPack,
        handler: handle_update_room_soundboard_sound
    },
    DELETE_ROOM_SOUNDBOARD_SOUND {
        visibility: Public,
        id: "delete_room_soundboard_sound",
        request: DeleteRoomSoundboardSoundRequest,
        response: SoundboardPack,
        handler: handle_delete_room_soundboard_sound
    },
    SET_ROOM_SOUNDBOARD_POLICY {
        visibility: Public,
        id: "set_room_soundboard_policy",
        request: SetRoomSoundboardPolicyRequest,
        response: RoomSoundboardPolicy,
        handler: handle_set_room_soundboard_policy
    },
}

#[cfg(test)]
mod soundboard_room_request_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn room_soundboard_sound_requests_parse_optional_encrypt_audio() {
        let add_enc: AddRoomSoundboardSoundRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "roomId": "!secret:example.org",
            "packKey": "default",
            "shortcode": "whisper",
            "body": "Whisper",
            "audioBytes": [79, 103, 103, 83],
            "encryptAudio": true
        }))
        .expect("deserialize add request with encryptAudio");
        assert_eq!(add_enc.encrypt_audio, Some(true));

        let add_default: AddRoomSoundboardSoundRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "roomId": "!plain:example.org",
            "packKey": "default",
            "shortcode": "horn",
            "body": "Horn",
            "audioBytes": [79, 103, 103, 83]
        }))
        .expect("deserialize add request without encryptAudio");
        assert_eq!(add_default.encrypt_audio, None);

        let update_enc: UpdateRoomSoundboardSoundRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "roomId": "!secret:example.org",
            "packKey": "default",
            "shortcode": "whisper",
            "encryptAudio": false
        }))
        .expect("deserialize update request with encryptAudio");
        assert_eq!(update_enc.encrypt_audio, Some(false));
    }
}

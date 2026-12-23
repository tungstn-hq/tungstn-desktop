//! Profile commands — set display name and avatar.

pub(crate) mod routing;
mod soundboard;

use super::error_projection::{
    map_command_error, map_emoticon_error, sanitize_err, sanitize_expected_remote_lookup_err,
};
use super::staged_upload::{read_avatar_file, read_emoticon_file};
use crate::error::Result;
use crate::state::AppState;
use tungstn_core::{
    client::AccountEmoticonState,
    emoji_cache::EmojiCacheStats,
    emoticons::{EmojiRepairRunResult, EmoticonUsage},
    image_upload::ImageMetadataPolicy,
};
use tungstn_ipc_types::{MemberCardBackground, ProfileFieldSupport, UserProfile, UsernameStyle};

async fn set_username_style(
    state: &AppState,
    client_id: String,
    style: UsernameStyle,
) -> Result<Option<UsernameStyle>> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.set_username_style(style).await
    }
    .await
    .map_err(sanitize_err("Failed to save name style"))
}

async fn clear_username_style(
    state: &AppState,
    client_id: String,
) -> Result<Option<UsernameStyle>> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.clear_username_style().await
    }
    .await
    .map_err(sanitize_err("Failed to reset name style"))
}

async fn set_display_name(state: &AppState, client_id: String, display_name: String) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.set_display_name(&display_name).await
    }
    .await
    .map_err(sanitize_err("Failed to update display name"))
}

fn metadata_policy(
    skip_metadata_stripping: bool,
) -> tungstn_core::image_upload::ImageMetadataPolicy {
    if skip_metadata_stripping {
        tungstn_core::image_upload::ImageMetadataPolicy::SkipStripping
    } else {
        tungstn_core::image_upload::ImageMetadataPolicy::Strip
    }
}

async fn set_avatar(
    state: &AppState,
    client_id: String,
    avatar_bytes: Vec<u8>,
    mime_type: String,
) -> Result<()> {
    set_avatar_with_policy(state, client_id, avatar_bytes, mime_type, false).await
}

async fn set_avatar_with_policy(
    state: &AppState,
    client_id: String,
    avatar_bytes: Vec<u8>,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile
            .set_avatar_with_policy(
                avatar_bytes,
                &mime_type,
                metadata_policy(skip_metadata_stripping),
            )
            .await
    }
    .await
    .map_err(|e| map_command_error(e, "Failed to upload avatar", "Failed to upload avatar"))
}

async fn set_avatar_file(
    state: &AppState,
    client_id: String,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let avatar_bytes = read_avatar_file(state, &path).await?;
    set_avatar_with_policy(
        state,
        client_id,
        avatar_bytes,
        mime_type,
        skip_metadata_stripping,
    )
    .await
}

async fn remove_avatar(state: &AppState, client_id: String) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.remove_avatar().await
    }
    .await
    .map_err(sanitize_err("Failed to remove avatar"))
}

async fn set_profile_banner_file(
    state: &AppState,
    client_id: String,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let banner_bytes = read_avatar_file(state, &path).await?;
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile
            .set_profile_banner_with_policy(
                banner_bytes,
                &mime_type,
                metadata_policy(skip_metadata_stripping),
            )
            .await
    }
    .await
    .map_err(|e| {
        map_command_error(
            e,
            "Failed to upload profile banner",
            "Failed to upload profile banner",
        )
    })
}

async fn remove_profile_banner(state: &AppState, client_id: String) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.remove_profile_banner().await
    }
    .await
    .map_err(sanitize_err("Failed to remove profile banner"))
}

async fn set_member_card_background_file(
    state: &AppState,
    client_id: String,
    path: String,
    mime_type: String,
    animated: bool,
    skip_metadata_stripping: bool,
) -> Result<MemberCardBackground> {
    let background_bytes = read_avatar_file(state, &path).await?;
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile
            .set_member_card_background_with_policy(
                background_bytes,
                &mime_type,
                animated,
                metadata_policy(skip_metadata_stripping),
            )
            .await
    }
    .await
    .map_err(|e| {
        map_command_error(
            e,
            "Failed to upload member card background",
            "Failed to upload member card background",
        )
    })
}

async fn remove_member_card_background(state: &AppState, client_id: String) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.remove_member_card_background().await
    }
    .await
    .map_err(sanitize_err("Failed to remove member card background"))
}

async fn set_profile_status(
    state: &AppState,
    client_id: String,
    status: Option<String>,
) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.set_profile_status(status.as_deref()).await
    }
    .await
    .map_err(sanitize_err("Failed to update profile status"))
}

async fn set_profile_bio(state: &AppState, client_id: String, bio: Option<String>) -> Result<()> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.set_profile_bio(bio.as_deref()).await
    }
    .await
    .map_err(sanitize_err("Failed to update profile bio"))
}

async fn get_user_profile(
    state: &AppState,
    client_id: String,
    user_id: String,
) -> Result<UserProfile> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.get_user_profile(&user_id).await
    }
    .await
    .map_err(sanitize_expected_remote_lookup_err(
        "Failed to load user profile",
    ))
}

async fn get_profile_field_support(
    state: &AppState,
    client_id: String,
) -> Result<ProfileFieldSupport> {
    async {
        let profile = state
            .app
            .clients()
            .resolve_authenticated_client(Some(&client_id))?
            .profile();
        profile.get_profile_field_support().await
    }
    .await
    .map_err(sanitize_err("Failed to load profile field support"))
}

async fn get_account_emoticon_state(
    state: &AppState,
    client_id: String,
) -> Result<AccountEmoticonState> {
    state
        .app
        .clients()
        .get_account_emoticon_state(&client_id)
        .await
        .map_err(sanitize_err("Failed to load account emoticons"))
}

fn emoticon_metadata_policy(skip_metadata_stripping: bool) -> ImageMetadataPolicy {
    if skip_metadata_stripping {
        ImageMetadataPolicy::SkipStripping
    } else {
        ImageMetadataPolicy::Strip
    }
}

async fn create_account_emoticon_pack(
    state: &AppState,
    client_id: String,
    name: String,
    usage: EmoticonUsage,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .create_account_emoticon_pack(&client_id, &name, usage, avatar_bytes.zip(avatar_mime_type))
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to create account emoticon pack",
                "Failed to create emoji pack",
            )
        })
}

async fn create_account_emoticon_pack_file(
    state: &AppState,
    client_id: String,
    name: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let avatar_bytes = read_emoticon_file(state, &path).await?;
    let policy = emoticon_metadata_policy(skip_metadata_stripping);
    state
        .app
        .clients()
        .create_account_emoticon_pack_with_policy(
            &client_id,
            &name,
            usage,
            Some((avatar_bytes, mime_type)),
            policy,
        )
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to create account emoticon pack",
                "Failed to create emoji pack",
            )
        })
}

async fn update_account_emoticon_pack(
    state: &AppState,
    client_id: String,
    state_key: String,
    name: String,
    usage: EmoticonUsage,
    avatar_bytes: Option<Vec<u8>>,
    avatar_mime_type: Option<String>,
) -> Result<()> {
    state
        .app
        .clients()
        .update_account_emoticon_pack(
            &client_id,
            &state_key,
            &name,
            usage,
            avatar_bytes.zip(avatar_mime_type),
        )
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to update account emoticon pack",
                "Failed to update emoji pack",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "Mirrors update_account_emoticon_pack for staged desktop uploads"
)]
async fn update_account_emoticon_pack_file(
    state: &AppState,
    client_id: String,
    state_key: String,
    name: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let avatar_bytes = read_emoticon_file(state, &path).await?;
    let policy = emoticon_metadata_policy(skip_metadata_stripping);
    state
        .app
        .clients()
        .update_account_emoticon_pack_with_policy(
            &client_id,
            &state_key,
            &name,
            usage,
            Some((avatar_bytes, mime_type)),
            policy,
        )
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to update account emoticon pack",
                "Failed to update emoji pack",
            )
        })
}

async fn delete_account_emoticon_pack(
    state: &AppState,
    client_id: String,
    state_key: String,
) -> Result<()> {
    state
        .app
        .clients()
        .delete_account_emoticon_pack(&client_id, &state_key)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to delete account emoticon pack",
                "Failed to delete emoji pack",
            )
        })
}

async fn create_account_emoticon(
    state: &AppState,
    client_id: String,
    state_key: String,
    shortcode: String,
    usage: EmoticonUsage,
    data: Vec<u8>,
    mime_type: String,
) -> Result<()> {
    state
        .app
        .clients()
        .create_account_emoticon(&client_id, &state_key, &shortcode, usage, data, mime_type)
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to create account emoticon",
                "Failed to create emoji",
            )
        })
}

#[allow(
    clippy::too_many_arguments,
    reason = "Mirrors create_account_emoticon for staged desktop uploads"
)]
async fn create_account_emoticon_file(
    state: &AppState,
    client_id: String,
    state_key: String,
    shortcode: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    skip_metadata_stripping: bool,
) -> Result<()> {
    let data = read_emoticon_file(state, &path).await?;
    let policy = emoticon_metadata_policy(skip_metadata_stripping);
    state
        .app
        .clients()
        .create_account_emoticon_with_policy(
            &client_id, &state_key, &shortcode, usage, data, mime_type, policy,
        )
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to create account emoticon",
                "Failed to create emoji",
            )
        })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAccountEmoticonRequest {
    client_id: String,
    state_key: String,
    previous_shortcode: String,
    shortcode: String,
    usage: EmoticonUsage,
    data: Option<Vec<u8>>,
    mime_type: Option<String>,
}

async fn update_account_emoticon(
    state: &AppState,
    request: UpdateAccountEmoticonRequest,
) -> Result<()> {
    let UpdateAccountEmoticonRequest {
        client_id,
        state_key,
        previous_shortcode,
        shortcode,
        usage,
        data,
        mime_type,
    } = request;

    state
        .app
        .clients()
        .update_account_emoticon(
            &client_id,
            &state_key,
            &previous_shortcode,
            &shortcode,
            usage,
            data.zip(mime_type),
        )
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to update account emoticon",
                "Failed to update emoji",
            )
        })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAccountEmoticonFileRequest {
    client_id: String,
    state_key: String,
    previous_shortcode: String,
    shortcode: String,
    usage: EmoticonUsage,
    path: String,
    mime_type: String,
    #[serde(default)]
    skip_metadata_stripping: bool,
}

async fn update_account_emoticon_file(
    state: &AppState,
    request: UpdateAccountEmoticonFileRequest,
) -> Result<()> {
    let UpdateAccountEmoticonFileRequest {
        client_id,
        state_key,
        previous_shortcode,
        shortcode,
        usage,
        path,
        mime_type,
        skip_metadata_stripping,
    } = request;
    let data = read_emoticon_file(state, &path).await?;
    let policy = emoticon_metadata_policy(skip_metadata_stripping);

    state
        .app
        .clients()
        .update_account_emoticon_with_policy(
            &client_id,
            &state_key,
            &previous_shortcode,
            &shortcode,
            usage,
            Some((data, mime_type)),
            policy,
        )
        .await
        .map_err(|e| {
            map_emoticon_error(
                e,
                "Failed to update account emoticon",
                "Failed to update emoji",
            )
        })
}

async fn delete_account_emoticon(
    state: &AppState,
    client_id: String,
    state_key: String,
    shortcode: String,
) -> Result<()> {
    state
        .app
        .clients()
        .delete_account_emoticon(&client_id, &state_key, &shortcode)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to delete account emoticon",
                "Failed to delete emoji",
            )
        })
}

async fn remove_global_emoticon_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    state_key: String,
) -> Result<()> {
    state
        .app
        .clients()
        .remove_global_emoticon_pack(&client_id, &room_id, &state_key)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to remove favorite emoticon pack",
                "Failed to remove favorite pack",
            )
        })
}

async fn add_global_emoticon_pack(
    state: &AppState,
    client_id: String,
    room_id: String,
    state_key: String,
) -> Result<()> {
    state
        .app
        .clients()
        .add_global_emoticon_pack(&client_id, &room_id, &state_key)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to add favorite emoticon pack",
                "Failed to add favorite pack",
            )
        })
}

fn get_emoji_cache_stats(state: &AppState) -> EmojiCacheStats {
    state.app.clients().get_emoji_cache_stats()
}

async fn eagerly_cache_room_emoji(
    state: &AppState,
    client_id: String,
    room_id: String,
) -> Result<u32> {
    state
        .app
        .clients()
        .eagerly_cache_room_emoji(&client_id, &room_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to eagerly cache room emoji",
                "Failed to cache room emoji",
            )
        })
}

async fn run_emoji_repair_worker(
    state: &AppState,
    client_id: Option<String>,
) -> Result<EmojiRepairRunResult> {
    state
        .app
        .clients()
        .run_emoji_repair_worker(client_id.as_deref(), state.app.emoji_healing())
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to run emoji repair worker",
                "Failed to run emoji repair worker",
            )
        })
}

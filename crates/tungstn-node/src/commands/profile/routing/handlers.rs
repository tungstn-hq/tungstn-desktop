//! Thin registry adapters for profile commands.

use std::sync::Arc;

use tungstn_core::{
    client::AccountEmoticonState, emoji_cache::EmojiCacheStats, emoticons::EmojiRepairRunResult,
};
use tungstn_ipc_types::{
    AccountSoundboardState, MemberCardBackground, ProfileFieldSupport, SharedSoundboardPackResult,
    SoundboardPack, SoundboardPreferences, SubscribedSoundboardPackRef, UserProfile,
};

use super::requests::{
    AddPersonalSoundboardSoundRequest, ClientRequest, CreateAccountEmoticonFileRequest,
    CreateAccountEmoticonPackFileRequest, CreateAccountEmoticonPackRequest,
    CreateAccountEmoticonRequest, CreatePersonalSoundboardPackRequest,
    DeleteAccountEmoticonPackRequest, DeleteAccountEmoticonRequest,
    DeletePersonalSoundboardPackRequest, DeletePersonalSoundboardSoundRequest,
    EagerlyCacheRoomEmojiRequest, GetUserProfileRequest, GlobalEmoticonPackRequest,
    RecreatePersonalSoundboardVaultRequest, RunEmojiRepairWorkerRequest, SetAvatarFileRequest,
    SetAvatarRequest, SetDisplayNameRequest, SetMemberCardBackgroundFileRequest,
    SetProfileBioRequest, SetProfileStatusRequest, SetSoundboardPreferencesRequest,
    SharePersonalSoundboardPackRequest, SubscribeSoundboardPackRequest,
    UpdateAccountEmoticonPackFileRequest, UpdateAccountEmoticonPackRequest,
    UpdatePersonalSoundboardPackRequest, UpdatePersonalSoundboardSoundRequest,
};
use crate::command_registry::AcceptAnyArgs;
use crate::error::Result;
use crate::state::AppState;

pub(super) async fn handle_set_username_style(
    state: &Arc<AppState>,
    request: super::requests::SetUsernameStyleRequest,
) -> Result<Option<tungstn_ipc_types::UsernameStyle>> {
    super::super::set_username_style(state, request.client_id, request.style).await
}

pub(super) async fn handle_clear_username_style(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<Option<tungstn_ipc_types::UsernameStyle>> {
    super::super::clear_username_style(state, request.client_id).await
}

pub(super) async fn handle_set_display_name(
    state: &Arc<AppState>,
    request: SetDisplayNameRequest,
) -> Result<()> {
    super::super::set_display_name(state, request.client_id, request.display_name).await
}

pub(super) async fn handle_set_avatar(
    state: &Arc<AppState>,
    request: SetAvatarRequest,
) -> Result<()> {
    super::super::set_avatar(
        state,
        request.client_id,
        request.avatar_bytes,
        request.mime_type,
    )
    .await
}

pub(super) async fn handle_set_avatar_file(
    state: &Arc<AppState>,
    request: SetAvatarFileRequest,
) -> Result<()> {
    super::super::set_avatar_file(
        state,
        request.client_id,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_remove_avatar(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<()> {
    super::super::remove_avatar(state, request.client_id).await
}

pub(super) async fn handle_set_profile_banner_file(
    state: &Arc<AppState>,
    request: SetAvatarFileRequest,
) -> Result<()> {
    super::super::set_profile_banner_file(
        state,
        request.client_id,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_remove_profile_banner(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<()> {
    super::super::remove_profile_banner(state, request.client_id).await
}

pub(super) async fn handle_set_member_card_background_file(
    state: &Arc<AppState>,
    request: SetMemberCardBackgroundFileRequest,
) -> Result<MemberCardBackground> {
    super::super::set_member_card_background_file(
        state,
        request.client_id,
        request.path,
        request.mime_type,
        request.animated,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_remove_member_card_background(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<()> {
    super::super::remove_member_card_background(state, request.client_id).await
}

pub(super) async fn handle_set_profile_status(
    state: &Arc<AppState>,
    request: SetProfileStatusRequest,
) -> Result<()> {
    super::super::set_profile_status(state, request.client_id, request.status).await
}

pub(super) async fn handle_set_profile_bio(
    state: &Arc<AppState>,
    request: SetProfileBioRequest,
) -> Result<()> {
    super::super::set_profile_bio(state, request.client_id, request.bio).await
}

pub(super) async fn handle_get_user_profile(
    state: &Arc<AppState>,
    request: GetUserProfileRequest,
) -> Result<UserProfile> {
    super::super::get_user_profile(state, request.client_id, request.user_id).await
}

pub(super) async fn handle_get_profile_field_support(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<ProfileFieldSupport> {
    super::super::get_profile_field_support(state, request.client_id).await
}

pub(super) async fn handle_get_account_emoticon_state(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<AccountEmoticonState> {
    super::super::get_account_emoticon_state(state, request.client_id).await
}

pub(super) async fn handle_create_account_emoticon_pack(
    state: &Arc<AppState>,
    request: CreateAccountEmoticonPackRequest,
) -> Result<()> {
    super::super::create_account_emoticon_pack(
        state,
        request.client_id,
        request.name,
        request.usage,
        request.avatar_bytes,
        request.avatar_mime_type,
    )
    .await
}

pub(super) async fn handle_create_account_emoticon_pack_file(
    state: &Arc<AppState>,
    request: CreateAccountEmoticonPackFileRequest,
) -> Result<()> {
    super::super::create_account_emoticon_pack_file(
        state,
        request.client_id,
        request.name,
        request.usage,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_update_account_emoticon_pack(
    state: &Arc<AppState>,
    request: UpdateAccountEmoticonPackRequest,
) -> Result<()> {
    super::super::update_account_emoticon_pack(
        state,
        request.client_id,
        request.state_key,
        request.name,
        request.usage,
        request.avatar_bytes,
        request.avatar_mime_type,
    )
    .await
}

pub(super) async fn handle_update_account_emoticon_pack_file(
    state: &Arc<AppState>,
    request: UpdateAccountEmoticonPackFileRequest,
) -> Result<()> {
    super::super::update_account_emoticon_pack_file(
        state,
        request.client_id,
        request.state_key,
        request.name,
        request.usage,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_delete_account_emoticon_pack(
    state: &Arc<AppState>,
    request: DeleteAccountEmoticonPackRequest,
) -> Result<()> {
    super::super::delete_account_emoticon_pack(state, request.client_id, request.state_key).await
}

pub(super) async fn handle_create_account_emoticon(
    state: &Arc<AppState>,
    request: CreateAccountEmoticonRequest,
) -> Result<()> {
    super::super::create_account_emoticon(
        state,
        request.client_id,
        request.state_key,
        request.shortcode,
        request.usage,
        request.data,
        request.mime_type,
    )
    .await
}

pub(super) async fn handle_create_account_emoticon_file(
    state: &Arc<AppState>,
    request: CreateAccountEmoticonFileRequest,
) -> Result<()> {
    super::super::create_account_emoticon_file(
        state,
        request.client_id,
        request.state_key,
        request.shortcode,
        request.usage,
        request.path,
        request.mime_type,
        request.skip_metadata_stripping,
    )
    .await
}

pub(super) async fn handle_update_account_emoticon(
    state: &Arc<AppState>,
    request: super::super::UpdateAccountEmoticonRequest,
) -> Result<()> {
    super::super::update_account_emoticon(state, request).await
}

pub(super) async fn handle_update_account_emoticon_file(
    state: &Arc<AppState>,
    request: super::super::UpdateAccountEmoticonFileRequest,
) -> Result<()> {
    super::super::update_account_emoticon_file(state, request).await
}

pub(super) async fn handle_delete_account_emoticon(
    state: &Arc<AppState>,
    request: DeleteAccountEmoticonRequest,
) -> Result<()> {
    super::super::delete_account_emoticon(
        state,
        request.client_id,
        request.state_key,
        request.shortcode,
    )
    .await
}

pub(super) async fn handle_remove_global_emoticon_pack(
    state: &Arc<AppState>,
    request: GlobalEmoticonPackRequest,
) -> Result<()> {
    super::super::remove_global_emoticon_pack(
        state,
        request.client_id,
        request.room_id,
        request.state_key,
    )
    .await
}

pub(super) async fn handle_add_global_emoticon_pack(
    state: &Arc<AppState>,
    request: GlobalEmoticonPackRequest,
) -> Result<()> {
    super::super::add_global_emoticon_pack(
        state,
        request.client_id,
        request.room_id,
        request.state_key,
    )
    .await
}

pub(super) fn handle_get_emoji_cache_stats(
    state: &Arc<AppState>,
    _request: AcceptAnyArgs,
) -> Result<EmojiCacheStats> {
    Ok(super::super::get_emoji_cache_stats(state))
}

pub(super) async fn handle_eagerly_cache_room_emoji(
    state: &Arc<AppState>,
    request: EagerlyCacheRoomEmojiRequest,
) -> Result<u32> {
    super::super::eagerly_cache_room_emoji(state, request.client_id, request.room_id).await
}

pub(super) async fn handle_run_emoji_repair_worker(
    state: &Arc<AppState>,
    request: RunEmojiRepairWorkerRequest,
) -> Result<EmojiRepairRunResult> {
    super::super::run_emoji_repair_worker(state, request.client_id).await
}

pub(super) async fn handle_get_account_soundboard_state(
    state: &Arc<AppState>,
    request: ClientRequest,
) -> Result<AccountSoundboardState> {
    super::super::soundboard::get_account_soundboard_state(state, request.client_id).await
}

pub(super) async fn handle_create_personal_soundboard_pack(
    state: &Arc<AppState>,
    request: CreatePersonalSoundboardPackRequest,
) -> Result<AccountSoundboardState> {
    super::super::soundboard::create_personal_soundboard_pack(
        state,
        request.client_id,
        request.pack_key,
        request.display_name,
        request.avatar_bytes,
        request.attribution,
    )
    .await
}

pub(super) async fn handle_update_personal_soundboard_pack(
    state: &Arc<AppState>,
    request: UpdatePersonalSoundboardPackRequest,
) -> Result<AccountSoundboardState> {
    super::super::soundboard::update_personal_soundboard_pack(
        state,
        request.client_id,
        request.pack_key,
        request.display_name,
        request.avatar_bytes,
        request.clear_avatar.unwrap_or(false),
        request.attribution,
    )
    .await
}

pub(super) async fn handle_delete_personal_soundboard_pack(
    state: &Arc<AppState>,
    request: DeletePersonalSoundboardPackRequest,
) -> Result<AccountSoundboardState> {
    super::super::soundboard::delete_personal_soundboard_pack(
        state,
        request.client_id,
        request.pack_key,
    )
    .await
}

pub(super) async fn handle_add_personal_soundboard_sound(
    state: &Arc<AppState>,
    request: AddPersonalSoundboardSoundRequest,
) -> Result<SoundboardPack> {
    super::super::soundboard::add_personal_soundboard_sound(
        state,
        request.client_id,
        request.pack_key,
        request.shortcode,
        request.body,
        request.audio_bytes,
        request.duration_ms,
        request.emoji,
        request.emoji_url,
        request.volume,
    )
    .await
}

pub(super) async fn handle_update_personal_soundboard_sound(
    state: &Arc<AppState>,
    request: UpdatePersonalSoundboardSoundRequest,
) -> Result<SoundboardPack> {
    super::super::soundboard::update_personal_soundboard_sound(
        state,
        request.client_id,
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
    )
    .await
}

pub(super) async fn handle_delete_personal_soundboard_sound(
    state: &Arc<AppState>,
    request: DeletePersonalSoundboardSoundRequest,
) -> Result<SoundboardPack> {
    super::super::soundboard::delete_personal_soundboard_sound(
        state,
        request.client_id,
        request.pack_key,
        request.shortcode,
    )
    .await
}

pub(super) async fn handle_subscribe_soundboard_pack(
    state: &Arc<AppState>,
    request: SubscribeSoundboardPackRequest,
) -> Result<Vec<SubscribedSoundboardPackRef>> {
    super::super::soundboard::subscribe_soundboard_pack(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
    )
    .await
}

pub(super) async fn handle_unsubscribe_soundboard_pack(
    state: &Arc<AppState>,
    request: SubscribeSoundboardPackRequest,
) -> Result<Vec<SubscribedSoundboardPackRef>> {
    super::super::soundboard::unsubscribe_soundboard_pack(
        state,
        request.client_id,
        request.room_id,
        request.pack_key,
    )
    .await
}

pub(super) async fn handle_set_soundboard_preferences(
    state: &Arc<AppState>,
    request: SetSoundboardPreferencesRequest,
) -> Result<SoundboardPreferences> {
    super::super::soundboard::set_soundboard_preferences(
        state,
        request.client_id,
        request.preferences,
    )
    .await
}

pub(super) async fn handle_recreate_personal_soundboard_vault(
    state: &Arc<AppState>,
    request: RecreatePersonalSoundboardVaultRequest,
) -> Result<AccountSoundboardState> {
    super::super::soundboard::recreate_personal_soundboard_vault(
        state,
        request.client_id,
        request.purge_missing_refs,
    )
    .await
}

pub(super) async fn handle_share_personal_soundboard_pack(
    state: &Arc<AppState>,
    request: SharePersonalSoundboardPackRequest,
) -> Result<SharedSoundboardPackResult> {
    super::super::soundboard::share_personal_soundboard_pack(
        state,
        request.client_id,
        request.pack_key,
        request.invite_user_ids,
    )
    .await
}

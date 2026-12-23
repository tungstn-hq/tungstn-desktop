//! Typed wire contracts and static router for profile commands.

mod handlers;
mod requests;

use tungstn_core::{
    client::AccountEmoticonState, emoji_cache::EmojiCacheStats, emoticons::EmojiRepairRunResult,
};
use tungstn_ipc_types::{
    AccountSoundboardState, MemberCardBackground, ProfileFieldSupport, SharedSoundboardPackResult,
    SoundboardPack, SoundboardPreferences, SubscribedSoundboardPackRef, UserProfile,
};

use crate::command_registry::AcceptAnyArgs;

crate::command_registry::declare_mixed_commands! {
    SET_USERNAME_STYLE {
        visibility: Public,
        id: "set_username_style",
        request: requests::SetUsernameStyleRequest,
        response: Option<tungstn_ipc_types::UsernameStyle>,
        handler: Async(handlers::handle_set_username_style)
    },
    CLEAR_USERNAME_STYLE {
        visibility: Public,
        id: "clear_username_style",
        request: requests::ClientRequest,
        response: Option<tungstn_ipc_types::UsernameStyle>,
        handler: Async(handlers::handle_clear_username_style)
    },
    SET_DISPLAY_NAME {
        visibility: Public,
        id: "set_display_name",
        request: requests::SetDisplayNameRequest,
        response: (),
        handler: Async(handlers::handle_set_display_name)
    },
    SET_AVATAR {
        visibility: Public,
        id: "set_avatar",
        request: requests::SetAvatarRequest,
        response: (),
        handler: Async(handlers::handle_set_avatar)
    },
    SET_AVATAR_FILE {
        visibility: Private,
        id: "set_avatar_file",
        request: requests::SetAvatarFileRequest,
        response: (),
        handler: Async(handlers::handle_set_avatar_file)
    },
    REMOVE_AVATAR {
        visibility: Public,
        id: "remove_avatar",
        request: requests::ClientRequest,
        response: (),
        handler: Async(handlers::handle_remove_avatar)
    },
    SET_PROFILE_BANNER_FILE {
        visibility: Private,
        id: "set_profile_banner_file",
        request: requests::SetAvatarFileRequest,
        response: (),
        handler: Async(handlers::handle_set_profile_banner_file)
    },
    REMOVE_PROFILE_BANNER {
        visibility: Public,
        id: "remove_profile_banner",
        request: requests::ClientRequest,
        response: (),
        handler: Async(handlers::handle_remove_profile_banner)
    },
    SET_MEMBER_CARD_BACKGROUND_FILE {
        visibility: Private,
        id: "set_member_card_background_file",
        request: requests::SetMemberCardBackgroundFileRequest,
        response: MemberCardBackground,
        handler: Async(handlers::handle_set_member_card_background_file)
    },
    REMOVE_MEMBER_CARD_BACKGROUND {
        visibility: Public,
        id: "remove_member_card_background",
        request: requests::ClientRequest,
        response: (),
        handler: Async(handlers::handle_remove_member_card_background)
    },
    SET_PROFILE_STATUS {
        visibility: Public,
        id: "set_profile_status",
        request: requests::SetProfileStatusRequest,
        response: (),
        handler: Async(handlers::handle_set_profile_status)
    },
    SET_PROFILE_BIO {
        visibility: Public,
        id: "set_profile_bio",
        request: requests::SetProfileBioRequest,
        response: (),
        handler: Async(handlers::handle_set_profile_bio)
    },
    GET_USER_PROFILE {
        visibility: Public,
        id: "get_user_profile",
        request: requests::GetUserProfileRequest,
        response: UserProfile,
        handler: Async(handlers::handle_get_user_profile)
    },
    GET_PROFILE_FIELD_SUPPORT {
        visibility: Public,
        id: "get_profile_field_support",
        request: requests::ClientRequest,
        response: ProfileFieldSupport,
        handler: Async(handlers::handle_get_profile_field_support)
    },
    GET_ACCOUNT_EMOTICON_STATE {
        visibility: Public,
        id: "get_account_emoticon_state",
        request: requests::ClientRequest,
        response: AccountEmoticonState,
        handler: Async(handlers::handle_get_account_emoticon_state)
    },
    CREATE_ACCOUNT_EMOTICON_PACK {
        visibility: Public,
        id: "create_account_emoticon_pack",
        request: requests::CreateAccountEmoticonPackRequest,
        response: (),
        handler: Async(handlers::handle_create_account_emoticon_pack)
    },
    CREATE_ACCOUNT_EMOTICON_PACK_FILE {
        visibility: Private,
        id: "create_account_emoticon_pack_file",
        request: requests::CreateAccountEmoticonPackFileRequest,
        response: (),
        handler: Async(handlers::handle_create_account_emoticon_pack_file)
    },
    UPDATE_ACCOUNT_EMOTICON_PACK {
        visibility: Public,
        id: "update_account_emoticon_pack",
        request: requests::UpdateAccountEmoticonPackRequest,
        response: (),
        handler: Async(handlers::handle_update_account_emoticon_pack)
    },
    UPDATE_ACCOUNT_EMOTICON_PACK_FILE {
        visibility: Private,
        id: "update_account_emoticon_pack_file",
        request: requests::UpdateAccountEmoticonPackFileRequest,
        response: (),
        handler: Async(handlers::handle_update_account_emoticon_pack_file)
    },
    DELETE_ACCOUNT_EMOTICON_PACK {
        visibility: Public,
        id: "delete_account_emoticon_pack",
        request: requests::DeleteAccountEmoticonPackRequest,
        response: (),
        handler: Async(handlers::handle_delete_account_emoticon_pack)
    },
    CREATE_ACCOUNT_EMOTICON {
        visibility: Public,
        id: "create_account_emoticon",
        request: requests::CreateAccountEmoticonRequest,
        response: (),
        handler: Async(handlers::handle_create_account_emoticon)
    },
    CREATE_ACCOUNT_EMOTICON_FILE {
        visibility: Private,
        id: "create_account_emoticon_file",
        request: requests::CreateAccountEmoticonFileRequest,
        response: (),
        handler: Async(handlers::handle_create_account_emoticon_file)
    },
    UPDATE_ACCOUNT_EMOTICON {
        visibility: Public,
        id: "update_account_emoticon",
        request: super::UpdateAccountEmoticonRequest,
        response: (),
        handler: Async(handlers::handle_update_account_emoticon)
    },
    UPDATE_ACCOUNT_EMOTICON_FILE {
        visibility: Private,
        id: "update_account_emoticon_file",
        request: super::UpdateAccountEmoticonFileRequest,
        response: (),
        handler: Async(handlers::handle_update_account_emoticon_file)
    },
    DELETE_ACCOUNT_EMOTICON {
        visibility: Public,
        id: "delete_account_emoticon",
        request: requests::DeleteAccountEmoticonRequest,
        response: (),
        handler: Async(handlers::handle_delete_account_emoticon)
    },
    REMOVE_GLOBAL_EMOTICON_PACK {
        visibility: Public,
        id: "remove_global_emoticon_pack",
        request: requests::GlobalEmoticonPackRequest,
        response: (),
        handler: Async(handlers::handle_remove_global_emoticon_pack)
    },
    ADD_GLOBAL_EMOTICON_PACK {
        visibility: Public,
        id: "add_global_emoticon_pack",
        request: requests::GlobalEmoticonPackRequest,
        response: (),
        handler: Async(handlers::handle_add_global_emoticon_pack)
    },
    GET_EMOJI_CACHE_STATS {
        visibility: Public,
        id: "get_emoji_cache_stats",
        request: AcceptAnyArgs,
        response: EmojiCacheStats,
        handler: Sync(handlers::handle_get_emoji_cache_stats)
    },
    EAGERLY_CACHE_ROOM_EMOJI {
        visibility: Public,
        id: "eagerly_cache_room_emoji",
        request: requests::EagerlyCacheRoomEmojiRequest,
        response: u32,
        handler: Async(handlers::handle_eagerly_cache_room_emoji)
    },
    RUN_EMOJI_REPAIR_WORKER {
        visibility: Public,
        id: "run_emoji_repair_worker",
        request: requests::RunEmojiRepairWorkerRequest,
        response: EmojiRepairRunResult,
        handler: Async(handlers::handle_run_emoji_repair_worker)
    },
    GET_ACCOUNT_SOUNDBOARD_STATE {
        visibility: Public,
        id: "get_account_soundboard_state",
        request: requests::ClientRequest,
        response: AccountSoundboardState,
        handler: Async(handlers::handle_get_account_soundboard_state)
    },
    CREATE_PERSONAL_SOUNDBOARD_PACK {
        visibility: Public,
        id: "create_personal_soundboard_pack",
        request: requests::CreatePersonalSoundboardPackRequest,
        response: AccountSoundboardState,
        handler: Async(handlers::handle_create_personal_soundboard_pack)
    },
    UPDATE_PERSONAL_SOUNDBOARD_PACK {
        visibility: Public,
        id: "update_personal_soundboard_pack",
        request: requests::UpdatePersonalSoundboardPackRequest,
        response: AccountSoundboardState,
        handler: Async(handlers::handle_update_personal_soundboard_pack)
    },
    DELETE_PERSONAL_SOUNDBOARD_PACK {
        visibility: Public,
        id: "delete_personal_soundboard_pack",
        request: requests::DeletePersonalSoundboardPackRequest,
        response: AccountSoundboardState,
        handler: Async(handlers::handle_delete_personal_soundboard_pack)
    },
    ADD_PERSONAL_SOUNDBOARD_SOUND {
        visibility: Public,
        id: "add_personal_soundboard_sound",
        request: requests::AddPersonalSoundboardSoundRequest,
        response: SoundboardPack,
        handler: Async(handlers::handle_add_personal_soundboard_sound)
    },
    UPDATE_PERSONAL_SOUNDBOARD_SOUND {
        visibility: Public,
        id: "update_personal_soundboard_sound",
        request: requests::UpdatePersonalSoundboardSoundRequest,
        response: SoundboardPack,
        handler: Async(handlers::handle_update_personal_soundboard_sound)
    },
    DELETE_PERSONAL_SOUNDBOARD_SOUND {
        visibility: Public,
        id: "delete_personal_soundboard_sound",
        request: requests::DeletePersonalSoundboardSoundRequest,
        response: SoundboardPack,
        handler: Async(handlers::handle_delete_personal_soundboard_sound)
    },
    SUBSCRIBE_SOUNDBOARD_PACK {
        visibility: Public,
        id: "subscribe_soundboard_pack",
        request: requests::SubscribeSoundboardPackRequest,
        response: Vec<SubscribedSoundboardPackRef>,
        handler: Async(handlers::handle_subscribe_soundboard_pack)
    },
    UNSUBSCRIBE_SOUNDBOARD_PACK {
        visibility: Public,
        id: "unsubscribe_soundboard_pack",
        request: requests::SubscribeSoundboardPackRequest,
        response: Vec<SubscribedSoundboardPackRef>,
        handler: Async(handlers::handle_unsubscribe_soundboard_pack)
    },
    SET_SOUNDBOARD_PREFERENCES {
        visibility: Public,
        id: "set_soundboard_preferences",
        request: requests::SetSoundboardPreferencesRequest,
        response: SoundboardPreferences,
        handler: Async(handlers::handle_set_soundboard_preferences)
    },
    RECREATE_PERSONAL_SOUNDBOARD_VAULT {
        visibility: Public,
        id: "recreate_personal_soundboard_vault",
        request: requests::RecreatePersonalSoundboardVaultRequest,
        response: AccountSoundboardState,
        handler: Async(handlers::handle_recreate_personal_soundboard_vault)
    },
    SHARE_PERSONAL_SOUNDBOARD_PACK {
        visibility: Public,
        id: "share_personal_soundboard_pack",
        request: requests::SharePersonalSoundboardPackRequest,
        response: SharedSoundboardPackResult,
        handler: Async(handlers::handle_share_personal_soundboard_pack)
    },
}

//! Wire request contracts for profile commands.

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SetUsernameStyleRequest {
    pub(super) client_id: String,
    pub(super) style: tungstn_ipc_types::UsernameStyle,
}

// Concrete DTO identifiers stay `A` so Serde preserves the legacy anonymous-struct diagnostics.
mod set_display_name_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) display_name: String,
    }
}
pub(super) use set_display_name_request::A as SetDisplayNameRequest;

mod set_avatar_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) avatar_bytes: Vec<u8>,
        pub(in crate::commands::profile::routing) mime_type: String,
    }
}
pub(super) use set_avatar_request::A as SetAvatarRequest;

mod set_avatar_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) path: String,
        pub(in crate::commands::profile::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::profile::routing) skip_metadata_stripping: bool,
    }
}
pub(super) use set_avatar_file_request::A as SetAvatarFileRequest;

mod set_member_card_background_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) path: String,
        pub(in crate::commands::profile::routing) mime_type: String,
        pub(in crate::commands::profile::routing) animated: bool,
        #[serde(default)]
        pub(in crate::commands::profile::routing) skip_metadata_stripping: bool,
    }
}
pub(super) use set_member_card_background_file_request::A as SetMemberCardBackgroundFileRequest;

mod client_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
    }
}
pub(super) use client_request::A as ClientRequest;

mod set_profile_status_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) status: Option<String>,
    }
}
pub(super) use set_profile_status_request::A as SetProfileStatusRequest;

mod set_profile_bio_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) bio: Option<String>,
    }
}
pub(super) use set_profile_bio_request::A as SetProfileBioRequest;

mod get_user_profile_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) user_id: String,
    }
}
pub(super) use get_user_profile_request::A as GetUserProfileRequest;

mod create_account_emoticon_pack_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) name: String,
        pub(in crate::commands::profile::routing) usage: tungstn_core::emoticons::EmoticonUsage,
        pub(in crate::commands::profile::routing) avatar_bytes: Option<Vec<u8>>,
        pub(in crate::commands::profile::routing) avatar_mime_type: Option<String>,
    }
}
pub(super) use create_account_emoticon_pack_request::A as CreateAccountEmoticonPackRequest;

mod create_account_emoticon_pack_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) name: String,
        pub(in crate::commands::profile::routing) usage: tungstn_core::emoticons::EmoticonUsage,
        pub(in crate::commands::profile::routing) path: String,
        pub(in crate::commands::profile::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::profile::routing) skip_metadata_stripping: bool,
    }
}
pub(super) use create_account_emoticon_pack_file_request::A as CreateAccountEmoticonPackFileRequest;

mod update_account_emoticon_pack_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
        pub(in crate::commands::profile::routing) name: String,
        pub(in crate::commands::profile::routing) usage: tungstn_core::emoticons::EmoticonUsage,
        pub(in crate::commands::profile::routing) avatar_bytes: Option<Vec<u8>>,
        pub(in crate::commands::profile::routing) avatar_mime_type: Option<String>,
    }
}
pub(super) use update_account_emoticon_pack_request::A as UpdateAccountEmoticonPackRequest;

mod update_account_emoticon_pack_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
        pub(in crate::commands::profile::routing) name: String,
        pub(in crate::commands::profile::routing) usage: tungstn_core::emoticons::EmoticonUsage,
        pub(in crate::commands::profile::routing) path: String,
        pub(in crate::commands::profile::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::profile::routing) skip_metadata_stripping: bool,
    }
}
pub(super) use update_account_emoticon_pack_file_request::A as UpdateAccountEmoticonPackFileRequest;

mod delete_account_emoticon_pack_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
    }
}
pub(super) use delete_account_emoticon_pack_request::A as DeleteAccountEmoticonPackRequest;

mod create_account_emoticon_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
        pub(in crate::commands::profile::routing) shortcode: String,
        pub(in crate::commands::profile::routing) usage: tungstn_core::emoticons::EmoticonUsage,
        pub(in crate::commands::profile::routing) data: Vec<u8>,
        pub(in crate::commands::profile::routing) mime_type: String,
    }
}
pub(super) use create_account_emoticon_request::A as CreateAccountEmoticonRequest;

mod create_account_emoticon_file_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
        pub(in crate::commands::profile::routing) shortcode: String,
        pub(in crate::commands::profile::routing) usage: tungstn_core::emoticons::EmoticonUsage,
        pub(in crate::commands::profile::routing) path: String,
        pub(in crate::commands::profile::routing) mime_type: String,
        #[serde(default)]
        pub(in crate::commands::profile::routing) skip_metadata_stripping: bool,
    }
}
pub(super) use create_account_emoticon_file_request::A as CreateAccountEmoticonFileRequest;

mod delete_account_emoticon_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
        pub(in crate::commands::profile::routing) shortcode: String,
    }
}
pub(super) use delete_account_emoticon_request::A as DeleteAccountEmoticonRequest;

mod global_emoticon_pack_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) room_id: String,
        pub(in crate::commands::profile::routing) state_key: String,
    }
}
pub(super) use global_emoticon_pack_request::A as GlobalEmoticonPackRequest;

mod eagerly_cache_room_emoji_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: String,
        pub(in crate::commands::profile::routing) room_id: String,
    }
}
pub(super) use eagerly_cache_room_emoji_request::A as EagerlyCacheRoomEmojiRequest;

mod run_emoji_repair_worker_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::profile::routing) struct A {
        pub(in crate::commands::profile::routing) client_id: Option<String>,
    }
}
pub(super) use run_emoji_repair_worker_request::A as RunEmojiRepairWorkerRequest;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreatePersonalSoundboardPackRequest {
    pub(super) client_id: String,
    #[serde(default)]
    pub(super) pack_key: Option<String>,
    pub(super) display_name: String,
    #[serde(default)]
    pub(super) avatar_bytes: Option<Vec<u8>>,
    #[serde(default)]
    pub(super) attribution: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdatePersonalSoundboardPackRequest {
    pub(super) client_id: String,
    pub(super) pack_key: String,
    #[serde(default)]
    pub(super) display_name: Option<String>,
    #[serde(default)]
    pub(super) avatar_bytes: Option<Vec<u8>>,
    #[serde(default)]
    pub(super) clear_avatar: Option<bool>,
    #[serde(default)]
    pub(super) attribution: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeletePersonalSoundboardPackRequest {
    pub(super) client_id: String,
    pub(super) pack_key: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AddPersonalSoundboardSoundRequest {
    pub(super) client_id: String,
    pub(super) pack_key: String,
    pub(super) shortcode: String,
    pub(super) body: String,
    pub(super) audio_bytes: Vec<u8>,
    #[serde(default)]
    pub(super) duration_ms: Option<u64>,
    #[serde(default)]
    pub(super) emoji: Option<String>,
    #[serde(default)]
    pub(super) emoji_url: Option<String>,
    #[serde(default)]
    pub(super) volume: Option<f32>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdatePersonalSoundboardSoundRequest {
    pub(super) client_id: String,
    pub(super) pack_key: String,
    pub(super) shortcode: String,
    #[serde(default)]
    pub(super) new_shortcode: Option<String>,
    #[serde(default)]
    pub(super) body: Option<String>,
    #[serde(default)]
    pub(super) audio_bytes: Option<Vec<u8>>,
    #[serde(default)]
    pub(super) duration_ms: Option<u64>,
    #[serde(default)]
    pub(super) emoji: Option<String>,
    #[serde(default)]
    pub(super) clear_emoji: Option<bool>,
    #[serde(default)]
    pub(super) emoji_url: Option<String>,
    #[serde(default)]
    pub(super) clear_emoji_url: Option<bool>,
    #[serde(default)]
    pub(super) volume: Option<f32>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeletePersonalSoundboardSoundRequest {
    pub(super) client_id: String,
    pub(super) pack_key: String,
    pub(super) shortcode: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SubscribeSoundboardPackRequest {
    pub(super) client_id: String,
    pub(super) room_id: String,
    pub(super) pack_key: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetSoundboardPreferencesRequest {
    pub(super) client_id: String,
    pub(super) preferences: tungstn_ipc_types::SoundboardPreferences,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecreatePersonalSoundboardVaultRequest {
    pub(super) client_id: String,
    pub(super) purge_missing_refs: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SharePersonalSoundboardPackRequest {
    pub(super) client_id: String,
    pub(super) pack_key: String,
    #[serde(default)]
    pub(super) invite_user_ids: Vec<String>,
}

#[cfg(test)]
mod soundboard_profile_request_tests {
    use super::SharePersonalSoundboardPackRequest;
    use serde_json::json;

    #[test]
    fn share_personal_soundboard_pack_request_parses_invites_and_defaults_empty() {
        let with_invites: SharePersonalSoundboardPackRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "packKey": "memes",
            "inviteUserIds": ["@bob:example.org", "@carol:example.org"]
        }))
        .expect("deserialize with invites");
        assert_eq!(with_invites.pack_key, "memes");
        assert_eq!(
            with_invites.invite_user_ids,
            vec!["@bob:example.org", "@carol:example.org"]
        );

        let omitted: SharePersonalSoundboardPackRequest = serde_json::from_value(json!({
            "clientId": "alice",
            "packKey": "memes"
        }))
        .expect("deserialize without inviteUserIds");
        assert!(omitted.invite_user_ids.is_empty());
    }
}

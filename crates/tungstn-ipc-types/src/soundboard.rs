//! Shared soundboard wire contracts for room packs, personal vaults, policies, and VoIP triggers.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// A single audio clip inside a room, Space, personal vault, or subscribed soundboard pack.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardItem {
    pub shortcode: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub mimetype: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub emoji_url: Option<String>,
    /// Attenuation-only linear gain scalar clamped to `[0.0, 1.0]`.
    pub volume: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub sha256: Option<String>,
    /// Indicates whether the underlying Matrix state event carries an encrypted `file` object.
    pub has_encrypted_file: bool,
}

/// Origin scope of a discovered soundboard pack.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SoundboardPackScope {
    Room,
    ParentSpace,
    Personal,
    Subscribed,
    BuiltIn,
}

/// A `moe.crafty.room_soundboard` / `m.room.soundboard` pack projected for the desktop frontend.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPack {
    pub room_id: String,
    pub pack_key: String,
    pub scope: SoundboardPackScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub attribution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub shared_room_id: Option<String>,
    pub can_edit: bool,
    pub sounds: Vec<SoundboardItem>,
    pub raw_content_bytes: u32,
}

/// Room-level moderation policy stored in `com.tungstn.soundboard.policy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomSoundboardPolicy {
    pub version: u32,
    pub enabled: bool,
    pub allow_external_sounds: bool,
    pub play_power_level: i64,
}

impl Default for RoomSoundboardPolicy {
    fn default() -> Self {
        Self {
            version: 1,
            enabled: true,
            allow_external_sounds: true,
            play_power_level: 0,
        }
    }
}

/// Aggregated soundboard state for a room, including parent Space packs and policy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomSoundboardState {
    pub room_id: String,
    pub is_encrypted_room: bool,
    pub can_edit: bool,
    pub can_edit_policy: bool,
    pub packs: Vec<SoundboardPack>,
    pub parent_space_packs: Vec<SoundboardPack>,
    pub policy: RoomSoundboardPolicy,
}

/// Reference to a favorited soundboard clip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardFavoriteRef {
    pub room_id: String,
    pub pack_key: String,
    pub shortcode: String,
}

/// Reference to an entrance soundboard clip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardEntranceRef {
    pub room_id: String,
    pub pack_key: String,
    pub shortcode: String,
}

/// Account-level synced soundboard preferences stored in `com.tungstn.soundboard.preferences`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPreferences {
    pub version: u32,
    pub favorites: Vec<SoundboardFavoriteRef>,
    #[serde(default)]
    pub default_entrance: Option<SoundboardEntranceRef>,
    pub room_entrances: BTreeMap<String, SoundboardEntranceRef>,
}

impl Default for SoundboardPreferences {
    fn default() -> Self {
        Self {
            version: 1,
            favorites: Vec::new(),
            default_entrance: None,
            room_entrances: BTreeMap::new(),
        }
    }
}

/// Lifecycle state of the user's lazily provisioned personal soundboard vault room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PersonalSoundboardVaultStatus {
    NotCreated,
    Ready,
    LeftOrMissing,
}

/// Reference to a subscribed pack in `moe.crafty.soundboard_rooms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SubscribedSoundboardPackRef {
    pub room_id: String,
    pub pack_key: String,
}

/// Account-level soundboard state including personal vault status, subscribed packs, and preferences.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct AccountSoundboardState {
    pub vault_status: PersonalSoundboardVaultStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub default_vault_room_id: Option<String>,
    pub vault_room_ids: Vec<String>,
    pub missing_vault_room_ids: Vec<String>,
    pub personal_packs: Vec<SoundboardPack>,
    pub subscribed_packs: Vec<SoundboardPack>,
    pub subscribed_refs: Vec<SubscribedSoundboardPackRef>,
    #[serde(default)]
    pub builtin_packs: Vec<SoundboardPack>,
    pub preferences: SoundboardPreferences,
}

/// Candidate audio clip for non-blocking background prefetch into the verified disk cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPrefetchItem {
    pub mxc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub sha256: Option<String>,
}

/// Result returned after queueing soundboard clips for background prefetch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPrefetchResult {
    pub queued: u32,
}

/// Request payload to trigger a soundboard clip over an active room voice session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardTriggerRequest {
    pub mxc: String,
    pub shortcode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub volume: Option<f32>,
    /// Optional base64-encoded little-endian 48 kHz stereo `i16` PCM (max 15 s) streamed over
    /// `com.tungstn.soundboard.compat` when legacy non-MSC4577 peers are present in the call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub compat_pcm_base64: Option<String>,
}

/// Result returned when a soundboard trigger has been published.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardTriggerResult {
    pub play_id: String,
}

/// Result returned when a soundboard stop signal has been published.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardStopResult {
    pub ok: bool,
}

/// Per-recipient invite failure encountered while sharing a personal soundboard pack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardShareInviteFailure {
    pub user_id: String,
    pub message: String,
}

/// Result returned when sharing a personal soundboard pack via a dedicated shareable room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SharedSoundboardPackResult {
    pub room_id: String,
    pub pack_key: String,
    pub created_room: bool,
    pub invited_user_ids: Vec<String>,
    pub failed_invites: Vec<SoundboardShareInviteFailure>,
}

/// Verified audio payload returned by the sidecar-only `read_cached_soundboard_audio` command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SoundboardAudioResponse {
    /// Base64-encoded verified audio bytes.
    pub data: String,
    /// Sniffed audio MIME type (for example `audio/ogg`).
    pub content_type: String,
    /// Verified `"base64:<digest>"` SHA-256 hash of the audio bytes.
    pub sha256: String,
}

/// Kind of top-level section in the soundboard picker and miniature siderail.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SoundboardPickerSectionKind {
    Space,
    Room,
    Personal,
    BuiltIn,
}

/// Visual room kind hint for room headings and sub-headings when no avatar is set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SoundboardPickerRoomKind {
    Space,
    Voice,
    Text,
}

/// A single playable sound clip projected for the soundboard picker, with Rust-resolved provenance
/// and external-sound policy classification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPickerSound {
    pub room_id: String,
    pub pack_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub pack_display_name: Option<String>,
    pub scope: SoundboardPackScope,
    pub item: SoundboardItem,
    /// `true` when this sound counts as an external sound under the active voice room's policy.
    pub is_external: bool,
}

/// A child room (or nested subspace) sub-heading group inside a parent Space section.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPickerRoomGroup {
    pub room_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub avatar_url: Option<String>,
    pub room_kind: SoundboardPickerRoomKind,
    pub is_encrypted: bool,
    pub is_active_room: bool,
    pub sounds: Vec<SoundboardPickerSound>,
}

/// One top-level section in the soundboard picker and miniature siderail.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPickerSection {
    /// Stable section identifier (for example `space:<id>`, `room:<id>`, `personal`, `built_in`).
    pub id: String,
    pub kind: SoundboardPickerSectionKind,
    /// Backing Matrix space or room ID when `kind` is `Space`, `Room`, or `BuiltIn`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub source_id: Option<String>,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub room_kind: Option<SoundboardPickerRoomKind>,
    pub is_encrypted: bool,
    pub is_active_context: bool,
    /// Sounds belonging directly to this top-level section (Space-level packs, standalone room
    /// packs, personal vault packs, or built-in packs).
    pub sounds: Vec<SoundboardPickerSound>,
    /// Child room (or nested subspace) sub-headings under a `Space` section.
    pub rooms: Vec<SoundboardPickerRoomGroup>,
}

/// Ready-to-render soundboard picker projection for an active voice room.
///
/// All Matrix space hierarchy resolution, siderail ordering, E2EE room scoping, and external-sound
/// classification are computed in Rust via `matrix-rust-sdk` / `matrix-sdk-ui`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SoundboardPickerCatalog {
    pub room_id: String,
    pub sections: Vec<SoundboardPickerSection>,
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::{
        AccountSoundboardState, PersonalSoundboardVaultStatus, RoomSoundboardPolicy,
        RoomSoundboardState, SharedSoundboardPackResult, SoundboardAudioResponse,
        SoundboardEntranceRef, SoundboardFavoriteRef, SoundboardItem, SoundboardPack,
        SoundboardPackScope, SoundboardPickerCatalog, SoundboardPickerRoomGroup,
        SoundboardPickerRoomKind, SoundboardPickerSection, SoundboardPickerSectionKind,
        SoundboardPickerSound, SoundboardPreferences, SoundboardPrefetchItem,
        SoundboardPrefetchResult, SoundboardShareInviteFailure, SoundboardStopResult,
        SoundboardTriggerRequest, SoundboardTriggerResult, SubscribedSoundboardPackRef,
    };
    use crate::{CommandErrorCode, events::AppEvent};

    #[test]
    fn defaults_match_soundboard_spec() {
        let policy = RoomSoundboardPolicy::default();
        assert_eq!(policy.version, 1);
        assert!(policy.enabled);
        assert!(policy.allow_external_sounds);
        assert_eq!(policy.play_power_level, 0);

        let prefs = SoundboardPreferences::default();
        assert_eq!(prefs.version, 1);
        assert!(prefs.favorites.is_empty());
        assert_eq!(prefs.default_entrance, None);
        assert!(prefs.room_entrances.is_empty());
    }

    #[test]
    fn soundboard_dtos_round_trip_wire_contracts() {
        let item = SoundboardItem {
            shortcode: "airhorn".to_owned(),
            url: "mxc://example.org/AbCdEf".to_owned(),
            body: Some("Air Horn".to_owned()),
            mimetype: Some("audio/ogg".to_owned()),
            size: Some(48_213),
            duration_ms: Some(2_400),
            emoji: Some("📣".to_owned()),
            emoji_url: None,
            volume: 0.75,
            sha256: Some("base64:abc".to_owned()),
            has_encrypted_file: false,
        };
        let pack = SoundboardPack {
            room_id: "!squad:example.org".to_owned(),
            pack_key: "default".to_owned(),
            scope: SoundboardPackScope::ParentSpace,
            display_name: Some("Squad".to_owned()),
            avatar_url: None,
            attribution: None,
            shared_room_id: Some("!shared:example.org".to_owned()),
            can_edit: true,
            sounds: vec![item],
            raw_content_bytes: 512,
        };

        let pack_json = serde_json::to_value(&pack).expect("serialize pack");
        assert_eq!(pack_json["scope"], json!("parent_space"));
        assert_eq!(
            serde_json::to_value(SoundboardPackScope::BuiltIn).expect("serialize built-in scope"),
            json!("built_in")
        );
        assert_eq!(pack_json["shared_room_id"], json!("!shared:example.org"));
        assert!(pack_json.get("avatar_url").is_none());
        assert!(pack_json["sounds"][0].get("emoji_url").is_none());
        assert_eq!(
            serde_json::from_value::<SoundboardPack>(pack_json).expect("deserialize pack"),
            pack
        );

        let room_state = RoomSoundboardState {
            room_id: "!voice:example.org".to_owned(),
            is_encrypted_room: true,
            can_edit: true,
            can_edit_policy: false,
            packs: Vec::new(),
            parent_space_packs: vec![pack.clone()],
            policy: RoomSoundboardPolicy::default(),
        };
        let room_json = serde_json::to_value(&room_state).expect("serialize room state");
        assert_eq!(
            serde_json::from_value::<RoomSoundboardState>(room_json)
                .expect("deserialize room state"),
            room_state
        );

        let mut entrances = BTreeMap::new();
        entrances.insert(
            "!voice:example.org".to_owned(),
            SoundboardEntranceRef {
                room_id: "!vault:example.org".to_owned(),
                pack_key: "memes".to_owned(),
                shortcode: "airhorn".to_owned(),
            },
        );
        let account_state = AccountSoundboardState {
            vault_status: PersonalSoundboardVaultStatus::LeftOrMissing,
            default_vault_room_id: None,
            vault_room_ids: vec!["!vault:example.org".to_owned()],
            missing_vault_room_ids: vec!["!vault:example.org".to_owned()],
            personal_packs: Vec::new(),
            subscribed_packs: vec![pack],
            subscribed_refs: vec![SubscribedSoundboardPackRef {
                room_id: "!squad:example.org".to_owned(),
                pack_key: "default".to_owned(),
            }],
            builtin_packs: Vec::new(),
            preferences: SoundboardPreferences {
                version: 1,
                favorites: vec![SoundboardFavoriteRef {
                    room_id: "!squad:example.org".to_owned(),
                    pack_key: "default".to_owned(),
                    shortcode: "airhorn".to_owned(),
                }],
                default_entrance: None,
                room_entrances: entrances,
            },
        };
        let account_json = serde_json::to_value(&account_state).expect("serialize account state");
        assert_eq!(account_json["vault_status"], json!("left_or_missing"));
        assert!(account_json.get("default_vault_room_id").is_none());
        assert_eq!(
            serde_json::from_value::<AccountSoundboardState>(account_json)
                .expect("deserialize account state"),
            account_state
        );

        let audio_response = SoundboardAudioResponse {
            data: "T2dnUw==".to_owned(),
            content_type: "audio/ogg".to_owned(),
            sha256: "base64:deadbeef".to_owned(),
        };
        let audio_json = serde_json::to_value(&audio_response).expect("serialize audio response");
        assert_eq!(
            audio_json,
            json!({
                "data": "T2dnUw==",
                "contentType": "audio/ogg",
                "sha256": "base64:deadbeef"
            })
        );
        assert_eq!(
            serde_json::from_value::<SoundboardAudioResponse>(audio_json)
                .expect("deserialize audio response"),
            audio_response
        );

        let prefetch = SoundboardPrefetchItem {
            mxc: "mxc://example.org/AbCdEf".to_owned(),
            sha256: None,
        };
        assert_eq!(
            serde_json::to_value(&prefetch).expect("serialize prefetch"),
            json!({ "mxc": "mxc://example.org/AbCdEf" })
        );
        assert_eq!(
            serde_json::to_value(SoundboardPrefetchResult { queued: 3 })
                .expect("serialize prefetch result"),
            json!({ "queued": 3 })
        );

        let trigger = SoundboardTriggerRequest {
            mxc: "mxc://example.org/AbCdEf".to_owned(),
            shortcode: "airhorn".to_owned(),
            body: None,
            emoji: Some("📣".to_owned()),
            sha256: None,
            volume: Some(0.5),
            compat_pcm_base64: None,
        };
        let trigger_json = serde_json::to_value(&trigger).expect("serialize trigger");
        assert!(trigger_json.get("body").is_none());
        assert_eq!(
            serde_json::from_value::<SoundboardTriggerRequest>(trigger_json)
                .expect("deserialize trigger"),
            trigger
        );
        assert_eq!(
            serde_json::to_value(SoundboardTriggerResult {
                play_id: "0194f0c2".to_owned(),
            })
            .expect("serialize trigger result"),
            json!({ "play_id": "0194f0c2" })
        );
        assert_eq!(
            serde_json::to_value(SoundboardStopResult { ok: true }).expect("serialize stop result"),
            json!({ "ok": true })
        );
    }

    #[test]
    fn soundboard_events_and_error_codes_serialize_cleanly() {
        let played = AppEvent::VoipSoundboardPlayed {
            session_id: "sess-1".to_owned(),
            room_id: "!voice:example.org".to_owned(),
            sender_user_id: "@alice:example.org".to_owned(),
            sender_identity: "@alice:example.org:DEV1".to_owned(),
            play_id: "play-1".to_owned(),
            mxc: "mxc://example.org/horn".to_owned(),
            shortcode: "airhorn".to_owned(),
            body: "Air Horn".to_owned(),
            emoji: Some("📣".to_owned()),
            sha256: None,
            volume: 0.75,
            received_at_ms: 1_700_000_000_000,
        };
        let played_json = serde_json::to_value(&played).expect("serialize played event");
        assert_eq!(played_json["domain"], json!("VoipSoundboardPlayed"));
        assert!(played_json["payload"].get("sha256").is_none());
        let decoded_played: AppEvent =
            serde_json::from_value(played_json).expect("deserialize played event");
        assert!(matches!(
            decoded_played,
            AppEvent::VoipSoundboardPlayed { .. }
        ));

        let stopped = AppEvent::VoipSoundboardStopped {
            session_id: "sess-1".to_owned(),
            room_id: "!voice:example.org".to_owned(),
            sender_user_id: "@alice:example.org".to_owned(),
            play_id: None,
            all_for_sender: true,
        };
        let stopped_json = serde_json::to_value(&stopped).expect("serialize stopped event");
        assert_eq!(stopped_json["domain"], json!("VoipSoundboardStopped"));
        assert!(stopped_json["payload"].get("play_id").is_none());
        let decoded_stopped: AppEvent =
            serde_json::from_value(stopped_json).expect("deserialize stopped event");
        assert!(matches!(
            decoded_stopped,
            AppEvent::VoipSoundboardStopped {
                all_for_sender: true,
                play_id: None,
                ..
            }
        ));

        let codes = [
            CommandErrorCode::SoundboardPolicyDisabled,
            CommandErrorCode::SoundboardExternalSoundsDisallowed,
            CommandErrorCode::SoundboardPublishDataDenied,
            CommandErrorCode::SoundboardPayloadTooLarge,
            CommandErrorCode::SoundboardUnsupportedAudio,
            CommandErrorCode::SoundboardHashMismatch,
            CommandErrorCode::SoundboardStateLimitExceeded,
        ];
        for code in codes {
            let serialized = serde_json::to_value(code).expect("serialize error code");
            assert!(serialized.is_string());
        }

        let share_result = SharedSoundboardPackResult {
            room_id: "!shared:example.org".to_owned(),
            pack_key: "memes".to_owned(),
            created_room: true,
            invited_user_ids: vec!["@bob:example.org".to_owned()],
            failed_invites: vec![SoundboardShareInviteFailure {
                user_id: "@carol:example.org".to_owned(),
                message: "Forbidden".to_owned(),
            }],
        };
        let share_json = serde_json::to_value(&share_result).expect("serialize share result");
        assert_eq!(
            serde_json::from_value::<SharedSoundboardPackResult>(share_json)
                .expect("deserialize share result"),
            share_result
        );

        let catalog = SoundboardPickerCatalog {
            room_id: "!voice:example.org".to_owned(),
            sections: vec![SoundboardPickerSection {
                id: "space:!squad:example.org".to_owned(),
                kind: SoundboardPickerSectionKind::Space,
                source_id: Some("!squad:example.org".to_owned()),
                display_name: "Squad".to_owned(),
                avatar_url: Some("mxc://example.org/squad".to_owned()),
                room_kind: Some(SoundboardPickerRoomKind::Space),
                is_encrypted: false,
                is_active_context: true,
                sounds: Vec::new(),
                rooms: vec![SoundboardPickerRoomGroup {
                    room_id: "!voice:example.org".to_owned(),
                    display_name: "Voice Lobby".to_owned(),
                    avatar_url: None,
                    room_kind: SoundboardPickerRoomKind::Voice,
                    is_encrypted: true,
                    is_active_room: true,
                    sounds: vec![SoundboardPickerSound {
                        room_id: "!voice:example.org".to_owned(),
                        pack_key: "default".to_owned(),
                        pack_display_name: Some("Room Pack".to_owned()),
                        scope: SoundboardPackScope::Room,
                        item: SoundboardItem {
                            shortcode: "airhorn".to_owned(),
                            url: "mxc://example.org/AbCdEf".to_owned(),
                            body: Some("Air Horn".to_owned()),
                            mimetype: Some("audio/ogg".to_owned()),
                            size: Some(1024),
                            duration_ms: Some(1200),
                            emoji: Some("📣".to_owned()),
                            emoji_url: None,
                            volume: 1.0,
                            sha256: Some("base64:abc".to_owned()),
                            has_encrypted_file: true,
                        },
                        is_external: false,
                    }],
                }],
            }],
        };
        let catalog_json = serde_json::to_value(&catalog).expect("serialize picker catalog");
        assert_eq!(catalog_json["sections"][0]["kind"], json!("space"));
        assert_eq!(
            catalog_json["sections"][0]["rooms"][0]["room_kind"],
            json!("voice")
        );
        assert_eq!(
            serde_json::from_value::<SoundboardPickerCatalog>(catalog_json)
                .expect("deserialize picker catalog"),
            catalog
        );

        // Verify schemars schemas build cleanly for all soundboard IPC types.
        let _ = schemars::schema_for!(AccountSoundboardState);
        let _ = schemars::schema_for!(RoomSoundboardState);
        let _ = schemars::schema_for!(SoundboardPickerCatalog);
        let _ = schemars::schema_for!(SoundboardPickerSection);
        let _ = schemars::schema_for!(SoundboardPickerRoomGroup);
        let _ = schemars::schema_for!(SoundboardPickerSound);
        let _ = schemars::schema_for!(SoundboardPickerSectionKind);
        let _ = schemars::schema_for!(SoundboardPickerRoomKind);
        let _ = schemars::schema_for!(SharedSoundboardPackResult);
        let _ = schemars::schema_for!(SoundboardShareInviteFailure);
        let _ = schemars::schema_for!(SoundboardPrefetchItem);
        let _ = schemars::schema_for!(SoundboardPrefetchResult);
        let _ = schemars::schema_for!(SoundboardTriggerRequest);
        let _ = schemars::schema_for!(SoundboardTriggerResult);
        let _ = schemars::schema_for!(SoundboardStopResult);
        let _ = schemars::schema_for!(SoundboardAudioResponse);
    }
}

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub enum EmoticonUsage {
    Emoji,
    Sticker,
    All,
    Inherit,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct EmoticonPackRef {
    pub room_id: String,
    pub pack_state_key: String,
    pub image_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct ImagePackImage {
    pub key: String,
    pub url: String,
    pub display_name: Option<String>,
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub order: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct ImagePack {
    pub id: String,
    pub state_key: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub usage: EmoticonUsage,
    pub images: Vec<ImagePackImage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub order: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct AccountImagePackRoomRef {
    pub room_id: String,
    pub pack_state_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct TungstnEmojiMeta {
    pub emoji_id: String,
    pub pack_ref: EmoticonPackRef,
    pub shortcode: String,
    pub sha256: String,
    pub mime: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct TungstnEmojiRepair {
    pub emoji_id: String,
    pub sha256: String,
    pub mxc_url: String,
    pub mirrors: Vec<String>,
    pub uploaded_by: String,
    pub uploaded_at: i64,
    pub verified_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq)]
pub struct TungstnEmojiRepairRequest {
    pub emoji_id: String,
    pub sha256: String,
    pub requested_by: String,
    pub requested_at: i64,
    pub last_known_url: Option<String>,
    pub attempts: u32,
    pub claimed_by: Option<String>,
    pub claimed_until: Option<i64>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct EmoticonPack {
    pub id: String,
    pub state_key: String,
    pub name: String,
    pub avatar_url: Option<String>,
    pub usage: EmoticonUsage,
    pub emoticons: Vec<Emoticon>,
    pub image_pack: ImagePack,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub event_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct Emoticon {
    pub shortcode: String,
    pub url: String,
    pub display_name: Option<String>,
    pub body: Option<String>,
    pub usage: EmoticonUsage,
    pub image: ImagePackImage,
    pub emoji_id: Option<String>,
    pub pack_ref: Option<EmoticonPackRef>,
    pub sha256: Option<String>,
    pub mime: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub repair_url: Option<String>,
    pub repair_mirrors: Vec<String>,
    pub local_url: Option<String>,
    pub has_local_verified_copy: bool,
    pub last_fetch_failed_at: Option<i64>,
    pub last_validated_at: Option<i64>,
    pub last_validated_url: Option<String>,
    pub last_request_opened_at: Option<i64>,
    pub last_request_claimed_at: Option<i64>,
    pub last_repair_published_at: Option<i64>,
    pub bad_candidate_urls: Vec<String>,
    pub bad_publishers: Vec<String>,
    pub missing_sidecar: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomEmoticonState {
    /// `true` if the local user can write `m.room.image_pack` (or legacy room
    /// image pack event types) / definition sidecars.
    pub can_edit: bool,
    /// `true` if the local user can write repair location sidecars
    /// (`com.tungstn.emoji.repair`).  May be `true` even when `can_edit` is
    /// `false` if the room grants repair authority at a lower power level.
    pub can_repair: bool,
    pub packs: Vec<EmoticonPack>,
    pub image_packs: Vec<ImagePack>,
    pub emoji_meta: Vec<TungstnEmojiMeta>,
    pub emoji_repairs: Vec<TungstnEmojiRepair>,
    pub repair_requests: Vec<TungstnEmojiRepairRequest>,
    pub missing_sidecars: Vec<EmoticonPackRef>,
    /// Definition sidecars whose `pack_ref` points to an image key that no
    /// longer exists in the corresponding pack — typically the result of a
    /// foreign client removing or renaming an entry.
    pub orphaned_meta: Vec<TungstnEmojiMeta>,
    /// Emoticon packs declared directly on joined ancestor Matrix Spaces
    /// containing this room, ordered closest-ancestor-first and deduplicated
    /// by `(room_id, pack_state_key)`.
    #[serde(default)]
    pub parent_space_packs: Vec<GlobalEmoticonPack>,
}

#[derive(
    Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq, Default,
)]
pub struct EmojiRepairRunResult {
    pub claimed_count: u32,
    pub published_count: u32,
    pub failed_count: u32,
    pub skipped_count: u32,
}

/// A globally-favorited emoji pack referenced from account data.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct GlobalEmoticonPack {
    pub room_id: String,
    pub room_name: Option<String>,
    pub pack_state_key: String,
    pub pack: EmoticonPack,
}

/// Account-level emoticon state for a single Matrix session.
#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub struct AccountEmoticonState {
    pub can_create_pack: bool,
    pub owned_packs: Vec<EmoticonPack>,
    pub global_packs: Vec<GlobalEmoticonPack>,
    pub owned_image_packs: Vec<ImagePack>,
    pub room_references: Vec<AccountImagePackRoomRef>,
    pub emoji_meta: Vec<TungstnEmojiMeta>,
    pub emoji_repairs: Vec<TungstnEmojiRepair>,
}

/// Aggregate statistics for the local emoji cache.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
pub struct EmojiCacheStats {
    /// Total number of cached emoji blobs.
    pub cached_count: u32,
    /// Sum of the sizes of all cached blobs in bytes.
    pub total_size_bytes: u64,
}

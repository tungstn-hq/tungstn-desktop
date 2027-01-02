mod mutations;
mod state;
pub(crate) use state::{ParsedStateEvent, parse_repair, resolve_room_pack_content_for_key};

use crate::error::Result;
use matrix_sdk::room::Room as MatrixRoom;

use crate::client::ClientId;
use crate::emoticons::{
    EmoticonUsage, RoomEmoticonState, TungstnEmojiMeta, TungstnEmojiRepair,
    TungstnEmojiRepairRequest,
};

pub(crate) use mutations::{
    claim_emoticon_repair_request, create_emoticon, create_emoticon_pack,
    create_emoticon_pack_with_policy, create_emoticon_with_policy, delete_emoticon,
    delete_emoticon_metadata, delete_emoticon_pack, delete_emoticon_repair,
    delete_emoticon_repair_request, mark_emoticon_repair_request_error, migrate_emoticon_pack,
    publish_repair_location, relink_emoticon_metadata, request_emoticon_repair,
    synthesize_missing_emoticon_sidecars, update_emoticon, update_emoticon_pack,
    update_emoticon_pack_with_policy, update_emoticon_with_policy, upsert_emoticon_metadata,
    upsert_emoticon_repair,
};
pub(crate) use state::{get_emoticon_state, get_local_emoticon_packs, get_local_emoticon_state};

/// Focused room emoticon-pack API.
///
/// `RoomHandle` keeps compatibility wrappers for existing callers, while new
/// code should prefer obtaining this object via `RoomHandle::emoticons()`.
pub struct RoomEmoticons {
    pub(crate) client_id: ClientId,
    pub(crate) room: MatrixRoom,
}

impl RoomEmoticons {
    pub(crate) fn from_matrix_room(client_id: ClientId, room: MatrixRoom) -> Self {
        Self { client_id, room }
    }

    /// Client id that owns this room emoticon view.
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Matrix room id for this emoticon view.
    pub fn room_id(&self) -> String {
        self.room.room_id().to_string()
    }

    pub async fn state(&self) -> Result<RoomEmoticonState> {
        get_emoticon_state(self).await
    }

    /// Read room emoticon state strictly from the local Matrix state store with
    /// no homeserver `/state` or `/members` HTTP requests.
    pub async fn local_state(&self) -> Result<RoomEmoticonState> {
        get_local_emoticon_state(self).await
    }

    /// Read emoticon packs strictly from the local Matrix state store with no
    /// homeserver `/state` HTTP request or power-level lookups.
    pub async fn local_packs(&self) -> Result<Vec<crate::emoticons::EmoticonPack>> {
        get_local_emoticon_packs(self).await
    }

    pub async fn create_pack(
        &self,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        create_emoticon_pack(self, name, usage, avatar).await
    }

    pub async fn create_pack_with_policy(
        &self,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        create_emoticon_pack_with_policy(self, name, usage, avatar, metadata_policy).await
    }

    pub async fn update_pack(
        &self,
        state_key: &str,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        update_emoticon_pack(self, state_key, name, usage, avatar).await
    }

    pub async fn update_pack_with_policy(
        &self,
        state_key: &str,
        name: &str,
        usage: EmoticonUsage,
        avatar: Option<(Vec<u8>, String)>,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        update_emoticon_pack_with_policy(self, state_key, name, usage, avatar, metadata_policy)
            .await
    }

    pub async fn delete_pack(&self, state_key: &str) -> Result<()> {
        delete_emoticon_pack(self, state_key).await
    }

    pub async fn migrate_pack(&self, state_key: &str) -> Result<()> {
        migrate_emoticon_pack(self, state_key).await
    }

    pub async fn create(
        &self,
        state_key: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Vec<u8>,
        mime_type: String,
    ) -> Result<()> {
        create_emoticon(self, state_key, shortcode, usage, data, mime_type).await
    }

    pub async fn create_with_policy(
        &self,
        state_key: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Vec<u8>,
        mime_type: String,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        create_emoticon_with_policy(
            self,
            state_key,
            shortcode,
            usage,
            data,
            mime_type,
            metadata_policy,
        )
        .await
    }

    pub async fn update(
        &self,
        state_key: &str,
        previous_shortcode: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Option<(Vec<u8>, String)>,
    ) -> Result<()> {
        update_emoticon(self, state_key, previous_shortcode, shortcode, usage, data).await
    }

    pub async fn update_with_policy(
        &self,
        state_key: &str,
        previous_shortcode: &str,
        shortcode: &str,
        usage: EmoticonUsage,
        data: Option<(Vec<u8>, String)>,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        update_emoticon_with_policy(
            self,
            state_key,
            previous_shortcode,
            shortcode,
            usage,
            data,
            metadata_policy,
        )
        .await
    }

    pub async fn delete(&self, state_key: &str, shortcode: &str) -> Result<()> {
        delete_emoticon(self, state_key, shortcode).await
    }

    pub async fn upsert_metadata(&self, metadata: TungstnEmojiMeta) -> Result<()> {
        upsert_emoticon_metadata(self, metadata).await
    }

    pub async fn delete_metadata(&self, emoji_id: &str) -> Result<()> {
        delete_emoticon_metadata(self, emoji_id).await
    }

    pub async fn upsert_repair(&self, repair: TungstnEmojiRepair) -> Result<()> {
        upsert_emoticon_repair(self, repair).await
    }

    pub async fn delete_repair(&self, emoji_id: &str) -> Result<()> {
        delete_emoticon_repair(self, emoji_id).await
    }

    pub async fn request_repair(&self, emoji_id: &str) -> Result<TungstnEmojiRepairRequest> {
        request_emoticon_repair(self, emoji_id).await
    }

    pub async fn delete_repair_request(&self, emoji_id: &str) -> Result<()> {
        delete_emoticon_repair_request(self, emoji_id).await
    }

    pub async fn claim_repair_request(&self, emoji_id: &str) -> Result<TungstnEmojiRepairRequest> {
        claim_emoticon_repair_request(self, emoji_id).await
    }

    pub async fn mark_repair_request_error(
        &self,
        emoji_id: &str,
        error: String,
    ) -> Result<TungstnEmojiRepairRequest> {
        mark_emoticon_repair_request_error(self, emoji_id, error).await
    }

    pub async fn synthesize_missing_sidecars(&self) -> Result<usize> {
        synthesize_missing_emoticon_sidecars(self).await
    }

    pub async fn publish_repair_location(
        &self,
        emoji_id: &str,
        mxc_url: String,
        mirrors: Vec<String>,
    ) -> Result<()> {
        publish_repair_location(self, emoji_id, mxc_url, mirrors).await
    }

    pub async fn relink_metadata(&self, emoji_id: &str, new_image_key: &str) -> Result<()> {
        relink_emoticon_metadata(self, emoji_id, new_image_key).await
    }
}

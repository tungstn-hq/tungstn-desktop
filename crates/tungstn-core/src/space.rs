//! Space hierarchy management.

use std::time::Duration;

use matrix_sdk::room::Room as MatrixRoom;
use matrix_sdk::room_preview::RoomPreview;
use matrix_sdk::ruma::api::client::membership::joined_members;
use matrix_sdk::ruma::api::{FeatureFlag, MatrixVersion};
use matrix_sdk::ruma::events::room::{
    guest_access::GuestAccess, history_visibility::HistoryVisibility, join_rules::JoinRule,
};
use matrix_sdk::ruma::events::{StateEventType, space_order::SpaceOrderEventContent};
use matrix_sdk::ruma::{OwnedRoomAliasId, RoomOrAliasId, SpaceChildOrder};
use matrix_sdk::{RoomMemberships, RoomState};
use mime::Mime;
use serde_json::{Value, json};

use crate::client::ClientId;
use crate::error::{CoreError, Result};
use crate::models::permissions::Permissions;
use crate::room::aliases::{alt_aliases_with, alt_aliases_without};
use crate::room::members::permissions_from_power_levels;
use crate::room::state_event::raw_state_content;
use crate::room::{
    RoomDirectoryVisibility, RoomMembers, RoomMembership, room_directory_visibility_from_matrix,
    room_directory_visibility_raw_value, room_directory_visibility_to_matrix,
    room_upgrade_relation_from_matrix,
};
pub use tungstn_ipc_types::{
    SpaceGuestAccess, SpaceHistoryVisibility, SpaceJoinRule, SpaceSettingsState, SpaceSummary,
};

pub(crate) const SPACE_BANNER_EVENT_TYPE: &str = "page.codeberg.everypizza.room.banner";
const REMOTE_MEMBER_COUNT_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn local_joined_member_count(room: &MatrixRoom) -> (u64, bool) {
    let sdk_count = room.joined_members_count();
    let synced = room.are_members_synced();
    let store_count = room
        .client()
        .state_store()
        .get_user_ids(room.room_id(), RoomMemberships::JOIN)
        .await
        .map(|ids| ids.len() as u64)
        .unwrap_or(0);

    if synced && store_count > 0 {
        (store_count, true)
    } else {
        (sdk_count.max(store_count), false)
    }
}

pub(crate) async fn probe_remote_joined_member_count(room: &MatrixRoom) -> Option<u64> {
    if room.state() != RoomState::Joined {
        return None;
    }

    let client = room.client();
    let room_id = room.room_id().to_owned();
    let probe = async move {
        let room_or_alias: &RoomOrAliasId = (&*room_id).into();
        match RoomPreview::from_room_summary(&client, room_id.clone(), room_or_alias, Vec::new())
            .await
        {
            Ok(preview) => return Some(preview.num_joined_members),
            Err(error) => {
                tracing::debug!(
                    room_id = %room_id,
                    error = %error,
                    "Room summary probe failed for joined member count; falling back to joined_members"
                );
            }
        }

        match client
            .send(joined_members::v3::Request::new(room_id.clone()))
            .await
        {
            Ok(response) => Some(response.joined.len() as u64),
            Err(error) => {
                tracing::debug!(
                    room_id = %room_id,
                    error = %error,
                    "Fallback joined_members probe failed for joined member count"
                );
                None
            }
        }
    };

    tokio::time::timeout(REMOTE_MEMBER_COUNT_PROBE_TIMEOUT, probe)
        .await
        .ok()
        .flatten()
}

pub(crate) fn merge_cached_member_count(
    local_count: u64,
    synced: bool,
    sdk_count: u64,
    cached: Option<(u64, u64)>,
) -> u64 {
    if synced {
        local_count
    } else if let Some((cached_count, observed_sdk_count)) = cached
        && sdk_count == observed_sdk_count
    {
        cached_count.max(local_count)
    } else {
        local_count
    }
}

fn parse_space_alias(alias: &str) -> Result<OwnedRoomAliasId> {
    let trimmed = alias.trim();
    if trimmed.is_empty() {
        return Err(CoreError::msg("Space alias cannot be empty"));
    }

    Ok(trimmed.parse()?)
}

fn space_join_rule_from_matrix(rule: Option<JoinRule>) -> SpaceJoinRule {
    match rule {
        Some(JoinRule::Public) => SpaceJoinRule::Public,
        Some(JoinRule::Invite) => SpaceJoinRule::Invite,
        Some(JoinRule::Knock) => SpaceJoinRule::Knock,
        Some(JoinRule::Private) => SpaceJoinRule::Private,
        Some(JoinRule::Restricted(_)) => SpaceJoinRule::Restricted,
        Some(JoinRule::KnockRestricted(_)) => SpaceJoinRule::KnockRestricted,
        Some(JoinRule::_Custom(_)) => SpaceJoinRule::Custom,
        Some(_) => SpaceJoinRule::Custom,
        None => SpaceJoinRule::Invite,
    }
}

fn space_join_rule_to_matrix(rule: &SpaceJoinRule) -> Option<JoinRule> {
    match rule {
        SpaceJoinRule::Public => Some(JoinRule::Public),
        SpaceJoinRule::Invite => Some(JoinRule::Invite),
        SpaceJoinRule::Knock => Some(JoinRule::Knock),
        SpaceJoinRule::Private => Some(JoinRule::Private),
        SpaceJoinRule::Restricted | SpaceJoinRule::KnockRestricted | SpaceJoinRule::Custom => None,
    }
}

fn space_history_visibility_from_matrix(visibility: HistoryVisibility) -> SpaceHistoryVisibility {
    match visibility {
        HistoryVisibility::WorldReadable => SpaceHistoryVisibility::WorldReadable,
        HistoryVisibility::Shared => SpaceHistoryVisibility::Shared,
        HistoryVisibility::Invited => SpaceHistoryVisibility::Invited,
        HistoryVisibility::Joined => SpaceHistoryVisibility::Joined,
        HistoryVisibility::_Custom(_) => SpaceHistoryVisibility::Custom,
        _ => SpaceHistoryVisibility::Custom,
    }
}

fn space_history_visibility_to_matrix(
    visibility: &SpaceHistoryVisibility,
) -> Option<HistoryVisibility> {
    match visibility {
        SpaceHistoryVisibility::WorldReadable => Some(HistoryVisibility::WorldReadable),
        SpaceHistoryVisibility::Shared => Some(HistoryVisibility::Shared),
        SpaceHistoryVisibility::Invited => Some(HistoryVisibility::Invited),
        SpaceHistoryVisibility::Joined => Some(HistoryVisibility::Joined),
        SpaceHistoryVisibility::Custom => None,
    }
}

fn space_guest_access_from_matrix(access: GuestAccess) -> SpaceGuestAccess {
    match access {
        GuestAccess::CanJoin => SpaceGuestAccess::CanJoin,
        GuestAccess::Forbidden => SpaceGuestAccess::Forbidden,
        GuestAccess::_Custom(_) => SpaceGuestAccess::Custom,
        _ => SpaceGuestAccess::Custom,
    }
}

fn space_guest_access_as_matrix_str(access: &SpaceGuestAccess) -> Option<&'static str> {
    match access {
        SpaceGuestAccess::CanJoin => Some("can_join"),
        SpaceGuestAccess::Forbidden => Some("forbidden"),
        SpaceGuestAccess::Custom => None,
    }
}

pub(crate) fn compare_space_order(a: &SpaceSummary, b: &SpaceSummary) -> std::cmp::Ordering {
    match (&a.order, &b.order) {
        (Some(a_order), Some(b_order)) => a_order.cmp(b_order).then(a.space_id.cmp(&b.space_id)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.space_id.cmp(&b.space_id),
    }
}

/// Handle to a space for operations.
pub struct SpaceHandle {
    pub client_id: ClientId,
    inner: MatrixRoom,
}

impl SpaceHandle {
    pub fn from_matrix_room(client_id: &str, room: MatrixRoom) -> Self {
        Self {
            client_id: client_id.to_string(),
            inner: room,
        }
    }

    fn banner_url_from_content(content: &Value) -> Option<String> {
        content
            .get("url")
            .and_then(Value::as_str)
            .and_then(crate::media::validated_mxc)
            .map(str::to_owned)
    }

    async fn banner_url(&self) -> Option<String> {
        self.inner
            .get_state_event(StateEventType::from(SPACE_BANNER_EVENT_TYPE), "")
            .await
            .ok()
            .flatten()
            .and_then(raw_state_content)
            .and_then(|content| Self::banner_url_from_content(&content))
    }

    pub async fn permissions(&self) -> Permissions {
        let power_levels = self.inner.power_levels_or_default().await;
        permissions_from_power_levels(
            &power_levels,
            self.inner.own_user_id(),
            self.inner.encryption_state().is_encrypted(),
        )
    }

    pub fn room_members(&self) -> RoomMembers {
        RoomMembers::from_matrix_room(self.client_id.clone(), self.inner.clone())
    }

    async fn public_space_exploration_supported(&self) -> bool {
        match self.inner.client().supported_versions().await {
            Ok(supported) => {
                supported
                    .versions
                    .iter()
                    .any(|version| version.is_superset_of(MatrixVersion::V1_4))
                    || supported
                        .features
                        .contains(&FeatureFlag::from("org.matrix.msc3827.stable"))
            }
            Err(error) => {
                tracing::warn!(
                    space_id = %self.inner.room_id(),
                    error = %error,
                    "Failed to fetch homeserver versions for public space exploration support"
                );
                false
            }
        }
    }

    async fn directory_visibility_state(
        &self,
        public_space_exploration_supported: bool,
    ) -> (RoomDirectoryVisibility, Option<String>, bool) {
        if !public_space_exploration_supported {
            return (RoomDirectoryVisibility::Unsupported, None, false);
        }

        match self.inner.privacy_settings().get_room_visibility().await {
            Ok(visibility) => {
                let visibility = room_directory_visibility_from_matrix(visibility);
                (
                    visibility,
                    room_directory_visibility_raw_value(visibility).map(ToOwned::to_owned),
                    true,
                )
            }
            Err(error) => {
                tracing::warn!(
                    space_id = %self.inner.room_id(),
                    error = %error,
                    "Failed to fetch space directory visibility"
                );
                (RoomDirectoryVisibility::Unknown, None, false)
            }
        }
    }

    pub async fn settings_state(&self) -> SpaceSettingsState {
        let join_rule = self.inner.join_rule();
        let guest_access = self.inner.guest_access();
        let history_visibility = self.inner.history_visibility_or_default();
        let create_content = self.inner.create_content();
        let permissions = self.permissions().await;
        let public_space_exploration_supported = self.public_space_exploration_supported().await;
        let sdk_count = self.inner.joined_members_count();
        let (local_count, synced) = local_joined_member_count(&self.inner).await;
        let should_probe_member_count =
            self.inner.state() == RoomState::Joined && !synced && sdk_count <= 1;
        let (
            (directory_visibility, directory_visibility_raw, directory_visibility_supported),
            probed_count,
        ) = tokio::join!(
            self.directory_visibility_state(public_space_exploration_supported),
            async {
                if should_probe_member_count {
                    probe_remote_joined_member_count(&self.inner).await
                } else {
                    None
                }
            }
        );
        let member_count = probed_count.map_or(local_count, |count| count.max(local_count));

        SpaceSettingsState {
            can_change_directory_visibility: permissions.can_change_visibility
                && directory_visibility_supported,
            permissions,
            join_rule: space_join_rule_from_matrix(join_rule.clone()),
            join_rule_raw: join_rule.as_ref().map(|rule| rule.as_str().to_owned()),
            guest_access: space_guest_access_from_matrix(guest_access.clone()),
            guest_access_raw: guest_access.as_str().to_owned(),
            history_visibility: space_history_visibility_from_matrix(history_visibility.clone()),
            history_visibility_raw: history_visibility.as_str().to_owned(),
            canonical_alias: self.inner.canonical_alias().map(|alias| alias.to_string()),
            alt_aliases: self
                .inner
                .alt_aliases()
                .into_iter()
                .map(|alias| alias.to_string())
                .collect(),
            permalink: self
                .inner
                .matrix_to_permalink()
                .await
                .ok()
                .map(|uri| uri.to_string()),
            directory_visibility,
            directory_visibility_raw,
            directory_visibility_supported,
            room_version: create_content
                .as_ref()
                .map(|content| content.room_version.to_string()),
            room_type: create_content.as_ref().and_then(|content| {
                content
                    .room_type
                    .as_ref()
                    .map(|room_type| room_type.as_str().to_owned())
            }),
            upgrade: room_upgrade_relation_from_matrix(&self.inner),
            member_count,
        }
    }

    pub async fn set_avatar(&self, avatar: Option<(Vec<u8>, String)>) -> Result<()> {
        self.set_avatar_with_policy(avatar, crate::image_upload::ImageMetadataPolicy::Strip)
            .await
    }

    pub async fn set_avatar_with_policy(
        &self,
        avatar: Option<(Vec<u8>, String)>,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        match avatar {
            Some((data, mime_type)) => {
                let (data, mime_type) = crate::image_upload::prepare_required_image_with_policy(
                    data,
                    &mime_type,
                    metadata_policy,
                )
                .await?
                .into_parts();
                let mime: Mime = mime_type.parse()?;
                self.inner.upload_avatar(&mime, data, None).await?;
            }
            None => {
                self.inner.remove_avatar().await?;
            }
        }
        Ok(())
    }

    pub async fn set_banner(&self, banner: Option<(Vec<u8>, String)>) -> Result<()> {
        self.set_banner_with_policy(banner, crate::image_upload::ImageMetadataPolicy::Strip)
            .await
    }

    pub async fn set_banner_with_policy(
        &self,
        banner: Option<(Vec<u8>, String)>,
        metadata_policy: crate::image_upload::ImageMetadataPolicy,
    ) -> Result<()> {
        match banner {
            Some((data, mime_type)) => {
                let (data, mime_type) = crate::image_upload::prepare_required_image_with_policy(
                    data,
                    &mime_type,
                    metadata_policy,
                )
                .await?
                .into_parts();
                let mime: Mime = mime_type.parse()?;
                let response = self
                    .inner
                    .client()
                    .media()
                    .upload(&mime, data, None)
                    .await?;
                self.inner
                    .send_state_event_raw(
                        SPACE_BANNER_EVENT_TYPE,
                        "",
                        json!({ "url": response.content_uri.to_string() }),
                    )
                    .await?;
            }
            None => {
                self.inner
                    .send_state_event_raw(SPACE_BANNER_EVENT_TYPE, "", json!({}))
                    .await?;
            }
        }
        Ok(())
    }

    pub async fn set_join_rule(&self, join_rule: SpaceJoinRule) -> Result<()> {
        let matrix_rule = space_join_rule_to_matrix(&join_rule)
            .ok_or_else(|| CoreError::msg("This space join rule cannot be edited yet"))?;
        self.inner
            .privacy_settings()
            .update_join_rule(matrix_rule)
            .await?;
        Ok(())
    }

    pub async fn set_guest_access(&self, guest_access: SpaceGuestAccess) -> Result<()> {
        let value = space_guest_access_as_matrix_str(&guest_access)
            .ok_or_else(|| CoreError::msg("This guest access value cannot be edited yet"))?;
        self.inner
            .send_state_event_raw("m.room.guest_access", "", json!({ "guest_access": value }))
            .await?;
        Ok(())
    }

    pub async fn set_history_visibility(
        &self,
        history_visibility: SpaceHistoryVisibility,
    ) -> Result<()> {
        let matrix_visibility = space_history_visibility_to_matrix(&history_visibility)
            .ok_or_else(|| CoreError::msg("This history visibility value cannot be edited yet"))?;
        self.inner
            .privacy_settings()
            .update_room_history_visibility(matrix_visibility)
            .await?;
        Ok(())
    }

    pub async fn set_directory_visibility(
        &self,
        visibility: RoomDirectoryVisibility,
    ) -> Result<()> {
        if !self.public_space_exploration_supported().await {
            return Err(CoreError::msg(
                "This homeserver does not support public space discovery",
            ));
        }

        let permissions = self.permissions().await;
        if !permissions.can_change_visibility {
            return Err(CoreError::msg(
                "You do not have permission to change space directory visibility",
            ));
        }

        let visibility = room_directory_visibility_to_matrix(visibility)
            .ok_or_else(|| CoreError::msg("This space directory visibility cannot be set"))?;
        self.inner
            .privacy_settings()
            .update_room_visibility(visibility)
            .await?;
        Ok(())
    }

    pub async fn set_canonical_alias(&self, canonical_alias: Option<String>) -> Result<()> {
        let alias = canonical_alias
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::parse)
            .transpose()?;

        self.inner
            .privacy_settings()
            .update_canonical_alias(alias, self.inner.alt_aliases())
            .await?;
        Ok(())
    }

    pub async fn add_local_alias(&self, alias: String) -> Result<()> {
        let alias = parse_space_alias(&alias)?;
        let privacy_settings = self.inner.privacy_settings();
        let published = privacy_settings
            .publish_room_alias_in_room_directory(&alias)
            .await?;
        if !published {
            return Err(CoreError::msg("Space alias is already in use"));
        }

        privacy_settings
            .update_canonical_alias(
                self.inner.canonical_alias(),
                alt_aliases_with(alias, self.inner.alt_aliases()),
            )
            .await?;
        Ok(())
    }

    pub async fn remove_local_alias(&self, alias: String) -> Result<()> {
        let alias = parse_space_alias(&alias)?;
        let privacy_settings = self.inner.privacy_settings();
        let removed = privacy_settings
            .remove_room_alias_from_room_directory(&alias)
            .await?;
        if !removed {
            return Err(CoreError::msg("Space alias does not exist"));
        }

        let canonical_alias = self
            .inner
            .canonical_alias()
            .filter(|canonical_alias| canonical_alias.as_str() != alias.as_str());
        privacy_settings
            .update_canonical_alias(
                canonical_alias,
                alt_aliases_without(&alias, self.inner.alt_aliases()),
            )
            .await?;
        Ok(())
    }

    /// Set this root space's Matrix room account-data order.
    pub async fn set_order(&self, order: &str) -> Result<()> {
        let order = SpaceChildOrder::parse(order)
            .map_err(|err| CoreError::msg(format!("Invalid space order: {err}")))?;
        self.inner
            .set_account_data(SpaceOrderEventContent::new(order))
            .await?;
        Ok(())
    }

    /// Get a serializable summary.
    pub async fn summary(&self) -> SpaceSummary {
        let display_name = self
            .inner
            .display_name()
            .await
            .map(|n| n.to_string())
            .unwrap_or_else(|_| "Unknown Space".to_string());

        let banner_url = self.banner_url().await;
        let permalink = self
            .inner
            .matrix_to_permalink()
            .await
            .ok()
            .map(|uri| uri.to_string());
        let order = self
            .inner
            .account_data_static::<SpaceOrderEventContent>()
            .await
            .ok()
            .flatten()
            .and_then(|raw| raw.deserialize().ok())
            .map(|event| event.content.order.to_string());

        SpaceSummary {
            client_id: self.client_id.clone(),
            space_id: self.inner.room_id().to_string(),
            display_name,
            order,
            avatar_url: self
                .inner
                .avatar_url()
                .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
            banner_url,
            topic: self.inner.topic(),
            permalink,
            room_version: self
                .inner
                .version()
                .as_ref()
                .map(|version| version.to_string()),
            upgrade: room_upgrade_relation_from_matrix(&self.inner),
            membership: match self.inner.state() {
                matrix_sdk::RoomState::Joined => RoomMembership::Joined,
                matrix_sdk::RoomState::Invited => RoomMembership::Invited,
                matrix_sdk::RoomState::Knocked => RoomMembership::Knocked,
                matrix_sdk::RoomState::Left => RoomMembership::Left,
                matrix_sdk::RoomState::Banned => RoomMembership::Banned,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        RoomMemberships,
        ruma::{OwnedUserId, RoomVersionId, room_id},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::{SpaceHandle, local_joined_member_count, merge_cached_member_count};

    #[test]
    fn merge_cached_member_count_respects_sync_authority_and_sdk_invalidation() {
        // Synced store is exact live authority: overrides stale cache both up and down.
        assert_eq!(merge_cached_member_count(55, true, 1, Some((61, 1))), 55);
        assert_eq!(merge_cached_member_count(70, true, 1, Some((61, 1))), 70);

        // Unsynced with unchanged stale sdk_count uses cached count as a floor.
        assert_eq!(merge_cached_member_count(1, false, 1, Some((61, 1))), 61);
        assert_eq!(merge_cached_member_count(3, false, 1, Some((61, 1))), 61);
        assert_eq!(merge_cached_member_count(65, false, 1, Some((61, 1))), 65);

        // Once Sliding Sync updates sdk_count, cache invalidates automatically.
        assert_eq!(merge_cached_member_count(62, false, 62, Some((61, 1))), 62);
        assert_eq!(merge_cached_member_count(58, false, 58, Some((61, 1))), 58);

        // Without cache, returns local count directly.
        assert_eq!(merge_cached_member_count(1, false, 1, None), 1);
    }

    #[tokio::test]
    async fn settings_state_probes_room_summary_when_freshly_joined_count_is_stale() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user = client.user_id().expect("mock user");
        let events = EventFactory::new().sender(user);
        let space_id = room_id!("!fresh-space:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .set_joined_members_count(1)
                    .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
            )
            .await;

        let room = client.get_room(space_id).expect("synced space");
        assert!(!room.are_members_synced());
        assert_eq!(room.joined_members_count(), 1);

        let _summary_mock = Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": space_id,
                "num_joined_members": 61,
                "world_readable": false,
                "guest_can_join": false,
                "join_rule": "public",
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let _joined_members_mock = Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/.*/joined_members$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "joined": {} })))
            .expect(0)
            .mount_as_scoped(&server)
            .await;

        let handle = SpaceHandle::from_matrix_room("primary", room);
        let state = handle.settings_state().await;
        assert_eq!(state.member_count, 61);
    }

    #[tokio::test]
    async fn settings_state_falls_back_to_joined_members_when_room_summary_fails() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let user = client.user_id().expect("mock user");
        let events = EventFactory::new().sender(user);
        let space_id = room_id!("!fallback-space:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .set_joined_members_count(1)
                    .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
            )
            .await;

        let _summary_mock = Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
            ))
            .respond_with(ResponseTemplate::new(404))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let _joined_members_mock = Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/.*/joined_members$"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "joined": {
                    "@alice:example.org": {},
                    "@bob:example.org": {},
                    "@carol:example.org": {},
                    "@dave:example.org": {},
                }
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let room = client.get_room(space_id).expect("synced space");
        let handle = SpaceHandle::from_matrix_room("primary", room);
        let state = handle.settings_state().await;
        assert_eq!(state.member_count, 4);
    }

    #[tokio::test]
    async fn settings_state_uses_synced_sqlite_members_without_network_probe() {
        let server = MatrixMockServer::new().await;
        let store = tempfile::tempdir().expect("temp sqlite dir");
        let client = server
            .client_builder()
            .on_builder(|builder| builder.sqlite_store(store.path(), None))
            .build()
            .await;
        let user = client.user_id().expect("mock user");
        let events = EventFactory::new().sender(user);
        let space_id = room_id!("!synced-space:example.org");

        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(space_id)
                    .set_joined_members_count(1)
                    .add_state_event(events.create(user, RoomVersionId::V11).with_space_type()),
            )
            .await;

        let member_events = (0..7)
            .map(|idx| {
                let member_id =
                    OwnedUserId::try_from(format!("@member{idx}:example.org")).expect("user id");
                EventFactory::new()
                    .room(space_id)
                    .sender(&member_id)
                    .member(&member_id)
                    .into_raw()
            })
            .collect();

        let _members_mock = server
            .mock_get_members()
            .ok(member_events)
            .mock_once()
            .mount_as_scoped()
            .await;

        let room = client.get_room(space_id).expect("synced space");
        let members = room
            .members(RoomMemberships::JOIN)
            .await
            .expect("sync room members");
        assert_eq!(members.len(), 7);
        assert!(room.are_members_synced());
        assert_eq!(room.joined_members_count(), 1);
        assert_eq!(local_joined_member_count(&room).await, (7, true));

        let _summary_mock = Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/(v1/room_summary/|unstable/im\.nheko\.summary/rooms/)",
            ))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount_as_scoped(&server)
            .await;

        let _joined_members_mock = Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v3/rooms/.*/joined_members$"))
            .respond_with(ResponseTemplate::new(500))
            .expect(0)
            .mount_as_scoped(&server)
            .await;

        let handle = SpaceHandle::from_matrix_room("primary", room);
        let state = handle.settings_state().await;
        assert_eq!(state.member_count, 7);
    }
}

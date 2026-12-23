use std::{borrow::Cow, time::Duration};

use crate::error::{CoreError, Result};

use crate::client::{ClientManager, HomeserverCapabilitiesHandle, SpaceDirectoryHandle};
use crate::models::enums::{RoomType, RoomVisibility};
use crate::room::{
    CreateRoomRequest, KnockRequestSummary, RoomAccessPreview, RoomJoinRule, RoomKnockRequests,
    RoomMembers, RoomMembership,
};
use matrix_sdk::StateStoreExt;
use matrix_sdk::deserialized_responses::SyncOrStrippedState;
use matrix_sdk::ruma::{
    MatrixToUri, MatrixUri, OwnedEventId, OwnedRoomId, OwnedRoomOrAliasId, OwnedServerName, RoomId,
    api::{Metadata, OutgoingRequest, error::IntoHttpError, path_builder::PathBuilder},
    events::room::member::MembershipState,
    exports::http,
    matrix_uri::MatrixId,
};

mod convergence;
mod event_navigation;

use convergence::{emit_authoritative_room_after_action, emit_room_or_space_list_entry_removed};

struct ParsedRoomAddress {
    room_or_alias: OwnedRoomOrAliasId,
    event_id: Option<OwnedEventId>,
    via: Vec<OwnedServerName>,
}

type JoinRoomByIdOrAliasRequest =
    matrix_sdk::ruma::api::client::membership::join_room_by_id_or_alias::v3::Request;

#[derive(Clone, Debug)]
struct JoinRoomByIdOrAliasCompatRequest(JoinRoomByIdOrAliasRequest);

impl Metadata for JoinRoomByIdOrAliasCompatRequest {
    const METHOD: http::Method = <JoinRoomByIdOrAliasRequest as Metadata>::METHOD;
    const RATE_LIMITED: bool = <JoinRoomByIdOrAliasRequest as Metadata>::RATE_LIMITED;
    type Authentication = <JoinRoomByIdOrAliasRequest as Metadata>::Authentication;
    type PathBuilder = <JoinRoomByIdOrAliasRequest as Metadata>::PathBuilder;
    const PATH_BUILDER: Self::PathBuilder = <JoinRoomByIdOrAliasRequest as Metadata>::PATH_BUILDER;
}

impl OutgoingRequest for JoinRoomByIdOrAliasCompatRequest {
    type Body = <JoinRoomByIdOrAliasRequest as OutgoingRequest>::Body;
    type EndpointError = <JoinRoomByIdOrAliasRequest as OutgoingRequest>::EndpointError;
    type IncomingResponse = <JoinRoomByIdOrAliasRequest as OutgoingRequest>::IncomingResponse;

    fn try_into_http_request_inner(
        self,
        base_url: &str,
        _path_builder_input: <Self::PathBuilder as PathBuilder>::Input<'_>,
    ) -> std::result::Result<http::Request<Self::Body>, IntoHttpError> {
        use matrix_sdk::ruma::api::{MatrixVersion, SupportedVersions};

        let compat_versions = SupportedVersions {
            versions: [MatrixVersion::V1_1].into(),
            features: Default::default(),
        };
        <JoinRoomByIdOrAliasRequest as OutgoingRequest>::try_into_http_request_inner(
            self.0,
            base_url,
            Cow::Owned(compat_versions),
        )
    }
}

fn room_type_from_matrix_str(room_type: Option<&str>) -> RoomType {
    match room_type {
        Some("m.space") => RoomType::Space,
        Some("org.matrix.msc3417.call") => RoomType::VoipRoom,
        _ => RoomType::Default,
    }
}

fn membership_from_room_state(state: Option<matrix_sdk::RoomState>) -> RoomMembership {
    match state {
        Some(matrix_sdk::RoomState::Joined) => RoomMembership::Joined,
        Some(matrix_sdk::RoomState::Invited) => RoomMembership::Invited,
        Some(matrix_sdk::RoomState::Knocked) => RoomMembership::Knocked,
        Some(matrix_sdk::RoomState::Left) => RoomMembership::Left,
        Some(matrix_sdk::RoomState::Banned) => RoomMembership::Banned,
        None => RoomMembership::Unknown,
    }
}

fn join_rule_from_summary(
    join_rule: Option<&matrix_sdk::ruma::room::JoinRuleSummary>,
) -> RoomJoinRule {
    use matrix_sdk::ruma::room::JoinRuleSummary;

    match join_rule {
        Some(JoinRuleSummary::Public) => RoomJoinRule::Public,
        Some(JoinRuleSummary::Invite) => RoomJoinRule::Invite,
        Some(JoinRuleSummary::Knock) => RoomJoinRule::Knock,
        Some(JoinRuleSummary::Restricted(_)) => RoomJoinRule::Restricted,
        Some(JoinRuleSummary::KnockRestricted(_)) => RoomJoinRule::KnockRestricted,
        Some(JoinRuleSummary::Private) => RoomJoinRule::Private,
        Some(JoinRuleSummary::_Custom(_)) => RoomJoinRule::Custom,
        Some(_) => RoomJoinRule::Custom,
        None => RoomJoinRule::Unknown,
    }
}

fn allowed_room_ids_from_join_rule(
    join_rule: Option<&matrix_sdk::ruma::room::JoinRuleSummary>,
) -> Vec<String> {
    use matrix_sdk::ruma::room::JoinRuleSummary;

    match join_rule {
        Some(JoinRuleSummary::Restricted(summary))
        | Some(JoinRuleSummary::KnockRestricted(summary)) => summary
            .allowed_room_ids
            .iter()
            .map(ToString::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

fn can_join_restricted_room(client: &matrix_sdk::Client, allowed_room_ids: &[String]) -> bool {
    allowed_room_ids
        .iter()
        .filter_map(|room_id| room_id.parse::<matrix_sdk::ruma::OwnedRoomId>().ok())
        .any(|room_id| {
            client
                .get_room(&room_id)
                .is_some_and(|room| room.state() == matrix_sdk::RoomState::Joined)
        })
}

fn fallback_room_id_access_preview(
    client_id: &str,
    room_or_alias: &matrix_sdk::ruma::OwnedRoomOrAliasId,
    address: &str,
    membership: RoomMembership,
) -> Option<RoomAccessPreview> {
    let room_or_alias: &matrix_sdk::ruma::RoomOrAliasId = room_or_alias.as_ref();
    let room_id = <&matrix_sdk::ruma::RoomId>::try_from(room_or_alias).ok()?;

    Some(RoomAccessPreview {
        client_id: client_id.to_owned(),
        room_id: room_id.to_string(),
        address: address.to_string(),
        display_name: None,
        avatar_url: None,
        topic: None,
        room_type: RoomType::Default,
        is_direct: false,
        member_count: 0,
        membership,
        join_rule: RoomJoinRule::Unknown,
        join_rule_raw: None,
        allowed_room_ids: Vec::new(),
        can_join_restricted: false,
    })
}

fn effective_preview_room_state(
    preview_state: Option<matrix_sdk::RoomState>,
    local_state: Option<matrix_sdk::RoomState>,
) -> Option<matrix_sdk::RoomState> {
    preview_state.or(local_state)
}

fn effective_local_room_state(
    runtime: &super::ClientRuntime,
    client: &matrix_sdk::Client,
    room_id: &RoomId,
) -> Option<matrix_sdk::RoomState> {
    let state = client.get_room(room_id).map(|room| room.state())?;
    if state == matrix_sdk::RoomState::Knocked && runtime.is_knock_retracted(room_id) {
        Some(matrix_sdk::RoomState::Left)
    } else {
        if state != matrix_sdk::RoomState::Knocked {
            runtime.clear_knock_retracted(room_id);
        }
        Some(state)
    }
}

fn local_room_state_for_room_or_alias(
    runtime: &super::ClientRuntime,
    client: &matrix_sdk::Client,
    room_or_alias: &OwnedRoomOrAliasId,
) -> Option<matrix_sdk::RoomState> {
    let room_or_alias: &matrix_sdk::ruma::RoomOrAliasId = room_or_alias.as_ref();
    let room_id = <&RoomId>::try_from(room_or_alias).ok()?;
    effective_local_room_state(runtime, client, room_id)
}

fn parse_room_or_alias(address: &str) -> Result<OwnedRoomOrAliasId> {
    address
        .parse()
        .map_err(|_| anyhow::anyhow!("Invalid room address: {address}").into())
}

fn parse_room_address(address: &str) -> Result<ParsedRoomAddress> {
    let trimmed = address.trim();

    let from_uri = |id: &MatrixId, via: &[OwnedServerName]| {
        let (room_or_alias, event_id) = match id {
            MatrixId::Room(room) => (room.clone().into(), None),
            MatrixId::RoomAlias(alias) => (alias.clone().into(), None),
            MatrixId::Event(room, event) => (room.clone(), Some(event.clone())),
            MatrixId::User(_) => return Err(CoreError::msg("Expected a room or space address")),
            _ => return Err(CoreError::msg("Unsupported Matrix address")),
        };
        Ok(ParsedRoomAddress {
            room_or_alias,
            event_id,
            via: via.to_vec(),
        })
    };
    if let Ok(uri) = MatrixToUri::parse(trimmed) {
        return from_uri(uri.id(), uri.via());
    }
    if let Ok(uri) = MatrixUri::parse(trimmed) {
        return from_uri(uri.id(), uri.via());
    }

    let (room_or_alias, query) = trimmed
        .split_once('?')
        .map_or((trimmed, None), |(room_or_alias, query)| {
            (room_or_alias, Some(query))
        });
    let via = query
        .map(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .filter_map(|(key, value)| {
                    (key == "via")
                        .then(|| value.parse::<OwnedServerName>().ok())
                        .flatten()
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(ParsedRoomAddress {
        room_or_alias: parse_room_or_alias(room_or_alias)?,
        event_id: None,
        via,
    })
}

fn server_names_for_room_or_alias(
    room_or_alias: &OwnedRoomOrAliasId,
    explicit_via: &[OwnedServerName],
) -> Vec<OwnedServerName> {
    let mut server_names = explicit_via.to_vec();

    if let Some(server_name) = room_or_alias.server_name() {
        push_unique_server_name(&mut server_names, server_name.to_owned());
    }

    server_names
}

fn push_unique_server_name(server_names: &mut Vec<OwnedServerName>, server_name: OwnedServerName) {
    if !server_names.iter().any(|existing| existing == &server_name) {
        server_names.push(server_name);
    }
}

async fn cached_joined_member_server_names(
    client: &matrix_sdk::Client,
    room_id: &RoomId,
) -> Vec<OwnedServerName> {
    use matrix_sdk::ruma::events::room::member::RoomMemberEventContent;

    let Ok(events) = client
        .state_store()
        .get_state_events_static::<RoomMemberEventContent>(room_id)
        .await
    else {
        return Vec::new();
    };

    let mut server_names = Vec::new();
    for event in events.into_iter().filter_map(|raw| raw.deserialize().ok()) {
        let is_joined = match &event {
            SyncOrStrippedState::Sync(sync_event) => sync_event
                .as_original()
                .is_some_and(|event| event.content.membership == MembershipState::Join),
            SyncOrStrippedState::Stripped(stripped) => {
                stripped.content.membership == MembershipState::Join
            }
        };

        if is_joined {
            push_unique_server_name(
                &mut server_names,
                event.state_key().server_name().to_owned(),
            );
        }
    }

    server_names
}

fn invite_member_state_error(membership: &MembershipState, user_id: &str) -> Option<CoreError> {
    match membership {
        MembershipState::Join => Some(CoreError::UserAlreadyInRoom(user_id.to_owned())),
        MembershipState::Invite => Some(CoreError::UserAlreadyInvited(user_id.to_owned())),
        _ => None,
    }
}

fn should_retry_create_room_without_publishing(error: &CoreError) -> bool {
    matches!(
        error,
        CoreError::MatrixApi {
            kind,
            code: Some(code),
            msg,
        } if code == "403" && kind == "M_UNKNOWN" && msg == "Not allowed to publish room"
    )
}

const ADD_CREATED_ROOM_TO_SPACE_RETRY_DELAYS_MS: &[u64] = &[250, 750, 1_500];
const MAX_PREDECESSOR_ROUTING_SERVERS: usize = 8;

fn append_unique_server_names_capped(
    server_names: &mut Vec<OwnedServerName>,
    candidates: impl IntoIterator<Item = OwnedServerName>,
    max_added: usize,
) {
    let mut added = 0;
    for server_name in candidates {
        if added >= max_added {
            break;
        }
        if !server_names.iter().any(|existing| existing == &server_name) {
            server_names.push(server_name);
            added += 1;
        }
    }
}

async fn predecessor_routing_server_names(
    client: &matrix_sdk::Client,
    target_room_id: &RoomId,
) -> Vec<OwnedServerName> {
    use matrix_sdk::ruma::events::room::tombstone::RoomTombstoneEventContent;

    let mut candidates = Vec::new();
    for room in client.rooms() {
        if !room
            .successor_room()
            .is_some_and(|successor| successor.room_id == target_room_id)
        {
            continue;
        }

        if let Ok(Some(raw_tombstone)) = room
            .get_state_event_static::<RoomTombstoneEventContent>()
            .await
            && let Ok(tombstone) = raw_tombstone.deserialize()
        {
            push_unique_server_name(&mut candidates, tombstone.sender().server_name().to_owned());
        }

        if let Some(server_name) = room.room_id().server_name() {
            push_unique_server_name(&mut candidates, server_name.to_owned());
        }

        for server_name in cached_joined_member_server_names(client, room.room_id()).await {
            push_unique_server_name(&mut candidates, server_name);
            if candidates.len() >= MAX_PREDECESSOR_ROUTING_SERVERS {
                break;
            }
        }
    }

    let mut server_names = Vec::new();
    append_unique_server_names_capped(
        &mut server_names,
        candidates,
        MAX_PREDECESSOR_ROUTING_SERVERS,
    );
    server_names
}

async fn routed_server_names_for_room_or_alias(
    client: &matrix_sdk::Client,
    room_or_alias: &OwnedRoomOrAliasId,
    explicit_via: &[OwnedServerName],
) -> Vec<OwnedServerName> {
    let mut server_names = server_names_for_room_or_alias(room_or_alias, explicit_via);
    let room_or_alias_ref: &matrix_sdk::ruma::RoomOrAliasId = room_or_alias.as_ref();

    if let Ok(room_id) = <&RoomId>::try_from(room_or_alias_ref) {
        for server_name in cached_joined_member_server_names(client, room_id).await {
            push_unique_server_name(&mut server_names, server_name);
        }
        append_unique_server_names_capped(
            &mut server_names,
            predecessor_routing_server_names(client, room_id).await,
            MAX_PREDECESSOR_ROUTING_SERVERS,
        );
    }

    server_names
}

async fn current_knock_requests(
    room: &matrix_sdk::room::Room,
) -> Result<Vec<matrix_sdk::room::knock_requests::KnockRequest>> {
    use std::time::Duration;

    use futures_util::{StreamExt, pin_mut};

    let (stream, cleanup_handle) = room.subscribe_to_knock_requests().await?;
    pin_mut!(stream);
    let requests = tokio::time::timeout(Duration::from_secs(5), stream.next())
        .await
        .map_err(|_| anyhow::anyhow!("Timed out loading knock requests"))?
        .unwrap_or_default();
    cleanup_handle.abort();

    Ok(requests)
}

const DEFAULT_VOIP_CALL_MEMBER_POWER_LEVEL: i64 = 0;

fn voip_room_tombstone_power_level(default_room_version: Option<&str>) -> i64 {
    if default_room_version
        .and_then(|version| version.trim().parse::<u32>().ok())
        .is_some_and(|version| version >= 12)
    {
        150
    } else {
        100
    }
}

fn voip_room_power_level_content_override(
    visibility: RoomVisibility,
    default_room_version: Option<&str>,
    call_member_power_level: i64,
) -> Result<
    matrix_sdk::ruma::serde::Raw<
        matrix_sdk::ruma::api::client::room::create_room::RoomPowerLevelsContentOverride,
    >,
> {
    let invite = match visibility {
        RoomVisibility::Public => 50,
        RoomVisibility::Private | RoomVisibility::Restricted => 0,
    };
    let tombstone = voip_room_tombstone_power_level(default_room_version);

    // Omit "users" for Room v12 (MSC4289) privileged-creator compatibility, and include the
    // full standard "events" map because homeservers shallow-replace "events".
    Ok(serde_json::from_value(serde_json::json!({
        "users_default": 0,
        "events_default": 0,
        "state_default": 50,
        "invite": invite,
        "kick": 50,
        "ban": 50,
        "redact": 50,
        "notifications": {
            "room": 50,
        },
        "events": {
            "org.matrix.msc3401.call.member": call_member_power_level,
            "m.room.name": 50,
            "m.room.avatar": 50,
            "m.room.canonical_alias": 50,
            "m.room.power_levels": 100,
            "m.room.history_visibility": 100,
            "m.room.server_acl": 100,
            "m.room.encryption": 100,
            "m.room.tombstone": tombstone,
        },
    }))?)
}

impl ClientManager {
    /// Join a room or space by address (e.g. `#room:server` or `!roomId:server`).
    ///
    /// Uses the first available client session.
    pub async fn join_room_by_address(
        &self,
        client_id: Option<&str>,
        address: &str,
    ) -> Result<String> {
        let parsed = parse_room_address(address)?;
        let room_or_alias = parsed.room_or_alias;

        let runtime = self.resolve_runtime(client_id)?;
        let session = runtime.session();

        let server_names =
            routed_server_names_for_room_or_alias(&session.client, &room_or_alias, &parsed.via)
                .await;

        let room_id = match session
            .client
            .join_room_by_id_or_alias(room_or_alias.as_ref(), &server_names)
            .await
        {
            Ok(room) => room.room_id().to_owned(),
            Err(error) if !server_names.is_empty() => {
                tracing::warn!(
                    address,
                    error = %error,
                    "Routed room join failed; retrying with compatibility routing parameters"
                );

                let mut request = JoinRoomByIdOrAliasRequest::new(room_or_alias);
                request.via = server_names;
                let response = session
                    .client
                    .send(JoinRoomByIdOrAliasCompatRequest(request))
                    .await?;
                response.room_id
            }
            Err(error) => return Err(error.into()),
        };

        runtime.clear_knock_retracted(&room_id);

        emit_authoritative_room_after_action(
            &self.events,
            &session.id,
            &session.client,
            &room_id,
            "join room",
        )
        .await;

        Ok(room_id.to_string())
    }

    pub async fn invite_user(&self, client_id: &str, room_id: &str, user_id: &str) -> Result<()> {
        use matrix_sdk::ruma::{OwnedRoomId, OwnedUserId};

        let session = self.resolve_session(Some(client_id))?;
        let parsed_room_id: OwnedRoomId = room_id
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid room ID: {room_id}"))?;
        let parsed_user_id: OwnedUserId = user_id
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid Matrix user ID: {user_id}"))?;
        let room = session
            .client
            .get_room(&parsed_room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;

        if let Some(member) = room.get_member(&parsed_user_id).await?
            && let Some(error) = invite_member_state_error(member.membership(), user_id)
        {
            return Err(error);
        }

        room.invite_user_by_id(&parsed_user_id).await?;
        Ok(())
    }

    pub async fn leave_room(&self, client_id: &str, room_id: &str) -> Result<()> {
        let session = self.resolve_session(Some(client_id))?;
        let parsed_room_id: OwnedRoomId = room_id
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid room ID: {room_id}"))?;
        let room = session
            .client
            .get_room(&parsed_room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;
        let was_space = room.is_space();
        let room_id = room.room_id().to_string();

        room.leave().await?;

        emit_room_or_space_list_entry_removed(&self.events, &session.id, room_id, was_space);

        Ok(())
    }

    pub async fn accept_invite(&self, client_id: &str, room_id: &str) -> Result<()> {
        use matrix_sdk::ruma::OwnedRoomId;

        let session = self.resolve_session(Some(client_id))?;
        let parsed_room_id: OwnedRoomId = room_id
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid room ID: {room_id}"))?;
        let room = session
            .client
            .get_room(&parsed_room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;

        let invite_was_direct = room.is_direct().await.unwrap_or(false);

        room.join().await?;

        if invite_was_direct && let Err(error) = room.set_is_direct(true).await {
            tracing::warn!(
                %room_id,
                "Failed to update m.direct after accepting DM invite: {error:#}"
            );
        }

        emit_authoritative_room_after_action(
            &self.events,
            &session.id,
            &session.client,
            &parsed_room_id,
            "accept invite",
        )
        .await;

        Ok(())
    }

    pub async fn decline_invite(
        &self,
        client_id: &str,
        room_id: &str,
        block_sender: bool,
    ) -> Result<()> {
        use matrix_sdk::ruma::OwnedRoomId;

        let session = self.resolve_session(Some(client_id))?;
        let parsed_room_id: OwnedRoomId = room_id
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid room ID: {room_id}"))?;
        let room = session
            .client
            .get_room(&parsed_room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;
        let was_space = room.is_space();
        let room_id = room.room_id().to_string();

        let inviter = if block_sender {
            let own = room.own_user_id().to_owned();
            room.get_member(&own)
                .await
                .ok()
                .flatten()
                .map(|member| member.event().sender().to_owned())
        } else {
            None
        };

        room.leave().await?;

        emit_room_or_space_list_entry_removed(
            &self.events,
            &session.id,
            room_id.clone(),
            was_space,
        );

        if let Some(sender) = inviter
            && let Err(error) = session.client.account().ignore_user(&sender).await
        {
            tracing::warn!(
                %room_id,
                %sender,
                "Failed to ignore user after declining invite: {error:#}"
            );
        }

        Ok(())
    }

    /// Preview access information for a room before joining or knocking.
    pub async fn preview_room_by_address(
        &self,
        client_id: Option<&str>,
        address: &str,
    ) -> Result<RoomAccessPreview> {
        let parsed = parse_room_address(address)?;
        let room_or_alias = parsed.room_or_alias;
        let runtime = self.resolve_runtime(client_id)?;
        let session = runtime.session();
        let server_names =
            routed_server_names_for_room_or_alias(&session.client, &room_or_alias, &parsed.via)
                .await;
        let preview = match session
            .client
            .get_room_preview(room_or_alias.as_ref(), server_names)
            .await
        {
            Ok(preview) => preview,
            Err(matrix_sdk::Error::InsufficientData) => {
                let local_membership = membership_from_room_state(
                    local_room_state_for_room_or_alias(&runtime, &session.client, &room_or_alias),
                );
                if let Some(preview) = fallback_room_id_access_preview(
                    &session.id,
                    &room_or_alias,
                    address,
                    local_membership,
                ) {
                    tracing::warn!(
                        address,
                        "Falling back to minimal room access preview after Matrix preview returned insufficient data"
                    );
                    return Ok(preview);
                }

                return Err(matrix_sdk::Error::InsufficientData.into());
            }
            Err(error) => return Err(error.into()),
        };

        let join_rule = preview.join_rule.clone();
        let allowed_room_ids = allowed_room_ids_from_join_rule(join_rule.as_ref());
        let can_join_restricted = can_join_restricted_room(&session.client, &allowed_room_ids);
        let local_state = effective_local_room_state(&runtime, &session.client, &preview.room_id);
        let preview_state = if preview.state == Some(matrix_sdk::RoomState::Knocked)
            && runtime.is_knock_retracted(&preview.room_id)
        {
            Some(matrix_sdk::RoomState::Left)
        } else {
            preview.state
        };

        Ok(RoomAccessPreview {
            client_id: session.id.clone(),
            room_id: preview.room_id.to_string(),
            address: address.to_string(),
            display_name: preview
                .name
                .or_else(|| preview.canonical_alias.as_ref().map(ToString::to_string)),
            avatar_url: preview
                .avatar_url
                .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
            topic: preview.topic,
            room_type: room_type_from_matrix_str(
                preview
                    .room_type
                    .as_ref()
                    .map(|room_type| room_type.as_str()),
            ),
            is_direct: preview.is_direct.unwrap_or(false),
            member_count: preview.num_joined_members,
            membership: membership_from_room_state(effective_preview_room_state(
                preview_state,
                local_state,
            )),
            join_rule: join_rule_from_summary(join_rule.as_ref()),
            join_rule_raw: join_rule.as_ref().map(|rule| rule.as_str().to_owned()),
            allowed_room_ids,
            can_join_restricted,
        })
    }

    /// Knock on a room by address, requesting an invite from room moderators.
    pub async fn knock_room_by_address(
        &self,
        client_id: Option<&str>,
        address: &str,
        reason: Option<&str>,
    ) -> Result<String> {
        let parsed = parse_room_address(address)?;
        let room_or_alias = parsed.room_or_alias;
        let runtime = self.resolve_runtime(client_id)?;
        let session = runtime.session();
        let server_names =
            routed_server_names_for_room_or_alias(&session.client, &room_or_alias, &parsed.via)
                .await;
        let room = session
            .client
            .knock(
                room_or_alias,
                reason
                    .map(str::trim)
                    .filter(|reason| !reason.is_empty())
                    .map(ToOwned::to_owned),
                server_names,
            )
            .await?;

        let room_id = room.room_id().to_owned();
        runtime.clear_knock_retracted(&room_id);

        emit_authoritative_room_after_action(
            &self.events,
            &session.id,
            &session.client,
            &room_id,
            "knock room",
        )
        .await;

        Ok(room_id.to_string())
    }

    /// Retract the current user's knock request without leaving predecessor rooms.
    pub async fn cancel_knock_request(&self, client_id: &str, room_id: &str) -> Result<()> {
        use matrix_sdk::ruma::api::{client::membership::leave_room, error::ErrorKind};

        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();
        let room_id: matrix_sdk::ruma::OwnedRoomId = room_id.parse()?;
        let room = session
            .client
            .get_room(&room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;
        if room.state() != matrix_sdk::RoomState::Knocked || runtime.is_knock_retracted(&room_id) {
            return Err(
                anyhow::anyhow!("Room does not have an active knock request: {room_id}").into(),
            );
        }
        let was_space = room.is_space();

        if room.predecessor_room().is_none() {
            room.leave().await?;
        } else {
            // Subscribe before sending /leave so a sync delivering the leave while
            // the HTTP call is in flight still clears the retraction entry.
            let room_updates = session.client.subscribe_to_room_updates(&room_id);
            // Send /leave only for the knocked room itself; `Room::leave()` walks
            // `m.room.create.predecessor` and would also leave the joined old room.
            let request = leave_room::v3::Request::new(room_id.clone());
            if let Err(error) = session.client.send(request).await
                && !matches!(error.client_api_error_kind(), Some(ErrorKind::Forbidden))
            {
                return Err(error.into());
            }
            if room.state() == matrix_sdk::RoomState::Knocked {
                runtime.mark_knock_retracted(room_id.clone(), room_updates);
            }
        }

        emit_room_or_space_list_entry_removed(
            &self.events,
            &session.id,
            room_id.to_string(),
            was_space,
        );

        Ok(())
    }

    pub async fn get_room_knock_requests(
        &self,
        client_id: &str,
        room_id: &str,
    ) -> Result<RoomKnockRequests> {
        let session = self.resolve_session(Some(client_id))?;
        let room_id: matrix_sdk::ruma::OwnedRoomId = room_id.parse()?;
        let room = session
            .client
            .get_room(&room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;

        let permissions = RoomMembers::from_matrix_room(session.id.clone(), room.clone())
            .permissions()
            .await;
        let mut requests: Vec<_> = current_knock_requests(&room)
            .await?
            .into_iter()
            .map(|request| KnockRequestSummary {
                event_id: request.event_id.to_string(),
                user_id: request.member_info.user_id.to_string(),
                display_name: request.member_info.display_name,
                avatar_url: request
                    .member_info
                    .avatar_url
                    .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
                reason: request.member_info.reason,
                timestamp: request.timestamp.map(u64::from),
                is_seen: request.is_seen,
            })
            .collect();
        requests.sort_by_key(|request| std::cmp::Reverse(request.timestamp.unwrap_or(0)));

        Ok(RoomKnockRequests {
            requests,
            can_accept: permissions.can_invite,
            can_decline: permissions.can_kick,
            can_ban: permissions.can_ban,
        })
    }

    async fn find_knock_request(
        &self,
        client_id: &str,
        room_id: &str,
        user_id: &str,
    ) -> Result<matrix_sdk::room::knock_requests::KnockRequest> {
        let session = self.resolve_session(Some(client_id))?;
        let room_id: matrix_sdk::ruma::OwnedRoomId = room_id.parse()?;
        let user_id: matrix_sdk::ruma::OwnedUserId = user_id.parse()?;
        let room = session
            .client
            .get_room(&room_id)
            .ok_or_else(|| anyhow::anyhow!("Room not found: {room_id}"))?;

        current_knock_requests(&room)
            .await?
            .into_iter()
            .find(|request| request.member_info.user_id == user_id)
            .ok_or_else(|| anyhow::anyhow!("Knock request not found: {user_id}").into())
    }

    pub async fn accept_knock_request(
        &self,
        client_id: &str,
        room_id: &str,
        user_id: &str,
    ) -> Result<()> {
        self.find_knock_request(client_id, room_id, user_id)
            .await?
            .accept()
            .await?;
        Ok(())
    }

    pub async fn decline_knock_request(
        &self,
        client_id: &str,
        room_id: &str,
        user_id: &str,
        reason: Option<&str>,
    ) -> Result<()> {
        self.find_knock_request(client_id, room_id, user_id)
            .await?
            .decline(reason)
            .await?;
        Ok(())
    }

    pub async fn ban_knock_request(
        &self,
        client_id: &str,
        room_id: &str,
        user_id: &str,
        reason: Option<&str>,
    ) -> Result<()> {
        self.find_knock_request(client_id, room_id, user_id)
            .await?
            .decline_and_ban(reason)
            .await?;
        Ok(())
    }

    pub async fn mark_knock_request_seen(
        &self,
        client_id: &str,
        room_id: &str,
        user_id: &str,
    ) -> Result<()> {
        self.find_knock_request(client_id, room_id, user_id)
            .await?
            .mark_as_seen()
            .await?;
        Ok(())
    }

    /// Create (or reuse) a direct message room with the given Matrix user.
    ///
    /// Delegates to `client.get_dm_room` / `client.create_dm` from matrix-sdk,
    /// which handles E2EE initial state and the `is_direct` flag automatically.
    pub async fn create_direct_message(&self, client_id: &str, user_id: &str) -> Result<String> {
        use matrix_sdk::ruma::OwnedUserId;

        let session = self.resolve_session(Some(client_id))?;

        let target: OwnedUserId = user_id
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid Matrix user ID: {user_id}"))?;

        // Reuse an existing DM room if the SDK already knows about one.
        let room = if let Some(existing) = session.client.get_dm_room(&target) {
            existing
        } else {
            session.client.create_dm(&target).await?
        };

        let room_id = room.room_id().to_owned();

        emit_authoritative_room_after_action(
            &self.events,
            &session.id,
            &session.client,
            &room_id,
            "create direct room",
        )
        .await;

        Ok(room_id.to_string())
    }

    pub async fn create_room_entry(
        &self,
        client_id: &str,
        request: CreateRoomRequest,
    ) -> Result<String> {
        use matrix_sdk::ruma::{
            api::client::room::{
                Visibility as MatrixVisibility,
                create_room::v3::{
                    CreationContent, Request as MatrixCreateRoomRequest, RoomPreset,
                },
            },
            events::{
                InitialStateEvent,
                room::{
                    encryption::RoomEncryptionEventContent,
                    join_rules::{AllowRule, RoomJoinRulesEventContent},
                },
            },
            serde::Raw,
        };
        use serde_json::json;

        let runtime = self.resolve_runtime(Some(client_id))?;
        let session = runtime.session();

        let mut create_request = MatrixCreateRoomRequest::new();
        create_request.name = Some(request.name.trim().to_owned());
        create_request.topic = request
            .topic
            .as_ref()
            .map(|topic| topic.trim().to_owned())
            .filter(|topic| !topic.is_empty());
        create_request.room_alias_name = request
            .room_alias_name
            .as_ref()
            .map(|alias| alias.trim().to_owned())
            .filter(|alias| !alias.is_empty());
        create_request.visibility = match request.visibility {
            RoomVisibility::Public => MatrixVisibility::Public,
            RoomVisibility::Private | RoomVisibility::Restricted => MatrixVisibility::Private,
        };
        create_request.preset = Some(match request.visibility {
            RoomVisibility::Public => RoomPreset::PublicChat,
            RoomVisibility::Private | RoomVisibility::Restricted => RoomPreset::PrivateChat,
        });

        match request.room_type {
            RoomType::Space => {
                let creation_content: CreationContent =
                    serde_json::from_value(json!({ "type": "m.space" }))?;
                create_request.creation_content = Some(Raw::new(&creation_content)?);
            }
            RoomType::VoipRoom => {
                let creation_content: CreationContent =
                    serde_json::from_value(json!({ "type": "org.matrix.msc3417.call" }))?;
                create_request.creation_content = Some(Raw::new(&creation_content)?);

                let default_room_version = match HomeserverCapabilitiesHandle::new(session.clone())
                    .room_versions()
                    .await
                {
                    Ok(capabilities) => Some(capabilities.default_version),
                    Err(error) => {
                        tracing::warn!(
                            client_id = %session.id,
                            %error,
                            "Failed to fetch homeserver room versions before voice room creation; falling back to default tombstone power level"
                        );
                        None
                    }
                };
                create_request.power_level_content_override =
                    Some(voip_room_power_level_content_override(
                        request.visibility,
                        default_room_version.as_deref(),
                        DEFAULT_VOIP_CALL_MEMBER_POWER_LEVEL,
                    )?);
            }
            RoomType::Default | RoomType::PhotoAlbum | RoomType::Calendar => {}
        }

        if request.enable_e2ee && request.room_type != RoomType::Space {
            create_request.initial_state.push(
                InitialStateEvent::with_empty_state_key(
                    RoomEncryptionEventContent::with_recommended_defaults(),
                )
                .to_raw_any(),
            );
        }

        if request.visibility == RoomVisibility::Restricted {
            let parent_space_id = request
                .parent_space_id
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("Restricted rooms require a parent space"))?;
            let parent_space_id = parent_space_id.parse()?;
            create_request.initial_state.push(
                InitialStateEvent::with_empty_state_key(RoomJoinRulesEventContent::restricted(
                    vec![AllowRule::room_membership(parent_space_id)],
                ))
                .to_raw_any(),
            );
        }

        let created_room = match session.client.create_room(create_request.clone()).await {
            Ok(room) => room,
            Err(error) => {
                let error = CoreError::from(error);
                if request.visibility == RoomVisibility::Public
                    && should_retry_create_room_without_publishing(&error)
                {
                    tracing::warn!(
                        client_id = %session.id,
                        "Homeserver rejected public room publishing; retrying room creation without directory publishing"
                    );
                    create_request.visibility = MatrixVisibility::Private;
                    session.client.create_room(create_request).await?
                } else {
                    return Err(error);
                }
            }
        };
        let room_id = created_room.room_id().to_owned();

        emit_authoritative_room_after_action(
            &self.events,
            &session.id,
            &session.client,
            &room_id,
            "create room",
        )
        .await;

        if let Some(parent_space_id) = request.parent_space_id.as_deref()
            && let Err(error) =
                SpaceDirectoryHandle::new(runtime, self.session_transitions.lock_for(client_id))
                    .add_created_room_to_parent_space(parent_space_id, room_id.as_str())
                    .await
        {
            tracing::warn!(%error, "Failed to link the newly created room to its parent space");
            return Err(CoreError::RoomCreatedWithoutParent);
        }

        Ok(room_id.to_string())
    }
}

impl SpaceDirectoryHandle {
    async fn add_created_room_to_parent_space(
        &self,
        parent_space_id: &str,
        room_id: &str,
    ) -> Result<()> {
        let mut last_error = None;

        for (attempt, delay_ms) in std::iter::once(0)
            .chain(ADD_CREATED_ROOM_TO_SPACE_RETRY_DELAYS_MS.iter().copied())
            .enumerate()
        {
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }

            match self.add_space_child(parent_space_id, room_id).await {
                Ok(()) => {
                    if attempt > 0 {
                        tracing::info!(
                            client_id = self.client_id(),
                            parent_space_id,
                            room_id,
                            attempt,
                            "Added newly created room to parent space after retry"
                        );
                    }
                    return Ok(());
                }
                Err(error) => {
                    tracing::warn!(
                        client_id = self.client_id(),
                        parent_space_id,
                        room_id,
                        attempt,
                        error = %error,
                        "Failed to add newly created room to parent space"
                    );
                    last_error = Some(error);
                }
            }
        }

        Err(last_error.unwrap_or_else(|| CoreError::msg("Failed to add room to parent space")))
    }

    pub async fn add_space_child(&self, parent_space_id: &str, child_id: &str) -> Result<()> {
        use matrix_sdk::ruma::OwnedRoomId;

        let parent_space_id: OwnedRoomId = parent_space_id.parse()?;
        let child_id: OwnedRoomId = child_id.parse()?;
        self.space_service()
            .await?
            .add_child_to_space(child_id, parent_space_id)
            .await
            .map_err(|error| {
                anyhow::anyhow!("Failed to add child to space through SpaceService: {error}")
            })?;

        Ok(())
    }

    pub async fn remove_space_child(&self, parent_space_id: &str, child_id: &str) -> Result<()> {
        use matrix_sdk::ruma::OwnedRoomId;

        let parent_space_id: OwnedRoomId = parent_space_id.parse()?;
        let child_id: OwnedRoomId = child_id.parse()?;
        self.space_service()
            .await?
            .remove_child_from_space(child_id, parent_space_id)
            .await
            .map_err(|error| {
                anyhow::anyhow!("Failed to remove child from space through SpaceService: {error}")
            })?;

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{
        api::{MatrixVersion, OutgoingRequestExt, SupportedVersions, auth_scheme::SendAccessToken},
        events::room::member::MembershipState,
        owned_room_id, owned_server_name,
        room::JoinRuleSummary,
    };

    use super::{
        DEFAULT_VOIP_CALL_MEMBER_POWER_LEVEL, JoinRoomByIdOrAliasCompatRequest,
        JoinRoomByIdOrAliasRequest, allowed_room_ids_from_join_rule,
        append_unique_server_names_capped, effective_preview_room_state,
        fallback_room_id_access_preview, invite_member_state_error, join_rule_from_summary,
        membership_from_room_state, parse_room_address, parse_room_or_alias,
        room_type_from_matrix_str, server_names_for_room_or_alias,
        should_retry_create_room_without_publishing, voip_room_power_level_content_override,
    };
    use crate::error::CoreError;
    use crate::models::enums::{RoomType, RoomVisibility};
    use crate::room::{CreateRoomRequest, RoomJoinRule, RoomMembership};

    #[test]
    fn membership_from_room_state_maps_knocked_and_unknown() {
        assert_eq!(
            membership_from_room_state(Some(matrix_sdk::RoomState::Knocked)),
            RoomMembership::Knocked
        );
        assert_eq!(membership_from_room_state(None), RoomMembership::Unknown);
    }

    #[test]
    fn join_rule_from_summary_maps_knock_rules() {
        assert_eq!(
            join_rule_from_summary(Some(&JoinRuleSummary::Knock)),
            RoomJoinRule::Knock
        );
        assert_eq!(
            join_rule_from_summary(Some(&JoinRuleSummary::KnockRestricted(Default::default()))),
            RoomJoinRule::KnockRestricted
        );
    }

    #[test]
    fn invite_member_state_error_maps_existing_memberships() {
        assert!(matches!(
            invite_member_state_error(&MembershipState::Join, "@alice:example.org"),
            Some(CoreError::UserAlreadyInRoom(user_id)) if user_id == "@alice:example.org"
        ));
        assert!(matches!(
            invite_member_state_error(&MembershipState::Invite, "@alice:example.org"),
            Some(CoreError::UserAlreadyInvited(user_id)) if user_id == "@alice:example.org"
        ));
        assert!(invite_member_state_error(&MembershipState::Leave, "@alice:example.org").is_none());
    }

    #[test]
    fn should_retry_create_room_without_publishing_matches_synapse_policy_error() {
        assert!(should_retry_create_room_without_publishing(
            &CoreError::MatrixApi {
                kind: "M_UNKNOWN".to_owned(),
                code: Some("403".to_owned()),
                msg: "Not allowed to publish room".to_owned(),
            },
        ));
        assert!(!should_retry_create_room_without_publishing(
            &CoreError::MatrixApi {
                kind: "M_FORBIDDEN".to_owned(),
                code: Some("403".to_owned()),
                msg: "Forbidden".to_owned(),
            },
        ));
    }

    #[test]
    fn allowed_room_ids_from_join_rule_extracts_restricted_rooms() {
        let allowed = allowed_room_ids_from_join_rule(Some(&JoinRuleSummary::KnockRestricted(
            matrix_sdk::ruma::room::RestrictedSummary::new(vec![owned_room_id!(
                "!space:example.com"
            )]),
        )));

        assert_eq!(allowed, vec!["!space:example.com"]);
    }

    #[test]
    fn room_type_from_matrix_str_maps_spaces_and_voice_rooms() {
        assert_eq!(room_type_from_matrix_str(Some("m.space")), RoomType::Space);
        assert_eq!(
            room_type_from_matrix_str(Some("org.matrix.msc3417.call")),
            RoomType::VoipRoom
        );
        assert_eq!(room_type_from_matrix_str(None), RoomType::Default);
    }

    #[test]
    fn fallback_room_id_access_preview_accepts_room_ids_only() {
        let room_id = "!space:example.com";
        let room_or_alias = parse_room_or_alias(room_id).expect("valid room id");
        let preview = fallback_room_id_access_preview(
            "alice@example.com",
            &room_or_alias,
            room_id,
            RoomMembership::Unknown,
        )
        .expect("room ids can be previewed minimally");

        assert_eq!(preview.client_id, "alice@example.com");
        assert_eq!(preview.room_id, room_id);
        assert_eq!(preview.address, room_id);
        assert_eq!(preview.join_rule, RoomJoinRule::Unknown);
        assert_eq!(preview.membership, RoomMembership::Unknown);
        assert_eq!(preview.room_type, RoomType::Default);

        let knocked_preview = fallback_room_id_access_preview(
            "alice@example.com",
            &room_or_alias,
            room_id,
            RoomMembership::Knocked,
        )
        .expect("knocked room ids keep local membership");
        assert_eq!(knocked_preview.membership, RoomMembership::Knocked);

        let alias = parse_room_or_alias("#space:example.com").expect("valid alias");
        assert!(
            fallback_room_id_access_preview(
                "alice@example.com",
                &alias,
                "#space:example.com",
                RoomMembership::Unknown,
            )
            .is_none()
        );
    }

    #[test]
    fn effective_preview_room_state_prefers_remote_and_falls_back_to_local() {
        assert_eq!(
            effective_preview_room_state(
                Some(matrix_sdk::RoomState::Left),
                Some(matrix_sdk::RoomState::Knocked),
            ),
            Some(matrix_sdk::RoomState::Left)
        );
        assert_eq!(
            effective_preview_room_state(None, Some(matrix_sdk::RoomState::Knocked)),
            Some(matrix_sdk::RoomState::Knocked)
        );
        assert_eq!(effective_preview_room_state(None, None), None);
    }

    #[test]
    fn append_unique_server_names_capped_deduplicates_and_caps_additions() {
        let mut servers = vec![owned_server_name!("origin.example")];
        append_unique_server_names_capped(
            &mut servers,
            vec![
                owned_server_name!("origin.example"),
                owned_server_name!("tombstone.example"),
                owned_server_name!("member-1.example"),
                owned_server_name!("tombstone.example"),
                owned_server_name!("member-2.example"),
            ],
            2,
        );

        assert_eq!(
            servers,
            vec![
                owned_server_name!("origin.example"),
                owned_server_name!("tombstone.example"),
                owned_server_name!("member-1.example"),
            ]
        );
    }

    #[test]
    fn parse_room_address_extracts_via_from_query_and_matrix_to_links() {
        let raw = parse_room_address("!space:origin.example?via=resident.example&via=alt.example")
            .expect("valid routed room id");
        assert_eq!(raw.room_or_alias.to_string(), "!space:origin.example");
        assert_eq!(
            raw.via,
            vec![
                owned_server_name!("resident.example"),
                owned_server_name!("alt.example")
            ]
        );

        let matrix_to =
            parse_room_address("https://matrix.to/#/!space:origin.example?via=resident.example")
                .expect("valid matrix.to room link");
        assert_eq!(matrix_to.room_or_alias.to_string(), "!space:origin.example");
        assert_eq!(matrix_to.via, vec![owned_server_name!("resident.example")]);
    }

    #[test]
    fn parse_routed_matrix_uri_for_an_old_event() {
        let target = parse_room_address(
            "matrix:roomid/room:example.org/e/old?via=first.example&via=second.example",
        )
        .expect("a Matrix event URI is a room navigation target");
        assert_eq!(target.room_or_alias.as_str(), "!room:example.org");
        assert_eq!(
            target
                .event_id
                .expect("event part of the Matrix URI")
                .as_str(),
            "$old"
        );
        assert_eq!(
            target.via,
            [
                owned_server_name!("first.example"),
                owned_server_name!("second.example")
            ]
        );
    }

    #[test]
    fn matrix_to_event_retains_the_alias_event_and_routing_order() {
        let parsed = parse_room_address(
            "https://matrix.to/#/%23alias%3Aexample.org/%24old?via=one.test&via=two.test",
        )
        .expect("valid routed matrix.to event alias");
        assert_eq!(parsed.room_or_alias.as_str(), "#alias:example.org");
        assert_eq!(
            parsed
                .event_id
                .expect("event part of matrix.to link")
                .as_str(),
            "$old"
        );
        assert_eq!(
            parsed.via,
            [
                owned_server_name!("one.test"),
                owned_server_name!("two.test")
            ]
        );
    }

    #[test]
    fn server_names_for_room_or_alias_preserves_explicit_via_first() {
        let parsed = parse_room_address("!space:origin.example?via=resident.example")
            .expect("valid routed room id");
        let via = server_names_for_room_or_alias(&parsed.room_or_alias, &parsed.via);

        assert_eq!(
            via,
            vec![
                owned_server_name!("resident.example"),
                owned_server_name!("origin.example")
            ]
        );
    }

    #[test]
    fn compat_join_request_sends_via_and_server_name() {
        let mut request =
            JoinRoomByIdOrAliasRequest::new(owned_room_id!("!room:origin.example").into());
        request.via = vec![owned_server_name!("resident.example")];
        let supported = SupportedVersions {
            versions: [MatrixVersion::V1_13].into(),
            features: Default::default(),
        };

        let request = JoinRoomByIdOrAliasCompatRequest(request)
            .try_into_http_request::<Vec<u8>>(
                "https://matrix.example",
                SendAccessToken::IfRequired("token"),
                std::borrow::Cow::Owned(supported),
            )
            .expect("compat join request serializes");

        assert_eq!(
            request.uri().query(),
            Some("via=resident.example&server_name=resident.example")
        );
    }

    #[test]
    fn voip_room_power_level_content_override_omits_users_and_preserves_standard_events() {
        let override_raw = voip_room_power_level_content_override(
            RoomVisibility::Private,
            Some("11"),
            DEFAULT_VOIP_CALL_MEMBER_POWER_LEVEL,
        )
        .expect("voip room power level override should serialize");
        let value = serde_json::to_value(override_raw)
            .expect("voip room power level override should convert to JSON");

        assert!(
            value.get("users").is_none(),
            "users map must be omitted for Room v12 privileged-creator compatibility"
        );
        assert_eq!(
            value,
            serde_json::json!({
                "users_default": 0,
                "events_default": 0,
                "state_default": 50,
                "invite": 0,
                "kick": 50,
                "ban": 50,
                "redact": 50,
                "notifications": {
                    "room": 50,
                },
                "events": {
                    "org.matrix.msc3401.call.member": 0,
                    "m.room.name": 50,
                    "m.room.avatar": 50,
                    "m.room.canonical_alias": 50,
                    "m.room.power_levels": 100,
                    "m.room.history_visibility": 100,
                    "m.room.server_acl": 100,
                    "m.room.encryption": 100,
                    "m.room.tombstone": 100,
                },
            })
        );

        let restricted_call =
            voip_room_power_level_content_override(RoomVisibility::Private, Some("11"), 50)
                .expect("custom call.member power level should serialize");
        let restricted_value =
            serde_json::to_value(restricted_call).expect("custom override should convert to JSON");
        assert_eq!(
            restricted_value["events"]["org.matrix.msc3401.call.member"],
            serde_json::json!(50)
        );
    }

    #[test]
    fn voip_room_power_level_content_override_matches_invite_to_visibility() {
        for (visibility, expected_invite) in [
            (RoomVisibility::Private, 0),
            (RoomVisibility::Restricted, 0),
            (RoomVisibility::Public, 50),
        ] {
            let value = serde_json::to_value(
                voip_room_power_level_content_override(
                    visibility,
                    Some("11"),
                    DEFAULT_VOIP_CALL_MEMBER_POWER_LEVEL,
                )
                .expect("override should build"),
            )
            .expect("override should serialize");
            assert_eq!(value["invite"], serde_json::json!(expected_invite));
        }
    }

    #[test]
    fn voip_room_power_level_content_override_adapts_tombstone_to_room_version() {
        for (version, expected_tombstone) in [
            (Some("12"), 150),
            (Some("13"), 150),
            (Some("11"), 100),
            (Some("org.matrix.hydra.11"), 100),
            (Some("custom"), 100),
            (None, 100),
        ] {
            let value = serde_json::to_value(
                voip_room_power_level_content_override(
                    RoomVisibility::Private,
                    version,
                    DEFAULT_VOIP_CALL_MEMBER_POWER_LEVEL,
                )
                .expect("override should build"),
            )
            .expect("override should serialize");
            assert_eq!(
                value["events"]["m.room.tombstone"],
                serde_json::json!(expected_tombstone),
                "unexpected tombstone PL for room version {version:?}"
            );
        }
    }

    #[tokio::test]
    async fn create_room_entry_voip_room_sends_v12_safe_override_and_falls_back_on_capabilities_error()
     {
        use std::sync::Arc;

        use matrix_sdk::test_utils::mocks::MatrixMockServer;
        use serde_json::json;
        use uuid::Uuid;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        use crate::client::{ClientManager, ClientSession};
        use crate::event_bus::EventBus;
        use crate::search::SearchIndexService;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;

        let data_dir =
            std::env::temp_dir().join(format!("tungstn-voip-create-room-tests-{}", Uuid::new_v4()));
        let search = Arc::new(
            SearchIndexService::open(data_dir.join("search").join("search-index.sqlite3"))
                .expect("test search index should open"),
        );
        let manager = ClientManager::new(data_dir.clone(), Arc::new(EventBus::new()), search)
            .expect("test client manager should construct");
        assert!(
            manager
                .try_insert_session(Arc::new(ClientSession::new(
                    "client".to_owned(),
                    client,
                    None,
                )))
                .is_some()
        );

        let capabilities_v12 = Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/capabilities"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "capabilities": {
                    "m.room_versions": {
                        "default": "12",
                        "available": { "12": "stable" }
                    }
                }
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let create_v12 = Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": "!voip-v12:example.org"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let room_id = manager
            .create_room_entry(
                "client",
                CreateRoomRequest {
                    name: "Lobby".to_owned(),
                    topic: None,
                    room_type: RoomType::VoipRoom,
                    visibility: RoomVisibility::Public,
                    enable_e2ee: false,
                    parent_space_id: None,
                    room_alias_name: None,
                },
            )
            .await
            .expect("v12 voip room creation should succeed");
        assert_eq!(room_id, "!voip-v12:example.org");

        let v12_requests = create_v12.received_requests().await;
        assert_eq!(v12_requests.len(), 1);
        let v12_body: serde_json::Value = v12_requests[0]
            .body_json()
            .expect("createRoom body should be JSON");
        assert_eq!(
            v12_body["creation_content"]["type"],
            json!("org.matrix.msc3417.call")
        );
        let v12_pl = &v12_body["power_level_content_override"];
        assert!(v12_pl.get("users").is_none());
        assert_eq!(v12_pl["invite"], json!(50));
        assert_eq!(v12_pl["events"]["org.matrix.msc3401.call.member"], json!(0));
        assert_eq!(v12_pl["events"]["m.room.tombstone"], json!(150));
        assert_eq!(v12_pl["events"]["m.room.power_levels"], json!(100));
        drop(capabilities_v12);
        drop(create_v12);

        // Capability errors must not block voice room creation and must fall back to tombstone 100.
        let capabilities_err = Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/capabilities"))
            .respond_with(ResponseTemplate::new(500).set_body_json(json!({
                "errcode": "M_UNKNOWN",
                "error": "capabilities unavailable"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let create_fallback = Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": "!voip-fallback:example.org"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let fallback_id = manager
            .create_room_entry(
                "client",
                CreateRoomRequest {
                    name: "Private Voice".to_owned(),
                    topic: None,
                    room_type: RoomType::VoipRoom,
                    visibility: RoomVisibility::Private,
                    enable_e2ee: false,
                    parent_space_id: None,
                    room_alias_name: None,
                },
            )
            .await
            .expect("voip room creation should fall back when capabilities fail");
        assert_eq!(fallback_id, "!voip-fallback:example.org");

        let fallback_requests = create_fallback.received_requests().await;
        assert_eq!(fallback_requests.len(), 1);
        let fallback_body: serde_json::Value = fallback_requests[0]
            .body_json()
            .expect("fallback createRoom body should be JSON");
        let fallback_pl = &fallback_body["power_level_content_override"];
        assert!(fallback_pl.get("users").is_none());
        assert_eq!(fallback_pl["invite"], json!(0));
        assert_eq!(
            fallback_pl["events"]["org.matrix.msc3401.call.member"],
            json!(0)
        );
        assert_eq!(fallback_pl["events"]["m.room.tombstone"], json!(100));
        drop(capabilities_err);
        drop(create_fallback);

        // Standard text rooms must not query capabilities or attach power_level_content_override.
        let capabilities_not_called = Mock::given(method("GET"))
            .and(path("/_matrix/client/v3/capabilities"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(0)
            .mount_as_scoped(&server)
            .await;
        let create_default = Mock::given(method("POST"))
            .and(path("/_matrix/client/v3/createRoom"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "room_id": "!text-room:example.org"
            })))
            .expect(1)
            .mount_as_scoped(&server)
            .await;

        let default_id = manager
            .create_room_entry(
                "client",
                CreateRoomRequest {
                    name: "General".to_owned(),
                    topic: None,
                    room_type: RoomType::Default,
                    visibility: RoomVisibility::Private,
                    enable_e2ee: false,
                    parent_space_id: None,
                    room_alias_name: None,
                },
            )
            .await
            .expect("default room creation should succeed");
        assert_eq!(default_id, "!text-room:example.org");

        let default_requests = create_default.received_requests().await;
        assert_eq!(default_requests.len(), 1);
        let default_body: serde_json::Value = default_requests[0]
            .body_json()
            .expect("default createRoom body should be JSON");
        assert!(default_body.get("power_level_content_override").is_none());
        drop(capabilities_not_called);
        drop(create_default);

        let _ = std::fs::remove_dir_all(&data_dir);
    }
}

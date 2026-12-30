use std::sync::Arc;

use matrix_sdk::{
    RoomState,
    ruma::{
        OwnedRoomId,
        room::{JoinRuleSummary, RoomType as MatrixRoomType},
    },
};
use matrix_sdk_ui::spaces::{SpaceRoom, SpaceService, room_list::SpaceRoomListPaginationState};
use tokio::sync::Mutex as AsyncMutex;
use tungstn_ipc_types::{
    RoomJoinRule, RoomMembership, RoomType, SpaceBranchPagination, SpaceBranchRoom,
    SpaceBranchSnapshot, SpaceRailSnapshot, SpaceRoomFilter,
};

use super::{ClientRuntime, ClientSession};
use crate::error::Result;

/// Validation and write failures exposed by a space reorder action.
#[derive(Debug, thiserror::Error)]
pub enum SpaceOrderError {
    #[error("Invalid space ID")]
    InvalidId,
    #[error("Space not found")]
    UnknownSpace,
    #[error("Room is not a space")]
    NotSpace,
    #[error(transparent)]
    Write(#[from] crate::error::CoreError),
}

/// Space hierarchy and child operations bound to one client generation.
#[derive(Clone)]
pub struct SpaceDirectoryHandle {
    pub(super) runtime: Arc<ClientRuntime>,
    transition_lock: Arc<AsyncMutex<()>>,
}

impl SpaceDirectoryHandle {
    pub(super) fn new(runtime: Arc<ClientRuntime>, transition_lock: Arc<AsyncMutex<()>>) -> Self {
        Self {
            runtime,
            transition_lock,
        }
    }

    pub(super) fn session(&self) -> Arc<ClientSession> {
        self.runtime.session()
    }

    /// Return the stable external ID shared by this runtime generation.
    pub fn client_id(&self) -> &str {
        self.runtime.client_id()
    }

    pub(super) async fn space_service(&self) -> Result<Arc<SpaceService>> {
        let _transition = self.transition_lock.clone().lock_owned().await;
        self.runtime.get_or_init_space_service().await
    }

    /// Read the current local rail without waiting for a discovery page.
    pub async fn space_rail_snapshot(&self) -> Result<SpaceRailSnapshot> {
        self.runtime.space_rail_snapshot().await
    }

    /// All joined and invited space summaries, in Matrix account-data order.
    pub async fn summaries(&self) -> Vec<tungstn_ipc_types::SpaceSummary> {
        let mut summaries = Vec::new();
        for room in super::registry::visible_rooms(&self.session())
            .into_iter()
            .filter(|r| r.is_space())
        {
            summaries.push(
                crate::space::SpaceHandle::from_matrix_room(self.client_id(), room)
                    .summary()
                    .await,
            );
        }
        summaries.sort_by(crate::space::compare_space_order);
        summaries
    }

    /// Persist a root drag locally before syncing Matrix room account data.
    pub async fn reorder_space_rail(
        &self,
        roots: Vec<String>,
        generation: Option<u64>,
    ) -> std::result::Result<(), SpaceOrderError> {
        // Login, logout and a second drag for this account serialize with these
        // Matrix writes. Reject an action from an older same-ID workspace.
        let _write = self.transition_lock.lock().await;
        self.runtime.check_rail_generation(generation)?;
        let session = self.session();
        for id in &roots {
            let parsed = id
                .parse::<OwnedRoomId>()
                .map_err(|_| SpaceOrderError::InvalidId)?;
            let room = session
                .client
                .get_room(&parsed)
                .ok_or(SpaceOrderError::UnknownSpace)?;
            if !room.is_space() {
                return Err(SpaceOrderError::NotSpace);
            }
        }
        let order = self.runtime.save_space_rail_order(&roots).await?;
        for (index, id) in order.iter().enumerate() {
            if let Some(room) = session.client.get_room(&parse_space_id(id)?) {
                crate::space::SpaceHandle::from_matrix_room(self.client_id(), room)
                    .set_order(&format!("{index:08}"))
                    .await?;
            }
        }
        Ok(())
    }

    /// Project the SDK UI-owned joined-space filters used by room navigation.
    pub async fn space_room_filters(&self) -> Result<Vec<SpaceRoomFilter>> {
        self.runtime.space_room_filters().await
    }

    /// Open an SDK-owned immediate-child list for a joined space.
    pub async fn open_space_branch(&self, space_id: &str) -> Result<SpaceBranchSnapshot> {
        let parsed_space_id = parse_space_id(space_id)?;
        let branch = {
            let _transition = self.transition_lock.clone().lock_owned().await;
            ensure_joined_space(&self.session(), &parsed_space_id)?;
            self.runtime
                .get_or_init_space_branch(parsed_space_id.clone())
                .await?
        };

        let _branch_op = branch.lock_pagination().await;
        self.ensure_open_space_branch(&parsed_space_id, space_id, &branch)
            .await?;

        let needs_paginate = matches!(
            branch.room_list().pagination_state(),
            SpaceRoomListPaginationState::Idle { end_reached: false }
        ) && branch.room_list().rooms().await.is_empty();

        self.refresh_branch_with_member_probe(&parsed_space_id, space_id, &branch, needs_paginate)
            .await?;

        self.ensure_open_space_branch(&parsed_space_id, space_id, &branch)
            .await?;
        branch_snapshot(&self.session(), self.client_id(), space_id, &branch).await
    }

    /// Read the current snapshot of an already-open SDK space branch.
    pub async fn space_branch_snapshot(&self, branch_id: &str) -> Result<SpaceBranchSnapshot> {
        let parsed_space_id = parse_space_id(branch_id)?;
        let branch = {
            let _transition = self.transition_lock.clone().lock_owned().await;
            self.runtime.check_rail_generation(None)?;
            self.runtime
                .space_branch(&parsed_space_id)
                .await
                .ok_or_else(|| anyhow::anyhow!("Space branch is not open: {branch_id}"))?
        };
        branch_snapshot(&self.session(), self.client_id(), branch_id, &branch).await
    }

    /// Load the next SDK-owned hierarchy page for an open branch.
    pub async fn paginate_space_branch(&self, branch_id: &str) -> Result<SpaceBranchSnapshot> {
        let parsed_space_id = parse_space_id(branch_id)?;
        let branch = {
            let _transition = self.transition_lock.clone().lock_owned().await;
            self.runtime.check_rail_generation(None)?;
            self.runtime
                .space_branch(&parsed_space_id)
                .await
                .ok_or_else(|| anyhow::anyhow!("Space branch is not open: {branch_id}"))?
        };

        let _branch_op = branch.lock_pagination().await;
        self.ensure_open_space_branch(&parsed_space_id, branch_id, &branch)
            .await?;
        self.run_branch_paginate(&parsed_space_id, branch_id, &branch)
            .await?;
        self.ensure_open_space_branch(&parsed_space_id, branch_id, &branch)
            .await?;
        branch_snapshot(&self.session(), self.client_id(), branch_id, &branch).await
    }

    /// Reset and reload the first SDK-owned hierarchy page for an open branch.
    pub async fn reset_space_branch(&self, branch_id: &str) -> Result<SpaceBranchSnapshot> {
        let parsed_space_id = parse_space_id(branch_id)?;
        let branch = {
            let _transition = self.transition_lock.clone().lock_owned().await;
            self.runtime.check_rail_generation(None)?;
            self.runtime
                .space_branch(&parsed_space_id)
                .await
                .ok_or_else(|| anyhow::anyhow!("Space branch is not open: {branch_id}"))?
        };

        let _branch_op = branch.lock_pagination().await;
        self.ensure_open_space_branch(&parsed_space_id, branch_id, &branch)
            .await?;
        branch.clear_cached_member_count();
        branch.room_list().reset().await;
        self.refresh_branch_with_member_probe(&parsed_space_id, branch_id, &branch, true)
            .await?;
        self.ensure_open_space_branch(&parsed_space_id, branch_id, &branch)
            .await?;
        branch_snapshot(&self.session(), self.client_id(), branch_id, &branch).await
    }

    /// Drop an SDK-owned branch handle from this runtime generation.
    pub async fn close_space_branch(&self, branch_id: &str) -> Result<()> {
        let parsed_space_id = parse_space_id(branch_id)?;
        let _transition = self.transition_lock.clone().lock_owned().await;
        self.runtime.remove_space_branch(&parsed_space_id).await;
        Ok(())
    }

    async fn ensure_open_space_branch(
        &self,
        space_id: &OwnedRoomId,
        branch_id: &str,
        branch: &Arc<super::runtime::SpaceBranchRuntime>,
    ) -> Result<()> {
        self.runtime.check_rail_generation(None)?;
        if branch.is_closed() || !self.runtime.is_open_space_branch(space_id, branch).await {
            return Err(anyhow::anyhow!("Space branch is not open: {branch_id}").into());
        }
        Ok(())
    }

    async fn refresh_branch_with_member_probe(
        &self,
        space_id: &OwnedRoomId,
        branch_id: &str,
        branch: &Arc<super::runtime::SpaceBranchRuntime>,
        needs_paginate: bool,
    ) -> Result<()> {
        let session = self.session();
        let probe_target = member_probe_target(&session, space_id, branch).await;

        let work = async {
            let probe_fut = async {
                if let Some((room, observed_sdk_count)) = probe_target
                    && let Some(probed) =
                        crate::space::probe_remote_joined_member_count(&room).await
                {
                    branch.set_cached_member_count(probed, observed_sdk_count);
                }
                Ok::<(), crate::error::CoreError>(())
            };

            if needs_paginate {
                let paginate_fut = async {
                    branch.room_list().paginate().await?;
                    Ok::<(), crate::error::CoreError>(())
                };
                tokio::try_join!(paginate_fut, probe_fut)?;
                Ok(())
            } else {
                probe_fut.await
            }
        };

        tokio::select! {
            biased;
            () = branch.cancelled() => {
                self.ensure_open_space_branch(space_id, branch_id, branch).await?;
                Err(anyhow::anyhow!("Space branch is not open: {branch_id}").into())
            }
            result = work => result,
        }
    }

    async fn run_branch_paginate(
        &self,
        space_id: &OwnedRoomId,
        branch_id: &str,
        branch: &Arc<super::runtime::SpaceBranchRuntime>,
    ) -> Result<()> {
        tokio::select! {
            biased;
            () = branch.cancelled() => {
                self.ensure_open_space_branch(space_id, branch_id, branch).await?;
                Err(anyhow::anyhow!("Space branch is not open: {branch_id}").into())
            }
            result = branch.room_list().paginate() => Ok(result?),
        }
    }

    #[cfg(test)]
    pub(crate) async fn service_for_test(&self) -> Result<Arc<SpaceService>> {
        self.space_service().await
    }

    #[cfg(test)]
    pub(crate) fn owns_runtime(&self, runtime: &Arc<ClientRuntime>) -> bool {
        Arc::ptr_eq(&self.runtime, runtime)
    }
}

fn parse_space_id(space_id: &str) -> Result<OwnedRoomId> {
    space_id
        .parse()
        .map_err(|_| anyhow::anyhow!("Invalid space ID: {space_id}").into())
}

fn ensure_joined_space(session: &ClientSession, space_id: &OwnedRoomId) -> Result<()> {
    let room = session
        .client
        .get_room(space_id)
        .ok_or_else(|| crate::error::CoreError::RoomNotFound(space_id.to_string()))?;
    if room.state() != RoomState::Joined || !room.is_space() {
        return Err(crate::error::CoreError::RoomNotFound(space_id.to_string()));
    }
    Ok(())
}

async fn member_probe_target(
    session: &ClientSession,
    space_id: &OwnedRoomId,
    branch: &super::runtime::SpaceBranchRuntime,
) -> Option<(matrix_sdk::Room, u64)> {
    let room = session.client.get_room(space_id)?;
    if room.state() != RoomState::Joined {
        return None;
    }
    let sdk_count = room.joined_members_count();
    if let Some((_, observed_sdk_count)) = branch.cached_member_count() {
        if observed_sdk_count == sdk_count {
            return None;
        }
        branch.clear_cached_member_count();
    }
    let (_local_count, synced) = crate::space::local_joined_member_count(&room).await;
    if !synced && sdk_count <= 1 {
        Some((room, sdk_count))
    } else {
        None
    }
}

async fn branch_snapshot(
    session: &ClientSession,
    client_id: &str,
    branch_id: &str,
    branch: &super::runtime::SpaceBranchRuntime,
) -> Result<SpaceBranchSnapshot> {
    let room_list = branch.room_list();
    let space = room_list
        .space()
        .ok_or_else(|| anyhow::anyhow!("SDK space branch has no parent space: {branch_id}"))?;
    let rooms = room_list.rooms().await;

    let space_room_id = space.room_id.clone();
    let mut projected_space = project_space_room(space);
    if let Some(room) = session.client.get_room(&space_room_id) {
        let sdk_count = room.joined_members_count();
        let (local_count, synced) = crate::space::local_joined_member_count(&room).await;
        if synced
            || branch
                .cached_member_count()
                .is_some_and(|(_, observed_sdk_count)| observed_sdk_count != sdk_count)
        {
            branch.clear_cached_member_count();
        }
        projected_space.num_joined_members = crate::space::merge_cached_member_count(
            local_count,
            synced,
            sdk_count,
            branch.cached_member_count(),
        );
    }

    let mut projected_rooms = Vec::with_capacity(rooms.len());
    for child in rooms {
        let child_room_id = child.room_id.clone();
        let mut projected = project_space_room(child);
        if let Some(local_room) = session.client.get_room(&child_room_id)
            && local_room.state() == RoomState::Joined
        {
            let (local_count, synced) = crate::space::local_joined_member_count(&local_room).await;
            if synced || local_count > projected.num_joined_members {
                projected.num_joined_members = local_count;
            }
        }
        projected_rooms.push(projected);
    }

    Ok(SpaceBranchSnapshot {
        client_id: client_id.to_owned(),
        branch_id: branch_id.to_owned(),
        space_id: projected_space.room_id.clone(),
        revision: branch.revision(),
        space: projected_space,
        rooms: projected_rooms,
        pagination: project_pagination(room_list.pagination_state()),
    })
}

fn project_pagination(state: SpaceRoomListPaginationState) -> SpaceBranchPagination {
    match state {
        SpaceRoomListPaginationState::Idle { end_reached } => {
            SpaceBranchPagination::Idle { end_reached }
        }
        SpaceRoomListPaginationState::Loading => SpaceBranchPagination::Loading,
    }
}

fn project_space_room(room: SpaceRoom) -> SpaceBranchRoom {
    SpaceBranchRoom {
        room_id: room.room_id.to_string(),
        canonical_alias: room.canonical_alias.map(|alias| alias.to_string()),
        name: room.name,
        display_name: room.display_name,
        topic: room.topic,
        avatar_url: room
            .avatar_url
            .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned)),
        room_type: project_room_type(room.room_type.as_ref()),
        num_joined_members: room.num_joined_members,
        join_rule: project_join_rule(room.join_rule.as_ref()),
        allowed_room_ids: allowed_room_ids(room.join_rule.as_ref()),
        world_readable: room.world_readable,
        guest_can_join: room.guest_can_join,
        is_direct: room.is_direct,
        children_count: room.children_count,
        membership: project_membership(room.state),
        via: room
            .via
            .into_iter()
            .map(|server| server.to_string())
            .collect(),
        suggested: room.suggested,
    }
}

fn project_room_type(room_type: Option<&MatrixRoomType>) -> RoomType {
    match room_type {
        Some(MatrixRoomType::Space) => RoomType::Space,
        Some(MatrixRoomType::Call) => RoomType::VoipRoom,
        Some(_) | None => RoomType::Default,
    }
}

fn project_join_rule(join_rule: Option<&JoinRuleSummary>) -> RoomJoinRule {
    match join_rule {
        Some(JoinRuleSummary::Public) => RoomJoinRule::Public,
        Some(JoinRuleSummary::Invite) => RoomJoinRule::Invite,
        Some(JoinRuleSummary::Knock) => RoomJoinRule::Knock,
        Some(JoinRuleSummary::Restricted(_)) => RoomJoinRule::Restricted,
        Some(JoinRuleSummary::KnockRestricted(_)) => RoomJoinRule::KnockRestricted,
        Some(JoinRuleSummary::Private) => RoomJoinRule::Private,
        Some(_) => RoomJoinRule::Custom,
        None => RoomJoinRule::Unknown,
    }
}

fn allowed_room_ids(join_rule: Option<&JoinRuleSummary>) -> Vec<String> {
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

fn project_membership(state: Option<RoomState>) -> RoomMembership {
    match state {
        Some(RoomState::Joined) => RoomMembership::Joined,
        Some(RoomState::Invited) => RoomMembership::Invited,
        Some(RoomState::Knocked) => RoomMembership::Knocked,
        Some(RoomState::Left) => RoomMembership::Left,
        Some(RoomState::Banned) => RoomMembership::Banned,
        None => RoomMembership::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        RoomState,
        ruma::room::{JoinRuleSummary, RoomType as MatrixRoomType},
    };
    use tungstn_ipc_types::{RoomJoinRule, RoomMembership, RoomType};

    use super::{project_join_rule, project_membership, project_room_type};

    #[test]
    fn sdk_room_types_are_projected_without_string_matching() {
        assert_eq!(
            project_room_type(Some(&MatrixRoomType::Space)),
            RoomType::Space
        );
        assert_eq!(
            project_room_type(Some(&MatrixRoomType::Call)),
            RoomType::VoipRoom
        );
        assert_eq!(project_room_type(None), RoomType::Default);
    }

    #[test]
    fn sdk_join_rules_are_projected_without_string_matching() {
        assert_eq!(
            project_join_rule(Some(&JoinRuleSummary::Public)),
            RoomJoinRule::Public
        );
        assert_eq!(
            project_join_rule(Some(&JoinRuleSummary::Invite)),
            RoomJoinRule::Invite
        );
        assert_eq!(
            project_join_rule(Some(&JoinRuleSummary::Private)),
            RoomJoinRule::Private
        );
        assert_eq!(project_join_rule(None), RoomJoinRule::Unknown);
    }

    #[test]
    fn sdk_membership_is_projected_without_string_matching() {
        assert_eq!(
            project_membership(Some(RoomState::Joined)),
            RoomMembership::Joined
        );
        assert_eq!(
            project_membership(Some(RoomState::Invited)),
            RoomMembership::Invited
        );
        assert_eq!(
            project_membership(Some(RoomState::Knocked)),
            RoomMembership::Knocked
        );
        assert_eq!(
            project_membership(Some(RoomState::Left)),
            RoomMembership::Left
        );
        assert_eq!(
            project_membership(Some(RoomState::Banned)),
            RoomMembership::Banned
        );
        assert_eq!(project_membership(None), RoomMembership::Unknown);
    }
}

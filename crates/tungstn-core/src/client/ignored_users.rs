use std::collections::{BTreeSet, HashMap};

use matrix_sdk::{
    RoomMemberships,
    ruma::{UserId, events::ignored_user_list::IgnoredUserListEventContent},
};
use tungstn_ipc_types::{IgnoredUserEntry, IgnoredUsersState};

use crate::{
    client::{ClientManager, ClientSession},
    error::{CoreError, Result},
    event_bus::AppEvent,
};

async fn ignored_user_ids(session: &ClientSession) -> Result<Vec<String>> {
    let content = session
        .client
        .account()
        .account_data::<IgnoredUserListEventContent>()
        .await?
        .map(|raw| raw.deserialize())
        .transpose()?
        .unwrap_or_default();

    Ok(content
        .ignored_users
        .keys()
        .map(ToString::to_string)
        .collect())
}

async fn cached_member_profiles(
    session: &ClientSession,
    user_ids: &BTreeSet<String>,
) -> HashMap<String, (Option<String>, Option<String>)> {
    let mut profiles = HashMap::new();
    if user_ids.is_empty() {
        return profiles;
    }

    for room in session.client.joined_rooms() {
        let members = match room.members_no_sync(RoomMemberships::ACTIVE).await {
            Ok(members) => members,
            Err(error) => {
                tracing::debug!(
                    room_id = %room.room_id(),
                    "Skipping ignored-user profile enrichment for room: {error:#}"
                );
                continue;
            }
        };

        for member in members {
            let member_user_id = member.user_id().to_string();
            if !user_ids.contains(&member_user_id) {
                continue;
            }

            let entry = profiles.entry(member_user_id).or_insert((None, None));
            if entry.0.is_none() {
                entry.0 = member.display_name().map(ToString::to_string);
            }
            if entry.1.is_none() {
                entry.1 = member
                    .avatar_url()
                    .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned));
            }
        }
    }

    profiles
}

async fn state_from_user_ids(
    client_id: &str,
    session: &ClientSession,
    user_ids: Vec<String>,
) -> IgnoredUsersState {
    let sorted_user_ids: BTreeSet<String> = user_ids.into_iter().collect();
    let profiles = cached_member_profiles(session, &sorted_user_ids).await;
    let users = sorted_user_ids
        .into_iter()
        .map(|user_id| {
            let (display_name, avatar_url) = profiles.get(&user_id).cloned().unwrap_or_default();
            IgnoredUserEntry {
                client_id: client_id.to_owned(),
                user_id,
                display_name,
                avatar_url,
            }
        })
        .collect();

    IgnoredUsersState {
        client_id: client_id.to_owned(),
        users,
    }
}

fn parse_user_id(user_id: &str) -> Result<matrix_sdk::ruma::OwnedUserId> {
    UserId::parse(user_id)
        .map_err(|error| CoreError::msg(format!("Invalid Matrix user ID: {error}")))
}

fn ensure_not_self(session: &ClientSession, user_id: &UserId) -> Result<()> {
    if let Some(own_user_id) = session.client.user_id()
        && own_user_id == user_id
    {
        return Err(CoreError::msg("You cannot ignore yourself."));
    }

    Ok(())
}

fn emit_ignored_users_changed(manager: &ClientManager, client_id: &str, state: &IgnoredUsersState) {
    manager.events.emit(AppEvent::IgnoredUsersChanged {
        client_id: client_id.to_owned(),
        user_ids: state
            .users
            .iter()
            .map(|entry| entry.user_id.clone())
            .collect(),
    });
}

impl ClientManager {
    /// Get ignored users for a Matrix account from `m.ignored_user_list`.
    pub async fn get_ignored_users(&self, client_id: &str) -> Result<IgnoredUsersState> {
        let session = self.resolve_session(Some(client_id))?;
        let user_ids = ignored_user_ids(&session).await?;
        Ok(state_from_user_ids(client_id, &session, user_ids).await)
    }

    /// Add a user to the Matrix account ignore list.
    pub async fn ignore_user(&self, client_id: &str, user_id: &str) -> Result<IgnoredUsersState> {
        let session = self.resolve_session(Some(client_id))?;
        let user_id = parse_user_id(user_id)?;
        ensure_not_self(&session, &user_id)?;

        let mut user_ids = ignored_user_ids(&session).await?;
        if !user_ids.iter().any(|existing| existing == user_id.as_str()) {
            session.client.account().ignore_user(&user_id).await?;
            user_ids.push(user_id.to_string());
        }

        let state = state_from_user_ids(client_id, &session, user_ids).await;
        emit_ignored_users_changed(self, client_id, &state);
        Ok(state)
    }

    /// Remove a user from the Matrix account ignore list.
    pub async fn unignore_user(&self, client_id: &str, user_id: &str) -> Result<IgnoredUsersState> {
        let session = self.resolve_session(Some(client_id))?;
        let user_id = parse_user_id(user_id)?;

        let mut user_ids = ignored_user_ids(&session).await?;
        if user_ids.iter().any(|existing| existing == user_id.as_str()) {
            session.client.account().unignore_user(&user_id).await?;
            user_ids.retain(|existing| existing != user_id.as_str());
        }

        let state = state_from_user_ids(client_id, &session, user_ids).await;
        emit_ignored_users_changed(self, client_id, &state);
        Ok(state)
    }

    /// Check whether a Matrix user is currently ignored by this account.
    pub async fn is_user_ignored(&self, client_id: &str, user_id: &str) -> Result<bool> {
        let session = self.resolve_session(Some(client_id))?;
        let user_id = parse_user_id(user_id)?;
        Ok(session.client.is_user_ignored(&user_id).await)
    }
}

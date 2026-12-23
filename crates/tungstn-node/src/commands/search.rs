//! Search domain commands.

pub(crate) mod routing;

use tungstn_core::search::{
    SearchRoomEncryption, SearchRoomInfo, hydrate_search_results as hydrate_search_result_events,
};
use tungstn_core::timeline::TimelineEventData;
use tungstn_ipc_types::{SearchIndexJob, SearchIndexStatus, SearchResponse, SearchScope};

use crate::commands::error_projection::map_command_error;
use crate::commands::helpers::{find_authenticated_client, find_visible_non_space_room_handle};
use crate::error::Result;
use crate::state::AppState;

async fn search_messages(
    state: &AppState,
    client_id: String,
    query: String,
    scope: SearchScope,
    limit: u32,
) -> Result<SearchResponse> {
    let client = find_authenticated_client(state, Some(&client_id))?;
    let rooms = search_rooms_for_client(state, &client_id)?;

    state
        .app
        .search()
        .search_messages_for_client(&client, query, scope, limit as usize, rooms)
        .await
        .map_err(|e| map_command_error(e, "Failed to search messages", "Failed to search messages"))
}

async fn search_messages_next(
    state: &AppState,
    client_id: String,
    search_handle: String,
) -> Result<SearchResponse> {
    let client = find_authenticated_client(state, Some(&client_id))?;
    state
        .app
        .search()
        .search_messages_next_for_client(&client, search_handle)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to page search results",
                "Failed to search messages",
            )
        })
}

async fn hydrate_search_results(
    state: &AppState,
    client_id: String,
    room_id: String,
    event_ids: Vec<String>,
) -> Result<Vec<TimelineEventData>> {
    let timeline = find_visible_non_space_room_handle(state, &client_id, &room_id)?.timeline();
    hydrate_search_result_events(&timeline, event_ids)
        .await
        .map_err(|error| {
            map_command_error(
                error,
                "hydrate_search_results error",
                "Failed to fetch events",
            )
        })
}

async fn get_search_index_status(state: &AppState, client_id: String) -> Result<SearchIndexStatus> {
    let client = find_authenticated_client(state, Some(&client_id))?;
    let total_encrypted_rooms = state
        .app
        .clients()
        .rooms_for_client(&client_id)
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to load rooms for search status",
                "Failed to load search status",
            )
        })?
        .iter()
        .filter(|room| room.is_encrypted())
        .count() as u64;

    state
        .app
        .search()
        .status_for_client(&client, total_encrypted_rooms)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to load search status",
                "Failed to load search status",
            )
        })
}

#[expect(
    clippy::unused_async,
    reason = "command handlers keep a uniform async signature for dispatcher registration"
)]
async fn rebuild_search_index(
    state: &AppState,
    client_id: String,
    room_ids: Option<Vec<String>>,
    include_older: bool,
) -> Result<SearchIndexJob> {
    let client = find_authenticated_client(state, Some(&client_id))?;
    let rooms = search_rooms_for_client(state, &client_id)?;

    let result = if include_older {
        let room_ids = room_ids.filter(|ids| ids.len() == 1).ok_or_else(|| {
            crate::error::CommandError::invalid_arguments(
                "Select exactly one room to index older history",
            )
        })?;
        state
            .app
            .search()
            .index_older_history_for_client(&client, room_ids[0].clone(), rooms)
    } else {
        state
            .app
            .search()
            .rebuild_index_for_client(&client, room_ids, rooms)
    };
    result.map_err(|e| {
        map_command_error(
            e,
            "Failed to start search index rebuild",
            "Failed to rebuild search index",
        )
    })
}

async fn cancel_search_index_job(
    state: &AppState,
    client_id: String,
    job_id: String,
) -> Result<()> {
    find_authenticated_client(state, Some(&client_id))?;
    state
        .app
        .search()
        .cancel_job(&client_id, &job_id)
        .await
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to cancel search index job",
                "Failed to cancel search index job",
            )
        })
}

fn search_rooms_for_client(state: &AppState, client_id: &str) -> Result<Vec<SearchRoomInfo>> {
    let rooms = state
        .app
        .clients()
        .rooms_for_client(client_id)
        .map_err(|e| {
            map_command_error(
                e,
                "Failed to load rooms for search",
                "Failed to search messages",
            )
        })?;

    Ok(rooms
        .iter()
        .map(|room| SearchRoomInfo {
            room_id: room.room_id(),
            encryption: if room.is_encrypted() {
                SearchRoomEncryption::Encrypted
            } else if room.is_encryption_unknown() {
                SearchRoomEncryption::Unknown
            } else {
                SearchRoomEncryption::Unencrypted
            },
        })
        .collect())
}

//! Notification domain commands.

pub(crate) mod routing;

use std::collections::{HashMap, HashSet};

use tungstn_ipc_types::{
    GlobalNotificationState, RoomNotificationState, SpaceNotificationState, SpaceRoomFilter,
};

use super::helpers::room_handles_for_client;
use crate::error::{Result, project_core_error};
use crate::state::AppState;

fn aggregate_space_notifications(
    client_id: &str,
    filters: &[SpaceRoomFilter],
    rooms: &[RoomNotificationState],
) -> Vec<SpaceNotificationState> {
    let rooms_by_id = rooms
        .iter()
        .map(|room| (room.room_id.as_str(), room))
        .collect::<HashMap<_, _>>();
    filters
        .iter()
        .map(|filter| {
            let mut visited = HashSet::new();
            let mut unread_count = 0;
            let mut notification_count = 0;
            let mut highlight_count = 0;
            for room_id in &filter.room_ids {
                if !visited.insert(room_id) {
                    continue;
                }
                let Some(room) = rooms_by_id.get(room_id.as_str()) else {
                    continue;
                };
                unread_count += room.unread_count;
                notification_count += room.notification_count;
                highlight_count += room.highlight_count;
            }

            SpaceNotificationState {
                client_id: client_id.to_owned(),
                space_id: filter.space_id.clone(),
                unread_count,
                notification_count,
                highlight_count,
            }
        })
        .collect()
}

async fn get_notification_state(
    state: &AppState,
    client_id: String,
) -> Result<GlobalNotificationState> {
    let room_handles = room_handles_for_client(state, &client_id)?;

    let mut rooms = Vec::with_capacity(room_handles.len());
    for handle in &room_handles {
        rooms.push(handle.notification_state().await);
    }

    let filters = state
        .app
        .clients()
        .resolve_authenticated_client(Some(&client_id))
        .map_err(project_core_error)?
        .spaces()
        .space_room_filters()
        .await
        .map_err(project_core_error)?;
    let spaces = aggregate_space_notifications(&client_id, &filters, &rooms);

    Ok(GlobalNotificationState::new(rooms, spaces))
}

#[cfg(test)]
mod tests {
    use tungstn_ipc_types::PushRule;

    use super::*;

    fn room(room_id: &str, unread_count: u64) -> RoomNotificationState {
        RoomNotificationState {
            client_id: "client".to_owned(),
            room_id: room_id.to_owned(),
            unread_count,
            notification_count: unread_count,
            highlight_count: unread_count,
            is_direct: false,
            push_rule: PushRule::Notify,
        }
    }

    #[test]
    fn aggregates_sdk_ui_filters_without_double_counting_shared_rooms() {
        let filters = vec![
            SpaceRoomFilter {
                client_id: "client".to_owned(),
                space_id: "!engineering:example.org".to_owned(),
                room_ids: vec![
                    "!platform:example.org".to_owned(),
                    "!alice:example.org".to_owned(),
                    "!bob:example.org".to_owned(),
                ],
            },
            SpaceRoomFilter {
                client_id: "client".to_owned(),
                space_id: "!platform:example.org".to_owned(),
                room_ids: vec![
                    "!alice:example.org".to_owned(),
                    "!bob:example.org".to_owned(),
                ],
            },
        ];
        let rooms = vec![room("!alice:example.org", 2), room("!bob:example.org", 3)];

        let states = aggregate_space_notifications("client", &filters, &rooms);

        assert_eq!(states[0].unread_count, 5);
        assert_eq!(states[1].unread_count, 5);
    }
}

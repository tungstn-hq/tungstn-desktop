use crate::commands::error_projection::map_command_error;
use crate::error::Result;
use crate::state::AppState;

pub(in crate::commands::rooms) async fn fetch_reply_details(
    state: &AppState,
    client_id: String,
    room_id: String,
    replying_event_id: String,
) -> Result<()> {
    state
        .app
        .timelines()
        .fetch_reply_details(&client_id, &room_id, &replying_event_id)
        .await
        .map_err(|error| {
            map_command_error(
                error,
                &format!("Failed to fetch reply details for {replying_event_id}"),
                "Failed to fetch reply details",
            )
        })
}

use matrix_sdk::ruma::OwnedEventId;

use crate::error::Result;

use super::Timeline;

impl Timeline {
    /// Set the fully-read marker for the given event.
    pub async fn send_fully_read_marker(&self, event_id: &str) -> Result<()> {
        send_fully_read_marker(self, event_id).await
    }
}

async fn send_fully_read_marker(timeline: &Timeline, event_id: &str) -> Result<()> {
    let eid: OwnedEventId = event_id.parse()?;
    timeline
        .room
        .send_multiple_receipts(matrix_sdk::room::Receipts::new().fully_read_marker(eid))
        .await?;

    Ok(())
}

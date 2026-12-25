use matrix_sdk::RoomState;
use tungstn_ipc_types::{FullyReadMarkerMode, TimelineReceiptType};

use crate::error::{CoreError, Result};

use super::Timeline;

impl Timeline {
    /// Set the fully-read marker for the given event in `AdvanceOnly` mode.
    pub async fn send_fully_read_marker(&self, event_id: &str) -> Result<()> {
        self.send_fully_read_marker_with_mode(event_id, FullyReadMarkerMode::AdvanceOnly)
            .await
    }

    /// Set the fully-read marker for the given event with explicit monotonicity control.
    pub async fn send_fully_read_marker_with_mode(
        &self,
        event_id: &str,
        mode: FullyReadMarkerMode,
    ) -> Result<()> {
        crate::timeline_manager::send_fully_read_marker_for_room(&self.room, None, event_id, mode)
            .await
    }

    /// Mark this room as read via one atomic `/read_markers` request (plus
    /// clearing `m.marked_unread`) without requiring an open timeline session.
    pub async fn mark_room_as_read(&self, receipt_type: TimelineReceiptType) -> Result<()> {
        crate::timeline_manager::mark_room_as_read_for_room(&self.room, None, receipt_type).await
    }

    /// Explicitly toggle the room's `m.marked_unread` flag (MSC2867 / Matrix v1.12)
    /// without modifying `m.fully_read` or read receipts.
    pub async fn set_marked_unread(&self, unread: bool) -> Result<()> {
        if self.room.state() != RoomState::Joined {
            return Err(CoreError::msg(
                "Cannot update unread flag for a room that is not joined",
            ));
        }
        self.room.set_unread_flag(unread).await?;
        Ok(())
    }
}

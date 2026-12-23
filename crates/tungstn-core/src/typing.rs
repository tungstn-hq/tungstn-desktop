//! Typing indicator tracking.

use serde::{Deserialize, Serialize};

/// Typing status for a room.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TypingStatus {
    pub room_id: String,
    pub user_ids: Vec<String>,
}

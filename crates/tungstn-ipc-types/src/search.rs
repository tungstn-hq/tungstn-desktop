use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SearchScope {
    Room {
        #[serde(rename = "roomId")]
        room_id: String,
    },
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SearchResultSource {
    Server,
    #[serde(rename = "local_e2ee")]
    LocalE2ee,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchWarning {
    pub source: SearchResultSource,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchContextEvent {
    pub event_id: String,
    pub sender_id: String,
    pub timestamp: u64,
    pub body_preview: String,
}

/// A normalized search result entry returned over the bridge.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub event_id: String,
    pub room_id: String,
    pub sender_id: String,
    pub sender_display_name: Option<String>,
    pub sender_avatar_url: Option<String>,
    pub timestamp: u64,
    pub body_preview: String,
    pub rank: Option<f64>,
    pub source: SearchResultSource,
    pub context_before: Vec<SearchContextEvent>,
    pub context_after: Vec<SearchContextEvent>,
    pub context_partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub handle: Option<String>,
    pub results: Vec<SearchResult>,
    pub has_more: bool,
    pub estimated_total: Option<u64>,
    pub index_incomplete: bool,
    pub warnings: Vec<SearchWarning>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexStatus {
    pub indexed_encrypted_rooms: u64,
    pub total_encrypted_rooms: u64,
    pub room_breakdown: Vec<SearchIndexRoomStats>,
    pub pending_checkpoints: u64,
    pub current_room_id: Option<String>,
    pub last_indexed_timestamp: Option<u64>,
    pub deferred_events: u64,
    pub error_count: u64,
    pub last_error: Option<String>,
    pub crawler_running: bool,
    pub rebuild_job: Option<SearchIndexJob>,
    pub history_window_days: u64,
    pub history_limited_rooms: u64,
    pub request_limited_rooms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SearchIndexRoomKind {
    Direct,
    Invite,
    Public,
    Restricted,
    Knock,
    KnockRestricted,
    Private,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexRoomStats {
    pub kind: SearchIndexRoomKind,
    pub searchable_rooms: u64,
    pub deferred_events: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SearchIndexJobState {
    #[serde(rename = "queued")]
    Queued,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "completed")]
    Completed,
    #[serde(rename = "failed")]
    Failed,
    #[serde(rename = "cancelled")]
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexJob {
    pub job_id: String,
    pub state: SearchIndexJobState,
    pub room_ids: Option<Vec<String>>,
    pub processed_rooms: u64,
    pub total_rooms: u64,
}

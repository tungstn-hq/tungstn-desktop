pub use tungstn_ipc_types::{
    SearchContextEvent, SearchIndexJob, SearchIndexJobState, SearchIndexRoomKind,
    SearchIndexRoomStats, SearchIndexStatus, SearchResponse, SearchResult, SearchResultSource,
    SearchScope, SearchWarning,
};

pub(super) fn empty_search_response(index_incomplete: bool) -> SearchResponse {
    SearchResponse {
        handle: None,
        results: Vec::new(),
        has_more: false,
        estimated_total: Some(0),
        index_incomplete,
        warnings: Vec::new(),
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SearchIndexEvent {
    pub client_id: String,
    pub room_id: String,
    pub event_id: String,
    pub sender_id: String,
    pub origin_server_ts: u64,
    pub event_type: String,
    pub msgtype: Option<String>,
    pub body: String,
    pub sender_display_name: Option<String>,
    pub sender_avatar_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SearchRoomInfo {
    pub room_id: String,
    pub encryption: SearchRoomEncryption,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchRoomEncryption {
    Encrypted,
    Unencrypted,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchRouteKind {
    None,
    LocalOnly,
    ServerOnly,
    Combined,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchRoutePlan {
    pub local_rooms: Vec<String>,
    pub server_rooms: Vec<String>,
    pub kind: SearchRouteKind,
    pub privacy_fallback_used: bool,
    pub index_incomplete: bool,
}

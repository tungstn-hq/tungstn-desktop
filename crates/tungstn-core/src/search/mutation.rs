use super::types::SearchIndexEvent;

#[derive(Debug, Clone)]
pub(super) enum SearchIndexMutation {
    Upsert(SearchIndexEvent),
    /// Immutable original or replacement content, independent of its current projection.
    Version {
        event: SearchIndexEvent,
        target_event_id: String,
    },
    Redact {
        client_id: String,
        room_id: String,
        event_id: String,
    },
    Defer {
        client_id: String,
        room_id: String,
        event_id: String,
        reason: String,
    },
    RemoveDeferred {
        client_id: String,
        room_id: String,
        event_id: String,
    },
}

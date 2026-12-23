//! Typed wire contracts and static router for search commands.

use std::sync::Arc;

use tungstn_core::timeline::TimelineEventData;
use tungstn_ipc_types::{SearchIndexJob, SearchIndexStatus, SearchResponse};

use crate::error::Result;
use crate::state::AppState;

// The concrete DTO identifiers stay `A` so Serde preserves both the legacy anonymous-struct
// wording and its positional `with N elements` suffix. Meaningful aliases keep routing readable.
mod search_messages_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) query: String,
        pub(super) scope: tungstn_ipc_types::SearchScope,
        pub(super) limit: u32,
    }
}
use search_messages_request::A as SearchMessagesRequest;

mod search_messages_next_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) search_handle: String,
    }
}
use search_messages_next_request::A as SearchMessagesNextRequest;

mod hydrate_search_results_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) room_id: String,
        pub(super) event_ids: Vec<String>,
    }

    impl A {
        pub(super) fn into_parts(self) -> (String, String, Vec<String>) {
            (self.client_id, self.room_id, self.event_ids)
        }
    }
}
use hydrate_search_results_request::A as HydrateSearchResultsRequest;

mod get_search_index_status_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
    }
}
use get_search_index_status_request::A as GetSearchIndexStatusRequest;

mod rebuild_search_index_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) room_ids: Option<Vec<String>>,
        #[serde(default)]
        pub(super) include_older: bool,
    }
}
use rebuild_search_index_request::A as RebuildSearchIndexRequest;

mod cancel_search_index_job_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(super) struct A {
        pub(super) client_id: String,
        pub(super) job_id: String,
    }
}
use cancel_search_index_job_request::A as CancelSearchIndexJobRequest;

async fn handle_search_messages(
    state: &Arc<AppState>,
    request: SearchMessagesRequest,
) -> Result<SearchResponse> {
    super::search_messages(
        state,
        request.client_id,
        request.query,
        request.scope,
        request.limit,
    )
    .await
}

async fn handle_search_messages_next(
    state: &Arc<AppState>,
    request: SearchMessagesNextRequest,
) -> Result<SearchResponse> {
    super::search_messages_next(state, request.client_id, request.search_handle).await
}

async fn handle_hydrate_search_results(
    state: &Arc<AppState>,
    request: HydrateSearchResultsRequest,
) -> Result<Vec<TimelineEventData>> {
    let (client_id, room_id, event_ids) = request.into_parts();
    super::hydrate_search_results(state, client_id, room_id, event_ids).await
}

async fn handle_get_search_index_status(
    state: &Arc<AppState>,
    request: GetSearchIndexStatusRequest,
) -> Result<SearchIndexStatus> {
    super::get_search_index_status(state, request.client_id).await
}

async fn handle_rebuild_search_index(
    state: &Arc<AppState>,
    request: RebuildSearchIndexRequest,
) -> Result<SearchIndexJob> {
    super::rebuild_search_index(
        state,
        request.client_id,
        request.room_ids,
        request.include_older,
    )
    .await
}

async fn handle_cancel_search_index_job(
    state: &Arc<AppState>,
    request: CancelSearchIndexJobRequest,
) -> Result<()> {
    super::cancel_search_index_job(state, request.client_id, request.job_id).await
}

crate::command_registry::declare_async_commands! {
    SEARCH_MESSAGES {
        visibility: Public,
        id: "search_messages",
        request: SearchMessagesRequest,
        response: SearchResponse,
        handler: handle_search_messages
    },
    SEARCH_MESSAGES_NEXT {
        visibility: Public,
        id: "search_messages_next",
        request: SearchMessagesNextRequest,
        response: SearchResponse,
        handler: handle_search_messages_next
    },
    HYDRATE_SEARCH_RESULTS {
        visibility: Public,
        id: "hydrate_search_results",
        request: HydrateSearchResultsRequest,
        response: Vec<TimelineEventData>,
        handler: handle_hydrate_search_results
    },
    GET_SEARCH_INDEX_STATUS {
        visibility: Public,
        id: "get_search_index_status",
        request: GetSearchIndexStatusRequest,
        response: SearchIndexStatus,
        handler: handle_get_search_index_status
    },
    REBUILD_SEARCH_INDEX {
        visibility: Public,
        id: "rebuild_search_index",
        request: RebuildSearchIndexRequest,
        response: SearchIndexJob,
        handler: handle_rebuild_search_index
    },
    CANCEL_SEARCH_INDEX_JOB {
        visibility: Public,
        id: "cancel_search_index_job",
        request: CancelSearchIndexJobRequest,
        response: (),
        handler: handle_cancel_search_index_job
    },
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{HydrateSearchResultsRequest, RebuildSearchIndexRequest};

    #[test]
    fn older_history_requires_explicit_opt_in_and_preserves_legacy_requests() {
        for value in [
            json!({"clientId": "client"}),
            json!({"clientId": "client", "roomIds": ["!room:example.org"]}),
            json!(["client", null]),
            json!(["client", ["!room:example.org"]]),
        ] {
            let request: RebuildSearchIndexRequest =
                serde_json::from_value(value).expect("legacy rebuild request");
            assert!(!request.include_older);
        }
        for value in [
            json!({"clientId": "client", "roomIds": ["!room:example.org"], "includeOlder": true}),
            json!(["client", ["!room:example.org"], true]),
        ] {
            let request: RebuildSearchIndexRequest =
                serde_json::from_value(value).expect("explicit older-history request");
            assert!(request.include_older);
            assert_eq!(request.room_ids, Some(vec!["!room:example.org".to_owned()]));
        }
    }

    #[test]
    fn hydration_request_preserves_wire_order() {
        let request: HydrateSearchResultsRequest = serde_json::from_value(json!([
            "events-client",
            "events-room",
            ["event-one", "event-two"]
        ]))
        .expect("hydrate search results request");
        assert_eq!(
            request.into_parts(),
            (
                "events-client".to_owned(),
                "events-room".to_owned(),
                vec!["event-one".to_owned(), "event-two".to_owned()]
            )
        );
    }
}

use std::fmt::Debug;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tungstn_core::search::{
    SearchContextEvent, SearchIndexJob, SearchIndexJobState, SearchIndexRoomKind,
    SearchIndexRoomStats, SearchIndexStatus, SearchResponse, SearchResult, SearchResultSource,
    SearchScope, SearchWarning,
};

fn assert_json_round_trip<T>(value: T, expected: Value)
where
    T: Debug + Serialize + DeserializeOwned,
{
    assert_eq!(
        serde_json::to_value(&value).expect("search contract should serialize"),
        expected
    );
    let decoded: T =
        serde_json::from_value(expected.clone()).expect("search contract should deserialize");
    assert_eq!(
        serde_json::to_value(decoded).expect("decoded search contract should serialize"),
        expected
    );
}

fn context_event(event_id: &str, timestamp: u64) -> SearchContextEvent {
    SearchContextEvent {
        event_id: event_id.to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        timestamp,
        body_preview: "context".to_owned(),
    }
}

#[test]
fn search_scope_source_and_warning_wire_shapes_are_bidirectional() {
    assert_json_round_trip(SearchScope::All, json!({ "kind": "all" }));
    assert_json_round_trip(
        SearchScope::Room {
            room_id: "!room:example.org".to_owned(),
        },
        json!({
            "kind": "room",
            "roomId": "!room:example.org"
        }),
    );

    for (source, expected) in [
        (SearchResultSource::Server, json!("server")),
        (SearchResultSource::LocalE2ee, json!("local_e2ee")),
    ] {
        assert_json_round_trip(source, expected);
    }

    assert_json_round_trip(
        SearchWarning {
            source: SearchResultSource::LocalE2ee,
            code: "index_incomplete".to_owned(),
        },
        json!({
            "source": "local_e2ee",
            "code": "index_incomplete"
        }),
    );
}

#[test]
fn search_result_and_response_wire_shapes_are_bidirectional() {
    let result = SearchResult {
        event_id: "$event:example.org".to_owned(),
        room_id: "!room:example.org".to_owned(),
        sender_id: "@alice:example.org".to_owned(),
        sender_display_name: Some("Alice".to_owned()),
        sender_avatar_url: None,
        timestamp: u64::MAX,
        body_preview: "needle".to_owned(),
        rank: Some(1.25),
        source: SearchResultSource::Server,
        context_before: vec![context_event("$before:example.org", 1)],
        context_after: vec![context_event("$after:example.org", 2)],
        context_partial: true,
    };
    let context_before = json!({
        "eventId": "$before:example.org",
        "senderId": "@alice:example.org",
        "timestamp": 1,
        "bodyPreview": "context"
    });
    let context_after = json!({
        "eventId": "$after:example.org",
        "senderId": "@alice:example.org",
        "timestamp": 2,
        "bodyPreview": "context"
    });
    let result_json = json!({
        "eventId": "$event:example.org",
        "roomId": "!room:example.org",
        "senderId": "@alice:example.org",
        "senderDisplayName": "Alice",
        "senderAvatarUrl": null,
        "timestamp": u64::MAX,
        "bodyPreview": "needle",
        "rank": 1.25,
        "source": "server",
        "contextBefore": [context_before],
        "contextAfter": [context_after],
        "contextPartial": true
    });

    assert_json_round_trip(result, result_json.clone());
    assert_json_round_trip(
        SearchResponse {
            handle: Some("search-handle".to_owned()),
            results: vec![SearchResult {
                event_id: "$event:example.org".to_owned(),
                room_id: "!room:example.org".to_owned(),
                sender_id: "@alice:example.org".to_owned(),
                sender_display_name: Some("Alice".to_owned()),
                sender_avatar_url: None,
                timestamp: u64::MAX,
                body_preview: "needle".to_owned(),
                rank: Some(1.25),
                source: SearchResultSource::Server,
                context_before: vec![context_event("$before:example.org", 1)],
                context_after: vec![context_event("$after:example.org", 2)],
                context_partial: true,
            }],
            has_more: true,
            estimated_total: Some(u64::MAX),
            index_incomplete: false,
            warnings: vec![SearchWarning {
                source: SearchResultSource::LocalE2ee,
                code: "index_incomplete".to_owned(),
            }],
        },
        json!({
            "handle": "search-handle",
            "results": [result_json],
            "hasMore": true,
            "estimatedTotal": u64::MAX,
            "indexIncomplete": false,
            "warnings": [{
                "source": "local_e2ee",
                "code": "index_incomplete"
            }]
        }),
    );
}

#[test]
fn search_index_status_and_job_wire_shapes_are_bidirectional() {
    assert_json_round_trip(
        SearchIndexStatus {
            history_window_days: 90,
            history_limited_rooms: 2,
            request_limited_rooms: 1,
            indexed_encrypted_rooms: u64::MAX,
            total_encrypted_rooms: 12,
            room_breakdown: vec![SearchIndexRoomStats {
                kind: SearchIndexRoomKind::Direct,
                searchable_rooms: u64::MAX,
                deferred_events: 4,
            }],
            pending_checkpoints: 3,
            current_room_id: Some("!room:example.org".to_owned()),
            last_indexed_timestamp: None,
            deferred_events: 4,
            error_count: 5,
            last_error: Some("index failed".to_owned()),
            crawler_running: true,
            rebuild_job: Some(SearchIndexJob {
                job_id: "job-status".to_owned(),
                state: SearchIndexJobState::Running,
                room_ids: None,
                processed_rooms: 8,
                total_rooms: 12,
            }),
        },
        json!({
            "historyWindowDays": 90,
            "historyLimitedRooms": 2,
            "requestLimitedRooms": 1,
            "indexedEncryptedRooms": u64::MAX,
            "totalEncryptedRooms": 12,
            "roomBreakdown": [{ "kind": "direct", "searchableRooms": u64::MAX, "deferredEvents": 4 }],
            "pendingCheckpoints": 3,
            "currentRoomId": "!room:example.org",
            "lastIndexedTimestamp": null,
            "deferredEvents": 4,
            "errorCount": 5,
            "lastError": "index failed",
            "crawlerRunning": true,
            "rebuildJob": {
                "jobId": "job-status",
                "state": "running",
                "roomIds": null,
                "processedRooms": 8,
                "totalRooms": 12
            }
        }),
    );

    for (state, expected) in [
        (SearchIndexJobState::Queued, json!("queued")),
        (SearchIndexJobState::Running, json!("running")),
        (SearchIndexJobState::Completed, json!("completed")),
        (SearchIndexJobState::Failed, json!("failed")),
        (SearchIndexJobState::Cancelled, json!("cancelled")),
    ] {
        assert_json_round_trip(state, expected);
    }

    assert_json_round_trip(
        SearchIndexJob {
            job_id: "job-1".to_owned(),
            state: SearchIndexJobState::Running,
            room_ids: Some(vec![
                "!one:example.org".to_owned(),
                "!two:example.org".to_owned(),
            ]),
            processed_rooms: 1,
            total_rooms: 2,
        },
        json!({
            "jobId": "job-1",
            "state": "running",
            "roomIds": ["!one:example.org", "!two:example.org"],
            "processedRooms": 1,
            "totalRooms": 2
        }),
    );
    assert_json_round_trip(
        SearchIndexJob {
            job_id: "job-2".to_owned(),
            state: SearchIndexJobState::Completed,
            room_ids: None,
            processed_rooms: 0,
            total_rooms: 0,
        },
        json!({
            "jobId": "job-2",
            "state": "completed",
            "roomIds": null,
            "processedRooms": 0,
            "totalRooms": 0
        }),
    );
}

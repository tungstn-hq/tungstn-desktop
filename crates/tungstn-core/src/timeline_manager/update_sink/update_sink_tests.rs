use std::sync::Arc;

use tokio::sync::{broadcast, mpsc};

use crate::{
    event_bus::{AppEvent, EventBus},
    search::{SearchIndexService, SearchScope},
    timeline::{EventContent, EventStatus, TimelineDiff, TimelineEventData, TimelineItemData},
};

use super::{
    IndexCommand, SharedCommandSender, TimelineIndexTarget, TimelineIndexWorker,
    TimelineSinkContext, TimelineUpdateSink, WorkerLifecycle,
};
use crate::timeline_manager::generation_registry::{
    TimelineActivity, TimelineGeneration, TimelineKey,
};

mod shutdown;

const CLIENT_ID: &str = "timeline-index-client";
const ROOM_ID: &str = "!timeline-index:example.org";
const GENERATION: u64 = 7;

fn temp_db_path(name: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "tungstn-timeline-index-{name}-{}.sqlite3",
        uuid::Uuid::new_v4()
    ))
}

fn event(event_id: &str, content: EventContent) -> TimelineEventData {
    TimelineEventData {
        timeline_item_id: format!("timeline:{event_id}"),
        event_or_transaction_id: event_id.to_owned(),
        remote_event_id: Some(event_id.to_owned()),
        transaction_id: None,
        is_remote: true,
        local_send_state: None,
        sender_id: "@alice:example.org".to_owned(),
        sender_name: "Alice".to_owned(),
        sender_avatar_url: None,
        timestamp: 1_720_000_000_123,
        content,
        status: EventStatus::Synced,
        is_edited: false,
        reactions: Vec::new(),
        reply_to_event_id: None,
        thread_root_event_id: None,
        thread_reply_count: None,
        latest_thread_reply: None,
        reply_details: None,
        is_redacted: false,
        mentioned_user_ids: Vec::new(),
        room_mention: false,
        remote_transaction_id: None,
        is_replacement: false,
        rtc_raw_type: None,
    }
}

fn encrypted_event(event_id: &str) -> TimelineEventData {
    event(
        event_id,
        EventContent::Encrypted {
            cause: Default::default(),
            reason: "waiting for keys".to_owned(),
        },
    )
}

fn text_event(event_id: &str, body: &str) -> TimelineEventData {
    event(
        event_id,
        EventContent::Text {
            body: body.to_owned(),
            formatted_body: None,
            format: None,
        },
    )
}

fn event_item(event: TimelineEventData) -> TimelineItemData {
    TimelineItemData::Event { event }
}

fn row(id: &str) -> TimelineItemData {
    TimelineItemData::TimelineStart {
        timeline_item_id: id.to_owned(),
    }
}

fn key() -> TimelineKey {
    TimelineKey::new(CLIENT_ID, ROOM_ID)
}

fn generation() -> TimelineGeneration {
    TimelineGeneration::for_test(GENERATION)
}

type RecordingSink = (
    TimelineUpdateSink,
    broadcast::Receiver<AppEvent>,
    mpsc::UnboundedReceiver<IndexCommand>,
    TimelineActivity,
);

fn recording_sink() -> RecordingSink {
    let events = Arc::new(EventBus::new());
    let event_receiver = events.subscribe();
    let (command_sender, command_receiver) = mpsc::unbounded_channel();
    let commands: SharedCommandSender = Arc::new(parking_lot::Mutex::new(Some(command_sender)));
    let context = Arc::new(TimelineSinkContext {
        key: Arc::new(key()),
        generation: generation(),
        room: None,
    });
    let index = TimelineIndexTarget {
        context: context.clone(),
        commands,
    };
    let activity = TimelineActivity::active_for_test();

    (
        TimelineUpdateSink {
            context,
            events,
            activity: activity.clone(),
            index: Some(index),
        },
        event_receiver,
        command_receiver,
        activity,
    )
}

#[tokio::test]
async fn encrypted_batches_apply_fifo_from_utd_to_decrypted_final_state() {
    let search =
        Arc::new(SearchIndexService::open(temp_db_path("fifo")).expect("open search index"));
    let worker = TimelineIndexWorker::new(search.clone());
    let sink = worker
        .update_sink(
            Arc::new(EventBus::new()),
            &key(),
            generation(),
            TimelineActivity::active_for_test(),
            true,
        )
        .await
        .expect("configure encrypted sink");
    assert!(sink.has_index());
    let event_id = "$fifo:example.org";
    let decrypted = text_event(event_id, "fifo decrypted needle");

    sink.index_initial(vec![encrypted_event(event_id).into()]);
    sink.publish(vec![TimelineDiff::Set {
        index: 0,
        value: event_item(decrypted),
    }]);
    worker
        .shutdown()
        .await
        .expect("shutdown drains timeline index worker");

    let status = search
        .status(CLIENT_ID.to_owned(), 1)
        .await
        .expect("read search status");
    assert_eq!(status.deferred_events, 0);
    let response = search
        .search(
            CLIENT_ID.to_owned(),
            "fifo decrypted needle".to_owned(),
            SearchScope::Room {
                room_id: ROOM_ID.to_owned(),
            },
            10,
        )
        .await
        .expect("search decrypted event");
    assert_eq!(response.results.len(), 1);
    assert_eq!(response.results[0].event_id, event_id);
    assert_eq!(response.results[0].body_preview, "fifo decrypted needle");
}

#[tokio::test]
async fn empty_and_disabled_index_inputs_are_no_ops() {
    let search =
        Arc::new(SearchIndexService::open(temp_db_path("no-op")).expect("open search index"));
    let worker = TimelineIndexWorker::new(search);
    let events = Arc::new(EventBus::new());
    let mut event_receiver = events.subscribe();
    let disabled = worker
        .update_sink(
            events,
            &key(),
            generation(),
            TimelineActivity::active_for_test(),
            false,
        )
        .await
        .expect("configure unencrypted sink");
    assert!(!disabled.has_index());
    let ignored = text_event("$disabled:example.org", "must stay unindexed");
    let ignored_diff = TimelineDiff::PushBack {
        value: event_item(ignored),
    };

    disabled.index_initial(Vec::new());
    disabled.index_initial(vec![text_event(
        "$disabled-initial:example.org",
        "disabled initial",
    )
    .into()]);
    disabled.publish(vec![ignored_diff.clone()]);

    assert!(matches!(
        &*worker.lifecycle.lock().await,
        WorkerLifecycle::Open(None)
    ));
    match event_receiver.recv().await.expect("timeline update") {
        AppEvent::TimelineUpdate {
            scope: tungstn_ipc_types::TimelineScope::Room,
            generation,
            client_id,
            room_id,
            diffs,
        } => {
            assert_eq!(generation, GENERATION);
            assert_eq!(client_id, CLIENT_ID);
            assert_eq!(room_id, ROOM_ID);
            assert_eq!(diffs, vec![ignored_diff]);
        }
        other => panic!("expected timeline update, got {other:?}"),
    }

    let (recording, _event_receiver, mut command_receiver, _) = recording_sink();
    recording.index_initial(Vec::new());
    recording.publish(vec![TimelineDiff::Remove { index: 0 }]);
    assert!(matches!(
        command_receiver.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
}

#[tokio::test]
async fn update_sink_indexes_exact_changed_events_and_emits_original_diffs() {
    let (sink, mut event_receiver, mut command_receiver, _) = recording_sink();
    let first = text_event("$first:example.org", "first");
    let second = text_event("$second:example.org", "second");
    let replacement = text_event("$replacement:example.org", "replacement");
    let diffs = vec![
        TimelineDiff::Append {
            values: vec![
                row("append-virtual"),
                event_item(first.clone()),
                event_item(second.clone()),
            ],
        },
        TimelineDiff::Set {
            index: 2,
            value: event_item(replacement.clone()),
        },
        TimelineDiff::Remove { index: 0 },
        TimelineDiff::PushBack {
            value: row("push-virtual"),
        },
    ];

    sink.publish(diffs.clone());

    let IndexCommand::Apply(batch) = command_receiver
        .try_recv()
        .expect("changed events are queued")
    else {
        panic!("expected one index batch");
    };
    assert_eq!(batch.context.key.client_id(), CLIENT_ID);
    assert_eq!(batch.context.key.room_id(), ROOM_ID);
    assert_eq!(batch.context.generation.value(), GENERATION);
    assert_eq!(
        batch
            .events
            .iter()
            .map(|row| &row.event)
            .cloned()
            .collect::<Vec<_>>(),
        vec![first, second, replacement]
    );
    assert!(matches!(
        command_receiver.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));

    match event_receiver.recv().await.expect("timeline update") {
        AppEvent::TimelineUpdate {
            scope: tungstn_ipc_types::TimelineScope::Room,
            generation,
            client_id,
            room_id,
            diffs: emitted_diffs,
        } => {
            assert_eq!(generation, GENERATION);
            assert_eq!(client_id, CLIENT_ID);
            assert_eq!(room_id, ROOM_ID);
            assert_eq!(emitted_diffs, diffs);
        }
        other => panic!("expected timeline update, got {other:?}"),
    }
}

#[tokio::test]
async fn superseded_generation_emits_and_indexes_nothing() {
    let (sink, mut event_receiver, mut command_receiver, activity) = recording_sink();
    activity.deactivate_for_test();

    sink.index_initial(vec![text_event(
        "$stale-initial:example.org",
        "stale initial",
    )
    .into()]);
    sink.publish(vec![TimelineDiff::PushBack {
        value: event_item(text_event("$stale-live:example.org", "stale live")),
    }]);

    assert!(matches!(
        command_receiver.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    assert!(matches!(
        event_receiver.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
}

#[tokio::test]
async fn encrypted_thread_and_room_share_one_search_identity_but_plain_threads_are_not_indexed() {
    use tungstn_ipc_types::{TimelineScope, TimelineView};
    let search = Arc::new(SearchIndexService::open(temp_db_path("both-views")).expect("index"));
    let worker = TimelineIndexWorker::new(search.clone());
    let thread = TimelineView::scoped(
        CLIENT_ID,
        ROOM_ID,
        TimelineScope::Thread {
            root_event_id: "$root".into(),
        },
    );
    let mut sinks = Vec::new();
    for (view, encrypted) in [(&key(), true), (&thread, true), (&thread, false)] {
        sinks.push(
            worker
                .update_sink(
                    Arc::new(EventBus::new()),
                    view,
                    generation(),
                    TimelineActivity::active_for_test(),
                    encrypted,
                )
                .await
                .expect("configure view"),
        );
    }
    let common = text_event("$common", "shared needle");
    sinks[0].index_initial(vec![common.clone().into()]);
    sinks[1].index_initial(vec![
        common.into(),
        text_event("$thread-only", "historical needle").into(),
    ]);
    sinks[2].index_initial(vec![text_event("$plain", "plaintext needle").into()]);
    worker.shutdown().await.expect("drain worker");
    let result = search
        .search(
            CLIENT_ID.into(),
            "needle".into(),
            SearchScope::Room {
                room_id: ROOM_ID.into(),
            },
            20,
        )
        .await
        .expect("local results");
    let ids: std::collections::HashSet<_> = result
        .results
        .iter()
        .map(|hit| hit.event_id.as_str())
        .collect();
    assert_eq!(result.results.len(), 2);
    assert_eq!(
        ids,
        std::collections::HashSet::from(["$common", "$thread-only"])
    );
}

#[tokio::test]
async fn redaction_stream_precedes_a_paged_original_and_plaintext_stays_disabled() {
    let search =
        Arc::new(SearchIndexService::open(temp_db_path("redaction-stream")).expect("index"));
    let worker = TimelineIndexWorker::new(search.clone());
    let sink = worker
        .update_sink(
            Arc::new(EventBus::new()),
            &key(),
            generation(),
            TimelineActivity::active_for_test(),
            true,
        )
        .await
        .expect("encrypted sink");
    sink.index_redactions(vec!["$not-loaded".into()]);
    sink.index_initial(vec![text_event("$not-loaded", "erased needle").into()]);
    sink.publish(vec![TimelineDiff::Set {
        index: 0,
        value: event_item(text_event("$not-loaded", "stale needle")),
    }]);
    let plain = worker
        .update_sink(
            Arc::new(EventBus::new()),
            &key(),
            generation(),
            TimelineActivity::active_for_test(),
            false,
        )
        .await
        .expect("plain sink");
    plain.index_redactions(vec!["$plaintext".into()]);
    worker.shutdown().await.expect("drain");
    let hits = search
        .search(
            CLIENT_ID.into(),
            "needle".into(),
            SearchScope::Room {
                room_id: ROOM_ID.into(),
            },
            20,
        )
        .await
        .expect("query");
    assert!(hits.results.is_empty());
    let deleted = search
        .redacted_event_ids(CLIENT_ID, ROOM_ID)
        .await
        .expect("persistent tombstones");
    assert_eq!(
        deleted,
        std::collections::HashSet::from(["$not-loaded".into()])
    );
}

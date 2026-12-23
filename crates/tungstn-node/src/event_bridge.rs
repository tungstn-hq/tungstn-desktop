//! Event bridge: forwards core `AppEvent`s to the stdout channel.
//!
//! Each event is serialized as a newline-delimited JSON object with
//! `"type":"event"` so the Electron main process can distinguish it
//! from command responses.

use std::sync::Arc;

use tokio::sync::{
    broadcast,
    mpsc::{self, Sender},
    oneshot,
};
use tungstn_core::event_bus::AppEvent;

use crate::state::AppState;

const MAX_FLUSH_DRAIN_ITERATIONS: usize = 2048;

/// Cloneable barrier handle ensuring all `EventBus` events emitted prior to
/// `flush()` have been serialized and enqueued onto the stdout writer channel.
#[derive(Clone)]
pub struct EventBridgeFlush {
    requests: mpsc::UnboundedSender<oneshot::Sender<()>>,
}

impl EventBridgeFlush {
    /// Wait until the event bridge has forwarded all currently-buffered
    /// `EventBus` events to the stdout channel. Returns immediately if the
    /// event bridge has already exited or been aborted.
    pub async fn flush(&self) {
        let (acknowledge, acknowledged) = oneshot::channel();
        if self.requests.send(acknowledge).is_err() {
            return;
        }
        let _ = acknowledged.await;
    }
}

/// Running event-bridge task plus its flush barrier handle.
pub struct EventBridge {
    task: tokio::task::JoinHandle<()>,
    flusher: EventBridgeFlush,
}

impl EventBridge {
    pub fn flusher(&self) -> EventBridgeFlush {
        self.flusher.clone()
    }

    pub fn abort(&self) {
        self.task.abort();
    }

    pub async fn join(self) -> Result<(), tokio::task::JoinError> {
        self.task.await
    }
}

/// Start forwarding events from the core EventBus to the stdout writer.
pub fn start(state: Arc<AppState>, tx: Sender<String>) -> EventBridge {
    let rx = state.app.events().subscribe();
    let (flush_tx, flush_rx) = mpsc::unbounded_channel();

    let task = tokio::spawn(async move {
        if !send_rail_snapshots(&state, &tx).await {
            return;
        }
        run_event_loop(rx, flush_rx, tx, |tx| {
            let state = state.clone();
            let tx = tx.clone();
            async move { send_rail_snapshots(&state, &tx).await }
        })
        .await;
    });

    EventBridge {
        task,
        flusher: EventBridgeFlush { requests: flush_tx },
    }
}

async fn run_event_loop<F, Fut>(
    mut rx: broadcast::Receiver<AppEvent>,
    mut flush_rx: mpsc::UnboundedReceiver<oneshot::Sender<()>>,
    tx: Sender<String>,
    mut on_resync: F,
) where
    F: FnMut(&Sender<String>) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let mut flush_open = true;
    loop {
        tokio::select! {
            result = rx.recv() => {
                if !handle_recv_result(result, &tx, &mut on_resync).await {
                    break;
                }
            }
            request = flush_rx.recv(), if flush_open => {
                match request {
                    Some(acknowledge) => {
                        if !drain_pending_events(&mut rx, &tx, &mut on_resync).await {
                            break;
                        }
                        let _ = acknowledge.send(());
                    }
                    None => flush_open = false,
                }
            }
        }
    }
}

async fn handle_recv_result<F, Fut>(
    result: Result<AppEvent, broadcast::error::RecvError>,
    tx: &Sender<String>,
    on_resync: &mut F,
) -> bool
where
    F: FnMut(&Sender<String>) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let event = match result {
        Ok(event) => event,
        Err(broadcast::error::RecvError::Lagged(missed_events)) => {
            tracing::warn!("Event bridge lagged by {missed_events} events");
            AppEvent::ResyncNeeded { missed_events }
        }
        Err(broadcast::error::RecvError::Closed) => return false,
    };
    if !send(tx, &event).await {
        return false;
    }
    if matches!(event, AppEvent::ResyncNeeded { .. }) && !on_resync(tx).await {
        return false;
    }
    true
}

async fn drain_pending_events<F, Fut>(
    rx: &mut broadcast::Receiver<AppEvent>,
    tx: &Sender<String>,
    on_resync: &mut F,
) -> bool
where
    F: FnMut(&Sender<String>) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    // Snapshot unread events buffered at the barrier point so a continuous
    // stream of new events cannot starve flush completion.
    let mut remaining = rx.len();
    let mut iterations = 0usize;
    while remaining > 0 && iterations < MAX_FLUSH_DRAIN_ITERATIONS {
        iterations += 1;
        match rx.try_recv() {
            Ok(event) => {
                remaining = remaining.saturating_sub(1);
                if !send(tx, &event).await {
                    return false;
                }
                if matches!(event, AppEvent::ResyncNeeded { .. }) && !on_resync(tx).await {
                    return false;
                }
            }
            Err(broadcast::error::TryRecvError::Lagged(missed_events)) => {
                tracing::warn!("Event bridge lagged by {missed_events} events");
                if !send(tx, &AppEvent::ResyncNeeded { missed_events }).await {
                    return false;
                }
                if !on_resync(tx).await {
                    return false;
                }
                remaining = rx.len();
            }
            Err(broadcast::error::TryRecvError::Empty) => break,
            Err(broadcast::error::TryRecvError::Closed) => return false,
        }
    }
    true
}

async fn send_rail_snapshots(state: &AppState, tx: &Sender<String>) -> bool {
    for rail in state.app.clients().space_rail_snapshots().await {
        if !send(tx, &AppEvent::SpaceRailUpdated(rail)).await {
            return false;
        }
    }
    true
}

async fn send(tx: &Sender<String>, event: &AppEvent) -> bool {
    let line = serialize_event_line(event).or_else(|_| {
        tracing::warn!("Event exceeded the sidecar frame limit. Requesting resync");
        serialize_event_line(&AppEvent::ResyncNeeded { missed_events: 1 })
    });
    match line {
        Ok(line) => tx.send(line).await.is_ok(),
        Err(_) => false,
    }
}

#[derive(serde::Serialize)]
struct EventEnvelope<'a> {
    #[serde(rename = "type")]
    message_type: &'static str,
    payload: &'a AppEvent,
}

fn serialize_event_line(event: &AppEvent) -> Result<String, serde_json::Error> {
    crate::output_frame::serialize(
        &EventEnvelope {
            message_type: "event",
            payload: event,
        },
        crate::request_lines::MAX_REQUEST_BYTES,
    )
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;
    use tokio::sync::mpsc;
    use tokio::time::timeout;
    use tungstn_core::event_bus::{AppEvent, EventBus};
    use tungstn_core::timeline::{
        EventContent, EventStatus, TimelineDiff, TimelineEventData, TimelineItemData,
    };
    use tungstn_ipc_types::TimelineScope;

    use super::{EventBridgeFlush, run_event_loop, serialize_event_line};

    fn sample_timeline_update(event_count: usize) -> AppEvent {
        let values = (0..event_count)
            .map(|idx| TimelineItemData::Event {
                event: TimelineEventData {
                    timeline_item_id: format!("item-{idx}"),
                    event_or_transaction_id: format!("$ev-{idx}"),
                    remote_event_id: Some(format!("$ev-{idx}")),
                    transaction_id: None,
                    is_remote: true,
                    local_send_state: None,
                    sender_id: "@alice:example.org".to_owned(),
                    sender_name: "Alice".to_owned(),
                    sender_avatar_url: None,
                    timestamp: 1_700_000_000_000 + idx as u64,
                    content: EventContent::Text {
                        body: format!("message payload {idx} {}", "x".repeat(256)),
                        formatted_body: None,
                        format: None,
                    },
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
                    raw_json: None,
                },
            })
            .collect();
        AppEvent::TimelineUpdate {
            client_id: "client-1".to_owned(),
            room_id: "!room:example.org".to_owned(),
            scope: TimelineScope::Room,
            generation: 1,
            diffs: vec![TimelineDiff::Append { values }],
        }
    }

    #[tokio::test]
    async fn flush_orders_large_timeline_update_before_rpc_response_on_stdout() {
        let bus = EventBus::new();
        let rx = bus.subscribe();
        let (stdout_tx, mut stdout_rx) = mpsc::channel::<String>(64);
        let (flush_tx, flush_rx) = mpsc::unbounded_channel();
        let flusher = EventBridgeFlush { requests: flush_tx };

        let bridge = tokio::spawn(run_event_loop(rx, flush_rx, stdout_tx.clone(), |_| async {
            true
        }));

        for round in 0..5 {
            bus.emit(sample_timeline_update(200));
            flusher.flush().await;
            let response = json!({
                "id": format!("req-{round}"),
                "type": "response",
                "ok": { "hitBoundary": false },
            })
            .to_string();
            stdout_tx
                .send(response)
                .await
                .expect("send pagination response");

            let first_line = timeout(Duration::from_secs(2), stdout_rx.recv())
                .await
                .expect("first stdout line")
                .expect("stdout open");
            let second_line = timeout(Duration::from_secs(2), stdout_rx.recv())
                .await
                .expect("second stdout line")
                .expect("stdout open");

            let first: serde_json::Value =
                serde_json::from_str(&first_line).expect("parse first line");
            let second: serde_json::Value =
                serde_json::from_str(&second_line).expect("parse second line");
            assert_eq!(first["type"], "event");
            assert_eq!(first["payload"]["domain"], "TimelineUpdate");
            assert_eq!(second["type"], "response");
            assert_eq!(second["id"], format!("req-{round}"));
        }

        bridge.abort();
        let _ = bridge.await;
    }

    #[tokio::test]
    async fn flush_does_not_deadlock_when_bridge_stops_or_stdout_closes() {
        let bus = EventBus::new();
        let rx = bus.subscribe();
        let (stdout_tx, stdout_rx) = mpsc::channel::<String>(1);
        let (flush_tx, flush_rx) = mpsc::unbounded_channel();
        let flusher = EventBridgeFlush { requests: flush_tx };

        let bridge = tokio::spawn(run_event_loop(rx, flush_rx, stdout_tx, |_| async { true }));

        drop(stdout_rx);
        bus.emit(AppEvent::ResyncNeeded { missed_events: 1 });
        timeout(Duration::from_secs(2), flusher.flush())
            .await
            .expect("flush returns when stdout closes");

        bridge.abort();
        let _ = bridge.await;

        timeout(Duration::from_secs(2), flusher.flush())
            .await
            .expect("flush returns immediately after bridge stops");
    }

    #[tokio::test]
    async fn flush_recovers_from_lagged_broadcast_before_acknowledging() {
        let (tx_bus, rx_bus) = tokio::sync::broadcast::channel::<AppEvent>(2);
        let (stdout_tx, mut stdout_rx) = mpsc::channel::<String>(16);
        let (flush_tx, flush_rx) = mpsc::unbounded_channel();
        let flusher = EventBridgeFlush { requests: flush_tx };

        // Overflow the broadcast channel before starting the bridge so rx_bus lags.
        for missed in 1..=5 {
            let _ = tx_bus.send(AppEvent::ResyncNeeded {
                missed_events: missed,
            });
        }

        let bridge = tokio::spawn(run_event_loop(
            rx_bus,
            flush_rx,
            stdout_tx.clone(),
            |_| async { true },
        ));

        timeout(Duration::from_secs(2), flusher.flush())
            .await
            .expect("flush completes after lag recovery");
        stdout_tx
            .send(json!({ "id": "after-lag", "type": "response", "ok": true }).to_string())
            .await
            .expect("send response");

        let mut lines = Vec::new();
        while let Ok(line) = stdout_rx.try_recv() {
            let value: serde_json::Value = serde_json::from_str(&line).expect("parse stdout");
            lines.push(value);
        }

        assert!(
            lines.len() >= 2,
            "expected resync/buffered events before response"
        );
        assert_eq!(lines[0]["type"], "event");
        assert_eq!(lines[0]["payload"]["domain"], "ResyncNeeded");
        let last = lines.last().expect("response line emitted");
        assert_eq!(last["type"], "response");
        assert_eq!(last["id"], "after-lag");

        bridge.abort();
        let _ = bridge.await;
    }

    #[test]
    fn legacy_event_payloads_serialize_with_current_defaults() {
        let fixtures: serde_json::Map<String, serde_json::Value> = serde_json::from_str(
            include_str!("../../../test-fixtures/legacy-app-events.json"),
        )
        .expect("parse legacy sidecar payloads");

        for (domain, payload) in fixtures {
            let event = serde_json::from_value::<AppEvent>(json!({
                "domain": domain,
                "payload": payload,
            }))
            .unwrap_or_else(|error| panic!("decode legacy {domain}: {error}"));

            let mut current = payload;
            match domain.as_str() {
                "TimelineUpdate" => current["scope"] = json!({ "kind": "room" }),
                "Notification" => current["thread_root_id"] = json!(null),
                "RtcCallIncoming" => {
                    current["notification_kind"] = json!("rtc");
                    current["call_intent"] = json!(null);
                }
                "GlobalShortcutsStatusChanged" => {
                    current["pendingApply"] = json!(false);
                    current["desktopEnvironment"] = json!(null);
                    current["shortcuts"][0]["unsupportedReason"] = json!(null);
                }
                // A command with no action is still sent without the field.
                "CommandRequested" => {}
                _ => panic!("missing current expectations for {domain}"),
            }
            let line = serialize_event_line(&event).expect("serialize current event");
            let envelope: serde_json::Value = serde_json::from_str(&line).expect("parse envelope");
            assert_eq!(
                envelope,
                json!({
                    "type": "event", "payload": { "domain": domain, "payload": current }
                })
            );
        }
    }

    #[test]
    fn serializes_resync_needed_as_typed_app_event() {
        let line = serialize_event_line(&AppEvent::ResyncNeeded { missed_events: 3 })
            .expect("serialize event line");
        let value: serde_json::Value = serde_json::from_str(&line).expect("parse event line");

        assert_eq!(
            value,
            json!({
                "type": "event",
                "payload": {
                    "domain": "ResyncNeeded",
                    "payload": {
                        "missed_events": 3,
                    },
                },
            }),
        );
    }
}

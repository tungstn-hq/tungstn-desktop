use std::sync::Arc;

use parking_lot::Mutex;
use tokio::{
    sync::{Mutex as AsyncMutex, mpsc, watch},
    task::JoinHandle,
};

use crate::{
    error::{CoreError, Result},
    event_bus::{AppEvent, EventBus},
    search::{SearchIndexService, SearchTimelineRow},
    timeline::TimelineDiff,
};

use super::{
    generation_registry::{TimelineActivity, TimelineGeneration, TimelineKey},
    projection::events_from_item_diffs,
};

type SharedCommandSender = Arc<Mutex<Option<mpsc::UnboundedSender<IndexCommand>>>>;

struct TimelineSinkContext {
    key: Arc<TimelineKey>,
    generation: TimelineGeneration,
    room: Option<matrix_sdk::Room>,
}

struct TimelineIndexBatch {
    context: Arc<TimelineSinkContext>,
    events: Vec<SearchTimelineRow>,
}

enum IndexCommand {
    Apply(TimelineIndexBatch),
    Redact {
        context: Arc<TimelineSinkContext>,
        event_ids: Vec<String>,
    },
    Shutdown,
}

struct WorkerState {
    commands: SharedCommandSender,
    task: Mutex<Option<JoinHandle<()>>>,
}

enum WorkerLifecycle {
    Open(Option<Arc<WorkerState>>),
    Terminal(TerminalShutdown),
}

#[derive(Clone)]
enum ShutdownOutcome {
    Succeeded,
    Failed(Arc<str>),
}

#[derive(Clone)]
struct TerminalShutdown {
    outcome: watch::Receiver<Option<ShutdownOutcome>>,
}

impl WorkerState {
    fn spawn(search: Arc<SearchIndexService>) -> Arc<Self> {
        let (command_sender, command_receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(run_index_worker(search, command_receiver));
        Arc::new(Self {
            commands: Arc::new(Mutex::new(Some(command_sender))),
            task: Mutex::new(Some(task)),
        })
    }

    fn begin_shutdown(&self) -> Option<JoinHandle<()>> {
        let command_sender = self.commands.lock().take();
        if let Some(command_sender) = command_sender {
            let _ = command_sender.send(IndexCommand::Shutdown);
        }

        self.task.lock().take()
    }
}

impl TerminalShutdown {
    fn start(task: Option<JoinHandle<()>>) -> Self {
        let initial_outcome = task.is_none().then_some(ShutdownOutcome::Succeeded);
        let (outcome_sender, outcome) = watch::channel(initial_outcome);

        if let Some(task) = task {
            tokio::spawn(async move {
                let outcome = match task.await {
                    Ok(()) => ShutdownOutcome::Succeeded,
                    Err(error) => ShutdownOutcome::Failed(
                        format!("Timeline index worker failed: {error}").into(),
                    ),
                };
                outcome_sender.send_replace(Some(outcome));
            });
        }

        Self { outcome }
    }

    async fn wait(&self) -> Result<()> {
        let mut outcome = self.outcome.clone();
        loop {
            if let Some(outcome) = outcome.borrow().clone() {
                return match outcome {
                    ShutdownOutcome::Succeeded => Ok(()),
                    ShutdownOutcome::Failed(error) => Err(CoreError::msg(error.to_string())),
                };
            }
            if outcome.changed().await.is_err() {
                return Err(CoreError::msg(
                    "Timeline index shutdown coordinator stopped unexpectedly",
                ));
            }
        }
    }
}

/// Lazily owns the single FIFO writer used by all configured timeline sinks.
pub(super) struct TimelineIndexWorker {
    pub(super) search: Arc<SearchIndexService>,
    lifecycle: AsyncMutex<WorkerLifecycle>,
}

impl TimelineIndexWorker {
    pub(super) fn new(search: Arc<SearchIndexService>) -> Self {
        Self {
            search,
            lifecycle: AsyncMutex::new(WorkerLifecycle::Open(None)),
        }
    }

    #[cfg(test)]
    pub(super) async fn update_sink(
        &self,
        events: Arc<EventBus>,
        key: &TimelineKey,
        generation: TimelineGeneration,
        activity: TimelineActivity,
        encrypted: bool,
    ) -> Result<TimelineUpdateSink> {
        self.update_sink_inner(events, key, generation, activity, encrypted, None)
            .await
    }

    pub(super) async fn update_sink_for_room(
        &self,
        events: Arc<EventBus>,
        key: &TimelineKey,
        generation: TimelineGeneration,
        activity: TimelineActivity,
        room: &matrix_sdk::Room,
    ) -> Result<TimelineUpdateSink> {
        self.update_sink_inner(
            events,
            key,
            generation,
            activity,
            room.encryption_state().is_encrypted(),
            Some(room.clone()),
        )
        .await
    }

    async fn update_sink_inner(
        &self,
        events: Arc<EventBus>,
        key: &TimelineKey,
        generation: TimelineGeneration,
        activity: TimelineActivity,
        encrypted: bool,
        room: Option<matrix_sdk::Room>,
    ) -> Result<TimelineUpdateSink> {
        let context = Arc::new(TimelineSinkContext {
            key: Arc::new(key.clone()),
            generation,
            room,
        });
        let index = {
            let mut lifecycle = self.lifecycle.lock().await;
            match &mut *lifecycle {
                WorkerLifecycle::Terminal(_) => {
                    return Err(CoreError::msg("Timeline manager is shut down"));
                }
                WorkerLifecycle::Open(worker) if encrypted => {
                    let worker = worker
                        .get_or_insert_with(|| WorkerState::spawn(self.search.clone()))
                        .clone();
                    Some(TimelineIndexTarget {
                        context: context.clone(),
                        commands: worker.commands.clone(),
                    })
                }
                WorkerLifecycle::Open(_) => None,
            }
        };

        Ok(TimelineUpdateSink {
            context,
            events,
            activity,
            index,
        })
    }

    pub(super) async fn shutdown(&self) -> Result<()> {
        let terminal = {
            let mut lifecycle = self.lifecycle.lock().await;
            match &mut *lifecycle {
                WorkerLifecycle::Open(worker) => {
                    let task = worker.take().and_then(|worker| worker.begin_shutdown());
                    let terminal = TerminalShutdown::start(task);
                    *lifecycle = WorkerLifecycle::Terminal(terminal.clone());
                    terminal
                }
                WorkerLifecycle::Terminal(terminal) => terminal.clone(),
            }
        };
        terminal.wait().await
    }
}

struct TimelineIndexTarget {
    context: Arc<TimelineSinkContext>,
    commands: SharedCommandSender,
}

impl TimelineIndexTarget {
    fn enqueue(&self, events: Vec<SearchTimelineRow>) {
        if events.is_empty() {
            return;
        }

        let event_count = events.len();
        let batch = TimelineIndexBatch {
            context: self.context.clone(),
            events,
        };
        let sent = self
            .commands
            .lock()
            .as_ref()
            .is_some_and(|commands| commands.send(IndexCommand::Apply(batch)).is_ok());
        if !sent {
            tracing::warn!(
                client_id = %self.context.key.client_id(),
                room_id = %self.context.key.room_id(),
                generation = self.context.generation.value(),
                event_count,
                "Timeline search index worker is unavailable; dropping update"
            );
        }
    }
}

/// Delivers one timeline's index updates and public diff events in source order.
pub(super) struct TimelineUpdateSink {
    context: Arc<TimelineSinkContext>,
    events: Arc<EventBus>,
    activity: TimelineActivity,
    index: Option<TimelineIndexTarget>,
}

impl TimelineUpdateSink {
    pub(super) fn has_index(&self) -> bool {
        self.index.is_some()
    }

    pub(super) fn index_redactions(&self, event_ids: Vec<String>) {
        if event_ids.is_empty() {
            return;
        }
        self.activity.run_if_active(|| {
            if let Some(index) = &self.index
                && let Some(commands) = index.commands.lock().as_ref()
            {
                let _ = commands.send(IndexCommand::Redact {
                    context: index.context.clone(),
                    event_ids,
                });
            }
        });
    }

    pub(super) fn index_initial(&self, events: Vec<SearchTimelineRow>) {
        self.activity.run_if_active(|| {
            if let Some(index) = &self.index {
                index.enqueue(events);
            }
        });
    }

    pub(super) fn thread_root_changed(&self, change: crate::event_bus::ThreadRootChange) {
        self.activity.run_if_active(|| {
            self.events.emit(AppEvent::ThreadRootChanged {
                view: (*self.context.key).clone(),
                generation: self.context.generation.value(),
                change,
            })
        });
    }

    /// Emit incremental public read-receipt deltas on the dedicated side channel
    /// without touching the search index or `TimelineUpdate` diff stream.
    pub(super) fn publish_read_receipts(
        &self,
        updates: Vec<tungstn_ipc_types::TimelineReadReceiptDelta>,
    ) {
        if updates.is_empty() {
            return;
        }
        self.activity.run_if_active(|| {
            self.events.emit(AppEvent::TimelineReadReceiptsUpdated {
                view: (*self.context.key).clone(),
                generation: self.context.generation.value(),
                updates,
            });
        });
    }

    #[cfg(test)]
    pub(super) fn publish(&self, diffs: Vec<TimelineDiff>) {
        self.publish_with_edits(diffs, None);
    }

    pub(super) fn publish_with_edits(
        &self,
        diffs: Vec<TimelineDiff>,
        mirror: Option<&super::sdk_adapter::SdkTimelineMirror>,
    ) {
        if diffs.is_empty() {
            return;
        }

        self.activity.run_if_active(|| {
            if let Some(index) = &self.index {
                let events = events_from_item_diffs(&diffs);
                index.enqueue(match mirror {
                    Some(mirror) => mirror.search_events(events),
                    None => events.into_iter().map(SearchTimelineRow::from).collect(),
                });
            }
            self.events.emit(AppEvent::TimelineUpdate {
                scope: self.context.key.scope.clone(),
                generation: self.context.generation.value(),
                client_id: self.context.key.client_id().to_owned(),
                room_id: self.context.key.room_id().to_owned(),
                diffs,
            });
        });
    }
}

async fn run_index_worker(
    search: Arc<SearchIndexService>,
    mut commands: mpsc::UnboundedReceiver<IndexCommand>,
) {
    while let Some(command) = commands.recv().await {
        match command {
            IndexCommand::Apply(batch) => {
                let result = if let Some(room) = &batch.context.room {
                    search
                        .apply_search_rows_for_room(
                            batch.context.key.client_id(),
                            room,
                            &batch.events,
                        )
                        .await
                } else {
                    search
                        .apply_search_rows(
                            batch.context.key.client_id(),
                            batch.context.key.room_id(),
                            &batch.events,
                        )
                        .await
                };
                if let Err(error) = result {
                    tracing::warn!(
                        client_id = %batch.context.key.client_id(),
                        room_id = %batch.context.key.room_id(),
                        generation = batch.context.generation.value(),
                        event_count = batch.events.len(),
                        "Failed to update search index from timeline: {error:#}"
                    );
                }
            }
            IndexCommand::Redact { context, event_ids } => {
                if let Err(error) = search
                    .redact_events(context.key.client_id(), context.key.room_id(), event_ids)
                    .await
                {
                    tracing::warn!(client_id=%context.key.client_id(),room_id=%context.key.room_id(),"Failed to apply thread search redactions: {error:#}");
                }
            }
            IndexCommand::Shutdown => break,
        }
    }
}

#[cfg(test)]
mod update_sink_tests;

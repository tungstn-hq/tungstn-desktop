use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;
use tungstn_core::App;
use tungstn_core::event_bus::{AppEvent, GlobalShortcutsPortalState, GlobalShortcutsStatus};
use tungstn_ipc_types::PreferenceValue;

use super::super::{
    NATIVE_GLOBAL_SHORTCUTS_ENABLED_PREF_KEY, NativeBindingStatus, NativeShortcutBackend,
    NativeShortcutBackendHandle, NativeShortcutRecordRequest, NativeShortcutRuntime,
    NativeShortcutSet, ShortcutCommand,
};
use super::{RELOAD_STOP_TIMEOUT, run};
use crate::desktop_integration::global_shortcuts::runtime::GlobalShortcutCancellation;
use crate::desktop_integration::global_shortcuts::{RELOAD_CHANNEL_CAPACITY, RETRY_DELAY};
use crate::state::AppState;

static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

enum StartOutcome {
    Fail(&'static str),
    Run,
    RunAndCancel,
}

struct FakeGeneration {
    id: usize,
    record_rx: mpsc::Receiver<NativeShortcutRecordRequest>,
    finished_tx: Option<oneshot::Sender<anyhow::Result<()>>>,
    stopped_rx: oneshot::Receiver<bool>,
}

impl FakeGeneration {
    async fn next_record_request(&mut self) -> NativeShortcutRecordRequest {
        tokio::time::timeout(Duration::from_secs(1), self.record_rx.recv())
            .await
            .expect("active fake generation should receive a record request promptly")
            .expect("active fake generation should receive record requests")
    }

    fn send_completion(&mut self, result: anyhow::Result<()>) {
        self.finished_tx
            .take()
            .expect("fake generation should finish once")
            .send(result)
            .expect("native runner should still await fake completion");
    }

    fn finish(mut self, result: anyhow::Result<()>) {
        self.send_completion(result);
    }

    fn cancel_completion(&mut self) {
        drop(
            self.finished_tx
                .take()
                .expect("fake generation should cancel completion once"),
        );
    }

    fn assert_completion_receiver_dropped(mut self) {
        let result = self
            .finished_tx
            .take()
            .expect("fake generation should retain its completion sender")
            .send(Ok(()));
        assert!(
            result.is_err(),
            "timed-out generation completion receiver should be dropped"
        );
    }

    fn assert_stop_not_called(mut self) {
        assert!(matches!(
            self.stopped_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }

    async fn stopped(&mut self) -> bool {
        (&mut self.stopped_rx)
            .await
            .expect("native runner should invoke the fake stop callback")
    }
}

struct FakeBackend {
    state: Arc<AppState>,
    cancellation: GlobalShortcutCancellation,
    outcomes: VecDeque<StartOutcome>,
    generations_tx: mpsc::UnboundedSender<FakeGeneration>,
    next_generation_id: usize,
}

impl NativeShortcutBackend for FakeBackend {
    fn backend_name() -> &'static str {
        "Fake native backend"
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn unavailable_message() -> &'static str {
        "Fake native backend is unavailable."
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn binding_unavailable_reason() -> &'static str {
        "Fake native binding is unavailable."
    }

    fn shortcut_set(commands: &[ShortcutCommand]) -> NativeShortcutSet {
        NativeShortcutSet {
            registrations: Vec::new(),
            statuses: commands
                .iter()
                .map(|command| NativeBindingStatus {
                    command_id: command.command_id.clone(),
                    enabled: command.enabled,
                    bound: command.enabled,
                    trigger_description: command.preferred_trigger.clone(),
                    unsupported_reason: None,
                })
                .collect(),
        }
    }

    fn start(
        &mut self,
        _runtime: NativeShortcutRuntime,
        record_rx: mpsc::Receiver<NativeShortcutRecordRequest>,
    ) -> anyhow::Result<NativeShortcutBackendHandle> {
        let cancel_after_start = match self
            .outcomes
            .pop_front()
            .expect("fake backend start script should cover every generation")
        {
            StartOutcome::Fail(message) => anyhow::bail!(message),
            StartOutcome::Run => false,
            StartOutcome::RunAndCancel => true,
        };
        {
            let id = self.next_generation_id;
            self.next_generation_id += 1;
            let (finished_tx, finished_rx) = oneshot::channel();
            let (stopped_tx, stopped_rx) = oneshot::channel();
            let state = Arc::clone(&self.state);
            self.generations_tx
                .send(FakeGeneration {
                    id,
                    record_rx,
                    finished_tx: Some(finished_tx),
                    stopped_rx,
                })
                .expect("test should still receive fake generations");
            let handle = NativeShortcutBackendHandle::new(
                move || {
                    let record_sender_was_cleared =
                        state.global_shortcuts().record_sender().is_none();
                    let _ = stopped_tx.send(record_sender_was_cleared);
                },
                finished_rx,
            );
            if cancel_after_start {
                self.cancellation.cancel();
            }
            Ok(handle)
        }
    }
}

struct NativeRunnerRig {
    state: Arc<AppState>,
    data_dir: PathBuf,
    events: broadcast::Receiver<AppEvent>,
    generations_rx: mpsc::UnboundedReceiver<FakeGeneration>,
    cancellation: GlobalShortcutCancellation,
    runner: JoinHandle<()>,
}

impl NativeRunnerRig {
    fn start(name: &str, outcomes: impl IntoIterator<Item = StartOutcome>) -> Self {
        Self::start_with_options(name, outcomes, true, false)
    }

    fn start_disabled(name: &str, outcomes: impl IntoIterator<Item = StartOutcome>) -> Self {
        Self::start_with_options(name, outcomes, false, false)
    }

    fn start_cancelled(name: &str, outcomes: impl IntoIterator<Item = StartOutcome>) -> Self {
        Self::start_with_options(name, outcomes, true, true)
    }

    fn start_with_options(
        name: &str,
        outcomes: impl IntoIterator<Item = StartOutcome>,
        native_global_shortcuts_enabled: bool,
        cancel_before_spawn: bool,
    ) -> Self {
        let test_id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
        let data_dir = std::env::temp_dir().join(format!(
            "tungstn-native-runner-{name}-{}-{test_id}",
            std::process::id()
        ));
        let app = App::new(data_dir.clone()).expect("create native runner test app");
        let state = Arc::new(AppState::new_for_test(app));
        state.app.preferences().set(
            NATIVE_GLOBAL_SHORTCUTS_ENABLED_PREF_KEY,
            PreferenceValue::Bool(native_global_shortcuts_enabled),
        );
        let events = state.app.events().subscribe();
        let (generations_tx, generations_rx) = mpsc::unbounded_channel();
        let cancellation = GlobalShortcutCancellation::new();
        let backend = FakeBackend {
            state: Arc::clone(&state),
            cancellation: cancellation.clone(),
            outcomes: outcomes.into_iter().collect(),
            generations_tx,
            next_generation_id: 1,
        };
        if cancel_before_spawn {
            cancellation.cancel();
        }
        let runner = tokio::spawn(run(Arc::clone(&state), backend, cancellation.clone()));
        Self {
            state,
            data_dir,
            events,
            generations_rx,
            cancellation,
            runner,
        }
    }

    async fn next_generation(&mut self) -> FakeGeneration {
        tokio::select! {
            generation = self.generations_rx.recv() => {
                generation.expect("fake backend should start another generation")
            }
            result = &mut self.runner => {
                panic!("native runner stopped before starting a generation: {result:?}")
            }
        }
    }

    async fn next_status(&mut self) -> GlobalShortcutsStatus {
        loop {
            let event = tokio::select! {
                event = self.events.recv() => event,
                result = &mut self.runner => {
                    panic!("native runner stopped before publishing a status: {result:?}")
                }
            };
            match event {
                Ok(AppEvent::GlobalShortcutsStatusChanged(status)) => return status,
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => {
                    panic!("event bus closed before the expected shortcut status")
                }
            }
        }
    }

    async fn expect_next_status(&mut self, expected_message: &str) -> GlobalShortcutsStatus {
        let status = self.next_status().await;
        assert_eq!(status.message.as_deref(), Some(expected_message));
        status
    }

    fn assert_record_sender_installed(&self) {
        assert!(
            self.state.global_shortcuts().record_sender().is_some(),
            "Ready status should expose the generation's record sender"
        );
    }

    async fn assert_record_sender_retired(record_tx: mpsc::Sender<NativeShortcutRecordRequest>) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if record_tx.send(reply_tx).await.is_ok() {
            assert!(
                tokio::time::timeout(Duration::from_secs(1), reply_rx)
                    .await
                    .expect("retired generation should settle a stale record request promptly")
                    .is_err(),
                "retired generation should cancel a stale record request"
            );
        }
    }

    async fn queue_record_request(
        &self,
    ) -> (
        mpsc::Sender<NativeShortcutRecordRequest>,
        oneshot::Receiver<anyhow::Result<Option<String>>>,
    ) {
        let record_tx = self
            .state
            .global_shortcuts()
            .record_sender()
            .expect("ready native runner should expose its record sender");
        let (reply_tx, reply_rx) = oneshot::channel();
        record_tx
            .send(reply_tx)
            .await
            .expect("active generation should retain its record receiver");
        (record_tx, reply_rx)
    }

    async fn shutdown(mut self, active_generation: FakeGeneration) {
        active_generation.finish(Err(anyhow::anyhow!("test cleanup")));
        self.expect_next_status("Fake native backend stopped with an error: test cleanup")
            .await;
        self.join_after_closing_reload().await;
    }

    async fn shutdown_while_waiting(self) {
        self.join_after_closing_reload().await;
    }

    async fn join_after_closing_reload(self) {
        self.state.global_shortcuts().set_reload_sender(None);
        self.runner
            .await
            .expect("native runner should stop after its reload channel closes");
        assert!(self.state.global_shortcuts().record_sender().is_none());
        assert!(self.state.global_shortcuts().reload_sender().is_none());
        drop(self.state);
        let _ = std::fs::remove_dir_all(self.data_dir);
    }

    async fn join_after_cancellation(mut self) {
        self.runner
            .await
            .expect("native runner should stop after explicit cancellation");
        assert!(self.state.global_shortcuts().record_sender().is_none());
        assert!(self.state.global_shortcuts().reload_sender().is_none());
        assert!(matches!(
            self.generations_rx.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
        assert!(matches!(
            self.events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        drop(self.state);
        let _ = std::fs::remove_dir_all(self.data_dir);
    }
}

async fn settle_runner() {
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
}

mod availability;
mod completion;
mod recording;
mod reload;
mod retry;
mod shutdown;

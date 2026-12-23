use std::future::Future;
use std::time::Duration;

use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use super::wait_for_reload_or_retry;

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ReloadSignal {
    Requested,
    Closed,
}

pub(super) async fn recv_reload_signal(reload_rx: &mut broadcast::Receiver<()>) -> ReloadSignal {
    match reload_rx.recv().await {
        Ok(()) | Err(broadcast::error::RecvError::Lagged(_)) => ReloadSignal::Requested,
        Err(broadcast::error::RecvError::Closed) => ReloadSignal::Closed,
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn try_recv_reload_signal(
    reload_rx: &mut broadcast::Receiver<()>,
) -> Option<ReloadSignal> {
    match reload_rx.try_recv() {
        Ok(()) | Err(broadcast::error::TryRecvError::Lagged(_)) => Some(ReloadSignal::Requested),
        Err(broadcast::error::TryRecvError::Closed) => Some(ReloadSignal::Closed),
        Err(broadcast::error::TryRecvError::Empty) => None,
    }
}

#[derive(Clone)]
pub(super) struct GlobalShortcutCancellation {
    cancelled: watch::Sender<bool>,
}

impl GlobalShortcutCancellation {
    pub(super) fn new() -> Self {
        let (cancelled, _) = watch::channel(false);
        Self { cancelled }
    }

    pub(super) fn cancel(&self) {
        self.cancelled.send_replace(true);
    }

    pub(super) fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    pub(super) async fn cancelled(&self) {
        let mut cancelled = self.cancelled.subscribe();
        while !*cancelled.borrow_and_update() {
            if cancelled.changed().await.is_err() {
                return;
            }
        }
    }
}

#[must_use = "the global shortcut runtime must be retained and shut down"]
pub(in crate::desktop_integration) struct GlobalShortcutRuntime {
    cancellation: GlobalShortcutCancellation,
    task: Option<JoinHandle<()>>,
}

impl GlobalShortcutRuntime {
    pub(super) fn inactive() -> Self {
        Self {
            cancellation: GlobalShortcutCancellation::new(),
            task: None,
        }
    }

    pub(super) fn spawn<F, Fut>(run: F) -> Self
    where
        F: FnOnce(GlobalShortcutCancellation) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let cancellation = GlobalShortcutCancellation::new();
        let task = tokio::spawn(run(cancellation.clone()));
        Self {
            cancellation,
            task: Some(task),
        }
    }

    pub(in crate::desktop_integration) fn shutdown(mut self) -> impl Future<Output = ()> {
        self.cancellation.cancel();
        let finalizer = self.task.take().map(start_shutdown_finalizer);

        async move {
            if let Some(finalizer) = finalizer
                && let Err(error) = finalizer.await
                && !error.is_cancelled()
            {
                tracing::warn!(%error, "Global shortcut shutdown finalizer stopped unexpectedly");
            }
        }
    }
}

fn start_shutdown_finalizer(mut task: JoinHandle<()>) -> JoinHandle<()> {
    tokio::spawn(async move {
        tokio::select! {
            biased;
            result = &mut task => {
                if let Err(error) = result && !error.is_cancelled() {
                    tracing::warn!(%error, "Global shortcut supervisor stopped unexpectedly");
                }
            }
            () = tokio::time::sleep(SHUTDOWN_TIMEOUT) => {
                tracing::warn!(
                    timeout_ms = SHUTDOWN_TIMEOUT.as_millis(),
                    "Global shortcut supervisor did not stop cleanly; aborting"
                );
                task.abort();
                let _ = task.await;
            }
        }
    })
}

impl Drop for GlobalShortcutRuntime {
    fn drop(&mut self) {
        // A bare drop detaches the supervisor so it can honor cancellation and clean
        // up platform resources. Explicit shutdown starts a bounded terminal finalizer.
        self.cancellation.cancel();
    }
}

pub(super) async fn wait_for_reload_or_shutdown(
    reload_rx: &mut broadcast::Receiver<()>,
    cancellation: &GlobalShortcutCancellation,
) -> bool {
    tokio::select! {
        biased;
        () = cancellation.cancelled() => false,
        signal = recv_reload_signal(reload_rx) => matches!(signal, ReloadSignal::Requested),
    }
}

pub(super) async fn wait_for_reload_or_retry_or_shutdown(
    reload_rx: &mut broadcast::Receiver<()>,
    cancellation: &GlobalShortcutCancellation,
) -> bool {
    tokio::select! {
        biased;
        () = cancellation.cancelled() => false,
        resume = wait_for_reload_or_retry(reload_rx) => resume,
    }
}

#[cfg(test)]
mod tests {
    use std::future::pending;
    use std::time::Duration;

    use tokio::sync::{broadcast, oneshot};

    use super::{GlobalShortcutRuntime, ReloadSignal, SHUTDOWN_TIMEOUT, try_recv_reload_signal};

    struct DropSignal(Option<oneshot::Sender<()>>);

    impl Drop for DropSignal {
        fn drop(&mut self) {
            if let Some(signal) = self.0.take() {
                let _ = signal.send(());
            }
        }
    }

    #[test]
    fn nonblocking_reload_policy_distinguishes_pending_requested_and_closed() {
        let (reload_tx, mut reload_rx) = broadcast::channel(1);

        assert_eq!(try_recv_reload_signal(&mut reload_rx), None);
        reload_tx
            .send(())
            .expect("reload receiver should remain connected");
        assert_eq!(
            try_recv_reload_signal(&mut reload_rx),
            Some(ReloadSignal::Requested)
        );
        drop(reload_tx);
        assert_eq!(
            try_recv_reload_signal(&mut reload_rx),
            Some(ReloadSignal::Closed)
        );
    }

    #[test]
    fn nonblocking_reload_policy_coalesces_lagged_signals() {
        let (reload_tx, mut reload_rx) = broadcast::channel(1);
        reload_tx
            .send(())
            .expect("reload receiver should remain connected");
        reload_tx
            .send(())
            .expect("reload receiver should remain connected");

        assert_eq!(
            try_recv_reload_signal(&mut reload_rx),
            Some(ReloadSignal::Requested)
        );
    }

    #[tokio::test]
    async fn shutdown_signals_cancellation_and_joins_the_supervisor() {
        let (stopped_tx, stopped_rx) = oneshot::channel();
        let runtime = GlobalShortcutRuntime::spawn(|cancellation| async move {
            cancellation.cancelled().await;
            let _ = stopped_tx.send(());
        });

        runtime.shutdown().await;

        stopped_rx
            .await
            .expect("cooperative supervisor should finish before shutdown returns");
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_aborts_and_joins_at_the_exact_timeout() {
        let (dropped_tx, mut dropped_rx) = oneshot::channel();
        let runtime = GlobalShortcutRuntime::spawn(|_| async move {
            let _drop_signal = DropSignal(Some(dropped_tx));
            pending::<()>().await;
        });
        tokio::task::yield_now().await;
        let shutdown = tokio::spawn(runtime.shutdown());
        tokio::task::yield_now().await;

        tokio::time::advance(SHUTDOWN_TIMEOUT - Duration::from_millis(1)).await;
        tokio::task::yield_now().await;
        assert!(!shutdown.is_finished());
        assert!(matches!(
            dropped_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));

        tokio::time::advance(Duration::from_millis(1)).await;
        shutdown
            .await
            .expect("runtime shutdown task should join after aborting");
        dropped_rx
            .await
            .expect("aborted supervisor future should be dropped before shutdown returns");
    }

    #[tokio::test]
    async fn cancelling_shutdown_still_allows_cooperative_cleanup() {
        let (started_tx, started_rx) = oneshot::channel();
        let (cancelled_tx, cancelled_rx) = oneshot::channel();
        let (cleanup_tx, cleanup_rx) = oneshot::channel();
        let (cleaned_tx, cleaned_rx) = oneshot::channel();
        let runtime = GlobalShortcutRuntime::spawn(|cancellation| async move {
            let _ = started_tx.send(());
            cancellation.cancelled().await;
            let _ = cancelled_tx.send(());
            let _ = cleanup_rx.await;
            let _ = cleaned_tx.send(());
        });
        started_rx
            .await
            .expect("cooperative supervisor should start");

        let shutdown = tokio::spawn(runtime.shutdown());
        cancelled_rx
            .await
            .expect("shutdown should signal cancellation before waiting");
        shutdown.abort();
        let _ = shutdown.await;
        cleanup_tx
            .send(())
            .expect("dropping shutdown must not abort resource cleanup");

        cleaned_rx
            .await
            .expect("detached supervisor should finish cooperative cleanup");
    }
}

use std::future::pending;

use tokio::sync::oneshot;

use super::{GlobalShortcutCancellation, SessionExit, await_session_or_shutdown};

struct DropSignal(Option<oneshot::Sender<()>>);

impl Drop for DropSignal {
    fn drop(&mut self) {
        if let Some(signal) = self.0.take() {
            let _ = signal.send(());
        }
    }
}

#[tokio::test]
async fn shutdown_preempts_ready_completion_and_drops_the_session_future() {
    let cancellation = GlobalShortcutCancellation::new();
    cancellation.cancel();
    let (dropped_tx, dropped_rx) = oneshot::channel();
    let drop_signal = DropSignal(Some(dropped_tx));
    let session = async move {
        let _drop_signal = drop_signal;
        pending::<anyhow::Result<SessionExit>>().await
    };

    let result = await_session_or_shutdown(&cancellation, session)
        .await
        .expect("shutdown should be a normal session exit");

    assert_eq!(result, SessionExit::ShutdownRequested);
    dropped_rx
        .await
        .expect("cancelled session future should be dropped before returning");

    let result = await_session_or_shutdown(&cancellation, async { Ok(SessionExit::Ended) })
        .await
        .expect("pre-cancelled session should still exit normally");
    assert_eq!(result, SessionExit::ShutdownRequested);
}

#[tokio::test]
async fn wait_preserves_reload_without_cancellation() {
    let cancellation = GlobalShortcutCancellation::new();

    let result =
        await_session_or_shutdown(&cancellation, async { Ok(SessionExit::ReloadRequested) })
            .await
            .expect("reload should remain a normal session exit");

    assert_eq!(result, SessionExit::ReloadRequested);
}

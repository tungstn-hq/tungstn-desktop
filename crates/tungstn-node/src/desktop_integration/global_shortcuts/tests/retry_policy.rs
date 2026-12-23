use std::time::Duration;

use tokio::sync::broadcast;

use super::super::{RETRY_DELAY, wait_for_reload_or_retry};

#[tokio::test(start_paused = true)]
async fn reload_signal_preempts_the_retry_timer() {
    let (reload_tx, mut reload_rx) = broadcast::channel(1);
    let waiter = tokio::spawn(async move { wait_for_reload_or_retry(&mut reload_rx).await });

    tokio::task::yield_now().await;
    tokio::time::advance(RETRY_DELAY / 2).await;
    tokio::task::yield_now().await;
    assert!(!waiter.is_finished());

    reload_tx
        .send(())
        .expect("reload receiver should still be subscribed");

    assert!(waiter.await.expect("reload waiter should not panic"));
}

#[tokio::test(start_paused = true)]
async fn retry_waits_for_the_exact_configured_delay() {
    let (_reload_tx, mut reload_rx) = broadcast::channel(1);
    let waiter = tokio::spawn(async move { wait_for_reload_or_retry(&mut reload_rx).await });

    tokio::task::yield_now().await;
    assert!(!waiter.is_finished());

    tokio::time::advance(RETRY_DELAY - Duration::from_millis(1)).await;
    tokio::task::yield_now().await;
    assert!(!waiter.is_finished());

    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(waiter.await.expect("retry waiter should not panic"));
}

#[tokio::test]
async fn lagged_reload_signal_is_coalesced_into_one_retry_wakeup() {
    let (reload_tx, mut reload_rx) = broadcast::channel(1);
    reload_tx
        .send(())
        .expect("reload receiver should still be subscribed");
    reload_tx
        .send(())
        .expect("reload receiver should still be subscribed");

    assert!(wait_for_reload_or_retry(&mut reload_rx).await);
}

#[tokio::test]
async fn closed_reload_channel_stops_the_retry_loop() {
    let (reload_tx, mut reload_rx) = broadcast::channel(1);
    drop(reload_tx);

    assert!(!wait_for_reload_or_retry(&mut reload_rx).await);
}

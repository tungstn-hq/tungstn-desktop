//! Owned handles for cancellable background subscriptions.

use std::{future::Future, pin::Pin};

use tokio::task::AbortHandle;

type ShutdownFuture = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;
type ShutdownHook = Box<dyn FnOnce() -> SubscriptionShutdown + Send + 'static>;

/// Awaitable cleanup whose underlying retirement has already started.
pub(crate) struct SubscriptionShutdown {
    wait: ShutdownFuture,
}

impl SubscriptionShutdown {
    pub(crate) fn new(wait: impl Future<Output = ()> + Send + 'static) -> Self {
        Self {
            wait: Box::pin(wait),
        }
    }

    async fn wait(self) {
        self.wait.await;
    }
}

/// Cancels a live background subscription when dropped.
pub struct Subscription {
    abort: AbortHandle,
    shutdown: Option<ShutdownHook>,
}

impl Subscription {
    pub(crate) fn new(
        abort: AbortHandle,
        shutdown: impl FnOnce() -> SubscriptionShutdown + Send + 'static,
    ) -> Self {
        Self {
            abort,
            shutdown: Some(Box::new(shutdown)),
        }
    }

    /// Abort the subscription task immediately.
    pub fn abort(&self) {
        self.abort.abort();
    }

    /// Remove this exact subscription and await its live task's retirement.
    pub async fn shutdown(mut self) {
        self.abort.abort();
        if let Some(shutdown) = self.shutdown.take() {
            shutdown().wait().await;
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.abort.abort();
        if let Some(shutdown) = self.shutdown.take() {
            // Calling the hook synchronously removes authority and starts the
            // cancellation-safe retirement coordinator. Explicit shutdown is
            // responsible for awaiting its completion.
            drop(shutdown());
        }
    }
}

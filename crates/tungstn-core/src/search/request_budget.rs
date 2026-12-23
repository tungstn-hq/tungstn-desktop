//! Shared pacing for background search work, including deferred decryption retries.

use std::{
    collections::HashMap,
    future::Future,
    sync::Arc,
    time::{Duration, SystemTime},
};

use matrix_sdk::ruma::api::error::{ErrorKind, RetryAfter};
use matrix_sdk::{Client, Error};
use parking_lot::Mutex;
use tokio::{
    sync::{Mutex as AsyncMutex, OwnedMutexGuard},
    time::Instant,
};

const PAGE_DELAY: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Clone, Default)]
pub(super) struct SearchRequestBudget {
    servers: Arc<Mutex<HashMap<String, Arc<AsyncMutex<ServerBudget>>>>>,
}

struct ServerBudget {
    ready_at: Instant,
    failures: u32,
}

struct RequestPermit {
    state: OwnedMutexGuard<ServerBudget>,
    delay: Duration,
}

impl SearchRequestBudget {
    async fn acquire(&self, homeserver: String) -> RequestPermit {
        let server = self
            .servers
            .lock()
            .entry(homeserver)
            .or_insert_with(|| {
                Arc::new(AsyncMutex::new(ServerBudget {
                    ready_at: Instant::now(),
                    failures: 0,
                }))
            })
            .clone();
        let state = server.lock_owned().await;
        tokio::time::sleep_until(state.ready_at).await;
        RequestPermit {
            state,
            delay: PAGE_DELAY,
        }
    }

    pub(super) async fn run<T>(
        &self,
        client: &Client,
        request: impl Future<Output = Result<T, Error>>,
    ) -> Result<T, Error> {
        // The SDK owns HTTP retries and Retry-After handling. Retain the permit
        // across those retries, so other accounts cannot bypass that cooldown.
        let mut permit = self
            .acquire(client.homeserver().origin().ascii_serialization())
            .await;
        let result = request.await;
        match &result {
            Ok(_) => permit.state.failures = 0,
            Err(error) => {
                permit.state.failures = permit.state.failures.saturating_add(1);
                permit.delay =
                    Duration::from_secs(2_u64.pow(permit.state.failures.min(6))).min(MAX_BACKOFF);
                if let Some(api_error) = error.as_client_api_error()
                    && let Some(ErrorKind::LimitExceeded(details)) = api_error.error_kind()
                    && let Some(retry_after) = &details.retry_after
                {
                    let delay = match retry_after {
                        RetryAfter::Delay(delay) => *delay,
                        RetryAfter::DateTime(time) => {
                            time.duration_since(SystemTime::now()).unwrap_or_default()
                        }
                    };
                    permit.delay = permit.delay.max(delay);
                }
            }
        }
        result
    }
}

impl Drop for RequestPermit {
    fn drop(&mut self) {
        // Also pace requests when their caller is cancelled during a fetch.
        self.state.ready_at = Instant::now() + self.delay;
    }
}

#[cfg(test)]
mod tests;

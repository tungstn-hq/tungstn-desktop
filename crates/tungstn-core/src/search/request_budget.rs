//! Shared pacing for background search work, including deferred decryption retries.

use std::{future::Future, sync::Arc};

use matrix_sdk::{Client, Error};

use crate::background_budget::{
    BackgroundLane, BudgetDenied, BudgetPermit, HomeserverBackgroundBudget,
};

#[cfg(test)]
const PAGE_DELAY: std::time::Duration = crate::background_budget::SEARCH_CRAWL_SPACING;

#[derive(Clone)]
pub(super) struct SearchRequestBudget {
    budget: Arc<HomeserverBackgroundBudget>,
}

impl Default for SearchRequestBudget {
    fn default() -> Self {
        Self::new(Arc::new(HomeserverBackgroundBudget::default()))
    }
}

impl SearchRequestBudget {
    pub(super) fn new(budget: Arc<HomeserverBackgroundBudget>) -> Self {
        Self { budget }
    }

    pub(super) fn shared(&self) -> &Arc<HomeserverBackgroundBudget> {
        &self.budget
    }

    async fn acquire(&self, homeserver: String) -> BudgetPermit {
        loop {
            match self
                .budget
                .acquire(homeserver.clone(), BackgroundLane::SearchCrawl)
                .await
            {
                Ok(permit) => return permit,
                Err(BudgetDenied::CircuitOpen { until }) => {
                    tokio::time::sleep_until(until).await;
                }
            }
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
            .acquire(HomeserverBackgroundBudget::origin_for_client(client))
            .await;
        let result = request.await;
        match &result {
            Ok(_) => permit.record_success(),
            Err(error) => {
                let _ = permit.record_sdk_error(error);
            }
        }
        result
    }
}

#[cfg(test)]
mod tests;

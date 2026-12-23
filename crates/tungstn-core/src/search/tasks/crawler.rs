use std::time::Duration;

mod lifecycle;
mod owner;
mod supervisor;
mod worker;

pub(in crate::search) use lifecycle::{
    PendingSearchCrawlerStart, SearchCrawlerBlock, SearchCrawlerEntries, SearchCrawlerEntry,
    SearchCrawlerRegistry, SearchCrawlerRetirement, SearchCrawlerRetirementDriver,
    SearchCrawlerRetirementOutcome,
};
pub(in crate::search) use owner::{
    SearchCrawlerCancellation, SearchCrawlerQueue, SearchCrawlerTask,
};
pub(in crate::search) use supervisor::SearchCrawlerRebuildReservation;

const CRAWLER_IDLE_DELAY: Duration = Duration::from_secs(15);
pub(in crate::search) const CRAWLER_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

#[cfg(test)]
mod crawler_tests;
#[cfg(test)]
mod integration_tests;

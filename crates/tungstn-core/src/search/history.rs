//! Bounded automatic history and explicit, resumable older-history indexing.

use std::future::Future;

use matrix_sdk::{
    Client, deserialized_responses::TimelineEvent, room::MessagesOptions, ruma::OwnedRoomId,
};

use super::{
    RoomCrawlCheckpoint, RoomCrawlPage, indexing, repository::SearchRepository,
    request_budget::SearchRequestBudget,
};
use crate::{
    error::{CoreError, Result},
    room::members,
};

mod persistence;
#[cfg(test)]
mod tests;

pub(super) const HISTORY_WINDOW_DAYS: u64 = 90;
pub(super) const HISTORY_WINDOW_MS: u64 = HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
pub(super) const MAX_AUTOMATIC_PAGES: u64 = 100;
const HISTORY_BATCH_SIZE: u32 = 200;

#[derive(Clone, Debug)]
pub(super) struct HistoryProgress {
    cutoff_ms: u64,
    pages: u64,
    stop_reason: Option<String>,
    older_token: Option<String>,
}

#[derive(Clone)]
pub(super) struct HistoryCrawler {
    pub(super) repository: SearchRepository,
    pub(super) requests: SearchRequestBudget,
}

impl HistoryCrawler {
    pub(super) async fn crawl_page(
        &self,
        client: &Client,
        client_id: &str,
        room_id: &str,
        include_older: bool,
        cancelled: impl Future<Output = ()>,
    ) -> Result<RoomCrawlPage> {
        let mut checkpoint = self.repository.load_checkpoint(client_id, room_id).await?;
        if checkpoint == RoomCrawlCheckpoint::Complete {
            return Ok(RoomCrawlPage::Complete);
        }
        let mut progress = self.repository.history_progress(client_id, room_id).await?;
        if !include_older && progress.stop_reason.is_some() {
            return Ok(RoomCrawlPage::Complete);
        }
        if include_older && progress.stop_reason.as_deref() != Some("manual") {
            if let Some(token) = progress.older_token.take() {
                checkpoint = if token.is_empty() {
                    RoomCrawlCheckpoint::Start
                } else {
                    RoomCrawlCheckpoint::From(token)
                };
            }
            // An interrupted explicit job must never turn into unlimited
            // automatic crawling after a restart.
            progress.stop_reason = Some("manual".to_owned());
            self.repository
                .save_history_progress(client_id, room_id, &checkpoint, &progress)
                .await?;
        }
        if !include_older && progress.pages >= MAX_AUTOMATIC_PAGES {
            progress.stop_reason = Some("budget".to_owned());
            self.repository
                .save_history_progress(client_id, room_id, &checkpoint, &progress)
                .await?;
            return Ok(RoomCrawlPage::Complete);
        }

        let room_id_parsed: OwnedRoomId = room_id.parse()?;
        let room = client
            .get_room(&room_id_parsed)
            .ok_or_else(|| CoreError::RoomNotFound(room_id.to_owned()))?;
        let mut options = MessagesOptions::backward();
        options.limit = HISTORY_BATCH_SIZE.into();
        if let RoomCrawlCheckpoint::From(token) = &checkpoint {
            options = options.from(Some(token.as_str()));
        }
        // Charge attempts before I/O: errors and restarts cannot reset the cap.
        progress.pages = progress.pages.saturating_add(1);
        self.repository
            .save_history_progress(client_id, room_id, &checkpoint, &progress)
            .await?;
        let (response, member_map) = tokio::select! {
            () = cancelled => return Ok(RoomCrawlPage::Complete),
            result = async {
                let needs_member_sync = !room.are_members_synced();
                let (response, member_map) = self
                    .requests
                    .run(client, async {
                        let response = room.messages(options).await?;
                        let member_map = if needs_member_sync {
                            Some(members::build_member_map_for_room(&room).await)
                        } else {
                            None
                        };
                        Ok((response, member_map))
                    })
                    .await?;
                let member_map = match member_map {
                    Some(map) => map,
                    None => members::build_member_map_for_room(&room).await,
                };
                Ok::<_, CoreError>((response, member_map))
            } => result?,
        };
        let raw_count = response.chunk.len();
        let has_old = !include_older
            && response
                .chunk
                .iter()
                .any(|event| event_timestamp(event).is_some_and(|ts| ts < progress.cutoff_ms));
        // Matrix pagination is topological. A single out-of-order timestamp
        // must not stop the crawl; stop only on an entirely older page.
        let all_old = has_old
            && response
                .chunk
                .iter()
                .all(|event| event_timestamp(event).is_some_and(|ts| ts < progress.cutoff_ms));
        if has_old && progress.older_token.is_none() {
            // Only end/sync tokens are portable as `from`. A response's start
            // token is not guaranteed to be accepted by every homeserver.
            progress.older_token = Some(match &checkpoint {
                RoomCrawlCheckpoint::From(token) => token.clone(),
                _ => String::new(), // replay from the latest visible event
            });
        }
        let mut events = indexing::project_history_page(&response.chunk);
        if !include_older {
            events.retain(|event| event.is_redacted || event.timestamp >= progress.cutoff_ms);
        }
        indexing::enrich_search_events_with_members(&mut events, &member_map);
        let indexed =
            indexing::apply_history(&self.repository, client_id, &room, &events, &response.chunk)
                .await?;
        let next = next_checkpoint(
            &checkpoint,
            &response.start,
            response.end,
            all_old,
            include_older,
            &mut progress,
        );
        self.repository
            .save_history_progress(client_id, room_id, &next, &progress)
            .await?;
        tracing::info!(client_id, room_id, checkpoint = super::room_crawl_checkpoint_label(&checkpoint), raw_event_count = raw_count,
            indexed_event_count = indexed, pages = progress.pages,
            stop_reason = ?progress.stop_reason, "Search history page indexed");
        Ok(
            if next == RoomCrawlCheckpoint::Complete
                || progress
                    .stop_reason
                    .as_deref()
                    .is_some_and(|r| r != "manual")
            {
                RoomCrawlPage::Complete
            } else {
                RoomCrawlPage::More
            },
        )
    }
}

fn event_timestamp(event: &TimelineEvent) -> Option<u64> {
    event.raw().get_field("origin_server_ts").ok().flatten()
}

fn next_checkpoint(
    previous: &RoomCrawlCheckpoint,
    start: &str,
    end: Option<String>,
    all_old: bool,
    include_older: bool,
    progress: &mut HistoryProgress,
) -> RoomCrawlCheckpoint {
    let skipped_history = !include_older && progress.older_token.is_some();
    if end.is_none() && !skipped_history {
        progress.stop_reason = None;
        return RoomCrawlCheckpoint::Complete;
    }
    let repeated = end.as_deref().is_some_and(|end| {
        end == start || matches!(previous, RoomCrawlCheckpoint::From(from) if from == end)
    });
    if repeated {
        progress.stop_reason = Some("stalled".to_owned());
    } else if !include_older && (all_old || end.is_none()) {
        progress.stop_reason = Some("age".to_owned());
    } else if !include_older && progress.pages >= MAX_AUTOMATIC_PAGES {
        progress.stop_reason = Some("budget".to_owned());
    }
    // Keep the first partially filtered page so an older-history job can
    // recover every omitted event, including events in mixed-age pages.
    let token = if progress
        .stop_reason
        .as_deref()
        .is_some_and(|r| r != "manual")
    {
        progress.older_token.clone().or(end)
    } else {
        end
    };
    RoomCrawlCheckpoint::From(token.unwrap_or_else(|| start.to_owned()))
}

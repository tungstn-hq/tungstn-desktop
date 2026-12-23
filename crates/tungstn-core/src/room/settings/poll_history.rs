use std::collections::{HashMap, HashSet};

use matrix_sdk::room::MessagesOptions;
use serde_json::Value;

use crate::error::Result;
use crate::room::{RoomPollHistoryEntry, RoomPollHistoryState};

use super::RoomSettings;

mod content;

use content::{poll_end_from_content, poll_history_entry_from_content, poll_response_from_content};

const POLL_HISTORY_BATCH_SIZE: u32 = 50;
const POLL_HISTORY_MAX_PAGES: usize = 20;
const POLL_HISTORY_MAX_DAYS: u64 = 30;

#[derive(Debug, Clone)]
struct PollResponseSummary {
    poll_event_id: String,
    sender_id: String,
    timestamp: u64,
    selections: Vec<String>,
}

#[derive(Debug, Clone)]
struct PollEndSummary {
    poll_event_id: String,
    results: HashMap<String, u64>,
}

fn apply_poll_responses(
    poll: &mut RoomPollHistoryEntry,
    responses: Option<&HashMap<String, PollResponseSummary>>,
) {
    let Some(responses) = responses else {
        return;
    };

    let answer_ids = poll
        .answers
        .iter()
        .map(|answer| answer.id.as_str())
        .collect::<HashSet<_>>();
    let mut counts = HashMap::<String, u64>::new();

    for response in responses.values() {
        for selection in &response.selections {
            if answer_ids.contains(selection.as_str()) {
                *counts.entry(selection.clone()).or_default() += 1;
            }
        }
    }

    poll.response_count = responses.len() as u64;
    for answer in &mut poll.answers {
        answer.vote_count = *counts.get(&answer.id).unwrap_or(&0);
    }
}

fn apply_poll_end_results(poll: &mut RoomPollHistoryEntry, end: Option<&PollEndSummary>) {
    let Some(end) = end else {
        return;
    };

    poll.has_ended = true;
    if end.results.is_empty() {
        return;
    }

    poll.response_count = end.results.values().copied().sum();
    for answer in &mut poll.answers {
        answer.vote_count = *end.results.get(&answer.id).unwrap_or(&0);
    }
}

fn poll_history_cutoff_ms() -> u64 {
    std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(
            POLL_HISTORY_MAX_DAYS * 24 * 60 * 60,
        ))
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

pub(super) async fn poll_history_state(settings: &RoomSettings) -> Result<RoomPollHistoryState> {
    let mut polls_by_id = HashMap::<String, RoomPollHistoryEntry>::new();
    let mut responses_by_poll = HashMap::<String, HashMap<String, PollResponseSummary>>::new();
    let mut ends_by_poll = HashMap::<String, PollEndSummary>::new();
    let mut from = None;
    let cutoff_ms = poll_history_cutoff_ms();

    for _ in 0..POLL_HISTORY_MAX_PAGES {
        let mut options = MessagesOptions::backward();
        options.limit = POLL_HISTORY_BATCH_SIZE.into();
        if let Some(token) = from.as_deref() {
            options = options.from(Some(token));
        }

        let response = settings.room.messages(options).await?;
        let mut reached_cutoff = false;

        for event in &response.chunk {
            let raw = event.raw();
            let event_type = raw.get_field::<String>("type").ok().flatten();
            let event_id = raw.get_field::<String>("event_id").ok().flatten();
            let sender_id = raw.get_field::<String>("sender").ok().flatten();
            let content = raw
                .get_field::<Value>("content")
                .ok()
                .flatten()
                .and_then(|value| value.as_object().cloned());
            let timestamp = event
                .timestamp
                .map(|timestamp| timestamp.0.into())
                .or_else(|| raw.get_field::<u64>("origin_server_ts").ok().flatten());

            if let Some(timestamp) = timestamp {
                reached_cutoff = reached_cutoff || timestamp < cutoff_ms;
            }

            let Some((event_type, event_id, sender_id, content, timestamp)) = event_type
                .zip(event_id)
                .zip(sender_id)
                .zip(content)
                .zip(timestamp)
                .map(
                    |((((event_type, event_id), sender_id), content), timestamp)| {
                        (event_type, event_id, sender_id, content, timestamp)
                    },
                )
            else {
                continue;
            };

            if let Some(entry) = poll_history_entry_from_content(
                &event_type,
                &event_id,
                &sender_id,
                timestamp,
                &content,
            ) {
                polls_by_id.entry(entry.event_id.clone()).or_insert(entry);
                continue;
            }

            if let Some(response) =
                poll_response_from_content(&event_type, &sender_id, timestamp, &content)
            {
                let sender_responses = responses_by_poll
                    .entry(response.poll_event_id.clone())
                    .or_default();
                let should_replace = sender_responses
                    .get(&response.sender_id)
                    .map(|existing| existing.timestamp <= response.timestamp)
                    .unwrap_or(true);
                if should_replace {
                    sender_responses.insert(response.sender_id.clone(), response);
                }
                continue;
            }

            if let Some(end) = poll_end_from_content(&event_type, &content) {
                ends_by_poll.entry(end.poll_event_id.clone()).or_insert(end);
            }
        }

        from = response.end;
        if from.is_none() || reached_cutoff {
            break;
        }
    }

    let mut polls = polls_by_id.into_values().collect::<Vec<_>>();
    for poll in &mut polls {
        apply_poll_responses(poll, responses_by_poll.get(&poll.event_id));
        apply_poll_end_results(poll, ends_by_poll.get(&poll.event_id));
    }

    polls.sort_by(|left, right| {
        right
            .timestamp
            .cmp(&left.timestamp)
            .then_with(|| right.event_id.cmp(&left.event_id))
    });
    polls.dedup_by(|left, right| left.event_id == right.event_id);

    Ok(RoomPollHistoryState {
        is_supported: true,
        polls,
    })
}

#[cfg(test)]
mod poll_history_tests;

use std::{collections::HashSet, sync::Arc};

use matrix_sdk_ui::{
    eyeball_im::VectorDiff,
    timeline::{
        EventSendState, EventTimelineItem, TimelineEventItemId, TimelineItem, TimelineItemContent,
        VirtualTimelineItem,
    },
};

use crate::timeline::{
    EventContent, EventStatus, LocalSendState, TimelineEventData, TimelineItemData,
};

use super::converted::{ConvertedTimelineEvent, ConvertedTimelineItem};
use super::send_failure::{describe_sdk_send_failure, describe_stale_local_echo};

mod content;
mod mirror;
pub(super) mod reply_relations;
mod state;
mod thread_redactions;
pub(super) use thread_redactions::{ThreadChanges, ThreadRelations, redact_thread_row};
#[cfg(test)]
mod tests;

use content::{
    ConvertedContent, LOCAL_ECHO_STALE_ERROR_MESSAGE, build_reaction_groups,
    collect_non_ready_profile_senders, convert_reply_details, convert_sdk_content,
    is_chat_visible_sdk_content, local_echo_has_timed_out, resolve_sender_profile,
};
pub(in crate::timeline_manager) use content::{
    SenderProfileMap, should_hide_sdk_content, timeline_event_filter,
};
pub(super) use mirror::SdkTimelineMirror;

#[cfg(test)]
use content::{LOCAL_ECHO_STALE_TIMEOUT_MS, unable_to_decrypt_content};
#[cfg(test)]
use state::{actor_name, format_other_state, member_name, with_reason};

pub(super) struct SdkTimelineItemMapper<'a> {
    timeline_item_id_scope: &'a str,
    own_user_id: &'a str,
    member_map: &'a SenderProfileMap,
}

impl<'a> SdkTimelineItemMapper<'a> {
    pub(super) fn new(
        timeline_item_id_scope: &'a str,
        own_user_id: &'a str,
        member_map: &'a SenderProfileMap,
    ) -> Self {
        Self {
            timeline_item_id_scope,
            own_user_id,
            member_map,
        }
    }

    pub(super) fn convert(&self, item: &Arc<TimelineItem>) -> Option<ConvertedTimelineItem> {
        let timeline_item_id =
            bridge_timeline_item_id(self.timeline_item_id_scope, &item.unique_id().0);
        if let Some(event) = item.as_event() {
            return convert_sdk_event_item(
                timeline_item_id,
                event,
                self.own_user_id,
                self.member_map,
            )
            .map(ConvertedTimelineItem::Event);
        }

        let virtual_item = item.as_virtual()?;
        Some(ConvertedTimelineItem::Virtual(convert_sdk_virtual_item(
            timeline_item_id,
            virtual_item,
        )))
    }
}

/// Resolve targeted local `room.get_member_no_sync(...)` fallback profiles only
/// for unique senders whose SDK `sender_profile` is not `Ready` (top-level,
/// embedded `in_reply_to`, and `thread_summary.latest_event`).
///
/// When `recheck_cached` is `false`, senders already present in `member_map` or
/// `misses` are skipped to avoid redundant SQLite reads on live diffs.
/// When `recheck_cached` is `true` (after `ProjectionControl::MembersSynced`),
/// `misses` is cleared and every currently non-`Ready` sender is re-queried.
///
/// Returns `true` if any resolved fallback profile in `member_map` changed.
pub(super) async fn resolve_missing_sender_profiles<'a, I>(
    room: &matrix_sdk::Room,
    events: I,
    member_map: &mut SenderProfileMap,
    misses: &mut HashSet<String>,
    recheck_cached: bool,
) -> bool
where
    I: IntoIterator<Item = &'a EventTimelineItem>,
{
    if recheck_cached {
        misses.clear();
    }
    let mut needed = HashSet::new();
    for event in events {
        collect_non_ready_profile_senders(event, &mut needed);
    }
    if needed.is_empty() {
        return false;
    }

    let mut changed = false;
    for user_id in needed {
        let user_id_str = user_id.as_str();
        if !recheck_cached && (member_map.contains_key(user_id_str) || misses.contains(user_id_str))
        {
            continue;
        }
        match room.get_member_no_sync(&user_id).await {
            Ok(Some(member)) => {
                let name = member
                    .display_name()
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| user_id_str.to_owned());
                let avatar = member
                    .avatar_url()
                    .and_then(|url| crate::media::validated_mxc(url.as_str()).map(str::to_owned));
                let next_entry = (name, avatar);
                let previous = member_map
                    .get(user_id_str)
                    .cloned()
                    .unwrap_or_else(|| (user_id_str.to_owned(), None));
                if previous != next_entry {
                    changed = true;
                }
                misses.remove(user_id_str);
                member_map.insert(user_id_str.to_owned(), next_entry);
            }
            Ok(None) => {
                misses.insert(user_id_str.to_owned());
            }
            Err(error) => {
                tracing::debug!(
                    room_id = %room.room_id(),
                    user_id = %user_id,
                    "Failed local get_member_no_sync lookup for timeline sender profile: {error}"
                );
                misses.insert(user_id_str.to_owned());
            }
        }
    }
    changed
}

/// Drop targeted cache entries for users whose profile or membership changed on
/// the live tail so embedded replies/thread previews pick up fresh names.
pub(super) fn invalidate_cached_member_profiles_for_live_diffs(
    diffs: &[VectorDiff<Arc<TimelineItem>>],
    member_map: &mut SenderProfileMap,
    misses: &mut HashSet<String>,
) {
    let mut invalidate = |item: &TimelineItem| {
        let Some(event) = item.as_event() else {
            return;
        };
        let user_id = match event.content() {
            TimelineItemContent::ProfileChange(change) => Some(change.user_id().as_str()),
            TimelineItemContent::MembershipChange(change) => Some(change.user_id().as_str()),
            _ => None,
        };
        if let Some(user_id) = user_id {
            member_map.remove(user_id);
            misses.remove(user_id);
        }
    };
    for diff in diffs {
        match diff {
            VectorDiff::PushBack { value } => invalidate(value),
            VectorDiff::Append { values } => {
                for value in values {
                    invalidate(value);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
fn convert_sdk_item(
    item: &Arc<TimelineItem>,
    timeline_item_id_scope: &str,
    own_user_id: &str,
    member_map: &SenderProfileMap,
) -> Option<ConvertedTimelineItem> {
    SdkTimelineItemMapper::new(timeline_item_id_scope, own_user_id, member_map).convert(item)
}

pub(super) fn timeline_item_id_scope(client_id: &str, room_id: &str, generation: u64) -> String {
    format!("{client_id}:{room_id}:{generation}:")
}

fn bridge_timeline_item_id(scope: &str, sdk_timeline_item_id: &str) -> String {
    // matrix-sdk-ui unique IDs are scoped to a Timeline instance; the renderer
    // reuses one tree across rooms, so the bridge scopes IDs before emitting.
    format!("{scope}{sdk_timeline_item_id}")
}

pub(super) fn timeline_boundary_item_ids(
    items: &matrix_sdk_ui::eyeball_im::Vector<Arc<TimelineItem>>,
    scope: &str,
) -> (Option<String>, Option<String>) {
    let first = items
        .iter()
        .next()
        .map(|item| bridge_timeline_item_id(scope, &item.unique_id().0));
    let last = items
        .iter()
        .next_back()
        .map(|item| bridge_timeline_item_id(scope, &item.unique_id().0));
    (first, last)
}

pub(super) struct SdkVisibleEventSnapshot {
    pub(super) visible_event_ids: Vec<String>,
    pub(super) hidden_event_count: usize,
}

pub(super) fn sdk_visible_event_snapshot(
    items: &matrix_sdk_ui::eyeball_im::Vector<Arc<TimelineItem>>,
    include_state_events: bool,
) -> SdkVisibleEventSnapshot {
    let mut visible_event_ids = Vec::new();
    let mut hidden_event_count = 0usize;
    for item in items {
        let Some(event) = item.as_event() else {
            continue;
        };
        let is_visible = if include_state_events {
            !should_hide_sdk_content(event.content())
        } else {
            is_chat_visible_sdk_content(event.content())
        };
        if is_visible {
            visible_event_ids.push(item.unique_id().0.clone());
        } else {
            hidden_event_count += 1;
        }
    }
    SdkVisibleEventSnapshot {
        visible_event_ids,
        hidden_event_count,
    }
}

fn convert_sdk_virtual_item(
    timeline_item_id: String,
    item: &VirtualTimelineItem,
) -> TimelineItemData {
    match item {
        VirtualTimelineItem::DateDivider(timestamp) => TimelineItemData::DateDivider {
            timeline_item_id,
            timestamp: timestamp.0.into(),
        },
        VirtualTimelineItem::ReadMarker => TimelineItemData::ReadMarker { timeline_item_id },
        VirtualTimelineItem::TimelineStart => TimelineItemData::TimelineStart { timeline_item_id },
    }
}

fn convert_sdk_event_item(
    timeline_item_id: String,
    event: &EventTimelineItem,
    own_user_id: &str,
    member_map: &SenderProfileMap,
) -> Option<ConvertedTimelineEvent> {
    let event_id = match event.identifier() {
        TimelineEventItemId::EventId(event_id) => event_id.to_string(),
        TimelineEventItemId::TransactionId(transaction_id) => {
            format!("$local:{transaction_id}")
        }
    };
    let is_local_echo = event.is_local_echo();
    let local_transaction_id = event.transaction_id().map(|txn| txn.to_string());
    let local_sent_event_id = if is_local_echo {
        event.event_id().map(|event_id| event_id.to_string())
    } else {
        None
    };

    let sender_id = event.sender().to_string();
    let (sender_name, sender_avatar_url) =
        resolve_sender_profile(&sender_id, event.sender_profile(), member_map);

    let local_created_at = event.local_created_at();
    let timestamp: u64 = local_created_at
        .unwrap_or_else(|| event.timestamp())
        .0
        .into();
    let raw_json: Option<serde_json::Value> = event
        .original_json()
        .and_then(|raw| serde_json::from_str(raw.json().get()).ok());
    let remote_transaction_id = if is_local_echo {
        None
    } else {
        raw_json
            .as_ref()
            .and_then(|raw| raw.get("unsigned"))
            .and_then(|unsigned| unsigned.get("transaction_id"))
            .and_then(serde_json::Value::as_str)
            .map(ToOwned::to_owned)
    };
    if should_hide_sdk_content(event.content()) {
        return None;
    }

    let local_send_state = if is_local_echo {
        Some(match event.send_state() {
            Some(EventSendState::SendingFailed {
                error,
                is_recoverable,
            }) => LocalSendState::Error {
                message: error.to_string(),
                is_recoverable: *is_recoverable,
                failure: Some(describe_sdk_send_failure(error, *is_recoverable)),
            },
            Some(EventSendState::Sent { event_id }) => LocalSendState::Sent {
                event_id: event_id.to_string(),
            },
            Some(EventSendState::NotSentYet { progress: None })
                if local_echo_has_timed_out(local_created_at) =>
            {
                LocalSendState::Error {
                    message: LOCAL_ECHO_STALE_ERROR_MESSAGE.to_string(),
                    is_recoverable: false,
                    failure: Some(describe_stale_local_echo()),
                }
            }
            _ => LocalSendState::Sending,
        })
    } else {
        None
    };
    let status = match &local_send_state {
        Some(LocalSendState::Error { message, .. }) => EventStatus::Error {
            message: message.clone(),
        },
        Some(LocalSendState::Sent { .. }) => EventStatus::Sent,
        Some(LocalSendState::Sending) => EventStatus::Sending,
        None => EventStatus::Synced,
    };

    let reply_details = convert_reply_details(event.content(), own_user_id, member_map);
    let ConvertedContent {
        mut content,
        is_redacted,
        reply_to_event_id,
        is_edited,
        mentioned_user_ids,
        room_mention,
    } = convert_sdk_content(event.content(), own_user_id, &sender_id, &sender_name);
    let reactions = build_reaction_groups(event.reactions(), own_user_id);
    if let EventContent::RtcNotification { sender_ts, .. } = &mut content {
        *sender_ts = raw_json
            .as_ref()
            .and_then(|raw| raw.get("content"))
            .and_then(|raw_content| raw_content.get("sender_ts"))
            .and_then(serde_json::Value::as_u64);
    }

    Some(ConvertedTimelineEvent {
        data: TimelineEventData {
            timeline_item_id,
            event_or_transaction_id: event_id,
            remote_event_id: event.event_id().map(|event_id| event_id.to_string()),
            transaction_id: local_transaction_id.clone(),
            is_remote: event.is_remote_event(),
            local_send_state,
            sender_id,
            sender_name,
            sender_avatar_url,
            timestamp,
            content,
            status,
            is_edited,
            reactions,
            reply_to_event_id,
            thread_root_event_id: event.content().thread_root().map(|root| root.to_string()),
            thread_reply_count: event
                .content()
                .thread_summary()
                .map(|summary| summary.num_replies),
            latest_thread_reply: event.content().thread_summary().map(|summary| {
                content::convert_embedded_details(&summary.latest_event, own_user_id, member_map)
            }),
            reply_details,
            is_redacted,
            mentioned_user_ids,
            room_mention,
            raw_json,
        },
        is_local_echo,
        local_transaction_id,
        local_sent_event_id,
        remote_transaction_id,
    })
}

pub(super) fn root_content(
    content: &matrix_sdk_ui::timeline::TimelineItemContent,
    row: &TimelineEventData,
    own_user_id: &str,
) -> crate::timeline::EventContent {
    convert_sdk_content(content, own_user_id, &row.sender_id, &row.sender_name).content
}

/// The event cache wraps both the relations request and terminal root lookup in
/// PaginationError. Preserve the homeserver's typed status for the reader.
pub(super) fn thread_page_error(error: matrix_sdk_ui::timeline::Error) -> crate::error::CoreError {
    if let matrix_sdk_ui::timeline::Error::EventCacheError(
        matrix_sdk::event_cache::EventCacheError::PaginationError(ref cause),
    ) = error
        && let Some(server) = cause.as_client_api_error()
    {
        return crate::error::matrix_client_error(server);
    }
    error.into()
}

/// The SDK turns a /context 404 into this typed paginator error. Preserve that
/// authoritative result at the bridge instead of flattening it into a retryable
/// transport failure; other timeline errors keep their existing projection.
pub(super) fn timeline_open_error(
    error: matrix_sdk_ui::timeline::Error,
) -> crate::error::CoreError {
    use matrix_sdk::{event_cache::EventCacheError, paginators::PaginatorError};
    if let matrix_sdk_ui::timeline::Error::EventCacheError(
        EventCacheError::InitialPaginationError(PaginatorError::EventNotFound(event_id)),
    ) = &error
    {
        return crate::error::CoreError::MatrixApi {
            kind: "M_NOT_FOUND".to_owned(),
            code: Some("404".to_owned()),
            msg: format!("Timeline event {event_id} is unavailable"),
        };
    }
    error.into()
}

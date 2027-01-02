use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use matrix_sdk::{
    Room as MatrixRoom, RoomState,
    ruma::{
        EventId, OwnedEventId, OwnedUserId,
        events::{
            StateEventContentChange,
            ignored_user_list::IgnoredUserListEventContent,
            receipt::{Receipt, ReceiptThread, ReceiptType as StoredReceiptType},
        },
    },
};
use matrix_sdk_ui::{
    eyeball_im::VectorDiff,
    timeline::{EventTimelineItem, TimelineDetails, TimelineItem, TimelineItemContent},
};
use parking_lot::Mutex;
use tungstn_ipc_types::{
    TimelineEventReadReceipts, TimelineEventReadReceiptsPage, TimelineReadReceiptDelta,
    TimelineReadReceiptEntry, TimelineView,
};

use super::{
    TimelineManager, sdk_adapter::should_hide_sdk_content, session::TimelineSessionHandle,
};
use crate::error::{CoreError, Result};

/// Maximum number of readers returned inline in `TimelineSubscription.read_receipts`
/// and `AppEvent::TimelineReadReceiptsUpdated`.
pub(crate) const MAX_INLINE_READ_RECEIPTS: usize = 8;

/// Default page size for `get_event_read_receipts`.
pub(crate) const DEFAULT_READ_RECEIPTS_PAGE_LIMIT: u32 = 50;

/// Minimum allowed server-side page size for `get_event_read_receipts`.
pub(crate) const MIN_READ_RECEIPTS_PAGE_LIMIT: u32 = 1;

/// Maximum allowed server-side page size for `get_event_read_receipts`.
pub(crate) const MAX_READ_RECEIPTS_PAGE_LIMIT: u32 = 100;

/// Cached `(display_name, validated_mxc_avatar_url)` per user ID, including negative misses `(None, None)`.
#[derive(Debug, Default)]
pub(super) struct ReceiptProfileCache {
    profiles: HashMap<String, (Option<String>, Option<String>)>,
}

impl ReceiptProfileCache {
    #[cfg(test)]
    pub(super) fn from_member_map(member_map: &HashMap<String, (String, Option<String>)>) -> Self {
        let profiles = member_map
            .iter()
            .map(|(user_id, (name, avatar_url))| {
                let display_name = (!name.is_empty() && name != user_id).then(|| name.clone());
                let avatar_url = sanitize_avatar_mxc(avatar_url.as_deref());
                (user_id.clone(), (display_name, avatar_url))
            })
            .collect();
        Self { profiles }
    }

    pub(super) fn get(&self, user_id: &str) -> Option<(Option<String>, Option<String>)> {
        self.profiles.get(user_id).cloned()
    }

    pub(super) fn insert(
        &mut self,
        user_id: String,
        display_name: Option<String>,
        avatar_url: Option<String>,
    ) {
        let display_name = sanitize_display_name(display_name.as_deref());
        let avatar_url = sanitize_avatar_mxc(avatar_url.as_deref());
        self.profiles.insert(user_id, (display_name, avatar_url));
    }

    /// Drop cached negative misses `(None, None)` while retaining positive
    /// entries so subsequent projections re-query the local state store after
    /// room members finish syncing.
    pub(super) fn clear_negative_misses(&mut self) {
        self.profiles
            .retain(|_, (display_name, avatar_url)| display_name.is_some() || avatar_url.is_some());
    }

    /// Observe a timeline item to keep cached profiles fresh without network calls.
    ///
    /// When `is_live_tail` is `true` (live `PushBack`/`Append`), observed `ProfileChange`,
    /// `MembershipChange`, and `Ready(sender_profile)` updates may overwrite existing entries.
    /// When `is_live_tail` is `false` (initial snapshot or back-paginated history), we only
    /// populate missing or negative-miss `(None, None)` entries so historical events never
    /// clobber newer current member profiles.
    pub(super) fn observe_timeline_item(&mut self, item: &TimelineItem, is_live_tail: bool) {
        let Some(event) = item.as_event() else {
            return;
        };

        if is_live_tail {
            match event.content() {
                TimelineItemContent::ProfileChange(change) => {
                    let user_id = change.user_id().as_str();
                    let entry = self
                        .profiles
                        .entry(user_id.to_owned())
                        .or_insert((None, None));
                    if let Some(dn) = change.displayname_change() {
                        entry.0 = sanitize_display_name(dn.new.as_deref());
                    }
                    if let Some(av) = change.avatar_url_change() {
                        entry.1 = sanitize_avatar_mxc(av.new.as_deref().map(|uri| uri.as_str()));
                    }
                }
                TimelineItemContent::MembershipChange(change) => {
                    if let StateEventContentChange::Original { content, .. } = change.content() {
                        let user_id = change.user_id().to_string();
                        let display_name = sanitize_display_name(content.displayname.as_deref());
                        let avatar_url = sanitize_avatar_mxc(
                            content.avatar_url.as_deref().map(|uri| uri.as_str()),
                        );
                        self.profiles.insert(user_id, (display_name, avatar_url));
                    }
                }
                _ => {}
            }
        }

        if let TimelineDetails::Ready(profile) = event.sender_profile() {
            let user_id = event.sender().as_str();
            let should_update = is_live_tail
                || match self.profiles.get(user_id) {
                    None => true,
                    Some((None, None)) => {
                        profile.display_name.is_some() || profile.avatar_url.is_some()
                    }
                    Some(_) => false,
                };
            if should_update {
                let display_name = sanitize_display_name(profile.display_name.as_deref());
                let avatar_url =
                    sanitize_avatar_mxc(profile.avatar_url.as_deref().map(|uri| uri.as_str()));
                self.profiles
                    .insert(user_id.to_owned(), (display_name, avatar_url));
            }
        }
    }

    pub(super) fn observe_sdk_diffs(&mut self, diffs: &[VectorDiff<Arc<TimelineItem>>]) {
        for diff in diffs {
            match diff {
                VectorDiff::PushBack { value } => self.observe_timeline_item(value, true),
                VectorDiff::Append { values } => {
                    for value in values {
                        self.observe_timeline_item(value, true);
                    }
                }
                VectorDiff::Set { value, .. }
                | VectorDiff::Insert { value, .. }
                | VectorDiff::PushFront { value } => {
                    self.observe_timeline_item(value, false);
                }
                VectorDiff::Reset { values } => {
                    for value in values {
                        self.observe_timeline_item(value, false);
                    }
                }
                VectorDiff::Clear
                | VectorDiff::Remove { .. }
                | VectorDiff::PopBack
                | VectorDiff::PopFront
                | VectorDiff::Truncate { .. } => {}
            }
        }
    }
}

fn sanitize_display_name(display_name: Option<&str>) -> Option<String> {
    display_name
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

pub(super) fn sanitize_avatar_mxc(avatar_url: Option<&str>) -> Option<String> {
    avatar_url
        .and_then(crate::media::validated_mxc)
        .map(str::to_owned)
}

fn is_synthetic_local_event_id(event_id: &str) -> bool {
    event_id.starts_with("$local:")
}

pub(super) fn clamp_read_receipts_page_limit(limit: Option<u32>) -> u32 {
    limit
        .unwrap_or(DEFAULT_READ_RECEIPTS_PAGE_LIMIT)
        .clamp(MIN_READ_RECEIPTS_PAGE_LIMIT, MAX_READ_RECEIPTS_PAGE_LIMIT)
}

/// Deterministic total order for public read receipts:
/// 1. `timestamp_ms` descending (`Some` newest first; `None` after all `Some`)
/// 2. `user_id` ascending (lexicographic)
pub(super) fn compare_receipt_order(
    left_ts: Option<u64>,
    left_user_id: &str,
    right_ts: Option<u64>,
    right_user_id: &str,
) -> Ordering {
    match (left_ts, right_ts) {
        (Some(left), Some(right)) => right.cmp(&left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
    .then_with(|| left_user_id.cmp(right_user_id))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct EligibleReceipt {
    pub(super) user_id: OwnedUserId,
    pub(super) timestamp_ms: Option<u64>,
}

/// Filter and deterministically sort public receipts for a single remote event.
///
/// Excludes:
/// - `own_user_id` (defense-in-depth)
/// - `event_sender_id` (suppresses implicit sender self-receipts)
/// - `ignored_users` (applied before counting and inline capping)
/// - `private_only_users` (defense-in-depth against `m.read.private` leaking into
///   `matrix-sdk-ui`'s live `EventTimelineItem::read_receipts()` map)
pub(super) fn filter_and_sort_receipts<'a, I>(
    receipts: I,
    own_user_id: &str,
    event_sender_id: &str,
    ignored_users: &HashSet<String>,
    private_only_users: &HashSet<String>,
) -> Vec<EligibleReceipt>
where
    I: IntoIterator<Item = (&'a OwnedUserId, &'a Receipt)>,
{
    let mut eligible: Vec<EligibleReceipt> = receipts
        .into_iter()
        .filter_map(|(user_id, receipt)| {
            let uid = user_id.as_str();
            if uid == own_user_id
                || uid == event_sender_id
                || ignored_users.contains(uid)
                || private_only_users.contains(uid)
            {
                return None;
            }
            Some(EligibleReceipt {
                user_id: user_id.clone(),
                timestamp_ms: receipt.ts.map(|ts| u64::from(ts.0)),
            })
        })
        .collect();

    eligible.sort_by(|left, right| {
        compare_receipt_order(
            left.timestamp_ms,
            left.user_id.as_str(),
            right.timestamp_ms,
            right.user_id.as_str(),
        )
    });
    eligible
}

/// Defense-in-depth check against `m.read.private` receipts leaking into
/// `EventTimelineItem::read_receipts()` during live sync (pure local state store, zero network).
///
/// Returns users who have a stored `m.read.private` receipt on `event_id` without a
/// corresponding public `m.read` receipt on `event_id` in the same receipt thread.
async fn private_only_readers_for_event<'a, I>(
    room: &MatrixRoom,
    event_id: &EventId,
    own_user_id: &str,
    raw_receipts: I,
) -> HashSet<String>
where
    I: IntoIterator<Item = (&'a OwnedUserId, &'a Receipt)>,
{
    let mut threads: Vec<&ReceiptThread> = Vec::new();
    for (user_id, receipt) in raw_receipts {
        if user_id.as_str() == own_user_id {
            continue;
        }
        if !threads.contains(&&receipt.thread) {
            threads.push(&receipt.thread);
        }
    }

    let mut private_only = HashSet::new();
    for thread in threads {
        let private_readers = match room
            .load_event_receipts(StoredReceiptType::ReadPrivate, thread, event_id)
            .await
        {
            Ok(readers) => readers,
            Err(error) => {
                tracing::debug!(
                    room_id = %room.room_id(),
                    event_id = %event_id,
                    "Failed local load_event_receipts(ReadPrivate) check: {error}"
                );
                continue;
            }
        };
        let non_own_private: Vec<OwnedUserId> = private_readers
            .into_iter()
            .map(|(uid, _)| uid)
            .filter(|uid| uid.as_str() != own_user_id)
            .collect();
        if non_own_private.is_empty() {
            continue;
        }
        let public_readers: HashSet<OwnedUserId> = match room
            .load_event_receipts(StoredReceiptType::Read, thread, event_id)
            .await
        {
            Ok(readers) => readers.into_iter().map(|(uid, _)| uid).collect(),
            Err(_) => HashSet::new(),
        };
        for uid in non_own_private {
            if !public_readers.contains(&uid) {
                private_only.insert(uid.to_string());
            }
        }
    }

    private_only
}

/// Compute minimal per-event read-receipt deltas between two projected maps.
///
/// Emits `receipts: None` when all eligible receipts move off an event, and
/// `receipts: Some(...)` when an event's receipts are added or changed.
/// Results are deterministically ordered by `event_id`.
pub(super) fn diff_read_receipts(
    previous: &HashMap<String, TimelineEventReadReceipts>,
    next: &HashMap<String, TimelineEventReadReceipts>,
) -> Vec<TimelineReadReceiptDelta> {
    let mut deltas = Vec::new();

    for (event_id, next_receipts) in next {
        if previous.get(event_id) != Some(next_receipts) {
            deltas.push(TimelineReadReceiptDelta {
                event_id: event_id.clone(),
                receipts: Some(next_receipts.clone()),
            });
        }
    }

    for event_id in previous.keys() {
        if !next.contains_key(event_id) {
            deltas.push(TimelineReadReceiptDelta {
                event_id: event_id.clone(),
                receipts: None,
            });
        }
    }

    deltas.sort_by(|left, right| left.event_id.cmp(&right.event_id));
    deltas
}

/// Read the account's cached `m.ignored_user_list` strictly from the local state store (zero network).
pub(super) async fn load_ignored_users_no_sync(room: &MatrixRoom) -> HashSet<String> {
    match room
        .client()
        .account()
        .account_data::<IgnoredUserListEventContent>()
        .await
    {
        Ok(Some(raw)) => match raw.deserialize() {
            Ok(content) => content
                .ignored_users
                .into_keys()
                .map(|user_id| user_id.to_string())
                .collect(),
            Err(error) => {
                tracing::debug!(
                    room_id = %room.room_id(),
                    "Ignoring malformed m.ignored_user_list account data: {error}"
                );
                HashSet::new()
            }
        },
        Ok(None) => HashSet::new(),
        Err(error) => {
            tracing::debug!(
                room_id = %room.room_id(),
                "Failed to read cached m.ignored_user_list account data: {error}"
            );
            HashSet::new()
        }
    }
}

async fn resolve_profile_no_sync(
    room: &MatrixRoom,
    profile_cache: &Arc<Mutex<ReceiptProfileCache>>,
    user_id: &OwnedUserId,
) -> (Option<String>, Option<String>) {
    if let Some(cached) = profile_cache.lock().get(user_id.as_str()) {
        return cached;
    }

    let resolved = match room.get_member_no_sync(user_id).await {
        Ok(Some(member)) => {
            let display_name = sanitize_display_name(member.display_name());
            let avatar_url = sanitize_avatar_mxc(member.avatar_url().map(|uri| uri.as_str()));
            (display_name, avatar_url)
        }
        Ok(None) => (None, None),
        Err(error) => {
            tracing::debug!(
                room_id = %room.room_id(),
                user_id = %user_id,
                "Failed local get_member_no_sync lookup for read receipt profile: {error}"
            );
            (None, None)
        }
    };

    // Cache both hits and negative misses `(None, None)` so missing users are never re-queried.
    profile_cache
        .lock()
        .insert(user_id.to_string(), resolved.0.clone(), resolved.1.clone());
    resolved
}

async fn resolve_receipt_entries(
    eligible: &[EligibleReceipt],
    room: &MatrixRoom,
    profile_cache: &Arc<Mutex<ReceiptProfileCache>>,
) -> Vec<TimelineReadReceiptEntry> {
    let mut entries = Vec::with_capacity(eligible.len());
    for item in eligible {
        let (display_name, avatar_url) =
            resolve_profile_no_sync(room, profile_cache, &item.user_id).await;
        entries.push(TimelineReadReceiptEntry {
            user_id: item.user_id.to_string(),
            display_name,
            avatar_url,
            timestamp_ms: item.timestamp_ms,
        });
    }
    entries
}

/// Project bounded inline public read receipts for every remote visible event in a timeline.
pub(super) async fn project_timeline_read_receipts<'a, I>(
    events: I,
    room: &MatrixRoom,
    own_user_id: &str,
    ignored_users: &HashSet<String>,
    profile_cache: &Arc<Mutex<ReceiptProfileCache>>,
) -> HashMap<String, TimelineEventReadReceipts>
where
    I: IntoIterator<Item = &'a EventTimelineItem>,
{
    let mut receipts_by_event = HashMap::new();

    for event in events {
        if !event.is_remote_event() || should_hide_sdk_content(event.content()) {
            continue;
        }
        let Some(event_id) = event.event_id() else {
            continue;
        };
        if is_synthetic_local_event_id(event_id.as_str()) {
            continue;
        }
        let raw_receipts = event.read_receipts();
        if raw_receipts.is_empty() {
            continue;
        }

        let private_only =
            private_only_readers_for_event(room, event_id, own_user_id, raw_receipts.iter()).await;
        let eligible = filter_and_sort_receipts(
            raw_receipts.iter(),
            own_user_id,
            event.sender().as_str(),
            ignored_users,
            &private_only,
        );
        if eligible.is_empty() {
            continue;
        }

        let total_count = u32::try_from(eligible.len()).unwrap_or(u32::MAX);
        let inline_len = eligible.len().min(MAX_INLINE_READ_RECEIPTS);
        let readers = resolve_receipt_entries(&eligible[..inline_len], room, profile_cache).await;

        receipts_by_event.insert(
            event_id.to_string(),
            TimelineEventReadReceipts {
                readers,
                total_count,
            },
        );
    }

    receipts_by_event
}

/// Paginate the full eligible public read-receipt list for a single remote timeline event.
pub(super) async fn paginate_event_read_receipts(
    event: &EventTimelineItem,
    room: &MatrixRoom,
    own_user_id: &str,
    ignored_users: &HashSet<String>,
    profile_cache: &Arc<Mutex<ReceiptProfileCache>>,
    offset: u32,
    limit: Option<u32>,
) -> TimelineEventReadReceiptsPage {
    let clamped_limit = clamp_read_receipts_page_limit(limit);
    let raw_receipts = event.read_receipts();
    let private_only = match event.event_id() {
        Some(event_id) => {
            private_only_readers_for_event(room, event_id, own_user_id, raw_receipts.iter()).await
        }
        None => HashSet::new(),
    };
    let eligible = filter_and_sort_receipts(
        raw_receipts.iter(),
        own_user_id,
        event.sender().as_str(),
        ignored_users,
        &private_only,
    );
    let total_len = eligible.len();
    let total_count = u32::try_from(total_len).unwrap_or(u32::MAX);
    let start = usize::try_from(offset).unwrap_or(usize::MAX).min(total_len);
    let end = start.saturating_add(clamped_limit as usize).min(total_len);
    let has_more = end < total_len;
    let readers = resolve_receipt_entries(&eligible[start..end], room, profile_cache).await;

    TimelineEventReadReceiptsPage {
        readers,
        total_count,
        has_more,
    }
}

impl TimelineManager {
    /// Load a paginated slice of public read receipts for an event in an active timeline view.
    ///
    /// Strictly validates:
    /// - non-synthetic Matrix `OwnedEventId` (rejects `$local:*` and malformed IDs)
    /// - active session matching `view` and `generation`
    /// - room is `Joined`
    /// - event is a remote, visible item inside the active timeline view
    /// - server-side `limit` clamped to `1..=100` (default `50`)
    /// - zero network calls (`room.get_member_no_sync` + local state store only)
    pub async fn get_event_read_receipts(
        &self,
        view: &TimelineView,
        generation: u64,
        event_id: &str,
        offset: u32,
        limit: Option<u32>,
    ) -> Result<TimelineEventReadReceiptsPage> {
        if is_synthetic_local_event_id(event_id) {
            return Err(CoreError::msg(
                "Cannot load read receipts for a local echo event",
            ));
        }
        let target_id: OwnedEventId = event_id.parse()?;
        let session = self
            .sessions
            .with_active(view, |active, session| {
                (active.value() == generation).then(|| session.handle())
            })
            .flatten()
            .ok_or_else(|| CoreError::msg("Timeline view was superseded"))?;

        tokio::select! {
            biased;
            () = session.retirement.cancelled() => Err(CoreError::msg("Timeline view was closed")),
            result = self.load_event_read_receipts(&session, view, &target_id, offset, limit) => result,
        }
    }

    async fn load_event_read_receipts(
        &self,
        session: &TimelineSessionHandle,
        view: &TimelineView,
        target_id: &EventId,
        offset: u32,
        limit: Option<u32>,
    ) -> Result<TimelineEventReadReceiptsPage> {
        let room = &session.room;
        if room.state() != RoomState::Joined {
            return Err(CoreError::msg(
                "Cannot load read receipts for a room that is not joined",
            ));
        }
        let items = session.timeline.items().await;
        let row = items
            .iter()
            .filter_map(|item| item.as_event())
            .find(|row| {
                row.is_remote_event()
                    && !should_hide_sdk_content(row.content())
                    && row.event_id() == Some(target_id)
            })
            .ok_or_else(|| CoreError::msg("Event is outside the active timeline view"))?;
        if self.sessions.active_generation(view) != Some(session.generation) {
            return Err(CoreError::msg("Timeline view was superseded"));
        }

        let ignored_users = load_ignored_users_no_sync(room).await;
        let own_user_id = room.own_user_id().as_str();
        let page = paginate_event_read_receipts(
            row,
            room,
            own_user_id,
            &ignored_users,
            &session.receipt_profiles,
            offset,
            limit,
        )
        .await;
        if self.sessions.active_generation(view) != Some(session.generation) {
            return Err(CoreError::msg("Timeline view was superseded"));
        }
        Ok(page)
    }
}

#[cfg(test)]
mod tests;

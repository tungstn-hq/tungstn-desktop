use std::cmp::Ordering;

use matrix_sdk::{
    Room as MatrixRoom, RoomState,
    room::Receipts,
    ruma::{
        EventId, OwnedEventId,
        api::client::receipt::create_receipt::v3::ReceiptType,
        events::{
            fully_read::FullyReadEventContent,
            receipt::{ReceiptThread, ReceiptType as StoredReceiptType},
        },
    },
};
use matrix_sdk_base::{
    event_cache::store::extract_event_relation, latest_event::LatestEventValue,
    linked_chunk::LinkedChunkId, serde_helpers::extract_thread_root,
};
use matrix_sdk_ui::timeline::TimelineItem;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{FullyReadMarkerMode, TimelineReceiptType, TimelineScope, TimelineView};

use super::{TimelineManager, session::TimelineSessionHandle};
use crate::{
    error::{CoreError, Result},
    room::Timeline as RoomTimeline,
};

mod order;

pub(crate) use order::cached_order;

/// A single view serializes advances until sync catches up with successful writes.
pub(super) struct ScopedReadProgress {
    retired: CancellationToken,
    sent: Mutex<SentReceipts>,
}

impl ScopedReadProgress {
    pub(super) fn new(retired: CancellationToken) -> Self {
        Self {
            retired,
            sent: Mutex::default(),
        }
    }
}

#[derive(Default)]
struct SentReceipts {
    public: Option<OwnedEventId>,
    private: Option<OwnedEventId>,
}

impl TimelineManager {
    pub async fn send_timeline_read_receipt(
        &self,
        view: &TimelineView,
        generation: u64,
        event_id: &str,
        receipt_type: TimelineReceiptType,
    ) -> Result<()> {
        let id: &EventId = event_id.try_into()?;
        let (session, progress) = self
            .sessions
            .with_active(view, |active, session| {
                (active.value() == generation)
                    .then(|| (session.handle(), session.read_progress.clone()))
            })
            .flatten()
            .ok_or_else(|| CoreError::msg("Reading view was superseded"))?;

        tokio::select! {
            biased;
            () = progress.retired.cancelled() => Err(CoreError::msg("Reading view was closed")),
            result = self.advance_receipt(&session, view, &progress, id, receipt_type) => result,
        }
    }

    async fn advance_receipt(
        &self,
        session: &TimelineSessionHandle,
        view: &TimelineView,
        progress: &ScopedReadProgress,
        id: &EventId,
        kind: TimelineReceiptType,
    ) -> Result<()> {
        let thread = match &view.scope {
            TimelineScope::Room => ReceiptThread::Main,
            TimelineScope::Thread { root_event_id } => {
                ReceiptThread::Thread(root_event_id.parse()?)
            }
        };
        let mut sent = progress.sent.lock().await;
        let room = &session.room;
        let public = room
            .load_user_receipt(StoredReceiptType::Read, &thread, room.own_user_id())
            .await?;
        let private = if kind == TimelineReceiptType::Private {
            room.load_user_receipt(StoredReceiptType::ReadPrivate, &thread, room.own_user_id())
                .await?
        } else {
            None
        };
        let items = session.timeline.items().await;
        let mut events = items.iter().filter_map(|item| item.as_event());
        let row = events
            .find(|row| row.event_id() == Some(id))
            .ok_or_else(|| CoreError::msg("Read target is outside the view"))?;
        let row_root = row.content().thread_root();
        let belongs = match &thread {
            ReceiptThread::Thread(root) => row_root.as_deref() == Some(root) || id == root,
            _ => row_root.is_none(),
        };
        if !belongs
            || !row.is_remote_event()
            || row.is_own()
            || row.content().is_unable_to_decrypt()
            || row.content().is_redacted()
            || room.state() != RoomState::Joined
            || self.sessions.active_generation(view) != Some(session.generation)
        {
            return Err(CoreError::msg("Read target is unavailable in this view"));
        }
        // Public progress also satisfies a subsequent private read. A private
        // position does not disclose, or suppress, a deliberate public receipt.
        let known = [
            sent.public.as_deref(),
            public.as_ref().map(|(id, _)| id.as_ref()),
            (kind == TimelineReceiptType::Private)
                .then_some(sent.private.as_deref())
                .flatten(),
            private.as_ref().map(|(id, _)| id.as_ref()),
        ];
        let visible = items.iter().filter_map(|item| item.as_event()?.event_id());
        if order::already_read(room, &thread, id, visible, known).await? {
            clear_unread_flag_best_effort(room, view, id).await;
            return Ok(());
        }

        let (wire_type, last) = match kind {
            TimelineReceiptType::Public => (ReceiptType::Read, &mut sent.public),
            TimelineReceiptType::Private => (ReceiptType::ReadPrivate, &mut sent.private),
        };
        room.send_single_receipt(wire_type, thread, id.to_owned())
            .await?;
        // Remember the submission for this generation. Only sync confirms which
        // position the homeserver retained, including for an incomparable pair.
        *last = Some(id.to_owned());
        clear_unread_flag_best_effort(room, view, id).await;
        if let TimelineScope::Thread { root_event_id } = &view.scope {
            self.events
                .emit(crate::event_bus::AppEvent::ThreadReadReceiptUpdated {
                    client_id: view.client_id.clone(),
                    room_id: view.room_id.clone(),
                    root_id: Some(root_event_id.clone()),
                    event_id: id.to_string(),
                });
        }
        Ok(())
    }

    /// Set a room's `m.fully_read` marker in `AdvanceOnly` mode across both
    /// active timelines and closed-room fallback paths.
    pub async fn send_fully_read_marker(
        &self,
        room_timeline: &RoomTimeline,
        event_id: &str,
    ) -> Result<()> {
        self.send_fully_read_marker_with_mode(
            room_timeline,
            event_id,
            FullyReadMarkerMode::AdvanceOnly,
        )
        .await
    }

    /// Set a room's `m.fully_read` marker with explicit monotonicity control.
    pub async fn send_fully_read_marker_with_mode(
        &self,
        room_timeline: &RoomTimeline,
        event_id: &str,
        mode: FullyReadMarkerMode,
    ) -> Result<()> {
        let active = self.active_session(room_timeline.client_id(), &room_timeline.room_id());
        send_fully_read_marker_for_room(
            &room_timeline.room,
            active.as_ref().map(|session| session.timeline.as_ref()),
            event_id,
            mode,
        )
        .await
    }

    /// Explicitly mark an entire room as read via one atomic `/read_markers`
    /// request (plus clearing `m.marked_unread`), whether or not a timeline is open.
    pub async fn mark_room_as_read(
        &self,
        room_timeline: &RoomTimeline,
        receipt_type: TimelineReceiptType,
    ) -> Result<()> {
        let active_live = self
            .active_session(room_timeline.client_id(), &room_timeline.room_id())
            .filter(|session| session.is_live);
        mark_room_as_read_for_room(
            &room_timeline.room,
            active_live
                .as_ref()
                .map(|session| session.timeline.as_ref()),
            receipt_type,
        )
        .await
    }
}

async fn clear_unread_flag_best_effort(room: &MatrixRoom, view: &TimelineView, event_id: &EventId) {
    if view.scope.is_room()
        && let Err(error) = room.set_unread_flag(false).await
    {
        tracing::warn!(
            client_id = %view.client_id,
            room_id = %view.room_id,
            event_id = %event_id,
            "Failed to clear m.marked_unread after main-timeline read receipt: {error}"
        );
    }
}

fn is_synthetic_local_event_id(event_id: &str) -> bool {
    event_id.starts_with("$local:")
}

pub(crate) async fn load_persisted_fully_read_event_id(
    room: &MatrixRoom,
) -> Result<Option<OwnedEventId>> {
    let Some(raw) = room.account_data_static::<FullyReadEventContent>().await? else {
        return Ok(None);
    };
    match raw.deserialize() {
        Ok(event) => Ok(Some(event.content.event_id)),
        Err(error) => {
            tracing::warn!(
                room_id = %room.room_id(),
                "Ignoring malformed m.fully_read room account data: {error}"
            );
            Ok(None)
        }
    }
}

async fn compare_event_order_in_room(
    room: &MatrixRoom,
    active_items: Option<&[std::sync::Arc<TimelineItem>]>,
    previous: &EventId,
    target: &EventId,
) -> Result<Option<Ordering>> {
    if previous == target {
        return Ok(Some(Ordering::Equal));
    }

    if let Some(items) = active_items {
        let mut previous_index = None;
        let mut target_index = None;
        for (index, event_id) in items
            .iter()
            .filter_map(|item| item.as_event()?.event_id())
            .enumerate()
        {
            if event_id == previous {
                previous_index = Some(index);
            }
            if event_id == target {
                target_index = Some(index);
            }
        }
        if let (Some(prev), Some(curr)) = (previous_index, target_index) {
            return Ok(Some(prev.cmp(&curr)));
        }
    }

    let client = room.client();
    let lock = client
        .event_cache_store()
        .lock()
        .await
        .map_err(anyhow::Error::from)?;
    let Some(store) = lock.as_clean() else {
        return Ok(None);
    };
    Ok(order::cached_order(store, LinkedChunkId::Room(room.room_id()), previous, target).await?)
}

async fn is_cached_thread_reply(room: &MatrixRoom, target_id: &EventId) -> bool {
    let client = room.client();
    let Some(event_cache) = client.event_cache() else {
        return false;
    };
    let Ok((room_cache, _handles)) = event_cache.room(room.room_id()).await else {
        return false;
    };
    let Ok(Some(event)) = room_cache.find_event(target_id).await else {
        return false;
    };
    extract_thread_root(event.raw()).is_some()
}

pub(crate) async fn send_fully_read_marker_for_room(
    room: &MatrixRoom,
    active_timeline: Option<&matrix_sdk_ui::timeline::Timeline>,
    event_id: &str,
    mode: FullyReadMarkerMode,
) -> Result<()> {
    if room.state() != RoomState::Joined {
        return Err(CoreError::msg(
            "Cannot set fully-read marker for a room that is not joined",
        ));
    }
    if is_synthetic_local_event_id(event_id) {
        return Err(CoreError::msg(
            "Cannot set fully-read marker on a local echo event",
        ));
    }
    let target_id: OwnedEventId = event_id.parse()?;

    let active_items = match active_timeline {
        Some(timeline) => Some(timeline.items().await.into_iter().collect::<Vec<_>>()),
        None => None,
    };

    let mut validated_in_active = false;
    if let Some(items) = active_items.as_deref()
        && let Some(row) = items
            .iter()
            .filter_map(|item| item.as_event())
            .find(|row| row.event_id() == Some(target_id.as_ref()))
    {
        if !row.is_remote_event() {
            return Err(CoreError::msg(
                "Cannot set fully-read marker on a local echo event",
            ));
        }
        if row.content().thread_root().is_some() {
            return Err(CoreError::msg(
                "Cannot set fully-read marker on a threaded reply",
            ));
        }
        validated_in_active = true;
    }

    if !validated_in_active && is_cached_thread_reply(room, &target_id).await {
        return Err(CoreError::msg(
            "Cannot set fully-read marker on a threaded reply",
        ));
    }

    let current = load_persisted_fully_read_event_id(room).await?;
    if current.as_deref() == Some(target_id.as_ref()) {
        return Ok(());
    }

    if mode == FullyReadMarkerMode::AdvanceOnly
        && let Some(current_id) = current.as_deref()
        && matches!(
            compare_event_order_in_room(room, active_items.as_deref(), current_id, &target_id)
                .await?,
            Some(Ordering::Equal | Ordering::Greater)
        )
    {
        return Ok(());
    }

    room.send_multiple_receipts(Receipts::new().fully_read_marker(target_id))
        .await?;
    Ok(())
}

fn is_aggregating_relation_event(
    raw: &matrix_sdk::ruma::serde::Raw<matrix_sdk::ruma::events::AnySyncTimelineEvent>,
) -> bool {
    if raw.get_field::<String>("type").ok().flatten().as_deref() == Some("m.reaction") {
        return true;
    }
    matches!(
        extract_event_relation(raw)
            .as_ref()
            .map(|(_, rel)| rel.as_str()),
        Some("m.annotation" | "m.replace")
    )
}

async fn resolve_latest_room_read_targets(
    room: &MatrixRoom,
    active_items: Option<&[std::sync::Arc<TimelineItem>]>,
) -> (Option<OwnedEventId>, Option<OwnedEventId>) {
    let mut cache_latest_remote: Option<OwnedEventId> = None;
    let mut cache_latest_visible_main: Option<OwnedEventId> = None;
    let mut cache_latest_non_thread: Option<OwnedEventId> = None;

    let client = room.client();
    if let Some(event_cache) = client.event_cache()
        && let Ok((room_cache, _handles)) = event_cache.room(room.room_id()).await
        && let Ok(events) = room_cache.events().await
    {
        for event in events.iter().rev() {
            let Some(event_id) = event.event_id() else {
                continue;
            };
            if is_synthetic_local_event_id(event_id.as_str()) {
                continue;
            }
            if cache_latest_remote.is_none() {
                cache_latest_remote = Some(event_id.to_owned());
            }
            if extract_thread_root(event.raw()).is_none() {
                if cache_latest_non_thread.is_none() {
                    cache_latest_non_thread = Some(event_id.to_owned());
                }
                if cache_latest_visible_main.is_none()
                    && !is_aggregating_relation_event(event.raw())
                {
                    cache_latest_visible_main = Some(event_id.to_owned());
                }
            }
            if cache_latest_remote.is_some() && cache_latest_visible_main.is_some() {
                break;
            }
        }
    }

    let mut timeline_latest_remote: Option<OwnedEventId> = None;
    let mut timeline_latest_main: Option<OwnedEventId> = None;
    if let Some(items) = active_items {
        for row in items.iter().rev().filter_map(|item| item.as_event()) {
            if !row.is_remote_event() {
                continue;
            }
            let Some(event_id) = row.event_id() else {
                continue;
            };
            if is_synthetic_local_event_id(event_id.as_str()) {
                continue;
            }
            if timeline_latest_remote.is_none() {
                timeline_latest_remote = Some(event_id.to_owned());
            }
            if timeline_latest_main.is_none() && row.content().thread_root().is_none() {
                timeline_latest_main = Some(event_id.to_owned());
            }
            if timeline_latest_remote.is_some() && timeline_latest_main.is_some() {
                break;
            }
        }
    }

    let (latest_event_remote, latest_event_main) = match room.latest_event() {
        LatestEventValue::Remote(event) => {
            let remote = event
                .event_id()
                .filter(|id| !is_synthetic_local_event_id(id.as_str()))
                .map(ToOwned::to_owned);
            let main = remote
                .clone()
                .filter(|_| extract_thread_root(event.raw()).is_none());
            (remote, main)
        }
        LatestEventValue::LocalHasBeenSent { event_id, .. }
            if !is_synthetic_local_event_id(event_id.as_str()) =>
        {
            let main = (!is_cached_thread_reply(room, &event_id).await).then(|| event_id.clone());
            (Some(event_id), main)
        }
        _ => (None, None),
    };

    let latest_remote = cache_latest_remote
        .or(timeline_latest_remote)
        .or(latest_event_remote);
    let latest_main = cache_latest_visible_main
        .or(timeline_latest_main)
        .or(cache_latest_non_thread)
        .or(latest_event_main);

    (latest_remote, latest_main)
}

pub(crate) async fn mark_room_as_read_for_room(
    room: &MatrixRoom,
    active_live_timeline: Option<&matrix_sdk_ui::timeline::Timeline>,
    receipt_type: TimelineReceiptType,
) -> Result<()> {
    if room.state() != RoomState::Joined {
        return Err(CoreError::msg(
            "Cannot mark a room as read unless it is joined",
        ));
    }

    let active_items = match active_live_timeline {
        Some(timeline) => Some(timeline.items().await.into_iter().collect::<Vec<_>>()),
        None => None,
    };

    let (latest_remote, latest_main) =
        resolve_latest_room_read_targets(room, active_items.as_deref()).await;

    let Some(latest_id) = latest_remote else {
        room.set_unread_flag(false).await?;
        return Ok(());
    };

    let mut receipts = Receipts::new();
    if let Some(fully_read_id) = latest_main {
        let current_fully_read = load_persisted_fully_read_event_id(room).await?;
        let should_advance_fully_read = match current_fully_read.as_deref() {
            Some(current_id) if current_id == &*fully_read_id => false,
            Some(current_id) => !matches!(
                compare_event_order_in_room(
                    room,
                    active_items.as_deref(),
                    current_id,
                    &fully_read_id,
                )
                .await?,
                Some(Ordering::Equal | Ordering::Greater)
            ),
            None => true,
        };
        if should_advance_fully_read {
            receipts = receipts.fully_read_marker(fully_read_id);
        }
    }
    receipts = match receipt_type {
        TimelineReceiptType::Public => receipts.public_read_receipt(latest_id),
        TimelineReceiptType::Private => receipts.private_read_receipt(latest_id),
    };

    room.send_multiple_receipts(receipts).await?;
    Ok(())
}

#[cfg(test)]
mod tests;

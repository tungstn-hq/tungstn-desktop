//! Generation-bound space rail derived from local SDK state.

mod filters;
mod links;
mod notifications;
mod projection;
#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use matrix_sdk::{
    Client, Room, RoomState, notification_settings::NotificationSettings, ruma::OwnedRoomId,
    sync::RoomUpdates,
};
use matrix_sdk_base::RoomInfoNotableUpdateReasons;
use parking_lot::RwLock;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{
    RailUnreadCounts, SpaceNotificationState, SpaceRailSnapshot, SpaceRoomFilter,
};

use super::HiddenVaultRooms;
use crate::{
    error::Result,
    event_bus::EventBus,
    room::{RoomHandle, local_push_rule_state_with_settings},
    space::SpaceHandle,
};

use filters::Filters;
use links::{LinkUpdates, Links};
use notifications::effective_rail_counts;
use projection::{BadgeRoom, RailState, Rooms};

const LOCAL_ORDER: &[u8] = b"com.tungstn.space_rail.order.v1";
const NOTIFICATION_SETTINGS_DEBOUNCE: Duration = Duration::from_millis(120);

pub(super) struct SpaceRailObserver {
    state: Arc<RwLock<RailState>>,
    client: Client,
    notification_settings: NotificationSettings,
    events: Arc<EventBus>,
    refresh_notifications_tx: mpsc::UnboundedSender<oneshot::Sender<()>>,
    worker: JoinHandle<()>,
}

enum Entry {
    Space(Box<tungstn_ipc_types::SpaceSummary>),
    Room(BadgeRoom),
    Removed,
}

impl Rooms {
    async fn read(
        client: &Client,
        client_id: &str,
        hidden: &HiddenVaultRooms,
        notification_settings: &NotificationSettings,
    ) -> Self {
        let mut rooms = Self::default();
        for room in client.rooms_filtered(
            matrix_sdk_base::RoomStateFilter::JOINED | matrix_sdk_base::RoomStateFilter::INVITED,
        ) {
            let id = room.room_id().to_string();
            rooms.apply(
                id,
                entry(client_id, Some(room), hidden, notification_settings).await,
            );
        }
        rooms
    }

    fn apply(&mut self, id: String, entry: Entry) -> Change {
        match entry {
            Entry::Space(space) => {
                let removed = self.ordinary.remove(&id).is_some();
                if !removed && self.spaces.get(&id) == Some(space.as_ref()) {
                    return Change::None;
                }
                self.spaces.insert(id, *space);
                Change::Structure
            }
            Entry::Room(room) => {
                let was_space = self.spaces.remove(&id).is_some();
                let previous = self.ordinary.insert(id.clone(), room);
                if was_space {
                    return Change::Structure;
                }
                let Some(previous) = previous else {
                    return Change::Scopes;
                };
                let next = &self.ordinary[&id];
                if previous.joined != next.joined
                    || previous.direct != next.direct
                    || previous.successor != next.successor
                    || previous.push_rule != next.push_rule
                    || previous.is_user_defined_rule != next.is_user_defined_rule
                {
                    Change::Scopes
                } else if previous.counts != next.counts {
                    Change::Counts(id, previous.counts)
                } else {
                    Change::None
                }
            }
            Entry::Removed => {
                if self.spaces.remove(&id).is_some() {
                    Change::Structure
                } else if self.ordinary.remove(&id).is_some() {
                    Change::Scopes
                } else {
                    Change::None
                }
            }
        }
    }
}

enum Change {
    None,
    Structure,
    Scopes,
    Counts(String, RailUnreadCounts),
}

async fn entry(
    client_id: &str,
    room: Option<Room>,
    hidden: &HiddenVaultRooms,
    notification_settings: &NotificationSettings,
) -> Entry {
    let Some(room) = room.filter(|r| {
        matches!(r.state(), RoomState::Joined | RoomState::Invited) && !hidden.contains(r.room_id())
    }) else {
        return Entry::Removed;
    };
    if room.is_space() {
        let summary = SpaceHandle::from_matrix_room(client_id, room)
            .summary()
            .await;
        return Entry::Space(Box::new(summary));
    }
    let joined = room.state() == RoomState::Joined;
    let successor = room.successor_room().map(|r| r.room_id.to_string());
    let direct = room.is_direct().await.unwrap_or(false);
    let is_marked_unread = room.is_marked_unread();
    let (push_rule, is_user_defined_rule) =
        local_push_rule_state_with_settings(&room, notification_settings).await;
    let (unread, highlights) = RoomHandle::from_matrix_room(client_id, room).unread_counts();
    let counts = effective_rail_counts(unread, highlights, is_marked_unread, push_rule);
    Entry::Room(BadgeRoom {
        joined,
        direct,
        successor,
        counts,
        push_rule,
        is_user_defined_rule,
    })
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal room update helper forwards observer-owned state handles without wrapper boilerplate"
)]
async fn update_rooms(
    client: &Client,
    client_id: &str,
    hidden: &HiddenVaultRooms,
    notification_settings: &NotificationSettings,
    state: &RwLock<RailState>,
    events: &EventBus,
    ids: Vec<OwnedRoomId>,
    links: LinkUpdates,
) {
    let filters = if links.refresh_filters {
        Some(Filters::read(client, client_id).await)
    } else {
        None
    };
    let mut entries = Vec::with_capacity(ids.len());
    for id in ids {
        entries.push((
            id.to_string(),
            entry(
                client_id,
                client.get_room(&id),
                hidden,
                notification_settings,
            )
            .await,
        ));
    }
    let mut state = state.write();
    let mut structure = links.apply(&mut state.links);
    let mut scopes = filters.is_some();
    if let Some(filters) = filters {
        state.filters = filters;
    }
    let mut counts = Vec::new();
    for (id, entry) in entries {
        match state.rooms.apply(id, entry) {
            Change::Structure => structure = true,
            Change::Scopes => scopes = true,
            Change::Counts(id, previous) => counts.push((id, previous)),
            Change::None => {}
        }
    }
    if structure || scopes {
        state.publish(structure, events);
    } else {
        state.publish_counts(counts, events);
    }
}

async fn apply_sync(
    client: &Client,
    client_id: &str,
    hidden: &HiddenVaultRooms,
    notification_settings: &NotificationSettings,
    state: &RwLock<RailState>,
    events: &EventBus,
    batch: std::result::Result<RoomUpdates, RecvError>,
) -> bool {
    match batch {
        Ok(batch) => {
            let links = LinkUpdates::from_batch(client, state, &batch).await;
            let ids = batch.iter_all_room_ids().cloned().collect();
            update_rooms(
                client,
                client_id,
                hidden,
                notification_settings,
                state,
                events,
                ids,
                links,
            )
            .await;
        }
        Err(RecvError::Lagged(_)) => {
            reconcile(
                client,
                client_id,
                hidden,
                notification_settings,
                state,
                events,
            )
            .await;
        }
        Err(RecvError::Closed) => return false,
    }
    true
}

async fn reconcile(
    client: &Client,
    client_id: &str,
    hidden: &HiddenVaultRooms,
    notification_settings: &NotificationSettings,
    state: &RwLock<RailState>,
    events: &EventBus,
) {
    let links = LinkUpdates::all(client).await;
    let filters = Filters::read(client, client_id).await;
    let rooms = Rooms::read(client, client_id, hidden, notification_settings).await;
    let mut state = state.write();
    links.apply(&mut state.links);
    state.filters = filters;
    state.rooms = rooms;
    state.publish(true, events);
}

async fn refresh_notifications(
    client: &Client,
    client_id: &str,
    hidden: &HiddenVaultRooms,
    notification_settings: &NotificationSettings,
    state: &RwLock<RailState>,
    events: &EventBus,
) {
    let mut entries = Vec::new();
    for room in client.rooms_filtered(
        matrix_sdk_base::RoomStateFilter::JOINED | matrix_sdk_base::RoomStateFilter::INVITED,
    ) {
        if room.is_space() || hidden.contains(room.room_id()) {
            continue;
        }
        let id = room.room_id().to_string();
        entries.push((
            id,
            entry(client_id, Some(room), hidden, notification_settings).await,
        ));
    }
    let mut state = state.write();
    let mut scopes = false;
    let mut counts = Vec::new();
    for (id, entry) in entries {
        match state.rooms.apply(id, entry) {
            Change::Structure | Change::Scopes => scopes = true,
            Change::Counts(id, previous) => counts.push((id, previous)),
            Change::None => {}
        }
    }
    if scopes {
        state.publish(false, events);
    } else {
        state.publish_counts(counts, events);
    }
}

impl RailState {
    async fn read(
        client: &Client,
        client_id: &str,
        generation: u64,
        hidden: &HiddenVaultRooms,
        notification_settings: &NotificationSettings,
    ) -> Result<Self> {
        let mut links = Links::new();
        LinkUpdates::all(client).await.apply(&mut links);
        let filters = Filters::read(client, client_id).await;
        let rooms = Rooms::read(client, client_id, hidden, notification_settings).await;
        let saved = client
            .state_store()
            .get_custom_value(LOCAL_ORDER)
            .await
            .map_err(anyhow::Error::from)?
            .map(|v| serde_json::from_slice(&v))
            .transpose()
            .map_err(anyhow::Error::from)?
            .unwrap_or_default();
        Ok(Self::new(
            client_id.to_owned(),
            generation,
            rooms,
            links,
            filters,
            saved,
        ))
    }
}

impl SpaceRailObserver {
    pub(super) async fn new(
        client: Client,
        client_id: &str,
        generation: u64,
        events: Arc<EventBus>,
        retired: CancellationToken,
        hidden: Arc<HiddenVaultRooms>,
    ) -> Result<Self> {
        let mut room_updates = client.subscribe_to_all_room_updates();
        let mut notable = client.room_info_notable_update_receiver();
        // Subscribe BEFORE reading the initial RailState snapshot so any hidden-vault or
        // push-rule change firing concurrently with initial read is observed immediately.
        let mut hidden_changed = hidden.subscribe();
        let notification_settings = client.notification_settings().await;
        let mut notification_changes = notification_settings.subscribe_to_changes();
        let id = client_id.to_owned();
        let state = Arc::new(RwLock::new(
            RailState::read(&client, &id, generation, &hidden, &notification_settings).await?,
        ));
        let (refresh_notifications_tx, mut refresh_notifications_rx) =
            mpsc::unbounded_channel::<oneshot::Sender<()>>();
        let worker = tokio::spawn({
            let state = state.clone();
            let client = client.clone();
            let events = events.clone();
            let hidden = hidden.clone();
            let notification_settings = notification_settings.clone();
            let id = id.clone();
            async move {
                let observe = async {
                    let debounce = tokio::time::sleep(Duration::ZERO);
                    tokio::pin!(debounce);
                    let mut notification_refresh_pending = false;

                    loop {
                        tokio::select! {
                            batch = room_updates.recv() => {
                                if !apply_sync(
                                    &client,
                                    &id,
                                    &hidden,
                                    &notification_settings,
                                    &state,
                                    &events,
                                    batch,
                                ).await {
                                    break;
                                }
                            }
                            info = notable.recv() => match info {
                                Ok(info) => {
                                    let links = if info.reasons.contains(RoomInfoNotableUpdateReasons::MEMBERSHIP) {
                                        LinkUpdates::membership(&client, &state, &info.room_id).await
                                    } else {
                                        LinkUpdates::default()
                                    };
                                    update_rooms(
                                        &client,
                                        &id,
                                        &hidden,
                                        &notification_settings,
                                        &state,
                                        &events,
                                        vec![info.room_id],
                                        links,
                                    ).await;
                                }
                                Err(RecvError::Closed) => break,
                                Err(RecvError::Lagged(_)) => {
                                    reconcile(
                                        &client,
                                        &id,
                                        &hidden,
                                        &notification_settings,
                                        &state,
                                        &events,
                                    ).await;
                                }
                            },
                            changed = hidden_changed.changed() => {
                                if changed.is_err() {
                                    break;
                                }
                                reconcile(
                                    &client,
                                    &id,
                                    &hidden,
                                    &notification_settings,
                                    &state,
                                    &events,
                                ).await;
                            }
                            settings_change = notification_changes.recv() => {
                                match settings_change {
                                    Ok(()) | Err(RecvError::Lagged(_)) => {
                                        debounce.as_mut().reset(
                                            tokio::time::Instant::now()
                                                + NOTIFICATION_SETTINGS_DEBOUNCE,
                                        );
                                        notification_refresh_pending = true;
                                    }
                                    Err(RecvError::Closed) => {
                                        notification_changes =
                                            notification_settings.subscribe_to_changes();
                                    }
                                }
                            }
                            ack = refresh_notifications_rx.recv() => {
                                let Some(ack) = ack else {
                                    break;
                                };
                                notification_refresh_pending = false;
                                let mut acks = vec![ack];
                                while let Ok(extra) = refresh_notifications_rx.try_recv() {
                                    acks.push(extra);
                                }
                                refresh_notifications(
                                    &client,
                                    &id,
                                    &hidden,
                                    &notification_settings,
                                    &state,
                                    &events,
                                ).await;
                                for ack in acks {
                                    let _ = ack.send(());
                                }
                            }
                            () = &mut debounce, if notification_refresh_pending => {
                                notification_refresh_pending = false;
                                refresh_notifications(
                                    &client,
                                    &id,
                                    &hidden,
                                    &notification_settings,
                                    &state,
                                    &events,
                                ).await;
                            }
                        }
                    }
                };
                retired.run_until_cancelled(observe).await;
            }
        });
        Ok(Self {
            state,
            client,
            notification_settings,
            events,
            refresh_notifications_tx,
            worker,
        })
    }

    pub(super) fn descendant_joined_rooms(&self, space_id: &str) -> Vec<String> {
        self.state.read().resolve_descendant_rooms(space_id)
    }

    pub(super) fn space_notification_states(&self, client_id: &str) -> Vec<SpaceNotificationState> {
        self.state.read().space_notification_states(client_id)
    }

    pub(super) fn notification_settings(&self) -> NotificationSettings {
        self.notification_settings.clone()
    }

    pub(super) fn notification_refresh_sender(&self) -> mpsc::UnboundedSender<oneshot::Sender<()>> {
        self.refresh_notifications_tx.clone()
    }

    pub(super) fn room_filters(&self) -> Vec<SpaceRoomFilter> {
        self.state.read().filters.rows().cloned().collect()
    }

    pub(super) fn snapshot(&self) -> SpaceRailSnapshot {
        self.state.read().snapshot.clone()
    }

    pub(super) fn snapshot_and_filters(&self) -> (SpaceRailSnapshot, Vec<SpaceRoomFilter>) {
        let state = self.state.read();
        (
            state.snapshot.clone(),
            state.filters.rows().cloned().collect(),
        )
    }

    pub(super) async fn reorder(&self, roots: &[String]) -> Result<Vec<String>> {
        let order = self.state.read().order_for_roots(roots);
        self.save_order(order.clone()).await?;
        Ok(order)
    }

    async fn save_order(&self, order: Vec<String>) -> Result<()> {
        let encoded = serde_json::to_vec(&order).map_err(anyhow::Error::from)?;
        self.client
            .state_store()
            .set_custom_value_no_read(LOCAL_ORDER, encoded)
            .await
            .map_err(anyhow::Error::from)?;
        let mut state = self.state.write();
        state.saved = order;
        state.publish(true, &self.events);
        Ok(())
    }

    pub(super) async fn close(mut self) {
        self.worker.abort();
        let _ = (&mut self.worker).await;
    }
}

impl Drop for SpaceRailObserver {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

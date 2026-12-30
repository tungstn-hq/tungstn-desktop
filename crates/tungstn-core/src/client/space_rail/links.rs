//! Parent-advertised local state for the desktop rail. The SDK resolves state,
//! and Ruma orders the typed child events independently under each parent.

use std::collections::{BTreeMap, BTreeSet};

use matrix_sdk::{
    Client, Room, RoomState,
    deserialized_responses::{RawSyncOrStrippedState, SyncOrStrippedState},
    ruma::{
        OwnedEventId, OwnedRoomId, RoomId,
        events::{
            SyncStateEvent, TimelineEventType,
            space::child::{OriginalSyncSpaceChildEvent, SpaceChildEventContent, SpaceChildOrd},
        },
        serde::Raw,
    },
    sync::{JoinedRoomUpdate, RoomUpdates, State},
};
use parking_lot::RwLock;

use super::projection::RailState;

pub(super) type Links = BTreeMap<OwnedRoomId, ParentLinks>;

#[derive(Default)]
pub(super) struct ParentLinks {
    // Keep advertisements even when the child is unknown or has left. The
    // room projection filters current membership, including subsequent joins.
    advertised: BTreeMap<OwnedRoomId, OriginalSyncSpaceChildEvent>,
    pub(super) ordered: Vec<OwnedRoomId>,
    // Children explicitly removed via an empty-`via`, redacted, or `{}` `m.space.child`
    // state event. Retained so recursive resolution excludes stale SDK filter entries
    // that do not enforce Matrix v1.20 `via` non-emptiness.
    pub(super) removed: BTreeSet<OwnedRoomId>,
    pub(super) provisional: bool,
    // None retries a failed store read the next time this parent is updated.
    fully_synced: Option<bool>,
    // SDK navigation filters also include stripped children and original
    // events with empty via. Only changes to this set affect their topology.
    filter_children: BTreeSet<OwnedRoomId>,
}

#[derive(Default)]
struct ChildRead {
    entries: BTreeMap<OwnedRoomId, Option<OriginalSyncSpaceChildEvent>>,
    filter_children: Option<BTreeSet<OwnedRoomId>>,
    fully_synced: bool,
    complete: bool,
}

impl ChildRead {
    async fn from_room(room: &Room) -> Self {
        let mut read = Self {
            fully_synced: room.is_state_fully_synced(),
            ..Default::default()
        };
        let events = match room
            .get_state_events_static::<SpaceChildEventContent>()
            .await
        {
            Ok(events) => events,
            Err(error) => {
                tracing::warn!(room_id = %room.room_id(), %error, "Could not read local space children");
                return read;
            }
        };
        read.complete = read.fully_synced;
        let mut filter_children = BTreeSet::new();
        for raw in events {
            match raw.deserialize() {
                Ok(SyncOrStrippedState::Sync(SyncStateEvent::Original(event))) => {
                    filter_children.insert(event.state_key.clone());
                    read.entries.insert(
                        event.state_key.clone(),
                        (!event.content.via.is_empty()).then_some(event),
                    );
                }
                Ok(SyncOrStrippedState::Sync(SyncStateEvent::Redacted(event))) => {
                    read.entries.insert(event.state_key, None);
                }
                Ok(SyncOrStrippedState::Stripped(event)) => {
                    filter_children.insert(event.state_key);
                    read.complete = false;
                }
                Err(_) => {
                    // An empty replacement ({}) also fails typed deserialization.
                    // Its state key still authoritatively removes the old link.
                    if let RawSyncOrStrippedState::Sync(event) = raw
                        && let Ok(Some(id)) = event.get_field("state_key")
                    {
                        read.entries.insert(id, None);
                    }
                }
            }
        }
        read.filter_children = Some(filter_children);
        read
    }
}

impl ParentLinks {
    fn apply(&mut self, read: ChildRead) -> bool {
        self.fully_synced = read.filter_children.as_ref().map(|_| read.fully_synced);
        if let Some(children) = read.filter_children {
            self.filter_children = children;
        }
        let previous_removed = self.removed.clone();
        if read.complete {
            self.advertised.clear();
            self.removed.clear();
        }
        for (id, entry) in read.entries {
            if let Some(event) = entry {
                self.removed.remove(&id);
                self.advertised.insert(id, event);
            } else {
                self.advertised.remove(&id);
                self.removed.insert(id);
            }
        }
        let mut events: Vec<_> = self.advertised.values().collect();
        events.sort_unstable_by(SpaceChildOrd::cmp_space_child);
        let ordered = events.into_iter().map(|e| e.state_key.clone()).collect();
        let provisional = !read.complete;
        let changed = self.ordered != ordered
            || self.provisional != provisional
            || self.removed != previous_removed;
        self.ordered = ordered;
        self.provisional = provisional;
        changed
    }
}

#[derive(Default)]
struct LinkEvents {
    children: bool,
    edited_children: Vec<(OwnedRoomId, OwnedEventId)>,
    parents: bool,
}

impl LinkEvents {
    fn from_joined(update: &JoinedRoomUpdate) -> Self {
        let mut events = Self::default();
        let (State::Before(state) | State::After(state)) = &update.state;
        for event in state {
            events.observe(event);
        }
        for event in &update.timeline.events {
            events.observe(event.raw());
        }
        events
    }

    fn observe<T>(&mut self, raw: &Raw<T>) {
        match raw.get_field("type") {
            Ok(Some(TimelineEventType::SpaceChild)) => {
                self.children = true;
                if let (Ok(Some(key)), Ok(Some(id))) =
                    (raw.get_field("state_key"), raw.get_field("event_id"))
                {
                    self.edited_children.push((key, id));
                }
            }
            Ok(Some(TimelineEventType::SpaceParent)) => self.parents = true,
            Ok(Some(TimelineEventType::RoomRedaction)) => {
                self.children = true;
                self.parents = true;
            }
            _ => {}
        }
    }
}

#[derive(Default)]
pub(super) struct LinkUpdates {
    parents: BTreeMap<OwnedRoomId, Option<ChildRead>>,
    reconcile: bool,
    pub(super) refresh_filters: bool,
}

impl LinkUpdates {
    pub(super) async fn all(client: &Client) -> Self {
        let mut changes = Self {
            reconcile: true,
            refresh_filters: true,
            ..Default::default()
        };
        for room in client.joined_space_rooms() {
            changes.parents.insert(
                room.room_id().to_owned(),
                Some(ChildRead::from_room(&room).await),
            );
        }
        changes
    }

    pub(super) async fn from_batch(
        client: &Client,
        state: &RwLock<RailState>,
        batch: &RoomUpdates,
    ) -> Self {
        let mut changes = Self::default();
        for id in batch.iter_all_room_ids() {
            changes
                .observe_room(client, state, id, || {
                    batch
                        .joined
                        .get(id)
                        .map(LinkEvents::from_joined)
                        .unwrap_or(LinkEvents {
                            children: true,
                            parents: true,
                            ..Default::default()
                        })
                })
                .await;
        }
        changes
    }

    pub(super) async fn membership(
        client: &Client,
        state: &RwLock<RailState>,
        id: &RoomId,
    ) -> Self {
        let mut changes = Self::default();
        changes
            .observe_room(client, state, id, || LinkEvents {
                parents: true,
                ..Default::default()
            })
            .await;
        changes
    }

    async fn observe_room(
        &mut self,
        client: &Client,
        state: &RwLock<RailState>,
        id: &RoomId,
        events: impl FnOnce() -> LinkEvents,
    ) {
        let room = client.get_room(id);
        let Some(room) = room
            .as_ref()
            .filter(|r| r.is_space() && r.state() == RoomState::Joined)
        else {
            let state = state.read();
            if state.links.contains_key(id) {
                self.parents.insert(id.to_owned(), None);
                self.refresh_filters = true;
            } else if !room
                .as_ref()
                .is_some_and(|r| r.state() == RoomState::Joined)
                || state.rooms.spaces.contains_key(id.as_str())
            {
                // Only an immediate child of an SDK root gains/loses a filter
                // when a nonjoined space becomes known or is forgotten.
                self.refresh_filters |= state
                    .filters
                    .child_kind_changed(id, room.is_some_and(|r| r.is_space()));
            }
            return;
        };
        let events = events();
        self.refresh_filters |= events.parents;
        let previous_sync = state.read().links.get(id).and_then(|p| p.fully_synced);
        if previous_sync == Some(room.is_state_fully_synced()) && !events.children {
            return;
        }
        let read = ChildRead::from_room(room).await;
        self.refresh_filters |= previous_sync.is_none() && read.filter_children.is_some();
        self.refresh_filters |= state.read().links.get(id).is_none_or(|parent| {
            read.filter_children
                .as_ref()
                .is_some_and(|next| *next != parent.filter_children)
        });
        // A later sync can reach the store while the initial link and filter
        // snapshots are being read. If we skipped an intermediate edge edit,
        // the SDK filters may describe that intermediate topology.
        self.refresh_filters |= events.edited_children.iter().any(|(key, event_id)| {
            !matches!(read.entries.get(key), Some(Some(event)) if event.event_id == *event_id)
        });
        self.parents.insert(id.to_owned(), Some(read));
    }

    pub(super) fn apply(self, links: &mut Links) -> bool {
        let before = links.len();
        if self.reconcile {
            links.retain(|id, _| self.parents.contains_key(id));
        }
        let mut changed = before != links.len();
        for (id, read) in self.parents {
            if let Some(read) = read {
                changed |= links.entry(id).or_default().apply(read);
            } else {
                changed |= links.remove(&id).is_some();
            }
        }
        changed
    }
}

#[cfg(test)]
mod tests;

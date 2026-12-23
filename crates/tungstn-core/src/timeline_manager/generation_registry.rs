//! Atomic generation coordination for owned timeline sessions.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use parking_lot::Mutex;

mod activity;
mod candidate;
pub(super) use activity::TimelineActivity;
pub(super) use candidate::TimelineGenerationReservation;

pub(super) use tungstn_ipc_types::TimelineView as TimelineKey;

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(super) struct TimelineGeneration(u64);

impl TimelineGeneration {
    pub(super) const fn value(self) -> u64 {
        self.0
    }

    #[cfg(test)]
    pub(super) const fn for_test(value: u64) -> Self {
        Self(value)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct TimelineActiveToken {
    key: TimelineKey,
    generation: TimelineGeneration,
}

impl TimelineActiveToken {
    pub(super) fn key(&self) -> &TimelineKey {
        &self.key
    }

    pub(super) const fn generation(&self) -> TimelineGeneration {
        self.generation
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CandidateState {
    Pending,
    Claimed,
}

struct CandidateEntry {
    state: CandidateState,
    parent_generation: Option<u64>,
    activity: TimelineActivity,
}

struct ActiveEntry<T> {
    generation: TimelineGeneration,
    activity: TimelineActivity,
    value: T,
}

struct TimelineSlot<T> {
    active: Option<ActiveEntry<T>>,
    candidates: BTreeMap<TimelineGeneration, CandidateEntry>,
}

impl<T> Default for TimelineSlot<T> {
    fn default() -> Self {
        Self {
            active: None,
            candidates: BTreeMap::new(),
        }
    }
}

struct RegistryState<T> {
    next_generation: u64,
    slots: HashMap<TimelineKey, TimelineSlot<T>>,
}

/// Result of a broad room close.
pub(super) struct TimelineClose<T> {
    pub(super) barrier: TimelineGeneration,
    pub(super) active: Option<T>,
}

/// Coordinates candidates and the one active session for every room.
///
/// Generation allocation, candidate invalidation, activity handoff, and active
/// session replacement all occur under one mutex.
pub(super) struct TimelineGenerationRegistry<T> {
    state: Mutex<RegistryState<T>>,
}

impl<T> TimelineGenerationRegistry<T> {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(RegistryState {
                next_generation: 1,
                slots: HashMap::new(),
            }),
        }
    }

    /// Reserve a globally increasing generation for one room.
    pub(super) fn reserve(self: &Arc<Self>, key: TimelineKey) -> TimelineGenerationReservation<T> {
        self.reserve_locked(&mut self.state.lock(), key, None)
    }

    pub(super) fn reserve_thread(
        self: &Arc<Self>,
        key: TimelineKey,
        parent_generation: u64,
    ) -> Option<TimelineGenerationReservation<T>> {
        let mut state = self.state.lock();
        let parent = TimelineKey::new(&key.client_id, &key.room_id);
        let active = state.slots.get(&parent)?.active.as_ref()?;
        if active.generation.value() != parent_generation {
            return None;
        }
        Some(self.reserve_locked(&mut state, key, Some(parent_generation)))
    }

    fn reserve_locked(
        self: &Arc<Self>,
        state: &mut RegistryState<T>,
        key: TimelineKey,
        parent_generation: Option<u64>,
    ) -> TimelineGenerationReservation<T> {
        let activity = TimelineActivity::inactive();
        let generation = allocate_generation(state);
        state
            .slots
            .entry(key.clone())
            .or_default()
            .candidates
            .insert(
                generation,
                CandidateEntry {
                    state: CandidateState::Pending,
                    parent_generation,
                    activity: activity.clone(),
                },
            );
        TimelineGenerationReservation::new(self.clone(), key, generation, activity)
    }

    /// Invalidate the active session and every in-flight candidate for one room.
    pub(super) fn close(&self, key: &TimelineKey) -> TimelineClose<T> {
        let mut state = self.state.lock();
        let barrier = allocate_generation(&mut state);
        let active = state.slots.remove(key).and_then(|slot| {
            slot.active.map(|active| {
                active.activity.deactivate();
                active.value
            })
        });
        TimelineClose { barrier, active }
    }

    pub(super) fn close_room(&self, room: &TimelineKey) -> (u64, Vec<T>) {
        let mut state = self.state.lock();
        let barrier = allocate_generation(&mut state).value();
        let retired = state
            .slots
            .extract_if(|key, _| key.client_id == room.client_id && key.room_id == room.room_id)
            .filter_map(|(_, slot)| {
                slot.active.map(|active| {
                    active.activity.deactivate();
                    active.value
                })
            })
            .collect();
        (barrier, retired)
    }

    /// Invalidate every active session and in-flight candidate at shutdown.
    pub(super) fn close_all(&self) -> Vec<T> {
        let mut state = self.state.lock();
        state
            .slots
            .drain()
            .filter_map(|(_, slot)| {
                slot.active.map(|active| {
                    active.activity.deactivate();
                    active.value
                })
            })
            .collect()
    }

    pub(super) fn remove_generation(&self, view: &TimelineKey, generation: u64) -> Vec<T> {
        self.remove_active(&TimelineActiveToken {
            key: view.clone(),
            generation: TimelineGeneration(generation),
        })
    }

    /// Remove the active entry only when an exact generation-bound token owns it.
    pub(super) fn remove_active(&self, token: &TimelineActiveToken) -> Vec<T> {
        let mut state = self.state.lock();
        let removed = state.slots.get_mut(token.key()).and_then(|slot| {
            (slot.active.as_ref()?.generation == token.generation()).then(|| {
                let active = slot.active.take().expect("checked active entry exists");
                active.activity.deactivate();
                active.value
            })
        });
        prune_slot(&mut state.slots, token.key());
        retire_with_children(&mut state.slots, token.key(), removed)
    }

    pub(super) fn active_generation(&self, key: &TimelineKey) -> Option<TimelineGeneration> {
        self.state
            .lock()
            .slots
            .get(key)?
            .active
            .as_ref()
            .map(|active| active.generation)
    }

    /// Read the active entry while the registry lock prevents replacement.
    pub(super) fn with_active<R>(
        &self,
        key: &TimelineKey,
        read: impl FnOnce(TimelineGeneration, &T) -> R,
    ) -> Option<R> {
        let state = self.state.lock();
        let active = state.slots.get(key)?.active.as_ref()?;
        Some(read(active.generation, &active.value))
    }

    /// Mutate an active entry only when the exact generation is still current.
    pub(super) fn with_active_mut<R>(
        &self,
        token: &TimelineActiveToken,
        mutate: impl FnOnce(&mut T) -> R,
    ) -> Option<R> {
        let mut state = self.state.lock();
        let active = state.slots.get_mut(token.key())?.active.as_mut()?;
        (active.generation == token.generation()).then(|| mutate(&mut active.value))
    }

    fn claim_candidate(
        &self,
        key: &TimelineKey,
        generation: TimelineGeneration,
        activity: &TimelineActivity,
    ) -> bool {
        let mut state = self.state.lock();
        let Some(slot) = state.slots.get_mut(key) else {
            return false;
        };
        let newest = slot
            .candidates
            .last_key_value()
            .map(|(generation, _)| *generation);

        if newest != Some(generation) {
            slot.candidates.remove(&generation);
            prune_slot(&mut state.slots, key);
            return false;
        }

        let Some(candidate) = slot.candidates.get_mut(&generation) else {
            return false;
        };
        if candidate.state != CandidateState::Pending
            || !candidate.activity.same_authority(activity)
        {
            return false;
        }
        candidate.state = CandidateState::Claimed;
        true
    }

    fn cancel_candidate(
        &self,
        key: &TimelineKey,
        generation: TimelineGeneration,
        activity: &TimelineActivity,
    ) {
        let mut state = self.state.lock();
        if let Some(slot) = state.slots.get_mut(key) {
            let matches = slot
                .candidates
                .get(&generation)
                .is_some_and(|candidate| candidate.activity.same_authority(activity));
            if matches {
                slot.candidates.remove(&generation);
            }
        }
        prune_slot(&mut state.slots, key);
    }

    fn install_claim(
        &self,
        key: &TimelineKey,
        generation: TimelineGeneration,
        activity: &TimelineActivity,
        value: T,
    ) -> Result<(TimelineActiveToken, Vec<T>), T> {
        let mut state = self.state.lock();
        let parent = state
            .slots
            .get(key)
            .and_then(|slot| slot.candidates.get(&generation))
            .and_then(|candidate| candidate.parent_generation);
        let parent_is_current = parent.is_none_or(|expected| {
            state
                .slots
                .get(&TimelineKey::new(&key.client_id, &key.room_id))
                .and_then(|slot| slot.active.as_ref())
                .is_some_and(|room| room.generation.value() == expected)
        });
        let Some(slot) = state.slots.get_mut(key) else {
            return Err(value);
        };
        let is_current_claim =
            slot.candidates
                .last_key_value()
                .is_some_and(|(candidate_generation, candidate)| {
                    *candidate_generation == generation
                        && candidate.state == CandidateState::Claimed
                        && candidate.activity.same_authority(activity)
                });
        if !is_current_claim || !parent_is_current {
            slot.candidates.remove(&generation);
            prune_slot(&mut state.slots, key);
            return Err(value);
        }

        slot.candidates.clear();
        let previous = slot.active.take().map(|active| {
            active.activity.deactivate();
            active.value
        });
        slot.active = Some(ActiveEntry {
            generation,
            activity: activity.clone(),
            value,
        });
        let retired = retire_with_children(&mut state.slots, key, previous);
        activity.activate();
        Ok((
            TimelineActiveToken {
                key: key.clone(),
                generation,
            },
            retired,
        ))
    }
}

impl<T> Default for TimelineGenerationRegistry<T> {
    fn default() -> Self {
        Self::new()
    }
}

/// A thread may reserve and install only while this exact parent is active.
/// Removing the current parent under the same lock also invalidates every child
/// reservation and deactivates every child output guard before the handoff.
fn retire_with_children<T>(
    slots: &mut HashMap<TimelineKey, TimelineSlot<T>>,
    key: &TimelineKey,
    previous: Option<T>,
) -> Vec<T> {
    let Some(previous) = previous else {
        return Vec::new();
    };
    let mut retired = vec![previous];
    if key.scope.is_room() {
        retired.extend(
            slots
                .extract_if(|child, _| child.is_thread_of(key))
                .filter_map(|(_, slot)| {
                    slot.active.map(|entry| {
                        entry.activity.deactivate();
                        entry.value
                    })
                }),
        );
    }
    retired
}

fn allocate_generation<T>(state: &mut RegistryState<T>) -> TimelineGeneration {
    let generation = TimelineGeneration(state.next_generation);
    state.next_generation = state
        .next_generation
        .checked_add(1)
        .expect("timeline generation space exhausted");
    generation
}

fn prune_slot<T>(slots: &mut HashMap<TimelineKey, TimelineSlot<T>>, key: &TimelineKey) {
    let should_remove = slots
        .get(key)
        .is_some_and(|slot| slot.active.is_none() && slot.candidates.is_empty());
    if should_remove {
        slots.remove(key);
    }
}

#[cfg(test)]
mod generation_registry_tests;

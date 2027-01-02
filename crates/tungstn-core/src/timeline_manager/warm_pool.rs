//! Bounded in-memory pool of detached live room `Timeline` handles across three
//! explicit lanes.
//!
//! Total parked capacity is hard-capped at `<= 6` live `Timeline` instances
//! (`<= 30` idle SDK background tasks):
//! - **Visited lane (`3` slots, `120s` TTL):** recently unsubscribed rooms
//!   preserving fast cross-space back-navigation.
//! - **Space-Predictive lane (`2` slots, `90s` TTL):** rooms proactively warmed
//!   for the active space by `SpaceWarmCoordinator` and evicted immediately on
//!   space switch.
//! - **Hover-Intent lane (`1` slot, `120s` TTL):** single-room pointer hover or
//!   press intent warm isolated from the visited and predictive lanes.
//!
//! Explicit room closes, client teardown, `force_refresh`, focused opens, TTL
//! expiry, and item-count limits always evict handles promptly.

use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Weak},
    time::Duration,
};

use parking_lot::Mutex;
use tokio::{sync::Notify, task::AbortHandle, time::Instant};

use super::generation_registry::TimelineKey;

pub(super) const MAX_VISITED_WARM_TIMELINES: usize = 3;
pub(super) const VISITED_WARM_TTL: Duration = Duration::from_secs(120);
pub(super) const MAX_PREDICTIVE_WARM_TIMELINES: usize = 2;
pub(super) const PREDICTIVE_WARM_TTL: Duration = Duration::from_secs(90);
pub(super) const INTENT_WARM_TTL: Duration = Duration::from_secs(120);
pub(super) const MAX_WARM_ITEMS: usize = 500;
pub(super) const WARM_ITEM_CHECK_INTERVAL: Duration = Duration::from_secs(30);

/// Lane inside [`WarmTimelinePool`] from which a parked handle was reclaimed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WarmPoolLane {
    Visited,
    Predictive,
    Intent,
}

#[derive(Debug, Clone, Copy)]
struct WarmLaneConfig {
    max_visited: usize,
    visited_ttl: Duration,
    max_predictive: usize,
    predictive_ttl: Duration,
    intent_ttl: Duration,
}

impl Default for WarmLaneConfig {
    fn default() -> Self {
        Self {
            max_visited: MAX_VISITED_WARM_TIMELINES,
            visited_ttl: VISITED_WARM_TTL,
            max_predictive: MAX_PREDICTIVE_WARM_TIMELINES,
            predictive_ttl: PREDICTIVE_WARM_TTL,
            intent_ttl: INTENT_WARM_TTL,
        }
    }
}

type OversizedCheckFuture = Pin<Box<dyn Future<Output = bool> + Send>>;
type OversizedCheck<T> = Arc<dyn Fn(&T) -> OversizedCheckFuture + Send + Sync>;

struct WarmEntry<T> {
    value: T,
    parked_at: Instant,
    lru_order: u64,
}

struct WarmPoolState<T> {
    visited: HashMap<TimelineKey, WarmEntry<T>>,
    predictive: HashMap<TimelineKey, WarmEntry<T>>,
    intent_slot: Option<(TimelineKey, WarmEntry<T>)>,
    next_lru_order: u64,
    invalidation_seq: u64,
    global_invalidated_at: u64,
    client_invalidated_at: HashMap<String, u64>,
    predictive_client_invalidated_at: HashMap<String, u64>,
    key_invalidated_at: HashMap<TimelineKey, u64>,
    sweeper: Option<(u64, AbortHandle)>,
    next_sweeper_id: u64,
}

impl<T> WarmPoolState<T> {
    fn new() -> Self {
        Self {
            visited: HashMap::new(),
            predictive: HashMap::new(),
            intent_slot: None,
            next_lru_order: 0,
            invalidation_seq: 0,
            global_invalidated_at: 0,
            client_invalidated_at: HashMap::new(),
            predictive_client_invalidated_at: HashMap::new(),
            key_invalidated_at: HashMap::new(),
            sweeper: None,
            next_sweeper_id: 0,
        }
    }

    fn is_empty(&self) -> bool {
        self.visited.is_empty() && self.predictive.is_empty() && self.intent_slot.is_none()
    }

    fn abort_sweeper(&mut self) {
        if let Some((_, sweeper)) = self.sweeper.take() {
            sweeper.abort();
        }
    }

    fn bump_invalidation_seq(&mut self) -> u64 {
        self.invalidation_seq = self.invalidation_seq.saturating_add(1);
        self.invalidation_seq
    }

    fn is_invalidated(&self, key: &TimelineKey, captured_seq: u64) -> bool {
        if self.global_invalidated_at > captured_seq {
            return true;
        }
        if self
            .client_invalidated_at
            .get(key.client_id())
            .is_some_and(|&seq| seq > captured_seq)
        {
            return true;
        }
        self.key_invalidated_at
            .get(key)
            .is_some_and(|&seq| seq > captured_seq)
    }

    fn is_predictive_invalidated(&self, key: &TimelineKey, captured_seq: u64) -> bool {
        self.is_invalidated(key, captured_seq)
            || self
                .predictive_client_invalidated_at
                .get(key.client_id())
                .is_some_and(|&seq| seq > captured_seq)
    }

    fn sweep_expired_entries_at(&mut self, now: Instant, config: WarmLaneConfig) -> Vec<T> {
        let mut expired: Vec<T> = self
            .visited
            .extract_if(|_, entry| {
                now.saturating_duration_since(entry.parked_at) >= config.visited_ttl
            })
            .map(|(_, entry)| entry.value)
            .collect();
        expired.extend(
            self.predictive
                .extract_if(|_, entry| {
                    now.saturating_duration_since(entry.parked_at) >= config.predictive_ttl
                })
                .map(|(_, entry)| entry.value),
        );
        if self.intent_slot.as_ref().is_some_and(|(_, entry)| {
            now.saturating_duration_since(entry.parked_at) >= config.intent_ttl
        }) && let Some((_, entry)) = self.intent_slot.take()
        {
            expired.push(entry.value);
        }
        expired
    }

    fn sweep_expired_at(&mut self, now: Instant, config: WarmLaneConfig) -> Vec<T> {
        let expired = self.sweep_expired_entries_at(now, config);
        if self.is_empty() {
            self.abort_sweeper();
        }
        expired
    }

    fn earliest_expiry(&self, config: WarmLaneConfig) -> Option<Instant> {
        let visited_min = self
            .visited
            .values()
            .map(|entry| entry.parked_at + config.visited_ttl);
        let predictive_min = self
            .predictive
            .values()
            .map(|entry| entry.parked_at + config.predictive_ttl);
        let intent_min = self
            .intent_slot
            .as_ref()
            .map(|(_, entry)| entry.parked_at + config.intent_ttl);
        visited_min.chain(predictive_min).chain(intent_min).min()
    }
}

/// Three-lane bounded, TTL-expiring pool of detached live room timeline handles.
pub(super) struct WarmTimelinePool<T: Send + Sync + 'static> {
    config: WarmLaneConfig,
    oversized_check: Option<(Duration, OversizedCheck<T>)>,
    sweeper_notify: Arc<Notify>,
    state: Mutex<WarmPoolState<T>>,
}

impl<T: Send + Sync + 'static> Drop for WarmTimelinePool<T> {
    fn drop(&mut self) {
        let state = self.state.get_mut();
        state.abort_sweeper();
        state.visited.clear();
        state.predictive.clear();
        state.intent_slot = None;
    }
}

impl WarmTimelinePool<Arc<matrix_sdk_ui::timeline::Timeline>> {
    pub(super) fn with_defaults() -> Arc<Self> {
        Self::with_config_and_oversized_check(
            WarmLaneConfig::default(),
            WARM_ITEM_CHECK_INTERVAL,
            |timeline| {
                let timeline = Arc::clone(timeline);
                Box::pin(async move { timeline.items().await.len() > MAX_WARM_ITEMS })
            },
        )
    }
}

impl<T: Send + Sync + 'static> WarmTimelinePool<T> {
    #[cfg(test)]
    pub(super) fn new(max_visited: usize, visited_ttl: Duration) -> Arc<Self> {
        Self::with_lanes(
            max_visited,
            visited_ttl,
            MAX_PREDICTIVE_WARM_TIMELINES,
            PREDICTIVE_WARM_TTL,
            visited_ttl,
        )
    }

    #[cfg(test)]
    pub(super) fn with_lanes(
        max_visited: usize,
        visited_ttl: Duration,
        max_predictive: usize,
        predictive_ttl: Duration,
        intent_ttl: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            config: WarmLaneConfig {
                max_visited: max_visited.max(1),
                visited_ttl,
                max_predictive: max_predictive.max(1),
                predictive_ttl,
                intent_ttl,
            },
            oversized_check: None,
            sweeper_notify: Arc::new(Notify::new()),
            state: Mutex::new(WarmPoolState::new()),
        })
    }

    fn with_config_and_oversized_check<F>(
        config: WarmLaneConfig,
        item_check_interval: Duration,
        check: F,
    ) -> Arc<Self>
    where
        F: Fn(&T) -> OversizedCheckFuture + Send + Sync + 'static,
    {
        Arc::new(Self {
            config: WarmLaneConfig {
                max_visited: config.max_visited.max(1),
                max_predictive: config.max_predictive.max(1),
                ..config
            },
            oversized_check: Some((
                item_check_interval.max(Duration::from_millis(1)),
                Arc::new(check),
            )),
            sweeper_notify: Arc::new(Notify::new()),
            state: Mutex::new(WarmPoolState::new()),
        })
    }

    #[cfg(test)]
    pub(super) fn with_oversized_check<F>(
        max_visited: usize,
        visited_ttl: Duration,
        item_check_interval: Duration,
        check: F,
    ) -> Arc<Self>
    where
        F: Fn(&T) -> OversizedCheckFuture + Send + Sync + 'static,
    {
        Self::with_config_and_oversized_check(
            WarmLaneConfig {
                max_visited,
                visited_ttl,
                max_predictive: MAX_PREDICTIVE_WARM_TIMELINES,
                predictive_ttl: PREDICTIVE_WARM_TTL,
                intent_ttl: visited_ttl,
            },
            item_check_interval,
            check,
        )
    }

    /// Snapshot the current invalidation watermark before awaiting retirement
    /// or speculative timeline construction.
    pub(super) fn current_invalidation_seq(&self) -> u64 {
        self.state.lock().invalidation_seq
    }

    /// Park a live room handle into the Visited LRU lane unless an eviction,
    /// close, or reopen invalidated `key` (or its client) after `captured_seq`.
    pub(super) fn park_if_uninvalidated(
        self: &Arc<Self>,
        key: TimelineKey,
        value: T,
        captured_seq: u64,
    ) -> bool {
        self.park_if_uninvalidated_at(key, value, captured_seq, Instant::now())
    }

    pub(super) fn park_if_uninvalidated_at(
        self: &Arc<Self>,
        key: TimelineKey,
        value: T,
        captured_seq: u64,
        now: Instant,
    ) -> bool {
        if !key.scope.is_room() {
            return false;
        }
        let mut dropped = Vec::new();
        let parked = {
            let mut state = self.state.lock();
            dropped.extend(state.sweep_expired_at(now, self.config));
            if state.is_invalidated(&key, captured_seq) {
                false
            } else {
                if state
                    .intent_slot
                    .as_ref()
                    .is_some_and(|(intent_key, _)| intent_key == &key)
                    && let Some((_, displaced_intent)) = state.intent_slot.take()
                {
                    dropped.push(displaced_intent.value);
                }
                if let Some(displaced_predictive) = state.predictive.remove(&key) {
                    dropped.push(displaced_predictive.value);
                }

                if !state.visited.contains_key(&key)
                    && state.visited.len() >= self.config.max_visited
                    && let Some(lru_key) = state
                        .visited
                        .iter()
                        .min_by_key(|(_, entry)| entry.lru_order)
                        .map(|(candidate_key, _)| candidate_key.clone())
                    && let Some(evicted) = state.visited.remove(&lru_key)
                {
                    dropped.push(evicted.value);
                }

                state.next_lru_order = state.next_lru_order.saturating_add(1);
                let lru_order = state.next_lru_order;
                if let Some(previous) = state.visited.insert(
                    key,
                    WarmEntry {
                        value,
                        parked_at: now,
                        lru_order,
                    },
                ) {
                    dropped.push(previous.value);
                }
                self.ensure_sweeper_locked(&mut state);
                true
            }
        };
        drop(dropped);
        parked
    }

    /// Park a proactively warmed live room handle into the bounded
    /// Space-Predictive lane without disturbing the visited or intent lanes,
    /// unless invalidated after `captured_seq` or already present in a
    /// higher-priority lane.
    pub(super) fn park_predictive_if_uninvalidated(
        self: &Arc<Self>,
        key: TimelineKey,
        value: T,
        captured_seq: u64,
    ) -> bool {
        self.park_predictive_if_uninvalidated_at(key, value, captured_seq, Instant::now())
    }

    pub(super) fn park_predictive_if_uninvalidated_at(
        self: &Arc<Self>,
        key: TimelineKey,
        value: T,
        captured_seq: u64,
        now: Instant,
    ) -> bool {
        if !key.scope.is_room() {
            return false;
        }
        let mut dropped = Vec::new();
        let parked = {
            let mut state = self.state.lock();
            dropped.extend(state.sweep_expired_at(now, self.config));
            let already_higher = state.visited.contains_key(&key)
                || state
                    .intent_slot
                    .as_ref()
                    .is_some_and(|(intent_key, _)| intent_key == &key);
            if state.is_predictive_invalidated(&key, captured_seq) || already_higher {
                false
            } else {
                if !state.predictive.contains_key(&key)
                    && state.predictive.len() >= self.config.max_predictive
                    && let Some(lru_key) = state
                        .predictive
                        .iter()
                        .min_by_key(|(_, entry)| entry.lru_order)
                        .map(|(candidate_key, _)| candidate_key.clone())
                    && let Some(evicted) = state.predictive.remove(&lru_key)
                {
                    dropped.push(evicted.value);
                }

                state.next_lru_order = state.next_lru_order.saturating_add(1);
                let lru_order = state.next_lru_order;
                if let Some(previous) = state.predictive.insert(
                    key,
                    WarmEntry {
                        value,
                        parked_at: now,
                        lru_order,
                    },
                ) {
                    dropped.push(previous.value);
                }
                self.ensure_sweeper_locked(&mut state);
                true
            }
        };
        drop(dropped);
        parked
    }

    /// Park a speculatively warmed live room handle into the dedicated 1-room
    /// hover-intent lane without disturbing the visited or predictive lanes,
    /// unless invalidated after `captured_seq` or already present in another lane.
    pub(super) fn park_intent_if_uninvalidated(
        self: &Arc<Self>,
        key: TimelineKey,
        value: T,
        captured_seq: u64,
    ) -> bool {
        self.park_intent_if_uninvalidated_at(key, value, captured_seq, Instant::now())
    }

    pub(super) fn park_intent_if_uninvalidated_at(
        self: &Arc<Self>,
        key: TimelineKey,
        value: T,
        captured_seq: u64,
        now: Instant,
    ) -> bool {
        if !key.scope.is_room() {
            return false;
        }
        let mut dropped = Vec::new();
        let parked = {
            let mut state = self.state.lock();
            dropped.extend(state.sweep_expired_at(now, self.config));
            if state.is_invalidated(&key, captured_seq)
                || state.visited.contains_key(&key)
                || state.predictive.contains_key(&key)
            {
                false
            } else {
                state.next_lru_order = state.next_lru_order.saturating_add(1);
                let lru_order = state.next_lru_order;
                if let Some((_, previous)) = state.intent_slot.replace((
                    key,
                    WarmEntry {
                        value,
                        parked_at: now,
                        lru_order,
                    },
                )) {
                    dropped.push(previous.value);
                }
                self.ensure_sweeper_locked(&mut state);
                true
            }
        };
        drop(dropped);
        parked
    }

    /// Take a live, unexpired handle for `key` checking visited → intent →
    /// predictive, returning both the handle and the lane that matched.
    ///
    /// Invalidates any older in-flight retirement, intent warm, or predictive
    /// warm for the same key so it cannot park behind the reopen.
    pub(super) fn take_with_lane(&self, key: &TimelineKey) -> Option<(T, WarmPoolLane)> {
        self.take_with_lane_at(key, Instant::now())
    }

    pub(super) fn take_with_lane_at(
        &self,
        key: &TimelineKey,
        now: Instant,
    ) -> Option<(T, WarmPoolLane)> {
        let mut expired = Vec::new();
        let taken = {
            let mut state = self.state.lock();
            expired.extend(state.sweep_expired_at(now, self.config));
            let seq = state.bump_invalidation_seq();
            state.key_invalidated_at.insert(key.clone(), seq);
            let removed = state
                .visited
                .remove(key)
                .map(|entry| (entry.value, WarmPoolLane::Visited))
                .or_else(|| {
                    state
                        .intent_slot
                        .as_ref()
                        .is_some_and(|(intent_key, _)| intent_key == key)
                        .then(|| {
                            state
                                .intent_slot
                                .take()
                                .map(|(_, entry)| (entry.value, WarmPoolLane::Intent))
                        })
                        .flatten()
                })
                .or_else(|| {
                    state
                        .predictive
                        .remove(key)
                        .map(|entry| (entry.value, WarmPoolLane::Predictive))
                });
            if state.is_empty() {
                state.abort_sweeper();
            }
            removed
        };
        drop(expired);
        taken
    }

    #[cfg(test)]
    pub(super) fn take(&self, key: &TimelineKey) -> Option<T> {
        self.take_with_lane(key).map(|(value, _)| value)
    }

    #[cfg(test)]
    pub(super) fn take_at(&self, key: &TimelineKey, now: Instant) -> Option<T> {
        self.take_with_lane_at(key, now).map(|(value, _)| value)
    }

    /// Immediately evict `key` from all three lanes and fence out any
    /// concurrent retirement, intent warm, or predictive warm for it.
    pub(super) fn evict_key(&self, key: &TimelineKey) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            dropped.extend(state.sweep_expired_at(Instant::now(), self.config));
            let seq = state.bump_invalidation_seq();
            state.key_invalidated_at.insert(key.clone(), seq);
            if let Some(removed) = state.visited.remove(key) {
                dropped.push(removed.value);
            }
            if let Some(removed) = state.predictive.remove(key) {
                dropped.push(removed.value);
            }
            if state
                .intent_slot
                .as_ref()
                .is_some_and(|(intent_key, _)| intent_key == key)
                && let Some((_, removed)) = state.intent_slot.take()
            {
                dropped.push(removed.value);
            }
            if state.is_empty() {
                state.abort_sweeper();
            }
        }
        drop(dropped);
    }

    /// Immediately evict the room-scoped entry for `(client_id, room_id)`.
    pub(super) fn evict_room(&self, client_id: &str, room_id: &str) {
        self.evict_key(&TimelineKey::new(client_id, room_id));
    }

    /// Immediately evict all Space-Predictive entries belonging to `client_id`
    /// and fence stale predictive parks for that client without disturbing its
    /// visited or hover-intent lanes.
    pub(super) fn evict_predictive_for_client(&self, client_id: &str) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            let seq = state.bump_invalidation_seq();
            state
                .predictive_client_invalidated_at
                .insert(client_id.to_owned(), seq);
            dropped.extend(
                state
                    .predictive
                    .extract_if(|key, _| key.client_id() == client_id)
                    .map(|(_, entry)| entry.value),
            );
            if state.is_empty() {
                state.abort_sweeper();
            }
        }
        drop(dropped);
    }

    /// Returns `true` if any unexpired Space-Predictive entry exists for `client_id`.
    pub(super) fn has_predictive_for_client(&self, client_id: &str) -> bool {
        let mut expired = Vec::new();
        let has_any = {
            let mut state = self.state.lock();
            expired.extend(state.sweep_expired_at(Instant::now(), self.config));
            state
                .predictive
                .keys()
                .any(|key| key.client_id() == client_id)
        };
        drop(expired);
        has_any
    }

    /// Immediately evict every warm timeline belonging to `client_id` across all three lanes.
    pub(super) fn evict_client(&self, client_id: &str) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            let seq = state.bump_invalidation_seq();
            state
                .client_invalidated_at
                .insert(client_id.to_owned(), seq);
            state.predictive_client_invalidated_at.remove(client_id);
            state
                .key_invalidated_at
                .retain(|key, _| key.client_id() != client_id);
            dropped.extend(
                state
                    .visited
                    .extract_if(|key, _| key.client_id() == client_id)
                    .map(|(_, entry)| entry.value),
            );
            dropped.extend(
                state
                    .predictive
                    .extract_if(|key, _| key.client_id() == client_id)
                    .map(|(_, entry)| entry.value),
            );
            if state
                .intent_slot
                .as_ref()
                .is_some_and(|(intent_key, _)| intent_key.client_id() == client_id)
                && let Some((_, removed)) = state.intent_slot.take()
            {
                dropped.push(removed.value);
            }
            if state.is_empty() {
                state.abort_sweeper();
            }
        }
        drop(dropped);
    }

    /// Immediately evict every warm timeline across all clients and all three lanes.
    pub(super) fn evict_all(&self) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            let seq = state.bump_invalidation_seq();
            state.global_invalidated_at = seq;
            state.client_invalidated_at.clear();
            state.predictive_client_invalidated_at.clear();
            state.key_invalidated_at.clear();
            dropped.extend(state.visited.drain().map(|(_, entry)| entry.value));
            dropped.extend(state.predictive.drain().map(|(_, entry)| entry.value));
            if let Some((_, removed)) = state.intent_slot.take() {
                dropped.push(removed.value);
            }
            state.abort_sweeper();
        }
        drop(dropped);
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        let state = self.state.lock();
        state.visited.len() + state.predictive.len() + usize::from(state.intent_slot.is_some())
    }

    #[cfg(test)]
    pub(super) fn visited_len(&self) -> usize {
        self.state.lock().visited.len()
    }

    #[cfg(test)]
    pub(super) fn predictive_len(&self) -> usize {
        self.state.lock().predictive.len()
    }

    #[cfg(test)]
    pub(super) fn has_predictive(&self, key: &TimelineKey) -> bool {
        self.state.lock().predictive.contains_key(key)
    }

    #[cfg(test)]
    pub(super) fn has_intent(&self, key: &TimelineKey) -> bool {
        self.state
            .lock()
            .intent_slot
            .as_ref()
            .is_some_and(|(intent_key, _)| intent_key == key)
    }

    #[cfg(test)]
    pub(super) fn sweep_expired_at(&self, now: Instant) -> usize {
        let dropped = {
            let mut state = self.state.lock();
            state.sweep_expired_at(now, self.config)
        };
        let count = dropped.len();
        drop(dropped);
        count
    }

    fn ensure_sweeper_locked(self: &Arc<Self>, state: &mut WarmPoolState<T>) {
        if state.is_empty() {
            return;
        }
        if state.sweeper.is_some() {
            self.sweeper_notify.notify_one();
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        state.next_sweeper_id = state.next_sweeper_id.saturating_add(1);
        let sweeper_id = state.next_sweeper_id;
        let weak: Weak<Self> = Arc::downgrade(self);
        let config = self.config;
        let oversized_check = self.oversized_check.clone();
        let notify = Arc::clone(&self.sweeper_notify);
        let task =
            handle.spawn(async move {
                let mut next_item_check = oversized_check
                    .as_ref()
                    .map(|(interval, _)| Instant::now() + *interval);
                loop {
                    let (next_deadline, item_checks) = {
                        let Some(pool) = weak.upgrade() else {
                            return;
                        };
                        let now = Instant::now();
                        let (expired, earliest_expiry, checks) = {
                            let mut state = pool.state.lock();
                            if state
                                .sweeper
                                .as_ref()
                                .is_none_or(|(id, _)| *id != sweeper_id)
                            {
                                return;
                            }
                            let expired = state.sweep_expired_entries_at(now, config);
                            let earliest_expiry = state.earliest_expiry(config);
                            if earliest_expiry.is_none() {
                                state.sweeper = None;
                                (expired, None, Vec::new())
                            } else {
                                let checks = match (&oversized_check, next_item_check) {
                                    (Some((_, check)), Some(due_at)) if now >= due_at => {
                                        let mut checks: Vec<_> = state
                                            .visited
                                            .iter()
                                            .map(|(key, entry)| {
                                                (key.clone(), entry.lru_order, check(&entry.value))
                                            })
                                            .collect();
                                        checks.extend(state.predictive.iter().map(
                                            |(key, entry)| {
                                                (key.clone(), entry.lru_order, check(&entry.value))
                                            },
                                        ));
                                        if let Some((key, entry)) = state.intent_slot.as_ref() {
                                            checks.push((
                                                key.clone(),
                                                entry.lru_order,
                                                check(&entry.value),
                                            ));
                                        }
                                        checks
                                    }
                                    _ => Vec::new(),
                                };
                                (expired, earliest_expiry, checks)
                            }
                        };
                        drop(expired);
                        let Some(earliest_expiry) = earliest_expiry else {
                            return;
                        };
                        (earliest_expiry, checks)
                    };

                    // Run async item-count checks strictly outside the pool mutex so
                    // foreground opens/takes are never blocked on timeline locks.
                    if !item_checks.is_empty() {
                        let mut oversized = Vec::new();
                        for (key, lru_order, is_oversized) in item_checks {
                            if is_oversized.await {
                                oversized.push((key, lru_order));
                            }
                        }
                        if let Some((interval, _)) = &oversized_check {
                            next_item_check = Some(Instant::now() + *interval);
                        }
                        let mut should_return = false;
                        if !oversized.is_empty() {
                            let Some(pool) = weak.upgrade() else {
                                return;
                            };
                            let dropped =
                                {
                                    let mut state = pool.state.lock();
                                    if state
                                        .sweeper
                                        .as_ref()
                                        .is_none_or(|(id, _)| *id != sweeper_id)
                                    {
                                        return;
                                    }
                                    let mut dropped = Vec::new();
                                    for (key, expected_lru_order) in oversized {
                                        if state.visited.get(&key).is_some_and(|entry| {
                                            entry.lru_order == expected_lru_order
                                        }) && let Some(removed) = state.visited.remove(&key)
                                        {
                                            dropped.push(removed.value);
                                        }
                                        if state.predictive.get(&key).is_some_and(|entry| {
                                            entry.lru_order == expected_lru_order
                                        }) && let Some(removed) = state.predictive.remove(&key)
                                        {
                                            dropped.push(removed.value);
                                        }
                                        if state.intent_slot.as_ref().is_some_and(
                                            |(intent_key, entry)| {
                                                intent_key == &key
                                                    && entry.lru_order == expected_lru_order
                                            },
                                        ) && let Some((_, removed)) = state.intent_slot.take()
                                        {
                                            dropped.push(removed.value);
                                        }
                                    }
                                    if state.is_empty() {
                                        state.sweeper = None;
                                        should_return = true;
                                    }
                                    dropped
                                };
                            drop(dropped);
                        }
                        if should_return {
                            return;
                        }
                        continue;
                    }

                    let sleep_until = match next_item_check {
                        Some(check_at) => next_deadline.min(check_at),
                        None => next_deadline,
                    };
                    tokio::select! {
                        () = tokio::time::sleep_until(sleep_until) => {}
                        () = notify.notified() => {}
                    }
                }
            });
        state.sweeper = Some((sweeper_id, task.abort_handle()));
    }
}

impl<T: Clone + Send + Sync + 'static> WarmTimelinePool<T> {
    /// Non-destructively clone an unexpired handle from any lane without
    /// bumping invalidation watermarks (checking visited → intent → predictive).
    pub(super) fn peek_cloned(&self, key: &TimelineKey) -> Option<T> {
        self.peek_cloned_at(key, Instant::now())
    }

    pub(super) fn peek_cloned_at(&self, key: &TimelineKey, now: Instant) -> Option<T> {
        let mut expired = Vec::new();
        let found = {
            let mut state = self.state.lock();
            expired.extend(state.sweep_expired_at(now, self.config));
            state
                .visited
                .get(key)
                .map(|entry| entry.value.clone())
                .or_else(|| {
                    state
                        .intent_slot
                        .as_ref()
                        .filter(|(intent_key, _)| intent_key == key)
                        .map(|(_, entry)| entry.value.clone())
                })
                .or_else(|| state.predictive.get(key).map(|entry| entry.value.clone()))
        };
        drop(expired);
        found
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use tokio::time::Instant;
    use tungstn_ipc_types::TimelineScope;

    use super::{
        INTENT_WARM_TTL, MAX_PREDICTIVE_WARM_TIMELINES, MAX_VISITED_WARM_TIMELINES,
        PREDICTIVE_WARM_TTL, TimelineKey, VISITED_WARM_TTL, WarmPoolLane, WarmTimelinePool,
    };

    struct DropCounter {
        id: &'static str,
        drops: Arc<AtomicUsize>,
    }

    impl DropCounter {
        fn new(id: &'static str, drops: &Arc<AtomicUsize>) -> Self {
            Self {
                id,
                drops: Arc::clone(drops),
            }
        }
    }

    impl Drop for DropCounter {
        fn drop(&mut self) {
            self.drops.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn park_take_and_lru_eviction_respect_capacity() {
        let pool = WarmTimelinePool::<&'static str>::new(2, Duration::from_secs(60));
        let t0 = Instant::now();
        let k1 = TimelineKey::new("c1", "!r1:example.org");
        let k2 = TimelineKey::new("c1", "!r2:example.org");
        let k3 = TimelineKey::new("c1", "!r3:example.org");

        let seq = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated_at(k1.clone(), "t1", seq, t0));
        assert!(pool.park_if_uninvalidated_at(k2.clone(), "t2", seq, t0));
        // Inserting k3 evicts k1 (least recently parked).
        assert!(pool.park_if_uninvalidated_at(k3.clone(), "t3", seq, t0));
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.take_at(&k1, t0), None);
        assert_eq!(
            pool.take_with_lane_at(&k2, t0),
            Some(("t2", WarmPoolLane::Visited))
        );
        assert_eq!(
            pool.take_with_lane_at(&k3, t0),
            Some(("t3", WarmPoolLane::Visited))
        );
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn rejects_thread_scoped_keys_across_all_lanes() {
        let pool = WarmTimelinePool::<&'static str>::new(3, Duration::from_secs(60));
        let thread_key = TimelineKey::scoped(
            "c1",
            "!r1:example.org",
            TimelineScope::Thread {
                root_event_id: "$root".to_owned(),
            },
        );
        let seq = pool.current_invalidation_seq();
        let now = Instant::now();
        assert!(!pool.park_if_uninvalidated_at(thread_key.clone(), "visited", seq, now));
        assert!(!pool.park_predictive_if_uninvalidated_at(
            thread_key.clone(),
            "predictive",
            seq,
            now
        ));
        assert!(!pool.park_intent_if_uninvalidated_at(thread_key, "intent", seq, now));
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn three_lane_default_caps_enforce_three_visited_two_predictive_one_intent_total_six() {
        assert_eq!(MAX_VISITED_WARM_TIMELINES, 3);
        assert_eq!(MAX_PREDICTIVE_WARM_TIMELINES, 2);
        assert_eq!(VISITED_WARM_TTL, Duration::from_secs(120));
        assert_eq!(PREDICTIVE_WARM_TTL, Duration::from_secs(90));
        assert_eq!(INTENT_WARM_TTL, Duration::from_secs(120));

        let pool = WarmTimelinePool::<usize>::with_lanes(
            MAX_VISITED_WARM_TIMELINES,
            VISITED_WARM_TTL,
            MAX_PREDICTIVE_WARM_TIMELINES,
            PREDICTIVE_WARM_TTL,
            INTENT_WARM_TTL,
        );
        let t0 = Instant::now();
        let seq = pool.current_invalidation_seq();

        // Fill visited lane (3 slots) + overflow by 1 -> evicts !v0.
        for i in 0..4 {
            let key = TimelineKey::new("c1", format!("!v{i}:example.org"));
            assert!(pool.park_if_uninvalidated_at(key, i, seq, t0));
        }
        assert_eq!(pool.visited_len(), 3);

        // Fill space-predictive lane (2 slots) + overflow by 1 -> evicts !p0 without touching visited.
        for i in 0..3 {
            let key = TimelineKey::new("c1", format!("!p{i}:example.org"));
            assert!(pool.park_predictive_if_uninvalidated_at(key, 100 + i, seq, t0));
        }
        assert_eq!(pool.predictive_len(), 2);
        assert_eq!(pool.visited_len(), 3);

        // Fill hover-intent lane (1 slot) + overflow by 1 -> replaces !i0 without touching visited or predictive.
        let i0 = TimelineKey::new("c1", "!i0:example.org");
        let i1 = TimelineKey::new("c1", "!i1:example.org");
        assert!(pool.park_intent_if_uninvalidated_at(i0.clone(), 200, seq, t0));
        assert!(pool.park_intent_if_uninvalidated_at(i1.clone(), 201, seq, t0));

        // Hard total cap = 3 + 2 + 1 = 6.
        assert_eq!(pool.len(), 6);
        assert_eq!(pool.visited_len(), 3);
        assert_eq!(pool.predictive_len(), 2);
        assert!(pool.has_intent(&i1));
        assert!(!pool.has_intent(&i0));

        // Verify evicted keys are absent and remaining keys return the right WarmPoolLane.
        assert_eq!(
            pool.take_with_lane_at(&TimelineKey::new("c1", "!v0:example.org"), t0),
            None
        );
        assert_eq!(
            pool.take_with_lane_at(&TimelineKey::new("c1", "!p0:example.org"), t0),
            None
        );
        assert_eq!(pool.take_with_lane_at(&i0, t0), None);

        for i in 1..=3 {
            let key = TimelineKey::new("c1", format!("!v{i}:example.org"));
            assert_eq!(
                pool.take_with_lane_at(&key, t0),
                Some((i, WarmPoolLane::Visited))
            );
        }
        for i in 1..=2 {
            let key = TimelineKey::new("c1", format!("!p{i}:example.org"));
            assert_eq!(
                pool.take_with_lane_at(&key, t0),
                Some((100 + i, WarmPoolLane::Predictive))
            );
        }
        assert_eq!(
            pool.take_with_lane_at(&i1, t0),
            Some((201, WarmPoolLane::Intent))
        );
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn predictive_ttl_90s_expires_before_visited_and_intent_ttl_120s() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::with_lanes(
            MAX_VISITED_WARM_TIMELINES,
            VISITED_WARM_TTL,
            MAX_PREDICTIVE_WARM_TIMELINES,
            PREDICTIVE_WARM_TTL,
            INTENT_WARM_TTL,
        );
        let t0 = Instant::now();
        let k_visited = TimelineKey::new("c1", "!visited:example.org");
        let k_predictive = TimelineKey::new("c1", "!predictive:example.org");
        let k_intent = TimelineKey::new("c1", "!intent:example.org");
        let seq = pool.current_invalidation_seq();

        assert!(pool.park_if_uninvalidated_at(k_visited, DropCounter::new("v", &drops), seq, t0,));
        assert!(pool.park_predictive_if_uninvalidated_at(
            k_predictive.clone(),
            DropCounter::new("p", &drops),
            seq,
            t0,
        ));
        assert!(pool.park_intent_if_uninvalidated_at(
            k_intent.clone(),
            DropCounter::new("i", &drops),
            seq,
            t0,
        ));
        assert_eq!(pool.len(), 3);

        // At t0 + 90s, predictive expires while visited and intent remain valid.
        let t90 = t0 + Duration::from_secs(90);
        assert_eq!(pool.sweep_expired_at(t90), 1);
        assert_eq!(drops.load(Ordering::SeqCst), 1);
        assert!(!pool.has_predictive(&k_predictive));
        assert_eq!(pool.visited_len(), 1);
        assert!(pool.has_intent(&k_intent));

        // At t0 + 119s, visited and intent are still live.
        let t119 = t0 + Duration::from_secs(119);
        assert_eq!(pool.sweep_expired_at(t119), 0);
        assert_eq!(pool.len(), 2);

        // At t0 + 120s, visited and intent expire.
        let t120 = t0 + Duration::from_secs(120);
        assert_eq!(pool.sweep_expired_at(t120), 2);
        assert_eq!(drops.load(Ordering::SeqCst), 3);
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn evict_predictive_for_client_is_client_scoped_preserves_visited_and_fences_stale_parks() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(3, Duration::from_secs(120));
        let t0 = Instant::now();
        let c1_visited = TimelineKey::new("c1", "!v1:example.org");
        let c1_intent = TimelineKey::new("c1", "!i1:example.org");
        let c1_pred = TimelineKey::new("c1", "!p1:example.org");
        let c2_pred = TimelineKey::new("c2", "!p2:example.org");

        let seq_before = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated_at(
            c1_visited,
            DropCounter::new("c1-v", &drops),
            seq_before,
            t0,
        ));
        assert!(pool.park_intent_if_uninvalidated_at(
            c1_intent.clone(),
            DropCounter::new("c1-i", &drops),
            seq_before,
            t0,
        ));
        assert!(pool.park_predictive_if_uninvalidated_at(
            c1_pred.clone(),
            DropCounter::new("c1-p", &drops),
            seq_before,
            t0,
        ));
        assert!(pool.park_predictive_if_uninvalidated_at(
            c2_pred.clone(),
            DropCounter::new("c2-p", &drops),
            seq_before,
            t0,
        ));

        // Space switch on c1 evicts only c1's predictive entries.
        pool.evict_predictive_for_client("c1");
        assert_eq!(drops.load(Ordering::SeqCst), 1);
        assert!(!pool.has_predictive(&c1_pred));
        assert!(pool.has_predictive(&c2_pred));
        assert_eq!(pool.visited_len(), 1);
        assert!(pool.has_intent(&c1_intent));

        // Stale predictive park captured before evict_predictive_for_client is fenced out.
        assert!(!pool.park_predictive_if_uninvalidated_at(
            c1_pred.clone(),
            DropCounter::new("c1-stale-p", &drops),
            seq_before,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 2);

        // Visited park with seq_before still succeeds (space switch did not invalidate visited).
        let c1_visited_2 = TimelineKey::new("c1", "!v2:example.org");
        assert!(pool.park_if_uninvalidated_at(
            c1_visited_2,
            DropCounter::new("c1-v2", &drops),
            seq_before,
            t0,
        ));

        // Fresh predictive park after evict_predictive_for_client succeeds.
        let seq_after = pool.current_invalidation_seq();
        assert!(pool.park_predictive_if_uninvalidated_at(
            c1_pred.clone(),
            DropCounter::new("c1-fresh-p", &drops),
            seq_after,
            t0,
        ));
        assert!(pool.has_predictive(&c1_pred));
    }

    #[test]
    fn duplicate_key_deduplicates_across_lanes_and_promotes_to_visited() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(3, Duration::from_secs(120));
        let t0 = Instant::now();
        let key = TimelineKey::new("c1", "!dup:example.org");
        let seq = pool.current_invalidation_seq();

        // Park in predictive first.
        assert!(pool.park_predictive_if_uninvalidated_at(
            key.clone(),
            DropCounter::new("pred", &drops),
            seq,
            t0,
        ));
        assert!(pool.has_predictive(&key));

        // Intent does not duplicate an already-predictive key.
        assert!(!pool.park_intent_if_uninvalidated_at(
            key.clone(),
            DropCounter::new("intent-dup", &drops),
            seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 1);

        // Parking into visited displaces predictive copy so the room only exists once.
        assert!(pool.park_if_uninvalidated_at(
            key.clone(),
            DropCounter::new("visited", &drops),
            seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 2);
        assert!(!pool.has_predictive(&key));
        assert_eq!(pool.visited_len(), 1);
        assert_eq!(pool.len(), 1);

        // Predictive does not overwrite an already-visited key.
        assert!(!pool.park_predictive_if_uninvalidated_at(
            key.clone(),
            DropCounter::new("pred-dup", &drops),
            seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 3);

        let (taken, lane) = pool.take_with_lane_at(&key, t0).expect("visited entry");
        assert_eq!(lane, WarmPoolLane::Visited);
        assert_eq!(taken.id, "visited");
        drop(taken);
        assert_eq!(drops.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn ttl_expires_entries_lazily_on_take_and_sweep() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(3, Duration::from_secs(120));
        let t0 = Instant::now();
        let k1 = TimelineKey::new("c1", "!r1:example.org");
        let k2 = TimelineKey::new("c1", "!r2:example.org");

        let seq = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated_at(k1.clone(), DropCounter::new("r1", &drops), seq, t0));
        assert!(pool.park_if_uninvalidated_at(
            k2.clone(),
            DropCounter::new("r2", &drops),
            seq,
            t0 + Duration::from_secs(60),
        ));

        // At t0 + 120s, k1 is expired while k2 is still valid.
        let t1 = t0 + Duration::from_secs(120);
        assert!(pool.take_at(&k1, t1).is_none());
        assert_eq!(drops.load(Ordering::SeqCst), 1);
        assert_eq!(pool.take_at(&k2, t1).map(|entry| entry.id), Some("r2"));
        assert_eq!(drops.load(Ordering::SeqCst), 2);

        // Sweeping past TTL drops remaining entries.
        let seq2 = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated_at(k1, DropCounter::new("r1-b", &drops), seq2, t1));
        assert_eq!(pool.sweep_expired_at(t1 + Duration::from_secs(121)), 1);
        assert_eq!(drops.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn evictions_immediately_drop_matching_entries_and_fence_stale_parks() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(3, Duration::from_secs(120));
        let t0 = Instant::now();
        let c1_r1 = TimelineKey::new("c1", "!r1:example.org");
        let c1_r2 = TimelineKey::new("c1", "!r2:example.org");
        let c1_p1 = TimelineKey::new("c1", "!p1:example.org");
        let c2_r1 = TimelineKey::new("c2", "!r1:example.org");

        let stale_seq = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated_at(
            c1_r1.clone(),
            DropCounter::new("c1-r1", &drops),
            stale_seq,
            t0,
        ));
        assert!(pool.park_if_uninvalidated_at(
            c1_r2.clone(),
            DropCounter::new("c1-r2", &drops),
            stale_seq,
            t0,
        ));
        assert!(pool.park_predictive_if_uninvalidated_at(
            c1_p1.clone(),
            DropCounter::new("c1-p1", &drops),
            stale_seq,
            t0,
        ));
        assert!(pool.park_if_uninvalidated_at(
            c2_r1.clone(),
            DropCounter::new("c2-r1", &drops),
            stale_seq,
            t0,
        ));

        // evict_key drops only c1_r1 and fences stale_seq for c1_r1.
        pool.evict_key(&c1_r1);
        assert_eq!(drops.load(Ordering::SeqCst), 1);
        assert!(!pool.park_if_uninvalidated_at(
            c1_r1,
            DropCounter::new("stale-park", &drops),
            stale_seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 2);

        // evict_client drops remaining c1 entries (both visited and predictive) without touching c2.
        pool.evict_client("c1");
        assert_eq!(drops.load(Ordering::SeqCst), 4);
        assert!(!pool.park_if_uninvalidated_at(
            c1_r2,
            DropCounter::new("stale-client-park", &drops),
            stale_seq,
            t0,
        ));
        assert!(!pool.park_predictive_if_uninvalidated_at(
            c1_p1,
            DropCounter::new("stale-client-pred", &drops),
            stale_seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 6);
        assert_eq!(pool.len(), 1);

        // evict_all clears c2 and fences stale_seq globally.
        pool.evict_all();
        assert_eq!(drops.load(Ordering::SeqCst), 7);
        assert!(!pool.park_if_uninvalidated_at(
            c2_r1,
            DropCounter::new("stale-global-park", &drops),
            stale_seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 8);
    }

    #[tokio::test(start_paused = true)]
    async fn background_sweeper_wakes_for_shorter_predictive_ttl_and_drops_without_new_opens() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::with_lanes(
            MAX_VISITED_WARM_TIMELINES,
            VISITED_WARM_TTL,
            MAX_PREDICTIVE_WARM_TIMELINES,
            PREDICTIVE_WARM_TTL,
            INTENT_WARM_TTL,
        );
        let k_visited = TimelineKey::new("c1", "!visited-swept:example.org");
        let k_pred = TimelineKey::new("c1", "!pred-swept:example.org");
        let seq = pool.current_invalidation_seq();

        assert!(pool.park_if_uninvalidated(k_visited, DropCounter::new("visited", &drops), seq,));
        tokio::task::yield_now().await;

        // Park a predictive entry with shorter 90s TTL after sweeper is already sleeping for 120s.
        assert!(pool.park_predictive_if_uninvalidated(
            k_pred.clone(),
            DropCounter::new("pred", &drops),
            seq,
        ));
        tokio::task::yield_now().await;
        assert_eq!(pool.len(), 2);
        assert_eq!(drops.load(Ordering::SeqCst), 0);

        tokio::time::advance(Duration::from_secs(91)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(!pool.has_predictive(&k_pred));
        assert_eq!(pool.visited_len(), 1);
        assert_eq!(drops.load(Ordering::SeqCst), 1);

        tokio::time::advance(Duration::from_secs(30)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert_eq!(pool.len(), 0);
        assert_eq!(drops.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn async_sweeper_evicts_oversized_entries_across_all_three_lanes() {
        struct GrowableEntry {
            id: &'static str,
            items: Arc<AtomicUsize>,
            drops: Arc<AtomicUsize>,
        }

        impl Drop for GrowableEntry {
            fn drop(&mut self) {
                self.drops.fetch_add(1, Ordering::SeqCst);
            }
        }

        let drops = Arc::new(AtomicUsize::new(0));
        let growing_visited = Arc::new(AtomicUsize::new(10));
        let growing_predictive = Arc::new(AtomicUsize::new(10));
        let growing_intent = Arc::new(AtomicUsize::new(10));
        let steady_items = Arc::new(AtomicUsize::new(10));
        let pool = WarmTimelinePool::<GrowableEntry>::with_oversized_check(
            MAX_VISITED_WARM_TIMELINES,
            VISITED_WARM_TTL,
            super::WARM_ITEM_CHECK_INTERVAL,
            |entry| {
                let items = Arc::clone(&entry.items);
                Box::pin(async move {
                    tokio::task::yield_now().await;
                    items.load(Ordering::SeqCst) > super::MAX_WARM_ITEMS
                })
            },
        );

        let k_visited = TimelineKey::new("c1", "!growing-v:example.org");
        let k_predictive = TimelineKey::new("c1", "!growing-p:example.org");
        let k_intent = TimelineKey::new("c1", "!growing-i:example.org");
        let k_steady = TimelineKey::new("c1", "!steady:example.org");
        let seq = pool.current_invalidation_seq();

        assert!(pool.park_if_uninvalidated(
            k_visited.clone(),
            GrowableEntry {
                id: "growing-v",
                items: Arc::clone(&growing_visited),
                drops: Arc::clone(&drops),
            },
            seq,
        ));
        assert!(pool.park_predictive_if_uninvalidated(
            k_predictive.clone(),
            GrowableEntry {
                id: "growing-p",
                items: Arc::clone(&growing_predictive),
                drops: Arc::clone(&drops),
            },
            seq,
        ));
        assert!(pool.park_intent_if_uninvalidated(
            k_intent.clone(),
            GrowableEntry {
                id: "growing-i",
                items: Arc::clone(&growing_intent),
                drops: Arc::clone(&drops),
            },
            seq,
        ));
        assert!(pool.park_if_uninvalidated(
            k_steady.clone(),
            GrowableEntry {
                id: "steady",
                items: Arc::clone(&steady_items),
                drops: Arc::clone(&drops),
            },
            seq,
        ));

        // First periodic check: all entries are within MAX_WARM_ITEMS.
        tokio::time::advance(super::WARM_ITEM_CHECK_INTERVAL).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert_eq!(pool.len(), 4);
        assert_eq!(drops.load(Ordering::SeqCst), 0);

        // Grow one entry in each of the 3 lanes beyond MAX_WARM_ITEMS.
        growing_visited.store(super::MAX_WARM_ITEMS + 1, Ordering::SeqCst);
        growing_predictive.store(super::MAX_WARM_ITEMS + 1, Ordering::SeqCst);
        growing_intent.store(super::MAX_WARM_ITEMS + 1, Ordering::SeqCst);
        tokio::time::advance(super::WARM_ITEM_CHECK_INTERVAL).await;
        for _ in 0..6 {
            tokio::task::yield_now().await;
        }

        assert_eq!(pool.len(), 1);
        assert_eq!(drops.load(Ordering::SeqCst), 3);
        assert!(pool.take(&k_visited).is_none());
        assert!(pool.take(&k_predictive).is_none());
        assert!(pool.take(&k_intent).is_none());
        assert_eq!(pool.take(&k_steady).map(|entry| entry.id), Some("steady"));
        assert_eq!(drops.load(Ordering::SeqCst), 4);
    }

    #[tokio::test(start_paused = true)]
    async fn async_sweeper_does_not_evict_reparked_entry_with_newer_lru_order() {
        use tokio::sync::oneshot;

        let drops = Arc::new(AtomicUsize::new(0));
        let (check_started_tx, check_started_rx) = oneshot::channel::<()>();
        let (release_check_tx, release_check_rx) = oneshot::channel::<()>();
        let check_started_tx = Arc::new(parking_lot::Mutex::new(Some(check_started_tx)));
        let release_check_rx = Arc::new(parking_lot::Mutex::new(Some(release_check_rx)));

        let pool = WarmTimelinePool::<DropCounter>::with_oversized_check(
            MAX_VISITED_WARM_TIMELINES,
            VISITED_WARM_TTL,
            super::WARM_ITEM_CHECK_INTERVAL,
            move |entry| {
                let is_old = entry.id == "old";
                let started = if is_old {
                    check_started_tx.lock().take()
                } else {
                    None
                };
                let release = if is_old {
                    release_check_rx.lock().take()
                } else {
                    None
                };
                Box::pin(async move {
                    if let Some(tx) = started {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release {
                        let _ = rx.await;
                    }
                    is_old
                })
            },
        );

        let key = TimelineKey::new("c1", "!reparked:example.org");
        let seq = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated(key.clone(), DropCounter::new("old", &drops), seq));

        // Wake the periodic sweeper and pause inside the async check for "old".
        tokio::time::advance(super::WARM_ITEM_CHECK_INTERVAL).await;
        check_started_rx
            .await
            .expect("sweeper started async check outside pool lock");

        // Pool mutex is NOT held across the async check: take "old" and re-park
        // a fresh entry with a newer lru_order under the same key.
        let taken = pool.take(&key).expect("old entry is still takeable");
        assert_eq!(taken.id, "old");
        drop(taken);
        assert_eq!(drops.load(Ordering::SeqCst), 1);

        let seq2 = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated(key.clone(), DropCounter::new("fresh", &drops), seq2));

        // Release the in-flight stale check (which reports "old" as oversized).
        release_check_tx
            .send(())
            .expect("release suspended async check");
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }

        // The newly re-parked entry has a newer lru_order and must NOT be evicted.
        assert_eq!(pool.len(), 1);
        assert_eq!(pool.take(&key).map(|entry| entry.id), Some("fresh"));
        assert_eq!(drops.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn intent_slot_does_not_evict_visited_lru_and_is_taken_and_replaced() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(2, Duration::from_secs(120));
        let t0 = Instant::now();
        let visited_a = TimelineKey::new("c1", "!visited-a:example.org");
        let visited_b = TimelineKey::new("c1", "!visited-b:example.org");
        let intent_1 = TimelineKey::new("c1", "!intent-1:example.org");
        let intent_2 = TimelineKey::new("c1", "!intent-2:example.org");

        let seq = pool.current_invalidation_seq();
        assert!(pool.park_if_uninvalidated_at(
            visited_a.clone(),
            DropCounter::new("va", &drops),
            seq,
            t0,
        ));
        assert!(pool.park_if_uninvalidated_at(
            visited_b.clone(),
            DropCounter::new("vb", &drops),
            seq,
            t0,
        ));
        assert_eq!(pool.visited_len(), 2);

        // Hovering room 1 parks into the dedicated 1-room intent slot without evicting visited rooms.
        assert!(pool.park_intent_if_uninvalidated_at(
            intent_1.clone(),
            DropCounter::new("i1", &drops),
            seq,
            t0,
        ));
        assert_eq!(pool.visited_len(), 2);
        assert!(pool.has_intent(&intent_1));
        assert_eq!(drops.load(Ordering::SeqCst), 0);

        // Hovering room 2 replaces intent_1 without touching visited_a or visited_b.
        assert!(pool.park_intent_if_uninvalidated_at(
            intent_2.clone(),
            DropCounter::new("i2", &drops),
            seq,
            t0,
        ));
        assert_eq!(pool.visited_len(), 2);
        assert!(!pool.has_intent(&intent_1));
        assert!(pool.has_intent(&intent_2));
        assert_eq!(drops.load(Ordering::SeqCst), 1);

        // Parking an intent for an already-visited room does not duplicate or overwrite it.
        assert!(!pool.park_intent_if_uninvalidated_at(
            visited_a.clone(),
            DropCounter::new("dup", &drops),
            seq,
            t0,
        ));
        assert!(pool.has_intent(&intent_2));
        assert_eq!(drops.load(Ordering::SeqCst), 2);

        // take_with_lane() finds the intent slot AND all visited entries remain intact.
        assert_eq!(
            pool.take_with_lane_at(&intent_2, t0)
                .map(|(entry, lane)| (entry.id, lane)),
            Some(("i2", WarmPoolLane::Intent))
        );
        assert!(!pool.has_intent(&intent_2));
        assert_eq!(
            pool.take_with_lane_at(&visited_a, t0)
                .map(|(entry, lane)| (entry.id, lane)),
            Some(("va", WarmPoolLane::Visited))
        );
        assert_eq!(
            pool.take_with_lane_at(&visited_b, t0)
                .map(|(entry, lane)| (entry.id, lane)),
            Some(("vb", WarmPoolLane::Visited))
        );
        assert_eq!(pool.len(), 0);
        assert_eq!(drops.load(Ordering::SeqCst), 5);
    }

    #[test]
    fn intent_slot_respects_invalidation_seq_and_evictions() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(3, Duration::from_secs(120));
        let t0 = Instant::now();
        let k1 = TimelineKey::new("c1", "!intent-k1:example.org");
        let k2 = TimelineKey::new("c2", "!intent-k2:example.org");

        let seq_before = pool.current_invalidation_seq();
        pool.evict_key(&k1);
        assert!(!pool.park_intent_if_uninvalidated_at(
            k1.clone(),
            DropCounter::new("stale", &drops),
            seq_before,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 1);

        let seq_after = pool.current_invalidation_seq();
        assert!(pool.park_intent_if_uninvalidated_at(
            k1.clone(),
            DropCounter::new("fresh-c1", &drops),
            seq_after,
            t0,
        ));
        assert!(pool.has_intent(&k1));
        // evict_client for another client leaves c1 intent untouched.
        pool.evict_client("c2");
        assert!(pool.has_intent(&k1));
        // evict_client for c1 drops c1 intent immediately.
        pool.evict_client("c1");
        assert!(!pool.has_intent(&k1));
        assert_eq!(drops.load(Ordering::SeqCst), 2);

        let seq_c2 = pool.current_invalidation_seq();
        assert!(pool.park_intent_if_uninvalidated_at(
            k2.clone(),
            DropCounter::new("fresh-c2", &drops),
            seq_c2,
            t0,
        ));
        pool.evict_all();
        assert!(!pool.has_intent(&k2));
        assert_eq!(drops.load(Ordering::SeqCst), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn sweeper_evicts_expired_and_oversized_intent_slot_entries() {
        let drops = Arc::new(AtomicUsize::new(0));
        let items = Arc::new(AtomicUsize::new(10));
        let pool = WarmTimelinePool::<DropCounter>::with_oversized_check(
            MAX_VISITED_WARM_TIMELINES,
            Duration::from_secs(120),
            super::WARM_ITEM_CHECK_INTERVAL,
            {
                let items = Arc::clone(&items);
                move |_| {
                    let items = Arc::clone(&items);
                    Box::pin(async move { items.load(Ordering::SeqCst) > super::MAX_WARM_ITEMS })
                }
            },
        );

        // Oversized check evicts the intent slot.
        let k_big = TimelineKey::new("c1", "!intent-big:example.org");
        let seq = pool.current_invalidation_seq();
        assert!(pool.park_intent_if_uninvalidated(
            k_big.clone(),
            DropCounter::new("big", &drops),
            seq,
        ));
        // Let the spawned sweeper task register its initial sleep_until deadline.
        tokio::task::yield_now().await;
        items.store(super::MAX_WARM_ITEMS + 1, Ordering::SeqCst);
        tokio::time::advance(super::WARM_ITEM_CHECK_INTERVAL).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(!pool.has_intent(&k_big));
        assert_eq!(drops.load(Ordering::SeqCst), 1);

        // TTL expiry evicts the intent slot even when item count is small.
        items.store(5, Ordering::SeqCst);
        let k_ttl = TimelineKey::new("c1", "!intent-ttl:example.org");
        let seq2 = pool.current_invalidation_seq();
        assert!(pool.park_intent_if_uninvalidated(
            k_ttl.clone(),
            DropCounter::new("ttl", &drops),
            seq2,
        ));
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(121)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(!pool.has_intent(&k_ttl));
        assert_eq!(drops.load(Ordering::SeqCst), 2);
    }
}

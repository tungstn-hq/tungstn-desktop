//! Bounded in-memory pool of recently unsubscribed live room `Timeline` handles.
//!
//! Keeping a small LRU of warm live room timelines across brief view switches
//! (such as collapsing and reopening the voice chat drawer) prevents
//! `matrix-sdk-ui` from rebuilding and shrinking the room back to its initial
//! tail window on every reopen. Explicit room closes, client teardown,
//! `force_refresh`, focused opens, TTL expiry, and item-count limits always
//! evict handles promptly.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};

use parking_lot::Mutex;
use tokio::{task::AbortHandle, time::Instant};

use super::generation_registry::TimelineKey;

pub(super) const MAX_WARM_TIMELINES: usize = 4;
pub(super) const WARM_TTL: Duration = Duration::from_secs(120);
pub(super) const MAX_WARM_ITEMS: usize = 500;

struct WarmEntry<T> {
    value: T,
    parked_at: Instant,
    lru_order: u64,
}

struct WarmPoolState<T> {
    entries: HashMap<TimelineKey, WarmEntry<T>>,
    next_lru_order: u64,
    invalidation_seq: u64,
    global_invalidated_at: u64,
    client_invalidated_at: HashMap<String, u64>,
    key_invalidated_at: HashMap<TimelineKey, u64>,
    sweeper: Option<AbortHandle>,
}

impl<T> WarmPoolState<T> {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            next_lru_order: 0,
            invalidation_seq: 0,
            global_invalidated_at: 0,
            client_invalidated_at: HashMap::new(),
            key_invalidated_at: HashMap::new(),
            sweeper: None,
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

    fn sweep_expired_at(&mut self, now: Instant, ttl: Duration) -> Vec<T> {
        let expired: Vec<T> = self
            .entries
            .extract_if(|_, entry| now.saturating_duration_since(entry.parked_at) >= ttl)
            .map(|(_, entry)| entry.value)
            .collect();
        if self.entries.is_empty()
            && let Some(sweeper) = self.sweeper.take()
        {
            sweeper.abort();
        }
        expired
    }

    fn earliest_expiry(&self, ttl: Duration) -> Option<Instant> {
        self.entries
            .values()
            .map(|entry| entry.parked_at + ttl)
            .min()
    }
}

/// Bounded, TTL-expiring LRU pool of detached live room timeline handles.
pub(super) struct WarmTimelinePool<T: Send + Sync + 'static> {
    max_entries: usize,
    ttl: Duration,
    state: Mutex<WarmPoolState<T>>,
}

impl<T: Send + Sync + 'static> Drop for WarmTimelinePool<T> {
    fn drop(&mut self) {
        let state = self.state.get_mut();
        if let Some(sweeper) = state.sweeper.take() {
            sweeper.abort();
        }
        state.entries.clear();
    }
}

impl<T: Send + Sync + 'static> WarmTimelinePool<T> {
    pub(super) fn with_defaults() -> Arc<Self> {
        Self::new(MAX_WARM_TIMELINES, WARM_TTL)
    }

    pub(super) fn new(max_entries: usize, ttl: Duration) -> Arc<Self> {
        Arc::new(Self {
            max_entries: max_entries.max(1),
            ttl,
            state: Mutex::new(WarmPoolState::new()),
        })
    }

    /// Snapshot the current invalidation watermark before awaiting retirement.
    pub(super) fn current_invalidation_seq(&self) -> u64 {
        self.state.lock().invalidation_seq
    }

    /// Park a live room handle unless an eviction, close, or reopen invalidated
    /// `key` (or its client) after `captured_seq`.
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
            dropped.extend(state.sweep_expired_at(now, self.ttl));
            if state.is_invalidated(&key, captured_seq) {
                false
            } else {
                if !state.entries.contains_key(&key)
                    && state.entries.len() >= self.max_entries
                    && let Some(lru_key) = state
                        .entries
                        .iter()
                        .min_by_key(|(_, entry)| entry.lru_order)
                        .map(|(candidate_key, _)| candidate_key.clone())
                    && let Some(evicted) = state.entries.remove(&lru_key)
                {
                    dropped.push(evicted.value);
                }

                state.next_lru_order = state.next_lru_order.saturating_add(1);
                let lru_order = state.next_lru_order;
                if let Some(previous) = state.entries.insert(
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

    /// Take a live, unexpired handle for `key`, invalidating any older in-flight
    /// retirement for the same key so it cannot park behind the reopen.
    pub(super) fn take(&self, key: &TimelineKey) -> Option<T> {
        self.take_at(key, Instant::now())
    }

    pub(super) fn take_at(&self, key: &TimelineKey, now: Instant) -> Option<T> {
        let mut expired = Vec::new();
        let taken = {
            let mut state = self.state.lock();
            expired.extend(state.sweep_expired_at(now, self.ttl));
            let seq = state.bump_invalidation_seq();
            state.key_invalidated_at.insert(key.clone(), seq);
            let removed = state.entries.remove(key).map(|entry| entry.value);
            if state.entries.is_empty()
                && let Some(sweeper) = state.sweeper.take()
            {
                sweeper.abort();
            }
            removed
        };
        drop(expired);
        taken
    }

    /// Immediately evict `key` and fence out any concurrent retirement for it.
    pub(super) fn evict_key(&self, key: &TimelineKey) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            dropped.extend(state.sweep_expired_at(Instant::now(), self.ttl));
            let seq = state.bump_invalidation_seq();
            state.key_invalidated_at.insert(key.clone(), seq);
            if let Some(removed) = state.entries.remove(key) {
                dropped.push(removed.value);
            }
            if state.entries.is_empty()
                && let Some(sweeper) = state.sweeper.take()
            {
                sweeper.abort();
            }
        }
        drop(dropped);
    }

    /// Immediately evict the room-scoped entry for `(client_id, room_id)`.
    pub(super) fn evict_room(&self, client_id: &str, room_id: &str) {
        self.evict_key(&TimelineKey::new(client_id, room_id));
    }

    /// Immediately evict every warm timeline belonging to `client_id`.
    pub(super) fn evict_client(&self, client_id: &str) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            let seq = state.bump_invalidation_seq();
            state
                .client_invalidated_at
                .insert(client_id.to_owned(), seq);
            state
                .key_invalidated_at
                .retain(|key, _| key.client_id() != client_id);
            dropped.extend(
                state
                    .entries
                    .extract_if(|key, _| key.client_id() == client_id)
                    .map(|(_, entry)| entry.value),
            );
            if state.entries.is_empty()
                && let Some(sweeper) = state.sweeper.take()
            {
                sweeper.abort();
            }
        }
        drop(dropped);
    }

    /// Immediately evict every warm timeline across all clients.
    pub(super) fn evict_all(&self) {
        let mut dropped = Vec::new();
        {
            let mut state = self.state.lock();
            let seq = state.bump_invalidation_seq();
            state.global_invalidated_at = seq;
            state.client_invalidated_at.clear();
            state.key_invalidated_at.clear();
            dropped.extend(state.entries.drain().map(|(_, entry)| entry.value));
            if let Some(sweeper) = state.sweeper.take() {
                sweeper.abort();
            }
        }
        drop(dropped);
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.state.lock().entries.len()
    }

    #[cfg(test)]
    pub(super) fn sweep_expired_at(&self, now: Instant) -> usize {
        let dropped = {
            let mut state = self.state.lock();
            state.sweep_expired_at(now, self.ttl)
        };
        let count = dropped.len();
        drop(dropped);
        count
    }

    fn ensure_sweeper_locked(self: &Arc<Self>, state: &mut WarmPoolState<T>) {
        if state.sweeper.is_some() || state.entries.is_empty() {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak: Weak<Self> = Arc::downgrade(self);
        let ttl = self.ttl;
        let task = handle.spawn(async move {
            loop {
                let next_deadline = {
                    let Some(pool) = weak.upgrade() else {
                        return;
                    };
                    let (expired, deadline) = {
                        let mut state = pool.state.lock();
                        let expired = state.sweep_expired_at(Instant::now(), ttl);
                        let deadline = state.earliest_expiry(ttl);
                        if deadline.is_none() {
                            state.sweeper = None;
                        }
                        (expired, deadline)
                    };
                    drop(expired);
                    match deadline {
                        Some(deadline) => deadline,
                        None => return,
                    }
                };
                tokio::time::sleep_until(next_deadline).await;
            }
        });
        state.sweeper = Some(task.abort_handle());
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

    use super::{TimelineKey, WarmTimelinePool};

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
        assert_eq!(pool.take_at(&k2, t0), Some("t2"));
        assert_eq!(pool.take_at(&k3, t0), Some("t3"));
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn rejects_thread_scoped_keys() {
        let pool = WarmTimelinePool::<&'static str>::new(4, Duration::from_secs(60));
        let thread_key = TimelineKey::scoped(
            "c1",
            "!r1:example.org",
            TimelineScope::Thread {
                root_event_id: "$root".to_owned(),
            },
        );
        let seq = pool.current_invalidation_seq();
        assert!(!pool.park_if_uninvalidated_at(thread_key, "thread", seq, Instant::now()));
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn ttl_expires_entries_lazily_on_take_and_sweep() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(4, Duration::from_secs(120));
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
        let pool = WarmTimelinePool::<DropCounter>::new(4, Duration::from_secs(120));
        let t0 = Instant::now();
        let c1_r1 = TimelineKey::new("c1", "!r1:example.org");
        let c1_r2 = TimelineKey::new("c1", "!r2:example.org");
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

        // evict_client drops remaining c1 entries without touching c2.
        pool.evict_client("c1");
        assert_eq!(drops.load(Ordering::SeqCst), 3);
        assert!(!pool.park_if_uninvalidated_at(
            c1_r2,
            DropCounter::new("stale-client-park", &drops),
            stale_seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 4);
        assert_eq!(pool.len(), 1);

        // evict_all clears c2 and fences stale_seq globally.
        pool.evict_all();
        assert_eq!(drops.load(Ordering::SeqCst), 5);
        assert!(!pool.park_if_uninvalidated_at(
            c2_r1,
            DropCounter::new("stale-global-park", &drops),
            stale_seq,
            t0,
        ));
        assert_eq!(drops.load(Ordering::SeqCst), 6);
    }

    #[tokio::test(start_paused = true)]
    async fn background_sweeper_drops_entries_after_ttl_without_new_opens() {
        let drops = Arc::new(AtomicUsize::new(0));
        let pool = WarmTimelinePool::<DropCounter>::new(4, Duration::from_secs(120));
        let key = TimelineKey::new("c1", "!swept:example.org");
        let seq = pool.current_invalidation_seq();

        assert!(pool.park_if_uninvalidated(key, DropCounter::new("swept", &drops), seq));
        assert_eq!(pool.len(), 1);
        assert_eq!(drops.load(Ordering::SeqCst), 0);

        tokio::time::advance(Duration::from_secs(121)).await;
        tokio::task::yield_now().await;

        assert_eq!(pool.len(), 0);
        assert_eq!(drops.load(Ordering::SeqCst), 1);
    }
}

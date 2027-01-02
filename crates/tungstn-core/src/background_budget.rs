//! Shared homeserver background request budgeting and foreground preemption gate.
//!
//! Coordinates background homeserver traffic (hover intent, space-context room
//! warming, and encrypted search history crawling) per homeserver origin so
//! background work never competes with foreground user interactions (room opens
//! and interactive pagination) and shares a single per-origin `429` circuit
//! breaker.

use std::{
    collections::{BTreeSet, HashMap},
    fmt,
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime},
};

use matrix_sdk::{
    Client, Error as SdkError,
    event_cache::EventCacheError,
    paginators::PaginatorError,
    ruma::api::error::{ErrorKind, RetryAfter},
};
use parking_lot::Mutex;
use tokio::{
    sync::{Notify, watch},
    time::Instant,
};

/// Duration after foreground activity enters or finishes during which
/// background lanes remain paused.
pub const FOREGROUND_PAUSE_WINDOW: Duration = Duration::from_secs(2);

/// Minimum spacing between requests in [`BackgroundLane::HoverIntent`].
pub const HOVER_INTENT_SPACING: Duration = Duration::from_millis(250);

/// Minimum spacing between requests in [`BackgroundLane::SpaceWarm`].
pub const SPACE_WARM_SPACING: Duration = Duration::from_millis(600);

/// Minimum spacing between requests in [`BackgroundLane::SearchCrawl`].
pub const SEARCH_CRAWL_SPACING: Duration = Duration::from_secs(1);

/// Duration that [`BackgroundLane::SearchCrawl`] yields after a space switch.
pub const SPACE_SWITCH_SEARCH_YIELD: Duration = Duration::from_secs(3);

/// Minimum cooldown applied to the shared per-origin `SpaceWarm` circuit
/// breaker whenever any background lane observes a `429 M_LIMIT_EXCEEDED`.
pub const RATE_LIMIT_MIN_CIRCUIT_COOLDOWN: Duration = Duration::from_secs(60);

/// Maximum exponential backoff delay for non-429 transient background errors.
pub const MAX_TRANSIENT_BACKOFF: Duration = Duration::from_secs(60);

/// Hard ceiling applied to any server-supplied `Retry-After` duration so a
/// malicious or misconfigured homeserver cannot stall background lanes
/// indefinitely or overflow `Instant` arithmetic.
pub const MAX_SERVER_RETRY_AFTER: Duration = Duration::from_secs(3_600);

fn checked_instant_add(now: Instant, duration: Duration) -> Instant {
    now.checked_add(duration).unwrap_or(now)
}

/// Shared foreground-activity gate used to preempt background work during
/// interactive room opens and pagination.
#[derive(Clone)]
pub struct ForegroundPreemptionGate {
    inner: Arc<ForegroundPreemptionGateInner>,
}

struct ForegroundPreemptionGateInner {
    foreground_busy: AtomicUsize,
    pause_until: Mutex<Option<Instant>>,
    changed_tx: watch::Sender<u64>,
}

impl fmt::Debug for ForegroundPreemptionGate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ForegroundPreemptionGate")
            .field("active_count", &self.active_count())
            .finish()
    }
}

impl Default for ForegroundPreemptionGate {
    fn default() -> Self {
        Self::new()
    }
}

impl ForegroundPreemptionGate {
    /// Create a new idle foreground preemption gate.
    pub fn new() -> Self {
        let (changed_tx, _rx) = watch::channel(0);
        Self {
            inner: Arc::new(ForegroundPreemptionGateInner {
                foreground_busy: AtomicUsize::new(0),
                pause_until: Mutex::new(None),
                changed_tx,
            }),
        }
    }

    /// Mark the start of foreground activity and return an RAII guard that
    /// clears the activity count and starts the [`FOREGROUND_PAUSE_WINDOW`]
    /// cooldown on drop.
    pub fn enter_foreground(&self) -> ForegroundActivityGuard {
        let now = Instant::now();
        self.inner.foreground_busy.fetch_add(1, Ordering::AcqRel);
        self.inner
            .extend_pause_until(checked_instant_add(now, FOREGROUND_PAUSE_WINDOW));
        self.inner.notify_changed();
        ForegroundActivityGuard {
            inner: Arc::clone(&self.inner),
        }
    }

    /// Returns `true` while at least one [`ForegroundActivityGuard`] is live.
    pub fn is_foreground_busy(&self) -> bool {
        self.inner.foreground_busy.load(Ordering::Acquire) > 0
    }

    /// Returns the number of currently active [`ForegroundActivityGuard`]s.
    pub fn active_count(&self) -> usize {
        self.inner.foreground_busy.load(Ordering::Acquire)
    }

    /// Cancel-safely wait until no [`ForegroundActivityGuard`] is active.
    pub async fn wait_until_idle(&self) {
        let mut rx = self.inner.changed_tx.subscribe();
        loop {
            let _ = rx.borrow_and_update();
            if !self.is_foreground_busy() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    /// Returns the deadline through which background work should remain paused
    /// if foreground activity is currently active or completed within
    /// [`FOREGROUND_PAUSE_WINDOW`].
    pub fn foreground_pause_until(&self) -> Option<Instant> {
        self.foreground_pause_until_at(Instant::now())
    }

    /// Subscribe to foreground activity state transitions.
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.inner.changed_tx.subscribe()
    }

    fn foreground_pause_until_at(&self, now: Instant) -> Option<Instant> {
        if self.is_foreground_busy() {
            return Some(
                self.inner
                    .extend_pause_until(checked_instant_add(now, FOREGROUND_PAUSE_WINDOW)),
            );
        }
        (*self.inner.pause_until.lock()).filter(|&deadline| deadline > now)
    }
}

impl ForegroundPreemptionGateInner {
    fn extend_pause_until(&self, deadline: Instant) -> Instant {
        let mut guard = self.pause_until.lock();
        match *guard {
            Some(existing) if existing > deadline => existing,
            _ => {
                *guard = Some(deadline);
                deadline
            }
        }
    }

    fn notify_changed(&self) {
        self.changed_tx
            .send_modify(|seq| *seq = seq.wrapping_add(1));
    }
}

/// RAII guard marking active foreground work on a [`ForegroundPreemptionGate`].
pub struct ForegroundActivityGuard {
    inner: Arc<ForegroundPreemptionGateInner>,
}

impl fmt::Debug for ForegroundActivityGuard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ForegroundActivityGuard")
            .field(
                "active_count",
                &self.inner.foreground_busy.load(Ordering::Acquire),
            )
            .finish()
    }
}

impl Drop for ForegroundActivityGuard {
    fn drop(&mut self) {
        let now = Instant::now();
        self.inner
            .extend_pause_until(checked_instant_add(now, FOREGROUND_PAUSE_WINDOW));
        let previous = self.inner.foreground_busy.fetch_sub(1, Ordering::AcqRel);
        debug_assert!(
            previous > 0,
            "ForegroundActivityGuard dropped with zero active count"
        );
        self.inner.notify_changed();
    }
}

/// Priority lane for background homeserver requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BackgroundLane {
    /// Highest background priority (pointer hover/press intent).
    HoverIntent,
    /// Space-context Tier 1 warming (tail top-up / gated member sync).
    SpaceWarm,
    /// Lowest background priority (encrypted search crawl & deferred retries).
    SearchCrawl,
}

impl BackgroundLane {
    /// Default minimum pacing delay applied after a request in this lane.
    pub const fn spacing(self) -> Duration {
        match self {
            Self::HoverIntent => HOVER_INTENT_SPACING,
            Self::SpaceWarm => SPACE_WARM_SPACING,
            Self::SearchCrawl => SEARCH_CRAWL_SPACING,
        }
    }

    /// Numeric priority rank (lower values preempt higher values).
    pub const fn priority_rank(self) -> u8 {
        match self {
            Self::HoverIntent => 0,
            Self::SpaceWarm => 1,
            Self::SearchCrawl => 2,
        }
    }
}

/// Reason a background budget acquisition was denied immediately.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetDenied {
    /// The shared per-origin `SpaceWarm` circuit breaker is open until `until`.
    CircuitOpen { until: Instant },
}

impl fmt::Display for BudgetDenied {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CircuitOpen { .. } => {
                write!(f, "homeserver space-warm circuit breaker is open")
            }
        }
    }
}

impl std::error::Error for BudgetDenied {}

/// Normalized outcome returned when recording a background request failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackgroundErrorOutcome {
    /// `true` when the error was a `429` / `M_LIMIT_EXCEEDED` rate limit.
    pub is_rate_limited: bool,
    /// Server-provided `Retry-After` duration, if present.
    pub retry_after: Option<Duration>,
    /// Applied per-origin backoff delay for subsequent requests.
    pub backoff_delay: Duration,
    /// Updated `SpaceWarm` circuit-breaker deadline if a `429` tripped it.
    pub circuit_open_until: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct WaiterEntry {
    priority: u8,
    seq: u64,
}

struct OriginSchedulerState {
    in_flight: bool,
    ready_at: Instant,
    failures: u32,
    space_warm_circuit_until: Option<Instant>,
    next_seq: u64,
    waiters: BTreeSet<WaiterEntry>,
}

impl OriginSchedulerState {
    fn new(now: Instant) -> Self {
        Self {
            in_flight: false,
            ready_at: now,
            failures: 0,
            space_warm_circuit_until: None,
            next_seq: 0,
            waiters: BTreeSet::new(),
        }
    }

    fn has_eligible_waiter_ahead(
        &self,
        me: WaiterEntry,
        circuit_open_for_space_warm: bool,
    ) -> bool {
        for &entry in &self.waiters {
            if entry >= me {
                break;
            }
            if circuit_open_for_space_warm
                && entry.priority == BackgroundLane::SpaceWarm.priority_rank()
            {
                continue;
            }
            return true;
        }
        false
    }
}

struct OriginScheduler {
    state: Mutex<OriginSchedulerState>,
    notify: Notify,
}

impl OriginScheduler {
    fn new(now: Instant) -> Self {
        Self {
            state: Mutex::new(OriginSchedulerState::new(now)),
            notify: Notify::new(),
        }
    }

    fn space_warm_circuit_until_at(&self, now: Instant) -> Option<Instant> {
        self.state
            .lock()
            .space_warm_circuit_until
            .filter(|&until| until > now)
    }
}

struct WaiterGuard {
    origin: Arc<OriginScheduler>,
    entry: WaiterEntry,
    active: bool,
}

impl WaiterGuard {
    fn register(origin: &Arc<OriginScheduler>, lane: BackgroundLane) -> Self {
        let entry = {
            let mut state = origin.state.lock();
            let seq = state.next_seq;
            state.next_seq = state.next_seq.wrapping_add(1);
            let entry = WaiterEntry {
                priority: lane.priority_rank(),
                seq,
            };
            state.waiters.insert(entry);
            entry
        };
        Self {
            origin: Arc::clone(origin),
            entry,
            active: true,
        }
    }

    fn disarm(mut self) {
        self.active = false;
    }
}

impl Drop for WaiterGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let removed = self.origin.state.lock().waiters.remove(&self.entry);
        if removed {
            self.origin.notify.notify_waiters();
        }
    }
}

enum AcquireDecision {
    CircuitOpen(Instant),
    Granted,
    WaitNotifyOnly,
    SleepUntil(Instant),
}

struct HomeserverBackgroundBudgetInner {
    foreground_gate: Arc<ForegroundPreemptionGate>,
    origins: Mutex<HashMap<String, Arc<OriginScheduler>>>,
    search_yield_until: Mutex<Option<Instant>>,
    space_switch_tx: watch::Sender<u64>,
    rate_limit_429_count: AtomicU64,
}

/// Shared priority-ordered per-origin homeserver background request budget.
#[derive(Clone)]
pub struct HomeserverBackgroundBudget {
    inner: Arc<HomeserverBackgroundBudgetInner>,
}

impl Default for HomeserverBackgroundBudget {
    fn default() -> Self {
        Self::new(Arc::new(ForegroundPreemptionGate::new()))
    }
}

impl HomeserverBackgroundBudget {
    /// Create a new budget coordinated with `foreground_gate`.
    pub fn new(foreground_gate: Arc<ForegroundPreemptionGate>) -> Self {
        let (space_switch_tx, _rx) = watch::channel(0);
        Self {
            inner: Arc::new(HomeserverBackgroundBudgetInner {
                foreground_gate,
                origins: Mutex::new(HashMap::new()),
                search_yield_until: Mutex::new(None),
                space_switch_tx,
                rate_limit_429_count: AtomicU64::new(0),
            }),
        }
    }

    /// Borrow the shared foreground preemption gate.
    pub fn foreground_gate(&self) -> &Arc<ForegroundPreemptionGate> {
        &self.inner.foreground_gate
    }

    /// Canonical homeserver origin key for a Matrix client.
    pub fn origin_for_client(client: &Client) -> String {
        client.homeserver().origin().ascii_serialization()
    }

    /// Notify the budget that the user switched spaces, yielding
    /// [`BackgroundLane::SearchCrawl`] for [`SPACE_SWITCH_SEARCH_YIELD`].
    pub fn notify_space_switch(&self) {
        let now = Instant::now();
        let deadline = checked_instant_add(now, SPACE_SWITCH_SEARCH_YIELD);
        let mut guard = self.inner.search_yield_until.lock();
        if !guard.is_some_and(|existing| existing >= deadline) {
            *guard = Some(deadline);
        }
        drop(guard);
        self.inner
            .space_switch_tx
            .send_modify(|seq| *seq = seq.wrapping_add(1));
    }

    /// Current deadline through which [`BackgroundLane::SearchCrawl`] is
    /// yielding after a space switch, if still in the future.
    pub fn search_yield_until(&self) -> Option<Instant> {
        self.search_yield_until_at(Instant::now())
    }

    /// Returns `true` if the shared `SpaceWarm` circuit breaker is currently
    /// open for `origin`.
    pub fn is_space_warm_circuit_open(&self, origin: &str) -> bool {
        self.space_warm_circuit_until(origin).is_some()
    }

    /// Returns the open `SpaceWarm` circuit-breaker deadline for `origin`, if
    /// still in the future.
    pub fn space_warm_circuit_until(&self, origin: &str) -> Option<Instant> {
        let scheduler = self.inner.origins.lock().get(origin).cloned()?;
        scheduler.space_warm_circuit_until_at(Instant::now())
    }

    /// Total `429 M_LIMIT_EXCEEDED` responses recorded across all origins and lanes.
    pub fn rate_limit_429_count(&self) -> u64 {
        self.inner.rate_limit_429_count.load(Ordering::Relaxed)
    }

    /// Acquire a per-origin background permit in `lane`.
    ///
    /// Waiters are served in strict priority order (`HoverIntent` >
    /// `SpaceWarm` > `SearchCrawl`, FIFO within a lane), pause while
    /// foreground activity is active or within [`FOREGROUND_PAUSE_WINDOW`],
    /// and cleanly cancel on drop without leaking permits.
    ///
    /// Returns `Err`([`BudgetDenied::CircuitOpen`]) immediately when
    /// `lane == BackgroundLane::SpaceWarm` and the origin's shared `429`
    /// circuit breaker is open.
    pub async fn acquire(
        &self,
        origin: impl Into<String>,
        lane: BackgroundLane,
    ) -> std::result::Result<BudgetPermit, BudgetDenied> {
        let origin_key = origin.into();
        let scheduler = self.origin_scheduler(&origin_key);

        if lane == BackgroundLane::SpaceWarm {
            let now = Instant::now();
            if let Some(until) = scheduler.space_warm_circuit_until_at(now) {
                return Err(BudgetDenied::CircuitOpen { until });
            }
        }

        let waiter_guard = WaiterGuard::register(&scheduler, lane);
        let mut fg_rx = self.inner.foreground_gate.subscribe();
        let mut space_switch_rx = self.inner.space_switch_tx.subscribe();

        loop {
            let notified = scheduler.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let _ = fg_rx.borrow_and_update();
            let _ = space_switch_rx.borrow_and_update();

            let now = Instant::now();
            let fg_busy = self.inner.foreground_gate.is_foreground_busy();
            let fg_pause_until = if fg_busy {
                None
            } else {
                self.inner.foreground_gate.foreground_pause_until_at(now)
            };
            let search_yield_until = if lane == BackgroundLane::SearchCrawl {
                self.search_yield_until_at(now)
            } else {
                None
            };

            let decision = {
                let mut state = scheduler.state.lock();

                if lane == BackgroundLane::SpaceWarm
                    && let Some(until) = state.space_warm_circuit_until.filter(|&u| u > now)
                {
                    AcquireDecision::CircuitOpen(until)
                } else if fg_busy {
                    AcquireDecision::WaitNotifyOnly
                } else {
                    let circuit_open_for_space_warm =
                        state.space_warm_circuit_until.is_some_and(|u| u > now);
                    let has_higher_waiter = state
                        .has_eligible_waiter_ahead(waiter_guard.entry, circuit_open_for_space_warm);

                    if state.in_flight || has_higher_waiter {
                        AcquireDecision::WaitNotifyOnly
                    } else {
                        let mut earliest = state.ready_at;
                        if let Some(deadline) = fg_pause_until {
                            earliest = earliest.max(deadline);
                        }
                        if let Some(deadline) = search_yield_until {
                            earliest = earliest.max(deadline);
                        }

                        if earliest <= now {
                            state.waiters.remove(&waiter_guard.entry);
                            state.in_flight = true;
                            AcquireDecision::Granted
                        } else {
                            AcquireDecision::SleepUntil(earliest)
                        }
                    }
                }
            };

            match decision {
                AcquireDecision::CircuitOpen(until) => {
                    return Err(BudgetDenied::CircuitOpen { until });
                }
                AcquireDecision::Granted => {
                    waiter_guard.disarm();
                    return Ok(BudgetPermit {
                        budget: Arc::clone(&self.inner),
                        origin_key,
                        origin: Arc::clone(&scheduler),
                        lane,
                        delay: lane.spacing(),
                    });
                }
                AcquireDecision::WaitNotifyOnly => {
                    tokio::select! {
                        () = &mut notified => {}
                        _ = fg_rx.changed() => {}
                        _ = space_switch_rx.changed(), if lane == BackgroundLane::SearchCrawl => {}
                    }
                }
                AcquireDecision::SleepUntil(deadline) => {
                    tokio::select! {
                        () = tokio::time::sleep_until(deadline) => {}
                        () = &mut notified => {}
                        _ = fg_rx.changed() => {}
                        _ = space_switch_rx.changed(), if lane == BackgroundLane::SearchCrawl => {}
                    }
                }
            }
        }
    }

    /// Convenience wrapper over [`Self::acquire`] deriving the origin key from `client`.
    pub async fn acquire_for_client(
        &self,
        client: &Client,
        lane: BackgroundLane,
    ) -> std::result::Result<BudgetPermit, BudgetDenied> {
        self.acquire(Self::origin_for_client(client), lane).await
    }

    /// Acquire a permit in `lane`, execute an SDK request, and record its
    /// success or failure on the shared origin budget.
    pub async fn run_sdk<T>(
        &self,
        origin: impl Into<String>,
        lane: BackgroundLane,
        request: impl Future<Output = std::result::Result<T, SdkError>>,
    ) -> std::result::Result<std::result::Result<T, SdkError>, BudgetDenied> {
        let mut permit = self.acquire(origin, lane).await?;
        let result = request.await;
        match &result {
            Ok(_) => permit.record_success(),
            Err(error) => {
                let _ = permit.record_sdk_error(error);
            }
        }
        Ok(result)
    }

    /// Acquire a permit in `lane`, execute an `EventCache` request, and record
    /// its success or failure (including `EventCacheError::PaginationError`) on
    /// the shared origin budget.
    pub async fn run_event_cache<T>(
        &self,
        origin: impl Into<String>,
        lane: BackgroundLane,
        request: impl Future<Output = std::result::Result<T, EventCacheError>>,
    ) -> std::result::Result<std::result::Result<T, EventCacheError>, BudgetDenied> {
        let mut permit = self.acquire(origin, lane).await?;
        let result = request.await;
        match &result {
            Ok(_) => permit.record_success(),
            Err(error) => {
                let _ = permit.record_event_cache_error(error);
            }
        }
        Ok(result)
    }

    /// Record a successful background request for `origin`, resetting its
    /// consecutive transient-failure backoff counter.
    pub fn record_success(&self, origin: &str, _lane: BackgroundLane) {
        let scheduler = self.origin_scheduler(origin);
        scheduler.state.lock().failures = 0;
    }

    /// Inspect `error` (`matrix_sdk::Error`), apply per-origin exponential
    /// backoff, and trip the shared `SpaceWarm` circuit breaker on any `429` /
    /// `M_LIMIT_EXCEEDED`.
    pub fn record_sdk_error(
        &self,
        origin: &str,
        lane: BackgroundLane,
        error: &SdkError,
    ) -> BackgroundErrorOutcome {
        let scheduler = self.origin_scheduler(origin);
        self.inner.record_rate_limit_or_transient(
            &scheduler,
            origin,
            lane,
            extract_rate_limit(error),
        )
    }

    /// Inspect `error` (`EventCacheError`), unwrapping
    /// `EventCacheError::PaginationError(Arc<matrix_sdk::Error>)` and
    /// `EventCacheError::InitialPaginationError(PaginatorError::SdkError(_))`,
    /// apply per-origin backoff, and trip the shared `SpaceWarm` circuit
    /// breaker on any `429` / `M_LIMIT_EXCEEDED`.
    pub fn record_event_cache_error(
        &self,
        origin: &str,
        lane: BackgroundLane,
        error: &EventCacheError,
    ) -> BackgroundErrorOutcome {
        let scheduler = self.origin_scheduler(origin);
        let rate_limit = extract_sdk_error_from_event_cache(error).and_then(extract_rate_limit);
        self.inner
            .record_rate_limit_or_transient(&scheduler, origin, lane, rate_limit)
    }

    fn origin_scheduler(&self, origin: &str) -> Arc<OriginScheduler> {
        let mut origins = self.inner.origins.lock();
        if let Some(existing) = origins.get(origin) {
            return Arc::clone(existing);
        }
        let scheduler = Arc::new(OriginScheduler::new(Instant::now()));
        origins.insert(origin.to_owned(), Arc::clone(&scheduler));
        scheduler
    }

    fn search_yield_until_at(&self, now: Instant) -> Option<Instant> {
        (*self.inner.search_yield_until.lock()).filter(|&deadline| deadline > now)
    }
}

impl HomeserverBackgroundBudgetInner {
    fn record_rate_limit_or_transient(
        &self,
        scheduler: &Arc<OriginScheduler>,
        origin: &str,
        lane: BackgroundLane,
        rate_limit: Option<Option<Duration>>,
    ) -> BackgroundErrorOutcome {
        let now = Instant::now();
        let (outcome, notify_waiters) = {
            let mut state = scheduler.state.lock();
            state.failures = state.failures.saturating_add(1);
            let exp_backoff =
                Duration::from_secs(2_u64.pow(state.failures.min(6))).min(MAX_TRANSIENT_BACKOFF);

            match rate_limit {
                Some(raw_retry_after) => {
                    let retry_after = raw_retry_after.map(|d| d.min(MAX_SERVER_RETRY_AFTER));
                    let backoff_delay = exp_backoff
                        .max(retry_after.unwrap_or(Duration::ZERO))
                        .min(MAX_SERVER_RETRY_AFTER);
                    let circuit_cooldown = retry_after
                        .unwrap_or(Duration::ZERO)
                        .max(RATE_LIMIT_MIN_CIRCUIT_COOLDOWN)
                        .min(MAX_SERVER_RETRY_AFTER);
                    let circuit_until = checked_instant_add(now, circuit_cooldown);
                    let effective_circuit_until = match state.space_warm_circuit_until {
                        Some(existing) if existing > circuit_until => existing,
                        _ => {
                            state.space_warm_circuit_until = Some(circuit_until);
                            circuit_until
                        }
                    };
                    let ready_deadline = checked_instant_add(now, backoff_delay);
                    if ready_deadline > state.ready_at {
                        state.ready_at = ready_deadline;
                    }
                    self.rate_limit_429_count.fetch_add(1, Ordering::Relaxed);
                    (
                        BackgroundErrorOutcome {
                            is_rate_limited: true,
                            retry_after,
                            backoff_delay,
                            circuit_open_until: Some(effective_circuit_until),
                        },
                        true,
                    )
                }
                None => {
                    let ready_deadline = checked_instant_add(now, exp_backoff);
                    if ready_deadline > state.ready_at {
                        state.ready_at = ready_deadline;
                    }
                    (
                        BackgroundErrorOutcome {
                            is_rate_limited: false,
                            retry_after: None,
                            backoff_delay: exp_backoff,
                            circuit_open_until: None,
                        },
                        false,
                    )
                }
            }
        };

        if outcome.is_rate_limited {
            tracing::warn!(
                origin = %origin,
                lane = ?lane,
                retry_after_ms = outcome
                    .retry_after
                    .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX)),
                backoff_ms = u64::try_from(outcome.backoff_delay.as_millis()).unwrap_or(u64::MAX),
                rate_limit_429_count = self.rate_limit_429_count.load(Ordering::Relaxed),
                "Background homeserver request hit 429 rate limit; opening shared space-warm circuit breaker"
            );
        }
        if notify_waiters {
            scheduler.notify.notify_waiters();
        }
        outcome
    }
}

/// Active per-origin background request permit.
///
/// Dropping the permit releases the origin slot, applies the configured spacing
/// or backoff cooldown (including when the caller is cancelled mid-request),
/// and wakes queued waiters in priority order.
pub struct BudgetPermit {
    budget: Arc<HomeserverBackgroundBudgetInner>,
    origin_key: String,
    origin: Arc<OriginScheduler>,
    lane: BackgroundLane,
    delay: Duration,
}

impl fmt::Debug for BudgetPermit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BudgetPermit")
            .field("origin", &self.origin_key)
            .field("lane", &self.lane)
            .field("delay", &self.delay)
            .finish()
    }
}

impl BudgetPermit {
    /// Homeserver origin covered by this permit.
    pub fn origin(&self) -> &str {
        &self.origin_key
    }

    /// Background lane that acquired this permit.
    pub fn lane(&self) -> BackgroundLane {
        self.lane
    }

    /// Record a successful request on this permit, resetting transient failure
    /// backoff and pacing the next request with the lane's default spacing.
    pub fn record_success(&mut self) {
        self.origin.state.lock().failures = 0;
        self.delay = self.lane.spacing();
    }

    /// Record a `matrix_sdk::Error` on this permit and apply its backoff and
    /// `429` circuit-breaker effects.
    pub fn record_sdk_error(&mut self, error: &SdkError) -> BackgroundErrorOutcome {
        let outcome = self.budget.record_rate_limit_or_transient(
            &self.origin,
            &self.origin_key,
            self.lane,
            extract_rate_limit(error),
        );
        self.delay = outcome.backoff_delay;
        outcome
    }

    /// Record an `EventCacheError` on this permit and apply its backoff and
    /// `429` circuit-breaker effects.
    pub fn record_event_cache_error(&mut self, error: &EventCacheError) -> BackgroundErrorOutcome {
        let rate_limit = extract_sdk_error_from_event_cache(error).and_then(extract_rate_limit);
        let outcome = self.budget.record_rate_limit_or_transient(
            &self.origin,
            &self.origin_key,
            self.lane,
            rate_limit,
        );
        self.delay = outcome.backoff_delay;
        outcome
    }

    #[cfg(test)]
    pub(crate) fn set_delay_for_test(&mut self, delay: Duration) {
        self.delay = delay;
    }
}

impl Drop for BudgetPermit {
    fn drop(&mut self) {
        let now = Instant::now();
        let next_ready = checked_instant_add(now, self.delay.min(MAX_SERVER_RETRY_AFTER));
        {
            let mut state = self.origin.state.lock();
            state.in_flight = false;
            if next_ready > state.ready_at {
                state.ready_at = next_ready;
            }
        }
        self.origin.notify.notify_waiters();
    }
}

fn extract_sdk_error_from_event_cache(error: &EventCacheError) -> Option<&SdkError> {
    match error {
        EventCacheError::PaginationError(err) => Some(err.as_ref()),
        EventCacheError::InitialPaginationError(PaginatorError::SdkError(err)) => {
            Some(err.as_ref())
        }
        _ => None,
    }
}

/// Returns `Some(retry_after)` if `error` is a `429` / `M_LIMIT_EXCEEDED`, or
/// `None` for non-rate-limit errors.
fn extract_rate_limit(error: &SdkError) -> Option<Option<Duration>> {
    let api_error = error.as_client_api_error()?;
    if let Some(ErrorKind::LimitExceeded(details)) = api_error.error_kind() {
        let retry_after = details.retry_after.as_ref().map(|ra| {
            let raw = match ra {
                RetryAfter::Delay(delay) => *delay,
                RetryAfter::DateTime(time) => {
                    time.duration_since(SystemTime::now()).unwrap_or_default()
                }
            };
            raw.min(MAX_SERVER_RETRY_AFTER)
        });
        return Some(retry_after);
    }
    if api_error.status_code.as_u16() == 429 {
        return Some(None);
    }
    None
}

#[cfg(test)]
mod tests;

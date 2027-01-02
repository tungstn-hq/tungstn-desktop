use std::sync::Arc;
use std::time::{Duration, SystemTime};

use futures_util::{pin_mut, poll};
use matrix_sdk::{
    Error as SdkError, HttpError, RumaApiError,
    event_cache::EventCacheError,
    paginators::PaginatorError,
    ruma::api::error::{
        Error as MatrixApiError, ErrorBody, ErrorKind, FromHttpResponseError,
        LimitExceededErrorData, RetryAfter, StandardErrorBody,
    },
};

use super::*;

fn make_limit_exceeded_sdk_error(retry_after: Option<Duration>) -> SdkError {
    make_limit_exceeded_sdk_error_with_retry_after(retry_after.map(RetryAfter::Delay))
}

fn make_limit_exceeded_sdk_error_with_retry_after(retry_after: Option<RetryAfter>) -> SdkError {
    let mut details = LimitExceededErrorData::new();
    details.retry_after = retry_after;
    let api_error = MatrixApiError::new(
        reqwest::StatusCode::TOO_MANY_REQUESTS,
        ErrorBody::Standard(StandardErrorBody::new(
            ErrorKind::LimitExceeded(details),
            "Too many requests".to_owned(),
        )),
    );
    SdkError::Http(Box::new(HttpError::Api(Box::new(
        FromHttpResponseError::Server(RumaApiError::MatrixError(api_error)),
    ))))
}

fn make_http_status_sdk_error(status: reqwest::StatusCode, message: &str) -> SdkError {
    let api_error = MatrixApiError::new(
        status,
        ErrorBody::Standard(StandardErrorBody::new(
            ErrorKind::Unknown,
            message.to_owned(),
        )),
    );
    SdkError::Http(Box::new(HttpError::Api(Box::new(
        FromHttpResponseError::Server(RumaApiError::MatrixError(api_error)),
    ))))
}

#[tokio::test(start_paused = true)]
async fn priority_ordering_hover_and_space_warm_preempt_search_crawl() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://matrix.example";

    // Hold the origin slot with an initial SearchCrawl request.
    let first = budget
        .acquire(origin, BackgroundLane::SearchCrawl)
        .await
        .expect("initial permit");

    // Enqueue SearchCrawl first, then SpaceWarm, then HoverIntent.
    let search_fut = budget.acquire(origin, BackgroundLane::SearchCrawl);
    let warm_fut = budget.acquire(origin, BackgroundLane::SpaceWarm);
    let hover_fut = budget.acquire(origin, BackgroundLane::HoverIntent);
    pin_mut!(search_fut);
    pin_mut!(warm_fut);
    pin_mut!(hover_fut);

    assert!(poll!(&mut search_fut).is_pending());
    assert!(poll!(&mut warm_fut).is_pending());
    assert!(poll!(&mut hover_fut).is_pending());

    // Release first permit and advance past SearchCrawl spacing (1s).
    drop(first);
    tokio::time::advance(SEARCH_CRAWL_SPACING).await;

    // Even if SearchCrawl and SpaceWarm are polled first, HoverIntent wins.
    assert!(poll!(&mut search_fut).is_pending());
    assert!(poll!(&mut warm_fut).is_pending());
    let hover_permit = match poll!(&mut hover_fut) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected HoverIntent to win first, got {other:?}"),
    };
    assert_eq!(hover_permit.lane(), BackgroundLane::HoverIntent);

    // Release HoverIntent -> 250ms spacing -> SpaceWarm beats SearchCrawl.
    drop(hover_permit);
    assert!(poll!(&mut warm_fut).is_pending());
    tokio::time::advance(HOVER_INTENT_SPACING).await;
    assert!(poll!(&mut search_fut).is_pending());
    let warm_permit = match poll!(&mut warm_fut) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected SpaceWarm to win second, got {other:?}"),
    };
    assert_eq!(warm_permit.lane(), BackgroundLane::SpaceWarm);

    // Release SpaceWarm -> 600ms spacing -> SearchCrawl finally runs.
    drop(warm_permit);
    tokio::time::advance(SPACE_WARM_SPACING - Duration::from_millis(1)).await;
    assert!(poll!(&mut search_fut).is_pending());
    tokio::time::advance(Duration::from_millis(1)).await;
    let search_permit = match poll!(&mut search_fut) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected SearchCrawl to run last, got {other:?}"),
    };
    assert_eq!(search_permit.lane(), BackgroundLane::SearchCrawl);
}

#[tokio::test(start_paused = true)]
async fn foreground_guard_blocks_background_and_enforces_2s_pause_after_drop() {
    let gate = Arc::new(ForegroundPreemptionGate::new());
    let budget = HomeserverBackgroundBudget::new(gate.clone());
    let origin = "https://matrix.example";

    assert!(!gate.is_foreground_busy());
    assert!(gate.foreground_pause_until().is_none());

    let fg_guard = gate.enter_foreground();
    assert!(gate.is_foreground_busy());
    assert_eq!(gate.active_count(), 1);
    assert!(gate.foreground_pause_until().is_some());

    let idle_fut = gate.wait_until_idle();
    let warm_fut = budget.acquire(origin, BackgroundLane::SpaceWarm);
    let hover_fut = budget.acquire(origin, BackgroundLane::HoverIntent);
    pin_mut!(idle_fut);
    pin_mut!(warm_fut);
    pin_mut!(hover_fut);

    assert!(poll!(&mut idle_fut).is_pending());
    assert!(poll!(&mut warm_fut).is_pending());
    assert!(poll!(&mut hover_fut).is_pending());

    // Even after advancing 5s while foreground is still held, background stays blocked.
    tokio::time::advance(Duration::from_secs(5)).await;
    assert!(gate.is_foreground_busy());
    assert!(gate.foreground_pause_until().is_some());
    assert!(poll!(&mut idle_fut).is_pending());
    assert!(poll!(&mut hover_fut).is_pending());
    assert!(poll!(&mut warm_fut).is_pending());

    // Nested guard keeps foreground busy until all guards drop.
    let nested_guard = gate.enter_foreground();
    assert_eq!(gate.active_count(), 2);
    drop(fg_guard);
    assert!(gate.is_foreground_busy());
    assert_eq!(gate.active_count(), 1);
    assert!(poll!(&mut idle_fut).is_pending());

    // Dropping the final guard makes gate idle immediately, starting the 2s pause window.
    drop(nested_guard);
    assert!(!gate.is_foreground_busy());
    assert_eq!(gate.active_count(), 0);
    assert!(poll!(&mut idle_fut).is_ready());
    assert!(gate.foreground_pause_until().is_some());

    // Background lanes stay paused during the 2s window.
    tokio::time::advance(FOREGROUND_PAUSE_WINDOW - Duration::from_millis(1)).await;
    assert!(gate.foreground_pause_until().is_some());
    assert!(poll!(&mut hover_fut).is_pending());
    assert!(poll!(&mut warm_fut).is_pending());

    // At exactly 2s after guard drop, the pause window expires and highest priority acquires.
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(gate.foreground_pause_until().is_none());
    let hover_permit = match poll!(&mut hover_fut) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected HoverIntent after 2s foreground pause, got {other:?}"),
    };
    drop(hover_permit);

    tokio::time::advance(HOVER_INTENT_SPACING).await;
    assert!(matches!(
        poll!(&mut warm_fut),
        std::task::Poll::Ready(Ok(_))
    ));
}

#[tokio::test(start_paused = true)]
async fn space_switch_pauses_search_crawl_for_3s_without_blocking_space_warm() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://matrix.example";

    budget.notify_space_switch();
    assert!(budget.search_yield_until().is_some());

    let search_fut = budget.acquire(origin, BackgroundLane::SearchCrawl);
    pin_mut!(search_fut);
    assert!(poll!(&mut search_fut).is_pending());

    // SpaceWarm can acquire immediately despite active space-switch search yield.
    let warm_permit = budget
        .acquire(origin, BackgroundLane::SpaceWarm)
        .await
        .expect("SpaceWarm should not yield on space switch");
    drop(warm_permit);

    // SearchCrawl remains paused until the full 3s yield elapses.
    tokio::time::advance(SPACE_SWITCH_SEARCH_YIELD - Duration::from_millis(1)).await;
    assert!(poll!(&mut search_fut).is_pending());
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(budget.search_yield_until().is_none());
    assert!(matches!(
        poll!(&mut search_fut),
        std::task::Poll::Ready(Ok(_))
    ));
}

#[tokio::test(start_paused = true)]
async fn rate_limit_429_from_search_crawl_trips_shared_space_warm_circuit_breaker() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://limited.example";
    let other_origin = "https://healthy.example";

    let mut permit = budget
        .acquire(origin, BackgroundLane::SearchCrawl)
        .await
        .expect("permit");

    // Enqueue a SpaceWarm waiter while SearchCrawl is in flight.
    let queued_warm = budget.acquire(origin, BackgroundLane::SpaceWarm);
    pin_mut!(queued_warm);
    assert!(poll!(&mut queued_warm).is_pending());

    // SearchCrawl receives 429 with Retry-After: 10s (< 60s minimum circuit cooldown).
    let err = make_limit_exceeded_sdk_error(Some(Duration::from_secs(10)));
    let outcome = permit.record_sdk_error(&err);
    assert!(outcome.is_rate_limited);
    assert_eq!(outcome.retry_after, Some(Duration::from_secs(10)));
    assert_eq!(outcome.backoff_delay, Duration::from_secs(10));
    assert!(outcome.circuit_open_until.is_some());
    assert_eq!(budget.rate_limit_429_count(), 1);
    assert!(budget.is_space_warm_circuit_open(origin));
    assert!(!budget.is_space_warm_circuit_open(other_origin));
    drop(permit);

    // Queued SpaceWarm wakes immediately with CircuitOpen (does not sleep 60s).
    assert!(matches!(
        poll!(&mut queued_warm),
        std::task::Poll::Ready(Err(BudgetDenied::CircuitOpen { .. }))
    ));

    // Fresh SpaceWarm attempts on the same origin fail fast with CircuitOpen.
    assert!(matches!(
        budget.acquire(origin, BackgroundLane::SpaceWarm).await,
        Err(BudgetDenied::CircuitOpen { .. })
    ));

    // Other origins remain completely unaffected.
    assert!(
        budget
            .acquire(other_origin, BackgroundLane::SpaceWarm)
            .await
            .is_ok()
    );

    // Circuit remains open for the full 60s minimum even though retry_after was 10s.
    tokio::time::advance(Duration::from_secs(59)).await;
    assert!(budget.is_space_warm_circuit_open(origin));
    assert!(matches!(
        budget.acquire(origin, BackgroundLane::SpaceWarm).await,
        Err(BudgetDenied::CircuitOpen { .. })
    ));

    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(!budget.is_space_warm_circuit_open(origin));
    assert!(
        budget
            .acquire(origin, BackgroundLane::SpaceWarm)
            .await
            .is_ok()
    );
}

#[tokio::test(start_paused = true)]
async fn rate_limit_429_from_event_cache_pagination_error_honors_retry_after_above_60s() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://cache-limited.example";

    let sdk_err = make_limit_exceeded_sdk_error(Some(Duration::from_secs(120)));
    let cache_err = EventCacheError::PaginationError(Arc::new(sdk_err));

    let res = budget
        .run_event_cache(origin, BackgroundLane::SpaceWarm, async {
            Err::<(), _>(cache_err)
        })
        .await;
    assert!(matches!(res, Ok(Err(_))));
    assert_eq!(budget.rate_limit_429_count(), 1);
    assert!(budget.is_space_warm_circuit_open(origin));

    // Circuit stays open past 60s because Retry-After was 120s.
    tokio::time::advance(Duration::from_secs(119)).await;
    assert!(budget.is_space_warm_circuit_open(origin));
    assert!(matches!(
        budget.acquire(origin, BackgroundLane::SpaceWarm).await,
        Err(BudgetDenied::CircuitOpen { .. })
    ));

    // Also verify SearchCrawl respected the 120s retry_after backoff.
    let search_fut = budget.acquire(origin, BackgroundLane::SearchCrawl);
    pin_mut!(search_fut);
    assert!(poll!(&mut search_fut).is_pending());

    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(!budget.is_space_warm_circuit_open(origin));
    assert!(matches!(
        poll!(&mut search_fut),
        std::task::Poll::Ready(Ok(_))
    ));
}

#[tokio::test(start_paused = true)]
async fn initial_pagination_sdk_429_and_non_429_errors_behave_distinctly() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://errors.example";

    // Non-429 transient error applies exponential backoff without tripping circuit breaker.
    let server_503 = make_http_status_sdk_error(reqwest::StatusCode::SERVICE_UNAVAILABLE, "busy");
    let outcome1 = budget.record_sdk_error(origin, BackgroundLane::SearchCrawl, &server_503);
    assert!(!outcome1.is_rate_limited);
    assert_eq!(outcome1.backoff_delay, Duration::from_secs(2));
    assert!(outcome1.circuit_open_until.is_none());
    assert_eq!(budget.rate_limit_429_count(), 0);
    assert!(!budget.is_space_warm_circuit_open(origin));

    let outcome2 = budget.record_sdk_error(origin, BackgroundLane::SearchCrawl, &server_503);
    assert_eq!(outcome2.backoff_delay, Duration::from_secs(4));

    // Recording success resets consecutive failure backoff.
    budget.record_success(origin, BackgroundLane::SearchCrawl);
    let outcome3 = budget.record_sdk_error(origin, BackgroundLane::SearchCrawl, &server_503);
    assert_eq!(outcome3.backoff_delay, Duration::from_secs(2));

    // Non-SDK EventCacheError does not trip 429 circuit breaker.
    let client_dropped = EventCacheError::ClientDropped;
    let outcome4 =
        budget.record_event_cache_error(origin, BackgroundLane::SpaceWarm, &client_dropped);
    assert!(!outcome4.is_rate_limited);
    assert_eq!(budget.rate_limit_429_count(), 0);
    assert!(!budget.is_space_warm_circuit_open(origin));

    // InitialPaginationError(PaginatorError::SdkError(429)) DOES trip circuit breaker.
    let sdk_429 = make_limit_exceeded_sdk_error(None);
    let init_err =
        EventCacheError::InitialPaginationError(PaginatorError::SdkError(Arc::new(sdk_429)));
    let outcome5 = budget.record_event_cache_error(origin, BackgroundLane::SpaceWarm, &init_err);
    assert!(outcome5.is_rate_limited);
    assert_eq!(budget.rate_limit_429_count(), 1);
    assert!(budget.is_space_warm_circuit_open(origin));
}

#[tokio::test(start_paused = true)]
async fn dropping_cancelled_higher_priority_waiter_wakes_next_waiter_without_deadlock() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://cancel.example";

    let first = budget
        .acquire(origin, BackgroundLane::SearchCrawl)
        .await
        .expect("first permit");

    let mut search_waiter = Box::pin(budget.acquire(origin, BackgroundLane::SearchCrawl));
    let mut warm_waiter = Box::pin(budget.acquire(origin, BackgroundLane::SpaceWarm));
    assert!(poll!(&mut search_waiter).is_pending());
    assert!(poll!(&mut warm_waiter).is_pending());

    // Release first permit and advance past spacing; SearchCrawl yields to SpaceWarm.
    drop(first);
    tokio::time::advance(SEARCH_CRAWL_SPACING).await;
    assert!(poll!(&mut search_waiter).is_pending());

    // Cancel the SpaceWarm waiter before it acquires.
    drop(warm_waiter);

    // SearchCrawl must now immediately acquire without deadlocking.
    let search_permit = match poll!(&mut search_waiter) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected SearchCrawl to acquire after SpaceWarm cancelled, got {other:?}"),
    };
    drop(search_permit);

    // Origin remains healthy for subsequent acquisitions after spacing.
    let next = budget.acquire(origin, BackgroundLane::SpaceWarm);
    pin_mut!(next);
    assert!(poll!(&mut next).is_pending());
    tokio::time::advance(SEARCH_CRAWL_SPACING).await;
    assert!(matches!(poll!(&mut next), std::task::Poll::Ready(Ok(_))));
}

#[tokio::test(start_paused = true)]
async fn foreground_reentry_during_pause_window_extends_preemption() {
    let gate = Arc::new(ForegroundPreemptionGate::new());
    let budget = HomeserverBackgroundBudget::new(gate.clone());
    let origin = "https://reentry.example";

    let first_guard = gate.enter_foreground();
    drop(first_guard);

    let warm_fut = budget.acquire(origin, BackgroundLane::SpaceWarm);
    pin_mut!(warm_fut);
    assert!(poll!(&mut warm_fut).is_pending());

    // Advance 1.5s into the 2s pause window, then re-enter foreground.
    tokio::time::advance(Duration::from_millis(1_500)).await;
    assert!(poll!(&mut warm_fut).is_pending());

    let second_guard = gate.enter_foreground();
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(poll!(&mut warm_fut).is_pending());
    drop(second_guard);

    // Must wait a full 2s after the second guard drops.
    tokio::time::advance(FOREGROUND_PAUSE_WINDOW - Duration::from_millis(1)).await;
    assert!(poll!(&mut warm_fut).is_pending());
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(matches!(
        poll!(&mut warm_fut),
        std::task::Poll::Ready(Ok(_))
    ));
}

#[tokio::test(start_paused = true)]
async fn space_switch_extends_sleeping_search_crawl_and_preserves_same_lane_fifo() {
    let budget = HomeserverBackgroundBudget::default();
    let origin = "https://fifo.example";

    // Acquire and release SearchCrawl so origin has a 1s ready_at cooldown.
    let first = budget
        .acquire(origin, BackgroundLane::SearchCrawl)
        .await
        .expect("first permit");
    drop(first);

    // SearchCrawl starts sleeping for the 1s ready_at cooldown.
    let search_fut = budget.acquire(origin, BackgroundLane::SearchCrawl);
    pin_mut!(search_fut);
    assert!(poll!(&mut search_fut).is_pending());

    // Mid-sleep (at t=200ms), a space switch occurs -> SearchCrawl must yield until t=3200ms.
    tokio::time::advance(Duration::from_millis(200)).await;
    budget.notify_space_switch();
    tokio::time::advance(Duration::from_millis(800)).await; // t=1000ms (original ready_at)
    assert!(poll!(&mut search_fut).is_pending());

    // Two SpaceWarm waiters still run FIFO during the search yield!
    let warm1_permit = budget
        .acquire(origin, BackgroundLane::SpaceWarm)
        .await
        .expect("first SpaceWarm");
    let warm2_fut = budget.acquire(origin, BackgroundLane::SpaceWarm);
    let warm3_fut = budget.acquire(origin, BackgroundLane::SpaceWarm);
    pin_mut!(warm2_fut);
    pin_mut!(warm3_fut);
    assert!(poll!(&mut warm2_fut).is_pending());
    assert!(poll!(&mut warm3_fut).is_pending());

    drop(warm1_permit);
    tokio::time::advance(SPACE_WARM_SPACING).await; // t=1600ms
    assert!(poll!(&mut warm3_fut).is_pending());
    let warm2_permit = match poll!(&mut warm2_fut) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected first queued SpaceWarm FIFO, got {other:?}"),
    };
    drop(warm2_permit);

    tokio::time::advance(SPACE_WARM_SPACING).await; // t=2200ms
    let warm3_permit = match poll!(&mut warm3_fut) {
        std::task::Poll::Ready(Ok(permit)) => permit,
        other => panic!("expected second queued SpaceWarm FIFO, got {other:?}"),
    };
    drop(warm3_permit);

    // Advance to t=3199ms (1ms before space-switch yield expires).
    tokio::time::advance(Duration::from_millis(999)).await;
    assert!(poll!(&mut search_fut).is_pending());
    tokio::time::advance(Duration::from_millis(1)).await;
    assert!(matches!(
        poll!(&mut search_fut),
        std::task::Poll::Ready(Ok(_))
    ));
}

#[tokio::test(start_paused = true)]
async fn huge_server_retry_after_clamps_to_max_without_instant_overflow() {
    let budget = HomeserverBackgroundBudget::default();

    // 1. Duration::MAX (secs == u64::MAX) via RetryAfter::Delay clamps cleanly to 3600s.
    let origin_max = "https://huge-max.example";
    let err_max = make_limit_exceeded_sdk_error(Some(Duration::MAX));
    let outcome_max = budget.record_sdk_error(origin_max, BackgroundLane::SpaceWarm, &err_max);
    assert!(outcome_max.is_rate_limited);
    assert_eq!(outcome_max.retry_after, Some(MAX_SERVER_RETRY_AFTER));
    assert_eq!(outcome_max.backoff_delay, MAX_SERVER_RETRY_AFTER);
    assert!(outcome_max.backoff_delay <= Duration::from_secs(3_600));
    assert!(outcome_max.circuit_open_until.is_some());
    assert!(budget.is_space_warm_circuit_open(origin_max));

    // 2. 10-year Delay (315_360_000s) clamps cleanly to 3600s.
    let origin_10y = "https://huge-10y.example";
    let err_10y = make_limit_exceeded_sdk_error(Some(Duration::from_secs(315_360_000)));
    let outcome_10y = budget.record_sdk_error(origin_10y, BackgroundLane::SearchCrawl, &err_10y);
    assert!(outcome_10y.is_rate_limited);
    assert_eq!(outcome_10y.retry_after, Some(MAX_SERVER_RETRY_AFTER));
    assert_eq!(outcome_10y.backoff_delay, MAX_SERVER_RETRY_AFTER);

    // 3. Far-future RetryAfter::DateTime (10 years ahead) clamps cleanly to 3600s.
    let origin_dt = "https://huge-datetime.example";
    let far_future = SystemTime::now()
        .checked_add(Duration::from_secs(315_360_000))
        .expect("10 years fits in SystemTime");
    let err_dt =
        make_limit_exceeded_sdk_error_with_retry_after(Some(RetryAfter::DateTime(far_future)));
    let outcome_dt = budget.record_sdk_error(origin_dt, BackgroundLane::SpaceWarm, &err_dt);
    assert!(outcome_dt.is_rate_limited);
    assert_eq!(outcome_dt.retry_after, Some(MAX_SERVER_RETRY_AFTER));
    assert_eq!(outcome_dt.backoff_delay, MAX_SERVER_RETRY_AFTER);

    // 4. Dropping a permit with Duration::MAX delay must not panic Instant arithmetic.
    let origin_permit = "https://huge-permit.example";
    let mut permit = budget
        .acquire(origin_permit, BackgroundLane::SearchCrawl)
        .await
        .expect("permit");
    permit.set_delay_for_test(Duration::MAX);
    drop(permit);

    // Advancing MAX_SERVER_RETRY_AFTER (3600s) clears every clamped circuit and backoff.
    tokio::time::advance(MAX_SERVER_RETRY_AFTER - Duration::from_secs(1)).await;
    assert!(budget.is_space_warm_circuit_open(origin_max));
    assert!(budget.is_space_warm_circuit_open(origin_dt));

    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(!budget.is_space_warm_circuit_open(origin_max));
    assert!(!budget.is_space_warm_circuit_open(origin_dt));
    assert!(
        budget
            .acquire(origin_max, BackgroundLane::SpaceWarm)
            .await
            .is_ok()
    );
    assert!(
        budget
            .acquire(origin_permit, BackgroundLane::SearchCrawl)
            .await
            .is_ok()
    );
}

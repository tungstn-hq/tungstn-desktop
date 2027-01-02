use std::time::Duration;

use super::*;
use futures_util::{pin_mut, poll};

#[tokio::test(start_paused = true)]
async fn accounts_and_retries_share_a_server_slot_and_wait_after_completion() {
    let budget = SearchRequestBudget::default();
    let first = budget.acquire("https://matrix.org".into()).await;
    let cloned = budget.clone();
    let second = cloned.acquire("https://matrix.org".into());
    pin_mut!(second);
    assert!(poll!(&mut second).is_pending());
    let other = budget.acquire("https://example.org".into()).await;
    drop(other);
    drop(first);
    assert!(poll!(&mut second).is_pending());
    tokio::time::advance(PAGE_DELAY).await;
    assert!(poll!(&mut second).is_ready());
}

#[tokio::test(start_paused = true)]
async fn cancellation_releases_the_slot_without_skipping_the_cooldown() {
    let budget = SearchRequestBudget::default();
    let first = budget.acquire("server".into()).await;
    let mut waiting = Box::pin(budget.acquire("server".into()));
    assert!(poll!(&mut waiting).is_pending());
    drop(waiting);
    drop(first);
    let next = budget.acquire("server".into());
    pin_mut!(next);
    assert!(poll!(&mut next).is_pending());
    tokio::time::advance(PAGE_DELAY).await;
    assert!(poll!(&mut next).is_ready());
}

#[tokio::test(start_paused = true)]
async fn backoff_blocks_every_account_on_the_same_server() {
    let budget = SearchRequestBudget::default();
    let mut permit = budget.acquire("server".into()).await;
    permit.set_delay_for_test(Duration::from_secs(45));
    drop(permit);
    let next = budget.acquire("server".into());
    pin_mut!(next);
    tokio::time::advance(Duration::from_secs(44)).await;
    assert!(poll!(&mut next).is_pending());
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(poll!(&mut next).is_ready());
}

#[tokio::test]
async fn matrix_retry_after_header_sets_the_shared_cooldown() {
    use matrix_sdk::{room::MessagesOptions, ruma::room_id, test_utils::mocks::MatrixMockServer};
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path},
    };

    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room = server
        .sync_joined_room(&client, room_id!("!limited:example.org"))
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/rooms/!limited:example.org/messages"))
        .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "45")
            .set_body_json(json!({"errcode":"M_LIMIT_EXCEEDED", "error":"slow down", "retry_after_ms":1000})))
        .expect(1).mount(&server).await;
    let budget = SearchRequestBudget::default();
    budget
        .run(&client, room.messages(MessagesOptions::backward()))
        .await
        .expect_err("rate limited");
    let origin = client.homeserver().origin().ascii_serialization();
    assert!(budget.shared().is_space_warm_circuit_open(&origin));
    assert_eq!(budget.shared().rate_limit_429_count(), 1);
    tokio::time::pause();
    let next = budget.acquire(origin);
    pin_mut!(next);
    assert!(poll!(&mut next).is_pending());
    tokio::time::advance(Duration::from_secs(44)).await;
    assert!(poll!(&mut next).is_pending());
    // The deadline was created before pausing the clock; allow for timer rounding.
    tokio::time::advance(Duration::from_secs(2)).await;
    assert!(poll!(&mut next).is_ready());
}

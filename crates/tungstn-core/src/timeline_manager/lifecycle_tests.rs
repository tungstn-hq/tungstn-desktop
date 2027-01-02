use std::{future::pending, sync::Arc};

use matrix_sdk::{Room as MatrixRoom, ruma::room_id, test_utils::mocks::MatrixMockServer};
use matrix_sdk_ui::timeline::{Timeline, TimelineBuilder};
use tokio::{sync::oneshot, task::AbortHandle};

use crate::{event_bus::EventBus, search::SearchIndexService};

use super::{
    TimelineActiveToken, TimelineManager, generation_registry::TimelineKey,
    session::TimelineSession, timeline_item_id_scope,
};

const CLIENT_ID: &str = "lifecycle-client";

struct Fixture {
    _server: MatrixMockServer,
    manager: TimelineManager,
    room: MatrixRoom,
    timeline: Arc<Timeline>,
}

impl Fixture {
    async fn new(name: &str) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room = server
            .sync_joined_room(&client, room_id!("!lifecycle:example.org"))
            .await;
        let timeline = Arc::new(
            TimelineBuilder::new(&room)
                .build()
                .await
                .expect("timeline builds"),
        );
        let search_path = std::env::temp_dir().join(format!(
            "tungstn-timeline-lifecycle-{name}-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let manager = TimelineManager::new(
            Arc::new(EventBus::new()),
            Arc::new(SearchIndexService::open(search_path).expect("search index opens")),
        );

        Self {
            _server: server,
            manager,
            room,
            timeline,
        }
    }

    fn install_prepared(&self) -> (TimelineActiveToken, Vec<TimelineSession>) {
        let room_id = self.room.room_id().as_str();
        let reservation = self
            .manager
            .sessions
            .reserve(TimelineKey::new(CLIENT_ID, room_id));
        let generation = reservation.generation();
        let session = TimelineSession::prepared(
            self.timeline.clone(),
            self.room.clone(),
            generation,
            timeline_item_id_scope(CLIENT_ID, room_id, generation.value()),
        );
        reservation
            .claim()
            .expect("session claims")
            .install(session)
            .unwrap_or_else(|_| panic!("session installs"))
    }

    async fn attach_live_task(
        &self,
        token: &TimelineActiveToken,
    ) -> (AbortHandle, oneshot::Receiver<()>) {
        let (started_tx, started_rx) = oneshot::channel();
        let (dropped_tx, dropped_rx) = oneshot::channel();
        let mut task = Some(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(dropped_tx));
            started_tx.send(()).expect("signal task started");
            pending::<()>().await;
        }));
        let abort = self
            .manager
            .sessions
            .with_active_mut(token, |session| {
                session.attach_live_task(task.take().expect("task is available"))
            })
            .expect("session is active");
        started_rx.await.expect("live task started");
        (abort, dropped_rx)
    }

    async fn attach_fetch_members_task(
        &self,
        token: &TimelineActiveToken,
    ) -> oneshot::Receiver<()> {
        let (started_tx, started_rx) = oneshot::channel();
        let (dropped_tx, dropped_rx) = oneshot::channel();
        let mut task = Some(tokio::spawn(async move {
            let _drop_notice = DropNotice(Some(dropped_tx));
            started_tx.send(()).expect("signal fetch_members started");
            pending::<()>().await;
        }));
        self.manager
            .sessions
            .with_active_mut(token, |session| {
                session.attach_fetch_members_task(task.take().expect("task is available"));
            })
            .expect("session is active");
        started_rx.await.expect("fetch_members task started");
        dropped_rx
    }
}

struct DropNotice(Option<oneshot::Sender<()>>);

impl Drop for DropNotice {
    fn drop(&mut self) {
        if let Some(notice) = self.0.take() {
            let _ = notice.send(());
        }
    }
}

#[tokio::test]
async fn close_returns_after_the_exact_live_task_is_joined() {
    let fixture = Fixture::new("close-joins").await;
    let (token, previous) = fixture.install_prepared();
    assert!(previous.is_empty());
    let (abort, mut dropped) = fixture.attach_live_task(&token).await;
    let subscription = fixture.manager.subscription_for(token.clone(), abort);

    let barrier = fixture
        .manager
        .close_timeline(CLIENT_ID, fixture.room.room_id().as_str())
        .await;

    assert!(barrier > token.generation().value());
    assert!(dropped.try_recv().is_ok(), "close joined the live task");
    assert!(
        !fixture
            .manager
            .is_open(CLIENT_ID, fixture.room.room_id().as_str())
    );
    drop(subscription);
}

#[tokio::test]
async fn stale_subscription_cleanup_cannot_close_the_replacement() {
    let fixture = Fixture::new("stale-cleanup").await;
    let (first_token, _) = fixture.install_prepared();
    let (first_abort, first_dropped) = fixture.attach_live_task(&first_token).await;
    let first_subscription = fixture
        .manager
        .subscription_for(first_token.clone(), first_abort);

    let (second_token, previous) = fixture.install_prepared();
    let previous = previous
        .into_iter()
        .next()
        .expect("replacement returns the first session");
    let first_retirement = previous.begin_retirement();
    first_retirement.wait().await;
    first_dropped.await.expect("first task was joined");

    let (second_abort, second_dropped) = fixture.attach_live_task(&second_token).await;
    let second_subscription = fixture
        .manager
        .subscription_for(second_token.clone(), second_abort);

    drop(first_subscription);
    assert_eq!(
        fixture
            .manager
            .sessions
            .active_generation(second_token.key()),
        Some(second_token.generation())
    );

    second_subscription.shutdown().await;
    second_dropped.await.expect("second task was joined");
    assert!(
        !fixture
            .manager
            .is_open(CLIENT_ID, fixture.room.room_id().as_str())
    );
}

#[tokio::test]
async fn close_barrier_allows_a_newer_reopen_and_stale_cleanup_cannot_close_it() {
    let fixture = Fixture::new("close-reopen").await;
    let (first_token, _) = fixture.install_prepared();
    let (first_abort, mut first_dropped) = fixture.attach_live_task(&first_token).await;
    let first_subscription = fixture
        .manager
        .subscription_for(first_token.clone(), first_abort);

    let barrier = fixture
        .manager
        .close_timeline(CLIENT_ID, fixture.room.room_id().as_str())
        .await;
    assert!(
        first_dropped.try_recv().is_ok(),
        "close joined the first task"
    );

    let (reopened_token, previous) = fixture.install_prepared();
    assert!(previous.is_empty());
    assert!(reopened_token.generation().value() > barrier);
    let (reopened_abort, reopened_dropped) = fixture.attach_live_task(&reopened_token).await;
    let reopened_subscription = fixture
        .manager
        .subscription_for(reopened_token.clone(), reopened_abort);

    drop(first_subscription);
    assert_eq!(
        fixture
            .manager
            .sessions
            .active_generation(reopened_token.key()),
        Some(reopened_token.generation())
    );

    reopened_subscription.shutdown().await;
    reopened_dropped.await.expect("reopened task was joined");
    assert!(
        !fixture
            .manager
            .is_open(CLIENT_ID, fixture.room.room_id().as_str())
    );
}

#[tokio::test]
async fn a_thread_open_reserved_on_the_previous_account_cannot_install_after_switch() {
    use tungstn_ipc_types::{TimelineScope, TimelineView};

    let fixture = Fixture::new("delayed-thread").await;
    let (parent, _) = fixture.install_prepared();
    let room = fixture.room.room_id().as_str();
    let thread = TimelineView::scoped(
        CLIENT_ID,
        room,
        TimelineScope::Thread {
            root_event_id: "$old-root".into(),
        },
    );
    let stale = fixture
        .manager
        .reserve_thread(thread.clone(), parent.generation().value())
        .expect("reserve before switching accounts");
    fixture.manager.close_timeline(CLIENT_ID, room).await;
    let next = fixture
        .manager
        .open_timeline(
            "next-account",
            fixture.room.clone(),
            fixture.room.own_user_id().to_string(),
        )
        .await
        .expect("install next room");
    let completed = fixture
        .manager
        .open_reserved_matrix_timeline(
            stale,
            fixture.room.clone(),
            fixture.room.own_user_id().to_string(),
            false,
        )
        .await;
    assert!(completed.is_err_and(|error| error.to_string().contains("superseded")));
    assert!(
        fixture
            .manager
            .sessions
            .active_generation(&thread)
            .is_none()
    );
    assert_eq!(
        fixture
            .manager
            .sessions
            .active_generation(&next.view)
            .expect("next account still owns its generation")
            .value(),
        next.generation
    );
    fixture.manager.close_all_timelines().await;
}

#[tokio::test]
async fn close_and_replacement_abort_and_join_companion_fetch_members_task() {
    let fixture = Fixture::new("companion-fetch-members").await;

    // 1. Explicit room close aborts and joins both live and fetch_members tasks.
    let (first_token, previous) = fixture.install_prepared();
    assert!(previous.is_empty());
    let (first_abort, mut first_live_dropped) = fixture.attach_live_task(&first_token).await;
    let mut first_fetch_dropped = fixture.attach_fetch_members_task(&first_token).await;
    let first_subscription = fixture
        .manager
        .subscription_for(first_token.clone(), first_abort);

    fixture
        .manager
        .close_timeline(CLIENT_ID, fixture.room.room_id().as_str())
        .await;
    assert!(
        first_live_dropped.try_recv().is_ok(),
        "close joined the live task"
    );
    assert!(
        first_fetch_dropped.try_recv().is_ok(),
        "close joined the companion fetch_members task"
    );
    drop(first_subscription);

    // 2. Replacement retirement aborts and joins both tasks of the retired session.
    let (second_token, previous) = fixture.install_prepared();
    assert!(previous.is_empty());
    let (second_abort, second_live_dropped) = fixture.attach_live_task(&second_token).await;
    let second_fetch_dropped = fixture.attach_fetch_members_task(&second_token).await;
    let second_subscription = fixture
        .manager
        .subscription_for(second_token.clone(), second_abort);

    let (third_token, retired) = fixture.install_prepared();
    assert_eq!(retired.len(), 1);
    for session in retired {
        session.begin_retirement().wait().await;
    }
    second_live_dropped
        .await
        .expect("replacement joined retired live task");
    second_fetch_dropped
        .await
        .expect("replacement joined retired companion fetch_members task");

    let (third_abort, third_live_dropped) = fixture.attach_live_task(&third_token).await;
    let third_fetch_dropped = fixture.attach_fetch_members_task(&third_token).await;
    let third_subscription = fixture.manager.subscription_for(third_token, third_abort);

    drop(second_subscription);
    third_subscription.shutdown().await;
    third_live_dropped.await.expect("shutdown joined live task");
    third_fetch_dropped
        .await
        .expect("shutdown joined companion fetch_members task");
}

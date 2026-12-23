use super::*;
use crate::search::SearchIndexService;

mod integration;

fn progress() -> HistoryProgress {
    HistoryProgress {
        cutoff_ms: 1_000,
        pages: 1,
        stop_reason: None,
        older_token: None,
    }
}

#[test]
fn empty_pages_with_a_cursor_continue_but_repeated_cursors_stop() {
    let mut state = progress();
    assert_eq!(
        next_checkpoint(
            &RoomCrawlCheckpoint::Start,
            "start",
            Some("next".into()),
            false,
            false,
            &mut state
        ),
        RoomCrawlCheckpoint::From("next".into())
    );
    assert_eq!(state.stop_reason, None);
    next_checkpoint(
        &RoomCrawlCheckpoint::From("next".into()),
        "next",
        Some("next".into()),
        false,
        false,
        &mut state,
    );
    assert_eq!(state.stop_reason.as_deref(), Some("stalled"));
}

#[test]
fn cutoff_preserves_the_first_filtered_page_for_explicit_older_history() {
    let mut state = progress();
    state.older_token = Some("mixed-age-page".into());
    let next = next_checkpoint(
        &RoomCrawlCheckpoint::From("old-page".into()),
        "old-page",
        Some("even-older".into()),
        true,
        false,
        &mut state,
    );
    assert_eq!(next, RoomCrawlCheckpoint::From("mixed-age-page".into()));
    assert_eq!(state.stop_reason.as_deref(), Some("age"));
    let next = next_checkpoint(
        &RoomCrawlCheckpoint::Start,
        "start",
        None,
        false,
        false,
        &mut state,
    );
    assert_ne!(
        next,
        RoomCrawlCheckpoint::Complete,
        "skipped old events are not full coverage"
    );
}

#[test]
fn request_budget_stops_even_when_no_usable_timestamps_are_returned() {
    let mut state = progress();
    state.pages = MAX_AUTOMATIC_PAGES;
    next_checkpoint(
        &RoomCrawlCheckpoint::Start,
        "start",
        Some("next".into()),
        false,
        false,
        &mut state,
    );
    assert_eq!(state.stop_reason.as_deref(), Some("budget"));
    state.stop_reason = Some("manual".into());
    next_checkpoint(
        &RoomCrawlCheckpoint::Start,
        "start",
        Some("next".into()),
        false,
        true,
        &mut state,
    );
    assert_eq!(
        state.stop_reason.as_deref(),
        Some("manual"),
        "explicit older history can continue"
    );
}

#[test]
fn server_history_boundary_finishes_without_an_age_cutoff() {
    let mut state = progress();
    assert_eq!(
        next_checkpoint(
            &RoomCrawlCheckpoint::Start,
            "start",
            None,
            false,
            false,
            &mut state
        ),
        RoomCrawlCheckpoint::Complete
    );
}

#[tokio::test]
async fn bounded_completion_and_request_budget_survive_restart_without_claiming_full_history() {
    let path = std::env::temp_dir().join(format!(
        "tungstn-search-history-{}.sqlite3",
        uuid::Uuid::new_v4()
    ));
    let service = SearchIndexService::open(&path).expect("open");
    let mut state = progress();
    state.pages = MAX_AUTOMATIC_PAGES;
    state.stop_reason = Some("budget".into());
    service
        .repository
        .save_history_progress(
            "client",
            "!room:example.org",
            &RoomCrawlCheckpoint::From("next".into()),
            &state,
        )
        .await
        .expect("save");
    state.stop_reason = Some("age".into());
    service
        .repository
        .save_history_progress(
            "client",
            "!older:example.org",
            &RoomCrawlCheckpoint::From("older".into()),
            &state,
        )
        .await
        .expect("save age cutoff");
    drop(service);
    let service = SearchIndexService::open(&path).expect("reopen");
    let restored = service
        .repository
        .history_progress("client", "!room:example.org")
        .await
        .expect("progress");
    assert_eq!(restored.pages, MAX_AUTOMATIC_PAGES);
    assert_eq!(restored.cutoff_ms, 1_000);
    assert_eq!(restored.stop_reason.as_deref(), Some("budget"));
    assert_eq!(
        service
            .repository
            .load_checkpoint("client", "!room:example.org")
            .await
            .expect("checkpoint"),
        RoomCrawlCheckpoint::From("next".into())
    );
    let status = service.status("client".into(), 2).await.expect("status");
    assert_eq!(status.pending_checkpoints, 0);
    assert_eq!(status.history_limited_rooms, 1);
    assert_eq!(status.request_limited_rooms, 1);
    assert_eq!(
        service
            .status("other".into(), 0)
            .await
            .expect("other status")
            .request_limited_rooms,
        0
    );
    service
        .repository
        .clear_room_index("client", "!room:example.org")
        .await
        .expect("clear");
    assert_eq!(
        service
            .repository
            .history_progress("client", "!room:example.org")
            .await
            .expect("reset")
            .pages,
        0
    );
}

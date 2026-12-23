use matrix_sdk::{
    RoomState,
    room::Receipts,
    ruma::{
        EventId, OwnedEventId,
        api::client::receipt::create_receipt::v3::ReceiptType,
        events::receipt::{ReceiptThread, ReceiptType as StoredReceiptType},
    },
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tungstn_ipc_types::{TimelineReceiptType, TimelineScope, TimelineView};

use super::{TimelineManager, session::TimelineSessionHandle};
use crate::{
    error::{CoreError, Result},
    room::Timeline as RoomTimeline,
};

mod order;

pub(crate) use order::cached_order;

/// A single view serializes advances until sync catches up with successful writes.
pub(super) struct ScopedReadProgress {
    retired: CancellationToken,
    sent: Mutex<SentReceipts>,
}

impl ScopedReadProgress {
    pub(super) fn new(retired: CancellationToken) -> Self {
        Self {
            retired,
            sent: Mutex::default(),
        }
    }
}

#[derive(Default)]
struct SentReceipts {
    public: Option<OwnedEventId>,
    private: Option<OwnedEventId>,
}

impl TimelineManager {
    pub async fn send_timeline_read_receipt(
        &self,
        view: &TimelineView,
        generation: u64,
        event_id: &str,
        receipt_type: TimelineReceiptType,
    ) -> Result<()> {
        let id: &EventId = event_id.try_into()?;
        let (session, progress) = self
            .sessions
            .with_active(view, |active, session| {
                (active.value() == generation)
                    .then(|| (session.handle(), session.read_progress.clone()))
            })
            .flatten()
            .ok_or_else(|| CoreError::msg("Reading view was superseded"))?;

        tokio::select! {
            biased;
            () = progress.retired.cancelled() => Err(CoreError::msg("Reading view was closed")),
            result = self.advance_receipt(&session, view, &progress, id, receipt_type) => result,
        }
    }

    async fn advance_receipt(
        &self,
        session: &TimelineSessionHandle,
        view: &TimelineView,
        progress: &ScopedReadProgress,
        id: &EventId,
        kind: TimelineReceiptType,
    ) -> Result<()> {
        let thread = match &view.scope {
            TimelineScope::Room => ReceiptThread::Main,
            TimelineScope::Thread { root_event_id } => {
                ReceiptThread::Thread(root_event_id.parse()?)
            }
        };
        let mut sent = progress.sent.lock().await;
        let room = &session.room;
        let public = room
            .load_user_receipt(StoredReceiptType::Read, &thread, room.own_user_id())
            .await?;
        let private = if kind == TimelineReceiptType::Private {
            room.load_user_receipt(StoredReceiptType::ReadPrivate, &thread, room.own_user_id())
                .await?
        } else {
            None
        };
        let items = session.timeline.items().await;
        let mut events = items.iter().filter_map(|item| item.as_event());
        let row = events
            .find(|row| row.event_id() == Some(id))
            .ok_or_else(|| CoreError::msg("Read target is outside the view"))?;
        let row_root = row.content().thread_root();
        let belongs = match &thread {
            ReceiptThread::Thread(root) => row_root.as_deref() == Some(root) || id == root,
            _ => row_root.is_none(),
        };
        if !belongs
            || !row.is_remote_event()
            || row.is_own()
            || row.content().is_unable_to_decrypt()
            || row.content().is_redacted()
            || room.state() != RoomState::Joined
            || self.sessions.active_generation(view) != Some(session.generation)
        {
            return Err(CoreError::msg("Read target is unavailable in this view"));
        }
        // Public progress also satisfies a subsequent private read. A private
        // position does not disclose, or suppress, a deliberate public receipt.
        let known = [
            sent.public.as_deref(),
            public.as_ref().map(|(id, _)| id.as_ref()),
            (kind == TimelineReceiptType::Private)
                .then_some(sent.private.as_deref())
                .flatten(),
            private.as_ref().map(|(id, _)| id.as_ref()),
        ];
        let visible = items.iter().filter_map(|item| item.as_event()?.event_id());
        if order::already_read(room, &thread, id, visible, known).await? {
            return Ok(());
        }

        let (wire_type, last) = match kind {
            TimelineReceiptType::Public => (ReceiptType::Read, &mut sent.public),
            TimelineReceiptType::Private => (ReceiptType::ReadPrivate, &mut sent.private),
        };
        room.send_single_receipt(wire_type, thread, id.to_owned())
            .await?;
        // Remember the submission for this generation. Only sync confirms which
        // position the homeserver retained, including for an incomparable pair.
        *last = Some(id.to_owned());
        if let TimelineScope::Thread { root_event_id } = &view.scope {
            self.events
                .emit(crate::event_bus::AppEvent::ThreadReadReceiptUpdated {
                    client_id: view.client_id.clone(),
                    room_id: view.room_id.clone(),
                    root_id: Some(root_event_id.clone()),
                    event_id: id.to_string(),
                });
        }
        Ok(())
    }

    /// Set an explicit fully-read marker through SDK UI for active timelines,
    /// retaining the room-level fallback because `mark_as_read` targets only
    /// the SDK timeline's latest event.
    pub async fn send_fully_read_marker(
        &self,
        room_timeline: &RoomTimeline,
        event_id: &str,
    ) -> Result<()> {
        let event_id: OwnedEventId = event_id.parse()?;
        let Some(session) =
            self.active_session(room_timeline.client_id(), &room_timeline.room_id())
        else {
            return room_timeline
                .send_fully_read_marker(event_id.as_str())
                .await;
        };

        session
            .timeline
            .send_multiple_receipts(Receipts::new().fully_read_marker(event_id))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::{path::PathBuf, sync::Arc};

    use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
    use matrix_sdk_ui::timeline::TimelineBuilder;
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::*;
    use crate::{
        event_bus::EventBus,
        room::RoomHandle,
        search::SearchIndexService,
        timeline_manager::{
            generation_registry::TimelineKey, session::TimelineSession, timeline_item_id_scope,
        },
    };

    const CLIENT_ID: &str = "active-receipt-client";
    const READ_MARKERS_PATH: &str = r"^/_matrix/client/v3/rooms/.*/read_markers$";

    struct Fixture {
        server: MatrixMockServer,
        manager: TimelineManager,
        room_timeline: RoomTimeline,
    }

    impl Fixture {
        async fn new() -> Self {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            let room = server
                .sync_joined_room(&client, room_id!("!active-receipts:example.org"))
                .await;
            let timeline = Arc::new(
                TimelineBuilder::new(&room)
                    .build()
                    .await
                    .expect("SDK timeline builds"),
            );
            let manager = TimelineManager::new(
                Arc::new(EventBus::new()),
                Arc::new(
                    SearchIndexService::open(search_path())
                        .expect("receipt test search index opens"),
                ),
            );
            let room_id = room.room_id().as_str();
            let reservation = manager
                .sessions
                .reserve(TimelineKey::new(CLIENT_ID, room_id));
            let generation = reservation.generation();
            let session = TimelineSession::prepared(
                timeline,
                room.clone(),
                generation,
                timeline_item_id_scope(CLIENT_ID, room_id, generation.value()),
            );
            let (_, previous) = reservation
                .claim()
                .expect("receipt timeline claims")
                .install(session)
                .unwrap_or_else(|_| panic!("receipt timeline installs"));
            assert!(previous.is_empty());
            let room_timeline = RoomHandle::from_matrix_room(CLIENT_ID, room).timeline();

            Self {
                server,
                manager,
                room_timeline,
            }
        }
    }

    fn search_path() -> PathBuf {
        std::env::temp_dir().join(format!(
            "tungstn-active-receipts-{}.sqlite3",
            uuid::Uuid::new_v4()
        ))
    }

    #[tokio::test]
    async fn active_timeline_fully_read_marker_uses_sdk_ui() {
        let fixture = Fixture::new().await;
        Mock::given(method("POST"))
            .and(path_regex(READ_MARKERS_PATH))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(1)
            .mount(&fixture.server)
            .await;

        fixture
            .manager
            .send_fully_read_marker(&fixture.room_timeline, "$active-fully-read:example.org")
            .await
            .expect("active fully-read marker succeeds");

        let requests = fixture
            .server
            .received_requests()
            .await
            .expect("mock server records receipt requests");
        let fully_read = requests
            .iter()
            .find(|request| request.url.path().ends_with("/read_markers"))
            .expect("fully-read marker uses explicit SDK receipt batch");
        assert_eq!(
            fully_read
                .body_json::<serde_json::Value>()
                .expect("fully-read request body is JSON"),
            json!({ "m.fully_read": "$active-fully-read:example.org" })
        );
    }
}

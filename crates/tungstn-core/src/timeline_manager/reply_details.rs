use matrix_sdk::ruma::EventId;

use crate::error::{CoreError, Result};

use super::TimelineManager;

impl TimelineManager {
    /// Ask the active SDK timeline to load details for the event's reply relation.
    pub async fn fetch_reply_details(
        &self,
        client_id: &str,
        room_id: &str,
        replying_event_id: &str,
    ) -> Result<()> {
        let timeline = self
            .active_session(client_id, room_id)
            .map(|session| session.timeline)
            .ok_or_else(|| CoreError::RoomNotFound(room_id.to_owned()))?;
        let replying_event_id = <&EventId>::try_from(replying_event_id)?;

        timeline.fetch_details_for_event(replying_event_id).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use matrix_sdk::{
        Room as MatrixRoom,
        ruma::{event_id, room_id},
        test_utils::mocks::MatrixMockServer,
    };
    use matrix_sdk_ui::timeline::{Timeline, TimelineBuilder};

    use crate::{event_bus::EventBus, search::SearchIndexService};

    use super::super::{
        TimelineManager, generation_registry::TimelineKey, session::TimelineSession,
        timeline_item_id_scope,
    };

    const CLIENT_ID: &str = "reply-details-client";

    struct Fixture {
        _server: MatrixMockServer,
        manager: TimelineManager,
        room: MatrixRoom,
        _timeline: Arc<Timeline>,
    }

    impl Fixture {
        async fn new() -> Self {
            let server = MatrixMockServer::new().await;
            let client = server.client_builder().build().await;
            let room = server
                .sync_joined_room(&client, room_id!("!reply-details:example.org"))
                .await;
            let timeline = Arc::new(
                TimelineBuilder::new(&room)
                    .build()
                    .await
                    .expect("timeline builds"),
            );
            let search_path = std::env::temp_dir().join(format!(
                "tungstn-timeline-reply-details-{}.sqlite3",
                uuid::Uuid::new_v4()
            ));
            let manager = TimelineManager::new(
                Arc::new(EventBus::new()),
                Arc::new(SearchIndexService::open(search_path).expect("search index opens")),
            );

            let room_id = room.room_id().as_str();
            let reservation = manager
                .sessions
                .reserve(TimelineKey::new(CLIENT_ID, room_id));
            let generation = reservation.generation();
            let session = TimelineSession::prepared(
                timeline.clone(),
                room.clone(),
                generation,
                timeline_item_id_scope(CLIENT_ID, room_id, generation.value()),
            );
            reservation
                .claim()
                .expect("session claims")
                .install(session)
                .unwrap_or_else(|_| panic!("session installs"));

            Self {
                _server: server,
                manager,
                room,
                _timeline: timeline,
            }
        }
    }

    #[tokio::test]
    async fn inactive_timeline_is_rejected_before_replying_event_id_parsing() {
        let path = std::env::temp_dir().join(format!(
            "tungstn-timeline-reply-details-inactive-{}.sqlite3",
            uuid::Uuid::new_v4()
        ));
        let manager = TimelineManager::new(
            Arc::new(EventBus::new()),
            Arc::new(SearchIndexService::open(path).expect("search index opens")),
        );

        let error = manager
            .fetch_reply_details(CLIENT_ID, "not-a-room-id", "not-an-event-id")
            .await
            .expect_err("inactive timeline is rejected");

        assert!(matches!(
            error,
            crate::error::CoreError::RoomNotFound(room_id) if room_id == "not-a-room-id"
        ));
    }

    #[tokio::test]
    async fn active_timeline_parses_the_replying_event_id_with_ruma() {
        let fixture = Fixture::new().await;

        let error = fixture
            .manager
            .fetch_reply_details(
                CLIENT_ID,
                fixture.room.room_id().as_str(),
                "not-an-event-id",
            )
            .await
            .expect_err("invalid event ID is rejected");

        let crate::error::CoreError::Other(error) = error else {
            panic!("Ruma parse failure should retain its source type");
        };
        assert!(
            error
                .downcast_ref::<matrix_sdk::ruma::IdParseError>()
                .is_some()
        );
    }

    #[tokio::test]
    async fn active_timeline_delegates_replying_event_lookup_to_sdk_ui() {
        let fixture = Fixture::new().await;

        let error = fixture
            .manager
            .fetch_reply_details(
                CLIENT_ID,
                fixture.room.room_id().as_str(),
                event_id!("$missing-replying-event:example.org").as_str(),
            )
            .await
            .expect_err("SDK rejects an event absent from the active timeline");

        let crate::error::CoreError::Other(error) = error else {
            panic!("SDK UI failure should retain its source type");
        };
        assert!(
            error
                .downcast_ref::<matrix_sdk_ui::timeline::Error>()
                .is_some()
        );
    }
}

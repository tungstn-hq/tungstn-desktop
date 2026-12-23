use std::time::Duration;

use matrix_sdk::{
    SessionMeta,
    authentication::{SessionTokens, matrix::MatrixSession},
    ruma::{event_id, room_id, user_id},
    test_utils::mocks::{MatrixMockServer, RoomMessagesResponseTemplate},
};
use matrix_sdk_base::{
    event_cache::Gap,
    linked_chunk::{ChunkIdentifier, LinkedChunkId, Update},
};
use matrix_sdk_test::{User, event_factory::EventFactory};

use super::{messages_request_count, next_room_list_entry, temp_path, test_service};
use crate::auth::client_factory::{
    AuthenticationClientBuildRequest, AuthenticationClientFactory, SdkAuthenticationClientFactory,
};

#[tokio::test]
async fn production_client_recovers_room_preview_from_history_gap() -> crate::Result<()> {
    let server = MatrixMockServer::new().await;
    server.mock_versions().ok().mount().await;
    let homeserver: url::Url = crate::auth::test_support::accepted_local_url(&server).parse()?;
    let store_path = temp_path("preview-backfill", "store");
    let session = MatrixSession {
        meta: SessionMeta {
            user_id: user_id!("@alice:example.org").to_owned(),
            device_id: "PREVIEW_TEST".into(),
        },
        tokens: SessionTokens {
            access_token: "preview-test-token".into(),
            refresh_token: None,
        },
    };
    let room_id = room_id!("!preview-backfill:example.org");

    // Seed a joined room whose newest persisted timeline chunk is a history gap,
    // then reopen the store on a fresh production client so no live sync races
    // latest-event automatic back-pagination.
    {
        let seed_client = SdkAuthenticationClientFactory
            .build(AuthenticationClientBuildRequest::sqlite(
                homeserver.clone(),
                store_path.clone(),
            ))
            .await?;
        seed_client.restore_session(session.clone()).await?;
        server.sync_joined_room(&seed_client, room_id).await;
        seed_client
            .event_cache_store()
            .lock()
            .await
            .expect("event-cache store should lock")
            .as_clean()
            .expect("event-cache store should be clean")
            .handle_linked_chunk_updates(
                LinkedChunkId::Room(room_id),
                vec![
                    Update::Clear,
                    Update::NewGapChunk {
                        previous: None,
                        new: ChunkIdentifier::new(0),
                        next: None,
                        gap: Gap {
                            token: "preview-gap".to_owned(),
                        },
                    },
                ],
            )
            .await
            .expect("history gap should persist");
    }

    let client = SdkAuthenticationClientFactory
        .build(AuthenticationClientBuildRequest::sqlite(
            homeserver,
            store_path.clone(),
        ))
        .await?;
    client.restore_session(session).await?;
    let room = client.get_room(room_id).expect("restored room exists");
    assert!(room.latest_event_timestamp().is_none());

    const TIMESTAMP: u64 = 1_720_000_000_500;
    const BODY: &str = "Recovered inbox preview";
    server
        .mock_room_messages()
        .expect_access_token("preview-test-token")
        .match_from("preview-gap")
        .ok(RoomMessagesResponseTemplate::default().events(vec![
            EventFactory::new()
                .room(room_id)
                .sender(User::Bob)
                .text_msg(BODY)
                .event_id(event_id!("$recovered-preview"))
                .server_ts(TIMESTAMP),
        ]))
        .mock_once()
        .mount()
        .await;

    let mut updates = client.room_info_notable_update_receiver();
    let (service, events) = test_service(client.clone()).await?;
    let room = client.get_room(room_id).expect("room exists");
    service
        .handle_room_list_entry_updates(vec![room.clone()])
        .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while room.latest_event_timestamp().map(|ts| u64::from(ts.0)) != Some(TIMESTAMP) {
            updates.recv().await.expect("room-info stream stays open");
        }
    })
    .await
    .expect("latest-event history loading should recover the preview without opening the room");

    let mut receiver = events.subscribe();
    service.handle_room_list_entry_updates(vec![room]).await;
    let summary = next_room_list_entry(&mut receiver).await;
    assert_eq!(summary.last_event_preview.as_deref(), Some(BODY));
    assert_eq!(summary.last_event_timestamp, Some(TIMESTAMP));
    assert_eq!(messages_request_count(&server).await, 1);

    let _ = std::fs::remove_dir_all(&store_path);
    Ok(())
}

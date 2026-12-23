use matrix_sdk::{
    ruma::{room_id, user_id},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use rusqlite::{Connection, params};
use serde_json::json;

use crate::search::SearchIndexService;

use super::support::{CLIENT_ID, SENDER_ID, TIMESTAMP, sync_message_event, temp_db_path};

#[derive(Debug, PartialEq, Eq)]
struct IndexedRow {
    client_id: String,
    room_id: String,
    event_id: String,
    sender_id: String,
    origin_server_ts: u64,
    event_type: String,
    msgtype: Option<String>,
    body: String,
    sender_display_name: Option<String>,
    sender_avatar_url: Option<String>,
}

fn indexed_rows(service: &SearchIndexService) -> Vec<IndexedRow> {
    let connection = Connection::open(service.path()).expect("open search database");
    let mut statement = connection
        .prepare(
            "SELECT client_id, room_id, event_id, sender_id, origin_server_ts,
                    event_type, msgtype, body, sender_display_name, sender_avatar_url
             FROM indexed_events
             ORDER BY event_id",
        )
        .expect("prepare indexed event query");
    statement
        .query_map([], |row| {
            Ok(IndexedRow {
                client_id: row.get(0)?,
                room_id: row.get(1)?,
                event_id: row.get(2)?,
                sender_id: row.get(3)?,
                origin_server_ts: row.get(4)?,
                event_type: row.get(5)?,
                msgtype: row.get(6)?,
                body: row.get(7)?,
                sender_display_name: row.get(8)?,
                sender_avatar_url: row.get(9)?,
            })
        })
        .expect("query indexed events")
        .collect::<rusqlite::Result<Vec<_>>>()
        .expect("read indexed events")
}

#[tokio::test]
async fn live_sync_filters_then_persists_the_exact_encrypted_message_projection() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let encrypted_room_id = room_id!("!encrypted-indexing:example.org");
    let unencrypted_room_id = room_id!("!unencrypted-indexing:example.org");
    let factory = EventFactory::new()
        .sender(user_id!("@room-creator:example.org"))
        .room(encrypted_room_id);
    let encrypted_room = server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(encrypted_room_id).add_state_event(factory.room_encryption()),
        )
        .await;
    let unencrypted_room = server.sync_joined_room(&client, unencrypted_room_id).await;
    assert!(encrypted_room.encryption_state().is_encrypted());
    assert!(!unencrypted_room.encryption_state().is_encrypted());

    let service = SearchIndexService::open(temp_db_path()).expect("open search index");
    let searchable = sync_message_event(
        "$live-searchable:example.org",
        SENDER_ID,
        TIMESTAMP,
        json!({ "body": "live projection needle", "msgtype": "m.text" }),
    );
    assert!(
        service
            .index_sync_room_message(CLIENT_ID, &encrypted_room, &searchable)
            .await
            .expect("index searchable encrypted message")
    );

    let unencrypted = sync_message_event(
        "$live-unencrypted:example.org",
        SENDER_ID,
        TIMESTAMP + 1,
        json!({ "body": "must not index unencrypted", "msgtype": "m.text" }),
    );
    assert!(
        !service
            .index_sync_room_message(CLIENT_ID, &unencrypted_room, &unencrypted)
            .await
            .expect("skip unencrypted room")
    );

    let replacement = sync_message_event(
        "$live-replacement:example.org",
        SENDER_ID,
        TIMESTAMP + 2,
        json!({
            "body": "* replacement",
            "m.new_content": {
                "body": "replacement",
                "msgtype": "m.text"
            },
            "m.relates_to": {
                "event_id": "$original:example.org",
                "rel_type": "m.replace"
            },
            "msgtype": "m.text"
        }),
    );
    assert!(
        !service
            .index_sync_room_message(CLIENT_ID, &encrypted_room, &replacement)
            .await
            .expect("skip replacement event")
    );

    let unsupported = sync_message_event(
        "$live-image:example.org",
        SENDER_ID,
        TIMESTAMP + 3,
        json!({
            "body": "must not index media",
            "msgtype": "m.image",
            "url": "mxc://example.org/image"
        }),
    );
    assert!(
        !service
            .index_sync_room_message(CLIENT_ID, &encrypted_room, &unsupported)
            .await
            .expect("skip unsupported message type")
    );

    let blank = sync_message_event(
        "$live-blank:example.org",
        SENDER_ID,
        TIMESTAMP + 4,
        json!({ "body": " \n\t ", "msgtype": "m.text" }),
    );
    assert!(
        !service
            .index_sync_room_message(CLIENT_ID, &encrypted_room, &blank)
            .await
            .expect("skip blank message")
    );

    assert_eq!(
        indexed_rows(&service),
        [IndexedRow {
            client_id: CLIENT_ID.to_owned(),
            room_id: encrypted_room_id.to_string(),
            event_id: "$live-searchable:example.org".to_owned(),
            sender_id: SENDER_ID.to_owned(),
            origin_server_ts: TIMESTAMP,
            event_type: "m.room.message".to_owned(),
            msgtype: Some("m.text".to_owned()),
            body: "live projection needle".to_owned(),
            sender_display_name: Some(SENDER_ID.to_owned()),
            sender_avatar_url: None,
        }]
    );

    let connection = Connection::open(service.path()).expect("reopen search database");
    let deferred_count: u64 = connection
        .query_row(
            "SELECT COUNT(*) FROM deferred_events WHERE client_id = ?1",
            params![CLIENT_ID],
            |row| row.get(0),
        )
        .expect("count deferred events");
    assert_eq!(deferred_count, 0);
}

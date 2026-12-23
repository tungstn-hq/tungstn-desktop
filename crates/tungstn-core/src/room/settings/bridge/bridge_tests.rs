use matrix_sdk::{
    deserialized_responses::RawAnySyncOrStrippedState,
    ruma::{
        events::{AnyStrippedStateEvent, AnySyncStateEvent},
        room_id,
        serde::Raw,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::JoinedRoomBuilder;
use serde_json::{Value, json};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::{bridge_state_event_from_content, raw_state_event};
use crate::room::settings::RoomSettings;

fn raw_sync_state(value: Value) -> Raw<AnySyncStateEvent> {
    serde_json::from_value(value).expect("valid raw sync state event")
}

fn raw_stripped_state(value: Value) -> Raw<AnyStrippedStateEvent> {
    serde_json::from_value(value).expect("valid raw stripped state event")
}

async fn joined_room_settings(
    local_state_events: impl IntoIterator<Item = Raw<AnySyncStateEvent>>,
) -> (MatrixMockServer, RoomSettings) {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!bridge:example.org");
    let mut room_builder = JoinedRoomBuilder::new(room_id);
    for event in local_state_events {
        room_builder = room_builder.add_state_event(event);
    }
    server.sync_room(&client, room_builder).await;
    let room = client
        .get_room(room_id)
        .expect("mock sync should create the joined room");

    (
        server,
        RoomSettings::from_matrix_room("client-a".to_owned(), room),
    )
}

#[test]
fn bridge_state_event_reads_msc_bridge_content() {
    let content = json!({
        "bridgebot": "@bridge:example.org",
        "creator": "@creator:example.org",
        "protocol": {
            "id": "discord",
            "displayname": "Discord",
            "avatar_url": "mxc://example.org/protocol",
            "external_url": "https://discord.com"
        },
        "network": {
            "id": "guild",
            "displayname": "Guild"
        },
        "channel": {
            "id": "general",
            "displayname": "#general",
            "external_url": "https://discord.com/channels/guild/general"
        }
    });
    let content = content.as_object().expect("bridge content");

    let event = bridge_state_event_from_content(
        "m.bridge",
        "@bridge:example.org",
        Some("@sender:example.org"),
        content,
    );

    assert_eq!(event.bridgebot.as_deref(), Some("@bridge:example.org"));
    assert_eq!(event.creator.as_deref(), Some("@creator:example.org"));
    assert_eq!(
        event.protocol.as_ref().map(|part| part.id.as_str()),
        Some("discord")
    );
    assert_eq!(
        event
            .protocol
            .as_ref()
            .and_then(|part| part.display_name.as_deref()),
        Some("Discord")
    );
    assert_eq!(
        event.network.as_ref().map(|part| part.id.as_str()),
        Some("guild")
    );
    assert_eq!(
        event.channel.as_ref().map(|part| part.id.as_str()),
        Some("general")
    );
}

#[test]
fn bridge_state_event_falls_back_to_sender_for_missing_bridgebot() {
    let content = json!({
        "protocol": "irc",
        "channel": "matrix"
    });
    let content = content.as_object().expect("bridge content");

    let event = bridge_state_event_from_content(
        "uk.half-shot.bridge",
        "",
        Some("@sender:example.org"),
        content,
    );

    assert_eq!(event.bridgebot.as_deref(), Some("@sender:example.org"));
    assert_eq!(
        event.protocol.as_ref().map(|part| part.id.as_str()),
        Some("irc")
    );
    assert_eq!(
        event.channel.as_ref().map(|part| part.id.as_str()),
        Some("matrix")
    );
}

#[test]
fn raw_state_event_reads_sync_and_stripped_content() {
    let sync = raw_state_event(
        "m.bridge",
        RawAnySyncOrStrippedState::Sync(raw_sync_state(json!({
            "content": {"protocol": "sync"},
            "event_id": "$sync",
            "origin_server_ts": 1,
            "sender": "@sync:example.org",
            "state_key": "sync-key",
            "type": "m.bridge"
        }))),
    )
    .expect("sync bridge state should parse");
    let stripped = raw_state_event(
        "uk.half-shot.bridge",
        RawAnySyncOrStrippedState::Stripped(raw_stripped_state(json!({
            "content": {"protocol": "stripped"},
            "sender": "@stripped:example.org",
            "state_key": "stripped-key",
            "type": "uk.half-shot.bridge"
        }))),
    )
    .expect("stripped bridge state should parse");

    assert_eq!(sync.event_type, "m.bridge");
    assert_eq!(sync.state_key, "sync-key");
    assert_eq!(sync.sender.as_deref(), Some("@sync:example.org"));
    assert_eq!(
        sync.content.get("protocol").and_then(Value::as_str),
        Some("sync")
    );
    assert_eq!(stripped.event_type, "uk.half-shot.bridge");
    assert_eq!(stripped.state_key, "stripped-key");
    assert_eq!(stripped.sender.as_deref(), Some("@stripped:example.org"));
    assert_eq!(
        stripped.content.get("protocol").and_then(Value::as_str),
        Some("stripped")
    );
}

#[tokio::test]
async fn bridge_state_filters_malformed_server_events_and_sorts() {
    let (server, settings) = joined_room_settings([]).await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/state$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([
            {
                "content": {"protocol": {"id": "zulu"}},
                "event_id": "$zulu",
                "origin_server_ts": 3,
                "sender": "@zulu:example.org",
                "state_key": "z-key",
                "type": "uk.half-shot.bridge"
            },
            {
                "content": {"protocol": {"id": "alpha", "displayname": "Alpha"}},
                "event_id": "$alpha-b",
                "origin_server_ts": 2,
                "sender": "@alpha:example.org",
                "state_key": "b-key",
                "type": "m.bridge"
            },
            {
                "content": {"protocol": {"id": "alpha", "displayname": "Alpha"}},
                "event_id": "$alpha-a",
                "origin_server_ts": 1,
                "sender": "@alpha:example.org",
                "state_key": "a-key",
                "type": "m.bridge"
            },
            {
                "content": {"protocol": "ignored"},
                "event_id": "$unrelated",
                "origin_server_ts": 4,
                "sender": "@ignored:example.org",
                "state_key": "ignored",
                "type": "m.room.topic"
            },
            {
                "content": {"protocol": "malformed"},
                "event_id": "$malformed",
                "origin_server_ts": 5,
                "sender": "@malformed:example.org",
                "type": "m.bridge"
            }
        ])))
        .expect(1)
        .mount(server.server())
        .await;

    let state = settings
        .bridge_state()
        .await
        .expect("server bridge state should project");
    assert_eq!(
        state
            .events
            .iter()
            .map(|event| (event.event_type.as_str(), event.state_key.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("m.bridge", "a-key"),
            ("m.bridge", "b-key"),
            ("uk.half-shot.bridge", "z-key"),
        ]
    );
}

#[tokio::test]
async fn bridge_state_falls_back_to_local_state_after_server_failure() {
    let local_event = raw_sync_state(json!({
        "content": {
            "bridgebot": "@local:example.org",
            "protocol": "local"
        },
        "event_id": "$local",
        "origin_server_ts": 1,
        "sender": "@sender:example.org",
        "state_key": "local-key",
        "type": "m.bridge",
        "unsigned": {}
    }));
    let (server, settings) = joined_room_settings([local_event]).await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/state$"))
        .respond_with(ResponseTemplate::new(500))
        .expect(1)
        .mount(server.server())
        .await;

    let state = settings
        .bridge_state()
        .await
        .expect("local bridge fallback should succeed");
    assert_eq!(state.events.len(), 1);
    assert_eq!(state.events[0].event_type, "m.bridge");
    assert_eq!(state.events[0].state_key, "local-key");
    assert_eq!(
        state.events[0].bridgebot.as_deref(),
        Some("@local:example.org")
    );
}

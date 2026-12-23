//! Native half of the Electron qualification in desktop/scripts/qualify-space-rail.cjs.
//! The normal dispatcher restores a synthetic SQLite profile; wiremock records actual SDK attempts.
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use matrix_sdk::{
    Client,
    ruma::{OwnedRoomId, RoomVersionId, UserId, events::AnySyncStateEvent, serde::Raw},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_test::{JoinedRoomBuilder, LeftRoomBuilder, event_factory::EventFactory};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use wiremock::{
    Mock, Request, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::super::test_state;
use crate::{dispatcher::dispatch, event_bridge};

const SPACES: [&str; 5] = ["Atlas", "Beacon", "Studio", "Shared", "Solo"];
const ACCOUNT: &str = "rail@localhost";
const SECOND: &str = "second@localhost";
// MatrixMockServer's authenticated timeline and key endpoints expect this test token.
const TEST_TOKEN: &str = "1234";

fn room_id(name: &str) -> OwnedRoomId {
    format!("!{}:localhost", name.to_lowercase().replace(' ', "-"))
        .parse()
        .expect("fixture room ID")
}

fn children(name: &str) -> &'static [&'static str] {
    match name {
        "Atlas" => &["Studio", "Shared", "Archive"],
        "Beacon" => &["Shared", "Studio"],
        "Studio" => &["Workshop"],
        _ => &[],
    }
}

fn child_event(child: &str, position: usize) -> Value {
    json!({
        "type": "m.space.child", "state_key": room_id(child), "sender": "@rail:localhost",
        "origin_server_ts": 10 + position, "content": { "via": ["localhost"], "order": position.to_string() }
    })
}

fn summary(name: &str) -> Value {
    let mut room = json!({
        "room_id": room_id(name), "name": name, "join_rule": "public", "world_readable": true,
        "num_joined_members": 2, "guest_can_join": false,
        "children_state": children(name).iter().enumerate().map(|(i, child)| child_event(child, i)).collect::<Vec<_>>()
    });
    if SPACES.contains(&name) {
        room["room_type"] = json!("m.space");
    }
    room
}

#[derive(Default)]
struct Hierarchy {
    attempts: Vec<Value>,
    failures_left: usize,
    status: u16,
}

impl Hierarchy {
    fn respond(&mut self, request: &Request) -> ResponseTemplate {
        let path = request.url.path().to_lowercase();
        let Some(name) = SPACES
            .into_iter()
            .chain(["Second workspace"])
            .find(|name| path.contains(&name.to_lowercase().replace(' ', "-")))
        else {
            return ResponseTemplate::new(404);
        };
        let second = request
            .url
            .query_pairs()
            .any(|(key, value)| key == "from" && value == "next");
        assert!(
            request
                .url
                .query_pairs()
                .any(|(key, value)| key == "max_depth" && value == "1")
        );
        let status = if self.failures_left > 0 {
            self.failures_left -= 1;
            self.status
        } else {
            200
        };
        self.attempts
            .push(json!([name, if second { 2 } else { 1 }, status]));
        match status {
            429 => ResponseTemplate::new(429)
                .insert_header("Retry-After", "1")
                .set_body_json(
                    json!({"errcode": "M_LIMIT_EXCEEDED", "error": "Fixture rate limit"}),
                ),
            200 => {
                let mut rooms = Vec::new();
                let mut body = json!({});
                if second {
                    rooms.push(summary("Archive"));
                } else {
                    rooms.push(summary(name));
                    rooms.extend(
                        children(name)
                            .iter()
                            .filter(|s| **s != "Archive")
                            .map(|s| summary(s)),
                    );
                    if name == "Atlas" {
                        body["next_batch"] = json!("next");
                    }
                }
                body["rooms"] = json!(rooms);
                ResponseTemplate::new(200).set_body_json(body)
            }
            _ => ResponseTemplate::new(status)
                .set_body_json(json!({"errcode":"M_UNKNOWN","error":"Fixture outage"})),
        }
    }
}

async fn sync_room(server: &MatrixMockServer, client: &Client, name: &str, links: &[&str]) {
    let id = room_id(name);
    let user = client.user_id().expect("authenticated fixture");
    let events = EventFactory::new().sender(user).room(&id);
    let create = events.create(user, RoomVersionId::V10);
    let is_space = SPACES.contains(&name) || name == "Second workspace";
    let create = if is_space {
        create.with_space_type()
    } else {
        create
    };
    let mut room = JoinedRoomBuilder::new(&id)
        .add_state_event(create)
        .add_state_event(events.room_name(name));
    for (order, child) in links.iter().enumerate() {
        let mut event = child_event(child, order);
        event["event_id"] = json!(format!("${name}-{child}-{order}"));
        let raw: Raw<AnySyncStateEvent> = serde_json::from_value(event).expect("fixture child");
        room = room.add_state_event(raw);
    }
    server.sync_room(client, room).await;
}

async fn seed_account(
    directory: &Path,
    server: &MatrixMockServer,
    account: &str,
    scenario: &str,
) -> anyhow::Result<Value> {
    let cold = account == ACCOUNT && scenario == "cold";
    let user = UserId::parse(format!("@{}", account.replace('@', ":")))?;
    server
        .mock_get_profile(&user)
        .ok_with_fields(vec![])
        .mount()
        .await;
    let client = server
        .client_builder()
        .on_builder(|builder| builder.sqlite_store(directory.join(account), None))
        .logged_in_with_token(TEST_TOKEN.into(), user.clone(), "RAIL".into())
        .build()
        .await;
    let names: &[&str] = if account == SECOND {
        &["Second workspace"]
    } else {
        &SPACES
    };
    for name in names {
        sync_room(
            server,
            &client,
            name,
            if cold { &[] } else { children(name) },
        )
        .await;
    }
    sync_room(server, &client, "Conversation", &[]).await;
    if account == ACCOUNT && scenario == "badges" {
        sync_room(server, &client, "Workshop", &[]).await;
    }
    if cold {
        // Reopen the SQLite profile with the same coverage flag written by sliding sync.
        let mut partial = matrix_sdk::StateChanges::default();
        for room in client.joined_space_rooms() {
            let mut info = room.clone_info();
            info.mark_state_partially_synced();
            partial.add_room(info);
        }
        client.state_store().save_changes(&partial).await?;
    }
    client.pause().await?;
    Ok(json!({
        "client_id": account, "homeserver_url": tungstn_core::testing::loopback_fixture::endpoint(*server.server().address(), false),
        "user_id": user, "device_id": "RAIL", "access_token": TEST_TOKEN, "refresh_token": null
    }))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "interactive sidecar for the isolated Electron space rail qualification"]
async fn electron_space_rail_fixture() -> anyhow::Result<()> {
    let (state, directory) = test_state("space-rail");
    let server = MatrixMockServer::new().await;
    server
        .mock_versions()
        .with_feature("org.matrix.simplified_msc3575", true)
        .ok()
        .mount()
        .await;
    server.mock_upload_keys().ok().mount().await;
    server.mock_query_keys().ok().mount().await;
    server
        .mock_room_messages()
        .ok(Default::default())
        .mount()
        .await;
    let scenario = std::env::var("TUNGSTN_RAIL_SCENARIO").unwrap_or_default();
    let mut accounts = [
        seed_account(&directory, &server, ACCOUNT, &scenario).await?,
        seed_account(&directory, &server, SECOND, &scenario).await?,
    ];
    if scenario == "disconnected" {
        // No listener survives at this loopback address when the renderer restores the profile.
        let endpoint = std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?;
        for account in &mut accounts {
            account["homeserver_url"] = json!(tungstn_core::testing::loopback_fixture::endpoint(
                endpoint, false
            ));
        }
    }
    let offline = scenario == "offline";
    Mock::given(method("POST"))
        .and(path_regex(r"/sync$"))
        .respond_with(move |r: &Request| {
            if offline {
                return ResponseTemplate::new(503);
            }
            let request: Value = r.body_json().expect("sliding sync request");
            let pos = r
                .url
                .query_pairs()
                .find(|(k, _)| k == "pos")
                .and_then(|(_, v)| v.parse::<u64>().ok())
                .unwrap_or_default()
                + 1;
            ResponseTemplate::new(200)
                .set_body_json(json!({"pos":pos.to_string(), "txn_id":request["txn_id"]}))
                .set_delay(std::time::Duration::from_millis(250))
        })
        .mount(&server)
        .await;
    std::fs::write(
        directory.join("sessions.json"),
        serde_json::to_vec(&accounts)?,
    )?;
    let hierarchy = Arc::new(Mutex::new(Hierarchy::default()));
    let wire = hierarchy.clone();
    Mock::given(method("GET"))
        .and(path_regex(r"/hierarchy$"))
        .respond_with(move |r: &Request| wire.lock().expect("fixture hierarchy").respond(r))
        .mount(&server)
        .await;

    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(128);
    let events = event_bridge::start(state.clone(), tx.clone());
    let writer = tokio::spawn(async move {
        let mut output = tokio::io::stdout();
        while let Some(line) = rx.recv().await {
            output
                .write_all(format!("RAIL {line}\n").as_bytes())
                .await?;
            output.flush().await?;
        }
        Ok::<_, std::io::Error>(())
    });
    tx.send(json!({"ready": true}).to_string()).await?;
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    let mut requests = tokio::task::JoinSet::new();
    while let Some(line) = input.next_line().await? {
        let request: crate::Request = serde_json::from_str(&line)?;
        let value = match request.command.as_str() {
            "fixture_wire" => json!(hierarchy.lock().expect("fixture hierarchy").attempts),
            "fixture_fault" => {
                let mut wire = hierarchy.lock().expect("fixture hierarchy");
                wire.status = serde_json::from_value(request.args["status"].clone())?;
                wire.failures_left = serde_json::from_value(request.args["count"].clone())?;
                Value::Null
            }
            "fixture_sync" => {
                let session = state
                    .app
                    .clients()
                    .get_client(ACCOUNT)
                    .expect("restored account");
                match request.args.as_str() {
                    Some("message") => {
                        let workshop = room_id("Workshop");
                        let events = EventFactory::new()
                            .sender(matrix_sdk::ruma::user_id!("@member:localhost"))
                            .room(&workshop);
                        server
                            .sync_room(
                                &session.client,
                                JoinedRoomBuilder::new(&workshop)
                                    .add_timeline_event(events.text_msg("Workshop update"))
                                    .set_unread_notifications_count(
                                        json!({"notification_count": 1, "highlight_count": 1}),
                                    ),
                            )
                            .await;
                    }
                    Some("leave") => {
                        server
                            .sync_room(&session.client, LeftRoomBuilder::new(room_id("Studio")))
                            .await;
                    }
                    Some("unlink") => {
                        let mut raw = child_event("Studio", 7);
                        raw["content"] = json!({});
                        raw["event_id"] = json!("$confirmed-unlink");
                        let change: Raw<AnySyncStateEvent> = serde_json::from_value(raw)?;
                        server
                            .sync_room(
                                &session.client,
                                JoinedRoomBuilder::new(room_id("Beacon")).add_state_event(change),
                            )
                            .await;
                    }
                    Some("reorder") => {
                        sync_room(
                            &server,
                            &session.client,
                            "Atlas",
                            &["Shared", "Studio", "Archive"],
                        )
                        .await
                    }
                    _ => {
                        for name in SPACES {
                            sync_room(&server, &session.client, name, children(name)).await;
                        }
                    }
                }
                Value::Null
            }
            "fixture_resync" => {
                state
                    .app
                    .events()
                    .emit(tungstn_core::event_bus::AppEvent::ResyncNeeded { missed_events: 2 });
                Value::Null
            }
            _ => {
                let state = state.clone();
                let tx = tx.clone();
                requests.spawn(async move {
                    let mut reply = json!({"id": request.id});
                    match dispatch(&state, &request.command, request.args).await {
                        Ok(value) => reply["ok"] = value,
                        Err(error) => reply["err"] = json!(error),
                    }
                    tx.send(reply.to_string()).await
                });
                continue;
            }
        };
        tx.send(json!({"id": request.id, "ok": value}).to_string())
            .await?;
    }
    requests.shutdown().await;
    events.abort();
    drop(tx);
    writer.await??;
    drop(state);
    std::fs::remove_dir_all(directory)?;
    Ok(())
}

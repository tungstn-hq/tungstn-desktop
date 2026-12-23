use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
use serde_json::{Value, json};
use tungstn_core::room::RoomHandle;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

const TYPING_PATH: &str = r"^/_matrix/client/v3/rooms/.*/typing/.*$";
const READ_MARKERS_PATH: &str = r"^/_matrix/client/v3/rooms/.*/read_markers$";

async fn joined_room_handle() -> (MatrixMockServer, RoomHandle) {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room = server
        .sync_joined_room(&client, room_id!("!timeline-signals:example.org"))
        .await;

    (server, RoomHandle::from_matrix_room("client-a", room))
}

fn relevant_bodies(server_requests: &[wiremock::Request], path_fragment: &str) -> Vec<Value> {
    server_requests
        .iter()
        .filter(|request| request.url.path().contains(path_fragment))
        .map(|request| request.body_json().expect("request body is JSON"))
        .collect()
}

#[tokio::test]
async fn focused_timeline_preserves_typing_requests() {
    let (server, handle) = joined_room_handle().await;
    Mock::given(method("PUT"))
        .and(path_regex(TYPING_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(2)
        .mount(&server)
        .await;

    handle
        .timeline()
        .send_typing_notice(true)
        .await
        .expect("focused typing notice succeeds");
    handle
        .timeline()
        .send_typing_notice(false)
        .await
        .expect("focused typing notice succeeds");

    let requests = server
        .received_requests()
        .await
        .expect("mock server records requests");
    let bodies = relevant_bodies(&requests, "/typing/");

    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0]["typing"], json!(true));
    assert_eq!(bodies[0]["timeout"], json!(4000));
    assert_eq!(bodies[1], json!({ "typing": false }));
}

#[tokio::test]
async fn focused_timeline_preserves_fully_read_marker_request_body() {
    let (server, handle) = joined_room_handle().await;
    Mock::given(method("POST"))
        .and(path_regex(READ_MARKERS_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    handle
        .timeline()
        .send_fully_read_marker("$focused-fully-read:example.org")
        .await
        .expect("focused fully-read marker succeeds");

    let requests = server
        .received_requests()
        .await
        .expect("mock server records requests");
    assert_eq!(
        relevant_bodies(&requests, "/read_markers"),
        vec![json!({ "m.fully_read": "$focused-fully-read:example.org" })]
    );
}

#[tokio::test]
async fn invalid_receipt_event_ids_fail_before_sending_requests() {
    let (server, handle) = joined_room_handle().await;

    handle
        .timeline()
        .send_fully_read_marker("also-invalid")
        .await
        .expect_err("focused fully-read marker rejects invalid event id");

    let requests = server
        .received_requests()
        .await
        .expect("mock server records requests");
    assert!(
        relevant_bodies(&requests, "/read_markers").is_empty(),
        "invalid event ids must fail before any receipt request"
    );
}

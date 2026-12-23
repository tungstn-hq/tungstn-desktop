use matrix_sdk::{ruma::room_id, test_utils::mocks::MatrixMockServer};
use serde_json::{Value, json};
use tungstn_core::{error::CoreError, room::RoomHandle};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{body_json, method, path_regex},
};

const STATE_EVENT_PATH: &str = r"^/_matrix/client/v3/rooms/.*/state/m\.room\.(name|topic)/$";

async fn joined_room_handle() -> (MatrixMockServer, RoomHandle) {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room = server
        .sync_joined_room(&client, room_id!("!name-topic:example.org"))
        .await;

    (server, RoomHandle::from_matrix_room("client-a", room))
}

fn topic_body(topic: &str) -> Value {
    json!({
        "m.topic": {
            "m.text": [{ "body": topic }],
        },
        "topic": topic,
    })
}

#[tokio::test]
async fn focused_settings_preserve_name_topic_request_contracts() {
    const NORMAL_NAME: &str = "Tungstn Core";
    const WHITESPACE_NAME: &str = " \t ";
    const NORMAL_TOPIC: &str = "Refactor without changing behavior";
    const WHITESPACE_TOPIC: &str = " \n\t ";

    let (server, handle) = joined_room_handle().await;
    Mock::given(method("PUT"))
        .and(path_regex(STATE_EVENT_PATH))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$settings-state" })),
        )
        .expect(6)
        .mount(&server)
        .await;

    handle
        .settings()
        .set_name(NORMAL_NAME)
        .await
        .expect("normal name update succeeds");
    handle
        .settings()
        .set_name("")
        .await
        .expect("focused blank name update succeeds");
    handle
        .settings()
        .set_name(WHITESPACE_NAME)
        .await
        .expect("whitespace name update succeeds");

    handle
        .settings()
        .set_topic(NORMAL_TOPIC)
        .await
        .expect("focused topic update succeeds");
    handle
        .settings()
        .set_topic("")
        .await
        .expect("blank topic update succeeds");
    handle
        .settings()
        .set_topic(WHITESPACE_TOPIC)
        .await
        .expect("focused whitespace topic update succeeds");

    let requests = server
        .received_requests()
        .await
        .expect("mock server records requests");
    let state_requests = requests
        .iter()
        .filter(|request| request.method.as_str() == "PUT")
        .filter_map(|request| {
            let (_, state_path) = request.url.path().rsplit_once("/state/")?;
            let body: Value = request.body_json().expect("state request body is JSON");
            Some((state_path.to_owned(), body))
        })
        .collect::<Vec<_>>();

    assert_eq!(
        state_requests,
        vec![
            ("m.room.name/".to_owned(), json!({ "name": NORMAL_NAME })),
            ("m.room.name/".to_owned(), json!({ "name": "" })),
            (
                "m.room.name/".to_owned(),
                json!({ "name": WHITESPACE_NAME }),
            ),
            ("m.room.topic/".to_owned(), topic_body(NORMAL_TOPIC),),
            ("m.room.topic/".to_owned(), topic_body("")),
            ("m.room.topic/".to_owned(), topic_body(WHITESPACE_TOPIC),),
        ]
    );
}

#[tokio::test]
async fn focused_settings_propagate_forbidden_matrix_api_metadata() {
    const REJECTED_TOPIC: &str = "Locked by room policy";
    const ERROR_MESSAGE: &str = "Room settings are locked";

    let (server, handle) = joined_room_handle().await;
    Mock::given(method("PUT"))
        .and(path_regex(
            r"^/_matrix/client/v3/rooms/.*/state/m\.room\.topic/$",
        ))
        .and(body_json(topic_body(REJECTED_TOPIC)))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "errcode": "M_FORBIDDEN",
            "error": ERROR_MESSAGE,
        })))
        .expect(1)
        .mount(&server)
        .await;

    let error = handle
        .settings()
        .set_topic(REJECTED_TOPIC)
        .await
        .expect_err("forbidden state update must fail");

    assert!(
        matches!(error, CoreError::MatrixApi { .. }),
        "Matrix API failures retain their CoreError classification"
    );
    let CoreError::MatrixApi { kind, code, msg } = &error else {
        unreachable!("classification asserted above");
    };
    assert_eq!(kind, "M_FORBIDDEN");
    assert_eq!(code.as_deref(), Some("403"));
    assert_eq!(msg, ERROR_MESSAGE);
    assert_eq!(
        error.to_string(),
        "matrix API error (M_FORBIDDEN): Room settings are locked"
    );
}

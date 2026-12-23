use base64::{Engine as _, engine::general_purpose};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tungstn_core::error::CoreError;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::support::{EmoticonPackFixture, ROOM_STATE_PATH};

pub(super) const META_EVENT_TYPE: &str = "com.tungstn.emoji.meta";
pub(super) const REPAIR_EVENT_TYPE: &str = "com.tungstn.emoji.repair";
pub(super) const REPAIR_REQUEST_EVENT_TYPE: &str = "com.tungstn.emoji.repair_request";
pub(super) const UPLOADED_MXC: &str = "mxc://example.org/pack-avatar";

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Mutation {
    Upload { mime_type: String, body: Vec<u8> },
    State { path: String, body: Value },
}

pub(super) async fn mock_room_state(fixture: &EmoticonPackFixture, events: Vec<Value>) {
    Mock::given(method("GET"))
        .and(path_regex(ROOM_STATE_PATH))
        .respond_with(ResponseTemplate::new(200).set_body_json(events))
        .mount(&fixture.server)
        .await;
}

pub(super) async fn mock_all_state_writes(fixture: &EmoticonPackFixture, expected: u64) {
    Mock::given(method("PUT"))
        .and(path_regex(r"^/_matrix/client/v3/rooms/.*/state/.*$"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$item-state" })),
        )
        .expect(expected)
        .mount(&fixture.server)
        .await;
}

pub(super) async fn mutation_trace(fixture: &EmoticonPackFixture) -> Vec<Mutation> {
    fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests")
        .into_iter()
        .filter_map(|request| {
            let mime_type = request
                .headers
                .get("content-type")
                .and_then(|value| value.to_str().ok());
            if request.method.as_str() == "POST"
                && mime_type.is_some_and(|value| value.starts_with("image/"))
            {
                return Some(Mutation::Upload {
                    mime_type: mime_type.expect("checked image content type").to_string(),
                    body: request.body,
                });
            }

            if request.method.as_str() != "PUT" {
                return None;
            }
            let marker = "/state/";
            let path = request.url.path();
            let index = path.find(marker)?;
            Some(Mutation::State {
                path: path[index + marker.len()..].to_string(),
                body: request
                    .body_json()
                    .expect("room state request body is JSON"),
            })
        })
        .collect()
}

pub(super) fn normalize_generated_sidecar(trace: &mut [Mutation], expected_uploader: &str) {
    let emoji_id = trace
        .iter()
        .find_map(|mutation| match mutation {
            Mutation::State { path, body } if path.starts_with(META_EVENT_TYPE) => {
                body.get("emoji_id").and_then(Value::as_str)
            }
            Mutation::Upload { .. } | Mutation::State { .. } => None,
        })
        .expect("a generated metadata write should contain its emoji ID")
        .to_string();
    let suffix = emoji_id
        .strip_prefix("te_")
        .expect("generated emoji ID should use the te_ prefix");
    assert_eq!(suffix.len(), 32, "generated emoji ID UUID width");
    assert!(
        suffix
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "generated emoji ID should contain lowercase hexadecimal UUID digits"
    );

    for mutation in trace {
        let Mutation::State { path, body } = mutation else {
            continue;
        };
        if path.contains(&emoji_id) {
            *path = path.replace(&emoji_id, "<emoji-id>");
        }
        let Some(content) = body.as_object_mut() else {
            continue;
        };
        if let Some(written_id) = content.get_mut("emoji_id") {
            assert_eq!(written_id.as_str(), Some(emoji_id.as_str()));
            *written_id = Value::String("<emoji-id>".to_string());
        }
        if let Some(uploaded_at) = content.get_mut("uploaded_at") {
            assert!(
                uploaded_at.is_i64(),
                "repair upload time should be an integer"
            );
            *uploaded_at = json!(0);
        }
        if let Some(uploaded_by) = content.get_mut("uploaded_by") {
            assert_eq!(uploaded_by.as_str(), Some(expected_uploader));
            *uploaded_by = Value::String("<own-user-id>".to_string());
        }
    }
}

pub(super) fn sha256(data: &[u8]) -> String {
    format!(
        "base64:{}",
        general_purpose::STANDARD.encode(Sha256::digest(data))
    )
}

pub(super) fn assert_matrix_error(error: CoreError, expected_message: &str) {
    let display = error.to_string();
    let CoreError::MatrixApi { kind, code, msg } = error else {
        panic!("the item API should retain Matrix API classification");
    };
    assert_eq!(kind, "M_FORBIDDEN", "Matrix error kind");
    assert_eq!(code.as_deref(), Some("403"), "HTTP status");
    assert_eq!(msg, expected_message, "Matrix error message");
    assert_eq!(
        display,
        format!("matrix API error (M_FORBIDDEN): {expected_message}"),
        "displayed Matrix error"
    );
}

pub(super) fn matrix_error(message: &str) -> ResponseTemplate {
    ResponseTemplate::new(403).set_body_json(json!({
        "errcode": "M_FORBIDDEN",
        "error": message,
    }))
}

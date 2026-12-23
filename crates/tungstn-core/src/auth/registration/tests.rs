use std::sync::Arc;

use matrix_sdk::{ruma::api::MatrixVersion, test_utils::mocks::MatrixMockServer};
use serde_json::{Value, json};
use wiremock::{
    Mock, Request as WireRequest, ResponseTemplate,
    matchers::{method, path},
};

use super::*;
use crate::auth::test_support::{
    AuthenticationTestContext, RecordingAuthenticationClientFactory, accepted_local_url,
};

const TOKEN: &str = "m.login.registration_token";
const DUMMY: &str = "m.login.dummy";
const ENDPOINT: &str = "/_matrix/client/v3/register";

async fn fixture() -> Result<(MatrixMockServer, AuthenticationTestContext, String)> {
    let server = MatrixMockServer::new().await;
    let url = accepted_local_url(&server);
    let client = Client::builder()
        .homeserver_url(&url)
        .server_versions([MatrixVersion::V1_11])
        .build()
        .await?;
    let factory =
        RecordingAuthenticationClientFactory::returning_in_order([Ok(client.clone()), Ok(client)]);
    Ok((
        server,
        AuthenticationTestContext::with_factory(Arc::new(factory))?,
        url,
    ))
}

fn challenge(stages: &[&str], completed: &[&str]) -> ResponseTemplate {
    ResponseTemplate::new(401).set_body_json(json!({
        "flows": [{"stages": ["m.login.email.identity", TOKEN]}, {"stages": stages}],
        "session": "signup", "completed": completed
    }))
}

#[tokio::test]
async fn token_registration_discovers_and_completes_whole_advertised_flows() -> Result<()> {
    for stages in [vec![TOKEN], vec![TOKEN, DUMMY], vec![DUMMY, TOKEN]] {
        let (server, context, url) = fixture().await?;
        let count = stages.len() as u64 + 2;
        Mock::given(method("POST"))
            .and(path(ENDPOINT))
            .respond_with(move |wire: &WireRequest| {
                let body: Value = wire.body_json().expect("registration JSON");
                assert_eq!(body["inhibit_login"], true);
                if body.get("username").is_none() {
                    assert_eq!(body, json!({"inhibit_login": true}));
                    return challenge(&stages, &[]);
                }
                assert_eq!(body["username"], "tester");
                assert_eq!(body["password"], "test-password");
                let Some(auth) = body.get("auth") else {
                    return challenge(&stages, &[]);
                };
                assert_eq!(auth["session"], "signup");
                let stage = auth["type"].as_str().expect("UIA stage name");
                if stage == TOKEN {
                    assert_eq!(auth["token"], "test-token");
                } else {
                    assert!(auth.get("token").is_none());
                }
                let index = stages
                    .iter()
                    .position(|value| *value == stage)
                    .expect("advertised stage");
                if index + 1 == stages.len() {
                    ResponseTemplate::new(200)
                        .set_body_json(json!({"user_id":"@tester:identity.example"}))
                } else {
                    challenge(&stages, &stages[..=index])
                }
            })
            .expect(count)
            .mount(server.server())
            .await;
        assert!(context.manager.probe_token_registration(&url).await?);
        let result = context
            .manager
            .register_with_token(&url, "tester", "test-password", "test-token", None)
            .await?;
        assert!(
            matches!(result, Outcome::Created { user_id } if user_id == "@tester:identity.example")
        );
    }
    Ok(())
}

#[tokio::test]
async fn token_registration_ignores_incomplete_or_unsupported_offers() -> Result<()> {
    for response in [
        challenge(&[TOKEN, "m.login.terms"], &[]),
        ResponseTemplate::new(401)
            .set_body_json(json!({"flows":[{"stages":[DUMMY]}],"session":"signup"})),
        ResponseTemplate::new(403)
            .set_body_json(json!({"errcode":"M_FORBIDDEN","error":"Registration disabled"})),
    ] {
        let (server, context, url) = fixture().await?;
        Mock::given(method("POST"))
            .and(path(ENDPOINT))
            .respond_with(response)
            .expect(2)
            .mount(server.server())
            .await;
        assert!(!context.manager.probe_token_registration(&url).await?);
        let result = context
            .manager
            .register_with_token(&url, "tester", "test-password", "test-token", None)
            .await?;
        assert!(matches!(
            result,
            Outcome::Failed {
                reason: Failure::Unsupported,
                ..
            }
        ));
        for request in server
            .server()
            .received_requests()
            .await
            .expect("recorded requests")
        {
            assert!(request.body_json::<Value>()?.get("auth").is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn token_registration_rejects_bad_tokens_without_repeating_the_stage() -> Result<()> {
    let (server, context, url) = fixture().await?;
    Mock::given(method("POST"))
        .and(path(ENDPOINT))
        .respond_with(|wire: &WireRequest| {
            let body: Value = wire.body_json().expect("registration JSON");
            if body.get("auth").is_none() {
                return challenge(&[TOKEN], &[]);
            }
            ResponseTemplate::new(401).set_body_json(json!({
                "flows":[{"stages":[TOKEN]}], "session":"signup", "errcode":"M_UNAUTHORIZED", "error":"invalid test-token"
            }))
        })
        .expect(2)
        .mount(server.server())
        .await;
    let result = context
        .manager
        .register_with_token(&url, "tester", "test-password", "test-token", None)
        .await?;
    assert!(
        matches!(result, Outcome::Failed { reason: Failure::TokenRejected, session: Some(ref id) } if id == "signup")
    );
    assert!(!serde_json::to_string(&result)?.contains("test-token"));
    Ok(())
}

#[tokio::test]
async fn token_registration_resumes_an_interrupted_dummy_without_resending_the_token() -> Result<()>
{
    let (server, context, url) = fixture().await?;
    let first_dummy = std::sync::atomic::AtomicBool::new(true);
    Mock::given(method("POST"))
        .and(path(ENDPOINT))
        .respond_with(move |wire: &WireRequest| {
            let body: Value = wire.body_json().expect("registration JSON");
            if body.get("auth").is_none() {
                return challenge(&[TOKEN, DUMMY], &[]);
            }
            let auth = &body["auth"];
            assert_eq!(auth["session"], "signup");
            if auth["type"] == DUMMY {
                if first_dummy.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    return ResponseTemplate::new(503)
                        .set_body_json(json!({"errcode":"M_UNKNOWN","error":"unavailable"}));
                }
                return ResponseTemplate::new(200)
                    .set_body_json(json!({"user_id":"@tester:example.org"}));
            }
            challenge(&[TOKEN, DUMMY], &[TOKEN])
        })
        .expect(5)
        .mount(server.server())
        .await;
    let result = context
        .manager
        .register_with_token(&url, "tester", "test-password", "test-token", None)
        .await?;
    let Outcome::Failed {
        reason: Failure::Other,
        session: Some(id),
    } = result
    else {
        panic!("expected resumable failure");
    };
    let result = context
        .manager
        .register_with_token(&url, "tester", "test-password", "test-token", Some(id))
        .await?;
    assert!(matches!(result, Outcome::Created { .. }));
    let requests = server
        .server()
        .received_requests()
        .await
        .expect("recorded requests");
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.body_json::<Value>().expect("registration JSON")["auth"]["type"] == TOKEN)
            .count(),
        1
    );
    Ok(())
}

#[tokio::test]
async fn token_registration_accepts_a_single_stage_without_a_session_id() -> Result<()> {
    let (server, context, url) = fixture().await?;
    Mock::given(method("POST"))
        .and(path(ENDPOINT))
        .respond_with(|wire: &WireRequest| {
            let body: Value = wire.body_json().expect("registration JSON");
            if body["auth"]["token"] == "test-token" {
                assert!(body["auth"].get("session").is_none());
                return ResponseTemplate::new(200)
                    .set_body_json(json!({"user_id":"@tester:example.org"}));
            }
            ResponseTemplate::new(401).set_body_json(json!({"flows":[{"stages":[TOKEN]}]}))
        })
        .expect(3)
        .mount(server.server())
        .await;
    assert!(context.manager.probe_token_registration(&url).await?);
    let result = context
        .manager
        .register_with_token(&url, "tester", "test-password", "test-token", None)
        .await?;
    assert!(matches!(result, Outcome::Created { .. }));
    Ok(())
}

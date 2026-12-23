use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tungstn_ipc_types::{HomeserverInfo, LoginResult, PasswordResetEmailResult, SsoFlow};
use tungstn_ipc_types::{LogoutLocalCleanup, LogoutOutcome, LogoutServerRevocation};

fn assert_round_trip<T>(value: T, expected: Value)
where
    T: Serialize + DeserializeOwned,
{
    assert_eq!(
        serde_json::to_value(&value).expect("auth response should serialize"),
        expected
    );

    let deserialized =
        serde_json::from_value::<T>(expected.clone()).expect("auth response should deserialize");
    assert_eq!(
        serde_json::to_value(deserialized).expect("auth response should reserialize"),
        expected
    );
}

#[test]
fn homeserver_probe_response_preserves_wire_contract() {
    let response = HomeserverInfo {
        url: "https://matrix.example.org/".to_owned(),
        server_name: Some("example.org".to_owned()),
        login_hint: Some("@alice:example.org".to_owned()),
        supports_password_login: true,
        supports_sso: true,
        sso_oauth_aware_preferred: false,
        sso_flows: vec![
            SsoFlow {
                id: "oidc".to_owned(),
                name: "Example SSO".to_owned(),
                icon_url: Some("mxc://example.org/icon".to_owned()),
            },
            SsoFlow {
                id: "passwordless".to_owned(),
                name: "Passwordless".to_owned(),
                icon_url: None,
            },
        ],
        oauth: None,
        sliding_sync_available: true,
    };

    assert_round_trip(
        response,
        json!({
            "url": "https://matrix.example.org/",
            "server_name": "example.org",
            "login_hint": "@alice:example.org",
            "supports_password_login": true,
            "supports_sso": true,
            "sso_oauth_aware_preferred": false,
            "sso_flows": [{
                "id": "oidc",
                "name": "Example SSO",
                "icon_url": "mxc://example.org/icon"
            }, {
                "id": "passwordless",
                "name": "Passwordless",
                "icon_url": null
            }],
            "oauth": null,
            "sliding_sync_available": true
        }),
    );
}

#[test]
fn login_response_variants_preserve_wire_contracts() {
    for (response, expected) in [
        (
            LoginResult::Success {
                client_id: "client".to_owned(),
            },
            json!({ "Success": { "client_id": "client" } }),
        ),
        (LoginResult::Cancelled, json!("Cancelled")),
        (
            LoginResult::AlreadyLoggedIn {
                client_id: "retained".to_owned(),
            },
            json!({ "AlreadyLoggedIn": { "client_id": "retained" } }),
        ),
        (
            LoginResult::SsoCleanupFailed {
                user_id: "@alice:example.org".to_owned(),
                device_id: "UNUSED".to_owned(),
            },
            json!({ "SsoCleanupFailed": { "user_id": "@alice:example.org", "device_id": "UNUSED" } }),
        ),
        (
            LoginResult::Error {
                message: "invalid credentials".to_owned(),
            },
            json!({ "Error": { "message": "invalid credentials" } }),
        ),
    ] {
        assert_round_trip(response, expected);
    }
}

#[test]
fn password_reset_email_response_preserves_wire_contract() {
    for (response, expected) in [
        (
            PasswordResetEmailResult {
                sid: "sid_1".to_owned(),
                submit_url: Some("https://matrix.example.org/submit".to_owned()),
            },
            json!({
                "sid": "sid_1",
                "submit_url": "https://matrix.example.org/submit"
            }),
        ),
        (
            PasswordResetEmailResult {
                sid: "sid_2".to_owned(),
                submit_url: None,
            },
            json!({ "sid": "sid_2", "submit_url": null }),
        ),
    ] {
        assert_round_trip(response, expected);
    }
}

#[test]
fn logout_response_keeps_remote_and_local_outcomes_separate_without_credentials() {
    assert_round_trip(
        LogoutOutcome {
            client_id: "alice@example.org".to_owned(),
            user_id: "@alice:example.org".to_owned(),
            device_id: "DEVICE".to_owned(),
            automatic_restore_blocked: true,
            server_revocation: LogoutServerRevocation::Unconfirmed,
            local_credentials: LogoutLocalCleanup::Complete,
            local_store: LogoutLocalCleanup::Incomplete,
        },
        json!({
            "client_id": "alice@example.org", "user_id": "@alice:example.org", "device_id": "DEVICE",
            "automatic_restore_blocked": true,
            "server_revocation": "unconfirmed", "local_credentials": "complete", "local_store": "incomplete"
        }),
    );
}

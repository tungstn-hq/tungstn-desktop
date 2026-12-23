use std::sync::Arc;

use matrix_sdk::{ruma::api::MatrixVersion, test_utils::mocks::MatrixMockServer};
use serde_json::{Value, json};
use tungstn_ipc_types::{ProfileFieldAccess, UsernameStyle, UsernameStyleState};
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{body_json, method, path},
};

use super::{
    ProfileHandle,
    media_fields::{MEMBER_CARD_BACKGROUND_KEY, PROFILE_BANNER_KEY},
    username_style::KEY,
};
use crate::client::ClientSession;
use tungstn_ipc_types::{MemberCardBackground, MemberCardBackgroundState};

const TINY_GIF: &[u8] = &[
    b'G', b'I', b'F', b'8', b'9', b'a', 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xff, 0xff, 0xff, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44,
    0x01, 0x00, 0x3b,
];

async fn setup(versions: Value, capabilities: Value) -> (MatrixMockServer, ProfileHandle) {
    let server = MatrixMockServer::new().await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(versions))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/capabilities"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"capabilities": capabilities})),
        )
        .mount(&server)
        .await;
    let client = server
        .client_builder()
        .server_versions(vec![MatrixVersion::V1_16])
        .build()
        .await;
    let handle = ProfileHandle::new(
        Arc::new(ClientSession::new("test".into(), client, None)),
        Arc::new(tokio::sync::Mutex::new(())),
    );
    (server, handle)
}

fn style() -> UsernameStyle {
    serde_json::from_value(
        json!({"version": 1, "font": "bangers", "paint": {"kind": "solid", "color": "#aabbcc"}}),
    )
    .expect("valid style")
}

#[tokio::test]
async fn explicitly_advertised_stable_backport_uses_v3_for_save_and_reset() {
    let (server, handle) = setup(
        json!({"versions": ["v1.12"], "unstable_features": {"uk.tcpip.msc4133": true, "uk.tcpip.msc4133.stable": true}}),
        json!({"uk.tcpip.msc4133.profile_fields": {"enabled": true}}),
    ).await;
    handle
        .session
        .client
        .reset_supported_versions()
        .await
        .expect("clear SDK versions cache");
    assert_eq!(
        handle
            .get_profile_field_support()
            .await
            .expect("support")
            .username_style,
        ProfileFieldAccess::Editable
    );
    let endpoint = format!(
        "/_matrix/client/v3/profile/{}/{KEY}",
        handle.session.client.user_id().expect("user")
    );
    Mock::given(method("PUT")).and(path(&endpoint))
        .and(body_json(json!({KEY: {"version": 1, "font": "bangers", "paint": {"kind": "solid", "color": "#AABBCC"}}})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({}))).expect(1).mount(&server).await;
    Mock::given(method("DELETE"))
        .and(path(&endpoint))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    handle
        .set_username_style(style())
        .await
        .expect("stable backport save");
    handle
        .clear_username_style()
        .await
        .expect("stable backport deletion");
}

#[tokio::test]
async fn profile_lookup_preserves_long_server_retry_delay() {
    let (server, handle) = setup(json!({"versions": ["v1.16"]}), json!({})).await;
    Mock::given(method("GET")).and(path("/_matrix/client/v3/profile/@remote:example.org"))
        .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "180")
            .set_body_json(json!({"errcode": "M_LIMIT_EXCEEDED", "error": "slow down", "retry_after_ms": 1000})))
        .expect(1).mount(&server).await;
    assert!(matches!(
        handle.get_user_profile("@remote:example.org").await,
        Err(crate::error::CoreError::ProfileRateLimited {
            retry_after_ms: 180000
        })
    ));
}

#[tokio::test]
async fn discovery_and_profile_reads_never_mutate() {
    let (server, handle) = setup(json!({"versions": ["v1.16"]}), json!({"m.profile_fields": {"enabled": true}, "uk.tcpip.msc4133.profile_fields": {"enabled": false}})).await;
    assert_eq!(
        handle
            .get_profile_field_support()
            .await
            .expect("support")
            .username_style,
        ProfileFieldAccess::Editable
    );
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@remote:elsewhere.org"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"displayname": "Room-independent profile", KEY: {"version": 99}}),
        ))
        .expect(1)
        .mount(&server)
        .await;
    let profile = handle
        .get_user_profile("@remote:elsewhere.org")
        .await
        .expect("profile");
    assert_eq!(
        profile.username_style_state,
        UsernameStyleState::UnsupportedVersion
    );
    assert_eq!(
        profile.display_name.as_deref(),
        Some("Room-independent profile")
    );
    assert!(
        server
            .received_requests()
            .await
            .expect("requests")
            .iter()
            .all(|request| request.method == "GET")
    );
}

#[tokio::test]
async fn save_uses_stable_route_normalizes_body_and_reset_deletes_only_this_field() {
    let (server, handle) = setup(json!({"versions": ["v1.16"]}), json!({})).await;
    let user = handle
        .session
        .client
        .user_id()
        .expect("authenticated")
        .to_string();
    let endpoint = format!("/_matrix/client/v3/profile/{user}/{KEY}");
    Mock::given(method("PUT")).and(path(&endpoint))
        .and(body_json(json!({KEY: {"version": 1, "font": "bangers", "paint": {"kind": "solid", "color": "#AABBCC"}}})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({}))).expect(1).mount(&server).await;
    assert!(
        handle
            .set_username_style(style())
            .await
            .expect("saved")
            .is_some()
    );
    Mock::given(method("DELETE"))
        .and(path(&endpoint))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(handle.clear_username_style().await.expect("deleted"), None);
    let requests = server.received_requests().await.expect("requests");
    assert!(
        requests
            .iter()
            .filter(|request| request.method != "GET")
            .all(|request| request.url.path().ends_with(KEY))
    );
}

#[tokio::test]
async fn legacy_status_and_bio_stay_available_but_styles_require_stable_support() {
    let (server, handle) = setup(
        json!({"versions": ["v1.15"], "unstable_features": {"uk.tcpip.msc4133": true}}),
        json!({}),
    )
    .await;
    let support = handle.get_profile_field_support().await.expect("discovery");
    assert_eq!(support.username_style, ProfileFieldAccess::Unsupported);
    assert_eq!(support.profile_status, ProfileFieldAccess::Editable);
    assert_eq!(support.profile_bio, ProfileFieldAccess::Editable);
    handle
        .set_username_style(style())
        .await
        .expect_err("stable style writes required");
    assert!(
        server
            .received_requests()
            .await
            .expect("requests")
            .iter()
            .all(|request| request.method == "GET")
    );
}

#[tokio::test]
async fn validation_precedes_network_and_permissions_precede_writes() {
    let (server, handle) = setup(
        json!({"versions": ["v1.19"]}),
        json!({"m.profile_fields": {"enabled": true, "allowed": ["chat.tungstn.profile_bio"]}}),
    )
    .await;
    let mut invalid = style();
    invalid.version = 2;
    handle
        .set_username_style(invalid)
        .await
        .expect_err("invalid version");
    assert!(
        server
            .received_requests()
            .await
            .expect("requests")
            .is_empty()
    );
    let support = handle.get_profile_field_support().await.expect("support");
    assert_eq!(support.username_style, ProfileFieldAccess::ReadOnly);
    assert_eq!(support.profile_bio, ProfileFieldAccess::Editable);
    handle.clear_username_style().await.expect_err("read only");
    assert!(
        server
            .received_requests()
            .await
            .expect("requests")
            .iter()
            .all(|request| request.method == "GET")
    );
}

#[tokio::test]
async fn write_errors_are_never_reported_as_success() {
    for (status, code) in [
        (403, "M_FORBIDDEN"),
        (404, "M_UNRECOGNIZED"),
        (413, "M_TOO_LARGE"),
        (429, "M_LIMIT_EXCEEDED"),
    ] {
        let (server, handle) = setup(json!({"versions": ["v1.16"]}), json!({})).await;
        Mock::given(method("PUT"))
            .respond_with(
                ResponseTemplate::new(status)
                    .set_body_json(json!({"errcode": code, "error": "rejected"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let error = handle
            .set_username_style(style())
            .await
            .expect_err("must fail");
        assert!(matches!(error, crate::error::CoreError::MatrixApi { kind, .. } if kind == code));
    }
}

#[tokio::test]
async fn banner_read_follows_priority_chain_and_rejects_non_mxc_values() {
    let (server, handle) = setup(json!({"versions": ["v1.16"]}), json!({})).await;

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@priority:example.org"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "chat.commet.profile_banner": "mxc://example.org/commet",
            "m.banner_url": "mxc://example.org/stable",
            "eu.cyrneko.msc4427.banner_url": "mxc://example.org/legacy"
        })))
        .expect(1)
        .mount(&server)
        .await;
    let first = handle
        .get_user_profile("@priority:example.org")
        .await
        .expect("priority profile");
    assert_eq!(
        first.banner_url.as_deref(),
        Some("mxc://example.org/commet")
    );

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@fallback:example.org"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "chat.commet.profile_banner": "https://evil.example/banner.png",
            "m.banner_url": "mxc://example.org/stable",
            "eu.cyrneko.msc4427.banner_url": "mxc://example.org/legacy"
        })))
        .expect(1)
        .mount(&server)
        .await;
    let second = handle
        .get_user_profile("@fallback:example.org")
        .await
        .expect("fallback profile");
    assert_eq!(
        second.banner_url.as_deref(),
        Some("mxc://example.org/stable")
    );

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@legacy:example.org"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "chat.commet.profile_banner": {"url": "mxc://example.org/wrong-object"},
            "m.banner_url": "javascript:alert(1)",
            "eu.cyrneko.msc4427.banner_url": "mxc://example.org/legacy"
        })))
        .expect(1)
        .mount(&server)
        .await;
    let third = handle
        .get_user_profile("@legacy:example.org")
        .await
        .expect("legacy profile");
    assert_eq!(
        third.banner_url.as_deref(),
        Some("mxc://example.org/legacy")
    );

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@invalid:example.org"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "chat.commet.profile_banner": "http://example.org/nope.png",
            "m.banner_url": 12345
        })))
        .expect(1)
        .mount(&server)
        .await;
    let fourth = handle
        .get_user_profile("@invalid:example.org")
        .await
        .expect("invalid banner profile");
    assert_eq!(fourth.banner_url, None);
}

#[tokio::test]
async fn banner_and_member_card_write_single_keys_and_delete_never_puts_null() {
    let (server, handle) = setup(json!({"versions": ["v1.16"]}), json!({})).await;
    let user = handle
        .session
        .client
        .user_id()
        .expect("authenticated")
        .to_string();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v1/media/config"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"m.upload.size": 1048576})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/media/v3/upload"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"content_uri": "mxc://example.org/uploaded123"})),
        )
        .expect(2)
        .mount(&server)
        .await;

    let banner_endpoint = format!("/_matrix/client/v3/profile/{user}/{PROFILE_BANNER_KEY}");
    Mock::given(method("PUT"))
        .and(path(&banner_endpoint))
        .and(body_json(json!({
            PROFILE_BANNER_KEY: "mxc://example.org/uploaded123"
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path(&banner_endpoint))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    handle
        .set_profile_banner(TINY_GIF.to_vec(), "image/gif")
        .await
        .expect("set banner");
    handle.remove_profile_banner().await.expect("remove banner");

    let card_endpoint = format!("/_matrix/client/v3/profile/{user}/{MEMBER_CARD_BACKGROUND_KEY}");
    Mock::given(method("PUT"))
        .and(path(&card_endpoint))
        .and(body_json(json!({
            MEMBER_CARD_BACKGROUND_KEY: {
                "version": 1,
                "url": "mxc://example.org/uploaded123",
                "animated": true
            }
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path(&card_endpoint))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let saved = handle
        .set_member_card_background(TINY_GIF.to_vec(), "image/gif", true)
        .await
        .expect("set member card bg");
    assert_eq!(
        saved,
        MemberCardBackground {
            version: 1,
            url: "mxc://example.org/uploaded123".to_owned(),
            animated: true,
        }
    );
    handle
        .remove_member_card_background()
        .await
        .expect("remove member card bg");

    let requests = server.received_requests().await.expect("requests");
    let put_paths: Vec<&str> = requests
        .iter()
        .filter(|request| request.method == "PUT")
        .map(|request| request.url.path())
        .collect();
    assert_eq!(
        put_paths,
        vec![banner_endpoint.as_str(), card_endpoint.as_str()]
    );
    let delete_paths: Vec<&str> = requests
        .iter()
        .filter(|request| request.method == "DELETE")
        .map(|request| request.url.path())
        .collect();
    assert_eq!(
        delete_paths,
        vec![banner_endpoint.as_str(), card_endpoint.as_str()]
    );
}

#[tokio::test]
async fn profile_field_support_gates_banner_and_member_card_keys_independently() {
    let (server, handle) = setup(
        json!({"versions": ["v1.16"]}),
        json!({
            "m.profile_fields": {
                "enabled": true,
                "allowed": [PROFILE_BANNER_KEY]
            }
        }),
    )
    .await;
    let support = handle.get_profile_field_support().await.expect("support");
    assert_eq!(support.profile_banner, ProfileFieldAccess::Editable);
    assert_eq!(support.member_card_background, ProfileFieldAccess::ReadOnly);

    handle
        .set_member_card_background(TINY_GIF.to_vec(), "image/gif", false)
        .await
        .expect_err("read-only member card background must not upload");
    handle
        .remove_member_card_background()
        .await
        .expect_err("read-only member card background must not delete");

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@card:example.org"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            MEMBER_CARD_BACKGROUND_KEY: {
                "version": 1,
                "url": "mxc://example.org/cardbg",
                "animated": false
            }
        })))
        .expect(1)
        .mount(&server)
        .await;
    let card_profile = handle
        .get_user_profile("@card:example.org")
        .await
        .expect("card profile");
    assert_eq!(
        card_profile.member_card_background_state,
        MemberCardBackgroundState::Valid
    );
    assert_eq!(
        card_profile.member_card_background,
        Some(MemberCardBackground {
            version: 1,
            url: "mxc://example.org/cardbg".to_owned(),
            animated: false,
        })
    );
}

#[tokio::test]
async fn get_user_profile_makes_single_attempt_on_502_and_429_even_with_client_retries() {
    use std::time::Instant;

    use matrix_sdk::config::RequestConfig;

    let server = MatrixMockServer::new().await;
    let client = server
        .client_builder()
        .server_versions(vec![MatrixVersion::V1_16])
        .on_builder(|builder| builder.request_config(RequestConfig::new().retry_limit(3)))
        .build()
        .await;
    let handle = ProfileHandle::new(
        Arc::new(ClientSession::new("test".into(), client, None)),
        Arc::new(tokio::sync::Mutex::new(())),
    );

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@down:remote.example"))
        .respond_with(ResponseTemplate::new(502).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "Bad Gateway"
        })))
        .expect(1)
        .mount(&server)
        .await;

    let err_502 = handle
        .get_user_profile("@down:remote.example")
        .await
        .expect_err("502 should fail without retrying");
    assert!(
        matches!(
            err_502,
            crate::error::CoreError::MatrixApi {
                ref code,
                ..
            } if code.as_deref() == Some("502")
        ),
        "unexpected error for 502: {err_502:?}"
    );

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/profile/@limited:remote.example"))
        .respond_with(
            ResponseTemplate::new(429)
                .insert_header("Retry-After", "60")
                .set_body_json(json!({
                    "errcode": "M_LIMIT_EXCEEDED",
                    "error": "Too Many Requests",
                    "retry_after_ms": 60000
                })),
        )
        .expect(1)
        .mount(&server)
        .await;

    let started = Instant::now();
    let err_429 = handle
        .get_user_profile("@limited:remote.example")
        .await
        .expect_err("429 should fail immediately without sleeping or retrying");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "429 profile lookup should not sleep before returning: {:?}",
        started.elapsed()
    );
    assert!(
        matches!(
            err_429,
            crate::error::CoreError::ProfileRateLimited {
                retry_after_ms: 60_000
            }
        ),
        "unexpected error for 429: {err_429:?}"
    );
}

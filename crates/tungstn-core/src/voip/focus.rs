use std::collections::HashMap;

use anyhow::Context;
use matrix_sdk::Client as MatrixClient;
use matrix_sdk::ruma::{UserId, api::client::rtc::RtcTransport};
use tungstn_ipc_types::{VoipFocusResolution, VoipFocusSource};
use url::Url;

use crate::error::{CoreError, Result};
use crate::net::ssrf::validate_public_url;
use crate::voip::member_state::{ActiveCallMembership, active_room_call_memberships};

pub(super) const MAX_FOCUS_RESPONSE_BYTES: usize = 64 * 1024;
pub(super) const FOCUS_SELECTION_OLDEST_MEMBERSHIP: &str = "oldest_membership";
pub(super) const FOCUS_SELECTION_MULTI_SFU: &str = "multi_sfu";

#[derive(Debug, Clone, PartialEq, Eq)]
struct StateFocusCandidate {
    origin_server_ts: u64,
    user_id: String,
    device_id: String,
    member_id: String,
    livekit_service_url: String,
    livekit_alias: Option<String>,
    focus_selection: Option<String>,
}

/// Primary SFU target authorized for publishing local tracks on join.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AuthorizedPrimaryFocus {
    pub focus_url: String,
    pub focus_origin: String,
    pub own_focus_origin: Option<String>,
    pub livekit_alias: String,
    pub advertised_focus_selection: &'static str,
}

/// Distinct remote SFU advertised by an active remote MatrixRTC participant
/// publishing on a different SFU than Tungstn's primary publish connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RemoteSfuTarget {
    pub focus_key: String,
    pub focus_url: String,
    pub focus_origin: String,
    pub livekit_alias: String,
    pub source_user_id: String,
    pub source_server_name: String,
    pub origin_server_ts: u64,
}

pub(super) fn canonical_focus_key(focus_url: &str, livekit_alias: &str) -> Result<String> {
    let url = rtc_url(focus_url, "https")?;
    let normalized_url = url.as_str().trim_end_matches('/');
    Ok(format!("{normalized_url}\0{livekit_alias}"))
}

pub(super) fn rtc_url(raw: &str, scheme: &str) -> Result<Url> {
    let url = Url::parse(raw).context("invalid RTC service URL")?;
    validate_public_url(&url, scheme)?;
    if url.query().is_some() || url.fragment().is_some() {
        return Err(CoreError::msg("invalid RTC service URL components"));
    }
    Ok(url)
}

pub(super) fn canonical_focus_origin(url: &Url) -> Result<String> {
    let origin = url.origin();
    if !origin.is_tuple() {
        return Err(CoreError::msg("invalid RTC service origin"));
    }
    Ok(origin.ascii_serialization())
}

pub(super) fn parse_approved_focus_origin(raw: &str) -> Result<String> {
    let url = rtc_url(raw, "https")?;
    let origin = canonical_focus_origin(&url)?;
    if origin != raw {
        return Err(CoreError::msg(
            "approved voice focus origin must be a canonical HTTPS origin",
        ));
    }
    Ok(origin)
}

/// Resolve the target LiveKit focus URL and whether sending a Matrix OpenID token
/// to that origin requires explicit local user approval.
///
/// Priority:
/// 1. Active remote call participant's validated focus (ordered by server-stamped
///    `origin_server_ts` per MatrixRTC `oldest_membership`), so joining an existing
///    federated call connects to the same SFU.
/// 2. Own homeserver RTC discovery.
///
/// Any focus whose canonical HTTPS origin differs from the user's own homeserver
/// focus sets `requires_consent = true` and is rejected unless explicitly approved.
pub(super) async fn resolve_focus_plan(
    client: &MatrixClient,
    room: &matrix_sdk::Room,
    user_id: &UserId,
    device_id: &str,
) -> Result<VoipFocusResolution> {
    let own_focus = match find_focus_from_own_homeserver(client).await {
        Some(url) => match rtc_url(&url, "https") {
            Ok(parsed) => canonical_focus_origin(&parsed)
                .ok()
                .map(|origin| (url, origin)),
            Err(_) => None,
        },
        None => None,
    };
    let own_focus_origin = own_focus.as_ref().map(|(_, origin)| origin.clone());

    if let Some(candidate) = find_focus_from_state(room, user_id, device_id).await
        && let Ok(parsed) = rtc_url(&candidate.livekit_service_url, "https")
        && let Ok(focus_origin) = canonical_focus_origin(&parsed)
    {
        let requires_consent = own_focus_origin.as_deref() != Some(focus_origin.as_str());
        let source_server_name = UserId::parse(&candidate.user_id)
            .ok()
            .map(|id| id.server_name().to_string());
        tracing::info!(
            focus_origin = %focus_origin,
            room_id = %room.room_id(),
            source_user_id = %candidate.user_id,
            requires_consent,
            "resolved LiveKit focus from active room call membership"
        );
        return Ok(VoipFocusResolution {
            focus_origin,
            focus_url: candidate.livekit_service_url,
            own_focus_origin,
            source: VoipFocusSource::ActiveCallMember,
            source_user_id: Some(candidate.user_id),
            source_server_name,
            requires_consent,
        });
    }

    if let Some((focus_url, focus_origin)) = own_focus {
        tracing::info!(
            focus_origin = %focus_origin,
            room_id = %room.room_id(),
            "using LiveKit focus from homeserver RTC discovery"
        );
        return Ok(VoipFocusResolution {
            own_focus_origin: Some(focus_origin.clone()),
            focus_origin,
            focus_url,
            source: VoipFocusSource::OwnHomeserver,
            source_user_id: None,
            source_server_name: Some(user_id.server_name().to_string()),
            requires_consent: false,
        });
    }

    Err(CoreError::msg(format!(
        "No LiveKit focus URL found for room {}",
        room.room_id()
    )))
}

/// Enforce consent authorization on a resolved focus plan before minting or
/// transmitting any Matrix OpenID token.
pub(super) fn authorize_focus_plan(
    plan: &VoipFocusResolution,
    approved_focus_origin: Option<&str>,
) -> Result<String> {
    let parsed = rtc_url(&plan.focus_url, "https")?;
    let origin = canonical_focus_origin(&parsed)?;
    if origin != plan.focus_origin {
        return Err(CoreError::msg("resolved voice focus origin mismatch"));
    }

    if !plan.requires_consent {
        return Ok(plan.focus_url.clone());
    }

    let approved = approved_focus_origin
        .map(parse_approved_focus_origin)
        .transpose()?;
    if approved.as_deref() == Some(origin.as_str()) {
        return Ok(plan.focus_url.clone());
    }

    Err(CoreError::VoipExternalFocusConsentRequired {
        focus_origin: origin,
    })
}

/// Resolve and authorize the primary publish focus before minting an OpenID token.
pub(super) async fn resolve_authorized_primary_focus(
    client: &MatrixClient,
    room: &matrix_sdk::Room,
    user_id: &UserId,
    device_id: &str,
    approved_focus_origin: Option<&str>,
) -> Result<AuthorizedPrimaryFocus> {
    let active_candidate = find_focus_from_state(room, user_id, device_id).await;
    let plan = resolve_focus_plan(client, room, user_id, device_id).await?;
    let focus_url = authorize_focus_plan(&plan, approved_focus_origin)?;

    let livekit_alias = if plan.source == VoipFocusSource::ActiveCallMember {
        active_candidate
            .as_ref()
            .and_then(|candidate| candidate.livekit_alias.clone())
            .unwrap_or_else(|| room.room_id().to_string())
    } else {
        room.room_id().to_string()
    };

    // Advertise `oldest_membership` only when joining an existing call started by
    // an `oldest_membership` peer so legacy single-SFU clients keep converging;
    // otherwise advertise `multi_sfu` so modern Element Web / Element X clients
    // interoperate natively with our multi-SFU subscriber rooms.
    let advertised_focus_selection = if plan.source == VoipFocusSource::ActiveCallMember
        && active_candidate
            .as_ref()
            .and_then(|candidate| candidate.focus_selection.as_deref())
            == Some(FOCUS_SELECTION_OLDEST_MEMBERSHIP)
    {
        FOCUS_SELECTION_OLDEST_MEMBERSHIP
    } else {
        FOCUS_SELECTION_MULTI_SFU
    };

    Ok(AuthorizedPrimaryFocus {
        focus_url,
        focus_origin: plan.focus_origin,
        own_focus_origin: plan.own_focus_origin,
        livekit_alias,
        advertised_focus_selection,
    })
}

/// Discover distinct remote SFUs advertised by active joined call members whose
/// `(focus_url, livekit_alias)` differs from Tungstn's primary publish SFU.
pub(super) fn remote_sfu_targets_from_memberships(
    memberships: Vec<ActiveCallMembership>,
    room_id: &str,
    local_user_id: &str,
    local_device_id: &str,
    primary_focus_url: &str,
    primary_livekit_alias: &str,
) -> Vec<RemoteSfuTarget> {
    let primary_key = canonical_focus_key(primary_focus_url, primary_livekit_alias).ok();
    let mut by_key: HashMap<String, RemoteSfuTarget> = HashMap::new();

    for membership in memberships {
        if membership.user_id == local_user_id && membership.device_id == local_device_id {
            continue;
        }
        let Some(focus_url) = membership.livekit_service_url else {
            continue;
        };
        let Ok(parsed) = rtc_url(&focus_url, "https") else {
            continue;
        };
        let Ok(focus_origin) = canonical_focus_origin(&parsed) else {
            continue;
        };
        let livekit_alias = membership
            .livekit_alias
            .unwrap_or_else(|| room_id.to_owned());
        let Ok(focus_key) = canonical_focus_key(&focus_url, &livekit_alias) else {
            continue;
        };
        if primary_key.as_deref() == Some(focus_key.as_str()) {
            continue;
        }
        let source_server_name = UserId::parse(&membership.user_id)
            .ok()
            .map(|id| id.server_name().to_string())
            .unwrap_or_default();
        let candidate = RemoteSfuTarget {
            focus_key: focus_key.clone(),
            focus_url,
            focus_origin,
            livekit_alias,
            source_user_id: membership.user_id,
            source_server_name,
            origin_server_ts: membership.origin_server_ts,
        };
        match by_key.get(&focus_key) {
            Some(existing)
                if (existing.origin_server_ts, existing.source_user_id.as_str())
                    <= (
                        candidate.origin_server_ts,
                        candidate.source_user_id.as_str(),
                    ) => {}
            _ => {
                by_key.insert(focus_key, candidate);
            }
        }
    }

    let mut targets: Vec<_> = by_key.into_values().collect();
    targets.sort_by(|a, b| {
        a.origin_server_ts
            .cmp(&b.origin_server_ts)
            .then_with(|| a.focus_key.cmp(&b.focus_key))
    });
    targets
}

/// Warm only public homeserver RTC focus metadata. This deliberately does not
/// request OpenID credentials or create any MatrixRTC/LiveKit session state.
pub(super) async fn warm_own_homeserver_focus(client: &MatrixClient) {
    let started = std::time::Instant::now();
    let focus_url = find_focus_from_own_homeserver(client).await;
    tracing::info!(
        elapsed_ms = started.elapsed().as_millis() as u64,
        focus_found = focus_url.is_some(),
        "voice maintenance own-homeserver focus warm completed"
    );
}

async fn find_focus_from_own_homeserver(client: &MatrixClient) -> Option<String> {
    client
        .discover_rtc_transports()
        .await
        .ok()??
        .into_iter()
        .find_map(|focus| {
            #[allow(
                deprecated,
                reason = "retain backwards compatibility with earlier MSC4195 livekit_service_url / LegacyLiveKit transports"
            )]
            match focus {
                RtcTransport::LiveKit(info) => info.service_url,
                RtcTransport::LegacyLiveKit(info) => info.service_url,
                _ => None,
            }
        })
}

async fn find_focus_from_state(
    room: &matrix_sdk::Room,
    user_id: &UserId,
    device_id: &str,
) -> Option<StateFocusCandidate> {
    let mut candidates: Vec<StateFocusCandidate> = active_room_call_memberships(room)
        .await
        .into_iter()
        .filter(|membership| {
            !(membership.user_id == user_id.as_str() && membership.device_id == device_id)
        })
        .filter_map(|membership| {
            let livekit_service_url = membership.livekit_service_url?;
            rtc_url(&livekit_service_url, "https").ok()?;
            Some(StateFocusCandidate {
                origin_server_ts: membership.origin_server_ts,
                user_id: membership.user_id,
                device_id: membership.device_id,
                member_id: membership.member_id,
                livekit_service_url,
                livekit_alias: membership.livekit_alias,
                focus_selection: membership.focus_selection,
            })
        })
        .collect();
    candidates.sort_by(|a, b| {
        a.origin_server_ts
            .cmp(&b.origin_server_ts)
            .then_with(|| a.user_id.cmp(&b.user_id))
            .then_with(|| a.device_id.cmp(&b.device_id))
            .then_with(|| a.member_id.cmp(&b.member_id))
    });

    candidates.into_iter().next()
}

#[cfg(test)]
mod tests {
    use matrix_sdk::test_utils::mocks::MatrixMockServer;
    use serde_json::json;
    use wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };

    use super::find_focus_from_own_homeserver;

    async fn mock_transports(server: &MatrixMockServer, response: ResponseTemplate) {
        server
            .mock_versions()
            .with_feature("org.matrix.msc4143", true)
            .ok()
            .expect(1)
            .mount()
            .await;
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/unstable/org\.matrix\.msc4143/rtc/transports",
            ))
            .respond_with(response)
            .expect(1)
            .mount(server.server())
            .await;
    }

    fn unsupported_transports() -> ResponseTemplate {
        ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_UNRECOGNIZED", "error": "Unsupported endpoint"
        }))
    }

    #[tokio::test]
    async fn own_homeserver_focus_prefers_endpoint_and_reuses_discovery_cache() {
        let server = MatrixMockServer::new().await;
        mock_transports(
            &server,
            ResponseTemplate::new(200).set_body_json(json!({
                "rtc_transports": [
                    {"type": "other"},
                    {"type": "livekit", "livekit_service_url": "https://endpoint.example.org"}
                ]
            })),
        )
        .await;
        server.mock_well_known().ok().expect(0).mount().await;
        let client = server.client_builder().no_server_versions().build().await;
        for _ in 0..2 {
            assert_eq!(
                find_focus_from_own_homeserver(&client).await.as_deref(),
                Some("https://endpoint.example.org")
            );
        }
    }

    #[tokio::test]
    async fn own_homeserver_focus_prefers_stable_endpoint() {
        let server = MatrixMockServer::new().await;
        server
            .mock_versions()
            .with_feature("org.matrix.msc4143.stable", true)
            .with_feature("org.matrix.msc4143", true)
            .ok()
            .expect(1)
            .mount()
            .await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/_matrix/client/v1/rtc/transports"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "transports": [
                    {"type": "other"},
                    {
                        "type": "m.livekit",
                        "url": "wss://stable.example.org",
                        "livekit_service_url": "https://stable.example.org"
                    }
                ]
            })))
            .expect(1)
            .mount(server.server())
            .await;
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/unstable/org\.matrix\.msc4143/rtc/transports",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "rtc_transports": [
                    {"type": "livekit", "livekit_service_url": "https://unstable.example.org"}
                ]
            })))
            .expect(0)
            .mount(server.server())
            .await;
        server.mock_well_known().ok().expect(0).mount().await;
        let client = server.client_builder().no_server_versions().build().await;
        assert_eq!(
            find_focus_from_own_homeserver(&client).await.as_deref(),
            Some("https://stable.example.org")
        );
    }

    #[tokio::test]
    async fn own_homeserver_focus_falls_back_to_well_known() {
        let server = MatrixMockServer::new().await;
        mock_transports(&server, unsupported_transports()).await;
        server
            .mock_well_known()
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "m.homeserver": { "base_url": server.uri() },
                "m.rtc_foci": [
                    { "type": "livekit", "livekit_service_url": "https://livekit.example.com" }
                ]
            })))
            .expect(1)
            .mount()
            .await;
        let client = server.client_builder().no_server_versions().build().await;
        assert_eq!(
            find_focus_from_own_homeserver(&client).await.as_deref(),
            Some("https://livekit.example.com")
        );
    }

    #[tokio::test]
    async fn own_homeserver_focus_skips_transports_and_falls_back_when_versions_omit_msc4143() {
        let server = MatrixMockServer::new().await;
        server.mock_versions().ok().expect(1).mount().await;
        Mock::given(method("GET"))
            .and(path_regex(
                r"^/_matrix/client/(?:v1|unstable/org\.matrix\.msc4143)/rtc/transports",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "transports": [
                    {"type": "livekit", "livekit_service_url": "https://should-not-be-called.example"}
                ]
            })))
            .expect(0)
            .mount(server.server())
            .await;
        server
            .mock_well_known()
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "m.homeserver": { "base_url": server.uri() },
                "m.rtc_foci": [
                    { "type": "livekit", "livekit_service_url": "https://livekit.example.com" }
                ]
            })))
            .expect(1)
            .mount()
            .await;
        let client = server.client_builder().no_server_versions().build().await;
        assert_eq!(
            find_focus_from_own_homeserver(&client).await.as_deref(),
            Some("https://livekit.example.com")
        );
    }

    #[tokio::test]
    async fn own_homeserver_focus_handles_empty_missing_and_failed_discovery() {
        for response in [
            ResponseTemplate::new(200).set_body_json(json!({"rtc_transports": []})),
            unsupported_transports(),
            ResponseTemplate::new(403)
                .set_body_json(json!({"errcode": "M_FORBIDDEN", "error": "failed"})),
        ] {
            let server = MatrixMockServer::new().await;
            mock_transports(&server, response).await;
            server.mock_well_known().ok().expect(0).mount().await;
            let client = server
                .client_builder()
                .no_server_versions()
                .on_builder(|builder| builder.disable_well_known_lookup(true))
                .build()
                .await;
            assert!(find_focus_from_own_homeserver(&client).await.is_none());
        }
    }

    #[tokio::test]
    async fn foreign_room_legacy_focus_policy_state_is_ignored_in_favor_of_own_discovery() {
        use matrix_sdk::ruma::{events::AnySyncStateEvent, room_id, serde::Raw};
        use matrix_sdk_test::JoinedRoomBuilder;
        let server = MatrixMockServer::new().await;
        mock_transports(
            &server,
            ResponseTemplate::new(200).set_body_json(json!({
                "rtc_transports": [{"type": "livekit", "livekit_service_url": "https://own-focus.example"}]
            })),
        )
        .await;
        let client = server.client_builder().no_server_versions().build().await;
        let room_id = room_id!("!foreign-room:remote.example");
        let event: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": "com.tungstn.call.focus_policy", "state_key": "",
            "event_id": "$preference", "origin_server_ts": 1, "sender": "@owner:remote.example",
            "content": {"prefer_room_homeserver_focus": true}
        }))
        .expect("focus policy")
        .cast_unchecked();
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id).add_state_event(event),
            )
            .await;
        let user_id = client.user_id().expect("mock user");
        assert_eq!(
            super::resolve_authorized_primary_focus(&client, &room, user_id, "device", None)
                .await
                .expect("own focus")
                .focus_url,
            "https://own-focus.example"
        );
    }

    #[tokio::test]
    async fn active_peer_focus_on_different_origin_requires_exact_origin_consent() {
        use matrix_sdk::ruma::{
            MilliSecondsSinceUnixEpoch, events::AnySyncStateEvent, room_id, serde::Raw, user_id,
        };
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        mock_transports(
            &server,
            ResponseTemplate::new(200).set_body_json(json!({
                "rtc_transports": [{"type": "livekit", "livekit_service_url": "https://livekit.tungstn.example"}]
            })),
        )
        .await;
        let client = server.client_builder().no_server_versions().build().await;
        let room_id = room_id!("!voice:tungstn.example");
        let peer = user_id!("@henk:matrix.example");
        let now: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
        let events = EventFactory::new().room(room_id).sender(peer);
        let call_member: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": "org.matrix.msc3401.call.member",
            "state_key": "_@henk:matrix.example_PEERDEV_m.call",
            "event_id": "$henk-call",
            "origin_server_ts": now,
            "sender": "@henk:matrix.example",
            "content": {
                "application": "m.call",
                "call_id": "",
                "scope": "m.room",
                "device_id": "PEERDEV",
                "membershipID": "@henk:matrix.example:PEERDEV",
                "expires": 120_000,
                "created_ts": now,
                "focus_active": {
                    "focus_selection": "oldest_membership",
                    "type": "livekit"
                },
                "foci_preferred": [{
                    "type": "livekit",
                    "livekit_alias": "!voice:tungstn.example",
                    "livekit_service_url": "https://livekit-jwt.call.matrix.example/jwt"
                }]
            }
        }))
        .expect("call member event")
        .cast_unchecked();
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(events.member(peer))
                    .add_state_event(call_member),
            )
            .await;
        let local_user = client.user_id().expect("mock user");

        let plan = super::resolve_focus_plan(&client, &room, local_user, "LOCALDEV")
            .await
            .expect("peer focus plan");
        assert_eq!(plan.focus_origin, "https://livekit-jwt.call.matrix.example");
        assert_eq!(
            plan.focus_url,
            "https://livekit-jwt.call.matrix.example/jwt"
        );
        assert_eq!(
            plan.own_focus_origin.as_deref(),
            Some("https://livekit.tungstn.example")
        );
        assert_eq!(plan.source, super::VoipFocusSource::ActiveCallMember);
        assert_eq!(plan.source_user_id.as_deref(), Some("@henk:matrix.example"));
        assert!(plan.requires_consent);

        // Fails closed without approval or with a mismatched origin.
        assert!(matches!(
            super::authorize_focus_plan(&plan, None),
            Err(super::CoreError::VoipExternalFocusConsentRequired { focus_origin })
                if focus_origin == "https://livekit-jwt.call.matrix.example"
        ));
        assert!(matches!(
            super::authorize_focus_plan(&plan, Some("https://other.example")),
            Err(super::CoreError::VoipExternalFocusConsentRequired { .. })
        ));
        assert!(
            super::authorize_focus_plan(&plan, Some("https://livekit-jwt.call.matrix.example/jwt"))
                .is_err()
        );
        assert_eq!(
            super::authorize_focus_plan(&plan, Some("https://livekit-jwt.call.matrix.example"))
                .expect("approved external focus"),
            "https://livekit-jwt.call.matrix.example/jwt"
        );
    }

    #[tokio::test]
    async fn active_peer_focus_ordering_uses_origin_server_ts_not_claimed_created_ts() {
        use matrix_sdk::ruma::{
            MilliSecondsSinceUnixEpoch, events::AnySyncStateEvent, room_id, serde::Raw, user_id,
        };
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        mock_transports(
            &server,
            ResponseTemplate::new(200).set_body_json(json!({
                "rtc_transports": [{"type": "livekit", "livekit_service_url": "https://own-focus.example"}]
            })),
        )
        .await;
        let client = server.client_builder().no_server_versions().build().await;
        let room_id = room_id!("!voice:tungstn.example");
        let legit = user_id!("@henk:matrix.example");
        let attacker = user_id!("@mallory:evil.example");
        let now: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
        let legit_events = EventFactory::new().room(room_id).sender(legit);
        let attacker_events = EventFactory::new().room(room_id).sender(attacker);
        let legit_call: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": "org.matrix.msc3401.call.member",
            "state_key": "_@henk:matrix.example_LEGIT_m.call",
            "event_id": "$legit-call",
            "origin_server_ts": now.saturating_sub(10_000),
            "sender": "@henk:matrix.example",
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": "LEGIT", "membershipID": "legit-1",
                "expires": 120_000, "created_ts": now.saturating_sub(10_000),
                "focus_active": {"focus_selection": "oldest_membership", "type": "livekit"},
                "foci_preferred": [{
                    "type": "livekit", "livekit_alias": "!voice:tungstn.example",
                    "livekit_service_url": "https://legit-focus.example"
                }]
            }
        }))
        .expect("legit event")
        .cast_unchecked();
        let attacker_call: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": "org.matrix.msc3401.call.member",
            "state_key": "_@mallory:evil.example_EVIL_m.call",
            "event_id": "$evil-call",
            "origin_server_ts": now,
            "sender": "@mallory:evil.example",
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": "EVIL", "membershipID": "evil-1",
                "expires": now.saturating_add(120_000), "created_ts": 1,
                "focus_active": {"focus_selection": "oldest_membership", "type": "livekit"},
                "foci_preferred": [{
                    "type": "livekit", "livekit_alias": "!voice:tungstn.example",
                    "livekit_service_url": "https://evil-focus.example"
                }]
            }
        }))
        .expect("attacker event")
        .cast_unchecked();
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(legit_events.member(legit))
                    .add_state_event(attacker_events.member(attacker))
                    .add_state_event(legit_call)
                    .add_state_event(attacker_call),
            )
            .await;
        // Verify both peers are genuinely active (not dropped as expired before sorting).
        let active_peers = super::active_room_call_memberships(&room).await;
        assert_eq!(active_peers.len(), 2);
        let local_user = client.user_id().expect("mock user");

        let plan = super::resolve_focus_plan(&client, &room, local_user, "LOCALDEV")
            .await
            .expect("peer focus plan");
        assert_eq!(plan.focus_origin, "https://legit-focus.example");
        assert_eq!(plan.source_user_id.as_deref(), Some("@henk:matrix.example"));
    }

    #[tokio::test]
    async fn active_peer_focus_matching_own_origin_skips_consent() {
        use matrix_sdk::ruma::{
            MilliSecondsSinceUnixEpoch, events::AnySyncStateEvent, room_id, serde::Raw, user_id,
        };
        use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};

        let server = MatrixMockServer::new().await;
        mock_transports(
            &server,
            ResponseTemplate::new(200).set_body_json(json!({
                "rtc_transports": [{"type": "livekit", "livekit_service_url": "https://own-focus.example"}]
            })),
        )
        .await;
        let client = server.client_builder().no_server_versions().build().await;
        let room_id = room_id!("!voice:tungstn.example");
        let peer = user_id!("@friend:other.example");
        let now: u64 = MilliSecondsSinceUnixEpoch::now().0.into();
        let events = EventFactory::new().room(room_id).sender(peer);
        let call_member: Raw<AnySyncStateEvent> = Raw::new(&json!({
            "type": "org.matrix.msc3401.call.member",
            "state_key": "_@friend:other.example_FRIEND_m.call",
            "event_id": "$friend-call",
            "origin_server_ts": now,
            "sender": "@friend:other.example",
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": "FRIEND", "membershipID": "friend-1",
                "expires": 120_000, "created_ts": now,
                "focus_active": {"focus_selection": "oldest_membership", "type": "livekit"},
                "foci_preferred": [{
                    "type": "livekit", "livekit_alias": "!voice:tungstn.example",
                    "livekit_service_url": "https://own-focus.example/livekit/jwt"
                }]
            }
        }))
        .expect("call member")
        .cast_unchecked();
        let room = server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id)
                    .add_state_event(events.member(peer))
                    .add_state_event(call_member),
            )
            .await;
        let local_user = client.user_id().expect("mock user");

        let plan = super::resolve_focus_plan(&client, &room, local_user, "LOCALDEV")
            .await
            .expect("same-origin peer focus plan");
        assert!(!plan.requires_consent);
        assert_eq!(
            super::authorize_focus_plan(&plan, None).expect("same origin requires no consent"),
            "https://own-focus.example/livekit/jwt"
        );
    }

    #[test]
    fn collects_distinct_remote_sfu_targets_excluding_primary_and_local_device() {
        let memberships = vec![
            super::ActiveCallMembership {
                user_id: "@bimmy:matrix.tungstn.example".into(),
                device_id: "LOCAL".into(),
                member_id: "local-1".into(),
                created_ts: Some(100),
                origin_server_ts: 100,
                livekit_service_url: Some("https://livekit.tungstn.example/livekit/jwt".into()),
                livekit_alias: Some("!room:matrix.tungstn.example".into()),
                focus_selection: Some("multi_sfu".into()),
                supports_msc4577_soundboard: true,
            },
            super::ActiveCallMembership {
                user_id: "@same:matrix.tungstn.example".into(),
                device_id: "SAME".into(),
                member_id: "same-1".into(),
                created_ts: Some(110),
                origin_server_ts: 110,
                livekit_service_url: Some("https://livekit.tungstn.example/livekit/jwt/".into()),
                livekit_alias: Some("!room:matrix.tungstn.example".into()),
                focus_selection: Some("multi_sfu".into()),
                supports_msc4577_soundboard: true,
            },
            super::ActiveCallMembership {
                user_id: "@henk:matrix.example".into(),
                device_id: "HENK1".into(),
                member_id: "henk-1".into(),
                created_ts: Some(200),
                origin_server_ts: 200,
                livekit_service_url: Some("https://livekit-jwt.call.matrix.example".into()),
                livekit_alias: Some("!room:matrix.tungstn.example".into()),
                focus_selection: Some("multi_sfu".into()),
                supports_msc4577_soundboard: false,
            },
            super::ActiveCallMembership {
                user_id: "@bob:matrix.example".into(),
                device_id: "BOB1".into(),
                member_id: "bob-1".into(),
                created_ts: Some(250),
                origin_server_ts: 250,
                livekit_service_url: Some("https://livekit-jwt.call.matrix.example/".into()),
                livekit_alias: Some("!room:matrix.tungstn.example".into()),
                focus_selection: Some("multi_sfu".into()),
                supports_msc4577_soundboard: false,
            },
            super::ActiveCallMembership {
                user_id: "@alice:other.example".into(),
                device_id: "ALICE1".into(),
                member_id: "alice-1".into(),
                created_ts: Some(150),
                origin_server_ts: 150,
                livekit_service_url: Some("https://livekit.other.example/jwt".into()),
                livekit_alias: Some("!custom:other.example".into()),
                focus_selection: Some("multi_sfu".into()),
                supports_msc4577_soundboard: true,
            },
        ];

        let targets = super::remote_sfu_targets_from_memberships(
            memberships,
            "!room:matrix.tungstn.example",
            "@bimmy:matrix.tungstn.example",
            "LOCAL",
            "https://livekit.tungstn.example/livekit/jwt",
            "!room:matrix.tungstn.example",
        );

        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].focus_origin, "https://livekit.other.example");
        assert_eq!(targets[0].livekit_alias, "!custom:other.example");
        assert_eq!(targets[0].source_user_id, "@alice:other.example");
        assert_eq!(
            targets[1].focus_origin,
            "https://livekit-jwt.call.matrix.example"
        );
        assert_eq!(targets[1].source_user_id, "@henk:matrix.example");
        assert_eq!(targets[1].source_server_name, "matrix.example");
    }
}

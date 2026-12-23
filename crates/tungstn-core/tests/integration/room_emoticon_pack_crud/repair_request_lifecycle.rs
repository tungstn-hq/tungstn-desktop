use super::{
    repair_request_support::{
        EMOJI_ID, REPAIR_REQUEST_EVENT_TYPE, metadata_event, mock_repair_request_write,
        mock_room_state, repair_event, request_event, successful_write,
    },
    support::EmoticonPackFixture,
};
use chrono::Utc;
use serde_json::json;

const CLAIM_LEASE_MS: i64 = 120_000;

#[tokio::test]
async fn focused_repair_request_creation_preserves_exact_state_traffic() {
    let fixture = EmoticonPackFixture::joined_with_repair_authority().await;
    mock_room_state(
        &fixture,
        vec![metadata_event(&fixture), repair_event(&fixture)],
    )
    .await;
    mock_repair_request_write(&fixture, successful_write()).await;

    let before = Utc::now().timestamp_millis();
    let returned = fixture
        .handle
        .emoticons()
        .request_repair(EMOJI_ID)
        .await
        .expect("authorized repair request should succeed");
    let after = Utc::now().timestamp_millis();
    let body = serde_json::to_value(returned).expect("repair request should serialize");
    let requested_at = body["requested_at"]
        .as_i64()
        .expect("requested_at should be an integer");
    assert!((before..=after).contains(&requested_at));
    assert_eq!(
        body,
        json!({
            "emoji_id": EMOJI_ID,
            "sha256": "base64:metadata-hash",
            "requested_by": fixture.own_user_id(),
            "requested_at": requested_at,
            "last_known_url": "mxc://example.org/repaired-wave",
            "attempts": 1,
            "claimed_by": null,
            "claimed_until": null,
            "last_error": null,
        })
    );
    assert_eq!(
        fixture.state_writes().await,
        vec![(format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), body)]
    );
}

#[tokio::test]
async fn focused_repair_request_claim_preserves_exact_lease_transition() {
    let fixture = EmoticonPackFixture::joined_with_repair_authority().await;
    mock_room_state(
        &fixture,
        vec![request_event(&fixture, None, None, Some("old failure"))],
    )
    .await;
    mock_repair_request_write(&fixture, successful_write()).await;

    let before = Utc::now().timestamp_millis();
    let returned = fixture
        .handle
        .emoticons()
        .claim_repair_request(EMOJI_ID)
        .await
        .expect("authorized repair claim should succeed");
    let after = Utc::now().timestamp_millis();
    let body = serde_json::to_value(returned).expect("repair claim should serialize");
    let claimed_until = body["claimed_until"]
        .as_i64()
        .expect("claimed_until should be an integer");
    assert!((before + CLAIM_LEASE_MS..=after + CLAIM_LEASE_MS).contains(&claimed_until));
    assert_eq!(
        body,
        json!({
            "emoji_id": EMOJI_ID,
            "sha256": "base64:metadata-hash",
            "requested_by": "@requester:example.org",
            "requested_at": 10,
            "last_known_url": "mxc://example.org/original-wave",
            "attempts": 3,
            "claimed_by": fixture.own_user_id(),
            "claimed_until": claimed_until,
            "last_error": null,
        })
    );
    assert_eq!(
        fixture.state_writes().await,
        vec![(format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), body)]
    );
}

#[tokio::test]
async fn focused_repair_request_error_preserves_exact_claimed_state() {
    const ERROR: &str = "upload_failed";
    let fixture = EmoticonPackFixture::joined_with_repair_authority().await;
    let own_user_id = fixture.own_user_id().to_owned();
    mock_room_state(
        &fixture,
        vec![request_event(
            &fixture,
            Some(&own_user_id),
            Some(i64::MAX),
            None,
        )],
    )
    .await;
    mock_repair_request_write(&fixture, successful_write()).await;

    let returned = fixture
        .handle
        .emoticons()
        .mark_repair_request_error(EMOJI_ID, ERROR.to_owned())
        .await
        .expect("active claim owner should be able to store an error");
    let body = serde_json::to_value(returned).expect("repair error state should serialize");
    assert_eq!(
        body,
        json!({
            "emoji_id": EMOJI_ID,
            "sha256": "base64:metadata-hash",
            "requested_by": "@requester:example.org",
            "requested_at": 10,
            "last_known_url": "mxc://example.org/original-wave",
            "attempts": 3,
            "claimed_by": fixture.own_user_id(),
            "claimed_until": i64::MAX,
            "last_error": ERROR,
        })
    );
    assert_eq!(
        fixture.state_writes().await,
        vec![(format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), body)]
    );
}

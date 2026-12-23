use chrono::Utc;
use serde_json::json;

use super::{
    repair_request_support::{
        EMOJI_ID, REPAIR_EVENT_TYPE, REPAIR_REQUEST_EVENT_TYPE, metadata_event, mock_room_state,
        request_event,
    },
    repair_resolution_support::{REPAIR_MIRRORS, REPAIRED_MXC, mock_sidecar_writes},
    support::EmoticonPackFixture,
};

async fn assert_publication_trace(with_active_request: bool) {
    let fixture = EmoticonPackFixture::joined().await;
    let own_user_id = fixture.own_user_id().to_owned();
    let mut events = vec![metadata_event(&fixture)];
    if with_active_request {
        let mut request = request_event(&fixture, Some(&own_user_id), Some(i64::MAX), None);
        request["content"]["sha256"] = json!("base64:stale-request-hash");
        events.push(request);
    }
    mock_room_state(&fixture, events).await;
    mock_sidecar_writes(&fixture, 2).await;

    let before = Utc::now().timestamp_millis();
    fixture
        .handle
        .emoticons()
        .publish_repair_location(
            EMOJI_ID,
            REPAIRED_MXC.to_owned(),
            REPAIR_MIRRORS.map(str::to_owned).to_vec(),
        )
        .await
        .expect("an eligible repair location should publish");
    let after = Utc::now().timestamp_millis();

    let writes = fixture.state_writes().await;
    assert_eq!(writes.len(), 2, "repair publication writes");
    assert_eq!(writes[0].0, format!("{REPAIR_EVENT_TYPE}/{EMOJI_ID}"));
    assert_eq!(
        writes[1],
        (format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}"), json!({}),),
        "request state is tombstoned only after publishing the repair"
    );

    let body = &writes[0].1;
    let uploaded_at = body["uploaded_at"]
        .as_i64()
        .expect("uploaded_at should be an integer");
    assert!((before..=after).contains(&uploaded_at));
    assert_eq!(body["verified_at"].as_i64(), Some(uploaded_at));
    assert_eq!(
        *body,
        json!({
            "emoji_id": EMOJI_ID,
            "sha256": "base64:metadata-hash",
            "mxc_url": REPAIRED_MXC,
            "mirrors": REPAIR_MIRRORS,
            "uploaded_by": fixture.own_user_id(),
            "uploaded_at": uploaded_at,
            "verified_at": uploaded_at,
        })
    );
}

#[tokio::test]
async fn focused_repair_publication_preserves_claimed_write_order_and_content() {
    assert_publication_trace(true).await;
}

#[tokio::test]
async fn focused_repair_publication_preserves_metadata_only_write_contract() {
    assert_publication_trace(false).await;
}

#[tokio::test]
async fn focused_repair_publication_preserves_foreign_and_expired_claim_guards() {
    for foreign_claim in [true, false] {
        let fixture = EmoticonPackFixture::joined().await;
        let own_user_id = fixture.own_user_id().to_owned();
        let (claimed_by, claimed_until) = if foreign_claim {
            ("@other:example.org", i64::MAX)
        } else {
            (own_user_id.as_str(), 0)
        };
        mock_room_state(
            &fixture,
            vec![
                metadata_event(&fixture),
                request_event(&fixture, Some(claimed_by), Some(claimed_until), None),
            ],
        )
        .await;

        let error = fixture
            .handle
            .emoticons()
            .publish_repair_location(
                EMOJI_ID,
                REPAIRED_MXC.to_owned(),
                REPAIR_MIRRORS.map(str::to_owned).to_vec(),
            )
            .await
            .expect_err("an inactive or foreign claim should reject publication");
        assert_eq!(
            error.to_string(),
            format!("Repair request is not actively claimed by {own_user_id}")
        );
        assert!(fixture.state_writes().await.is_empty());
    }
}

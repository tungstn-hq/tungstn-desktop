use super::{
    repair_request_support::{
        EMOJI_ID, REPAIR_REQUEST_EVENT_TYPE, assert_matrix_error, matrix_error, metadata_event,
        mock_repair_request_write, mock_room_state, repair_event,
    },
    support::EmoticonPackFixture,
};
use chrono::Utc;
use serde_json::json;
use tungstn_core::{error::CoreError, room::RoomHandle};

#[derive(Clone, Copy)]
enum MissingStateOperation {
    Request,
    Claim,
    MarkError,
}

impl MissingStateOperation {
    async fn execute(self, handle: &RoomHandle) -> CoreError {
        let emoticons = handle.emoticons();
        let result = match self {
            Self::Request => emoticons.request_repair(EMOJI_ID).await,
            Self::Claim => emoticons.claim_repair_request(EMOJI_ID).await,
            Self::MarkError => {
                emoticons
                    .mark_repair_request_error(EMOJI_ID, "upload failed".to_owned())
                    .await
            }
        };
        result.expect_err("missing lifecycle state should reject")
    }

    fn expected_error(self) -> &'static str {
        match self {
            Self::Request => "Emoji metadata not found for emoji-1",
            Self::Claim | Self::MarkError => "Repair request not found for emoji-1",
        }
    }
}

#[tokio::test]
async fn focused_repair_request_and_claim_preserve_authority_rejection() {
    const EXPECTED: &str = "You do not have repair authority in this room";

    let request_fixture = EmoticonPackFixture::joined_without_repair_authority().await;
    let error = request_fixture
        .handle
        .emoticons()
        .request_repair(EMOJI_ID)
        .await
        .expect_err("unauthorized repair request should reject");
    assert_eq!(error.to_string(), EXPECTED);
    assert!(request_fixture.state_writes().await.is_empty());

    let claim_fixture = EmoticonPackFixture::joined_without_repair_authority().await;
    let error = claim_fixture
        .handle
        .emoticons()
        .claim_repair_request(EMOJI_ID)
        .await
        .expect_err("unauthorized repair claim should reject");
    assert_eq!(error.to_string(), EXPECTED);
    assert!(claim_fixture.state_writes().await.is_empty());
}

#[tokio::test]
async fn focused_repair_request_lifecycle_preserves_missing_state_errors() {
    for operation in [
        MissingStateOperation::Request,
        MissingStateOperation::Claim,
        MissingStateOperation::MarkError,
    ] {
        let fixture = EmoticonPackFixture::joined_with_repair_authority().await;
        mock_room_state(&fixture, Vec::new()).await;

        let error = operation.execute(&fixture.handle).await;
        assert_eq!(error.to_string(), operation.expected_error());
        assert!(fixture.state_writes().await.is_empty());
    }
}

#[tokio::test]
async fn focused_rejected_repair_request_write_preserves_error_and_attempted_body() {
    const ERROR: &str = "Repair requests are disabled";
    let fixture = EmoticonPackFixture::joined_with_repair_authority().await;
    mock_room_state(
        &fixture,
        vec![metadata_event(&fixture), repair_event(&fixture)],
    )
    .await;
    mock_repair_request_write(&fixture, matrix_error(ERROR)).await;

    let before = Utc::now().timestamp_millis();
    let error = fixture
        .handle
        .emoticons()
        .request_repair(EMOJI_ID)
        .await
        .expect_err("rejected repair-request write should propagate");
    let after = Utc::now().timestamp_millis();
    assert_matrix_error(error, ERROR);

    let writes = fixture.state_writes().await;
    assert_eq!(writes.len(), 1);
    assert_eq!(
        writes[0].0,
        format!("{REPAIR_REQUEST_EVENT_TYPE}/{EMOJI_ID}")
    );
    let body = &writes[0].1;
    let requested_at = body["requested_at"]
        .as_i64()
        .expect("attempted request timestamp should be an integer");
    assert!((before..=after).contains(&requested_at));
    assert_eq!(
        *body,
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
}

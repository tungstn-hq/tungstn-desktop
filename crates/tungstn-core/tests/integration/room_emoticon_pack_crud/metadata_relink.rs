use serde_json::Value;
use tungstn_core::{error::CoreError, room::RoomHandle};

use super::{
    item_support::{assert_matrix_error, matrix_error},
    repair_request_support::{EMOJI_ID, metadata_event, mock_room_state},
    repair_resolution_support::{
        REPAIR_MIRRORS, REPAIRED_MXC, deleted_metadata_event, expected_relinked_metadata,
        metadata_write_path, mock_metadata_write, mock_sidecar_writes,
    },
    support::EmoticonPackFixture,
};

async fn relink_trace() -> Vec<(String, Value)> {
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(&fixture, vec![metadata_event(&fixture)]).await;
    mock_sidecar_writes(&fixture, 1).await;

    fixture
        .handle
        .emoticons()
        .relink_metadata(EMOJI_ID, "renamed-wave")
        .await
        .expect("existing metadata should relink");
    fixture.state_writes().await
}

#[tokio::test]
async fn focused_metadata_relink_preserves_identity_and_unrelated_fields() {
    let trace = relink_trace().await;
    let expected = vec![(metadata_write_path(), expected_relinked_metadata())];

    assert_eq!(trace, expected);
}

#[derive(Clone, Copy, Debug)]
enum MetadataOperation {
    Publish,
    Relink,
}

impl MetadataOperation {
    async fn execute(self, handle: &RoomHandle) -> Result<(), CoreError> {
        match self {
            Self::Publish => {
                handle
                    .emoticons()
                    .publish_repair_location(
                        EMOJI_ID,
                        REPAIRED_MXC.to_owned(),
                        REPAIR_MIRRORS.map(str::to_owned).to_vec(),
                    )
                    .await
            }
            Self::Relink => {
                handle
                    .emoticons()
                    .relink_metadata(EMOJI_ID, "renamed-wave")
                    .await
            }
        }
    }
}

#[tokio::test]
async fn focused_resolution_preserves_missing_and_deleted_metadata_guards() {
    for operation in [MetadataOperation::Publish, MetadataOperation::Relink] {
        for deleted in [false, true] {
            let fixture = EmoticonPackFixture::joined().await;
            let events = if deleted {
                vec![deleted_metadata_event(&fixture)]
            } else {
                Vec::new()
            };
            mock_room_state(&fixture, events).await;

            let error = operation
                .execute(&fixture.handle)
                .await
                .expect_err("missing or deleted metadata should reject resolution");
            assert_eq!(error.to_string(), "Emoji metadata not found for emoji-1");
            assert!(fixture.state_writes().await.is_empty());
        }
    }
}

#[tokio::test]
async fn focused_rejected_metadata_relink_preserves_error_and_attempted_body() {
    const ERROR: &str = "Emoji metadata writes are disabled";
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(&fixture, vec![metadata_event(&fixture)]).await;
    mock_metadata_write(&fixture, matrix_error(ERROR)).await;

    let error = fixture
        .handle
        .emoticons()
        .relink_metadata(EMOJI_ID, "renamed-wave")
        .await
        .expect_err("rejected metadata write should propagate");
    assert_matrix_error(error, ERROR);
    assert_eq!(
        fixture.state_writes().await,
        vec![(metadata_write_path(), expected_relinked_metadata())]
    );
}

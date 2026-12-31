use serde_json::{Value, json};
use tungstn_core::emoticons::EmoticonUsage;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{method, path_regex},
};

use super::{
    item_support::{
        META_EVENT_TYPE, Mutation, assert_matrix_error, matrix_error, mock_room_state,
        mutation_trace, normalize_generated_sidecar,
    },
    support::{EmoticonPackFixture, STABLE_PACK_EVENT_TYPE},
};

const PACK_STATE_KEY: &str = "Cats";
const PACK_WRITE_PATH: &str = r"^/_matrix/client/v3/rooms/.*/state/m\.room\.image_pack/Cats$";
const META_WRITE_PATH: &str = r"^/_matrix/client/v3/rooms/.*/state/com\.tungstn\.emoji\.meta/.*$";

fn pack_event(fixture: &EmoticonPackFixture) -> Value {
    fixture.state_event(
        STABLE_PACK_EVENT_TYPE,
        PACK_STATE_KEY,
        json!({
            "images": { "stay": { "url": "mxc://example.org/stay" } },
            "pack": { "display_name": "Cats" },
        }),
    )
}

async fn mock_write(fixture: &EmoticonPackFixture, path: &str, response: ResponseTemplate) {
    Mock::given(method("PUT"))
        .and(path_regex(path))
        .respond_with(response)
        .expect(1)
        .mount(&fixture.server)
        .await;
}

async fn rejected_pack_trace() -> (String, Vec<Mutation>) {
    const MESSAGE: &str = "Image-pack writes are disabled";
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(&fixture, vec![pack_event(&fixture)]).await;
    fixture.mock_media_uploads(1).await;
    mock_write(&fixture, PACK_WRITE_PATH, matrix_error(MESSAGE)).await;

    let error = fixture
        .handle
        .emoticons()
        .create(
            PACK_STATE_KEY,
            "new",
            EmoticonUsage::Emoji,
            include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png").to_vec(),
            "image/png".to_string(),
        )
        .await
        .expect_err("pack rejection should propagate");
    let display = error.to_string();
    assert_matrix_error(error, MESSAGE);
    (display, mutation_trace(&fixture).await)
}

#[tokio::test]
async fn focused_item_create_stops_after_a_rejected_pack_write() {
    let image_bytes =
        include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png").to_vec();
    let expected_size = image_bytes.len() as u64;
    let result = rejected_pack_trace().await;
    assert_eq!(
        result.1,
        vec![
            Mutation::Upload {
                mime_type: "image/png".to_string(),
                body: image_bytes,
            },
            Mutation::State {
                path: "m.room.image_pack/Cats".to_string(),
                body: json!({
                    "images": {
                        "new": {
                            "body": "new",
                            "info": {
                                "mimetype": "image/png",
                                "size": expected_size,
                            },
                            "url": "mxc://example.org/pack-avatar",
                        },
                        "stay": { "url": "mxc://example.org/stay" },
                    },
                    "pack": { "display_name": "Cats" },
                }),
            },
        ]
    );
}

async fn rejected_metadata_trace() -> (String, Vec<Mutation>) {
    const MESSAGE: &str = "Emoticon metadata writes are disabled";
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(&fixture, vec![pack_event(&fixture)]).await;
    fixture.mock_media_uploads(1).await;
    mock_write(
        &fixture,
        PACK_WRITE_PATH,
        ResponseTemplate::new(200).set_body_json(json!({ "event_id": "$pack" })),
    )
    .await;
    mock_write(&fixture, META_WRITE_PATH, matrix_error(MESSAGE)).await;

    let error = fixture
        .handle
        .emoticons()
        .create(
            PACK_STATE_KEY,
            "new",
            EmoticonUsage::Emoji,
            include_bytes!("../../../../tungstn-image-upload/tests/fixtures/plain.png").to_vec(),
            "image/png".to_string(),
        )
        .await
        .expect_err("metadata rejection should propagate");
    let display = error.to_string();
    assert_matrix_error(error, MESSAGE);
    let mut trace = mutation_trace(&fixture).await;
    normalize_generated_sidecar(&mut trace, fixture.own_user_id());
    (display, trace)
}

#[tokio::test]
async fn focused_item_create_stops_after_a_rejected_metadata_write() {
    let result = rejected_metadata_trace().await;
    assert_eq!(result.1.len(), 3, "upload, pack write, metadata write");
    assert!(matches!(result.1[0], Mutation::Upload { .. }));
    assert!(matches!(
        &result.1[1],
        Mutation::State { path, .. } if path == "m.room.image_pack/Cats"
    ));
    assert!(matches!(
        &result.1[2],
        Mutation::State { path, body }
            if path == &format!("{META_EVENT_TYPE}/<emoji-id>")
                && body["emoji_id"] == "<emoji-id>"
    ));
}

#[derive(Clone, Copy)]
enum MissingPackOperation {
    Create,
    Update,
    Delete,
}

async fn missing_pack_result(operation: MissingPackOperation) -> (String, usize) {
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(&fixture, Vec::new()).await;
    let result = match operation {
        MissingPackOperation::Create => {
            fixture
                .handle
                .emoticons()
                .create(
                    PACK_STATE_KEY,
                    "new",
                    EmoticonUsage::Emoji,
                    b"unused".to_vec(),
                    "image/png".to_string(),
                )
                .await
        }
        MissingPackOperation::Update => {
            fixture
                .handle
                .emoticons()
                .update(PACK_STATE_KEY, "old", "new", EmoticonUsage::Sticker, None)
                .await
        }
        MissingPackOperation::Delete => {
            fixture
                .handle
                .emoticons()
                .delete(PACK_STATE_KEY, "old")
                .await
        }
    };
    (
        result
            .expect_err("a missing pack should reject item mutation")
            .to_string(),
        mutation_trace(&fixture).await.len(),
    )
}

#[tokio::test]
async fn focused_item_mutations_reject_a_missing_pack_without_writes() {
    for operation in [
        MissingPackOperation::Create,
        MissingPackOperation::Update,
        MissingPackOperation::Delete,
    ] {
        let result = missing_pack_result(operation).await;
        assert_eq!(result.0, "Emoticon pack not found");
        assert_eq!(result.1, 0, "missing pack should not mutate Matrix state");
    }
}

async fn missing_item_result() -> (String, Vec<Mutation>) {
    let fixture = EmoticonPackFixture::joined().await;
    mock_room_state(&fixture, vec![pack_event(&fixture)]).await;
    let error = fixture
        .handle
        .emoticons()
        .update(
            PACK_STATE_KEY,
            "missing",
            "new",
            EmoticonUsage::Sticker,
            None,
        )
        .await
        .expect_err("a missing item should reject an update without replacement media");
    (error.to_string(), mutation_trace(&fixture).await)
}

#[tokio::test]
async fn focused_item_update_rejects_a_missing_item_without_writes() {
    let result = missing_item_result().await;
    assert_eq!(result.0, "Emoticon not found");
    assert!(result.1.is_empty(), "missing item should not mutate Matrix");
}

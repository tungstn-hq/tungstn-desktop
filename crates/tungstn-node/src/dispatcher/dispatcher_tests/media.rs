use std::sync::Arc;

use serde_json::{Value, json};
use tungstn_ipc_types::{ErrorKind, UrlPreview};

use super::test_state;
use crate::commands::media::{
    MediaResponse,
    routing::{
        CLEAR_GIF_SEARCH_API_KEY, FETCH_EMOTICON_MEDIA, FETCH_EMOTICON_THUMBNAIL, FETCH_GIF_SEARCH,
        FETCH_MEDIA, FETCH_MEDIA_SOURCE, FETCH_MEDIA_THUMBNAIL, FETCH_URL_PREVIEW,
        GET_GIF_SEARCH_AUTH_STATUS, SET_GIF_SEARCH_API_KEY,
    },
};
use crate::dispatcher::dispatch;
use crate::state::AppState;

async fn assert_client_not_found(state: &Arc<AppState>, command: &str, args: Value) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("empty app should fail after decoding media arguments");
    assert!(matches!(error.kind, ErrorKind::ClientNotFound), "{command}");
    assert_eq!(
        serde_json::to_value(error).expect("command errors should serialize"),
        json!({
            "kind": "ClientNotFound",
            "code": null,
            "matrixErrorCode": null,
            "httpStatusCode": null,
            "message": "No authenticated client session"
        }),
        "{command}"
    );
}

async fn assert_invalid_arguments(
    state: &Arc<AppState>,
    command: &str,
    args: Value,
    expected_message: &str,
) {
    let error = dispatch(state, command, args)
        .await
        .expect_err("invalid media arguments should fail decoding");
    assert!(matches!(error.kind, ErrorKind::InvalidArguments));
    assert_eq!(error.message, expected_message, "{command}");
}

#[tokio::test]
async fn session_backed_commands_preserve_argument_and_handler_order() {
    let (state, data_dir) = test_state("media-session-contract");

    for (command, args) in [
        (
            FETCH_MEDIA,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/media",
                "unknownField": true
            }),
        ),
        (
            FETCH_MEDIA,
            json!({ "url": "mxc://example.org/media", "unknownField": true }),
        ),
        (
            FETCH_MEDIA,
            json!({
                "clientId": null,
                "url": "mxc://example.org/media",
                "unknownField": true
            }),
        ),
        (
            FETCH_MEDIA,
            json!({ "client_id": 42, "url": "mxc://example.org/media" }),
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48,
                "method": "crop",
                "animated": true,
                "unknownField": true
            }),
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48,
                "unknownField": true
            }),
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "client_id": 42,
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48
            }),
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": null,
                "url": "mxc://example.org/media",
                "width": 0,
                "height": 48,
                "method": "scale",
                "animated": false
            }),
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": null,
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48,
                "method": "invalid",
                "animated": false
            }),
        ),
        (
            FETCH_MEDIA_SOURCE,
            json!({ "sourceJson": "not-json", "unknownField": true }),
        ),
        (
            FETCH_EMOTICON_MEDIA,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/emoji",
                "unknownField": true
            }),
        ),
        (
            FETCH_EMOTICON_MEDIA,
            json!({ "url": "mxc://example.org/emoji", "unknownField": true }),
        ),
        (
            FETCH_EMOTICON_MEDIA,
            json!({ "clientId": null, "url": "mxc://example.org/emoji" }),
        ),
        (
            FETCH_EMOTICON_THUMBNAIL,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/emoji",
                "width": 64,
                "height": 64,
                "method": "scale",
                "animated": false,
                "unknownField": true
            }),
        ),
        (
            FETCH_EMOTICON_THUMBNAIL,
            json!({
                "url": "mxc://example.org/emoji",
                "width": 64,
                "height": 64
            }),
        ),
        (
            FETCH_EMOTICON_THUMBNAIL,
            json!({
                "clientId": null,
                "url": "mxc://example.org/emoji",
                "width": 64,
                "height": 64
            }),
        ),
        (FETCH_MEDIA, json!([null, "mxc://example.org/media"])),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!([null, "mxc://example.org/media", 64, 48, null, null]),
        ),
        (FETCH_MEDIA_SOURCE, json!(["not-json"])),
        (FETCH_MEDIA_SOURCE, json!(["missing-client", "not-json"])),
    ] {
        if args
            .get("clientId")
            .or_else(|| args.get(0))
            .and_then(Value::as_str)
            == Some("missing-client")
        {
            assert_client_not_found(&state, command, args).await;
        } else {
            let error = dispatch(&state, command, args)
                .await
                .expect_err("require explicit account");
            assert!(
                matches!(error.kind, ErrorKind::InvalidArguments),
                "{command}"
            );
        }
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn url_preview_preserves_failure_contract() {
    let (state, data_dir) = test_state("media-url-preview-contract");

    for args in [
        json!({ "url": "not a URL", "unknownField": true }),
        json!(["not a URL"]),
    ] {
        let response = dispatch(&state, FETCH_URL_PREVIEW, args)
            .await
            .expect("URL preview failures should degrade to no preview");
        assert_eq!(response, Value::Null);
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn request_dtos_preserve_decode_error_contracts() {
    let (state, data_dir) = test_state("media-decode-contract");

    for (command, args, expected_message) in [
        (
            FETCH_MEDIA,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            FETCH_MEDIA_SOURCE,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            FETCH_URL_PREVIEW,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            FETCH_MEDIA,
            json!({ "clientId": 42, "url": "mxc://example.org/media" }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            FETCH_MEDIA,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `url`",
        ),
        (
            FETCH_EMOTICON_MEDIA,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            FETCH_EMOTICON_MEDIA,
            json!({ "clientId": "missing-client" }),
            "Invalid arguments: missing field `url`",
        ),
        (
            FETCH_EMOTICON_THUMBNAIL,
            Value::Null,
            "Invalid arguments: invalid type: null, expected struct A",
        ),
        (
            FETCH_EMOTICON_THUMBNAIL,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/emoji",
                "width": "64",
                "height": 64
            }),
            "Invalid arguments: invalid type: string \"64\", expected u32",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": 42,
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/media",
                "width": "64",
                "height": 48
            }),
            "Invalid arguments: invalid type: string \"64\", expected u32",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48,
                "method": 42
            }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!({
                "clientId": "missing-client",
                "url": "mxc://example.org/media",
                "width": 64,
                "height": 48,
                "animated": "true"
            }),
            "Invalid arguments: invalid type: string \"true\", expected a boolean",
        ),
        (
            FETCH_MEDIA_SOURCE,
            json!({ "clientId": "missing-client", "source_json": "not-json" }),
            "Invalid arguments: missing field `sourceJson`",
        ),
        (
            FETCH_URL_PREVIEW,
            json!({ "url": 42 }),
            "Invalid arguments: invalid type: integer `42`, expected a string",
        ),
        (
            FETCH_MEDIA,
            json!(["missing-client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!(["missing-client", "mxc://example.org/media", 64, 48, null]),
            "Invalid arguments: invalid length 5, expected struct A with 6 elements",
        ),
        (
            FETCH_MEDIA_SOURCE,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 2 elements",
        ),
        (
            FETCH_URL_PREVIEW,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            FETCH_MEDIA,
            json!(["missing-client", "mxc://example.org/media", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
        (
            FETCH_MEDIA_THUMBNAIL,
            json!([
                "missing-client",
                "mxc://example.org/media",
                64,
                48,
                null,
                null,
                "extra"
            ]),
            "Invalid arguments: invalid length 7, expected fewer elements in array",
        ),
        (
            FETCH_MEDIA_SOURCE,
            json!(["missing-client", "not-json", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
        (
            FETCH_URL_PREVIEW,
            json!(["not a URL", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
    ] {
        assert_invalid_arguments(&state, command, args, expected_message).await;
    }

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn response_types_preserve_serialization_contracts() {
    let response = MediaResponse {
        data: "ZGF0YQ==".to_owned(),
        mime_type: "application/octet-stream".to_owned(),
    };
    assert_eq!(
        serde_json::to_value(response).expect("media responses should serialize"),
        json!({ "data": "ZGF0YQ==", "mimeType": "application/octet-stream" })
    );

    let preview = UrlPreview {
        url: "https://www.youtube.com/watch?v=zi-Hs8I9suI".to_owned(),
        title: Some("Video".to_owned()),
        description: None,
        image_url: Some("data:image/png;base64,AAAA".to_owned()),
        site_name: Some("YouTube".to_owned()),
        author_name: None,
        embed_url: Some(
            "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?autoplay=1&rel=0&modestbranding=1"
                .to_owned(),
        ),
    };
    assert_eq!(
        serde_json::to_value(Some(preview)).expect("URL previews should serialize"),
        json!({
            "url": "https://www.youtube.com/watch?v=zi-Hs8I9suI",
            "title": "Video",
            "description": null,
            "image_url": "data:image/png;base64,AAAA",
            "site_name": "YouTube",
            "author_name": null,
            "embed_url": "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?autoplay=1&rel=0&modestbranding=1"
        })
    );
}

#[test]
fn url_preview_preserves_deserialization_contract() {
    let populated = json!({
        "url": "https://www.youtube.com/watch?v=zi-Hs8I9suI",
        "title": "Video",
        "description": "Description",
        "image_url": "data:image/png;base64,AAAA",
        "site_name": "YouTube",
        "author_name": "Author",
        "embed_url": "https://www.youtube-nocookie.com/embed/zi-Hs8I9suI?autoplay=1&rel=0&modestbranding=1"
    });
    let preview: UrlPreview = serde_json::from_value(populated.clone())
        .expect("populated URL previews should deserialize");
    assert_eq!(
        serde_json::to_value(preview).expect("populated URL previews should reserialize"),
        populated
    );

    let preview: UrlPreview = serde_json::from_value(json!({
        "url": "https://example.org/article"
    }))
    .expect("URL previews should accept omitted nullable fields");

    assert_eq!(
        serde_json::to_value(preview).expect("URL previews should reserialize"),
        json!({
            "url": "https://example.org/article",
            "title": null,
            "description": null,
            "image_url": null,
            "site_name": null,
            "author_name": null,
            "embed_url": null
        })
    );
    assert_eq!(
        serde_json::to_value(Option::<UrlPreview>::None)
            .expect("missing URL previews should serialize"),
        Value::Null
    );
}

#[tokio::test]
async fn gif_search_commands_route_correctly_and_reject_removed_command() {
    let (state, data_dir) = test_state("media-gif-search-commands");

    // Removed legacy command must be rejected as unknown.
    let removed = dispatch(
        &state,
        "fetch_authenticated_gif_search",
        json!({
            "clientId": "alice",
            "expectedBaseUrl": "https://api.klipy.com",
            "endpoint": { "kind": "categories" }
        }),
    )
    .await
    .expect_err("removed fetch_authenticated_gif_search must fail");
    assert!(matches!(removed.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        removed.message,
        "Unknown command: fetch_authenticated_gif_search"
    );

    // Auth status / set / clear require an authenticated client.
    for (command, args) in [
        (GET_GIF_SEARCH_AUTH_STATUS, json!({ "clientId": "missing" })),
        (
            SET_GIF_SEARCH_API_KEY,
            json!({
                "clientId": "missing",
                "expectedBaseUrl": "https://api.klipy.com",
                "apiKey": "secret-klipy-key-never-echoed"
            }),
        ),
        (CLEAR_GIF_SEARCH_API_KEY, json!({ "clientId": "missing" })),
    ] {
        let err = dispatch(&state, command, args)
            .await
            .expect_err("unauthenticated client must fail");
        assert!(matches!(err.kind, ErrorKind::ClientNotFound), "{command}");
        assert!(!err.message.contains("secret-klipy-key-never-echoed"));
    }

    // Unified fetch_gif_search rejects non-https URLs cleanly before network access.
    let bad_url = dispatch(
        &state,
        FETCH_GIF_SEARCH,
        json!({
            "clientId": null,
            "expectedBaseUrl": "http://api.klipy.com",
            "endpoint": { "kind": "categories" }
        }),
    )
    .await
    .expect_err("insecure URL must fail");
    assert!(matches!(bad_url.kind, ErrorKind::InvalidArguments));

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

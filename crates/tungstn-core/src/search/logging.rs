use std::time::Instant;

use crate::error::CoreError;

use super::{
    RoomCrawlCheckpoint, SearchResponse, SearchResult, SearchResultSource, SearchRouteKind,
    SearchScope,
};

#[expect(
    clippy::too_many_arguments,
    reason = "named tracing fields intentionally remain explicit at this observability boundary"
)]
pub(super) fn log_search_response(
    client_id: &str,
    route: &'static str,
    scope: &SearchScope,
    query_len: usize,
    limit: usize,
    room_count: usize,
    encrypted_room_count: usize,
    unknown_room_count: usize,
    server_room_count: usize,
    started: Instant,
    response: &SearchResponse,
) {
    let (local_result_count, server_result_count) = result_source_counts(&response.results);
    tracing::info!(
        client_id = %client_id,
        route,
        scope = search_scope_label(scope),
        query_len,
        limit,
        room_count,
        encrypted_room_count,
        unknown_room_count,
        server_room_count,
        result_count = response.results.len(),
        local_result_count,
        server_result_count,
        has_more = response.has_more,
        estimated_total = ?response.estimated_total,
        index_incomplete = response.index_incomplete,
        warning_count = response.warnings.len(),
        duration_ms = elapsed_ms(started),
        "Search messages completed"
    );
}

fn result_source_counts(results: &[SearchResult]) -> (usize, usize) {
    let mut local = 0usize;
    let mut server = 0usize;
    for result in results {
        match result.source {
            SearchResultSource::LocalE2ee => local += 1,
            SearchResultSource::Server => server += 1,
        }
    }
    (local, server)
}

pub(super) fn search_route_label(route: SearchRouteKind) -> &'static str {
    match route {
        SearchRouteKind::None => "none",
        SearchRouteKind::LocalOnly => "local_e2ee",
        SearchRouteKind::ServerOnly => "server",
        SearchRouteKind::Combined => "combined",
    }
}

pub(super) fn search_scope_label(scope: &SearchScope) -> &'static str {
    match scope {
        SearchScope::Room { .. } => "room",
        SearchScope::All => "all",
    }
}

pub(super) fn room_crawl_checkpoint_label(checkpoint: &RoomCrawlCheckpoint) -> &'static str {
    match checkpoint {
        RoomCrawlCheckpoint::Start => "start",
        RoomCrawlCheckpoint::From(_) => "from",
        RoomCrawlCheckpoint::Complete => "complete",
    }
}

pub(super) fn elapsed_ms(started: Instant) -> u128 {
    started.elapsed().as_millis()
}

pub(super) fn core_error_class(error: &CoreError) -> &'static str {
    match error {
        CoreError::ImagePreparation(_) => "image_preparation",
        CoreError::EmoticonTooLarge { .. } => "emoticon_too_large",
        CoreError::ClientNotFound(_) => "client_not_found",
        CoreError::RoomNotFound(_) => "room_not_found",
        CoreError::UserAlreadyInRoom(_) => "user_already_in_room",
        CoreError::UserAlreadyInvited(_) => "user_already_invited",
        CoreError::MatrixApi { .. } | CoreError::MatrixRateLimited { .. } => "matrix_api",
        CoreError::MediaTooLarge { .. } => "media_too_large",
        CoreError::SessionInvalidated { .. } => "session_invalidated",
        CoreError::InvalidHomeserverUrl(_) => "other",
        CoreError::PasswordChange(_) => "other",
        CoreError::PasswordReset(_) => "other",
        CoreError::SessionLifecycle(_) => "other",
        CoreError::SsoLogin(_) => "other",
        CoreError::SearchHandle(_) => "other",
        CoreError::SearchCrawler(_) => "other",
        CoreError::SearchRebuild(_) => "other",
        CoreError::SearchIndex(_) => "other",
        CoreError::Verification(_) => "other",
        CoreError::VoipExternalFocusConsentRequired { .. } => {
            "voip_external_focus_consent_required"
        }
        CoreError::VoipJoinPermissionDenied => "voip_join_permission_denied",
        CoreError::CryptoStoreMismatch(_) => "crypto",
        CoreError::Crypto(_) => "crypto",
        CoreError::Storage(_) | CoreError::StorageProtection(_) => "storage",
        CoreError::Network(_) => "network",
        CoreError::Timeout(_) => "timeout",
        CoreError::RoomJoinCancelled => "room_join_cancelled",
        CoreError::Io(_) => "io",
        CoreError::Other(_) => "other",
        CoreError::InvalidUsernameStyle(_) => "invalid_username_style",
        CoreError::InvalidPowerLevelTag(_) => "invalid_power_level_tag",
        CoreError::ProfileRateLimited { .. } => "profile_rate_limited",
        CoreError::RoomCreatedWithoutParent => "parent_space_link_failed",
        CoreError::Soundboard { .. } => "soundboard",
        CoreError::InvalidInput(_) => "invalid_input",
    }
}

pub(super) fn core_error_kind(error: &CoreError) -> Option<&str> {
    match error {
        CoreError::MatrixApi { kind, .. } => Some(kind.as_str()),
        CoreError::MatrixRateLimited { .. } => Some("M_LIMIT_EXCEEDED"),
        CoreError::MediaTooLarge { .. } => Some("M_TOO_LARGE"),
        CoreError::SessionInvalidated { .. } => Some("M_UNKNOWN_TOKEN"),
        _ => None,
    }
}

pub(super) fn core_error_code(error: &CoreError) -> Option<&str> {
    match error {
        CoreError::MatrixApi { code, .. } | CoreError::MatrixRateLimited { code, .. } => {
            code.as_deref()
        }
        _ => None,
    }
}

pub(super) fn core_error_summary(error: &CoreError) -> String {
    match error {
        CoreError::MatrixApi { kind, code, .. } => match code {
            Some(code) => format!("matrix_api:{kind}:{code}"),
            None => format!("matrix_api:{kind}"),
        },
        CoreError::MatrixRateLimited { code, .. } => match code {
            Some(code) => format!("matrix_api:M_LIMIT_EXCEEDED:{code}"),
            None => "matrix_api:M_LIMIT_EXCEEDED".to_owned(),
        },
        CoreError::MediaTooLarge { max, current, .. } => {
            format!("media_too_large:max={max}:current={current}")
        }
        CoreError::SessionInvalidated { soft_logout, .. } => {
            format!("session_invalidated:soft_logout={soft_logout}")
        }
        _ => core_error_class(error).to_owned(),
    }
}

pub(super) fn preview_body(body: &str) -> String {
    const MAX_CHARS: usize = 500;
    let mut preview = String::new();
    for (index, ch) in body.chars().enumerate() {
        if index >= MAX_CHARS {
            preview.push_str("...");
            break;
        }
        preview.push(ch);
    }
    preview
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        encryption::CryptoStoreError,
        ruma::{OwnedDeviceId, UserId},
    };

    use crate::error::{
        CoreError, HomeserverUrlError, PasswordChangeError, PasswordResetError, SearchCrawlerError,
        SearchHandleError, SearchIndexError, SearchRebuildError, SessionLifecycleError,
        SsoLoginError,
    };
    use crate::verification::VerificationError;

    use super::{core_error_class, core_error_code, core_error_kind, core_error_summary};

    #[test]
    fn typed_homeserver_url_errors_preserve_existing_log_metadata() {
        let error = CoreError::InvalidHomeserverUrl(HomeserverUrlError::RemoteHttp);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_crypto_store_mismatches_preserve_existing_log_metadata() {
        let error = CoreError::from(CryptoStoreError::MismatchedAccount {
            expected: (
                UserId::parse("@expected:example.org").expect("expected user ID"),
                OwnedDeviceId::from("EXPECTED"),
            ),
            got: (
                UserId::parse("@actual:example.org").expect("actual user ID"),
                OwnedDeviceId::from("ACTUAL"),
            ),
        });

        assert_eq!(core_error_class(&error), "crypto");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "crypto");
    }

    #[test]
    fn typed_password_change_errors_preserve_existing_log_metadata() {
        let error = CoreError::PasswordChange(PasswordChangeError::CurrentPasswordRequired);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_password_reset_errors_preserve_existing_log_metadata() {
        let error = CoreError::PasswordReset(PasswordResetError::InvalidSendAttempt);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_session_lifecycle_errors_preserve_existing_log_metadata() {
        let error = CoreError::SessionLifecycle(SessionLifecycleError::ConcurrentSyncRuntime);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_sso_login_errors_preserve_existing_log_metadata() {
        let error = CoreError::SsoLogin(SsoLoginError::MissingMatrixSession);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_verification_errors_preserve_existing_log_metadata() {
        let error = CoreError::Verification(VerificationError::PasswordRequired);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_search_handle_errors_preserve_existing_log_metadata() {
        let error = CoreError::SearchHandle(SearchHandleError::Expired);

        assert_eq!(core_error_class(&error), "other");
        assert_eq!(core_error_kind(&error), None);
        assert_eq!(core_error_code(&error), None);
        assert_eq!(core_error_summary(&error), "other");
    }

    #[test]
    fn typed_search_task_errors_preserve_existing_log_metadata() {
        for error in [
            CoreError::SearchCrawler(SearchCrawlerError::ShutdownTimeout { timeout_ms: 0 }),
            CoreError::SearchRebuild(SearchRebuildError::JobNotFound),
            CoreError::SearchIndex(SearchIndexError::IndexedEventRowMissing),
        ] {
            assert_eq!(core_error_class(&error), "other");
            assert_eq!(core_error_kind(&error), None);
            assert_eq!(core_error_code(&error), None);
            assert_eq!(core_error_summary(&error), "other");
        }
    }
}

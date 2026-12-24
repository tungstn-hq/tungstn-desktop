use std::sync::Arc;

use crate::client::ClientId;
use crate::verification::VerificationError;
use matrix_sdk::ruma::api::error::{
    Error as MatrixApiError, ErrorBody, ErrorKind as MatrixErrorKind, RetryAfter,
};
use matrix_sdk::{encryption::CryptoStoreError, media::MediaError};

fn matrix_client_error_message(error: &MatrixApiError) -> String {
    match &error.body {
        ErrorBody::Standard(body) => body.message.clone(),
        _ => error.to_string(),
    }
}

pub(crate) fn matrix_client_error(error: &MatrixApiError) -> CoreError {
    let msg = matrix_client_error_message(error);

    if let Some(MatrixErrorKind::UnknownToken(data)) = error.error_kind() {
        return CoreError::session_invalidated(data.soft_logout, msg);
    }

    if let Some(MatrixErrorKind::LimitExceeded(details)) = error.error_kind()
        && let Some(retry_after) = &details.retry_after
    {
        let delay = match retry_after {
            RetryAfter::Delay(delay) => *delay,
            RetryAfter::DateTime(time) => time
                .duration_since(std::time::SystemTime::now())
                .unwrap_or_default(),
        };
        return CoreError::MatrixRateLimited {
            code: Some(error.status_code.as_u16().to_string()),
            msg,
            retry_after_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
        };
    }

    let kind = error
        .error_kind()
        .map(|kind| kind.errcode().to_string())
        .unwrap_or_else(|| "M_UNKNOWN".to_string());

    CoreError::matrix_api(kind, Some(error.status_code.as_u16().to_string()), msg)
}

#[derive(Debug, thiserror::Error)]
pub enum HomeserverUrlError {
    #[error("{0}")]
    Parse(#[from] url::ParseError),

    #[error("Enter a full Matrix ID, a server name, or an HTTPS URL.")]
    InvalidAccountOrServer,

    #[error(
        "An email address cannot identify your Matrix server. Enter your full Matrix ID or your account provider's server address."
    )]
    EmailNeedsServer,

    #[error("Use a server URL without a username, password, query, or fragment.")]
    UrlCredentialsOrParameters,

    #[error("Use HTTPS for your server.")]
    RemoteHttp,

    #[error("A public server hostname is required.")]
    NonPublicHost,

    #[error("Unsupported URL scheme: {scheme}. Only HTTPS is allowed.")]
    UnsupportedScheme { scheme: String },

    #[error("Connections to private/loopback IP addresses are not allowed.")]
    PrivateOrLoopbackIpv4,

    #[error("Connections to loopback/unspecified IPv6 addresses are not allowed.")]
    LoopbackOrUnspecifiedIpv6,
}

#[derive(Debug, thiserror::Error)]
pub enum PasswordChangeError {
    #[error("Current password is required")]
    CurrentPasswordRequired,

    #[error("New password is required")]
    NewPasswordRequired,

    #[error("Not logged in")]
    NotLoggedIn,

    #[error(
        "Password change was accepted by the homeserver, but Tungstn could not sign in with the \
         new password."
    )]
    VerificationLogin {
        #[source]
        source: matrix_sdk::Error,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum PasswordResetError {
    #[error("Invalid send attempt")]
    InvalidSendAttempt,

    #[error("{message}")]
    Authentication {
        message: String,
        #[source]
        source: matrix_sdk::HttpError,
    },

    #[error("Password reset token validation failed (HTTP {status})")]
    TokenValidation {
        status: reqwest::StatusCode,
        body: String,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum SessionLifecycleError {
    #[error("Client not found: {client_id}")]
    ClientNotFound { client_id: String },

    #[error("Client session changed while starting sync")]
    SessionChangedWhileStartingSync,

    #[error("Sync service belongs to another client session")]
    SyncServiceForAnotherSession,

    #[error("Another sync runtime was registered concurrently")]
    ConcurrentSyncRuntime,

    #[error("Sync runtime was stopped before activation")]
    SyncRuntimeStoppedBeforeActivation,

    #[error("sync supervisor channel closed")]
    SupervisorChannelClosed,

    #[error("Client session changed while logging out")]
    SessionChangedWhileLoggingOut,
}

#[derive(Debug, thiserror::Error)]
pub enum SsoLoginError {
    #[error("SSO login did not return a Matrix session")]
    MissingMatrixSession,
}

#[derive(Debug, thiserror::Error)]
pub enum SearchHandleError {
    #[error("Search handle expired")]
    Expired,

    #[error("Search handle does not belong to this client")]
    ClientMismatch,
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum SearchCrawlerError {
    #[error("{message}")]
    RetirementFailed { message: Arc<str> },

    #[error("Search crawler retirement monitor stopped before reporting completion")]
    RetirementMonitorStopped,

    #[error("Search crawler task did not stop within {timeout_ms} ms")]
    ShutdownTimeout { timeout_ms: u128 },
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum SearchRebuildError {
    #[error("Search index rebuild stopped before its owner started it")]
    OwnerStoppedBeforeStart,

    #[error("Search index job not found")]
    JobNotFound,

    #[error("{message}")]
    DriverFailed { message: Arc<str> },

    #[error("Search index rebuild did not stop within {timeout_ms} ms")]
    ShutdownTimeout { timeout_ms: u128 },
}

#[derive(Debug, thiserror::Error)]
pub enum SearchIndexError {
    #[error("Indexed event row was not written")]
    IndexedEventRowMissing,
}

#[derive(Debug, thiserror::Error)]
pub enum StorageProtectionError {
    #[error("Another Tungstn instance is already using this profile")]
    ProfileLocked,

    #[error("Cannot authenticate protected account storage")]
    KeyMismatch,

    #[error("Unexpected profile file type, owner or link")]
    InvalidProfilePermissions,

    #[error("Encrypted database failed integrity check")]
    DatabaseIntegrityFailed,

    #[error("Protected storage is not available")]
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageFailureKind {
    ProfileLocked,
    KeyMismatch,
    DatabaseReadonly { sqlite_code: Option<i32> },
    DatabaseCorrupt { sqlite_code: Option<i32> },
    DatabaseError { sqlite_code: Option<i32> },
    StoragePermissions,
    StorageError,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PowerLevelTagError {
    #[error("Duplicate power level tag for level {level}")]
    DuplicateLevel { level: i64 },
    #[error("Power level tag name cannot be empty")]
    EmptyName,
    #[error("Power level {level} is outside the valid Matrix range")]
    LevelOutOfRange { level: i64 },
    #[error("Power level tag color must be a #RRGGBB hex value")]
    InvalidColor,
    #[error("Power level tag icon must be a valid mxc:// URI or up to 8 emoji")]
    InvalidIcon,
    #[error("Role icon images cannot exceed 8 MiB")]
    IconTooLarge { max: u64, current: u64 },
    #[error("You cannot edit room role names")]
    Forbidden,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SoundboardErrorCode {
    PolicyDisabled,
    ExternalSoundsDisallowed,
    PublishDataDenied,
    PayloadTooLarge,
    UnsupportedAudio,
    HashMismatch,
    StateLimitExceeded,
}

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("{0}")]
    InvalidUsernameStyle(&'static str),

    #[error("{0}")]
    InvalidPowerLevelTag(#[from] PowerLevelTagError),

    #[error("Profile lookup is rate limited")]
    ProfileRateLimited { retry_after_ms: u64 },

    #[error("{0}")]
    ImagePreparation(#[from] tungstn_image_upload::PreparationError),

    #[error("Emoji and sticker images cannot exceed 8 MiB")]
    EmoticonTooLarge { max: u64, current: u64 },

    #[error("client not found: {0}")]
    ClientNotFound(ClientId),

    #[error("Room was created, but could not be added to the parent space")]
    RoomCreatedWithoutParent,

    #[error("room not found: {0}")]
    RoomNotFound(String),

    #[error("user is already in the room: {0}")]
    UserAlreadyInRoom(String),

    #[error("user has already been invited to the room: {0}")]
    UserAlreadyInvited(String),

    #[error("matrix API error ({kind}): {msg}")]
    MatrixApi {
        kind: String,
        code: Option<String>,
        msg: String,
    },

    #[error("matrix API error (M_LIMIT_EXCEEDED): {msg}")]
    MatrixRateLimited {
        code: Option<String>,
        msg: String,
        retry_after_ms: u64,
    },

    #[error("{msg}")]
    MediaTooLarge { max: u64, current: u64, msg: String },

    #[error("session invalidated (soft_logout={soft_logout}): {msg}")]
    SessionInvalidated { soft_logout: bool, msg: String },

    #[error("{0}")]
    InvalidHomeserverUrl(#[from] HomeserverUrlError),

    #[error("{0}")]
    PasswordChange(#[from] PasswordChangeError),

    #[error("{0}")]
    PasswordReset(#[from] PasswordResetError),

    #[error("{0}")]
    SessionLifecycle(#[from] SessionLifecycleError),

    #[error("{0}")]
    SsoLogin(#[from] SsoLoginError),

    #[error("{0}")]
    SearchHandle(#[from] SearchHandleError),

    #[error("{0}")]
    SearchCrawler(#[from] SearchCrawlerError),

    #[error("{0}")]
    SearchRebuild(#[from] SearchRebuildError),

    #[error("{0}")]
    SearchIndex(#[from] SearchIndexError),

    #[error("{0}")]
    Verification(#[from] VerificationError),

    #[error("External voice server requires approval before joining: {focus_origin}")]
    VoipExternalFocusConsentRequired { focus_origin: String },

    #[error("You do not have permission to join voice in this room")]
    VoipJoinPermissionDenied,

    #[error("{message}")]
    Soundboard {
        code: SoundboardErrorCode,
        message: String,
    },

    #[error("{0}")]
    InvalidInput(String),

    #[error("{0}")]
    CryptoStoreMismatch(#[source] CryptoStoreError),

    #[error("crypto error: {0}")]
    Crypto(String),

    #[error(transparent)]
    Storage(#[from] rusqlite::Error),

    #[error("{0}")]
    StorageProtection(#[from] StorageProtectionError),

    #[error("network error: {0}")]
    Network(String),

    #[error("request timed out: {0}")]
    Timeout(String),

    #[error("Join cancelled.")]
    RoomJoinCancelled,

    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

pub type Result<T> = std::result::Result<T, CoreError>;

impl CoreError {
    pub fn msg(message: impl Into<String>) -> Self {
        Self::Other(anyhow::anyhow!(message.into()))
    }

    pub fn soundboard(code: SoundboardErrorCode, message: impl Into<String>) -> Self {
        Self::Soundboard {
            code,
            message: message.into(),
        }
    }

    fn matrix_api(kind: String, code: Option<String>, msg: String) -> Self {
        Self::MatrixApi { kind, code, msg }
    }

    pub fn media_too_large(max: u64, current: u64, msg: impl Into<String>) -> Self {
        Self::MediaTooLarge {
            max,
            current,
            msg: msg.into(),
        }
    }

    pub fn session_invalidated(soft_logout: bool, msg: impl Into<String>) -> Self {
        Self::SessionInvalidated {
            soft_logout,
            msg: msg.into(),
        }
    }

    pub fn session_invalidation(&self) -> Option<(bool, &str)> {
        match self {
            Self::SessionInvalidated { soft_logout, msg } => Some((*soft_logout, msg.as_str())),
            _ => None,
        }
    }

    pub(crate) fn is_crypto_store_mismatch(&self) -> bool {
        matches!(self, Self::CryptoStoreMismatch(_))
    }

    pub fn classify_storage_startup_failure(&self) -> StorageFailureKind {
        match self {
            Self::StorageProtection(StorageProtectionError::ProfileLocked) => {
                StorageFailureKind::ProfileLocked
            }
            Self::StorageProtection(StorageProtectionError::KeyMismatch) => {
                StorageFailureKind::KeyMismatch
            }
            Self::StorageProtection(StorageProtectionError::InvalidProfilePermissions) => {
                StorageFailureKind::StoragePermissions
            }
            Self::StorageProtection(StorageProtectionError::DatabaseIntegrityFailed) => {
                StorageFailureKind::DatabaseCorrupt { sqlite_code: None }
            }
            Self::Storage(rusqlite::Error::SqliteFailure(sqlite_err, _)) => match sqlite_err.code {
                rusqlite::ErrorCode::ReadOnly => StorageFailureKind::DatabaseReadonly {
                    sqlite_code: Some(sqlite_err.extended_code),
                },
                rusqlite::ErrorCode::DatabaseCorrupt => StorageFailureKind::DatabaseCorrupt {
                    sqlite_code: Some(sqlite_err.extended_code),
                },
                rusqlite::ErrorCode::NotADatabase => StorageFailureKind::KeyMismatch,
                _ => StorageFailureKind::DatabaseError {
                    sqlite_code: Some(sqlite_err.extended_code),
                },
            },
            Self::Storage(_) => StorageFailureKind::DatabaseError { sqlite_code: None },
            Self::Io(io_err) => match io_err.kind() {
                std::io::ErrorKind::WouldBlock => StorageFailureKind::ProfileLocked,
                std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => {
                    StorageFailureKind::StoragePermissions
                }
                _ => StorageFailureKind::StorageError,
            },
            _ => StorageFailureKind::StorageError,
        }
    }
}

impl From<matrix_sdk::Error> for CoreError {
    fn from(error: matrix_sdk::Error) -> Self {
        if let Some(client_error) = error.as_client_api_error() {
            return matrix_client_error(client_error);
        }

        match error {
            matrix_sdk::Error::Http(error) => Self::from(*error),
            matrix_sdk::Error::CryptoStoreError(error) => Self::from(*error),
            matrix_sdk::Error::Media(MediaError::MediaTooLargeToUpload { max, current }) => {
                let max = u64::from(max);
                let current = u64::from(current);
                Self::media_too_large(
                    max,
                    current,
                    format!(
                        "The provided media is too large to upload. Maximum upload file size is {max} bytes, tried to upload {current} bytes"
                    ),
                )
            }
            matrix_sdk::Error::OlmError(error) => Self::Crypto(error.to_string()),
            matrix_sdk::Error::MegolmError(error) => Self::Crypto(error.to_string()),
            matrix_sdk::Error::StateStore(error) => Self::from(*error),
            other => Self::Other(anyhow::Error::new(other)),
        }
    }
}

fn error_source_chain_has_timeout(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut source = error.source();
    while let Some(err) = source {
        if err
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::TimedOut)
            || err.downcast_ref::<tokio::time::error::Elapsed>().is_some()
        {
            return true;
        }
        source = err.source();
    }
    false
}

fn error_source_chain_is_size_limit(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut source = error.source();
    while let Some(err) = source {
        let message = err.to_string();
        if message == "Response exceeds size limit" || message == "length limit exceeded" {
            return true;
        }
        source = err.source();
    }
    false
}

fn error_source_chain_is_connection_interrupted(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut source = error.source();
    while let Some(err) = source {
        if err.downcast_ref::<std::io::Error>().is_some_and(|io| {
            matches!(
                io.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
                    | std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::UnexpectedEof
            )
        }) {
            return true;
        }
        source = err.source();
    }
    false
}

fn format_reqwest_error(error: reqwest::Error) -> String {
    if error.is_timeout() || error_source_chain_has_timeout(&error) {
        return "Request timed out".to_owned();
    }
    if error.is_connect() || error.is_dns() {
        return "Could not connect to server".to_owned();
    }
    if error.is_decode() || error.is_body() {
        if error_source_chain_is_size_limit(&error) {
            return "Response exceeds size limit".to_owned();
        }
        if error.is_decode() {
            return "Could not read server response".to_owned();
        }
        return "Connection interrupted while reading response".to_owned();
    }
    if error.is_request() && error_source_chain_is_connection_interrupted(&error) {
        return "Connection to server was interrupted".to_owned();
    }
    error.without_url().to_string()
}

impl From<matrix_sdk::HttpError> for CoreError {
    fn from(error: matrix_sdk::HttpError) -> Self {
        if let Some(client_error) = error.as_client_api_error() {
            return matrix_client_error(client_error);
        }

        match error {
            matrix_sdk::HttpError::Reqwest(error) => Self::Network(format_reqwest_error(error)),
            other => Self::Other(anyhow::Error::new(other)),
        }
    }
}

impl From<matrix_sdk::StoreError> for CoreError {
    fn from(error: matrix_sdk::StoreError) -> Self {
        match error {
            matrix_sdk::StoreError::Encryption(error) => Self::Crypto(error.to_string()),
            other => Self::Storage(rusqlite::Error::ToSqlConversionFailure(Box::new(other))),
        }
    }
}

impl From<reqwest::Error> for CoreError {
    fn from(error: reqwest::Error) -> Self {
        Self::Network(format_reqwest_error(error))
    }
}

impl From<serde_json::Error> for CoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<url::ParseError> for CoreError {
    fn from(error: url::ParseError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk::ClientBuildError> for CoreError {
    fn from(error: matrix_sdk::ClientBuildError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk::ruma::IdParseError> for CoreError {
    fn from(error: matrix_sdk::ruma::IdParseError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<mime::FromStrError> for CoreError {
    fn from(error: mime::FromStrError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk::NotificationSettingsError> for CoreError {
    fn from(error: matrix_sdk::NotificationSettingsError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk_ui::timeline::Error> for CoreError {
    fn from(error: matrix_sdk_ui::timeline::Error) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk_ui::room_list_service::Error> for CoreError {
    fn from(error: matrix_sdk_ui::room_list_service::Error) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk_ui::sync_service::Error> for CoreError {
    fn from(error: matrix_sdk_ui::sync_service::Error) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

impl From<matrix_sdk::encryption::CryptoStoreError> for CoreError {
    fn from(error: CryptoStoreError) -> Self {
        match error {
            error @ CryptoStoreError::MismatchedAccount { .. } => Self::CryptoStoreMismatch(error),
            other => Self::Crypto(other.to_string()),
        }
    }
}

impl From<matrix_sdk::encryption::identities::RequestVerificationError> for CoreError {
    fn from(error: matrix_sdk::encryption::identities::RequestVerificationError) -> Self {
        Self::Other(anyhow::Error::new(error))
    }
}

#[cfg(test)]
mod tests {
    use super::{CoreError, PasswordChangeError, PasswordResetError};

    #[tokio::test]
    async fn reqwest_error_conversion_strips_url_and_query_string() {
        #[expect(
            clippy::disallowed_methods,
            reason = "Unit test constructs a local https_only client to verify CoreError URL redaction without connecting"
        )]
        let client = reqwest::Client::builder()
            .https_only(true)
            .build()
            .expect("build https-only reqwest client");
        let err = client
            .get("http://secret-hs.internal/reset?token=syt_super_secret")
            .send()
            .await
            .expect_err("https_only client must reject http URL");

        let core_err = CoreError::from(err);
        let rendered = core_err.to_string();
        assert!(matches!(core_err, CoreError::Network(_)));
        assert!(
            !rendered.contains("secret-hs.internal"),
            "rendered={rendered}"
        );
        assert!(
            !rendered.contains("syt_super_secret"),
            "rendered={rendered}"
        );
    }

    #[tokio::test]
    async fn reqwest_timeout_error_maps_to_clear_message_without_leaking_url() {
        use std::time::Duration;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local listener");
        let addr = listener.local_addr().expect("listener address");
        let hold_open = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.expect("accept connection");
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        #[expect(
            clippy::disallowed_methods,
            reason = "Unit test constructs a local client with a short timeout to exercise timeout formatting"
        )]
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(50))
            .build()
            .expect("build timeout test client");
        let err = client
            .get(format!(
                "http://{addr}/_matrix/client/v1/rooms/!space:example.org/hierarchy?access_token=syt_timeout_secret"
            ))
            .send()
            .await
            .expect_err("stalled server must time out");

        let core_err = CoreError::from(err);
        let rendered = core_err.to_string();
        assert!(
            matches!(&core_err, CoreError::Network(msg) if msg == "Request timed out"),
            "unexpected core_err: {core_err:?}"
        );
        assert!(!rendered.contains("127.0.0.1"), "rendered={rendered}");
        assert!(
            !rendered.contains("syt_timeout_secret"),
            "rendered={rendered}"
        );

        hold_open.abort();
    }

    #[tokio::test]
    async fn reqwest_connect_error_via_http_error_maps_to_clear_message_without_leaking_url() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let addr = listener.local_addr().expect("listener address");
        drop(listener);

        #[expect(
            clippy::disallowed_methods,
            reason = "Unit test constructs a local client targeting a closed loopback port to exercise connect error formatting"
        )]
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("build connect test client");
        let err = client
            .get(format!(
                "http://{addr}/secret-path?token=syt_connect_secret"
            ))
            .send()
            .await
            .expect_err("closed port must reject connection");

        let core_err = CoreError::from(matrix_sdk::HttpError::Reqwest(err));
        let rendered = core_err.to_string();
        assert!(
            matches!(&core_err, CoreError::Network(msg) if msg == "Could not connect to server"),
            "unexpected core_err: {core_err:?}"
        );
        assert!(!rendered.contains("127.0.0.1"), "rendered={rendered}");
        assert!(
            !rendered.contains("syt_connect_secret"),
            "rendered={rendered}"
        );
    }

    #[tokio::test]
    async fn reqwest_response_size_limit_error_preserves_size_limit_message_without_url() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local listener");
        let addr = listener.local_addr().expect("listener address");
        let server = tokio::spawn(async move {
            let (mut peer, _) = listener.accept().await.expect("accept connection");
            let mut request = [0_u8; 2048];
            let _ = peer.read(&mut request).await;
            let _ = peer
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789",
                )
                .await;
        });

        #[expect(
            clippy::disallowed_methods,
            reason = "Unit test constructs a local client with a response size limit to exercise decode limit formatting"
        )]
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .request_body_policy(|_| Some(4))
            .build()
            .expect("build size limit test client");
        let err = client
            .get(format!("http://{addr}/large?token=syt_limit_secret"))
            .send()
            .await
            .expect_err("oversized response must be rejected");

        let core_err = CoreError::from(err);
        let rendered = core_err.to_string();
        assert!(
            matches!(&core_err, CoreError::Network(msg) if msg == "Response exceeds size limit"),
            "unexpected core_err: {core_err:?}"
        );
        assert!(!rendered.contains("127.0.0.1"), "rendered={rendered}");
        assert!(
            !rendered.contains("syt_limit_secret"),
            "rendered={rendered}"
        );

        let _ = server.await;
    }

    #[test]
    fn password_errors_omit_raw_source_and_http_bodies_from_display() {
        let reset = PasswordResetError::TokenValidation {
            status: reqwest::StatusCode::FORBIDDEN,
            body: "secret-upstream-response-body".to_owned(),
        };
        let reset_text = reset.to_string();
        assert_eq!(
            reset_text,
            "Password reset token validation failed (HTTP 403 Forbidden)"
        );
        assert!(!reset_text.contains("secret-upstream-response-body"));

        let change = PasswordChangeError::VerificationLogin {
            source: matrix_sdk::Error::UnknownError(Box::new(std::io::Error::other(
                "https://hs.internal/_matrix/client/v3/login?secret=123",
            ))),
        };
        let change_text = change.to_string();
        assert_eq!(
            change_text,
            "Password change was accepted by the homeserver, but Tungstn could not sign in with \
             the new password."
        );
        assert!(!change_text.contains("hs.internal"));
        assert!(!change_text.contains("secret=123"));
        assert!(std::error::Error::source(&change).is_some());
    }

    #[test]
    fn matrix_client_error_preserves_retry_after_ms_for_limit_exceeded() {
        use matrix_sdk::ruma::api::error::{
            Error as MatrixApiError, ErrorBody, ErrorKind as MatrixErrorKind,
            LimitExceededErrorData, RetryAfter, StandardErrorBody,
        };
        use std::time::Duration;

        let mut details = LimitExceededErrorData::new();
        details.retry_after = Some(RetryAfter::Delay(Duration::from_millis(4_200)));
        let api_error = MatrixApiError::new(
            reqwest::StatusCode::TOO_MANY_REQUESTS,
            ErrorBody::Standard(StandardErrorBody::new(
                MatrixErrorKind::LimitExceeded(details),
                "Too many requests".to_owned(),
            )),
        );

        let core_err = super::matrix_client_error(&api_error);
        assert!(matches!(
            core_err,
            CoreError::MatrixRateLimited {
                code: Some(ref code),
                retry_after_ms: 4_200,
                ..
            } if code == "429"
        ));
    }
}

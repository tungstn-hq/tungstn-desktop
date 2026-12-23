use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc, time::Duration};

use matrix_sdk::{
    BoxFuture, Client as MatrixClient, SharedObservable, ThreadingSupport, TransmissionProgress,
    config::RequestConfig,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    media::{DefaultMediaFetcher, MediaFetcher, MediaFormat, MediaRequestParameters},
    sliding_sync::VersionBuilder as SlidingSyncVersionBuilder,
};
use matrix_sdk_base::crypto::CollectStrategy;

use super::homeserver::validate_homeserver_base_url;
use crate::error::Result;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AuthenticationClientStore {
    InMemory,
    Sqlite(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AuthenticationClientBuildRequest {
    pub(crate) homeserver_url: url::Url,
    pub(crate) store: AuthenticationClientStore,
    discover: bool,
    transfer_identity: bool,
}

impl AuthenticationClientBuildRequest {
    pub(crate) fn in_memory(homeserver_url: url::Url) -> Self {
        Self {
            homeserver_url,
            store: AuthenticationClientStore::InMemory,
            discover: false,
            transfer_identity: false,
        }
    }

    pub(crate) fn discovery(server_url: url::Url) -> Self {
        Self {
            homeserver_url: server_url,
            store: AuthenticationClientStore::InMemory,
            discover: true,
            transfer_identity: false,
        }
    }

    pub(crate) fn sqlite(homeserver_url: url::Url, store_path: PathBuf) -> Self {
        Self {
            homeserver_url,
            store: AuthenticationClientStore::Sqlite(store_path),
            discover: false,
            transfer_identity: false,
        }
    }

    /// QR imports an existing identity. Never create account keys or a backup
    /// while this isolated client is still an unadopted candidate.
    pub(crate) fn qr_candidate(homeserver_url: url::Url, store_path: PathBuf) -> Self {
        Self {
            transfer_identity: true,
            ..Self::sqlite(homeserver_url, store_path)
        }
    }

    pub(crate) fn encryption_settings(&self) -> EncryptionSettings {
        let mut settings = sqlite_encryption_settings();
        if self.transfer_identity {
            settings.auto_enable_cross_signing = false;
            settings.auto_enable_backups = false;
        }
        settings
    }
}

pub(crate) type AuthenticationClientBuildFuture =
    Pin<Box<dyn Future<Output = Result<MatrixClient>> + Send + 'static>>;

pub(crate) trait AuthenticationClientFactory: Send + Sync {
    fn build(&self, request: AuthenticationClientBuildRequest) -> AuthenticationClientBuildFuture;
}

#[derive(Debug, Default)]
pub(crate) struct SdkAuthenticationClientFactory;

const DEFAULT_REQUEST_RETRY_LIMIT: usize = 3;
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const HTTP2_KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(10);
const HTTP2_KEEP_ALIVE_TIMEOUT: Duration = Duration::from_secs(5);
const MEDIA_THUMBNAIL_TIMEOUT: Duration = Duration::from_secs(15);
const MEDIA_FILE_TIMEOUT: Duration = Duration::from_secs(120);

static DEFAULT_MEDIA_FETCHER: DefaultMediaFetcher = DefaultMediaFetcher;

/// Single-shot media fetcher with bounded per-format HTTP timeouts.
///
/// Replaces the SDK's unbounded media timeout and disables automatic retries
/// so unreachable federated media fails fast instead of stalling queues.
#[derive(Debug, Default)]
pub(crate) struct BoundedMediaFetcher;

impl BoundedMediaFetcher {
    pub(crate) fn request_config_for(format: &MediaFormat) -> RequestConfig {
        let timeout = match format {
            MediaFormat::Thumbnail(_) => MEDIA_THUMBNAIL_TIMEOUT,
            MediaFormat::File => MEDIA_FILE_TIMEOUT,
        };
        RequestConfig::new().timeout(timeout).disable_retry()
    }
}

impl MediaFetcher for BoundedMediaFetcher {
    fn fetch_media_content<'a>(
        &'a self,
        client: &'a MatrixClient,
        request: &'a MediaRequestParameters,
        progress: Option<SharedObservable<TransmissionProgress>>,
    ) -> BoxFuture<'a, std::result::Result<Vec<u8>, matrix_sdk::Error>> {
        let request_config = Self::request_config_for(&request.format);
        self.fetch_media_content_with_config(client, request, request_config, progress)
    }

    fn fetch_media_content_with_config<'a>(
        &'a self,
        client: &'a MatrixClient,
        request: &'a MediaRequestParameters,
        request_config: RequestConfig,
        progress: Option<SharedObservable<TransmissionProgress>>,
    ) -> BoxFuture<'a, std::result::Result<Vec<u8>, matrix_sdk::Error>> {
        DEFAULT_MEDIA_FETCHER.fetch_media_content_with_config(
            client,
            request,
            request_config,
            progress,
        )
    }
}

fn sdk_request_config() -> RequestConfig {
    RequestConfig::new()
        .retry_limit(DEFAULT_REQUEST_RETRY_LIMIT)
        .timeout(DEFAULT_REQUEST_TIMEOUT)
}

fn room_key_recipient_strategy() -> CollectStrategy {
    // Match Element's verified-user safeguard. The SDK remains the sole owner
    // of recipient collection and reports any required remediation by wedging
    // the exact send-queue entry.
    CollectStrategy::ErrorOnVerifiedUserProblem
}

fn client_threading_support() -> ThreadingSupport {
    // Match TimelineManager's MSC3771 threaded read receipts so RoomEventCache
    // does not count threaded replies into room-level unread fallbacks that
    // ReceiptThread::Thread receipts can never clear.
    ThreadingSupport::Enabled {
        with_subscriptions: false,
    }
}

pub(super) fn sqlite_encryption_settings() -> EncryptionSettings {
    EncryptionSettings {
        auto_enable_cross_signing: true,
        backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
        auto_enable_backups: true,
    }
}

impl AuthenticationClientFactory for SdkAuthenticationClientFactory {
    fn build(&self, request: AuthenticationClientBuildRequest) -> AuthenticationClientBuildFuture {
        Box::pin(async move {
            let encryption_settings = request.encryption_settings();
            validate_homeserver_base_url(request.homeserver_url.as_str())?;
            let http = crate::net::ssrf::public_client_builder()
                .user_agent("matrix-rust-sdk")
                .timeout(DEFAULT_REQUEST_TIMEOUT)
                .http2_keep_alive_interval(HTTP2_KEEP_ALIVE_INTERVAL)
                .http2_keep_alive_timeout(HTTP2_KEEP_ALIVE_TIMEOUT)
                .http2_keep_alive_while_idle(true)
                .build()?;
            let builder = MatrixClient::builder()
                .http_client(http)
                .request_config(sdk_request_config())
                .media_fetcher(Arc::new(BoundedMediaFetcher))
                .handle_refresh_tokens()
                // Let SDK LatestEvents recover previews when the cached timeline is empty.
                .with_enable_automatic_back_pagination(true)
                .with_threading_support(client_threading_support())
                .with_room_key_recipient_strategy(room_key_recipient_strategy());
            let builder = if request.discover {
                builder
                    .server_name_or_homeserver_url(request.homeserver_url.as_str())
                    // Avoid a request to the delegated URL until we validate it.
                    .sliding_sync_version_builder(SlidingSyncVersionBuilder::Unstable)
            } else {
                builder.homeserver_url(&request.homeserver_url)
            };
            let builder = match request.store {
                AuthenticationClientStore::InMemory => builder,
                // Keep default `SqliteStoreConfig` (`convert_to_incremental_auto_vacuum = false`);
                // see `storage_protection::set_database_key` before enabling `VACUUM INTO` compaction.
                AuthenticationClientStore::Sqlite(store_path) => builder
                    .sqlite_store(store_path, None)
                    .with_encryption_settings(encryption_settings),
            };

            let client = builder.build().await?;
            if request.discover {
                validate_homeserver_base_url(client.homeserver().as_str())?;
            }
            Ok(client)
        })
    }
}

#[cfg(test)]
mod discovery_tests;

#[cfg(test)]
mod encryption_policy_tests;

#[cfg(test)]
mod tests {
    use std::iter;

    use matrix_sdk::{
        QueueWedgeError,
        ruma::{TransactionId, room_id},
    };
    use matrix_sdk_base::crypto::{
        CrossSigningKeyExport, EncryptionSettings as RoomEncryptionSettings, LocalTrust, OlmError,
        OlmMachine,
    };
    use matrix_sdk_test::test_json::keys_query_sets::VerificationViolationTestData;

    use super::*;

    #[test]
    fn client_network_and_encrypted_recipient_policy_are_bounded_and_explicit() {
        assert_eq!(DEFAULT_REQUEST_RETRY_LIMIT, 3);
        assert_eq!(DEFAULT_REQUEST_TIMEOUT, Duration::from_secs(30));
        assert_eq!(HTTP2_KEEP_ALIVE_INTERVAL, Duration::from_secs(10));
        assert_eq!(HTTP2_KEEP_ALIVE_TIMEOUT, Duration::from_secs(5));
        assert_eq!(MEDIA_THUMBNAIL_TIMEOUT, Duration::from_secs(15));
        assert_eq!(MEDIA_FILE_TIMEOUT, Duration::from_secs(120));
        assert!(matches!(
            room_key_recipient_strategy(),
            CollectStrategy::ErrorOnVerifiedUserProblem
        ));
        assert!(matches!(
            client_threading_support(),
            ThreadingSupport::Enabled {
                with_subscriptions: false
            }
        ));
    }

    #[test]
    fn bounded_media_fetcher_configures_single_shot_per_format_timeouts() {
        use matrix_sdk::{
            media::{MediaFormat, MediaThumbnailSettings},
            ruma::uint,
        };

        let thumb_config = BoundedMediaFetcher::request_config_for(&MediaFormat::Thumbnail(
            MediaThumbnailSettings::new(uint!(96), uint!(96)),
        ));
        let thumb_debug = format!("{thumb_config:?}");
        assert!(
            thumb_debug.contains("timeout: Some(15s)"),
            "thumb_debug={thumb_debug}"
        );
        assert!(
            thumb_debug.contains("retry_limit: 0"),
            "thumb_debug={thumb_debug}"
        );

        let file_config = BoundedMediaFetcher::request_config_for(&MediaFormat::File);
        let file_debug = format!("{file_config:?}");
        assert!(
            file_debug.contains("timeout: Some(120s)"),
            "file_debug={file_debug}"
        );
        assert!(
            file_debug.contains("retry_limit: 0"),
            "file_debug={file_debug}"
        );
    }

    #[tokio::test]
    async fn bounded_media_fetcher_performs_single_attempt_on_502_with_retry_client() {
        use matrix_sdk::{
            media::{MediaFormat, MediaRequestParameters, MediaThumbnailSettings},
            ruma::{api::MatrixVersion, events::room::MediaSource, owned_mxc_uri, uint},
            test_utils::mocks::MatrixMockServer,
        };
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .on_builder(|builder| {
                builder
                    .request_config(RequestConfig::new().retry_limit(3))
                    .media_fetcher(Arc::new(BoundedMediaFetcher))
            })
            .build()
            .await;

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/remote.example/thumb502",
            ))
            .respond_with(ResponseTemplate::new(502).set_body_string("Bad Gateway"))
            .expect(1)
            .mount(&server)
            .await;

        let thumb_request = MediaRequestParameters {
            source: MediaSource::Plain(owned_mxc_uri!("mxc://remote.example/thumb502")),
            format: MediaFormat::Thumbnail(MediaThumbnailSettings::new(uint!(96), uint!(96))),
        };
        client
            .media()
            .get_media_content(&thumb_request, false)
            .await
            .expect_err("502 thumbnail fetch should fail after one attempt");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/remote.example/file502",
            ))
            .respond_with(ResponseTemplate::new(502).set_body_string("Bad Gateway"))
            .expect(1)
            .mount(&server)
            .await;

        let file_request = MediaRequestParameters {
            source: MediaSource::Plain(owned_mxc_uri!("mxc://remote.example/file502")),
            format: MediaFormat::File,
        };
        client
            .media()
            .get_media_content(&file_request, false)
            .await
            .expect_err("502 file fetch should fail after one attempt");
    }

    #[test]
    fn persistent_clients_enable_sdk_crypto_automation() {
        let settings = sqlite_encryption_settings();

        assert!(settings.auto_enable_cross_signing);
        assert_eq!(
            settings.backup_download_strategy,
            BackupDownloadStrategy::AfterDecryptionFailure
        );
        assert!(settings.auto_enable_backups);
    }

    async fn verified_recipient_fixture() -> OlmMachine {
        use VerificationViolationTestData as DataSet;

        let machine = OlmMachine::new(DataSet::own_id(), "LOCAL".into()).await;
        machine
            .mark_request_as_sent(&TransactionId::new(), &DataSet::own_keys_query_response_1())
            .await
            .expect("SDK accepts the local cross-signing identity");
        machine
            .import_cross_signing_keys(CrossSigningKeyExport {
                master_key: DataSet::MASTER_KEY_PRIVATE_EXPORT.to_owned().into(),
                self_signing_key: DataSet::SELF_SIGNING_KEY_PRIVATE_EXPORT.to_owned().into(),
                user_signing_key: DataSet::USER_SIGNING_KEY_PRIVATE_EXPORT.to_owned().into(),
            })
            .await
            .expect("SDK imports the fixture cross-signing keys");
        machine
            .mark_request_as_sent(
                &TransactionId::new(),
                &DataSet::bob_keys_query_response_signed(),
            )
            .await
            .expect("SDK accepts the verified recipient fixture");
        machine
    }

    fn assert_unsigned_verified_recipient(error: OlmError) {
        use VerificationViolationTestData as DataSet;

        let wedge = QueueWedgeError::from(&matrix_sdk::Error::OlmError(Box::new(error)));
        let QueueWedgeError::InsecureDevices {
            user_device_map: devices,
        } = wedge
        else {
            panic!("expected the SDK's unsigned-device safeguard, got {wedge:?}");
        };
        assert_eq!(
            devices.get(DataSet::bob_id()),
            Some(&vec![DataSet::bob_device_2_id().to_owned()])
        );
    }

    #[tokio::test]
    async fn sdk_policy_wedges_unsigned_devices_of_verified_users_and_accepts_sdk_override() {
        use VerificationViolationTestData as DataSet;

        let machine = verified_recipient_fixture().await;
        let settings = RoomEncryptionSettings {
            sharing_strategy: room_key_recipient_strategy(),
            ..Default::default()
        };
        let error = machine
            .share_room_key(
                room_id!("!verified-recipient:localhost"),
                iter::once(DataSet::bob_id()),
                settings.clone(),
            )
            .await
            .expect_err("an unsigned device of a verified user must wedge");
        assert_unsigned_verified_recipient(error);

        let device = machine
            .get_device(DataSet::bob_id(), DataSet::bob_device_2_id(), None)
            .await
            .expect("SDK device lookup succeeds")
            .expect("unsigned SDK device exists");
        device
            .set_local_trust(LocalTrust::Ignored)
            .await
            .expect("SDK persists the explicit trust override");

        machine
            .share_room_key(
                room_id!("!verified-recipient:localhost"),
                iter::once(DataSet::bob_id()),
                settings,
            )
            .await
            .expect("the SDK accepts its persisted override");
    }

    #[tokio::test]
    async fn sdk_policy_accepts_owner_signed_devices_without_manual_contact_verification() {
        use VerificationViolationTestData as DataSet;

        let machine = verified_recipient_fixture().await;
        let mut response = DataSet::carol_keys_query_response_unsigned();
        response
            .device_keys
            .get_mut(DataSet::carol_id())
            .expect("Carol's devices")
            .retain(|id, _| id == DataSet::carol_signed_device_id());
        machine
            .mark_request_as_sent(&TransactionId::new(), &response)
            .await
            .expect("SDK accepts the unverified contact's signed device");
        let identity = machine
            .get_identity(DataSet::carol_id(), None)
            .await
            .expect("SDK identity lookup")
            .expect("Carol's identity");
        assert!(!identity.is_verified());
        let device = machine
            .get_device(DataSet::carol_id(), DataSet::carol_signed_device_id(), None)
            .await
            .expect("SDK device lookup")
            .expect("Carol's signed device");
        assert!(device.is_cross_signed_by_owner());
        machine
            .share_room_key(
                room_id!("!owner-signed-contact:localhost"),
                iter::once(DataSet::carol_id()),
                RoomEncryptionSettings {
                    sharing_strategy: room_key_recipient_strategy(),
                    ..Default::default()
                },
            )
            .await
            .expect("manual contact verification is not a prerequisite for sharing");
    }

    #[tokio::test]
    async fn sdk_policy_wedges_changed_verified_identities_and_accepts_sdk_resolution() {
        use VerificationViolationTestData as DataSet;

        let machine = verified_recipient_fixture().await;
        machine
            .mark_request_as_sent(
                &TransactionId::new(),
                &DataSet::bob_keys_query_response_rotated(),
            )
            .await
            .expect("SDK accepts the recipient's replacement identity");
        let settings = RoomEncryptionSettings {
            sharing_strategy: room_key_recipient_strategy(),
            ..Default::default()
        };
        let error = machine
            .share_room_key(
                room_id!("!changed-identity:localhost"),
                iter::once(DataSet::bob_id()),
                settings.clone(),
            )
            .await
            .expect_err("a changed verified identity must wedge");
        let wedge = QueueWedgeError::from(&matrix_sdk::Error::OlmError(Box::new(error)));
        let QueueWedgeError::IdentityViolations { users } = wedge else {
            panic!("expected the SDK's changed-identity safeguard, got {wedge:?}");
        };
        assert_eq!(users, vec![DataSet::bob_id()]);

        let identity = machine
            .get_identity(DataSet::bob_id(), None)
            .await
            .expect("SDK identity lookup succeeds")
            .expect("changed SDK identity exists");
        identity
            .withdraw_verification()
            .await
            .expect("SDK persists the explicit identity resolution");
        machine
            .share_room_key(
                room_id!("!changed-identity:localhost"),
                iter::once(DataSet::bob_id()),
                settings,
            )
            .await
            .expect("the SDK accepts its identity resolution");
    }
}

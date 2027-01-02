//! Shared DTOs for the sidecar IPC boundary.

use std::fmt;

use serde::Serialize;

pub mod auth;
pub mod capabilities;
pub mod emoticons;
pub mod events;
pub mod ignored_users;
pub mod media;
pub mod member;
pub mod notifications;
pub mod power_level_tags;
pub mod preferences;
pub mod profile;
pub mod room;
pub mod search;
pub mod soundboard;
pub mod space;
pub mod sync;
pub mod timeline;
pub mod verification;
pub mod voip;
pub mod voip_media;

pub use auth::{
    HomeserverInfo, LoginResult, LogoutLocalCleanup, LogoutOutcome, LogoutServerRevocation,
    OAuthAuthorization, OAuthCapabilities, PasswordResetEmailResult, QrLoginAttempt,
    QrLoginContinuation, QrLoginFailure, QrLoginOutcome, QrLoginProgress, SessionRestoreReport,
    SsoFlow, TokenRegistrationFailure, TokenRegistrationResult,
};
pub use capabilities::{RoomVersionCapabilityEntry, RoomVersionStability, RoomVersionsCapability};
pub use emoticons::{
    AccountEmoticonState, AccountImagePackRoomRef, EmojiCacheStats, EmojiRepairRunResult, Emoticon,
    EmoticonPack, EmoticonPackRef, EmoticonUsage, GlobalEmoticonPack, ImagePack, ImagePackImage,
    RoomEmoticonState, TungstnEmojiMeta, TungstnEmojiRepair, TungstnEmojiRepairRequest,
};
pub use events::{
    MediaDownloadErrorCode, MediaDownloadFinished, MediaDownloadOutcome, MediaDownloadPhase,
    MediaDownloadProgress, RoomJoinPhase, RoomJoinProgress,
};
pub use ignored_users::{IgnoredUserEntry, IgnoredUsersState};
pub use media::{
    AuthenticatedGifSearchResponse, GifSearchAuthMode, GifSearchAuthStatus, GifSearchEndpointKind,
    MediaUploadConfig, ResumableMediaDownloadInfo, UrlPreview,
};
pub use member::{MemberInfo, MemberPresence, MemberRole};
pub use notifications::{
    GlobalNotificationState, NotificationDeliveryItem, PushRule, RoomNotificationModeSetting,
    RoomNotificationSettingsState, RoomNotificationState, SpaceNotificationMode,
    SpaceNotificationState, SpaceNotificationSummary, SpaceNotificationUpdateResult,
};
pub use power_level_tags::{
    PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput, PowerLevelTagSource, RoomPowerLevelTags,
};
pub use preferences::PreferenceValue;
pub use profile::{
    MemberCardBackground, MemberCardBackgroundState, MyProfile, ProfileFieldAccess,
    ProfileFieldSupport, UserProfile, UsernameAnimation, UsernameEasing, UsernameFont,
    UsernameHoverEffect, UsernamePaint, UsernameStyle, UsernameStyleState,
};
pub use room::{
    CreateRoomRequest, KnockRequestSummary, Permissions, PreparedAttachmentPreview,
    RoomAccessPreview, RoomAccessSettingsState, RoomAttachmentUpload, RoomBridgeReference,
    RoomBridgeState, RoomBridgeStateEvent, RoomDirectoryVisibility, RoomGuestAccess,
    RoomHistoryVisibility, RoomJoinRule, RoomKnockRequests, RoomMembership, RoomModerationMember,
    RoomModerationState, RoomPollHistoryAnswer, RoomPollHistoryEntry, RoomPollHistoryState,
    RoomPowerLevelDefaults, RoomPowerLevelDefaultsPatch, RoomPowerLevelEvent, RoomPowerLevelState,
    RoomPowerLevelUser, RoomSummary, RoomType, RoomUpgradeRelation, RoomUploadedAttachment,
    RoomVisibility,
};
pub use search::{
    SearchContextEvent, SearchIndexJob, SearchIndexJobState, SearchIndexRoomKind,
    SearchIndexRoomStats, SearchIndexStatus, SearchResponse, SearchResult, SearchResultSource,
    SearchScope, SearchWarning,
};
pub use soundboard::{
    AccountSoundboardState, PersonalSoundboardVaultStatus, RoomSoundboardPolicy,
    RoomSoundboardState, SharedSoundboardPackResult, SoundboardAudioResponse,
    SoundboardEntranceRef, SoundboardFavoriteRef, SoundboardItem, SoundboardPack,
    SoundboardPackScope, SoundboardPickerCatalog, SoundboardPickerRoomGroup,
    SoundboardPickerRoomKind, SoundboardPickerSection, SoundboardPickerSectionKind,
    SoundboardPickerSound, SoundboardPreferences, SoundboardPrefetchItem, SoundboardPrefetchResult,
    SoundboardShareInviteFailure, SoundboardStopResult, SoundboardTriggerRequest,
    SoundboardTriggerResult, SubscribedSoundboardPackRef,
};
pub use space::{
    RailUnreadCounts, SpaceBranchPagination, SpaceBranchRoom, SpaceBranchSnapshot,
    SpaceGuestAccess, SpaceHistoryVisibility, SpaceJoinRule, SpaceRailBadgeSnapshot,
    SpaceRailBadges, SpaceRailGroup, SpaceRailSnapshot, SpaceRoomFilter, SpaceSettingsState,
    SpaceSummary,
};
pub use sync::{ClientSyncStatus, RoomListStatus, SyncLifecycle};
pub use timeline::{
    DecryptionFailureCause, EventContent, EventStatus, FullyReadMarkerMode,
    LocalSendAffectedDevices, LocalSendFailureAction, LocalSendFailureDescriptor,
    LocalSendFailureReason, LocalSendFailureResolutionResult, LocalSendFailureScope,
    LocalSendState, MessageReaction, MessageReactionPage, ReactionExtraMetadata, ReactionGroup,
    ResolvedEventNavigation, RoomThreadCard, RoomThreadPage, RoomThreadReply, RoomThreadSender,
    RoomThreadSummary, RtcActiveCallInfo, SetWarmingContextResult, ThreadReplyAction,
    ThreadSubmissionState, TimelineDiff, TimelineEventData, TimelineEventReadReceipts,
    TimelineEventReadReceiptsPage, TimelineItemData, TimelinePaginationDirection,
    TimelinePaginationOptions, TimelinePaginationReason, TimelinePaginationResult,
    TimelineReadReceiptDelta, TimelineReadReceiptEntry, TimelineReceiptType, TimelineReplyDetails,
    TimelineReplyEventData, TimelineScope, TimelineSubscription, TimelineView, WarmRoomIntentKind,
    WarmRoomIntentResult, WarmingCandidate, WarmingCandidateKind,
};
pub use verification::{
    CrossSigningAuthError, CrossSigningAuthFlow, CrossSigningAuthRequired,
    CrossSigningPrivateKeyState, DeviceInfo, DeviceVerificationState, IdentityResetResult,
    IgnoredDeviceTrustOverride, RecoveryKeyCreationResult, RemoteBackupState,
    RoomKeyBackupRestoreResult, SasEmoji, SecurityBackupState, SecurityRecoveryState,
    SecurityState, UnableToDecryptCryptoStoreDiagnostics, UnableToDecryptDiagnostics,
    UnableToDecryptEventCacheDiagnostics, UnableToDecryptKeyRequestDiagnostics, VerificationAction,
    VerificationCancellation, VerificationDirection, VerificationFlowRef, VerificationFlowState,
    VerificationSession, VerificationSessionState,
};
pub use voip::{
    DirectCallEligibility, IceCandidate, RtcCallIntent, VoipE2eeAuthority, VoipE2eeStatus,
    VoipFocusResolution, VoipFocusSource, VoipJoinResult, VoipRoomParticipant,
};
pub use voip_media::{
    VoipAudioDeviceInfo, VoipAudioDeviceKind, VoipAudioProcessingConfig, VoipAudioSessionConfig,
    VoipJitterBufferMinimumDelayState, VoipMediaConnectionQuality, VoipMediaParticipant,
    VoipMediaParticipantState, VoipMediaPublication, VoipMediaPublicationKind,
    VoipMediaPublicationSource, VoipMediaSessionLifecycle, VoipMediaSessionSnapshot,
    VoipMediaSubscriptionState, VoipScreenAudioCandidate, VoipScreenAudioSourceKind,
    VoipScreenCaptureBackend, VoipScreenCaptureMemoryPath, VoipScreenCaptureSourceKind,
    VoipScreenShareCapabilities, VoipScreenShareConfig, VoipScreenShareMacosMetrics,
    VoipScreenSharePipelineMetrics, VoipScreenShareRuntime, VoipScreenShareSource,
    VoipScreenShareStageTiming, VoipVideoAcceleration, VoipVideoCodec, VoipVideoDecoderDiagnostics,
    VoipVideoPresentationDiagnostics, VoipVideoReceiveDiagnostics, VoipVideoStreamDirection,
    VoipVideoStreamStats, VoipVoiceConnectionStats,
};

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub kind: ErrorKind,
    pub code: Option<CommandErrorCode>,
    pub matrix_error_code: Option<String>,
    pub http_status_code: Option<u16>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub retry_after_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, schemars::JsonSchema)]
pub enum CommandErrorCode {
    InvalidRecoveryKey,
    MatrixTooLarge,
    ImageUnsupported,
    ImageInvalid,
    ImageTooLarge,
    EmoticonTooLarge,
    ImagePreparationUnavailable,
    ImagePreparationFailed,
    ImagePreparationTimeout,
    ImagePreparationBusy,
    ImagePreparationCancelled,
    RoomJoinCancelled,
    VoipExternalFocusConsentRequired,
    VoipJoinPermissionDenied,
    SoundboardPolicyDisabled,
    SoundboardExternalSoundsDisallowed,
    SoundboardPublishDataDenied,
    SoundboardPayloadTooLarge,
    SoundboardUnsupportedAudio,
    SoundboardHashMismatch,
    SoundboardStateLimitExceeded,
    RemoteAnimatedImageUnsupportedScheme,
    RemoteAnimatedImageInvalidUrl,
    RemoteAnimatedImageBlockedHost,
    RemoteAnimatedImageUnsupportedExtension,
    RemoteAnimatedImageRedirectBlocked,
    RemoteAnimatedImageHttpStatus,
    RemoteAnimatedImageTooLarge,
    RemoteAnimatedImageUnsupportedMime,
    RemoteAnimatedImageInvalidImageHeader,
    RemoteAnimatedImageFrameTooLarge,
    RemoteAnimatedImageTooManyFrames,
    RemoteAnimatedImageTotalPixelLimit,
    RemoteAnimatedImageTimeout,
    RemoteAnimatedImageNetworkError,
    TooManyConcurrentDownloads,
    MediaDownloadShuttingDown,
}

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub enum ErrorKind {
    ClientNotFound,
    RoomNotFound,
    MatrixApi,
    SessionInvalidated,
    Crypto,
    Storage,
    Network,
    Timeout,
    Io,
    InvalidArguments,
    Other,
}

pub type Result<T> = std::result::Result<T, CommandError>;

impl CommandError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            code: None,
            matrix_error_code: None,
            http_status_code: None,
            message: message.into(),
            retry_after_ms: None,
        }
    }

    pub fn invalid_arguments(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::InvalidArguments, message)
    }

    pub fn with_code(mut self, code: CommandErrorCode) -> Self {
        self.code = Some(code);
        self
    }
}

impl From<anyhow::Error> for CommandError {
    fn from(error: anyhow::Error) -> Self {
        Self::new(ErrorKind::Other, error.to_string())
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::new(ErrorKind::Other, message)
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self::new(ErrorKind::Other, message)
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{:?}: {}", self.kind, self.message)
    }
}

impl std::error::Error for CommandError {}

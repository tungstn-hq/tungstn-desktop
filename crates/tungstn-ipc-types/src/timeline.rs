use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::verification::VerificationFlowRef;

/// The subscription owner. An event-focused room still has room scope.
#[derive(
    Debug, Clone, Default, Eq, Hash, PartialEq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TimelineScope {
    #[default]
    Room,
    Thread {
        root_event_id: String,
    },
}

impl TimelineScope {
    pub fn is_room(&self) -> bool {
        matches!(self, Self::Room)
    }
}

#[derive(Debug, Clone, Eq, Hash, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelineView {
    pub client_id: String,
    pub room_id: String,
    pub scope: TimelineScope,
}

impl TimelineView {
    pub fn new(client_id: impl Into<String>, room_id: impl Into<String>) -> Self {
        Self::scoped(client_id, room_id, TimelineScope::Room)
    }

    pub fn scoped(
        client_id: impl Into<String>,
        room_id: impl Into<String>,
        scope: TimelineScope,
    ) -> Self {
        Self {
            client_id: client_id.into(),
            room_id: room_id.into(),
            scope,
        }
    }

    pub fn is_thread_of(&self, room: &Self) -> bool {
        !self.scope.is_room() && self.client_id == room.client_id && self.room_id == room.room_id
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }
    pub fn room_id(&self) -> &str {
        &self.room_id
    }
}

/// A confirmed target. Aggregated events identify both the requested event
/// and the message row that displays it.
#[derive(Debug, Clone, PartialEq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEventNavigation {
    pub view: TimelineView,
    pub event_id: String,
    pub display_event_id: String,
    pub via: Vec<String>,
}

/// A fresh aggregate for a root whose room timeline is parked in history.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RoomThreadCard {
    pub count: u32,
    pub latest: Option<TimelineReplyEventData>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoomThreadSender {
    pub user_id: String,
    pub name: String,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoomThreadReply {
    pub event_id: String,
    pub sender: RoomThreadSender,
    pub timestamp: u64,
    pub content: EventContent,
}

/// A room thread identified by its root, ordered by its latest reply.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoomThreadSummary {
    pub root_id: String,
    pub content: Option<EventContent>,
    pub latest_activity: u64,
    #[serde(default)]
    pub root_sender: Option<RoomThreadSender>,
    #[serde(default)]
    pub latest_reply: Option<RoomThreadReply>,
    #[serde(default)]
    pub has_unread: bool,
    #[serde(default)]
    pub has_mention: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum RoomThreadPage {
    Server {
        rows: Vec<RoomThreadSummary>,
        next: Option<String>,
    },
    Loaded {
        rows: Vec<RoomThreadSummary>,
        #[serde(rename = "scannedEvents")]
        scanned_events: u16,
    },
}

/// The user-selected visibility of a read receipt. Fully-read markers are room-wide.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum TimelineReceiptType {
    #[serde(rename = "m.read")]
    Public,
    #[serde(rename = "m.read.private")]
    Private,
}

/// How `m.fully_read` should be updated relative to the currently persisted marker.
#[derive(
    Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum FullyReadMarkerMode {
    /// Only advance `m.fully_read` forward (or set it when absent). Older or equal targets are no-ops.
    #[default]
    AdvanceOnly,
    /// Explicitly reposition `m.fully_read` (e.g. manual backwards placement). Identical IDs still deduplicate.
    ExplicitReposition,
}

/// One user's public read receipt on a remote timeline event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelineReadReceiptEntry {
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub timestamp_ms: Option<u64>,
}

/// Bounded inline summary of public read receipts for one remote timeline event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEventReadReceipts {
    /// Up to 8 deterministically sorted eligible readers for inline display.
    pub readers: Vec<TimelineReadReceiptEntry>,
    /// Total eligible readers on this event (may exceed `readers.len()`).
    pub total_count: u32,
}

/// Incremental public read-receipt update for a single remote timeline event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelineReadReceiptDelta {
    pub event_id: String,
    /// `None` (`null` on the wire) when all eligible receipts moved off this event.
    pub receipts: Option<TimelineEventReadReceipts>,
}

/// Paginated public read-receipt list returned by `get_event_read_receipts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEventReadReceiptsPage {
    pub readers: Vec<TimelineReadReceiptEntry>,
    pub total_count: u32,
    pub has_more: bool,
}

/// Optional interoperable metadata attached when adding a reaction.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReactionExtraMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub shortcode: Option<String>,
}

/// Remote actions qualified on a reply in an open thread.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ThreadReplyAction {
    Edit {
        body: String,
        formatted_body: Option<String>,
        #[serde(default)]
        mentioned_user_ids: Vec<String>,
    },
    ToggleReaction {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        metadata: Option<ReactionExtraMetadata>,
    },
    Redact,
}

/// Durable outcome of the handoff to the SDK queue, independent of HTTP delivery.
#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadSubmissionState {
    Unsent,
    Accepted,
    Unknown,
}

/// A timeline event serialized for the frontend.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct TimelineEventData {
    /// Bridge-scoped SDK timeline item identity for UI keys.
    pub timeline_item_id: String,
    /// Explicit event-or-transaction identifier for temporary event-only views.
    ///
    /// Prefer `remote_event_id` for Matrix operations and `transaction_id` for
    /// local echo retry. This field exists while the frontend still keeps an
    /// event-only projection.
    pub event_or_transaction_id: String,
    /// Matrix event ID when the SDK item has one. Local echoes can have this
    /// before the remote echo has arrived, after the send request succeeds.
    pub remote_event_id: Option<String>,
    /// Local transaction ID while the item is still a local echo.
    pub transaction_id: Option<String>,
    pub is_remote: bool,
    pub local_send_state: Option<LocalSendState>,
    pub sender_id: String,
    pub sender_name: String,
    pub sender_avatar_url: Option<String>,
    pub timestamp: u64,
    pub content: EventContent,
    pub status: EventStatus,
    pub is_edited: bool,
    pub reactions: Vec<ReactionGroup>,
    pub reply_to_event_id: Option<String>,
    /// Matrix SDK UI-owned loading state and projected event data for the
    /// event referenced by `reply_to_event_id`.
    #[serde(default)]
    pub reply_details: Option<TimelineReplyDetails>,
    pub is_redacted: bool,
    /// Matrix IDs of explicitly mentioned users (`m.mentions.user_ids`).
    pub mentioned_user_ids: Vec<String>,
    /// True when the whole room is mentioned (`m.mentions.room`).
    pub room_mention: bool,
    /// Server-echoed `unsigned.transaction_id` on a remote event, used to
    /// match and discard its corresponding local echo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub remote_transaction_id: Option<String>,
    /// True when the raw event content carries `m.relates_to.rel_type == "m.replace"`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schemars(extend("default" = false))]
    pub is_replacement: bool,
    /// Original Matrix event `type` for `EventContent::RtcNotification` items,
    /// used to hide legacy/stale MatrixRTC fallback event types.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub rtc_raw_type: Option<String>,
    /// Confirmed SDK thread relation, independent of the fallback reply target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub thread_root_event_id: Option<String>,
    /// Present when the SDK supplies a root summary. A zero count is meaningful.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub thread_reply_count: Option<u32>,
    /// The SDK's latest reply, including replies outside the loaded room window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub latest_thread_reply: Option<TimelineReplyDetails>,
}

/// The non-recursive event projection used by a reply preview.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct TimelineReplyEventData {
    pub sender_id: String,
    pub sender_name: String,
    pub sender_avatar_url: Option<String>,
    pub timestamp: u64,
    pub content: EventContent,
    pub is_edited: bool,
    pub is_redacted: bool,
}

/// Matrix SDK UI-owned state for the details of an event being replied to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "state")]
pub enum TimelineReplyDetails {
    Unavailable,
    Pending,
    Ready { event: Box<TimelineReplyEventData> },
    Error { message: String },
}

/// The content of a timeline event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "type")]
pub enum EventContent {
    Text {
        body: String,
        formatted_body: Option<String>,
        format: Option<String>,
    },
    Image {
        body: String,
        filename: Option<String>,
        caption: Option<String>,
        formatted_caption: Option<String>,
        url: String,
        source_json: Option<String>,
        mime_type: Option<String>,
        width: Option<u32>,
        height: Option<u32>,
        thumbnail_url: Option<String>,
        thumbnail_mime_type: Option<String>,
        blurhash: Option<String>,
        size: Option<u64>,
        is_animated: Option<bool>,
    },
    Video {
        body: String,
        filename: Option<String>,
        caption: Option<String>,
        formatted_caption: Option<String>,
        url: String,
        source_json: Option<String>,
        mime_type: Option<String>,
        width: Option<u32>,
        height: Option<u32>,
        thumbnail_url: Option<String>,
        thumbnail_mime_type: Option<String>,
        duration_ms: Option<u64>,
        size: Option<u64>,
    },
    File {
        body: String,
        filename: Option<String>,
        caption: Option<String>,
        formatted_caption: Option<String>,
        url: String,
        source_json: Option<String>,
        mime_type: Option<String>,
        size: Option<u64>,
    },
    Audio {
        body: String,
        filename: Option<String>,
        caption: Option<String>,
        formatted_caption: Option<String>,
        url: String,
        source_json: Option<String>,
        mime_type: Option<String>,
        duration_ms: Option<u64>,
        size: Option<u64>,
    },
    Sticker {
        body: String,
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        source_json: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        mime_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        width: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        height: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        size: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        thumbnail_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        thumbnail_source_json: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        thumbnail_mime_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        is_animated: Option<bool>,
    },
    Location {
        body: String,
        geo_uri: String,
    },
    Notice {
        body: String,
        formatted_body: Option<String>,
    },
    Emote {
        body: String,
        formatted_body: Option<String>,
    },
    State {
        state_type: String,
        description: String,
    },
    RtcNotification {
        call_intent: Option<String>,
        declined_by_user_ids: Vec<String>,
        #[serde(default)]
        active_call: Option<RtcActiveCallInfo>,
        #[serde(default)]
        sender_ts: Option<u64>,
    },
    RtcDecline {
        notification_event_id: String,
    },
    Redacted,
    /// The event is still encrypted (unable to decrypt).
    Encrypted {
        /// Bounded compatibility text for older renderers. New UI uses `cause`.
        reason: String,
        /// Missing or future causes cannot authorize a security mutation.
        #[serde(default)]
        cause: DecryptionFailureCause,
    },
    Unknown {
        event_type: String,
    },
}

/// Active MatrixRTC call state projected onto the latest `m.rtc.notification` timeline item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct RtcActiveCallInfo {
    pub active_member_count: u32,
    pub call_intent: Option<String>,
    pub is_joined: bool,
    pub call_started_ts: Option<u64>,
}

/// SDK-free explanation of a received message that cannot be displayed.
/// These codes describe evidence, not permission to bypass trust or retry a send.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum DecryptionFailureCause {
    MissingRoomKey,
    SentBeforeWeJoined,
    HistoryUnavailable,
    OwnDeviceUnverified,
    WithheldForUnverifiedDevice,
    WithheldBySender,
    /// A previously verified sender identity is no longer verified.
    SenderIdentityChanged,
    SenderDeviceUnsigned,
    /// Includes imported history whose sender provenance cannot be established.
    SenderDeviceUnknown,
    UnsupportedEncryption,
    #[default]
    #[serde(other)]
    Unknown,
}

/// Send status of an event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum EventStatus {
    Sending,
    Sent,
    Synced,
    Error { message: String },
}

/// SDK local echo send state, kept separate from remote event identity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum LocalSendState {
    Sending,
    Sent {
        event_id: String,
    },
    Error {
        message: String,
        /// SDK classification. Recoverable failures are retried by the core
        /// send-queue observer and never authorize a trust change.
        #[serde(default)]
        is_recoverable: bool,
        /// Typed remediation descriptor. Optional only so a renderer updated
        /// through HMR can tolerate an older core process.
        #[serde(default)]
        failure: Option<LocalSendFailureDescriptor>,
    },
}

/// Versioned, core-authorized description of a failed SDK send-queue entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct LocalSendFailureDescriptor {
    pub contract_version: u16,
    pub reason: LocalSendFailureReason,
    pub available_actions: Vec<LocalSendFailureAction>,
    pub failure_revision: String,
    /// Present only for encryption-security reasons that may be grouped.
    pub incident_key: Option<String>,
}

/// One user and the SDK-reported devices that caused a send wedge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct LocalSendAffectedDevices {
    pub user_id: String,
    pub device_ids: Vec<String>,
}

/// Stable anti-corruption projection of the SDK's send failure taxonomy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum LocalSendFailureReason {
    Transient,
    InsecureDevices {
        affected: Vec<LocalSendAffectedDevices>,
    },
    IdentityViolations {
        user_ids: Vec<String>,
    },
    CrossVerificationRequired,
    MissingMediaContent,
    InvalidMimeType {
        mime_type: String,
    },
    Generic,
    /// Safe fallback for a future SDK reason or unsupported contract version.
    Unknown,
}

/// Actions that core authorizes for the current SDK failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LocalSendFailureAction {
    Retry,
    IgnoreDeviceTrustAndResend,
    WithdrawVerificationAndResend,
    VerifyOwnSession,
    VerifyUsers,
    Discard,
}

/// Scope of an SDK-revalidated send-failure remediation command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LocalSendFailureScope {
    ThisEntry,
    MatchingRoomIncident,
}

/// Outcome of applying an action to current SDK send-queue state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LocalSendFailureResolutionResult {
    Resolved {
        resolved_count: u32,
    },
    VerificationStarted {
        flow: VerificationFlowRef,
    },
    /// Open the shared device confirmation/recovery flow; no verification has started.
    DeviceSetupRequired,
    AlreadyResolved,
    Stale {
        current_failure: Option<LocalSendFailureDescriptor>,
    },
    Partial {
        resolved_count: u32,
        stale_count: u32,
        failed_count: u32,
    },
}

/// A group of reactions with the same key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ReactionGroup {
    pub key: String,
    pub count: u32,
    pub senders: Vec<String>,
    /// Whether the local user has a remote or pending reaction. Toggle through
    /// the timeline command so the SDK can manage its event ID and send state.
    pub includes_self: bool,
    /// An excluded, failed SDK local echo can be retried with the same transaction.
    #[serde(default)]
    pub failed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageReaction {
    pub key: String,
    pub sender: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub shortcode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MessageReactionPage {
    pub reactions: Vec<MessageReaction>,
    pub next_batch: Option<String>,
}

/// A frontend timeline row that mirrors matrix-sdk-ui timeline item concepts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "type")]
#[expect(
    clippy::large_enum_variant,
    reason = "timeline rows are predominantly events, so boxing would add a heap allocation and pointer indirection to optimize the rare virtual variants"
)]
pub enum TimelineItemData {
    Event {
        event: TimelineEventData,
    },
    DateDivider {
        /// Bridge-scoped SDK timeline item identity for UI keys.
        timeline_item_id: String,
        /// Start-of-day timestamp supplied by matrix-sdk-ui, in milliseconds.
        timestamp: u64,
    },
    ReadMarker {
        /// Bridge-scoped SDK timeline item identity for UI keys.
        timeline_item_id: String,
    },
    TimelineStart {
        /// Bridge-scoped SDK timeline item identity for UI keys.
        timeline_item_id: String,
    },
}

impl TimelineItemData {
    pub fn as_event(&self) -> Option<&TimelineEventData> {
        match self {
            Self::Event { event } => Some(event),
            _ => None,
        }
    }
}

/// A diff operation on a room's timeline, mirroring `eyeball_im::VectorDiff`.
///
/// The frontend timeline vector is in **chronological** order (oldest first).
/// These diffs are applied directly to that vector.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "op")]
pub enum TimelineDiff {
    /// Multiple items appended at the end (newest).
    Append { values: Vec<TimelineItemData> },
    /// The whole timeline was cleared.
    Clear,
    /// A single item inserted at the given index.
    Insert {
        index: usize,
        value: TimelineItemData,
    },
    /// The item at `index` was replaced (e.g. edit, reaction update).
    Set {
        index: usize,
        value: TimelineItemData,
    },
    /// The item at `index` was removed.
    Remove { index: usize },
    /// A single new item appended at the end (newest).
    PushBack { value: TimelineItemData },
    /// A single old item prepended at the front (oldest, from pagination).
    PushFront { value: TimelineItemData },
    /// The last item was removed.
    PopBack,
    /// The first item was removed.
    PopFront,
    /// The vector was truncated to the given length.
    Truncate { length: usize },
    /// The entire timeline was reset to a new set of events.
    Reset { values: Vec<TimelineItemData> },
}

#[derive(Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelineSubscription {
    pub view: TimelineView,
    pub generation: u64,
    pub subscription_id: String,
    pub initial_items: Vec<TimelineItemData>,
    /// Event-only projection for readers that omit the itemsOnly open option.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub initial_events: Option<Vec<TimelineEventData>>,
    #[serde(default)]
    pub hit_start: bool,
    /// Persisted `m.fully_read` event ID for room-scoped timelines (`null` for threads or when unset).
    #[serde(default)]
    pub fully_read_event_id: Option<String>,
    /// Persisted `m.marked_unread` room flag for room-scoped timelines (`false` for threads).
    #[serde(default)]
    pub is_marked_unread: bool,
    /// Public read receipts keyed by remote event ID (`$...`) for the initial snapshot.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    #[schemars(extend("default" = {}))]
    pub read_receipts: HashMap<String, TimelineEventReadReceipts>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema)]
pub enum TimelinePaginationDirection {
    Backward,
    Forward,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema)]
pub enum TimelinePaginationReason {
    Wheel,
    ScrollbarRelease,
    ScrollbarPrefetch,
    Jump,
    ViewportFill,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePaginationOptions {
    pub limit: Option<u16>,
    pub request_id: String,
    pub reason: TimelinePaginationReason,
    #[serde(default)]
    pub scope: TimelineScope,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(default)]
    pub include_state_events: bool,
}

#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePaginationResult {
    pub view: TimelineView,
    pub request_id: String,
    pub direction: TimelinePaginationDirection,
    pub hit_boundary: bool,
    #[serde(default)]
    pub visible_items_added: u32,
    #[serde(default)]
    pub scan_budget_exhausted: bool,
    pub requested_limit: u16,
    pub item_count_before: u32,
    pub item_count_after: u32,
    pub first_item_id_before: Option<String>,
    pub first_item_id_after: Option<String>,
    pub last_item_id_before: Option<String>,
    pub last_item_id_after: Option<String>,
    pub generation: u64,
}

/// User interaction kind that triggered speculative single-room local warming.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WarmRoomIntentKind {
    Hover,
    Press,
}

/// Result of a best-effort local single-room intent warm.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct WarmRoomIntentResult {
    /// Whether a detached local `Timeline` was freshly built and parked in the intent slot.
    pub warmed: bool,
    /// Up to 12 distinct `mxc://` sender avatar URLs extracted locally from recent timeline items.
    #[serde(default)]
    pub sender_avatar_urls: Vec<String>,
}

impl WarmRoomIntentResult {
    pub fn skipped() -> Self {
        Self::default()
    }
}

/// Room kind for a ranked space-context warming candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WarmingCandidateKind {
    Text,
    Voice,
}

/// Ranked room candidate submitted when updating the active space warming context.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WarmingCandidate {
    pub room_id: String,
    pub kind: WarmingCandidateKind,
    pub score: f64,
    pub member_count: u64,
    pub last_event_ts: Option<u64>,
}

/// Result of updating the space-context warming working set.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct SetWarmingContextResult {
    /// Whether the warming context was accepted and scheduled.
    pub accepted: bool,
    /// Up to 24 distinct locally cached `mxc://` sender avatar URLs across the
    /// top text candidates for immediate frontend thumbnail preloading.
    pub sender_avatar_urls: Vec<String>,
}

impl SetWarmingContextResult {
    pub fn skipped() -> Self {
        Self::default()
    }
}

#[cfg(test)]
mod timeline_tests;

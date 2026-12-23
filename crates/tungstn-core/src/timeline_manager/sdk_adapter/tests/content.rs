//! SDK content, profile, and reaction conversion contracts.

use matrix_sdk::ruma::{
    MilliSecondsSinceUnixEpoch, OwnedUserId, events::MessageLikeEventType, owned_event_id,
    owned_user_id,
};
use matrix_sdk_base::crypto::types::events::UtdCause;
use matrix_sdk_ui::timeline::{
    EncryptedMessage, EventSendState, MsgLikeContent, MsgLikeKind, OtherMessageLike, ReactionInfo,
    ReactionsByKeyBySender, TimelineItemContent,
};

use crate::timeline::{DecryptionFailureCause, EventContent, ReactionGroup};

use super::super::{
    build_reaction_groups, convert_sdk_content, should_hide_sdk_content, unable_to_decrypt_content,
};

const OWN_USER_ID: &str = "@me:example.org";

#[allow(
    deprecated,
    reason = "the SDK's Megolm test fixture still requires its deprecated wire metadata fields"
)]
fn megolm_message(cause: UtdCause) -> EncryptedMessage {
    EncryptedMessage::MegolmV1AesSha2 {
        sender_key: None,
        device_id: None,
        session_id: "megolm-session".to_owned(),
        cause,
    }
}

fn assert_empty_content_metadata(
    is_redacted: bool,
    reply_to_event_id: Option<String>,
    is_edited: bool,
    mentioned_user_ids: Vec<String>,
    room_mention: bool,
) {
    assert!(!is_redacted);
    assert_eq!(reply_to_event_id, None);
    assert!(!is_edited);
    assert!(mentioned_user_ids.is_empty());
    assert!(!room_mention);
}

fn other_message_like(event_type: &str) -> TimelineItemContent {
    TimelineItemContent::MsgLike(MsgLikeContent {
        kind: MsgLikeKind::Other(OtherMessageLike::from_event_type(
            MessageLikeEventType::from(event_type),
        )),
        in_reply_to: None,
        thread_root: None,
        thread_summary: None,
    })
}

fn add_reaction(
    reactions: &mut ReactionsByKeyBySender,
    key: &str,
    sender: OwnedUserId,
    send_state: Option<EventSendState>,
    timestamp: u32,
) {
    reactions.entry(key.to_owned()).or_default().insert(
        sender,
        ReactionInfo {
            timestamp: MilliSecondsSinceUnixEpoch(timestamp.into()),
            send_state,
        },
    );
}

fn reaction_fixture() -> ReactionsByKeyBySender {
    let mut reactions = ReactionsByKeyBySender::default();
    let fixtures = [
        ("remote", owned_user_id!("@alice:example.org"), None),
        ("remote", owned_user_id!("@me:example.org"), None),
        ("remote", owned_user_id!("@bob:example.org"), None),
        (
            "pending",
            owned_user_id!("@me:example.org"),
            Some(EventSendState::NotSentYet { progress: None }),
        ),
        ("pending", owned_user_id!("@alice:example.org"), None),
        (
            "sent",
            owned_user_id!("@me:example.org"),
            Some(EventSendState::Sent {
                event_id: owned_event_id!("$own-reaction"),
            }),
        ),
        ("sent", owned_user_id!("@bob:example.org"), None),
        ("other", owned_user_id!("@alice:example.org"), None),
    ];

    for (offset, (key, sender, send_state)) in fixtures.into_iter().enumerate() {
        add_reaction(&mut reactions, key, sender, send_state, offset as u32 + 1);
    }
    reactions
}

fn expected_reaction_groups() -> Vec<ReactionGroup> {
    vec![
        ReactionGroup {
            key: "remote".to_owned(),
            count: 3,
            senders: vec![
                "@alice:example.org".to_owned(),
                "@me:example.org".to_owned(),
                "@bob:example.org".to_owned(),
            ],
            includes_self: true,
            failed: false,
        },
        ReactionGroup {
            key: "pending".to_owned(),
            count: 2,
            senders: vec![
                "@me:example.org".to_owned(),
                "@alice:example.org".to_owned(),
            ],
            includes_self: true,
            failed: false,
        },
        ReactionGroup {
            key: "sent".to_owned(),
            count: 2,
            senders: vec!["@me:example.org".to_owned(), "@bob:example.org".to_owned()],
            includes_self: true,
            failed: false,
        },
        ReactionGroup {
            key: "other".to_owned(),
            count: 1,
            senders: vec!["@alice:example.org".to_owned()],
            includes_self: false,
            failed: false,
        },
    ]
}

#[test]
fn unable_to_decrypt_content_preserves_sdk_causes_without_exposing_metadata() {
    let cases = [
        (
            UtdCause::SentBeforeWeJoined,
            DecryptionFailureCause::SentBeforeWeJoined,
        ),
        (
            UtdCause::HistoricalMessageAndBackupIsDisabled,
            DecryptionFailureCause::HistoryUnavailable,
        ),
        (
            UtdCause::HistoricalMessageAndDeviceIsUnverified,
            DecryptionFailureCause::OwnDeviceUnverified,
        ),
        (
            UtdCause::WithheldForUnverifiedOrInsecureDevice,
            DecryptionFailureCause::WithheldForUnverifiedDevice,
        ),
        (
            UtdCause::WithheldBySender,
            DecryptionFailureCause::WithheldBySender,
        ),
        (
            UtdCause::VerificationViolation,
            DecryptionFailureCause::SenderIdentityChanged,
        ),
        (
            UtdCause::UnsignedDevice,
            DecryptionFailureCause::SenderDeviceUnsigned,
        ),
        (
            UtdCause::UnknownDevice,
            DecryptionFailureCause::SenderDeviceUnknown,
        ),
        (UtdCause::Unknown, DecryptionFailureCause::Unknown),
    ];
    for (sdk_cause, expected) in cases {
        let EventContent::Encrypted { cause, reason } =
            unable_to_decrypt_content(&megolm_message(sdk_cause))
        else {
            panic!("expected encrypted content");
        };
        assert_eq!(cause, expected);
        assert!(!reason.contains("megolm-session"));
        assert!(!reason.contains("Waiting"));
    }
    for encrypted in [
        EncryptedMessage::OlmV1Curve25519AesSha2 {
            sender_key: "synthetic-sender-key".to_owned(),
        },
        EncryptedMessage::Unknown,
    ] {
        let EventContent::Encrypted { cause, reason } = unable_to_decrypt_content(&encrypted)
        else {
            panic!("expected encrypted content");
        };
        assert_eq!(cause, DecryptionFailureCause::UnsupportedEncryption);
        assert!(!reason.contains("synthetic-sender-key"));
    }
}

#[test]
fn encrypted_content_preserves_reason_and_empty_relation_metadata() {
    let content = TimelineItemContent::MsgLike(MsgLikeContent::unable_to_decrypt(megolm_message(
        UtdCause::HistoricalMessageAndDeviceIsUnverified,
    )));

    let converted = convert_sdk_content(&content, OWN_USER_ID, "@alice:example.org", "Alice");

    assert_eq!(
        converted.content,
        EventContent::Encrypted {
            reason: "Confirm this device to access message history".to_owned(),
            cause: DecryptionFailureCause::OwnDeviceUnverified,
        }
    );
    assert_empty_content_metadata(
        converted.is_redacted,
        converted.reply_to_event_id,
        converted.is_edited,
        converted.mentioned_user_ids,
        converted.room_mention,
    );
}

#[test]
fn reaction_groups_preserve_counts_order_and_self_membership_across_send_states() {
    for send_state in [
        None,
        Some(EventSendState::NotSentYet { progress: None }),
        Some(EventSendState::Sent {
            event_id: owned_event_id!("$own-reaction"),
        }),
    ] {
        let mut reactions = reaction_fixture();
        add_reaction(
            &mut reactions,
            "remote",
            owned_user_id!("@me:example.org"),
            send_state,
            2,
        );
        assert_eq!(
            build_reaction_groups(&reactions, OWN_USER_ID),
            expected_reaction_groups()
        );
    }
}

#[test]
fn rejected_queued_reaction_restores_the_authoritative_count() {
    let mut reactions = reaction_fixture();
    add_reaction(
        &mut reactions,
        "remote",
        owned_user_id!("@me:example.org"),
        Some(EventSendState::SendingFailed {
            error: std::sync::Arc::new(matrix_sdk::Error::UnknownError("reaction rejected".into())),
            is_recoverable: false,
        }),
        2,
    );
    let groups = build_reaction_groups(&reactions, OWN_USER_ID);
    let group = groups
        .iter()
        .find(|group| group.key == "remote")
        .expect("peer reactions remain");
    assert_eq!(group.count, 2);
    assert!(!group.includes_self);
}

#[test]
fn hidden_and_unsupported_content_keep_their_distinct_mapping_contracts() {
    let hidden_redaction = other_message_like("m.room.redaction");
    let legacy_call_notification = other_message_like("org.matrix.msc4075.call.notify");
    let unsupported_message = other_message_like("com.example.unsupported");

    assert!(should_hide_sdk_content(&hidden_redaction));
    for event_type in [
        "m.key.verification.ready",
        "m.key.verification.start",
        "m.key.verification.accept",
        "m.key.verification.key",
        "m.key.verification.mac",
        "m.key.verification.done",
        "m.key.verification.cancel",
    ] {
        assert!(
            should_hide_sdk_content(&other_message_like(event_type)),
            "{event_type} should remain hidden SDK control traffic"
        );
    }
    assert!(should_hide_sdk_content(&legacy_call_notification));
    assert!(should_hide_sdk_content(&other_message_like(
        "m.call.notify"
    )));
    assert!(should_hide_sdk_content(&other_message_like(
        "org.matrix.msc4143.rtc.member"
    )));
    assert!(should_hide_sdk_content(&other_message_like("m.rtc.member")));
    assert!(!should_hide_sdk_content(&unsupported_message));

    for soundboard_type in ["moe.crafty.room_soundboard", "m.room.soundboard"] {
        let raw_state: matrix_sdk::ruma::serde::Raw<
            matrix_sdk::ruma::events::AnySyncTimelineEvent,
        > = serde_json::from_value(serde_json::json!({
            "content": { "sounds": {} },
            "event_id": "$sb:example.org",
            "origin_server_ts": 1_700_000_000_000_u64,
            "sender": "@alice:example.org",
            "state_key": "default",
            "type": soundboard_type
        }))
        .expect("deserialize soundboard state event");
        let parsed = raw_state
            .deserialize()
            .expect("parse soundboard state event");
        assert!(
            !crate::timeline_manager::sdk_adapter::timeline_event_filter(
                &parsed,
                &matrix_sdk::ruma::room_version_rules::RoomVersionRules::V11,
            ),
            "{soundboard_type} must be filtered by timeline_event_filter"
        );
    }

    let message_content = convert_sdk_content(
        &unsupported_message,
        OWN_USER_ID,
        "@alice:example.org",
        "Alice",
    )
    .content;
    assert_eq!(
        message_content,
        EventContent::Unknown {
            event_type: "m.unknown".to_owned(),
        }
    );

    let top_level_content = convert_sdk_content(
        &TimelineItemContent::CallInvite,
        OWN_USER_ID,
        "@alice:example.org",
        "Alice",
    )
    .content;
    assert_eq!(
        top_level_content,
        EventContent::Unknown {
            event_type: "unknown".to_owned(),
        }
    );
}

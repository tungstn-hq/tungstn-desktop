use matrix_sdk::deserialized_responses::{
    TimelineEvent, UnableToDecryptInfo, UnableToDecryptReason,
};
use matrix_sdk::ruma::serde::Raw;
use serde_json::json;

use crate::timeline::{DecryptionFailureCause, EventContent, convert_timeline_event};

#[test]
fn raw_failures_keep_unknown_distinct_from_missing_keys_and_do_not_expose_sdk_details() {
    for (reason, expected) in [
        (
            UnableToDecryptReason::Unknown,
            DecryptionFailureCause::Unknown,
        ),
        (
            UnableToDecryptReason::MalformedEncryptedEvent,
            DecryptionFailureCause::Unknown,
        ),
        (
            UnableToDecryptReason::MegolmDecryptionFailure,
            DecryptionFailureCause::Unknown,
        ),
        (
            UnableToDecryptReason::PayloadDeserializationFailure,
            DecryptionFailureCause::Unknown,
        ),
        (
            UnableToDecryptReason::MismatchedIdentityKeys,
            DecryptionFailureCause::Unknown,
        ),
        (
            UnableToDecryptReason::MissingMegolmSession {
                withheld_code: None,
            },
            DecryptionFailureCause::MissingRoomKey,
        ),
        (
            UnableToDecryptReason::UnknownMegolmMessageIndex,
            DecryptionFailureCause::MissingRoomKey,
        ),
    ] {
        let raw = Raw::new(&json!({
            "event_id": "$synthetic:example.org", "sender": "@alice:example.org",
            "origin_server_ts": 1, "type": "m.room.encrypted",
            "content": { "algorithm": "m.megolm.v1.aes-sha2", "session_id": "synthetic-session",
                "sender_key": "synthetic-sender-key", "device_id": "ALICE", "ciphertext": "synthetic-ciphertext" }
        })).expect("synthetic event").cast_unchecked();
        let sdk_event = TimelineEvent::from_utd(
            raw,
            UnableToDecryptInfo {
                session_id: Some("synthetic-session".to_owned()),
                reason,
            },
        );
        let projected = convert_timeline_event(&sdk_event).expect("encrypted projection");
        let EventContent::Encrypted { cause, reason } = projected.content else {
            panic!("expected encrypted content");
        };
        assert_eq!(cause, expected);
        assert!(!reason.contains("synthetic"));
        assert!(!reason.contains("Waiting"));
        assert!(!reason.contains("Failure"));
        assert_eq!(
            projected.remote_event_id.as_deref(),
            Some("$synthetic:example.org")
        );
    }
}

use serde_json::json;
use tungstn_ipc_types::verification::{
    SecurityRecoveryState, UnableToDecryptCryptoStoreDiagnostics, UnableToDecryptDiagnostics,
    UnableToDecryptEventCacheDiagnostics, UnableToDecryptKeyRequestDiagnostics,
};

use super::super::assert_verification_wire_round_trip;

#[test]
fn populated_diagnostics_preserve_exact_nested_serialization() {
    let diagnostics = UnableToDecryptDiagnostics {
        client_id: "client".to_owned(),
        own_user_id: Some("@alice:example.org".to_owned()),
        room_id: "!room:example.org".to_owned(),
        event_id: "$event".to_owned(),
        recovery_state: SecurityRecoveryState::Enabled,
        backup_enabled: true,
        backup_exists_on_server: Some(false),
        backup_error: None,
        event_cache_path_exists: true,
        crypto_store_path_exists: false,
        event_cache: Some(UnableToDecryptEventCacheDiagnostics {
            event_type: "m.room.encrypted".to_owned(),
            session_id: Some("megolm-session".to_owned()),
            sender: Some("@bob:example.org".to_owned()),
            sender_device_id: None,
            sender_key: Some("sender-key".to_owned()),
            timestamp: Some(42),
            membership: Some("join".to_owned()),
            utd_reason: Some("MissingMegolmSession".to_owned()),
            withheld_code: None,
        }),
        crypto_store: UnableToDecryptCryptoStoreDiagnostics {
            inbound_group_session_exists: false,
            room_inbound_group_session_count: 2,
            direct_withheld_info_exists: true,
            received_room_key_bundle_count: 3,
            received_room_key_bundle_from_sender: true,
            room_key_backup_marked_fully_downloaded: false,
            sender_device_known: true,
            sender_device_trust_state: Some("verified".to_owned()),
            sender_olm_session_count: 4,
            total_key_request_count: 5,
            matching_key_requests: vec![UnableToDecryptKeyRequestDiagnostics {
                request_id: "request".to_owned(),
                sent_out: true,
                request_recipient: None,
            }],
        },
        diagnosis: "Missing inbound group session".to_owned(),
        recommended_next_step: "Restore room keys".to_owned(),
    };

    assert_verification_wire_round_trip(
        diagnostics,
        json!({
            "client_id": "client",
            "own_user_id": "@alice:example.org",
            "room_id": "!room:example.org",
            "event_id": "$event",
            "recovery_state": "enabled",
            "backup_enabled": true,
            "backup_exists_on_server": false,
            "backup_error": null,
            "event_cache_path_exists": true,
            "crypto_store_path_exists": false,
            "event_cache": {
                "event_type": "m.room.encrypted",
                "session_id": "megolm-session",
                "sender": "@bob:example.org",
                "sender_device_id": null,
                "sender_key": "sender-key",
                "timestamp": 42,
                "membership": "join",
                "utd_reason": "MissingMegolmSession",
                "withheld_code": null
            },
            "crypto_store": {
                "inbound_group_session_exists": false,
                "room_inbound_group_session_count": 2,
                "direct_withheld_info_exists": true,
                "received_room_key_bundle_count": 3,
                "received_room_key_bundle_from_sender": true,
                "room_key_backup_marked_fully_downloaded": false,
                "sender_device_known": true,
                "sender_device_trust_state": "verified",
                "sender_olm_session_count": 4,
                "total_key_request_count": 5,
                "matching_key_requests": [{
                    "request_id": "request",
                    "sent_out": true,
                    "request_recipient": null
                }]
            },
            "diagnosis": "Missing inbound group session",
            "recommended_next_step": "Restore room keys"
        }),
    );
}

#[test]
fn absent_event_and_default_crypto_store_preserve_null_and_zero_serialization() {
    let diagnostics = UnableToDecryptDiagnostics {
        client_id: "client".to_owned(),
        own_user_id: None,
        room_id: "!room:example.org".to_owned(),
        event_id: "$event".to_owned(),
        recovery_state: SecurityRecoveryState::Unknown,
        backup_enabled: false,
        backup_exists_on_server: None,
        backup_error: Some("offline".to_owned()),
        event_cache_path_exists: false,
        crypto_store_path_exists: false,
        event_cache: None,
        crypto_store: UnableToDecryptCryptoStoreDiagnostics::default(),
        diagnosis: "No cached event".to_owned(),
        recommended_next_step: "Wait for sync".to_owned(),
    };

    assert_verification_wire_round_trip(
        diagnostics,
        json!({
            "client_id": "client",
            "own_user_id": null,
            "room_id": "!room:example.org",
            "event_id": "$event",
            "recovery_state": "unknown",
            "backup_enabled": false,
            "backup_exists_on_server": null,
            "backup_error": "offline",
            "event_cache_path_exists": false,
            "crypto_store_path_exists": false,
            "event_cache": null,
            "crypto_store": {
                "inbound_group_session_exists": false,
                "room_inbound_group_session_count": 0,
                "direct_withheld_info_exists": false,
                "received_room_key_bundle_count": 0,
                "received_room_key_bundle_from_sender": false,
                "room_key_backup_marked_fully_downloaded": false,
                "sender_device_known": false,
                "sender_device_trust_state": null,
                "sender_olm_session_count": 0,
                "total_key_request_count": 0,
                "matching_key_requests": []
            },
            "diagnosis": "No cached event",
            "recommended_next_step": "Wait for sync"
        }),
    );
}

#[test]
fn crypto_store_rust_default_does_not_make_wire_fields_optional() {
    assert!(
        serde_json::from_value::<UnableToDecryptCryptoStoreDiagnostics>(json!({})).is_err(),
        "the Rust Default implementation must not change Serde's required-field contract",
    );
}

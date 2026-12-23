use serde_json::json;
use tungstn_ipc_types::verification::{
    CrossSigningPrivateKeyState, DeviceInfo, DeviceVerificationState, RecoveryKeyCreationResult,
    RecoverySetupCapability, RemoteBackupState, SasEmoji, SecurityBackupState,
    SecurityRecoveryState, SecurityState, VerificationAction, VerificationDirection,
    VerificationFlowRef, VerificationSession, VerificationSessionState,
};

use super::assert_verification_wire_round_trip;

#[test]
fn recovery_creation_preserves_export_metadata_and_accepts_old_results() {
    let old: RecoveryKeyCreationResult =
        serde_json::from_value(json!({ "recovery_key": "synthetic" })).expect("old result");
    assert!(old.recovery_key_id.is_none());
    assert!(old.homeserver_url.is_none());
    assert!(old.user_id.is_none());
    assert_verification_wire_round_trip(
        RecoveryKeyCreationResult {
            recovery_key: "synthetic".to_owned(),
            recovery_key_id: Some("public-id".to_owned()),
            user_id: Some("@test:example.org".to_owned()),
            homeserver_url: Some("https://delegated.example.org/".to_owned()),
        },
        json!({ "recovery_key": "synthetic", "recovery_key_id": "public-id", "user_id": "@test:example.org", "homeserver_url": "https://delegated.example.org/" }),
    );
}

#[test]
fn security_state_preserves_sdk_owned_enum_serialization() {
    let status = SecurityState {
        device_verification: DeviceVerificationState::Verified,
        can_verify_with_another_device: true,
        cross_signing_identity_exists: true,
        cross_signing_private_keys: CrossSigningPrivateKeyState::Partial,
        recovery: SecurityRecoveryState::Enabled,
        backup: SecurityBackupState::Downloading,
        remote_backup: RemoteBackupState::Present,
        recovery_setup: RecoverySetupCapability::Recover,
        recovery_key_id: Some("public-key-id".to_owned()),
    };

    assert_verification_wire_round_trip(
        status,
        json!({
            "device_verification": "verified",
            "can_verify_with_another_device": true,
            "cross_signing_identity_exists": true,
            "cross_signing_private_keys": "partial",
            "recovery": "enabled",
            "backup": "downloading",
            "remote_backup": "present",
            "recovery_setup": "recover",
            "recovery_key_id": "public-key-id"
        }),
    );
}

#[test]
fn missing_or_unknown_recovery_capability_never_authorizes_a_mutation() {
    let mut value = json!({
        "device_verification": "verified",
        "can_verify_with_another_device": true,
        "cross_signing_identity_exists": true,
        "cross_signing_private_keys": "complete",
        "recovery": "disabled",
        "backup": "enabled",
        "remote_backup": "present"
    });
    let old_state: SecurityState = serde_json::from_value(value.clone()).expect("old wire state");
    assert_eq!(old_state.recovery_key_id, None);
    assert_eq!(
        old_state.recovery_setup,
        RecoverySetupCapability::Unavailable
    );
    value["recovery_setup"] = json!("future_operation");
    let unknown_state: SecurityState = serde_json::from_value(value).expect("future wire state");
    assert_eq!(
        unknown_state.recovery_setup,
        RecoverySetupCapability::Unavailable
    );
}

#[test]
fn device_and_sas_lists_preserve_nested_response_serialization() {
    let devices = vec![DeviceInfo {
        device_id: "DEVICE".to_owned(),
        display_name: Some("Desktop".to_owned()),
        last_seen_ip: None,
        last_seen_ts: Some(u64::MAX),
        verification_state: DeviceVerificationState::Verified,
        is_current: false,
    }];
    assert_verification_wire_round_trip(
        devices,
        json!([{
            "device_id": "DEVICE",
            "display_name": "Desktop",
            "last_seen_ip": null,
            "last_seen_ts": 18_446_744_073_709_551_615_u64,
            "verification_state": "verified",
            "is_current": false
        }]),
    );

    let emojis = vec![SasEmoji {
        symbol: "🐶".to_owned(),
        description: "Dog".to_owned(),
    }];
    assert_verification_wire_round_trip(emojis, json!([{ "symbol": "🐶", "description": "Dog" }]));
}

#[test]
fn scalar_and_unit_responses_preserve_bare_json_serialization() {
    assert_verification_wire_round_trip("flow".to_owned(), json!("flow"));
    assert_verification_wire_round_trip((), json!(null));
    assert_verification_wire_round_trip(u32::MAX, json!(4_294_967_295_u64));
}

#[test]
fn verification_session_snapshot_preserves_sdk_projection_serialization() {
    let session = VerificationSession {
        client_id: "client".to_owned(),
        flow: VerificationFlowRef {
            other_user_id: "@alice:example.org".to_owned(),
            flow_id: "flow".to_owned(),
        },
        direction: VerificationDirection::Incoming,
        other_device_id: Some("ALICE".to_owned()),
        is_self_verification: true,
        room_id: None,
        event_id: None,
        state: VerificationSessionState::ComparingEmojis {
            emojis: vec![SasEmoji {
                symbol: "🐶".to_owned(),
                description: "Dog".to_owned(),
            }],
            confirmed_by_us: false,
            available_actions: vec![
                VerificationAction::Confirm,
                VerificationAction::Mismatch,
                VerificationAction::Cancel,
            ],
        },
        sequence: 7,
    };

    assert_verification_wire_round_trip(
        vec![session],
        json!([{
            "client_id": "client",
            "flow": {
                "other_user_id": "@alice:example.org",
                "flow_id": "flow"
            },
            "direction": "incoming",
            "other_device_id": "ALICE",
            "is_self_verification": true,
            "room_id": null,
            "event_id": null,
            "state": {
                "phase": "comparing_emojis",
                "emojis": [{ "symbol": "🐶", "description": "Dog" }],
                "confirmed_by_us": false,
                "available_actions": ["confirm", "mismatch", "cancel"]
            },
            "sequence": 7
        }]),
    );
}

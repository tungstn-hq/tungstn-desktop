use serde_json::json;
use tungstn_ipc_types::verification::{
    CrossSigningAuthError, CrossSigningAuthFlow, CrossSigningAuthRequired, IdentityResetResult,
    RecoveryKeyCreationResult, RoomKeyBackupRestoreResult,
};

use super::super::assert_verification_wire_round_trip;

fn auth_required() -> CrossSigningAuthRequired {
    CrossSigningAuthRequired {
        session: None,
        flows: vec![CrossSigningAuthFlow {
            stages: vec!["m.login.password".to_owned()],
        }],
        completed: vec![],
        auth_error: Some(CrossSigningAuthError {
            kind: "M_FORBIDDEN".to_owned(),
            message: "Authentication failed".to_owned(),
        }),
        supports_password: true,
        supports_sso: false,
        supports_oauth: false,
    }
}

#[test]
fn identity_reset_results_preserve_every_production_tag_and_field() {
    let results = vec![
        IdentityResetResult::Complete,
        IdentityResetResult::AuthRequired {
            auth: auth_required(),
        },
        IdentityResetResult::OauthRequired {
            approval_url: "https://example.org/approve".to_owned(),
            session: Some("oauth-session".to_owned()),
        },
    ];

    assert_verification_wire_round_trip(
        results,
        json!([
            {
                "type": "complete"
            },
            {
                "type": "auth_required",
                "auth": {
                    "session": null,
                    "flows": [{ "stages": ["m.login.password"] }],
                    "completed": [],
                    "auth_error": {
                        "kind": "M_FORBIDDEN",
                        "message": "Authentication failed"
                    },
                    "supports_password": true,
                    "supports_sso": false,
                    "supports_oauth": false
                }
            },
            {
                "type": "oauth_required",
                "approval_url": "https://example.org/approve",
                "session": "oauth-session"
            }
        ]),
    );
}

#[test]
fn recovery_key_creation_and_unit_responses_preserve_serialization() {
    assert_verification_wire_round_trip(
        RecoveryKeyCreationResult {
            recovery_key: "recovery-key".to_owned(),
            recovery_key_id: None,
            user_id: None,
            homeserver_url: None,
        },
        json!({ "recovery_key": "recovery-key", "recovery_key_id": null, "user_id": null, "homeserver_url": null }),
    );
    assert_verification_wire_round_trip((), json!(null));
}

#[test]
fn room_key_backup_restore_preserves_exact_snake_case_serialization() {
    let result = RoomKeyBackupRestoreResult {
        room_id: "!room:example.org".to_owned(),
        backup_enabled: true,
        backup_exists_on_server: false,
        sessions_imported: usize::MAX,
    };

    assert_verification_wire_round_trip(
        result,
        json!({
            "room_id": "!room:example.org",
            "backup_enabled": true,
            "backup_exists_on_server": false,
            "sessions_imported": usize::MAX
        }),
    );
}

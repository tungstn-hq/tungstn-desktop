//! Wire request contracts for verification commands.

// Concrete DTO identifiers stay `A` so Serde preserves the legacy anonymous-struct diagnostics.
mod client_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
    }
}
pub(super) use client_request::A as ClientRequest;

mod request_device_verification_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) device_id: String,
    }
}
pub(super) use request_device_verification_request::A as RequestDeviceVerificationRequest;

mod request_user_verification_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) user_id: String,
    }
}
pub(super) use request_user_verification_request::A as RequestUserVerificationRequest;

mod ignored_device_trust_overrides_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) user_id: String,
    }
}
pub(super) use ignored_device_trust_overrides_request::A as IgnoredDeviceTrustOverridesRequest;

mod client_flow_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) flow: tungstn_ipc_types::VerificationFlowRef,
    }
}
pub(super) use client_flow_request::A as ClientFlowRequest;

mod reset_ignored_device_trust_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) user_id: String,
        pub(in crate::commands::verification::routing) device_id: String,
    }
}
pub(super) use reset_ignored_device_trust_request::A as ResetIgnoredDeviceTrustRequest;

mod delete_device_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) device_id: String,
        pub(in crate::commands::verification::routing) password: Option<String>,
    }
}
pub(super) use delete_device_request::A as DeleteDeviceRequest;

mod client_password_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) password: String,
    }
}
pub(super) use client_password_request::A as ClientPasswordRequest;

mod client_password_uiaa_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) password: String,
        pub(in crate::commands::verification::routing) uiaa_session: Option<String>,
    }
}
pub(super) use client_password_uiaa_request::A as ClientPasswordUiaaRequest;

mod recover_with_recovery_key_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) recovery_key: String,
    }
}
pub(super) use recover_with_recovery_key_request::A as RecoverWithRecoveryKeyRequest;

mod restore_room_keys_from_backup_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) room_id: String,
    }
}
pub(super) use restore_room_keys_from_backup_request::A as RestoreRoomKeysFromBackupRequest;

mod diagnose_unable_to_decrypt_request {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub(in crate::commands::verification::routing) struct A {
        pub(in crate::commands::verification::routing) client_id: String,
        pub(in crate::commands::verification::routing) room_id: String,
        pub(in crate::commands::verification::routing) event_id: String,
    }
}
pub(super) use diagnose_unable_to_decrypt_request::A as DiagnoseUnableToDecryptRequest;

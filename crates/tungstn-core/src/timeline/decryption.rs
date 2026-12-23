//! Receive-failure projection. The SDK owns decryption and trust decisions;
//! these adapters only preserve its evidence for localized presentation.

use matrix_sdk::deserialized_responses::{UnableToDecryptReason, VerificationLevel, WithheldCode};
use matrix_sdk_base::crypto::types::events::UtdCause;

use super::{DecryptionFailureCause, EventContent};

pub(crate) fn cause_from_sdk(cause: UtdCause) -> DecryptionFailureCause {
    match cause {
        UtdCause::SentBeforeWeJoined => DecryptionFailureCause::SentBeforeWeJoined,
        UtdCause::HistoricalMessageAndBackupIsDisabled => {
            DecryptionFailureCause::HistoryUnavailable
        }
        UtdCause::HistoricalMessageAndDeviceIsUnverified => {
            DecryptionFailureCause::OwnDeviceUnverified
        }
        UtdCause::WithheldForUnverifiedOrInsecureDevice => {
            DecryptionFailureCause::WithheldForUnverifiedDevice
        }
        UtdCause::WithheldBySender => DecryptionFailureCause::WithheldBySender,
        UtdCause::VerificationViolation => DecryptionFailureCause::SenderIdentityChanged,
        UtdCause::UnsignedDevice => DecryptionFailureCause::SenderDeviceUnsigned,
        UtdCause::UnknownDevice => DecryptionFailureCause::SenderDeviceUnknown,
        UtdCause::Malformed | UtdCause::Unknown => DecryptionFailureCause::Unknown,
    }
}

/// Raw events lack the SDK timeline's backup/device context. Preserve only
/// explicit evidence; do not guess membership, history availability or readiness.
pub(crate) fn cause_from_raw(reason: &UnableToDecryptReason) -> DecryptionFailureCause {
    match reason {
        UnableToDecryptReason::MissingMegolmSession {
            withheld_code: None,
        }
        | UnableToDecryptReason::UnknownMegolmMessageIndex => {
            DecryptionFailureCause::MissingRoomKey
        }
        UnableToDecryptReason::MissingMegolmSession {
            withheld_code: Some(WithheldCode::Unverified),
        } => DecryptionFailureCause::WithheldForUnverifiedDevice,
        UnableToDecryptReason::MissingMegolmSession {
            withheld_code: Some(_),
        } => DecryptionFailureCause::WithheldBySender,
        UnableToDecryptReason::SenderIdentityNotTrusted(
            VerificationLevel::VerificationViolation,
        ) => DecryptionFailureCause::SenderIdentityChanged,
        UnableToDecryptReason::SenderIdentityNotTrusted(VerificationLevel::UnsignedDevice) => {
            DecryptionFailureCause::SenderDeviceUnsigned
        }
        UnableToDecryptReason::SenderIdentityNotTrusted(VerificationLevel::None(_)) => {
            DecryptionFailureCause::SenderDeviceUnknown
        }
        _ => DecryptionFailureCause::Unknown,
    }
}

pub(crate) fn encrypted_content(cause: DecryptionFailureCause) -> EventContent {
    // This bounded label is for older clients. Never expose SDK debug output,
    // server-provided reasons, keys, session IDs or plaintext in a failure label.
    let reason = match cause {
        DecryptionFailureCause::MissingRoomKey => "Decryption key is not available on this device",
        DecryptionFailureCause::SentBeforeWeJoined => "Message was sent before you joined",
        DecryptionFailureCause::HistoryUnavailable => {
            "Message history is not available on this device"
        }
        DecryptionFailureCause::OwnDeviceUnverified => {
            "Confirm this device to access message history"
        }
        DecryptionFailureCause::WithheldForUnverifiedDevice => {
            "Sender did not share the key with this unverified device"
        }
        DecryptionFailureCause::WithheldBySender => "Sender did not share the key",
        DecryptionFailureCause::SenderIdentityChanged => "Sender identity is no longer verified",
        DecryptionFailureCause::SenderDeviceUnsigned => "Sender device is not signed by its owner",
        DecryptionFailureCause::SenderDeviceUnknown => {
            "Sender device could not be securely identified"
        }
        DecryptionFailureCause::UnsupportedEncryption => "Unsupported message encryption",
        DecryptionFailureCause::Unknown => "Unable to decrypt this message",
    };
    EventContent::Encrypted {
        reason: reason.to_owned(),
        cause,
    }
}

#[cfg(test)]
mod tests;

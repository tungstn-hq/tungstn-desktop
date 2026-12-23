use matrix_sdk::QueueWedgeError;
use sha2::{Digest, Sha256};

use crate::timeline::{
    LocalSendAffectedDevices, LocalSendFailureAction, LocalSendFailureDescriptor,
    LocalSendFailureReason,
};

pub(super) const SEND_FAILURE_CONTRACT_VERSION: u16 = 1;

pub(super) fn describe_sdk_send_failure(
    error: &matrix_sdk::Error,
    is_recoverable: bool,
) -> LocalSendFailureDescriptor {
    let reason = if is_recoverable {
        LocalSendFailureReason::Transient
    } else {
        let wedge_error = QueueWedgeError::from(error);
        reason_from_queue_wedge(&wedge_error)
    };
    descriptor_for_reason(reason, is_recoverable)
}

pub(super) fn describe_stale_local_echo() -> LocalSendFailureDescriptor {
    descriptor_for_reason(LocalSendFailureReason::Generic, false)
}

pub(super) fn descriptor_for_reason(
    reason: LocalSendFailureReason,
    is_recoverable: bool,
) -> LocalSendFailureDescriptor {
    let available_actions = actions_for_reason(&reason, is_recoverable);
    let revision_value = serde_json::json!({
        "contract_version": SEND_FAILURE_CONTRACT_VERSION,
        "is_recoverable": is_recoverable,
        "reason": &reason,
        "available_actions": &available_actions,
    });
    let failure_revision = stable_hash("send-failure", &revision_value);
    let incident_key = is_security_incident(&reason).then(|| {
        stable_hash(
            "send-security-incident",
            &serde_json::json!({
                "contract_version": SEND_FAILURE_CONTRACT_VERSION,
                "reason": &reason,
            }),
        )
    });

    LocalSendFailureDescriptor {
        contract_version: SEND_FAILURE_CONTRACT_VERSION,
        reason,
        available_actions,
        failure_revision,
        incident_key,
    }
}

pub(super) fn reason_from_queue_wedge(error: &QueueWedgeError) -> LocalSendFailureReason {
    match error {
        QueueWedgeError::InsecureDevices { user_device_map } => {
            let affected = user_device_map
                .iter()
                .map(|(user_id, device_ids)| {
                    let mut device_ids = device_ids
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>();
                    device_ids.sort();
                    device_ids.dedup();
                    LocalSendAffectedDevices {
                        user_id: user_id.to_string(),
                        device_ids,
                    }
                })
                .collect();
            LocalSendFailureReason::InsecureDevices { affected }
        }
        QueueWedgeError::IdentityViolations { users } => {
            let mut user_ids = users.iter().map(ToString::to_string).collect::<Vec<_>>();
            user_ids.sort();
            user_ids.dedup();
            LocalSendFailureReason::IdentityViolations { user_ids }
        }
        QueueWedgeError::CrossVerificationRequired => {
            LocalSendFailureReason::CrossVerificationRequired
        }
        QueueWedgeError::MissingMediaContent => LocalSendFailureReason::MissingMediaContent,
        QueueWedgeError::InvalidMimeType { mime_type } => LocalSendFailureReason::InvalidMimeType {
            mime_type: mime_type.clone(),
        },
        QueueWedgeError::GenericApiError { .. } | QueueWedgeError::ExpiredAccessToken => {
            LocalSendFailureReason::Generic
        }
    }
}

pub(super) fn actions_for_reason(
    reason: &LocalSendFailureReason,
    is_recoverable: bool,
) -> Vec<LocalSendFailureAction> {
    use LocalSendFailureAction as Action;

    if is_recoverable {
        return vec![Action::Retry, Action::Discard];
    }

    match reason {
        LocalSendFailureReason::InsecureDevices { .. } => vec![
            Action::Retry,
            Action::IgnoreDeviceTrustAndResend,
            Action::Discard,
        ],
        LocalSendFailureReason::IdentityViolations { .. } => vec![
            Action::Retry,
            Action::VerifyUsers,
            Action::WithdrawVerificationAndResend,
            Action::Discard,
        ],
        LocalSendFailureReason::CrossVerificationRequired => {
            vec![Action::Retry, Action::VerifyOwnSession, Action::Discard]
        }
        LocalSendFailureReason::MissingMediaContent
        | LocalSendFailureReason::InvalidMimeType { .. } => vec![Action::Discard],
        LocalSendFailureReason::Transient
        | LocalSendFailureReason::Generic
        | LocalSendFailureReason::Unknown => vec![Action::Retry, Action::Discard],
    }
}

fn is_security_incident(reason: &LocalSendFailureReason) -> bool {
    matches!(
        reason,
        LocalSendFailureReason::InsecureDevices { .. }
            | LocalSendFailureReason::IdentityViolations { .. }
            | LocalSendFailureReason::CrossVerificationRequired
    )
}

fn stable_hash(namespace: &str, value: &serde_json::Value) -> String {
    let mut digest = Sha256::new();
    digest.update(namespace.as_bytes());
    digest.update([0]);
    digest.update(
        serde_json::to_vec(value).expect("send-failure descriptors contain only serializable data"),
    );
    format!("{:x}", digest.finalize())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use matrix_sdk::ruma::{device_id, user_id};

    use super::*;

    #[test]
    fn insecure_devices_are_sorted_and_authorize_only_the_paired_override() {
        let reason = reason_from_queue_wedge(&QueueWedgeError::InsecureDevices {
            user_device_map: BTreeMap::from([(
                user_id!("@alice:example.org").to_owned(),
                vec![
                    device_id!("Z").to_owned(),
                    device_id!("A").to_owned(),
                    device_id!("A").to_owned(),
                ],
            )]),
        });
        assert_eq!(
            reason,
            LocalSendFailureReason::InsecureDevices {
                affected: vec![LocalSendAffectedDevices {
                    user_id: "@alice:example.org".to_owned(),
                    device_ids: vec!["A".to_owned(), "Z".to_owned()],
                }],
            }
        );

        let descriptor = descriptor_for_reason(reason, false);
        assert_eq!(
            descriptor.available_actions,
            vec![
                LocalSendFailureAction::Retry,
                LocalSendFailureAction::IgnoreDeviceTrustAndResend,
                LocalSendFailureAction::Discard,
            ]
        );
        assert!(descriptor.incident_key.is_some());
    }

    #[test]
    fn identity_incident_hash_is_stable_across_sdk_ordering() {
        let first = descriptor_for_reason(
            reason_from_queue_wedge(&QueueWedgeError::IdentityViolations {
                users: vec![
                    user_id!("@z:example.org").to_owned(),
                    user_id!("@a:example.org").to_owned(),
                ],
            }),
            false,
        );
        let second = descriptor_for_reason(
            reason_from_queue_wedge(&QueueWedgeError::IdentityViolations {
                users: vec![
                    user_id!("@a:example.org").to_owned(),
                    user_id!("@z:example.org").to_owned(),
                ],
            }),
            false,
        );

        assert_eq!(first.failure_revision, second.failure_revision);
        assert_eq!(first.incident_key, second.incident_key);
    }

    #[test]
    fn every_current_sdk_wedge_reason_has_a_typed_projection() {
        let cases = [
            (
                QueueWedgeError::CrossVerificationRequired,
                LocalSendFailureReason::CrossVerificationRequired,
            ),
            (
                QueueWedgeError::MissingMediaContent,
                LocalSendFailureReason::MissingMediaContent,
            ),
            (
                QueueWedgeError::InvalidMimeType {
                    mime_type: "application/invalid".to_owned(),
                },
                LocalSendFailureReason::InvalidMimeType {
                    mime_type: "application/invalid".to_owned(),
                },
            ),
            (
                QueueWedgeError::GenericApiError {
                    msg: "server rejected request".to_owned(),
                },
                LocalSendFailureReason::Generic,
            ),
        ];

        for (sdk_reason, expected) in cases {
            assert_eq!(reason_from_queue_wedge(&sdk_reason), expected);
        }
    }

    #[test]
    fn recoverable_failures_never_authorize_a_trust_change() {
        let descriptor = descriptor_for_reason(LocalSendFailureReason::Transient, true);
        assert_eq!(
            descriptor.available_actions,
            vec![
                LocalSendFailureAction::Retry,
                LocalSendFailureAction::Discard
            ]
        );
        assert_eq!(descriptor.incident_key, None);
    }

    #[test]
    fn media_and_unknown_failures_are_not_bulk_groupable() {
        for reason in [
            LocalSendFailureReason::MissingMediaContent,
            LocalSendFailureReason::Unknown,
        ] {
            assert_eq!(descriptor_for_reason(reason, false).incident_key, None);
        }
    }
}

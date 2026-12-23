use std::{collections::BTreeMap, sync::Arc};

use crate::timeline::{
    DecryptionFailureCause, EventContent, TimelineEventData, convert_timeline_event,
};
use matrix_sdk::deserialized_responses::TimelineEvent;
use matrix_sdk::ruma::{
    DeviceId, OneTimeKeyAlgorithm, OwnedDeviceId, OwnedOneTimeKeyId, OwnedUserId, RoomId,
    TransactionId,
    api::client::{
        keys::{claim_keys, get_keys, upload_keys, upload_signatures},
        to_device::send_event_to_device,
    },
    encryption::OneTimeKey,
    events::{AnyMessageLikeEventContent, room::message::RoomMessageEventContent},
    serde::Raw,
    to_device::DeviceIdOrAllDevices,
};
use matrix_sdk_base::crypto::{
    DecryptionSettings, EncryptionSyncChanges, OlmMachine, RoomEventDecryptionResult,
    TrustRequirement,
    types::{
        events::room::encrypted::EncryptedEvent,
        requests::{AnyOutgoingRequest, OutgoingRequest, ToDeviceRequest},
    },
};
use serde_json::json;

pub(super) const MESSAGE: &str = "Synthetic policy qualification message";

/// A deterministic relay for SDK-produced public keys and one-time keys.
/// It performs no cryptography or recipient/trust decisions of its own.
pub(super) struct KeyDirectory {
    pub(super) keys: get_keys::v3::Response,
    one_time_keys: BTreeMap<
        OwnedUserId,
        BTreeMap<OwnedDeviceId, BTreeMap<OwnedOneTimeKeyId, Raw<OneTimeKey>>>,
    >,
}

impl KeyDirectory {
    pub(super) fn new() -> Self {
        Self {
            keys: get_keys::v3::Response::new(),
            one_time_keys: BTreeMap::new(),
        }
    }

    pub(super) async fn publish(&mut self, machine: &OlmMachine, cross_sign: bool) {
        // Bootstrap before the first upload so the SDK includes the device's
        // owner signature in its initial published keys.
        if cross_sign {
            self.bootstrap(machine, false).await;
        }
        for request in machine
            .outgoing_requests()
            .await
            .expect("outgoing requests")
        {
            if matches!(request.request(), AnyOutgoingRequest::KeysUpload(_)) {
                self.upload(machine, &request).await;
            }
        }
    }

    pub(super) async fn bootstrap(&mut self, machine: &OlmMachine, reset: bool) {
        let bootstrap = machine
            .bootstrap_cross_signing(reset)
            .await
            .expect("bootstrap synthetic identity");
        let keys = bootstrap.upload_signing_keys_req;
        let user = machine.user_id().to_owned();
        self.keys.master_keys.insert(
            user.clone(),
            raw_json(&keys.master_key.expect("master key")),
        );
        self.keys.self_signing_keys.insert(
            user.clone(),
            raw_json(&keys.self_signing_key.expect("self signing key")),
        );
        self.keys.user_signing_keys.insert(
            user,
            raw_json(&keys.user_signing_key.expect("user signing key")),
        );
        if let Some(upload) = bootstrap.upload_keys_req {
            self.upload(machine, &upload).await;
        }
        self.apply_signatures(&bootstrap.upload_signatures_req.signed_keys);
    }

    pub(super) fn apply_signatures(
        &mut self,
        upload: &BTreeMap<OwnedUserId, upload_signatures::v3::SignedKeys>,
    ) {
        // Only relay signatures made by the SDK, preserving existing signatures.
        for (user, signatures) in upload {
            for (key_id, raw) in signatures {
                let signed: serde_json::Value =
                    serde_json::from_str(raw.get()).expect("SDK signed key");
                if signed.get("device_id").is_some() {
                    let stored = self
                        .keys
                        .device_keys
                        .get_mut(user)
                        .and_then(|devices| devices.get_mut(<&DeviceId>::from(key_id)))
                        .expect("signature targets a published device");
                    merge_signatures(stored, &signed);
                } else {
                    let stored = self
                        .keys
                        .master_keys
                        .get_mut(user)
                        .expect("signature targets a published identity");
                    merge_signatures(stored, &signed);
                }
            }
        }
    }

    async fn upload(&mut self, machine: &OlmMachine, outgoing: &OutgoingRequest) {
        let AnyOutgoingRequest::KeysUpload(upload) = outgoing.request() else {
            panic!("expected SDK key upload");
        };
        if let Some(keys) = &upload.device_keys {
            self.keys
                .device_keys
                .entry(machine.user_id().to_owned())
                .or_default()
                .insert(machine.device_id().to_owned(), keys.clone());
        }
        self.one_time_keys
            .entry(machine.user_id().to_owned())
            .or_default()
            .entry(machine.device_id().to_owned())
            .or_default()
            .extend(upload.one_time_keys.clone());
        machine
            .mark_request_as_sent(
                outgoing.request_id(),
                &upload_keys::v3::Response::new(BTreeMap::from([(
                    OneTimeKeyAlgorithm::SignedCurve25519,
                    50u32.into(),
                )])),
            )
            .await
            .expect("acknowledge SDK key upload");
    }

    pub(super) async fn query(&self, machine: &OlmMachine) {
        machine
            .mark_request_as_sent(&TransactionId::new(), &self.keys)
            .await
            .expect("deliver published SDK keys");
    }

    pub(super) async fn establish_sessions(&mut self, sender: &OlmMachine) {
        let Some((id, request)) = sender
            .get_missing_sessions(self.keys.device_keys.keys().map(AsRef::as_ref))
            .await
            .expect("request missing Olm sessions")
        else {
            return;
        };
        let mut response = claim_keys::v3::Response::new(BTreeMap::new());
        for (user, devices) in request.one_time_keys {
            for device in devices.keys() {
                let (id, key) = self
                    .one_time_keys
                    .get_mut(&user)
                    .expect("published user")
                    .get_mut(device)
                    .expect("published one-time keys")
                    .pop_first()
                    .expect("unclaimed one-time key");
                response
                    .one_time_keys
                    .entry(user.clone())
                    .or_default()
                    .insert(device.clone(), BTreeMap::from([(id, key)]));
            }
        }
        sender
            .mark_request_as_sent(&id, &response)
            .await
            .expect("establish real SDK Olm sessions");
    }
}

pub(super) fn decryption_settings(requirement: TrustRequirement) -> DecryptionSettings {
    DecryptionSettings {
        sender_device_trust_requirement: requirement,
    }
}

pub(super) async fn deliver(
    sender: &OlmMachine,
    recipients: &[&OlmMachine],
    requests: &[Arc<ToDeviceRequest>],
) {
    for request in requests {
        for recipient in recipients {
            let Some(content) = request
                .messages
                .get(recipient.user_id())
                .and_then(|devices| {
                    devices.get(&DeviceIdOrAllDevices::DeviceId(
                        recipient.device_id().to_owned(),
                    ))
                })
            else {
                continue;
            };
            let event = raw_json(&json!({
                "sender": sender.user_id(),
                "type": request.event_type,
                "content": content,
            }));
            recipient
                .receive_sync_changes(
                    EncryptionSyncChanges {
                        to_device_events: vec![event],
                        changed_devices: &Default::default(),
                        one_time_keys_counts: &Default::default(),
                        unused_fallback_keys: None,
                        next_batch_token: None,
                    },
                    &decryption_settings(TrustRequirement::Untrusted),
                )
                .await
                .expect("receive SDK key share/withheld notification");
        }
        sender
            .mark_request_as_sent(&request.txn_id, &send_event_to_device::v3::Response::new())
            .await
            .expect("acknowledge SDK to-device request");
    }
}

pub(super) async fn encrypted_event(sender: &OlmMachine, room: &RoomId) -> Raw<EncryptedEvent> {
    let encrypted = sender
        .encrypt_room_event(
            room,
            AnyMessageLikeEventContent::RoomMessage(RoomMessageEventContent::text_plain(MESSAGE)),
        )
        .await
        .expect("encrypt synthetic message with SDK Megolm session");
    raw_json(&json!({
        "event_id": "$policy-evaluation:example.org",
        "origin_server_ts": 1,
        "sender": sender.user_id(),
        "type": "m.room.encrypted",
        "content": encrypted.content,
    }))
}

pub(super) async fn assert_decrypts(
    recipient: &OlmMachine,
    room: &RoomId,
    event: &Raw<EncryptedEvent>,
    requirement: TrustRequirement,
) {
    let decrypted = recipient
        .decrypt_room_event(event, room, &decryption_settings(requirement))
        .await
        .expect("recipient decrypts the SDK ciphertext");
    let json: serde_json::Value = serde_json::from_str(decrypted.event.json().get())
        .expect("deserialize decrypted synthetic event");
    assert_eq!(json["content"]["body"], MESSAGE);
}

/// Project an actual SDK failure through both receive adapters. The synthetic
/// context is only used for trust/explicit-withheld cases, which ignore history.
pub(super) async fn assert_receive_failure(
    recipient: &OlmMachine,
    room: &RoomId,
    event: &Raw<EncryptedEvent>,
    requirement: TrustRequirement,
    expected: DecryptionFailureCause,
) -> TimelineEventData {
    use matrix_sdk_base::crypto::types::events::{CryptoContextInfo, UtdCause};

    let RoomEventDecryptionResult::UnableToDecrypt(info) = recipient
        .try_decrypt_room_event(event, room, &decryption_settings(requirement))
        .await
        .expect("SDK decryption attempt")
    else {
        panic!("expected a receive failure");
    };
    let sdk_cause = UtdCause::determine(
        event.cast_ref_unchecked(),
        CryptoContextInfo {
            device_creation_ts: matrix_sdk::ruma::MilliSecondsSinceUnixEpoch(0u32.into()),
            this_device_is_verified: true,
            backup_exists_on_server: false,
            is_backup_configured: false,
        },
        &info,
    );
    assert_eq!(
        crate::timeline::decryption::cause_from_sdk(sdk_cause),
        expected
    );
    let projected = convert_timeline_event(&TimelineEvent::from_utd(
        event.clone().cast_unchecked(),
        info,
    ))
    .expect("encrypted event projection");
    assert!(
        matches!(projected.content, EventContent::Encrypted { cause, .. } if cause == expected)
    );
    projected
}

fn raw_json<T>(value: &impl serde::Serialize) -> Raw<T> {
    Raw::from_json(serde_json::value::to_raw_value(value).expect("serialize SDK protocol value"))
}

fn merge_signatures<T>(stored: &mut Raw<T>, signed: &serde_json::Value) {
    let mut key: serde_json::Value =
        serde_json::from_str(stored.json().get()).expect("published key");
    for field in ["user_id", "device_id", "keys", "algorithms", "usage"] {
        assert_eq!(
            key[field], signed[field],
            "signature upload must preserve public keys"
        );
    }
    for (signer, additions) in signed["signatures"].as_object().expect("SDK signatures") {
        key["signatures"]
            .as_object_mut()
            .expect("original signatures")
            .entry(signer.clone())
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("signer signatures")
            .extend(additions.as_object().expect("uploaded signatures").clone());
    }
    *stored = raw_json(&key);
}

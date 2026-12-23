use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const VOIP_E2EE_EVENT_TYPE: &str = "io.element.call.encryption_keys";
pub const VOIP_E2EE_ALGORITHM: &str = "io.element.call.encryption_keys";
pub const VOIP_E2EE_PERIODIC_ROTATION_MS: u64 = 10 * 60 * 1000;
pub(super) const MAX_FUTURE_SKEW_MS: u64 = 5 * 60 * 1000;
pub const VOIP_E2EE_USE_KEY_DELAY_MS: u64 = 1_000;
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptionKeysEventKeys {
    pub index: u8,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptionKeysEventMember {
    pub claimed_device_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptionKeysEventSession {
    pub call_id: String,
    pub application: String,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptionKeysEventContent {
    pub keys: EncryptionKeysEventKeys,
    pub room_id: String,
    pub member: EncryptionKeysEventMember,
    pub session: EncryptionKeysEventSession,
    pub sent_ts: u64,
}

pub fn parse_encryption_keys_event_content(
    value: &serde_json::Value,
) -> Option<EncryptionKeysEventContent> {
    let room_id = value.get("room_id")?.as_str()?.to_owned();

    let keys_value = value.get("keys")?;
    let key = keys_value.get("key")?.as_str()?.to_owned();
    let key_index = keys_value
        .get("index")
        .and_then(serde_json::Value::as_u64)
        .and_then(|index| u8::try_from(index).ok())?;

    let member_value = value.get("member")?;
    let claimed_device_id = member_value
        .get("claimed_device_id")
        .and_then(serde_json::Value::as_str)
        .or_else(|| {
            member_value
                .get("device_id")
                .and_then(serde_json::Value::as_str)
        })?
        .to_owned();
    let wire_id = member_value
        .get("id")
        .filter(|id| !id.is_null())
        .or_else(|| member_value.get("membership_id"));
    let member_id = match wire_id {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => Some(value.as_str().filter(|id| !id.is_empty())?.to_owned()),
    };

    let session_value = value.get("session");
    let call_id = session_value
        .and_then(|session| session.get("call_id"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let application = session_value
        .and_then(|session| session.get("application"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("m.call")
        .to_owned();
    let scope = session_value
        .and_then(|session| session.get("scope"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("m.room")
        .to_owned();
    let sent_ts = value
        .get("sent_ts")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or_else(now_ms);

    Some(EncryptionKeysEventContent {
        keys: EncryptionKeysEventKeys {
            index: key_index,
            key,
        },
        room_id,
        member: EncryptionKeysEventMember {
            claimed_device_id,
            id: member_id,
        },
        session: EncryptionKeysEventSession {
            call_id,
            application,
            scope,
        },
        sent_ts,
    })
}

#[derive(Debug, Clone)]
pub struct SenderKey {
    pub key_id: String,
    pub key_b64: String,
    pub key_index: u8,
    pub created_ts: u64,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn generate_key_b64() -> crate::error::Result<String> {
    use base64::Engine as _;

    let mut key = zeroize::Zeroizing::new([0u8; 16]);
    aws_lc_rs::rand::fill(key.as_mut())
        .map_err(|_| crate::error::CoreError::msg("Failed to generate a MatrixRTC sender key"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key.as_slice()))
}

pub fn generate_sender_key(previous: Option<&SenderKey>) -> crate::error::Result<SenderKey> {
    Ok(SenderKey {
        key_id: Uuid::new_v4().to_string(),
        key_b64: generate_key_b64()?,
        key_index: previous
            .map(|key| key.key_index.wrapping_add(1))
            .unwrap_or(0),
        created_ts: now_ms(),
    })
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;

    use super::{generate_key_b64, generate_sender_key};

    #[test]
    fn sender_keys_use_all_uuid_version_and_variant_bits() {
        let keys: Vec<_> = (0..64)
            .map(|_| {
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(generate_key_b64().expect("generate key"))
                    .expect("decode key")
            })
            .collect();
        assert!(keys.iter().any(|k| k[6] >> 4 != 4));
        assert!(keys.iter().any(|k| k[8] >> 6 != 2));
    }

    #[test]
    fn sender_key_rotation_wraps_index() {
        let first = generate_sender_key(None).expect("generate first key");
        assert_eq!(first.key_index, 0);
        let next = generate_sender_key(Some(&first)).expect("rotate key");
        assert_eq!(next.key_index, 1);
    }

    #[test]
    fn generated_sender_key_uses_matrixrtc_base64url_shape() {
        let key = generate_key_b64().expect("generate key");
        assert!(!key.contains('='));
        assert!(!key.contains('+'));
        assert!(!key.contains('/'));

        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(key)
            .expect("generated key should decode as unpadded base64url");
        assert_eq!(bytes.len(), 16);
    }
}

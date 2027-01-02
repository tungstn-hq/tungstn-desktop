use base64::{Engine as _, engine::general_purpose};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::Result;

use super::RoomEmoticons;

mod items;
mod repair_requests;
mod repairs;

pub(crate) use items::{
    create_emoticon, create_emoticon_pack, create_emoticon_pack_with_policy,
    create_emoticon_with_policy, delete_emoticon, delete_emoticon_pack, migrate_emoticon_pack,
    update_emoticon, update_emoticon_pack, update_emoticon_pack_with_policy,
    update_emoticon_with_policy,
};
pub(crate) use repair_requests::{
    claim_emoticon_repair_request, delete_emoticon_repair_request,
    mark_emoticon_repair_request_error, request_emoticon_repair,
};
pub(crate) use repairs::{
    delete_emoticon_metadata, delete_emoticon_repair, publish_repair_location,
    relink_emoticon_metadata, synthesize_missing_emoticon_sidecars, upsert_emoticon_metadata,
    upsert_emoticon_repair,
};

fn digest_sha256(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    format!("base64:{}", general_purpose::STANDARD.encode(digest))
}

async fn send_state_event_raw(
    handle: &RoomEmoticons,
    event_type: &str,
    state_key: &str,
    content: Value,
) -> Result<()> {
    handle
        .room
        .send_state_event_raw(event_type, state_key, content)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::digest_sha256;

    #[test]
    fn digest_sha256_uses_base64_prefix() {
        assert_eq!(
            digest_sha256(b"abc"),
            "base64:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0="
        );
    }
}

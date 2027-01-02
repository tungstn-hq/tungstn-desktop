use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use crate::emoticons::{
    EmoticonPackRef, ImagePack, TungstnEmojiMeta, TungstnEmojiRepair, TungstnEmojiRepairRequest,
};
use crate::room::{
    TUNGSTN_EMOJI_META_EVENT_TYPE, TUNGSTN_EMOJI_REPAIR_EVENT_TYPE,
    TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE,
};

use super::super::RoomEmoticons;
use super::events::ParsedStateEvent;

pub(super) struct EmoticonSidecars {
    pub(super) emoji_meta: Vec<TungstnEmojiMeta>,
    pub(super) emoji_repairs: Vec<TungstnEmojiRepair>,
    pub(super) repair_requests: Vec<TungstnEmojiRepairRequest>,
}

pub(in crate::room::emoticons) async fn can_repair_emoticons(handle: &RoomEmoticons) -> bool {
    if handle.room.state() != matrix_sdk::RoomState::Joined {
        return false;
    }
    let user_id = handle.room.own_user_id();
    let power_levels = handle.room.power_levels_or_default().await;
    power_levels.user_can_send_state(
        user_id,
        matrix_sdk::ruma::events::StateEventType::from(TUNGSTN_EMOJI_REPAIR_EVENT_TYPE),
    )
}

fn parse_string(value: &Map<String, Value>, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

fn parse_u32(value: &Map<String, Value>, key: &str) -> Option<u32> {
    value
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
}

fn parse_i64(value: &Map<String, Value>, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

fn parse_pack_ref(value: &Map<String, Value>) -> Option<EmoticonPackRef> {
    let pack_ref = value.get("pack_ref")?.as_object()?;
    Some(EmoticonPackRef {
        room_id: parse_string(pack_ref, "room_id")?,
        pack_state_key: parse_string(pack_ref, "pack_state_key")?,
        image_key: parse_string(pack_ref, "image_key")
            .or_else(|| parse_string(pack_ref, "shortcode"))?,
    })
}

fn parse_meta(content: &Map<String, Value>, state_key: &str) -> Option<TungstnEmojiMeta> {
    Some(TungstnEmojiMeta {
        emoji_id: parse_string(content, "emoji_id").unwrap_or_else(|| state_key.to_string()),
        pack_ref: parse_pack_ref(content)?,
        shortcode: parse_string(content, "shortcode")
            .or_else(|| parse_pack_ref(content).map(|pack_ref| pack_ref.image_key))
            .unwrap_or_default(),
        sha256: parse_string(content, "sha256")?,
        mime: parse_string(content, "mime")?,
        width: parse_u32(content, "width"),
        height: parse_u32(content, "height"),
        deleted: content
            .get("deleted")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

pub(crate) fn parse_repair(
    content: &Map<String, Value>,
    state_key: &str,
) -> Option<TungstnEmojiRepair> {
    Some(TungstnEmojiRepair {
        emoji_id: parse_string(content, "emoji_id").unwrap_or_else(|| state_key.to_string()),
        sha256: parse_string(content, "sha256")?,
        mxc_url: crate::media::validated_mxc(content.get("mxc_url")?.as_str()?)?.to_owned(),
        mirrors: content
            .get("mirrors")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                entry
                    .as_str()
                    .and_then(crate::media::validated_mxc)
                    .map(ToString::to_string)
            })
            .collect(),
        uploaded_by: parse_string(content, "uploaded_by")?,
        uploaded_at: parse_i64(content, "uploaded_at")?,
        verified_at: parse_i64(content, "verified_at"),
    })
}

fn parse_repair_request(
    content: &Map<String, Value>,
    state_key: &str,
) -> Option<TungstnEmojiRepairRequest> {
    Some(TungstnEmojiRepairRequest {
        emoji_id: parse_string(content, "emoji_id").unwrap_or_else(|| state_key.to_string()),
        sha256: parse_string(content, "sha256")?,
        requested_by: parse_string(content, "requested_by")?,
        requested_at: parse_i64(content, "requested_at")?,
        last_known_url: content
            .get("last_known_url")
            .and_then(Value::as_str)
            .and_then(crate::media::validated_mxc)
            .map(str::to_owned),
        attempts: parse_u32(content, "attempts").unwrap_or(1),
        claimed_by: parse_string(content, "claimed_by"),
        claimed_until: parse_i64(content, "claimed_until"),
        last_error: parse_string(content, "last_error"),
    })
}

pub(super) fn sidecars_from_state_events(state_events: &[ParsedStateEvent]) -> EmoticonSidecars {
    let mut emoji_meta = Vec::new();
    let mut emoji_repairs = Vec::new();
    let mut repair_requests = Vec::new();

    for event in state_events {
        match event.event_type.as_str() {
            TUNGSTN_EMOJI_META_EVENT_TYPE => {
                if let Some(meta) = parse_meta(&event.content, &event.state_key) {
                    emoji_meta.push(meta);
                }
            }
            TUNGSTN_EMOJI_REPAIR_EVENT_TYPE => {
                if let Some(repair) = parse_repair(&event.content, &event.state_key) {
                    emoji_repairs.push(repair);
                }
            }
            TUNGSTN_EMOJI_REPAIR_REQUEST_EVENT_TYPE => {
                if let Some(request) = parse_repair_request(&event.content, &event.state_key) {
                    repair_requests.push(request);
                }
            }
            _ => {}
        }
    }

    EmoticonSidecars {
        emoji_meta,
        emoji_repairs,
        repair_requests,
    }
}

pub(super) fn metadata_by_pack_ref(
    room_id: &str,
    emoji_meta: &[TungstnEmojiMeta],
) -> HashMap<(String, String), TungstnEmojiMeta> {
    // Sort by emoji_id so that when two sidecars claim the same (pack_state_key, image_key)
    // the winner is deterministic: alphabetically-first emoji_id wins.
    let mut sorted_meta = emoji_meta
        .iter()
        .filter(|meta| !meta.deleted && meta.pack_ref.room_id == room_id)
        .collect::<Vec<_>>();
    sorted_meta.sort_by(|left, right| left.emoji_id.cmp(&right.emoji_id));

    let mut meta_by_ref = HashMap::new();
    for meta in sorted_meta {
        meta_by_ref
            .entry((
                meta.pack_ref.pack_state_key.clone(),
                meta.pack_ref.image_key.clone(),
            ))
            .or_insert_with(|| meta.clone());
    }
    meta_by_ref
}

pub(super) fn repairs_by_emoji_id(
    emoji_repairs: &[TungstnEmojiRepair],
) -> HashMap<String, TungstnEmojiRepair> {
    emoji_repairs
        .iter()
        .map(|repair| (repair.emoji_id.clone(), repair.clone()))
        .collect()
}

/// Returns meta sidecars that reference an image key no longer present in any pack.
///
/// A meta entry is orphaned when its `(pack_state_key, image_key)` pair no longer
/// exists in the corresponding `ImagePack` — typically because a foreign client
/// renamed or removed the entry. Deleted meta sidecars are excluded.
pub(super) fn detect_orphaned_meta(
    room_id: &str,
    image_packs: &[ImagePack],
    emoji_meta: &[TungstnEmojiMeta],
) -> Vec<TungstnEmojiMeta> {
    let valid_refs = image_packs
        .iter()
        .flat_map(|pack| {
            pack.images
                .iter()
                .map(move |image| (pack.state_key.as_str(), image.key.as_str()))
        })
        .collect::<HashSet<_>>();

    emoji_meta
        .iter()
        .filter(|meta| {
            !meta.deleted
                && meta.pack_ref.room_id == room_id
                && !valid_refs.contains(&(
                    meta.pack_ref.pack_state_key.as_str(),
                    meta.pack_ref.image_key.as_str(),
                ))
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod sidecars_tests {
    use crate::emoticons::{
        EmoticonPackRef, EmoticonUsage, ImagePack, ImagePackImage, TungstnEmojiMeta,
    };

    use super::{detect_orphaned_meta, metadata_by_pack_ref};

    fn make_meta(
        emoji_id: &str,
        room_id: &str,
        pack_state_key: &str,
        image_key: &str,
        deleted: bool,
    ) -> TungstnEmojiMeta {
        TungstnEmojiMeta {
            emoji_id: emoji_id.to_string(),
            pack_ref: EmoticonPackRef {
                room_id: room_id.to_string(),
                pack_state_key: pack_state_key.to_string(),
                image_key: image_key.to_string(),
            },
            shortcode: image_key.to_string(),
            sha256: "base64:test".to_string(),
            mime: "image/webp".to_string(),
            width: None,
            height: None,
            deleted,
        }
    }

    fn make_pack(state_key: &str, image_keys: &[&str]) -> ImagePack {
        ImagePack {
            id: state_key.to_string(),
            state_key: state_key.to_string(),
            display_name: None,
            avatar_url: None,
            usage: EmoticonUsage::All,
            images: image_keys
                .iter()
                .map(|key| ImagePackImage {
                    key: (*key).to_string(),
                    url: format!("mxc://example/{key}"),
                    display_name: None,
                    body: None,
                    order: None,
                })
                .collect(),
            order: None,
        }
    }

    #[test]
    fn detect_orphaned_meta_identifies_stale_pack_refs() {
        let image_packs = vec![make_pack("fun", &["blobcat"])];
        let emoji_meta = vec![
            make_meta("te_1", "!room:example.org", "fun", "blobcat", false), // valid
            make_meta("te_2", "!room:example.org", "fun", "wave", false),    // orphan
            make_meta("te_3", "!room:example.org", "fun", "gone", true), // deleted orphan — excluded
            make_meta("te_4", "!other:example.org", "fun", "blobcat", false), // foreign room — excluded
        ];

        let orphans = detect_orphaned_meta("!room:example.org", &image_packs, &emoji_meta);
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0].emoji_id, "te_2");
    }

    #[test]
    fn detect_orphaned_meta_returns_empty_when_all_refs_valid() {
        let image_packs = vec![make_pack("fun", &["blobcat", "wave"])];
        let emoji_meta = vec![
            make_meta("te_1", "!room:example.org", "fun", "blobcat", false),
            make_meta("te_2", "!room:example.org", "fun", "wave", false),
        ];
        let orphans = detect_orphaned_meta("!room:example.org", &image_packs, &emoji_meta);
        assert!(orphans.is_empty());
    }

    #[test]
    fn meta_by_ref_dedup_picks_alphabetically_first_emoji_id() {
        let emoji_meta = [
            make_meta("te_zeta", "!room:example.org", "fun", "blobcat", false),
            make_meta("te_alpha", "!room:example.org", "fun", "blobcat", false),
        ];

        let meta_by_ref = metadata_by_pack_ref("!room:example.org", &emoji_meta);
        let winner = &meta_by_ref[&("fun".to_string(), "blobcat".to_string())];

        assert_eq!(winner.emoji_id, "te_alpha");
    }
}

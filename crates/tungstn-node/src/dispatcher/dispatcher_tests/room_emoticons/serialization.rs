use serde_json::json;
use tungstn_core::emoticons::{
    Emoticon, EmoticonPack, EmoticonPackRef, EmoticonUsage, ImagePack, ImagePackImage,
    RoomEmoticonState, TungstnEmojiMeta, TungstnEmojiRepair, TungstnEmojiRepairRequest,
};

fn pack_ref() -> EmoticonPackRef {
    EmoticonPackRef {
        room_id: "!room:example.org".to_owned(),
        pack_state_key: "pack".to_owned(),
        image_key: "wave".to_owned(),
    }
}

fn image() -> ImagePackImage {
    ImagePackImage {
        key: "wave".to_owned(),
        url: "mxc://example.org/wave".to_owned(),
        display_name: Some("Wave".to_owned()),
        body: None,
        order: None,
    }
}

fn image_pack() -> ImagePack {
    ImagePack {
        id: "room::pack".to_owned(),
        state_key: "pack".to_owned(),
        display_name: Some("Greetings".to_owned()),
        avatar_url: Some("mxc://example.org/avatar".to_owned()),
        usage: EmoticonUsage::All,
        images: vec![image()],
        order: None,
    }
}

fn metadata() -> TungstnEmojiMeta {
    TungstnEmojiMeta {
        emoji_id: "emoji-1".to_owned(),
        pack_ref: pack_ref(),
        shortcode: "wave".to_owned(),
        sha256: "base64:hash".to_owned(),
        mime: "image/png".to_owned(),
        width: Some(64),
        height: None,
        deleted: false,
    }
}

fn repair() -> TungstnEmojiRepair {
    TungstnEmojiRepair {
        emoji_id: "emoji-1".to_owned(),
        sha256: "base64:hash".to_owned(),
        mxc_url: "mxc://example.org/repaired".to_owned(),
        mirrors: vec!["mxc://mirror.example.org/wave".to_owned()],
        uploaded_by: "@alice:example.org".to_owned(),
        uploaded_at: i64::MIN,
        verified_at: Some(i64::MAX),
    }
}

fn repair_request() -> TungstnEmojiRepairRequest {
    TungstnEmojiRepairRequest {
        emoji_id: "emoji-1".to_owned(),
        sha256: "base64:hash".to_owned(),
        requested_by: "@bob:example.org".to_owned(),
        requested_at: 10,
        last_known_url: Some("mxc://example.org/original".to_owned()),
        attempts: u32::MAX,
        claimed_by: None,
        claimed_until: Some(i64::MAX),
        last_error: None,
    }
}

fn emoticon() -> Emoticon {
    Emoticon {
        shortcode: "wave".to_owned(),
        url: "mxc://example.org/wave".to_owned(),
        display_name: Some("Wave".to_owned()),
        body: None,
        usage: EmoticonUsage::Emoji,
        image: image(),
        emoji_id: Some("emoji-1".to_owned()),
        pack_ref: Some(pack_ref()),
        sha256: Some("base64:hash".to_owned()),
        mime: Some("image/png".to_owned()),
        width: Some(64),
        height: None,
        repair_url: Some("mxc://example.org/repaired".to_owned()),
        repair_mirrors: vec!["mxc://mirror.example.org/wave".to_owned()],
        local_url: Some("file:///emoji/wave".to_owned()),
        has_local_verified_copy: true,
        last_fetch_failed_at: None,
        last_validated_at: Some(20),
        last_validated_url: Some("mxc://example.org/repaired".to_owned()),
        last_request_opened_at: Some(21),
        last_request_claimed_at: None,
        last_repair_published_at: Some(22),
        bad_candidate_urls: vec!["mxc://bad.example.org/wave".to_owned()],
        bad_publishers: vec!["@bad:example.org".to_owned()],
        missing_sidecar: false,
    }
}

fn pack() -> EmoticonPack {
    EmoticonPack {
        id: "room::pack".to_owned(),
        state_key: "pack".to_owned(),
        name: "Greetings".to_owned(),
        avatar_url: Some("mxc://example.org/avatar".to_owned()),
        usage: EmoticonUsage::All,
        emoticons: vec![emoticon()],
        image_pack: image_pack(),
        event_type: None,
    }
}

#[test]
fn room_emoticon_state_preserves_every_nested_response_shape() {
    let state = RoomEmoticonState {
        can_edit: true,
        can_repair: false,
        packs: vec![pack()],
        image_packs: vec![image_pack()],
        emoji_meta: vec![metadata()],
        emoji_repairs: vec![repair()],
        repair_requests: vec![repair_request()],
        missing_sidecars: vec![pack_ref()],
        orphaned_meta: vec![metadata()],
        parent_space_packs: Vec::new(),
    };
    let pack_ref_json = json!({
        "room_id": "!room:example.org",
        "pack_state_key": "pack",
        "image_key": "wave"
    });
    let image_json = json!({
        "key": "wave",
        "url": "mxc://example.org/wave",
        "display_name": "Wave",
        "body": null
    });
    let image_pack_json = json!({
        "id": "room::pack",
        "state_key": "pack",
        "display_name": "Greetings",
        "avatar_url": "mxc://example.org/avatar",
        "usage": "All",
        "images": [image_json]
    });
    let metadata_json = json!({
        "emoji_id": "emoji-1",
        "pack_ref": pack_ref_json,
        "shortcode": "wave",
        "sha256": "base64:hash",
        "mime": "image/png",
        "width": 64,
        "height": null,
        "deleted": false
    });
    let repair_json = json!({
        "emoji_id": "emoji-1",
        "sha256": "base64:hash",
        "mxc_url": "mxc://example.org/repaired",
        "mirrors": ["mxc://mirror.example.org/wave"],
        "uploaded_by": "@alice:example.org",
        "uploaded_at": i64::MIN,
        "verified_at": i64::MAX
    });
    let request_json = json!({
        "emoji_id": "emoji-1",
        "sha256": "base64:hash",
        "requested_by": "@bob:example.org",
        "requested_at": 10,
        "last_known_url": "mxc://example.org/original",
        "attempts": u32::MAX,
        "claimed_by": null,
        "claimed_until": i64::MAX,
        "last_error": null
    });
    let emoticon_json = json!({
        "shortcode": "wave",
        "url": "mxc://example.org/wave",
        "display_name": "Wave",
        "body": null,
        "usage": "Emoji",
        "image": image_json,
        "emoji_id": "emoji-1",
        "pack_ref": pack_ref_json,
        "sha256": "base64:hash",
        "mime": "image/png",
        "width": 64,
        "height": null,
        "repair_url": "mxc://example.org/repaired",
        "repair_mirrors": ["mxc://mirror.example.org/wave"],
        "local_url": "file:///emoji/wave",
        "has_local_verified_copy": true,
        "last_fetch_failed_at": null,
        "last_validated_at": 20,
        "last_validated_url": "mxc://example.org/repaired",
        "last_request_opened_at": 21,
        "last_request_claimed_at": null,
        "last_repair_published_at": 22,
        "bad_candidate_urls": ["mxc://bad.example.org/wave"],
        "bad_publishers": ["@bad:example.org"],
        "missing_sidecar": false
    });
    let pack_json = json!({
        "id": "room::pack",
        "state_key": "pack",
        "name": "Greetings",
        "avatar_url": "mxc://example.org/avatar",
        "usage": "All",
        "emoticons": [emoticon_json],
        "image_pack": image_pack_json
    });

    assert_eq!(
        serde_json::to_value(state).expect("room emoticon state should serialize"),
        json!({
            "can_edit": true,
            "can_repair": false,
            "packs": [pack_json],
            "image_packs": [image_pack_json],
            "emoji_meta": [metadata_json],
            "emoji_repairs": [repair_json],
            "repair_requests": [request_json],
            "missing_sidecars": [pack_ref_json],
            "orphaned_meta": [metadata_json],
            "parent_space_packs": []
        })
    );
}

#[test]
fn unit_count_request_and_usage_response_families_preserve_serialization() {
    assert_eq!(
        serde_json::to_value(()).expect("unit should serialize"),
        json!(null)
    );
    assert_eq!(
        serde_json::to_value([0_u32, u32::MAX]).expect("counts should serialize"),
        json!([0, 4_294_967_295_u64])
    );
    assert_eq!(
        serde_json::to_value(repair_request()).expect("repair request should serialize"),
        json!({
            "emoji_id": "emoji-1",
            "sha256": "base64:hash",
            "requested_by": "@bob:example.org",
            "requested_at": 10,
            "last_known_url": "mxc://example.org/original",
            "attempts": 4_294_967_295_u64,
            "claimed_by": null,
            "claimed_until": i64::MAX,
            "last_error": null
        })
    );
    assert_eq!(
        serde_json::to_value([
            EmoticonUsage::Emoji,
            EmoticonUsage::Sticker,
            EmoticonUsage::All,
            EmoticonUsage::Inherit,
        ])
        .expect("usage variants should serialize"),
        json!(["Emoji", "Sticker", "All", "Inherit"])
    );
}

#[test]
fn emoticon_pack_and_image_optional_interop_fields_serialize_with_exact_keys() {
    let mut img = image();
    img.order = Some("02".to_owned());
    let mut img_pack = image_pack();
    img_pack.order = Some("01".to_owned());
    img_pack.images = vec![img];
    let mut p = pack();
    p.event_type = Some("im.ponies.room_emotes".to_owned());
    p.image_pack = img_pack;

    let value = serde_json::to_value(p).expect("pack with interop fields should serialize");
    assert_eq!(value["event_type"], "im.ponies.room_emotes");
    assert_eq!(value["image_pack"]["order"], "01");
    assert_eq!(value["image_pack"]["images"][0]["order"], "02");
}

use serde_json::json;
use tungstn_core::{
    client::{AccountEmoticonState, GlobalEmoticonPack},
    emoticons::{
        AccountImagePackRoomRef, Emoticon, EmoticonPack, EmoticonPackRef, EmoticonUsage, ImagePack,
        ImagePackImage, TungstnEmojiMeta, TungstnEmojiRepair,
    },
};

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
        id: "client::pack".to_owned(),
        state_key: "pack".to_owned(),
        display_name: Some("Greetings".to_owned()),
        avatar_url: Some("mxc://example.org/avatar".to_owned()),
        usage: EmoticonUsage::All,
        images: vec![image()],
        order: None,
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
        pack_ref: Some(EmoticonPackRef {
            room_id: "!room:example.org".to_owned(),
            pack_state_key: "pack".to_owned(),
            image_key: "wave".to_owned(),
        }),
        sha256: Some("base64:hash".to_owned()),
        mime: Some("image/png".to_owned()),
        width: Some(64),
        height: Some(64),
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
        id: "client::pack".to_owned(),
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
fn account_emoticon_state_preserves_nested_serialization_contract() {
    let state = AccountEmoticonState {
        can_create_pack: true,
        owned_packs: vec![pack()],
        global_packs: vec![GlobalEmoticonPack {
            room_id: "!room:example.org".to_owned(),
            room_name: Some("Example Room".to_owned()),
            pack_state_key: "pack".to_owned(),
            pack: pack(),
        }],
        owned_image_packs: vec![image_pack()],
        room_references: vec![AccountImagePackRoomRef {
            room_id: "!room:example.org".to_owned(),
            pack_state_key: "pack".to_owned(),
        }],
        emoji_meta: vec![TungstnEmojiMeta {
            emoji_id: "emoji-1".to_owned(),
            pack_ref: EmoticonPackRef {
                room_id: "!room:example.org".to_owned(),
                pack_state_key: "pack".to_owned(),
                image_key: "wave".to_owned(),
            },
            shortcode: "wave".to_owned(),
            sha256: "base64:hash".to_owned(),
            mime: "image/png".to_owned(),
            width: Some(64),
            height: None,
            deleted: false,
        }],
        emoji_repairs: vec![TungstnEmojiRepair {
            emoji_id: "emoji-1".to_owned(),
            sha256: "base64:hash".to_owned(),
            mxc_url: "mxc://example.org/repaired".to_owned(),
            mirrors: vec!["mxc://mirror.example.org/wave".to_owned()],
            uploaded_by: "@alice:example.org".to_owned(),
            uploaded_at: 10,
            verified_at: Some(11),
        }],
    };

    let image_json = json!({
        "key": "wave",
        "url": "mxc://example.org/wave",
        "display_name": "Wave",
        "body": null
    });
    let image_pack_json = json!({
        "id": "client::pack",
        "state_key": "pack",
        "display_name": "Greetings",
        "avatar_url": "mxc://example.org/avatar",
        "usage": "All",
        "images": [image_json]
    });
    let emoticon_json = json!({
        "shortcode": "wave",
        "url": "mxc://example.org/wave",
        "display_name": "Wave",
        "body": null,
        "usage": "Emoji",
        "image": image_json,
        "emoji_id": "emoji-1",
        "pack_ref": {
            "room_id": "!room:example.org",
            "pack_state_key": "pack",
            "image_key": "wave"
        },
        "sha256": "base64:hash",
        "mime": "image/png",
        "width": 64,
        "height": 64,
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
        "id": "client::pack",
        "state_key": "pack",
        "name": "Greetings",
        "avatar_url": "mxc://example.org/avatar",
        "usage": "All",
        "emoticons": [emoticon_json],
        "image_pack": image_pack_json
    });

    assert_eq!(
        serde_json::to_value(state).expect("account emoticon state should serialize"),
        json!({
            "can_create_pack": true,
            "owned_packs": [pack_json],
            "global_packs": [{
                "room_id": "!room:example.org",
                "room_name": "Example Room",
                "pack_state_key": "pack",
                "pack": pack_json
            }],
            "owned_image_packs": [image_pack_json],
            "room_references": [{
                "room_id": "!room:example.org",
                "pack_state_key": "pack"
            }],
            "emoji_meta": [{
                "emoji_id": "emoji-1",
                "pack_ref": {
                    "room_id": "!room:example.org",
                    "pack_state_key": "pack",
                    "image_key": "wave"
                },
                "shortcode": "wave",
                "sha256": "base64:hash",
                "mime": "image/png",
                "width": 64,
                "height": null,
                "deleted": false
            }],
            "emoji_repairs": [{
                "emoji_id": "emoji-1",
                "sha256": "base64:hash",
                "mxc_url": "mxc://example.org/repaired",
                "mirrors": ["mxc://mirror.example.org/wave"],
                "uploaded_by": "@alice:example.org",
                "uploaded_at": 10,
                "verified_at": 11
            }]
        })
    );
}

#[test]
fn empty_state_unit_and_usage_variants_preserve_serialization_contracts() {
    let empty = AccountEmoticonState {
        can_create_pack: false,
        owned_packs: Vec::new(),
        global_packs: Vec::new(),
        owned_image_packs: Vec::new(),
        room_references: Vec::new(),
        emoji_meta: Vec::new(),
        emoji_repairs: Vec::new(),
    };
    assert_eq!(
        serde_json::to_value(empty).expect("empty account emoticon state should serialize"),
        json!({
            "can_create_pack": false,
            "owned_packs": [],
            "global_packs": [],
            "owned_image_packs": [],
            "room_references": [],
            "emoji_meta": [],
            "emoji_repairs": []
        })
    );
    assert_eq!(
        serde_json::to_value([
            EmoticonUsage::Emoji,
            EmoticonUsage::Sticker,
            EmoticonUsage::All,
            EmoticonUsage::Inherit,
        ])
        .expect("emoticon usage should serialize"),
        json!(["Emoji", "Sticker", "All", "Inherit"])
    );
    assert_eq!(
        serde_json::to_value(()).expect("unit response should serialize"),
        json!(null)
    );
}

use serde_json::{Map, Value, json};

use crate::emoticons::{
    EmoticonUsage,
    content::{usage_from_content, usage_to_value},
};
use crate::room::{
    LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE, LEGACY_ROOM_EMOTES_EVENT_TYPE,
    ROOM_IMAGE_PACK_EVENT_TYPE, room_image_pack_event_precedence,
};

use super::{
    MAX_FUTURE_TOMBSTONE_SKEW_MS, ParsedStateEvent, RoomPackContent, image_pack_from_state_key,
    image_packs_from_state_events, next_pack_state_key, resolve_room_pack_content_for_key,
    resolve_room_pack_content_for_key_at, room_pack_contents_from_state_events,
    room_pack_contents_from_state_events_at,
};

fn obj(value: Value) -> Map<String, Value> {
    value.as_object().expect("JSON object fixture").clone()
}

fn parsed_event(
    event_type: &str,
    state_key: &str,
    origin_server_ts: Option<i64>,
    content: Value,
) -> ParsedStateEvent {
    ParsedStateEvent {
        event_type: event_type.to_string(),
        state_key: state_key.to_string(),
        content: obj(content),
        origin_server_ts,
    }
}

#[test]
fn event_precedence_ranks_v119_above_legacy_msc2545_above_ponies() {
    assert_eq!(
        room_image_pack_event_precedence(ROOM_IMAGE_PACK_EVENT_TYPE),
        Some(3)
    );
    assert_eq!(
        room_image_pack_event_precedence(LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE),
        Some(2)
    );
    assert_eq!(
        room_image_pack_event_precedence(LEGACY_ROOM_EMOTES_EVENT_TYPE),
        Some(1)
    );
    assert_eq!(room_image_pack_event_precedence("m.room.topic"), None);
}

#[test]
fn usage_from_content_prefers_explicit_entries() {
    assert_eq!(
        usage_from_content(Some(&json!(["emoticon"])), EmoticonUsage::All),
        EmoticonUsage::Emoji
    );
    assert_eq!(
        usage_from_content(Some(&json!(["sticker"])), EmoticonUsage::All),
        EmoticonUsage::Sticker
    );
    assert_eq!(
        usage_from_content(
            Some(&json!(["emoticon", "sticker"])),
            EmoticonUsage::Inherit
        ),
        EmoticonUsage::All
    );
}

#[test]
fn usage_from_content_falls_back_for_missing_or_unknown_values() {
    assert_eq!(
        usage_from_content(None, EmoticonUsage::Inherit),
        EmoticonUsage::Inherit
    );
    assert_eq!(
        usage_from_content(Some(&json!(["custom"])), EmoticonUsage::Sticker),
        EmoticonUsage::Sticker
    );
    assert_eq!(
        usage_from_content(Some(&json!("emoticon")), EmoticonUsage::Emoji),
        EmoticonUsage::Emoji
    );
}

#[test]
fn usage_to_value_omits_inherit_only_when_allowed() {
    assert_eq!(
        usage_to_value(EmoticonUsage::Emoji, true),
        Some(json!(["emoticon"]))
    );
    assert_eq!(
        usage_to_value(EmoticonUsage::Sticker, true),
        Some(json!(["sticker"]))
    );
    assert_eq!(
        usage_to_value(EmoticonUsage::All, true),
        Some(json!(["emoticon", "sticker"]))
    );
    assert_eq!(usage_to_value(EmoticonUsage::Inherit, true), None);
    assert_eq!(
        usage_to_value(EmoticonUsage::Inherit, false),
        Some(json!(["emoticon", "sticker"]))
    );
}

#[test]
fn image_pack_from_state_key_maps_pack_and_images() {
    let content = json!({
        "pack": {
            "display_name": "Cats",
            "avatar_url": "mxc://example/avatar",
            "usage": ["sticker"],
        },
        "images": {
            ":cat:": {
                "url": "mxc://example/cat",
                "display_name": "Cat",
                "body": "Cat body"
            },
            ":wave:": {
                "url": "mxc://example/wave"
            }
        }
    });

    let pack = image_pack_from_state_key(
        "cats".to_string(),
        content.as_object().expect("object content"),
    )
    .expect("pack should parse");

    assert_eq!(pack.id, "cats");
    assert_eq!(pack.state_key, "cats");
    assert_eq!(pack.display_name.as_deref(), Some("Cats"));
    assert_eq!(pack.avatar_url.as_deref(), Some("mxc://example/avatar"));
    assert_eq!(pack.usage, EmoticonUsage::Sticker);
    assert_eq!(pack.images.len(), 2);

    let cat = pack
        .images
        .iter()
        .find(|emote| emote.key == ":cat:")
        .expect("cat emoticon");
    assert_eq!(cat.display_name.as_deref(), Some("Cat"));
    assert_eq!(cat.body.as_deref(), Some("Cat body"));
}

#[test]
fn three_way_merge_is_order_independent_across_all_permutations() {
    let v119 = parsed_event(
        ROOM_IMAGE_PACK_EVENT_TYPE,
        "cats",
        Some(100),
        json!({ "pack": { "display_name": "V119" }, "images": {} }),
    );
    let msc2545 = parsed_event(
        LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
        "cats",
        Some(200),
        json!({ "pack": { "display_name": "MSC2545" }, "images": {} }),
    );
    let ponies = parsed_event(
        LEGACY_ROOM_EMOTES_EVENT_TYPE,
        "cats",
        Some(300),
        json!({ "pack": { "display_name": "Ponies" }, "images": {} }),
    );

    let all_three = [&v119, &msc2545, &ponies];
    let permutations = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ];

    for order in permutations {
        let events = order
            .into_iter()
            .map(|index| all_three[index].clone())
            .collect::<Vec<_>>();
        let merged = room_pack_contents_from_state_events(&events);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].event_type, ROOM_IMAGE_PACK_EVENT_TYPE);
        assert_eq!(merged[0].content["pack"]["display_name"], "V119");

        let single =
            resolve_room_pack_content_for_key(&events, "cats").expect("resolved single key");
        assert_eq!(single.event_type, ROOM_IMAGE_PACK_EVENT_TYPE);
        assert_eq!(single.content["pack"]["display_name"], "V119");
    }

    // Without v1.19, m.image_pack beats im.ponies.room_emotes regardless of order.
    for events in [
        vec![msc2545.clone(), ponies.clone()],
        vec![ponies.clone(), msc2545.clone()],
    ] {
        let merged = room_pack_contents_from_state_events(&events);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].event_type, LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE);
        assert_eq!(merged[0].content["pack"]["display_name"], "MSC2545");
    }
}

#[test]
fn higher_rank_tombstone_shadows_lower_rank_live_pack_when_ts_is_newer_or_equal() {
    for tombstone_ts in [100_i64, 250_i64] {
        let events = vec![
            parsed_event(
                LEGACY_ROOM_EMOTES_EVENT_TYPE,
                "cats",
                Some(100),
                json!({ "pack": { "display_name": "Legacy" }, "images": {} }),
            ),
            parsed_event(
                ROOM_IMAGE_PACK_EVENT_TYPE,
                "cats",
                Some(tombstone_ts),
                json!({}),
            ),
        ];

        let merged = room_pack_contents_from_state_events(&events);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].event_type, ROOM_IMAGE_PACK_EVENT_TYPE);
        assert!(
            merged[0].content.is_empty(),
            "tombstone_ts={tombstone_ts} >= live_ts=100 must resolve empty"
        );
        assert!(
            image_packs_from_state_events(&events).is_empty(),
            "shadowed pack must not appear as a live ImagePack"
        );
    }

    // Older higher-rank tombstone does NOT shadow newer lower-rank live pack.
    let newer_live = vec![
        parsed_event(ROOM_IMAGE_PACK_EVENT_TYPE, "cats", Some(99), json!({})),
        parsed_event(
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
            "cats",
            Some(100),
            json!({ "pack": { "display_name": "Recreated" }, "images": {} }),
        ),
    ];
    let merged = room_pack_contents_from_state_events(&newer_live);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].event_type, LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE);
    assert_eq!(merged[0].content["pack"]["display_name"], "Recreated");
    assert_eq!(image_packs_from_state_events(&newer_live).len(), 1);
}

#[test]
fn absent_timestamps_fall_back_to_live_over_tombstone_and_rank() {
    let cases = [(None, Some(100)), (Some(200), None), (None, None)];
    for (tombstone_ts, live_ts) in cases {
        let events = vec![
            parsed_event(ROOM_IMAGE_PACK_EVENT_TYPE, "cats", tombstone_ts, json!({})),
            parsed_event(
                LEGACY_ROOM_EMOTES_EVENT_TYPE,
                "cats",
                live_ts,
                json!({ "pack": { "display_name": "Live" }, "images": {} }),
            ),
        ];

        let resolved = resolve_room_pack_content_for_key(&events, "cats").expect("resolved pack");
        assert_eq!(
            resolved.event_type, LEGACY_ROOM_EMOTES_EVENT_TYPE,
            "absent ts ({tombstone_ts:?}, {live_ts:?}) must fall back to live pack"
        );
        assert_eq!(resolved.content["pack"]["display_name"], "Live");
    }

    // Lower-rank tombstone never shadows a higher-rank live pack even when newer.
    let lower_tombstone = vec![
        parsed_event(
            ROOM_IMAGE_PACK_EVENT_TYPE,
            "cats",
            Some(100),
            json!({ "pack": { "display_name": "Canonical" }, "images": {} }),
        ),
        parsed_event(LEGACY_ROOM_EMOTES_EVENT_TYPE, "cats", Some(999), json!({})),
    ];
    let resolved = resolve_room_pack_content_for_key(&lower_tombstone, "cats").expect("resolved");
    assert_eq!(resolved.event_type, ROOM_IMAGE_PACK_EVENT_TYPE);
    assert_eq!(resolved.content["pack"]["display_name"], "Canonical");

    // 3-way: rank-3 tombstone shadows older rank-2 live, but newer rank-1 live still wins.
    let three_way = vec![
        parsed_event(ROOM_IMAGE_PACK_EVENT_TYPE, "cats", Some(250), json!({})),
        parsed_event(
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
            "cats",
            Some(200),
            json!({ "pack": { "display_name": "Shadowed" }, "images": {} }),
        ),
        parsed_event(
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            "cats",
            Some(300),
            json!({ "pack": { "display_name": "Recreated Ponies" }, "images": {} }),
        ),
    ];
    let resolved = resolve_room_pack_content_for_key(&three_way, "cats").expect("resolved");
    assert_eq!(resolved.event_type, LEGACY_ROOM_EMOTES_EVENT_TYPE);
    assert_eq!(resolved.content["pack"]["display_name"], "Recreated Ponies");
}

#[test]
fn future_skewed_higher_rank_tombstone_cannot_shadow_live_lower_rank_pack() {
    let now_ms = 1_700_000_000_000_i64;
    let live = parsed_event(
        LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
        "cats",
        Some(now_ms - 10_000),
        json!({ "pack": { "display_name": "Live Draft" }, "images": {} }),
    );

    // Spoofed future timestamp beyond MAX_FUTURE_TOMBSTONE_SKEW_MS (now + 1_000_000 ms)
    // must be ignored as untrusted and MUST NOT shadow the live pack.
    let spoofed_future = vec![
        parsed_event(
            ROOM_IMAGE_PACK_EVENT_TYPE,
            "cats",
            Some(now_ms + 1_000_000),
            json!({}),
        ),
        live.clone(),
    ];
    let resolved = resolve_room_pack_content_for_key_at(&spoofed_future, "cats", now_ms)
        .expect("resolved pack");
    assert_eq!(resolved.event_type, LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE);
    assert_eq!(resolved.content["pack"]["display_name"], "Live Draft");

    let merged = room_pack_contents_from_state_events_at(&spoofed_future, now_ms);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].event_type, LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE);

    // Just 1 ms past the skew window is also ignored.
    let one_ms_over = vec![
        parsed_event(
            ROOM_IMAGE_PACK_EVENT_TYPE,
            "cats",
            Some(now_ms + MAX_FUTURE_TOMBSTONE_SKEW_MS + 1),
            json!({}),
        ),
        live.clone(),
    ];
    let resolved =
        resolve_room_pack_content_for_key_at(&one_ms_over, "cats", now_ms).expect("resolved pack");
    assert_eq!(resolved.event_type, LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE);

    // A normal recent tombstone within `<= now_ms + MAX_FUTURE_TOMBSTONE_SKEW_MS`
    // and `>= live.ts` DOES shadow the live pack.
    for valid_tombstone_ts in [now_ms, now_ms + MAX_FUTURE_TOMBSTONE_SKEW_MS] {
        let valid = vec![
            parsed_event(
                ROOM_IMAGE_PACK_EVENT_TYPE,
                "cats",
                Some(valid_tombstone_ts),
                json!({}),
            ),
            live.clone(),
        ];
        let resolved =
            resolve_room_pack_content_for_key_at(&valid, "cats", now_ms).expect("resolved pack");
        assert_eq!(resolved.event_type, ROOM_IMAGE_PACK_EVENT_TYPE);
        assert!(
            resolved.content.is_empty(),
            "tombstone ts={valid_tombstone_ts} within allowed skew must shadow live pack"
        );
    }
}

#[test]
fn next_pack_state_key_never_collides_with_live_pack_under_another_type() {
    // "Cats" has an empty v1.19 tombstone with older timestamp, but a live legacy pack.
    // "Archived" has only tombstones across types (or shadowed by a newer v1.19 tombstone).
    let state_events = vec![
        parsed_event(ROOM_IMAGE_PACK_EVENT_TYPE, "Cats", Some(50), json!({})),
        parsed_event(
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            "Cats",
            Some(100),
            json!({ "pack": { "display_name": "Live Cats" }, "images": {} }),
        ),
        parsed_event(
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
            "LiveDraft",
            Some(100),
            json!({ "pack": { "display_name": "Draft" }, "images": {} }),
        ),
        parsed_event(
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            "LiveDraft",
            Some(200),
            json!({}),
        ),
    ];
    let resolved = room_pack_contents_from_state_events(&state_events);
    assert_eq!(next_pack_state_key(&resolved, "Cats"), "Cats 2");
    assert_eq!(next_pack_state_key(&resolved, "LiveDraft"), "LiveDraft 2");

    // A state_key shadowed by a newer higher-rank tombstone resolves empty and can be reused.
    let shadowed_events = vec![
        parsed_event(
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            "ShadowedOld",
            Some(100),
            json!({ "pack": { "display_name": "Dead" }, "images": {} }),
        ),
        parsed_event(
            ROOM_IMAGE_PACK_EVENT_TYPE,
            "ShadowedOld",
            Some(200),
            json!({}),
        ),
    ];
    let shadowed_resolved = room_pack_contents_from_state_events(&shadowed_events);
    assert_eq!(
        next_pack_state_key(&shadowed_resolved, "Brand New"),
        "ShadowedOld"
    );
}

#[test]
fn next_pack_state_key_reuses_empty_tombstone_before_suffixing() {
    let events = vec![
        RoomPackContent {
            event_type: ROOM_IMAGE_PACK_EVENT_TYPE.to_string(),
            state_key: "Cats".to_string(),
            content: json!({ "pack": { "display_name": "Cats" }, "images": {} })
                .as_object()
                .expect("object")
                .clone(),
            origin_server_ts: Some(10),
        },
        RoomPackContent {
            event_type: ROOM_IMAGE_PACK_EVENT_TYPE.to_string(),
            state_key: "Old Pack".to_string(),
            content: serde_json::Map::new(),
            origin_server_ts: Some(20),
        },
    ];

    assert_eq!(next_pack_state_key(&events, "  New Pack  "), "Old Pack");
    assert_eq!(next_pack_state_key(&events, ""), "Pack");
}

#[test]
fn room_pack_rejects_overlong_media_locations() {
    for length in [250, 253] {
        let name = format!(
            "{}.{}.{}.{}",
            "a".repeat(63),
            "b".repeat(63),
            "c".repeat(63),
            "d".repeat(length - 192)
        );
        let url = format!("mxc://{name}/emoji");
        let pack = json!({"pack":{"avatar_url":url}, "images":{"invalid":{"url":url},"valid":{"url":"mxc://example.org/good"}}});
        let parsed = image_pack_from_state_key(
            "p".into(),
            pack.as_object().expect("pack JSON must be an object"),
        )
        .expect("pack fixture should parse");
        assert!(parsed.avatar_url.is_none());
        assert_eq!(parsed.images.len(), 1);
        assert_eq!(parsed.images[0].key, "valid");
    }
}

#[test]
fn packs_and_images_sort_deterministically_by_msc4377_order_and_keep_event_type() {
    let events = vec![
        parsed_event(
            ROOM_IMAGE_PACK_EVENT_TYPE,
            "zeta_unordered",
            Some(10),
            json!({
                "pack": { "display_name": "Zeta", "order": "bad\norder" },
                "images": {
                    "b_unord": { "url": "mxc://example.org/b" },
                    "a_unord": { "url": "mxc://example.org/a", "order": "🚀" },
                    "z_first": { "url": "mxc://example.org/z", "order": "01" },
                    "m_second": { "url": "mxc://example.org/m", "order": "02" },
                    "a_second_tie": { "url": "mxc://example.org/a2", "order": "02" }
                }
            }),
        ),
        parsed_event(
            LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE,
            "alpha_unordered",
            Some(20),
            json!({ "pack": { "display_name": "Alpha" }, "images": {} }),
        ),
        parsed_event(
            LEGACY_ROOM_EMOTES_EVENT_TYPE,
            "mid_ordered",
            Some(30),
            json!({ "pack": { "display_name": "Mid", "order": "05" }, "images": {} }),
        ),
        parsed_event(
            ROOM_IMAGE_PACK_EVENT_TYPE,
            "first_ordered",
            Some(40),
            json!({ "pack": { "display_name": "First", "order": "01" }, "images": {} }),
        ),
    ];

    let packs = super::image_packs_with_event_type_from_state_events(&events);
    let summary: Vec<(&str, Option<&str>, &str)> = packs
        .iter()
        .map(|(pack, event_type)| {
            (
                pack.state_key.as_str(),
                pack.order.as_deref(),
                event_type.as_str(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            ("first_ordered", Some("01"), ROOM_IMAGE_PACK_EVENT_TYPE),
            ("mid_ordered", Some("05"), LEGACY_ROOM_EMOTES_EVENT_TYPE),
            (
                "alpha_unordered",
                None,
                LEGACY_MSC2545_IMAGE_PACK_EVENT_TYPE
            ),
            ("zeta_unordered", None, ROOM_IMAGE_PACK_EVENT_TYPE),
        ]
    );

    let ordered_images: Vec<(&str, Option<&str>)> = packs[3]
        .0
        .images
        .iter()
        .map(|img| (img.key.as_str(), img.order.as_deref()))
        .collect();
    assert_eq!(
        ordered_images,
        vec![
            ("z_first", Some("01")),
            ("a_second_tie", Some("02")),
            ("m_second", Some("02")),
            ("a_unord", None),
            ("b_unord", None),
        ]
    );
}

use serde_json::json;
use tungstn_core::emoticons::EmoticonUsage;

use super::super::ClientRoomRequest;
use super::*;
use crate::commands::rooms::{
    CreateRoomEmoticonRequest, UpdateRoomEmoticonPackRequest, UpdateRoomEmoticonRequest,
};

#[test]
fn repeated_strings_and_optional_values_map_to_exact_invocation_slots() {
    let room: ClientRoomRequest =
        serde_json::from_value(json!(["room-client", "room-id"])).expect("shared room request");
    assert_eq!(
        (room.client_id, room.room_id),
        ("room-client".into(), "room-id".into())
    );

    let default_state: GetRoomEmoticonStateRequest = serde_json::from_value(json!({
        "clientId": "room-client",
        "roomId": "room-id"
    }))
    .expect("default get_room_emoticon_state request");
    assert!(!default_state.local_only);

    let local_state: GetRoomEmoticonStateRequest = serde_json::from_value(json!({
        "clientId": "room-client",
        "roomId": "room-id",
        "localOnly": true
    }))
    .expect("localOnly get_room_emoticon_state request");
    assert!(local_state.local_only);

    let null_local_state: GetRoomEmoticonStateRequest = serde_json::from_value(json!({
        "clientId": "room-client",
        "roomId": "room-id",
        "localOnly": null
    }))
    .expect("null localOnly defaults to false");
    assert!(!null_local_state.local_only);

    let positional_state: GetRoomEmoticonStateRequest =
        serde_json::from_value(json!(["room-client", "room-id"]))
            .expect("positional get_room_emoticon_state request");
    assert!(!positional_state.local_only);

    assert!(
        serde_json::from_value::<GetRoomEmoticonStateRequest>(json!({
            "clientId": "room-client",
            "roomId": "room-id",
            "localOnly": "yes"
        }))
        .is_err(),
        "non-boolean localOnly must fail deserialization"
    );

    let create: CreateRoomEmoticonPackRequest = serde_json::from_value(json!([
        "pack-client",
        "pack-room",
        "pack-name",
        "All",
        [7, 11],
        "image/sentinel"
    ]))
    .expect("create pack request");
    let (client, room, name, usage, bytes, mime) = create.into_parts();
    assert_eq!(
        (client.as_str(), room.as_str(), name.as_str()),
        ("pack-client", "pack-room", "pack-name")
    );
    assert!(matches!(usage, EmoticonUsage::All));
    assert_eq!(bytes.as_deref(), Some([7, 11].as_slice()));
    assert_eq!(mime.as_deref(), Some("image/sentinel"));

    let omitted_media: CreateRoomEmoticonPackRequest = serde_json::from_value(json!({
        "clientId": "no-media-client",
        "roomId": "no-media-room",
        "name": "no-media-pack",
        "usage": "Emoji"
    }))
    .expect("create pack request with omitted media");
    let (_, _, _, _, bytes, mime) = omitted_media.into_parts();
    assert_eq!((bytes, mime), (None, None));

    let state: ClientRoomStateKeyRequest =
        serde_json::from_value(json!(["state-client", "state-room", "state-key"]))
            .expect("state-key request");
    assert_eq!(
        state.into_parts(),
        (
            "state-client".into(),
            "state-room".into(),
            "state-key".into()
        )
    );

    let delete: DeleteRoomEmoticonRequest = serde_json::from_value(json!([
        "delete-client",
        "delete-room",
        "delete-state",
        "delete-shortcode"
    ]))
    .expect("delete request");
    assert_eq!(
        delete.into_parts(),
        (
            "delete-client".into(),
            "delete-room".into(),
            "delete-state".into(),
            "delete-shortcode".into()
        )
    );

    let emoji: ClientRoomEmojiIdRequest =
        serde_json::from_value(json!(["emoji-client", "emoji-room", "emoji-id"]))
            .expect("emoji-id request");
    assert_eq!(
        emoji.into_parts(),
        (
            "emoji-client".into(),
            "emoji-room".into(),
            "emoji-id".into()
        )
    );

    let record: RecordRoomEmoticonRequest = serde_json::from_value(json!([
        "record-client",
        "record-room",
        "record-emoji",
        "mxc://record"
    ]))
    .expect("record request");
    assert_eq!(
        record.into_parts(),
        (
            "record-client".into(),
            "record-room".into(),
            "record-emoji".into(),
            Some("mxc://record".into())
        )
    );
    let omitted: RecordRoomEmoticonRequest = serde_json::from_value(json!({
        "clientId": "omitted-client", "roomId": "omitted-room", "emojiId": "omitted-emoji"
    }))
    .expect("record request with omitted URL");
    assert_eq!(omitted.into_parts().3, None);
}

#[test]
fn nested_sidecars_mirrors_and_relink_values_are_forwarded_unchanged() {
    let metadata: ClientRoomMetadataRequest = serde_json::from_value(json!([
        "meta-client", "meta-room", {
            "emoji_id": "meta-emoji", "pack_ref": {
                "room_id": "nested-room", "pack_state_key": "nested-pack", "image_key": "nested-image"
            }, "shortcode": "meta-shortcode", "sha256": "meta-hash", "mime": "image/meta",
            "width": 17, "height": 19, "deleted": true
        }
    ]))
    .expect("metadata request");
    let (client, room, metadata) = metadata.into_parts();
    assert_eq!(
        (client.as_str(), room.as_str(), metadata.emoji_id.as_str()),
        ("meta-client", "meta-room", "meta-emoji")
    );
    assert_eq!(
        (
            metadata.pack_ref.room_id.as_str(),
            metadata.pack_ref.pack_state_key.as_str(),
            metadata.pack_ref.image_key.as_str()
        ),
        ("nested-room", "nested-pack", "nested-image")
    );

    let repair: ClientRoomRepairRequest = serde_json::from_value(json!([
        "repair-client", "repair-room", {
            "emoji_id": "repair-emoji", "sha256": "repair-hash", "mxc_url": "mxc://repair",
            "mirrors": ["mxc://mirror-a", "mxc://mirror-b"], "uploaded_by": "@repair:example.org",
            "uploaded_at": 23, "verified_at": 29
        }
    ]))
    .expect("repair request");
    let (client, room, repair) = repair.into_parts();
    assert_eq!(
        (client.as_str(), room.as_str(), repair.emoji_id.as_str()),
        ("repair-client", "repair-room", "repair-emoji")
    );
    assert_eq!(repair.mirrors, ["mxc://mirror-a", "mxc://mirror-b"]);

    let omitted: PublishRoomRepairLocationRequest = serde_json::from_value(json!([
        "positional-client",
        "positional-room",
        "positional-emoji",
        "mxc://positional"
    ]))
    .expect("publish request with omitted positional mirrors");
    assert_eq!(omitted.into_parts().4, Vec::<String>::new());

    let positional_omitted: PublishRoomRepairLocationRequest = serde_json::from_value(json!([
        "positional-client",
        "positional-room",
        "positional-emoji",
        "mxc://positional"
    ]))
    .expect("positional publish request with omitted mirrors");
    assert_eq!(positional_omitted.into_parts().4, Vec::<String>::new());

    let omitted: PublishRoomRepairLocationRequest = serde_json::from_value(json!({
        "clientId": "publish-client",
        "roomId": "publish-room",
        "emojiId": "publish-emoji",
        "mxcUrl": "mxc://publish"
    }))
    .expect("publish request with omitted map mirrors");
    assert_eq!(omitted.into_parts().4, Vec::<String>::new());
    let publish: PublishRoomRepairLocationRequest = serde_json::from_value(json!({
        "clientId": "map-client", "roomId": "map-room", "emojiId": "map-emoji",
        "mxcUrl": "mxc://map", "mirrors": ["mxc://one", "mxc://two"]
    }))
    .expect("publish request with mirrors");
    assert_eq!(
        publish.into_parts(),
        (
            "map-client".into(),
            "map-room".into(),
            "map-emoji".into(),
            "mxc://map".into(),
            vec!["mxc://one".into(), "mxc://two".into()]
        )
    );

    let relink: RelinkRoomEmoticonMetadataRequest = serde_json::from_value(json!([
        "relink-client",
        "relink-room",
        "relink-emoji",
        "relink-image"
    ]))
    .expect("relink request");
    assert_eq!(
        relink.into_parts(),
        (
            "relink-client".into(),
            "relink-room".into(),
            "relink-emoji".into(),
            "relink-image".into()
        )
    );
}

#[test]
fn existing_named_requests_keep_positional_shape_and_exact_type_identity() {
    fn update_pack(_: UpdateRoomEmoticonPackRequest) {}
    fn create(_: CreateRoomEmoticonRequest) {}
    fn update(_: UpdateRoomEmoticonRequest) {}

    update_pack(
        serde_json::from_value(json!([
            "update-pack-client",
            "update-pack-room",
            "update-pack-state",
            "update-pack-name",
            "Sticker",
            [3],
            "image/update-pack"
        ]))
        .expect("named update-pack request"),
    );
    create(
        serde_json::from_value(json!([
            "create-client",
            "create-room",
            "create-state",
            "create-shortcode",
            "Emoji",
            [5],
            "image/create"
        ]))
        .expect("named create request"),
    );
    update(
        serde_json::from_value(json!([
            "update-client",
            "update-room",
            "update-state",
            "previous-shortcode",
            "next-shortcode",
            "Inherit",
            [13],
            "image/update"
        ]))
        .expect("named update request"),
    );
}

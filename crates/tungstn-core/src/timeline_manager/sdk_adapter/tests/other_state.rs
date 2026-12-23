//! Remaining specialized other-state conversion contracts.

use matrix_sdk::ruma::{
    event_id,
    events::{
        StateEventContentChange,
        room::{
            avatar::RoomAvatarEventContent, canonical_alias::RoomCanonicalAliasEventContent,
            create::RoomCreateEventContent, encryption::RoomEncryptionEventContent,
            third_party_invite::RoomThirdPartyInviteEventContent,
        },
    },
    owned_mxc_uri, owned_room_alias_id,
    third_party_invite::IdentityServerBase64PublicKey,
    user_id,
};
use matrix_sdk_test::event_factory::EventFactory;
use matrix_sdk_ui::timeline::AnyOtherStateEventContentChange;

use crate::timeline::EventContent;

use super::{super::format_other_state, support::SdkTimelineFixture};

const OWN_USER_ID: &str = "@me:example.org";
const ALICE_ID: &str = "@alice:example.org";

#[test]
fn room_avatar_copy_distinguishes_changed_and_removed_urls() {
    let mut avatar_content = RoomAvatarEventContent::new();
    avatar_content.url = Some(owned_mxc_uri!("mxc://example.org/room-avatar"));
    let changed = AnyOtherStateEventContentChange::RoomAvatar(StateEventContentChange::Original {
        content: avatar_content,
        prev_content: None,
    });
    assert_eq!(
        format_other_state(&changed, OWN_USER_ID, ALICE_ID, "Alice").as_deref(),
        Some("Alice changed the room avatar")
    );

    let removed = AnyOtherStateEventContentChange::RoomAvatar(StateEventContentChange::Original {
        content: RoomAvatarEventContent::new(),
        prev_content: None,
    });
    assert_eq!(
        format_other_state(&removed, OWN_USER_ID, OWN_USER_ID, "Ignored").as_deref(),
        Some("You removed the room avatar")
    );
}

#[test]
fn room_creation_and_encryption_copy_preserve_their_exact_wording() {
    let created = AnyOtherStateEventContentChange::RoomCreate(StateEventContentChange::Original {
        content: RoomCreateEventContent::new_v11(),
        prev_content: None,
    });
    assert_eq!(
        format_other_state(&created, OWN_USER_ID, ALICE_ID, "Alice").as_deref(),
        Some("Alice created the room")
    );

    let encrypted =
        AnyOtherStateEventContentChange::RoomEncryption(StateEventContentChange::Original {
            content: RoomEncryptionEventContent::with_recommended_defaults(),
            prev_content: None,
        });
    assert_eq!(
        format_other_state(&encrypted, OWN_USER_ID, ALICE_ID, "Alice").as_deref(),
        Some("Encryption enabled")
    );
}

#[tokio::test]
async fn canonical_alias_copy_preserves_wrapper_type_and_add_remove_wording() {
    let fixture = SdkTimelineFixture::new().await;
    let alias = owned_room_alias_id!("#tungstn:example.org");
    let event_id = event_id!("$canonical-alias:example.org");
    let item = fixture
        .sync_event(
            EventFactory::new()
                .canonical_alias(Some(alias.clone()), Vec::new())
                .sender(user_id!("@alice:example.org"))
                .event_id(event_id),
            event_id,
        )
        .await;

    assert_eq!(
        fixture.convert_event(&item).data.content,
        EventContent::State {
            state_type: "m.room.canonical_alias".to_owned(),
            description: "@alice:example.org changed the main address to #tungstn:example.org"
                .to_owned(),
        }
    );

    let removed =
        AnyOtherStateEventContentChange::RoomCanonicalAlias(StateEventContentChange::Original {
            content: RoomCanonicalAliasEventContent::new(),
            prev_content: None,
        });
    assert_eq!(
        format_other_state(&removed, OWN_USER_ID, ALICE_ID, "Alice").as_deref(),
        Some("Alice removed the main address")
    );
}

#[test]
fn third_party_invite_copy_preserves_the_display_name() {
    let invite =
        AnyOtherStateEventContentChange::RoomThirdPartyInvite(StateEventContentChange::Original {
            content: RoomThirdPartyInviteEventContent::new(
                "alice@example.org".to_owned(),
                "https://identity.example.org/key-validity".to_owned(),
                IdentityServerBase64PublicKey::new(b"public-key"),
            ),
            prev_content: None,
        });

    assert_eq!(
        format_other_state(&invite, OWN_USER_ID, OWN_USER_ID, "Ignored").as_deref(),
        Some("You invited alice@example.org")
    );
}

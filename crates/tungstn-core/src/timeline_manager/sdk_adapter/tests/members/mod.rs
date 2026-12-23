//! Membership formatter leaf contracts and shared fixture helpers.

use matrix_sdk::ruma::{EventId, events::AnySyncTimelineEvent, serde::Raw};

use crate::timeline::EventContent;

use super::{
    super::{actor_name, member_name, with_reason},
    support::SdkTimelineFixture,
};

mod membership;
mod profile;

const OWN_USER_ID: &str = "@me:example.org";

#[test]
fn membership_names_preserve_self_display_and_identifier_fallbacks() {
    assert_eq!(actor_name(OWN_USER_ID, "Ignored", OWN_USER_ID), "You");
    assert_eq!(
        actor_name("@alice:example.org", "Alice", OWN_USER_ID),
        "Alice"
    );
    assert_eq!(
        actor_name("@alice:example.org", "", OWN_USER_ID),
        "@alice:example.org"
    );

    assert_eq!(
        member_name("@alice:example.org", Some("Alice".to_owned())),
        "Alice"
    );
    assert_eq!(
        member_name("@alice:example.org", None),
        "@alice:example.org"
    );
}

#[test]
fn membership_reason_suffix_ignores_blank_copy_without_rewriting_non_blank_copy() {
    assert_eq!(
        with_reason("Alice removed Bob".to_owned(), Some("policy violation")),
        "Alice removed Bob: policy violation"
    );
    assert_eq!(
        with_reason("Alice removed Bob".to_owned(), Some("  policy violation  ")),
        "Alice removed Bob:   policy violation  "
    );
    assert_eq!(
        with_reason("Alice removed Bob".to_owned(), Some(" \t ")),
        "Alice removed Bob"
    );
    assert_eq!(
        with_reason("Alice removed Bob".to_owned(), None),
        "Alice removed Bob"
    );
}

async fn state_description(
    fixture: &SdkTimelineFixture,
    event: impl Into<Raw<AnySyncTimelineEvent>>,
    event_id: &EventId,
) -> String {
    let item = fixture.sync_event(event, event_id).await;
    let converted = fixture.convert_event(&item);

    match converted.data.content {
        EventContent::State {
            state_type,
            description,
        } => {
            assert_eq!(state_type, "m.room.member");
            description
        }
        content => panic!("expected membership state content, got {content:?}"),
    }
}

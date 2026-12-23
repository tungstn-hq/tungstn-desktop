//! Sender-profile precedence and fallback contracts.

use std::collections::HashMap;

use matrix_sdk::ruma::OwnedMxcUri;
use matrix_sdk_ui::timeline::{Profile, TimelineDetails};

use super::super::resolve_sender_profile;

const ALICE_ID: &str = "@alice:example.org";

fn stale_member_map() -> HashMap<String, (String, Option<String>)> {
    HashMap::from([(
        ALICE_ID.to_owned(),
        (
            "Stale Alice".to_owned(),
            Some("mxc://example.org/stale-avatar".to_owned()),
        ),
    )])
}

#[test]
fn pending_profile_falls_back_to_the_member_map() {
    let (name, avatar_url) =
        resolve_sender_profile(ALICE_ID, &TimelineDetails::Pending, &stale_member_map());

    assert_eq!(name, "Stale Alice");
    assert_eq!(
        avatar_url.as_deref(),
        Some("mxc://example.org/stale-avatar")
    );
}

#[test]
fn ready_profile_overrides_both_member_map_fields() {
    let ready_profile = TimelineDetails::Ready(Profile {
        display_name: Some("Fresh Alice".to_owned()),
        display_name_ambiguous: false,
        avatar_url: Some(OwnedMxcUri::from("mxc://example.org/fresh-avatar")),
    });

    let (name, avatar_url) = resolve_sender_profile(ALICE_ID, &ready_profile, &stale_member_map());

    assert_eq!(name, "Fresh Alice");
    assert_eq!(
        avatar_url.as_deref(),
        Some("mxc://example.org/fresh-avatar")
    );
}

#[test]
fn ready_profile_explicitly_clears_stale_member_map_fields() {
    let ready_profile = TimelineDetails::Ready(Profile {
        display_name: None,
        display_name_ambiguous: false,
        avatar_url: None,
    });

    let (name, avatar_url) = resolve_sender_profile(ALICE_ID, &ready_profile, &stale_member_map());

    assert_eq!(name, ALICE_ID);
    assert_eq!(avatar_url, None);
}

#[test]
fn unavailable_profile_without_member_data_uses_the_sender_id() {
    let (name, avatar_url) =
        resolve_sender_profile(ALICE_ID, &TimelineDetails::Unavailable, &HashMap::new());

    assert_eq!(name, ALICE_ID);
    assert_eq!(avatar_url, None);
}

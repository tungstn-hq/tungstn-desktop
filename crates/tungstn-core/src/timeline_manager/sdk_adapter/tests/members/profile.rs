//! Member display-name and avatar transition wording contracts.

use matrix_sdk::ruma::{event_id, events::room::member::MembershipState, mxc_uri, user_id};
use matrix_sdk_test::event_factory::{EventFactory, PreviousMembership};

use super::super::support::SdkTimelineFixture;
use super::state_description;

#[tokio::test]
async fn sdk_profile_transitions_preserve_display_and_avatar_copy() {
    let fixture = SdkTimelineFixture::new().await;
    let factory = EventFactory::new();
    let alice = user_id!("@alice:example.org");

    let renamed_id = event_id!("$profile-renamed:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(alice)
                .display_name("Alicia")
                .membership(MembershipState::Join)
                .previous(PreviousMembership::new(MembershipState::Join).display_name("Alice"),)
                .event_id(renamed_id),
            renamed_id,
        )
        .await,
        "@alice:example.org changed their display name from Alice to Alicia"
    );

    let named_id = event_id!("$profile-named:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(alice)
                .display_name("Alice")
                .membership(MembershipState::Join)
                .previous(MembershipState::Join)
                .event_id(named_id),
            named_id,
        )
        .await,
        "@alice:example.org set their display name to Alice"
    );

    let unnamed_id = event_id!("$profile-unnamed:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(alice)
                .membership(MembershipState::Join)
                .previous(PreviousMembership::new(MembershipState::Join).display_name("Alice"),)
                .event_id(unnamed_id),
            unnamed_id,
        )
        .await,
        "@alice:example.org removed Alice as their display name"
    );

    let avatar_id = event_id!("$profile-avatar:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(alice)
                .display_name("Alice")
                .avatar_url(mxc_uri!("mxc://example.org/new-avatar"))
                .membership(MembershipState::Join)
                .previous(
                    PreviousMembership::new(MembershipState::Join)
                        .display_name("Alice")
                        .avatar_url(mxc_uri!("mxc://example.org/old-avatar")),
                )
                .event_id(avatar_id),
            avatar_id,
        )
        .await,
        "@alice:example.org changed their avatar"
    );

    let combined_id = event_id!("$profile-combined:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(alice)
                .display_name("Alicia")
                .avatar_url(mxc_uri!("mxc://example.org/new-combined-avatar"))
                .membership(MembershipState::Join)
                .previous(
                    PreviousMembership::new(MembershipState::Join)
                        .display_name("Alice")
                        .avatar_url(mxc_uri!("mxc://example.org/old-combined-avatar")),
                )
                .event_id(combined_id),
            combined_id,
        )
        .await,
        "@alice:example.org changed their display name from Alice to Alicia\nand changed their avatar too"
    );
}

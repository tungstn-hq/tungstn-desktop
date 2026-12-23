//! Complete Matrix membership transition wording matrix.

use matrix_sdk::ruma::{OwnedUserId, event_id, events::room::member::MembershipState, user_id};
use matrix_sdk_test::event_factory::{EventFactory, PreviousMembership};

use super::super::support::SdkTimelineFixture;
use super::state_description;

#[tokio::test]
async fn sdk_join_leave_and_moderation_transitions_preserve_descriptions() {
    let fixture = SdkTimelineFixture::new().await;
    let factory = EventFactory::new();
    let own_user_id: OwnedUserId = fixture
        .own_user_id
        .parse()
        .expect("mock client user ID parses");
    let bob = user_id!("@bob:example.org");

    let joined_id = event_id!("$membership-joined:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .display_name("Bob")
                .membership(MembershipState::Join)
                .previous(MembershipState::Leave)
                .event_id(joined_id),
            joined_id,
        )
        .await,
        "Bob joined the room"
    );

    let left_id = event_id!("$membership-left:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .membership(MembershipState::Leave)
                .previous(PreviousMembership::new(MembershipState::Join).display_name("Bob"),)
                .event_id(left_id),
            left_id,
        )
        .await,
        "Bob left the room"
    );

    let banned_id = event_id!("$membership-banned:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .display_name("Bob")
                .membership(MembershipState::Ban)
                .previous(MembershipState::Leave)
                .reason("spam")
                .event_id(banned_id),
            banned_id,
        )
        .await,
        "You banned Bob: spam"
    );

    let kicked_and_banned_id = event_id!("$membership-kicked-banned:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .display_name("Bob")
                .membership(MembershipState::Ban)
                .previous(MembershipState::Join)
                .reason("repeated abuse")
                .event_id(kicked_and_banned_id),
            kicked_and_banned_id,
        )
        .await,
        "You banned Bob: repeated abuse"
    );

    let unbanned_id = event_id!("$membership-unbanned:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .display_name("Bob")
                .membership(MembershipState::Leave)
                .previous(MembershipState::Ban)
                .event_id(unbanned_id),
            unbanned_id,
        )
        .await,
        "You unbanned Bob"
    );

    let kicked_id = event_id!("$membership-kicked:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .membership(MembershipState::Leave)
                .previous(PreviousMembership::new(MembershipState::Join).display_name("Bob"),)
                .reason("off topic")
                .event_id(kicked_id),
            kicked_id,
        )
        .await,
        "You removed Bob: off topic"
    );
}

#[tokio::test]
async fn sdk_invitation_and_knock_transitions_preserve_descriptions() {
    let fixture = SdkTimelineFixture::new().await;
    let factory = EventFactory::new();
    let own_user_id: OwnedUserId = fixture
        .own_user_id
        .parse()
        .expect("mock client user ID parses");
    let bob = user_id!("@bob:example.org");

    let invited_id = event_id!("$membership-invited:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .display_name("Bob")
                .membership(MembershipState::Invite)
                .previous(MembershipState::Leave)
                .event_id(invited_id),
            invited_id,
        )
        .await,
        "You invited Bob"
    );

    let invitation_accepted_id = event_id!("$membership-invite-accepted:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .display_name("Bob")
                .membership(MembershipState::Join)
                .previous(MembershipState::Invite)
                .event_id(invitation_accepted_id),
            invitation_accepted_id,
        )
        .await,
        "Bob accepted the invite"
    );

    let invitation_rejected_id = event_id!("$membership-invite-rejected:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .membership(MembershipState::Leave)
                .previous(PreviousMembership::new(MembershipState::Invite).display_name("Bob"),)
                .event_id(invitation_rejected_id),
            invitation_rejected_id,
        )
        .await,
        "Bob rejected the invite"
    );

    let invitation_revoked_id = event_id!("$membership-invite-revoked:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .membership(MembershipState::Leave)
                .previous(PreviousMembership::new(MembershipState::Invite).display_name("Bob"),)
                .event_id(invitation_revoked_id),
            invitation_revoked_id,
        )
        .await,
        "You revoked Bob's invite"
    );

    let knocked_id = event_id!("$membership-knocked:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .display_name("Bob")
                .membership(MembershipState::Knock)
                .previous(MembershipState::Leave)
                .event_id(knocked_id),
            knocked_id,
        )
        .await,
        "Bob knocked"
    );

    let knock_accepted_id = event_id!("$membership-knock-accepted:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .display_name("Bob")
                .membership(MembershipState::Invite)
                .previous(MembershipState::Knock)
                .event_id(knock_accepted_id),
            knock_accepted_id,
        )
        .await,
        "You accepted Bob's knock"
    );

    let knock_retracted_id = event_id!("$membership-knock-retracted:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .membership(MembershipState::Leave)
                .previous(PreviousMembership::new(MembershipState::Knock).display_name("Bob"),)
                .event_id(knock_retracted_id),
            knock_retracted_id,
        )
        .await,
        "Bob retracted their knock"
    );

    let knock_denied_id = event_id!("$membership-knock-denied:example.org");
    assert_eq!(
        state_description(
            &fixture,
            factory
                .member(bob)
                .sender(&own_user_id)
                .membership(MembershipState::Leave)
                .previous(PreviousMembership::new(MembershipState::Knock).display_name("Bob"),)
                .event_id(knock_denied_id),
            knock_denied_id,
        )
        .await,
        "You denied Bob's knock"
    );
}

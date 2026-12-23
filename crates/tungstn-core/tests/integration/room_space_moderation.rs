mod support;

use matrix_sdk::ruma::events::room::member::MembershipState;
use serde_json::json;
use support::*;

const KICK_REASON: &str = "Disrupting the discussion";
const BAN_REASON: &str = "Repeated abuse after a moderator warning";

#[tokio::test]
async fn all_moderation_apis_preserve_exact_mute_and_unmute_power_level_writes() {
    for api in ModerationApi::ALL {
        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;
        mock_power_level_write(&fixture.server).await;

        api.mute(&fixture, TARGET_USER_ID)
            .await
            .unwrap_or_else(|error| panic!("{api:?} mute should succeed: {error}"));

        assert_power_level_write(
            &fixture,
            with_target_power_level(
                base_power_levels_json(&fixture.own_user_id, PermissionFixture::Allowed),
                MESSAGE_SEND_POWER_LEVEL - 1,
            ),
            api,
            "mute",
        )
        .await;

        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;
        mock_power_level_write(&fixture.server).await;

        api.unmute(&fixture, TARGET_USER_ID)
            .await
            .unwrap_or_else(|error| panic!("{api:?} unmute should succeed: {error}"));

        assert_power_level_write(
            &fixture,
            with_target_power_level(
                base_power_levels_json(&fixture.own_user_id, PermissionFixture::Allowed),
                MESSAGE_SEND_POWER_LEVEL,
            ),
            api,
            "unmute",
        )
        .await;
    }
}

#[tokio::test]
async fn all_moderation_apis_preserve_exact_kick_requests() {
    for api in ModerationApi::ALL {
        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;
        mock_membership_write(&fixture.server, "kick").await;

        api.kick(&fixture, TARGET_USER_ID, Some(KICK_REASON))
            .await
            .unwrap_or_else(|error| panic!("{api:?} kick with reason should succeed: {error}"));

        assert_membership_write(
            &fixture,
            KICK_PATH,
            json!({
                "reason": KICK_REASON,
                "user_id": TARGET_USER_ID,
            }),
            api,
            "kick with reason",
        )
        .await;

        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;
        mock_membership_write(&fixture.server, "kick").await;

        api.kick(&fixture, TARGET_USER_ID, None)
            .await
            .unwrap_or_else(|error| panic!("{api:?} kick without reason should succeed: {error}"));

        assert_membership_write(
            &fixture,
            KICK_PATH,
            json!({
                "user_id": TARGET_USER_ID,
            }),
            api,
            "kick without reason",
        )
        .await;
    }
}

#[tokio::test]
async fn all_moderation_apis_preserve_exact_ban_and_unban_requests() {
    for api in ModerationApi::ALL {
        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;
        mock_membership_write(&fixture.server, "ban").await;

        api.ban(&fixture, TARGET_USER_ID, Some(BAN_REASON))
            .await
            .unwrap_or_else(|error| panic!("{api:?} ban should succeed: {error}"));

        assert_membership_write(
            &fixture,
            BAN_PATH,
            json!({
                "reason": BAN_REASON,
                "user_id": TARGET_USER_ID,
            }),
            api,
            "ban",
        )
        .await;

        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Ban).await;
        mock_membership_write(&fixture.server, "unban").await;

        api.unban(&fixture, TARGET_USER_ID)
            .await
            .unwrap_or_else(|error| panic!("{api:?} unban should succeed: {error}"));

        assert_membership_write(
            &fixture,
            UNBAN_PATH,
            json!({
                "user_id": TARGET_USER_ID,
            }),
            api,
            "unban",
        )
        .await;
    }
}

#[tokio::test]
async fn all_moderation_apis_reject_invalid_user_ids_before_mutation() {
    for api in ModerationApi::ALL {
        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;

        api.mute(&fixture, "not-a-matrix-user-id")
            .await
            .expect_err("invalid mute user ID should fail");
        api.unmute(&fixture, "not-a-matrix-user-id")
            .await
            .expect_err("invalid unmute user ID should fail");
        api.kick(&fixture, "not-a-matrix-user-id", Some(KICK_REASON))
            .await
            .expect_err("invalid kick user ID should fail");
        api.ban(&fixture, "not-a-matrix-user-id", Some(BAN_REASON))
            .await
            .expect_err("invalid ban user ID should fail");
        api.unban(&fixture, "not-a-matrix-user-id")
            .await
            .expect_err("invalid unban user ID should fail");

        assert_no_mutations(&fixture, api, "invalid user IDs").await;
    }
}

#[tokio::test]
async fn all_moderation_apis_preserve_kick_ban_and_unban_permission_preflights() {
    for api in ModerationApi::ALL {
        let fixture =
            joined_space_fixture(PermissionFixture::EqualLevelTarget, MembershipState::Join).await;
        let kick_error = api
            .kick(&fixture, TARGET_USER_ID, Some(KICK_REASON))
            .await
            .expect_err("equal-level target kick should fail");
        assert_eq!(
            kick_error.to_string(),
            "You cannot kick this user",
            "{api:?}"
        );
        let ban_error = api
            .ban(&fixture, TARGET_USER_ID, Some(BAN_REASON))
            .await
            .expect_err("equal-level target ban should fail");
        assert_eq!(ban_error.to_string(), "You cannot ban this user", "{api:?}");
        let equal_unban_error = api
            .unban(&fixture, TARGET_USER_ID)
            .await
            .expect_err("equal-level target unban should fail");
        assert_eq!(
            equal_unban_error.to_string(),
            "You cannot unban this user",
            "{api:?}"
        );
        assert_no_mutations(&fixture, api, "denied kick/ban/unban").await;

        let fixture = joined_space_fixture(PermissionFixture::Allowed, MembershipState::Join).await;
        let self_kick_error = api
            .kick(&fixture, &fixture.own_user_id, None)
            .await
            .expect_err("self kick should fail");
        assert_eq!(
            self_kick_error.to_string(),
            "You cannot kick this user",
            "{api:?}"
        );
        let self_ban_error = api
            .ban(&fixture, &fixture.own_user_id, None)
            .await
            .expect_err("self ban should fail");
        assert_eq!(
            self_ban_error.to_string(),
            "You cannot ban this user",
            "{api:?}"
        );
        let self_unban_error = api
            .unban(&fixture, &fixture.own_user_id)
            .await
            .expect_err("self unban should fail");
        assert_eq!(
            self_unban_error.to_string(),
            "You cannot unban this user",
            "{api:?}"
        );
        assert_no_mutations(&fixture, api, "denied self kick/ban/unban").await;

        let fixture =
            joined_space_fixture(PermissionFixture::CanBanButCannotKick, MembershipState::Ban)
                .await;
        let kick_gated_unban_error = api
            .unban(&fixture, TARGET_USER_ID)
            .await
            .expect_err("unban below kick threshold should fail per Matrix spec");
        assert_eq!(
            kick_gated_unban_error.to_string(),
            "You cannot unban this user",
            "{api:?}"
        );
        assert_no_mutations(&fixture, api, "denied kick-gated unban").await;

        let fixture =
            joined_space_fixture(PermissionFixture::OwnUserCannotBan, MembershipState::Ban).await;
        let insufficient_kick_error = api
            .kick(&fixture, TARGET_USER_ID, None)
            .await
            .expect_err("insufficient-level kick should fail");
        assert_eq!(
            insufficient_kick_error.to_string(),
            "You cannot kick this user",
            "{api:?}"
        );
        let insufficient_ban_error = api
            .ban(&fixture, TARGET_USER_ID, None)
            .await
            .expect_err("insufficient-level ban should fail");
        assert_eq!(
            insufficient_ban_error.to_string(),
            "You cannot ban this user",
            "{api:?}"
        );
        let unban_error = api
            .unban(&fixture, TARGET_USER_ID)
            .await
            .expect_err("insufficient-level unban should fail");
        assert_eq!(
            unban_error.to_string(),
            "You cannot unban this user",
            "{api:?}"
        );
        assert_no_mutations(&fixture, api, "denied kick/ban/unban").await;
    }
}

async fn assert_power_level_write(
    fixture: &ModerationFixture,
    expected_body: serde_json::Value,
    api: ModerationApi,
    operation: &str,
) {
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests");
    let mutations = mutation_requests(&requests);
    assert_eq!(
        mutations.len(),
        1,
        "{api:?} {operation} should make exactly one mutation"
    );
    let request = mutations[0];
    assert_eq!(request.method.as_str(), "PUT", "{api:?} {operation}");
    assert_eq!(
        request.url.path(),
        POWER_LEVELS_STATE_PATH,
        "{api:?} {operation}"
    );
    assert_eq!(request.url.query(), None, "{api:?} {operation}");
    assert_eq!(
        request
            .body_json::<serde_json::Value>()
            .expect("power-level request body should be JSON"),
        expected_body,
        "{api:?} {operation}"
    );
}

async fn assert_membership_write(
    fixture: &ModerationFixture,
    expected_path: &str,
    expected_body: serde_json::Value,
    api: ModerationApi,
    operation: &str,
) {
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests");
    let mutations = mutation_requests(&requests);
    assert_eq!(
        mutations.len(),
        1,
        "{api:?} {operation} should make exactly one mutation"
    );
    let request = mutations[0];
    assert_eq!(request.method.as_str(), "POST", "{api:?} {operation}");
    assert_eq!(request.url.path(), expected_path, "{api:?} {operation}");
    assert_eq!(request.url.query(), None, "{api:?} {operation}");
    assert_eq!(
        request
            .body_json::<serde_json::Value>()
            .expect("membership request body should be JSON"),
        expected_body,
        "{api:?} {operation}"
    );
}

async fn assert_no_mutations(fixture: &ModerationFixture, api: ModerationApi, operation: &str) {
    let requests = fixture
        .server
        .received_requests()
        .await
        .expect("mock server records requests");
    assert!(
        mutation_requests(&requests).is_empty(),
        "{api:?} {operation} must fail before mutation"
    );
}

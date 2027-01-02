use std::collections::BTreeSet;

use serde_json::{Value, json};
use tungstn_ipc_types::ErrorKind;

use super::test_state;
use crate::command_catalog::{
    COMMAND_SPECS, CORE_COMMAND_IDS, DOMAIN_COMMAND_SPECS, PRIVATE_COMMAND_IDS,
};
use crate::command_registry::{CommandSpec, CommandVisibility};
use crate::commands::{
    auth, desktop_integration, ignored_users, media, notifications, preferences, profile, rooms,
    search, spaces, sync, verification, voip,
};
use crate::dispatcher::dispatch;

mod room_specs;

fn public(id: &'static str) -> CommandSpec {
    CommandSpec::new(id, CommandVisibility::Public)
}

fn private(id: &'static str) -> CommandSpec {
    CommandSpec::new(id, CommandVisibility::Private)
}

#[test]
fn command_catalog_matches_every_domain_spec_once() {
    let declared = DOMAIN_COMMAND_SPECS
        .iter()
        .flat_map(|specs| specs.iter())
        .copied()
        .collect::<Vec<_>>();
    let declared_ids = declared.iter().map(|spec| spec.id).collect::<BTreeSet<_>>();
    let catalog_ids = COMMAND_SPECS
        .iter()
        .map(|spec| spec.id)
        .collect::<BTreeSet<_>>();

    assert_eq!(declared.len(), 325);
    assert_eq!(
        declared_ids.len(),
        declared.len(),
        "domain IDs must be unique"
    );
    assert_eq!(COMMAND_SPECS.len(), declared.len());
    assert_eq!(
        catalog_ids.len(),
        COMMAND_SPECS.len(),
        "catalog IDs must be unique"
    );
    assert_eq!(catalog_ids, declared_ids);

    let declared_public = declared
        .iter()
        .filter(|spec| matches!(spec.visibility, CommandVisibility::Public))
        .map(|spec| spec.id)
        .collect::<BTreeSet<_>>();
    let declared_private = declared
        .iter()
        .filter(|spec| matches!(spec.visibility, CommandVisibility::Private))
        .map(|spec| spec.id)
        .collect::<BTreeSet<_>>();

    assert_eq!(
        declared_public,
        CORE_COMMAND_IDS.iter().copied().collect::<BTreeSet<_>>()
    );
    assert_eq!(
        declared_private,
        PRIVATE_COMMAND_IDS.iter().copied().collect::<BTreeSet<_>>()
    );
}

#[test]
fn command_ids_preserve_the_public_and_private_contract() {
    let core = CORE_COMMAND_IDS.iter().copied().collect::<BTreeSet<_>>();
    let private_ids = PRIVATE_COMMAND_IDS.iter().copied().collect::<BTreeSet<_>>();

    assert_eq!(CORE_COMMAND_IDS.len(), 297);
    assert_eq!(
        core.len(),
        CORE_COMMAND_IDS.len(),
        "public IDs must be unique"
    );
    assert!(core.is_disjoint(&private_ids));
    assert_eq!(
        PRIVATE_COMMAND_IDS,
        &[
            "upload_attachment_file",
            "prepare_attachment_file",
            "upload_power_level_tag_icon_file",
            "set_room_avatar_file",
            "create_room_emoticon_pack_file",
            "update_room_emoticon_pack_file",
            "create_room_emoticon_file",
            "update_room_emoticon_file",
            "set_avatar_file",
            "set_profile_banner_file",
            "set_member_card_background_file",
            "create_account_emoticon_pack_file",
            "update_account_emoticon_pack_file",
            "create_account_emoticon_file",
            "update_account_emoticon_file",
            "set_space_avatar_file",
            "set_space_banner_file",
            "read_cached_emoji",
            "fetch_emoticon_media",
            "fetch_emoticon_thumbnail",
            "fetch_remote_animated_image",
            "read_cached_soundboard_audio",
            "start_media_download",
            "fetch_media_range",
            "list_resumable_media_downloads",
            "discard_resumable_media_download",
            "purge_account_download_partials",
            "get_native_screen_audio_candidates",
        ]
    );
    assert_eq!(rooms::routing::COMMAND_SPECS, room_specs::EXPECTED);
    assert_eq!(
        auth::routing::COMMAND_SPECS,
        &[
            public("probe_homeserver"),
            public("probe_token_registration"),
            public("register_with_token"),
            public("login_password"),
            public("login_sso_token"),
            public("begin_sso_login"),
            public("prepare_sso_login"),
            public("cancel_sso_login"),
            public("begin_oauth_login"),
            public("prepare_oauth_login"),
            public("complete_oauth_login"),
            public("cancel_oauth_login"),
            public("begin_qr_login"),
            public("qr_login_status"),
            public("list_qr_logins"),
            public("continue_qr_login"),
            public("submit_qr_login_code"),
            public("cancel_qr_login"),
            public("release_qr_login"),
            public("request_password_reset_email"),
            public("reset_password_with_email_token"),
            public("submit_password_reset_token"),
            public("change_password"),
            public("logout"),
            public("is_logged_in"),
            public("restore_sessions"),
        ]
    );
    assert_eq!(
        preferences::routing::COMMAND_SPECS,
        &[public("get_preference"), public("set_preference")]
    );
    assert_eq!(
        sync::routing::COMMAND_SPECS,
        &[public("get_client_sync_status")]
    );
    assert_eq!(
        notifications::routing::COMMAND_SPECS,
        &[public("get_notification_state")]
    );
    assert_eq!(
        ignored_users::routing::COMMAND_SPECS,
        &[
            public("get_ignored_users"),
            public("ignore_user"),
            public("unignore_user"),
            public("is_user_ignored"),
        ]
    );
    assert_eq!(
        search::routing::COMMAND_SPECS,
        &[
            public("search_messages"),
            public("search_messages_next"),
            public("hydrate_search_results"),
            public("get_search_index_status"),
            public("rebuild_search_index"),
            public("cancel_search_index_job"),
        ]
    );
    assert_eq!(
        media::routing::COMMAND_SPECS,
        &[
            private("read_cached_emoji"),
            public("fetch_media"),
            public("fetch_media_thumbnail"),
            public("fetch_media_source"),
            private("fetch_emoticon_media"),
            private("fetch_emoticon_thumbnail"),
            private("fetch_remote_animated_image"),
            public("fetch_url_preview"),
            public("fetch_gif_search"),
            public("get_gif_search_auth_status"),
            public("set_gif_search_api_key"),
            public("clear_gif_search_api_key"),
            public("set_gif_search_auth_mode"),
            public("prefetch_soundboard_pack"),
            private("read_cached_soundboard_audio"),
            private("start_media_download"),
            private("fetch_media_range"),
            private("list_resumable_media_downloads"),
            private("discard_resumable_media_download"),
            private("purge_account_download_partials"),
        ]
    );
    assert_eq!(
        desktop_integration::routing::COMMAND_SPECS,
        &[
            public("get_global_shortcuts_status"),
            public("configure_global_shortcuts"),
            public("reset_global_shortcuts"),
            public("reload_global_shortcuts"),
            public("record_native_shortcut"),
            public("record_global_mouse_shortcut"),
        ]
    );
    assert_eq!(
        voip::routing::COMMAND_SPECS,
        &[
            public("join_room_voice"),
            public("leave_call"),
            public("set_room_voice_microphone_muted"),
            public("set_room_voice_microphone_transmission_enabled"),
            public("set_room_voice_deafened"),
            public("set_room_voice_remote_participant_muted"),
            public("set_room_voice_remote_capture_audio_muted"),
            public("set_room_voice_remote_video_watched"),
            public("get_room_voice_video_stats"),
            public("get_room_voice_connection_stats"),
            public("switch_room_voice_input_device"),
            public("switch_room_voice_output_device"),
            public("set_room_voice_audio_processing"),
            public("start_room_voice_screen_share"),
            public("stop_room_voice_screen_share"),
            public("set_room_voice_screen_share_preview_enabled"),
            private("get_native_screen_audio_candidates"),
            public("get_native_screen_share_capabilities"),
            public("get_room_voice_e2ee_status"),
            public("get_native_voice_audio_devices"),
            public("get_direct_call_eligibility"),
            public("send_rtc_call_notification"),
            public("send_rtc_call_decline"),
            public("resolve_room_voice_focus"),
            public("approve_room_voice_subscriber_focus"),
            public("trigger_room_voice_soundboard"),
            public("stop_room_voice_soundboard"),
        ]
    );
    assert_eq!(
        spaces::routing::COMMAND_SPECS,
        &[
            public("get_spaces"),
            public("get_space_rail_snapshot"),
            public("get_space_room_filters"),
            public("set_space_order"),
            public("add_space_child"),
            public("remove_space_child"),
            public("get_space_settings"),
            public("get_space_members"),
            public("get_space_moderation_state"),
            public("mute_space_user"),
            public("unmute_space_user"),
            public("kick_space_user"),
            public("ban_space_user"),
            public("unban_space_user"),
            public("set_space_avatar"),
            private("set_space_avatar_file"),
            public("set_space_banner"),
            private("set_space_banner_file"),
            public("set_space_join_rule"),
            public("set_space_guest_access"),
            public("set_space_history_visibility"),
            public("set_space_canonical_alias"),
            public("add_space_local_alias"),
            public("remove_space_local_alias"),
            public("set_space_directory_visibility"),
            public("set_space_notification_setting"),
            public("open_space_branch"),
            public("get_space_branch_snapshot"),
            public("paginate_space_branch"),
            public("reset_space_branch"),
            public("close_space_branch"),
        ]
    );
    assert_eq!(
        profile::routing::COMMAND_SPECS,
        &[
            public("set_username_style"),
            public("clear_username_style"),
            public("set_display_name"),
            public("set_avatar"),
            private("set_avatar_file"),
            public("remove_avatar"),
            private("set_profile_banner_file"),
            public("remove_profile_banner"),
            private("set_member_card_background_file"),
            public("remove_member_card_background"),
            public("set_profile_status"),
            public("set_profile_bio"),
            public("get_user_profile"),
            public("get_profile_field_support"),
            public("get_account_emoticon_state"),
            public("create_account_emoticon_pack"),
            private("create_account_emoticon_pack_file"),
            public("update_account_emoticon_pack"),
            private("update_account_emoticon_pack_file"),
            public("delete_account_emoticon_pack"),
            public("create_account_emoticon"),
            private("create_account_emoticon_file"),
            public("update_account_emoticon"),
            private("update_account_emoticon_file"),
            public("delete_account_emoticon"),
            public("remove_global_emoticon_pack"),
            public("add_global_emoticon_pack"),
            public("get_emoji_cache_stats"),
            public("eagerly_cache_room_emoji"),
            public("run_emoji_repair_worker"),
            public("get_account_soundboard_state"),
            public("create_personal_soundboard_pack"),
            public("update_personal_soundboard_pack"),
            public("delete_personal_soundboard_pack"),
            public("add_personal_soundboard_sound"),
            public("update_personal_soundboard_sound"),
            public("delete_personal_soundboard_sound"),
            public("subscribe_soundboard_pack"),
            public("unsubscribe_soundboard_pack"),
            public("set_soundboard_preferences"),
            public("recreate_personal_soundboard_vault"),
            public("share_personal_soundboard_pack"),
        ]
    );
    assert_eq!(
        verification::routing::COMMAND_SPECS,
        &[
            public("get_security_state"),
            public("get_devices"),
            public("get_user_identity_verification_state"),
            public("get_ignored_device_trust_overrides"),
            public("request_self_verification"),
            public("request_device_verification"),
            public("request_user_verification"),
            public("accept_verification"),
            public("confirm_sas_verification"),
            public("mismatch_sas_verification"),
            public("cancel_verification"),
            public("get_sas_emojis"),
            public("get_verification_flow_state"),
            public("get_verification_sessions"),
            public("reset_ignored_device_trust"),
            public("delete_device"),
            public("cleanup_all_other_sessions"),
            public("enable_recovery"),
            public("change_recovery_key"),
            public("reset_identity"),
            public("continue_reset_identity_with_password"),
            public("continue_reset_identity_oauth"),
            public("cancel_reset_identity"),
            public("recover_with_recovery_key"),
            public("restore_room_keys_from_backup"),
            public("diagnose_unable_to_decrypt"),
        ]
    );
}

#[tokio::test]
async fn migrated_request_dtos_preserve_anonymous_sequence_errors() {
    let (state, data_dir) = test_state("registry-positional-errors");

    for (command, args, expected_message) in [
        (
            preferences::routing::GET_PREFERENCE,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            preferences::routing::SET_PREFERENCE,
            json!(["key"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            sync::routing::GET_CLIENT_SYNC_STATUS,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            notifications::routing::GET_NOTIFICATION_STATE,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            ignored_users::routing::GET_IGNORED_USERS,
            json!([]),
            "Invalid arguments: invalid length 0, expected struct A with 1 element",
        ),
        (
            ignored_users::routing::IGNORE_USER,
            json!(["client"]),
            "Invalid arguments: invalid length 1, expected struct A with 2 elements",
        ),
        (
            preferences::routing::GET_PREFERENCE,
            json!(["key", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            preferences::routing::SET_PREFERENCE,
            json!(["key", "value", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
        (
            sync::routing::GET_CLIENT_SYNC_STATUS,
            json!(["client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            notifications::routing::GET_NOTIFICATION_STATE,
            json!(["client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            ignored_users::routing::GET_IGNORED_USERS,
            json!(["client", "extra"]),
            "Invalid arguments: invalid length 2, expected fewer elements in array",
        ),
        (
            ignored_users::routing::IGNORE_USER,
            json!(["client", "@user:example.org", "extra"]),
            "Invalid arguments: invalid length 3, expected fewer elements in array",
        ),
    ] {
        let error = dispatch(&state, command, args)
            .await
            .expect_err("invalid positional arguments should fail decoding");
        assert!(matches!(error.kind, ErrorKind::InvalidArguments));
        assert_eq!(error.message, expected_message, "{command}");
    }

    let error = dispatch(&state, preferences::routing::SET_PREFERENCE, Value::Null)
        .await
        .expect_err("scalar arguments should retain the anonymous DTO expectation");
    assert!(matches!(error.kind, ErrorKind::InvalidArguments));
    assert_eq!(
        error.message,
        "Invalid arguments: invalid type: null, expected struct A"
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[test]
fn dispatch_future_stays_pointer_sized() {
    assert_eq!(
        std::mem::size_of::<crate::command_registry::DispatchFuture<'_>>(),
        2 * std::mem::size_of::<usize>()
    );
}

#[tokio::test]
async fn warm_room_intent_returns_ok_skipped_for_unknown_client_or_room_and_validates_args() {
    let (state, data_dir) = test_state("warm-room-intent-dispatch");

    for intent in ["hover", "press"] {
        let value = dispatch(
            &state,
            "warm_room_intent",
            json!({
                "clientId": "unknown-client",
                "roomId": "!unknown:example.org",
                "intent": intent
            }),
        )
        .await
        .expect("warm_room_intent must return Ok(skipped) instead of Err on unknown client/room");
        assert_eq!(
            value,
            json!({
                "warmed": false,
                "sender_avatar_urls": []
            })
        );
    }

    let err = dispatch(
        &state,
        "warm_room_intent",
        json!({
            "clientId": "unknown-client",
            "roomId": "!unknown:example.org",
            "intent": "invalid"
        }),
    )
    .await
    .expect_err("invalid intent kind must fail argument decoding");
    assert!(matches!(err.kind, ErrorKind::InvalidArguments));

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn set_warming_context_returns_ok_skipped_for_unknown_client_stale_seq_and_validates_args() {
    use matrix_sdk::{
        ruma::{device_id, user_id},
        test_utils::mocks::{LoginResponseTemplate200, MatrixMockServer},
    };
    use tungstn_ipc_types::LoginResult;

    let (state, data_dir) = test_state("set-warming-context-dispatch");

    // 1. Unknown client returns Ok(skipped), never Err.
    let value = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "unknown-client",
            "contextSeq": 1,
            "scopeKey": "space:!space:example.org",
            "activeRoomId": "!active:example.org",
            "candidates": [
                {
                    "roomId": "!room1:example.org",
                    "kind": "text",
                    "score": 250,
                    "memberCount": 12,
                    "lastEventTs": 1700000000000_u64
                },
                {
                    "roomId": "!voice1:example.org",
                    "kind": "voice",
                    "score": 100,
                    "memberCount": 4,
                    "lastEventTs": null
                }
            ]
        }),
    )
    .await
    .expect("set_warming_context must return Ok(skipped) on unknown client");
    assert_eq!(
        value,
        json!({
            "accepted": false,
            "sender_avatar_urls": []
        })
    );

    // 2. Authenticated client with inactive sync / stale contextSeq returns Ok(skipped), never Err.
    let server = MatrixMockServer::new().await;
    server.mock_versions().ok().mount().await;
    server
        .mock_login()
        .ok_with(LoginResponseTemplate200::new(
            "1234",
            device_id!("WARMDEV"),
            user_id!("@warm:localhost"),
        ))
        .mount()
        .await;
    server.mock_upload_keys().ok().mount().await;
    server.mock_query_keys().ok().mount().await;
    let homeserver_url =
        tungstn_core::testing::loopback_fixture::endpoint(*server.server().address(), false);
    let client_id = match state
        .app
        .clients()
        .login_password(&homeserver_url, "warm", "secret")
        .await
        .expect("login mock client")
    {
        LoginResult::Success { client_id } => client_id,
        other => panic!("unexpected login result: {other:?}"),
    };

    // Advance contextSeq to 10 (inactive sync -> Ok(skipped)).
    let seq10 = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_id,
            "contextSeq": 10,
            "scopeKey": "space:!s1:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("set_warming_context returns Ok(skipped) when sync is inactive");
    assert_eq!(
        seq10,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );

    // Stale contextSeq <= 10 also returns Ok(skipped).
    let stale_seq = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_id,
            "contextSeq": 9,
            "scopeKey": "space:!s2:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("set_warming_context returns Ok(skipped) on stale contextSeq");
    assert_eq!(
        stale_seq,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );

    // 3. Invalid candidate kind fails argument decoding with InvalidArguments.
    let err = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "unknown-client",
            "contextSeq": 2,
            "scopeKey": "home",
            "activeRoomId": null,
            "candidates": [
                {
                    "roomId": "!room1:example.org",
                    "kind": "invalid_kind",
                    "score": 100,
                    "memberCount": 1,
                    "lastEventTs": null
                }
            ]
        }),
    )
    .await
    .expect_err("invalid candidate kind must fail argument decoding");
    assert!(matches!(err.kind, ErrorKind::InvalidArguments));

    // 4. Unknown field on WarmingCandidate fails argument decoding with InvalidArguments.
    let unknown_field_err = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "unknown-client",
            "contextSeq": 3,
            "scopeKey": "home",
            "activeRoomId": null,
            "candidates": [
                {
                    "roomId": "!room1:example.org",
                    "kind": "text",
                    "score": 100,
                    "memberCount": 1,
                    "lastEventTs": null,
                    "extra": "nope"
                }
            ]
        }),
    )
    .await
    .expect_err("unknown field on WarmingCandidate must fail argument decoding");
    assert!(matches!(
        unknown_field_err.kind,
        ErrorKind::InvalidArguments
    ));

    // 5. Oversized scopeKey (>256 bytes) and oversized candidates (>64) fail with InvalidArguments,
    //    while boundary values (256 bytes / 64 candidates) pass validation.
    let boundary_scope = "s".repeat(256);
    let boundary_candidates: Vec<_> = (0..64)
        .map(|idx| {
            json!({
                "roomId": format!("!r{idx}:example.org"),
                "kind": "text",
                "score": 10,
                "memberCount": 2,
                "lastEventTs": null
            })
        })
        .collect();
    let boundary_ok = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "unknown-client",
            "contextSeq": 4,
            "scopeKey": boundary_scope,
            "activeRoomId": null,
            "candidates": boundary_candidates
        }),
    )
    .await
    .expect("256-byte scopeKey and 64 candidates must pass IPC ingress bounds");
    assert_eq!(
        boundary_ok,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );

    let oversized_scope_err = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "unknown-client",
            "contextSeq": 5,
            "scopeKey": "s".repeat(257),
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect_err("scopeKey > 256 bytes must fail with InvalidArguments");
    assert!(matches!(
        oversized_scope_err.kind,
        ErrorKind::InvalidArguments
    ));

    let oversized_candidates: Vec<_> = (0..65)
        .map(|idx| {
            json!({
                "roomId": format!("!r{idx}:example.org"),
                "kind": "text",
                "score": 10,
                "memberCount": 2,
                "lastEventTs": null
            })
        })
        .collect();
    let oversized_candidates_err = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "unknown-client",
            "contextSeq": 6,
            "scopeKey": "home",
            "activeRoomId": null,
            "candidates": oversized_candidates
        }),
    )
    .await
    .expect_err("candidates > 64 must fail with InvalidArguments");
    assert!(matches!(
        oversized_candidates_err.kind,
        ErrorKind::InvalidArguments
    ));

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn set_warming_context_unknown_retired_unready_or_stale_client_does_not_evict_other_account()
{
    use matrix_sdk::{
        ruma::{device_id, room_id, user_id},
        test_utils::mocks::{LoginResponseTemplate200, MatrixMockServer},
    };
    use tokio_util::sync::CancellationToken;
    use tungstn_core::room::RoomHandle;
    use tungstn_ipc_types::LoginResult;

    let (state, data_dir) = test_state("set-warming-context-multi-account-race");

    let server_a = MatrixMockServer::new().await;
    let server_b = MatrixMockServer::new().await;
    let server_retired = MatrixMockServer::new().await;
    for (server, dev, uid) in [
        (&server_a, device_id!("DEVA"), user_id!("@alice:localhost")),
        (&server_b, device_id!("DEVB"), user_id!("@bob:localhost")),
        (
            &server_retired,
            device_id!("DEVR"),
            user_id!("@retired:localhost"),
        ),
    ] {
        server.mock_versions().ok().mount().await;
        server
            .mock_login()
            .ok_with(LoginResponseTemplate200::new("1234", dev, uid))
            .mount()
            .await;
        server.mock_upload_keys().ok().mount().await;
        server.mock_query_keys().ok().mount().await;
    }
    server_retired.mock_logout().ok().mount().await;

    let url_a =
        tungstn_core::testing::loopback_fixture::endpoint(*server_a.server().address(), false);
    let url_b =
        tungstn_core::testing::loopback_fixture::endpoint(*server_b.server().address(), false);
    let url_retired = tungstn_core::testing::loopback_fixture::endpoint(
        *server_retired.server().address(),
        false,
    );

    let client_a = match state
        .app
        .clients()
        .login_password(&url_a, "alice", "secret")
        .await
        .expect("login client A")
    {
        LoginResult::Success { client_id } => client_id,
        other => panic!("unexpected login result for A: {other:?}"),
    };
    let client_b = match state
        .app
        .clients()
        .login_password(&url_b, "bob", "secret")
        .await
        .expect("login client B")
    {
        LoginResult::Success { client_id } => client_id,
        other => panic!("unexpected login result for B: {other:?}"),
    };
    let client_retired = match state
        .app
        .clients()
        .login_password(&url_retired, "retired", "secret")
        .await
        .expect("login retired client")
    {
        LoginResult::Success { client_id } => client_id,
        other => panic!("unexpected login result for retired: {other:?}"),
    };

    // Retire the third account so it is no longer registered.
    state
        .app
        .clients()
        .logout(&client_retired)
        .await
        .expect("logout retired client");

    // Initialize client B's SpaceWarmCoordinator and park a Space-Predictive timeline for B.
    let _ = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_b,
            "contextSeq": 1,
            "scopeKey": "space:!b:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("init client B coordinator");

    let session_b = state
        .app
        .clients()
        .get_client(&client_b)
        .expect("client B session");
    let room_b_id = room_id!("!bob-warm:localhost");
    let room_b = server_b
        .sync_joined_room(&session_b.client, room_b_id)
        .await;
    {
        let _enc = server_b
            .mock_room_state_encryption()
            .plain()
            .mount_as_scoped()
            .await;
        let _ = room_b.latest_encryption_state().await;
    }
    let parked = state
        .app
        .timelines()
        .prewarm_live_timeline(
            &client_b,
            RoomHandle::from_matrix_room(&client_b, room_b),
            CancellationToken::new(),
        )
        .await;
    assert!(parked, "client B predictive timeline should park");
    assert!(state.app.timelines().has_predictive_for_client(&client_b));

    // 1. Unknown client must NOT evict Account B's warm predictive pool.
    let unknown_res = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": "nonexistent-client",
            "contextSeq": 1,
            "scopeKey": "space:!evil:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("unknown client skips cleanly");
    assert_eq!(
        unknown_res,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );
    assert!(
        state.app.timelines().has_predictive_for_client(&client_b),
        "unknown client call must not evict Account B's predictive pool"
    );

    // 2. Retired (logged-out) client must NOT evict Account B's warm predictive pool.
    let retired_res = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_retired,
            "contextSeq": 1,
            "scopeKey": "space:!retired:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("retired client skips cleanly");
    assert_eq!(
        retired_res,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );
    assert!(
        state.app.timelines().has_predictive_for_client(&client_b),
        "retired client call must not evict Account B's predictive pool"
    );

    // 3. Unready (!sync_ready) call from Account A must NOT evict Account B's warm pool.
    let unready_a = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_a,
            "contextSeq": 10,
            "scopeKey": "space:!a:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("unready Account A skips cleanly");
    assert_eq!(
        unready_a,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );
    assert!(
        state.app.timelines().has_predictive_for_client(&client_b),
        "!sync_ready Account A call must not evict Account B's predictive pool"
    );

    // 4. Stale contextSeq <= 10 from Account A must NOT evict Account B's warm pool.
    let stale_a = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_a,
            "contextSeq": 9,
            "scopeKey": "space:!a-old:localhost",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("stale Account A skips cleanly");
    assert_eq!(
        stale_a,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );
    assert!(
        state.app.timelines().has_predictive_for_client(&client_b),
        "stale-seq Account A call must not evict Account B's predictive pool"
    );

    // 5. __inactive__ from Account A must NOT evict Account B's warm pool.
    let inactive_a = dispatch(
        &state,
        "set_warming_context",
        json!({
            "clientId": client_a,
            "contextSeq": 11,
            "scopeKey": "__inactive__",
            "activeRoomId": null,
            "candidates": []
        }),
    )
    .await
    .expect("__inactive__ Account A skips cleanly");
    assert_eq!(
        inactive_a,
        json!({ "accepted": false, "sender_avatar_urls": [] })
    );
    assert!(
        state.app.timelines().has_predictive_for_client(&client_b),
        "__inactive__ Account A call must not evict Account B's predictive pool"
    );

    drop(state);
    let _ = std::fs::remove_dir_all(data_dir);
}

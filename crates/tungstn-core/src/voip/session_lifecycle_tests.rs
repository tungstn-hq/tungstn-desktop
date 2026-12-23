use std::{sync::Arc, time::Duration};

use livekit::prelude::{ConnectionState, RoomEvent};
use matrix_sdk::{Client, ruma::room_id, test_utils::mocks::MatrixMockServer};
use matrix_sdk_test::JoinedRoomBuilder;
use serde_json::json;
use tokio::{sync::mpsc, task::JoinHandle, time::timeout};
use tungstn_media::MediaSessionLifecycle;
use wiremock::{
    Mock, ResponseTemplate,
    matchers::{body_json, method, path_regex},
};

use super::VoipManager;
use crate::{
    event_bus::{AppEvent, EventBus},
    voip::{
        media_session::MediaSessionHandle,
        membership::{
            DelayedEventProtocol, ScheduledDelayedLeave, cancel_pending_delayed_leaves,
            membership_state_key,
        },
        room_session::RoomVoiceSession,
    },
};

const ROOM_ID: &str = "!voice:example.org";
const DEADLINE: Duration = Duration::from_secs(3);

struct Fixture {
    server: MatrixMockServer,
    client: Client,
    manager: Arc<VoipManager>,
    session: Arc<RoomVoiceSession>,
    media: MediaSessionHandle,
    room_events: mpsc::UnboundedSender<RoomEvent>,
    workers: Vec<JoinHandle<()>>,
}

impl Fixture {
    async fn new(membership_status: u16, expected_leaves: u64) -> Self {
        Self::with_membership_delay(membership_status, expected_leaves, Duration::ZERO).await
    }

    async fn with_membership_delay(
        membership_status: u16,
        expected_leaves: u64,
        delay: Duration,
    ) -> Self {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!voice:example.org")),
            )
            .await;
        let send_response = if membership_status == 200 {
            json!({})
        } else {
            json!({ "errcode": "M_FORBIDDEN", "error": "Delayed leave send failed" })
        };
        let put_response = if membership_status == 200 {
            json!({ "event_id": "$leave:example.org" })
        } else {
            json!({ "errcode": "M_FORBIDDEN", "error": "Membership write failed" })
        };
        // Primary atomic clean leave path (`POST .../delayed_events/{id}/send`).
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delayed-leave/send$",
            ))
            .respond_with(
                ResponseTemplate::new(membership_status)
                    .set_body_json(send_response)
                    .set_delay(delay),
            )
            .expect(expected_leaves)
            .mount(&server)
            .await;
        // Fallback direct `PUT {}` only runs when atomic `Send` fails.
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .and(body_json(json!({})))
            .respond_with(
                ResponseTemplate::new(membership_status)
                    .set_body_json(put_response)
                    .set_delay(delay),
            )
            .expect(if membership_status == 200 {
                0
            } else {
                expected_leaves
            })
            .mount(&server)
            .await;
        // Cancel must not be called when atomic `Send` succeeds OR when fallback `PUT {}` fails.
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/.*/cancel$",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(0)
            .mount(&server)
            .await;

        let manager = VoipManager::new(Arc::new(EventBus::new()));
        let (media, room_events) = MediaSessionHandle::connected_for_test("session-a");
        let (session, workers) = RoomVoiceSession::connected_for_test_with_ledger(
            client.clone(),
            ROOM_ID,
            manager.events.clone(),
            media.clone(),
            Some(Arc::clone(&manager.pending_delayed_leaves)),
            true,
            Some(ScheduledDelayedLeave {
                delay_id: "delayed-leave".to_owned(),
                protocol: DelayedEventProtocol::V2,
            }),
        );
        Self {
            server,
            client,
            manager,
            session,
            media,
            room_events,
            workers,
        }
    }

    async fn assert_ended(self) {
        assert_workers_stopped(self.workers).await;
        // Worker cancellation precedes the network leave. Wait for the whole
        // serialized teardown before checking membership and registry state.
        let _guard = timeout(DEADLINE, self.manager.join_gate.lock())
            .await
            .expect("session cleanup completed");
        assert!(self.manager.session(&self.session.session_id).is_err());
        assert!(
            self.manager
                .get_room_voice_e2ee_status("client", ROOM_ID)
                .is_err()
        );
        assert!(!self.session.e2ee_status().enabled);
        self.server.verify().await;
    }
}

async fn assert_workers_stopped(workers: Vec<JoinHandle<()>>) {
    for worker in workers {
        let error = timeout(DEADLINE, worker)
            .await
            .expect("session maintenance stopped")
            .expect_err("maintenance task was cancelled");
        assert!(error.is_cancelled());
    }
}

async fn wait_for_lifecycle(media: &MediaSessionHandle, expected: MediaSessionLifecycle) {
    let mut snapshots = media.subscribe();
    timeout(DEADLINE, async {
        while snapshots.borrow_and_update().lifecycle() != expected {
            snapshots.changed().await.expect("actor snapshot stream");
        }
    })
    .await
    .expect("media reached expected lifecycle");
}

#[tokio::test]
async fn joining_a_partially_synced_room_requires_confirmed_encryption_state() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    let room_id = room_id!("!voice:example.org");
    server
        .sync_room(&client, JoinedRoomBuilder::new(room_id))
        .await;
    let encryption_state = || {
        Mock::given(method("GET")).and(path_regex(
            r"/_matrix/client/v3/rooms/.*/state/m\.room\.encryption/?$",
        ))
    };
    let denied = encryption_state()
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "errcode": "M_FORBIDDEN", "error": "Encryption state unavailable"
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;
    let room = client
        .get_room(room_id)
        .expect("partially synced voice room");
    assert!(crate::room::confirmed_room_encryption(&room).await.is_err());
    drop(denied);
    encryption_state()
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "algorithm": "m.megolm.v1.aes-sha2"
        })))
        .expect(1)
        .mount(&server)
        .await;
    assert!(
        crate::room::confirmed_room_encryption(&room)
            .await
            .expect("confirmed encrypted room")
    );
}

#[tokio::test]
async fn retiring_one_account_closes_its_media_without_a_renderer() {
    let fixture = Fixture::new(200, 1).await;
    fixture.manager.register_session(fixture.session.clone());
    fixture.manager.retire_client("other-account").await;
    assert!(fixture.manager.session(&fixture.session.session_id).is_ok());
    fixture.manager.retire_client("client").await;
    fixture.assert_ended().await;
}

#[tokio::test]
async fn disconnected_media_clears_membership_without_a_renderer() {
    let fixture = Fixture::new(200, 1).await;
    // No event subscriber is present to initiate cleanup on the manager's behalf.
    fixture.manager.register_session(fixture.session.clone());
    fixture
        .room_events
        .send(RoomEvent::ConnectionStateChanged(
            ConnectionState::Disconnected,
        ))
        .expect("actor accepts disconnect");
    fixture.assert_ended().await;
}

#[tokio::test]
async fn ended_event_does_not_wait_for_network_membership_cleanup() {
    let fixture = Fixture::with_membership_delay(200, 1, Duration::from_millis(200)).await;
    let mut events = fixture.manager.events.subscribe();
    fixture.manager.register_session(fixture.session.clone());
    fixture
        .room_events
        .send(RoomEvent::ConnectionStateChanged(
            ConnectionState::Disconnected,
        ))
        .expect("actor accepts disconnect");
    timeout(DEADLINE, async {
        loop {
            if matches!(
                events.recv().await.expect("event"),
                AppEvent::VoipSessionEnded { .. }
            ) {
                break;
            }
        }
    })
    .await
    .expect("local session ended");
    assert!(fixture.manager.session("session-a").is_err());
    assert!(
        fixture.manager.join_gate.try_lock().is_err(),
        "network cleanup is still in flight"
    );
    fixture.assert_ended().await;
}

#[tokio::test]
async fn actor_loss_ends_session_but_retains_watchdog_when_membership_clear_fails() {
    let fixture = Fixture::new(403, 1).await;
    let mut events = fixture.manager.events.subscribe();
    fixture.manager.register_session(fixture.session.clone());
    // An actor exiting without its final snapshot must also be reaped.
    fixture.media.abort_for_test().await;
    timeout(DEADLINE, async {
        loop {
            if let AppEvent::VoipSessionEnded { session_id } = events.recv().await.expect("event") {
                assert_eq!(session_id, "session-a");
                break;
            }
        }
    })
    .await
    .expect("session ended event");
    fixture.assert_ended().await;
    assert!(
        !std::iter::from_fn(|| events.try_recv().ok())
            .any(|event| matches!(event, AppEvent::VoipSessionEnded { .. }))
    );
}

#[tokio::test]
async fn failed_media_clears_membership() {
    let fixture = Fixture::new(200, 1).await;
    fixture.manager.register_session(fixture.session.clone());
    // Losing the LiveKit event source makes the real actor publish Failed.
    drop(fixture.room_events);
    wait_for_lifecycle(&fixture.media, MediaSessionLifecycle::Failed).await;
    assert_workers_stopped(fixture.workers).await;
    let _guard = timeout(DEADLINE, fixture.manager.join_gate.lock())
        .await
        .expect("session cleanup completed");
    assert!(fixture.manager.session("session-a").is_err());
    fixture.server.verify().await;
}

#[tokio::test]
async fn media_already_closed_before_registration_is_reaped() {
    let fixture = Fixture::new(200, 1).await;
    fixture
        .media
        .shutdown()
        .await
        .expect("media closed during join");
    fixture.manager.register_session(fixture.session.clone());
    fixture.assert_ended().await;
}

#[tokio::test]
async fn reconnecting_call_survives_and_late_disconnect_cleanup_cannot_end_replacement() {
    let fixture = Fixture::new(200, 2).await;
    fixture.manager.register_session(fixture.session.clone());
    fixture
        .room_events
        .send(RoomEvent::Reconnecting)
        .expect("reconnecting");
    wait_for_lifecycle(&fixture.media, MediaSessionLifecycle::Reconnecting).await;
    assert!(fixture.manager.session("session-a").is_ok());
    fixture
        .room_events
        .send(RoomEvent::Reconnected)
        .expect("reconnected");
    wait_for_lifecycle(&fixture.media, MediaSessionLifecycle::Joined).await;
    assert!(fixture.manager.session("session-a").is_ok());

    // Model a new join holding the gate while the old native connection dies.
    let guard = fixture.manager.join_gate.lock().await;
    fixture
        .room_events
        .send(RoomEvent::ConnectionStateChanged(
            ConnectionState::Disconnected,
        ))
        .expect("disconnected");
    wait_for_lifecycle(&fixture.media, MediaSessionLifecycle::Closed).await;
    assert!(
        fixture.manager.session("session-a").is_ok(),
        "cleanup must wait for join gate"
    );
    fixture.manager.leave_all_sessions().await;
    assert_workers_stopped(fixture.workers).await;

    let (new_media, _new_room_events) = MediaSessionHandle::connected_for_test("session-b");
    let (new_session, new_workers) = RoomVoiceSession::connected_for_test(
        fixture.client.clone(),
        ROOM_ID,
        fixture.manager.events.clone(),
        new_media,
    );
    fixture.manager.register_session(new_session);
    let old_session = Arc::downgrade(&fixture.session);
    drop(fixture.session);
    drop(guard);
    timeout(DEADLINE, async {
        while old_session.upgrade().is_some() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("old supervisor completed");
    assert!(fixture.manager.session("session-b").is_ok());
    fixture
        .manager
        .leave_call("session-b")
        .await
        .expect("leave replacement");
    assert_workers_stopped(new_workers).await;
    fixture.server.verify().await;
}

#[tokio::test]
async fn join_room_voice_rejects_without_call_member_permission_before_focus_or_leaving_active_call()
 {
    use crate::{
        client::{ClientManager, ClientSession},
        error::CoreError,
        search::SearchIndexService,
    };
    use matrix_sdk::ruma::events::room::power_levels::RoomPowerLevelsEventContent;
    use matrix_sdk::ruma::room_version_rules::AuthorizationRules;
    use matrix_sdk_test::event_factory::EventFactory;
    use tungstn_ipc_types::{RtcCallIntent, VoipAudioProcessingConfig, VoipAudioSessionConfig};
    use uuid::Uuid;

    let fixture = Fixture::new(200, 1).await;
    fixture.manager.register_session(fixture.session.clone());

    let target_room_id = room_id!("!restricted-voice:example.org");
    let own_user_id = fixture
        .client
        .user_id()
        .expect("mock client should have user_id")
        .to_owned();
    let events = EventFactory::new().sender(&own_user_id);
    // Default V11 power levels have users_default = 0 and state_default = 50 with no
    // org.matrix.msc3401.call.member override, so own_user_id (PL 0) cannot join voice.
    let power_levels = RoomPowerLevelsEventContent::new(&AuthorizationRules::V11);
    fixture
        .server
        .sync_room(
            &fixture.client,
            JoinedRoomBuilder::new(target_room_id)
                .add_state_event(events.event(power_levels).state_key("")),
        )
        .await;

    // Neither focus discovery (stable or unstable) nor well-known discovery should run when
    // permission pre-check fails.
    Mock::given(method("GET"))
        .and(path_regex(
            r"/_matrix/client/(v1|unstable/org\.matrix\.msc4143)/rtc/transports",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "rtc_transports": [] })))
        .expect(0)
        .mount(&fixture.server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/\.well-known/matrix/client"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(0)
        .mount(&fixture.server)
        .await;

    let data_dir = std::env::temp_dir().join(format!("tungstn-voip-perm-tests-{}", Uuid::new_v4()));
    let search = Arc::new(
        SearchIndexService::open(data_dir.join("search").join("search-index.sqlite3"))
            .expect("test search index should open"),
    );
    let clients = ClientManager::new(data_dir.clone(), Arc::new(EventBus::new()), search)
        .expect("test client manager should construct");
    assert!(
        clients
            .try_insert_session(Arc::new(ClientSession::new(
                "client".to_owned(),
                fixture.client.clone(),
                None,
            )))
            .is_some()
    );

    let audio = VoipAudioSessionConfig {
        input_device_id: None,
        output_device_id: None,
        processing: VoipAudioProcessingConfig {
            echo_cancellation: true,
            noise_suppression: true,
            automatic_gain_control: true,
        },
        microphone_muted: false,
        deafened: false,
    };

    let focus_error = fixture
        .manager
        .resolve_room_voice_focus(&clients, "client", target_room_id.as_str())
        .await
        .expect_err("unauthorized member should be rejected before focus resolution");
    assert!(
        matches!(focus_error, CoreError::VoipJoinPermissionDenied),
        "expected VoipJoinPermissionDenied from resolve_room_voice_focus, got {focus_error:?}"
    );

    let error = fixture
        .manager
        .join_room_voice(
            &clients,
            "client",
            target_room_id.as_str(),
            audio,
            true,
            0,
            None,
            vec![],
            vec![],
            RtcCallIntent::Audio,
        )
        .await
        .expect_err("unauthorized member should be rejected before focus or session teardown");
    assert!(
        matches!(error, CoreError::VoipJoinPermissionDenied),
        "expected VoipJoinPermissionDenied, got {error:?}"
    );

    // Existing active call must remain registered and untouched.
    assert!(fixture.manager.session("session-a").is_ok());

    // Explicitly tear down the pre-existing session to satisfy Fixture's single-leave expectation
    // and verify that 0 focus discovery requests occurred.
    fixture
        .manager
        .leave_call("session-a")
        .await
        .expect("existing session should still leave cleanly");
    fixture.assert_ended().await;
    let _ = std::fs::remove_dir_all(&data_dir);
}

#[tokio::test]
async fn leave_send_not_found_and_409_conflict_fall_back_to_idempotent_put_without_cancel() {
    for (status, body) in [
        (
            404_u16,
            json!({ "errcode": "M_NOT_FOUND", "error": "Delayed event not found" }),
        ),
        (
            409_u16,
            json!({ "errcode": "M_UNKNOWN", "error": "Delayed event already finalized" }),
        ),
    ] {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        server
            .sync_room(
                &client,
                JoinedRoomBuilder::new(room_id!("!voice:example.org")),
            )
            .await;

        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/fired-delay/send$",
            ))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(
                r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
            ))
            .and(body_json(json!({})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event_id": "$idempotent-leave:example.org"
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path_regex(
                r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/.*/cancel$",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(0)
            .mount(&server)
            .await;

        let manager = VoipManager::new(Arc::new(EventBus::new()));
        let (media, _room_events) = MediaSessionHandle::connected_for_test("session-term");
        let (session, workers) = RoomVoiceSession::connected_for_test_with_ledger(
            client,
            ROOM_ID,
            manager.events.clone(),
            media,
            Some(Arc::clone(&manager.pending_delayed_leaves)),
            true,
            Some(ScheduledDelayedLeave {
                delay_id: "fired-delay".to_owned(),
                protocol: DelayedEventProtocol::V2,
            }),
        );
        session.leave().await;
        assert_workers_stopped(workers).await;
        assert!(
            manager.pending_delayed_leaves.read().is_empty(),
            "terminal Send error ({status}) must not leave pending ledger entries"
        );
        server.verify().await;
    }
}

#[tokio::test]
async fn leave_send_failure_falls_back_to_put_then_cancel_and_records_failed_cancel_in_ledger() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!voice:example.org")),
        )
        .await;

    let _send_guard = Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-fallback/send$",
        ))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "Internal error"
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;
    let _put_guard = Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
        ))
        .and(body_json(json!({})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event_id": "$fallback-leave:example.org"
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;
    let failed_cancel_guard = Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-fallback/cancel$",
        ))
        .respond_with(ResponseTemplate::new(502).set_body_string("Bad Gateway"))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    let manager = VoipManager::new(Arc::new(EventBus::new()));
    let (media, _room_events) = MediaSessionHandle::connected_for_test("session-fb");
    let (session, workers) = RoomVoiceSession::connected_for_test_with_ledger(
        client.clone(),
        ROOM_ID,
        manager.events.clone(),
        media,
        Some(Arc::clone(&manager.pending_delayed_leaves)),
        true,
        Some(ScheduledDelayedLeave {
            delay_id: "delay-fallback".to_owned(),
            protocol: DelayedEventProtocol::V2,
        }),
    );
    let state_key = session.state_key_for_test().to_owned();
    session.leave().await;
    assert_workers_stopped(workers).await;
    drop(failed_cancel_guard);

    // Failed cancel must have been recorded in VoipManager's ledger.
    {
        let pending = manager.pending_delayed_leaves.read();
        let entries = pending
            .get(&("client".to_owned(), ROOM_ID.to_owned(), state_key.clone()))
            .expect("uncancelled delay must be recorded in VoipManager ledger");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].scheduled.delay_id, "delay-fallback");
    }

    // Rapid rejoin cancels pending ledger entries before publishing fresh membership.
    let _rejoin_cancel_guard = Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-fallback/cancel$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    cancel_pending_delayed_leaves(
        &manager.pending_delayed_leaves,
        &client,
        "client",
        ROOM_ID,
        &state_key,
    )
    .await;
    assert!(manager.pending_delayed_leaves.read().is_empty());
    server.verify().await;
}

#[tokio::test]
async fn offline_leave_retains_delay_in_ledger_and_rejoin_cancels_v1_delay() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!voice:example.org")),
        )
        .await;

    // Both Send (v1) and PUT {} fail (simulating offline).
    let _send_guard = Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-offline-v1$",
        ))
        .and(body_json(json!({ "action": "send" })))
        .respond_with(ResponseTemplate::new(503).set_body_string("Offline"))
        .expect(1)
        .mount_as_scoped(&server)
        .await;
    let _put_guard = Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
        ))
        .and(body_json(json!({})))
        .respond_with(ResponseTemplate::new(503).set_body_string("Offline"))
        .expect(1)
        .mount_as_scoped(&server)
        .await;
    let no_cancel_during_offline_leave = Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-offline-v1$",
        ))
        .and(body_json(json!({ "action": "cancel" })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(0)
        .mount_as_scoped(&server)
        .await;

    let manager = VoipManager::new(Arc::new(EventBus::new()));
    let (media, _room_events) = MediaSessionHandle::connected_for_test("session-off");
    let (session, workers) = RoomVoiceSession::connected_for_test_with_ledger(
        client.clone(),
        ROOM_ID,
        manager.events.clone(),
        media,
        Some(Arc::clone(&manager.pending_delayed_leaves)),
        true,
        Some(ScheduledDelayedLeave {
            delay_id: "delay-offline-v1".to_owned(),
            protocol: DelayedEventProtocol::V1,
        }),
    );
    session.leave().await;
    assert_workers_stopped(workers).await;
    drop(no_cancel_during_offline_leave);

    let state_key = membership_state_key(
        client.user_id().expect("user").as_str(),
        client.device_id().expect("device").as_str(),
    );

    // Connectivity returns and user rapidly rejoins: ledger cancels the v1 delay.
    let _rejoin_cancel_guard = Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/delay-offline-v1$",
        ))
        .and(body_json(json!({ "action": "cancel" })))
        .respond_with(ResponseTemplate::new(409).set_body_json(json!({
            "errcode": "M_UNKNOWN",
            "error": "Already finalized"
        })))
        .expect(1)
        .mount_as_scoped(&server)
        .await;

    cancel_pending_delayed_leaves(
        &manager.pending_delayed_leaves,
        &client,
        "client",
        ROOM_ID,
        &state_key,
    )
    .await;
    assert!(manager.pending_delayed_leaves.read().is_empty());
    server.verify().await;
}

#[tokio::test]
async fn failed_join_without_membership_written_skips_put_empty_while_cancelling_delay() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!voice:example.org")),
        )
        .await;

    // Must NOT emit PUT {} when initial membership was never written.
    Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event_id": "$spurious:example.org"
        })))
        .expect(0)
        .mount(&server)
        .await;
    // Must still cancel the pre-scheduled delayed leave.
    Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/prejoin-delay/cancel$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let manager = VoipManager::new(Arc::new(EventBus::new()));
    let (media, _room_events) = MediaSessionHandle::connected_for_test("session-failed-join");
    let (session, workers) = RoomVoiceSession::connected_for_test_with_ledger(
        client,
        ROOM_ID,
        manager.events.clone(),
        media,
        Some(Arc::clone(&manager.pending_delayed_leaves)),
        false,
        Some(ScheduledDelayedLeave {
            delay_id: "prejoin-delay".to_owned(),
            protocol: DelayedEventProtocol::V2,
        }),
    );

    session.leave().await;
    assert_workers_stopped(workers).await;
    server.verify().await;
}

#[tokio::test]
async fn cooperative_heartbeat_shutdown_awaits_in_flight_delay_before_network_leave() {
    let server = MatrixMockServer::new().await;
    let client = server.client_builder().build().await;
    server
        .sync_room(
            &client,
            JoinedRoomBuilder::new(room_id!("!voice:example.org")),
        )
        .await;

    // Leave must wait for the in-flight heartbeat to persist `minted-during-leave`
    // and then finalize THAT delay via atomic `Send`.
    Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/unstable/org\.matrix\.msc4140/delayed_events/minted-during-leave/send$",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.*/state/org\.matrix\.msc3401\.call\.member/.*",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event_id": "$unexpected:example.org"
        })))
        .expect(0)
        .mount(&server)
        .await;

    let manager = VoipManager::new(Arc::new(EventBus::new()));
    let mut events = manager.events.subscribe();
    let (media, _room_events) = MediaSessionHandle::connected_for_test("session-coop");
    let (session, workers) = RoomVoiceSession::connected_for_test_with_ledger(
        client,
        ROOM_ID,
        manager.events.clone(),
        media,
        Some(Arc::clone(&manager.pending_delayed_leaves)),
        true,
        None,
    );

    let cancel = session.heartbeat_cancel_for_test();
    let delay_slot = session.leave_delay_handle_for_test();
    let in_flight_heartbeat = tokio::spawn(async move {
        cancel.cancelled().await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        *delay_slot.write() = Some(ScheduledDelayedLeave {
            delay_id: "minted-during-leave".to_owned(),
            protocol: DelayedEventProtocol::V2,
        });
    });
    session
        .replace_heartbeat_task_for_test(in_flight_heartbeat)
        .await;

    let leave_started = tokio::time::Instant::now();
    let session_clone = Arc::clone(&session);
    let leave_task = tokio::spawn(async move {
        session_clone.leave().await;
    });

    // VoipSessionEnded must still be emitted immediately before awaiting the 80ms heartbeat.
    timeout(DEADLINE, async {
        loop {
            if matches!(
                events.recv().await.expect("event"),
                AppEvent::VoipSessionEnded { .. }
            ) {
                break;
            }
        }
    })
    .await
    .expect("session ended emitted promptly");
    assert!(
        leave_started.elapsed() < Duration::from_millis(60),
        "VoipSessionEnded must not wait for in-flight heartbeat shutdown"
    );

    timeout(DEADLINE, leave_task)
        .await
        .expect("leave completes")
        .expect("leave does not panic");
    assert_workers_stopped(workers).await;
    server.verify().await;
}

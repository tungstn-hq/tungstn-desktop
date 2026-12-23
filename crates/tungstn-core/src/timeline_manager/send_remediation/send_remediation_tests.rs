use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use matrix_sdk::{
    QueueWedgeError, Room as MatrixRoom,
    encryption::LocalTrust,
    ruma::{OwnedTransactionId, events::room::message::RoomMessageEventContent, room_id},
    send_queue::{LocalEchoContent, RoomSendQueueUpdate},
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_ui::timeline::{EventSendState, TimelineBuilder, TimelineEventItemId};
use tokio::time::timeout;

use crate::timeline::{
    LocalSendFailureAction, LocalSendFailureDescriptor, LocalSendFailureReason,
    LocalSendFailureResolutionResult, LocalSendFailureScope,
};

use super::super::{
    generation_registry::{TimelineGenerationRegistry, TimelineKey},
    send_failure::{describe_sdk_send_failure, descriptor_for_reason, reason_from_queue_wedge},
    session::TimelineSession,
    timeline_item_id_scope,
};
use super::*;

struct TestDataDir(PathBuf);

impl TestDataDir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "tungstn-send-remediation-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&path).expect("create test data directory");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDataDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn install_service(
    room: MatrixRoom,
    timeline: Arc<matrix_sdk_ui::timeline::Timeline>,
) -> SendRemediationService {
    let sessions = Arc::new(TimelineGenerationRegistry::new());
    let room_id = room.room_id().to_string();
    let key = TimelineKey::new("client-1", &room_id);
    let reservation = sessions.reserve(key);
    let generation = reservation.generation();
    let session = TimelineSession::prepared(
        timeline,
        room,
        generation,
        timeline_item_id_scope("client-1", &room_id, generation.value()),
    );
    let installed = reservation
        .claim()
        .expect("test session claims its generation")
        .install(session);
    assert!(installed.is_ok(), "test session installs");
    SendRemediationService::new(sessions)
}

async fn queue_pending_text(room: &MatrixRoom, body: &str) -> String {
    let queue = room.send_queue();
    queue.set_enabled(false);
    let (_, mut updates) = queue.subscribe().await.expect("subscribe send queue");

    queue
        .send(RoomMessageEventContent::text_plain(body).into())
        .await
        .expect("queue local echo");

    match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("new local echo")
    {
        Ok(RoomSendQueueUpdate::NewLocalEvent(local_echo)) => local_echo.transaction_id.to_string(),
        Ok(other) => panic!("expected new local echo, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    }
}

async fn wedge_queue_entry(room: &MatrixRoom, transaction_id: &str, reason: QueueWedgeError) {
    room.client()
        .state_store()
        .update_send_queue_request_status(
            room.room_id(),
            &OwnedTransactionId::from(transaction_id),
            Some(reason),
        )
        .await
        .expect("SDK state store persists the queue wedge");
}

async fn wait_for_failed_descriptor(
    timeline: &matrix_sdk_ui::timeline::Timeline,
    transaction_id: &str,
) -> LocalSendFailureDescriptor {
    timeout(Duration::from_secs(2), async {
        loop {
            for item in timeline.items().await.iter().rev() {
                let Some(event) = item.as_event() else {
                    continue;
                };
                let TimelineEventItemId::TransactionId(item_transaction_id) = event.identifier()
                else {
                    continue;
                };
                if item_transaction_id.as_str() != transaction_id {
                    continue;
                }
                let Some(EventSendState::SendingFailed {
                    error,
                    is_recoverable,
                }) = event.send_state()
                else {
                    continue;
                };
                return describe_sdk_send_failure(error, *is_recoverable);
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("SDK UI timeline projects the persisted queue wedge")
}

async fn assert_retry_update_for(
    updates: &mut tokio::sync::broadcast::Receiver<RoomSendQueueUpdate>,
    transaction_id: &str,
) {
    match timeout(Duration::from_secs(1), updates.recv())
        .await
        .expect("retry update")
    {
        Ok(RoomSendQueueUpdate::RetryEvent {
            transaction_id: retry_transaction_id,
        }) => assert_eq!(retry_transaction_id.as_str(), transaction_id),
        Ok(other) => panic!("expected retry event, got {other:?}"),
        Err(error) => panic!("send queue update receiver failed: {error}"),
    }
}

#[test]
fn room_generation_lock_keys_separate_replaced_timeline_sessions() {
    let first = RemediationLockKey {
        client_id: "client".to_owned(),
        room_id: "!room:example.org".to_owned(),
        generation: TimelineGeneration::for_test(1),
    };
    let replacement = RemediationLockKey {
        generation: TimelineGeneration::for_test(2),
        ..first.clone()
    };

    assert_ne!(first, replacement);
}

#[test]
fn revision_incident_and_core_action_policy_are_validated_before_resolution() {
    let descriptor = descriptor_for_reason(
        LocalSendFailureReason::IdentityViolations {
            user_ids: vec!["@alice:example.org".to_owned()],
        },
        false,
    );
    let incident_key = descriptor.incident_key.as_deref();

    assert!(command_matches_current_failure(
        &descriptor,
        &descriptor.failure_revision,
        incident_key,
        LocalSendFailureAction::VerifyUsers,
    ));
    assert!(!command_matches_current_failure(
        &descriptor,
        "stale-revision",
        incident_key,
        LocalSendFailureAction::VerifyUsers,
    ));
    assert!(!command_matches_current_failure(
        &descriptor,
        &descriptor.failure_revision,
        Some("different-incident"),
        LocalSendFailureAction::VerifyUsers,
    ));
    assert!(!command_matches_current_failure(
        &descriptor,
        &descriptor.failure_revision,
        incident_key,
        LocalSendFailureAction::IgnoreDeviceTrustAndResend,
    ));
}

#[tokio::test]
async fn verified_resolution_retries_only_the_exact_sdk_queue_entry() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!verified-resolution:example.com"))
        .await;
    let target_transaction_id = queue_pending_text(&room, "verified target").await;
    let other_transaction_id = queue_pending_text(&room, "still wedged").await;
    let wedge = QueueWedgeError::IdentityViolations {
        users: vec![client.user_id().expect("authenticated user").to_owned()],
    };
    wedge_queue_entry(&room, &target_transaction_id, wedge.clone()).await;
    wedge_queue_entry(&room, &other_transaction_id, wedge).await;

    let timeline = Arc::new(
        TimelineBuilder::new(&room)
            .build()
            .await
            .expect("timeline builds from SDK queue state"),
    );
    let descriptor = wait_for_failed_descriptor(&timeline, &target_transaction_id).await;
    let service = install_service(room.clone(), timeline);
    mock.mock_room_state_encryption().plain().mount().await;
    let (_, mut updates) = room
        .send_queue()
        .subscribe()
        .await
        .expect("subscribe send queue");

    let result = service
        .resolve_local_send_failure(
            "client-1",
            room.room_id().as_str(),
            &target_transaction_id,
            &descriptor.failure_revision,
            descriptor.incident_key.as_deref(),
            LocalSendFailureScope::ThisEntry,
            LocalSendFailureAction::Retry,
        )
        .await
        .expect("verified retry resolves through the SDK send handle");

    assert_eq!(
        result,
        LocalSendFailureResolutionResult::Resolved { resolved_count: 1 }
    );
    assert_retry_update_for(&mut updates, &target_transaction_id).await;
    let (local_echoes, _) = room
        .send_queue()
        .subscribe()
        .await
        .expect("resubscribe send queue");
    assert!(local_echoes.iter().any(|echo| {
        echo.transaction_id.as_str() == other_transaction_id
            && matches!(
                &echo.content,
                LocalEchoContent::Event {
                    send_error: Some(QueueWedgeError::IdentityViolations { .. }),
                    ..
                }
            )
    }));
}

#[tokio::test]
async fn explicit_sdk_trust_override_retries_only_the_exact_queue_entry() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!override-resolution:example.com"))
        .await;
    let own_user_id = client.user_id().expect("authenticated user").to_owned();
    let own_device_id = client.device_id().expect("authenticated device").to_owned();
    let device = client
        .encryption()
        .get_device(&own_user_id, &own_device_id)
        .await
        .expect("SDK device lookup succeeds")
        .expect("the local SDK device exists");
    assert_ne!(device.local_trust_state(), LocalTrust::Ignored);

    let target_transaction_id = queue_pending_text(&room, "override target").await;
    let other_transaction_id = queue_pending_text(&room, "other override").await;
    let wedge = QueueWedgeError::InsecureDevices {
        user_device_map: BTreeMap::from([(own_user_id.clone(), vec![own_device_id.clone()])]),
    };
    wedge_queue_entry(&room, &target_transaction_id, wedge.clone()).await;
    wedge_queue_entry(&room, &other_transaction_id, wedge).await;

    let timeline = Arc::new(
        TimelineBuilder::new(&room)
            .build()
            .await
            .expect("timeline builds from SDK queue state"),
    );
    let descriptor = wait_for_failed_descriptor(&timeline, &target_transaction_id).await;
    let service = install_service(room.clone(), timeline);
    mock.mock_room_state_encryption().plain().mount().await;
    let (_, mut updates) = room
        .send_queue()
        .subscribe()
        .await
        .expect("subscribe send queue");

    let result = service
        .resolve_local_send_failure(
            "client-1",
            room.room_id().as_str(),
            &target_transaction_id,
            &descriptor.failure_revision,
            descriptor.incident_key.as_deref(),
            LocalSendFailureScope::ThisEntry,
            LocalSendFailureAction::IgnoreDeviceTrustAndResend,
        )
        .await
        .expect("SDK trust override and resend succeed");

    assert_eq!(
        result,
        LocalSendFailureResolutionResult::Resolved { resolved_count: 1 }
    );
    assert_eq!(device.local_trust_state(), LocalTrust::Ignored);
    assert_retry_update_for(&mut updates, &target_transaction_id).await;
    let (local_echoes, _) = room
        .send_queue()
        .subscribe()
        .await
        .expect("resubscribe send queue");
    assert!(local_echoes.iter().any(|echo| {
        echo.transaction_id.as_str() == other_transaction_id
            && matches!(
                &echo.content,
                LocalEchoContent::Event {
                    send_error: Some(QueueWedgeError::InsecureDevices { .. }),
                    ..
                }
            )
    }));
}

#[tokio::test]
async fn stale_or_mismatched_remediation_cannot_change_sdk_trust() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!stale-remediation:example.com"))
        .await;
    let own_user_id = client.user_id().expect("authenticated user").to_owned();
    let own_device_id = client.device_id().expect("authenticated device").to_owned();
    let device = client
        .encryption()
        .get_device(&own_user_id, &own_device_id)
        .await
        .expect("SDK device lookup succeeds")
        .expect("the local SDK device exists");
    let initial_trust = device.local_trust_state();
    let transaction_id = queue_pending_text(&room, "stale target").await;
    wedge_queue_entry(
        &room,
        &transaction_id,
        QueueWedgeError::InsecureDevices {
            user_device_map: BTreeMap::from([(own_user_id, vec![own_device_id])]),
        },
    )
    .await;

    let timeline = Arc::new(
        TimelineBuilder::new(&room)
            .build()
            .await
            .expect("timeline builds from SDK queue state"),
    );
    let descriptor = wait_for_failed_descriptor(&timeline, &transaction_id).await;
    let service = install_service(room.clone(), timeline);

    for (revision, incident_key, action) in [
        (
            "stale-revision",
            descriptor.incident_key.as_deref(),
            LocalSendFailureAction::IgnoreDeviceTrustAndResend,
        ),
        (
            descriptor.failure_revision.as_str(),
            Some("mismatched-incident"),
            LocalSendFailureAction::IgnoreDeviceTrustAndResend,
        ),
        (
            descriptor.failure_revision.as_str(),
            descriptor.incident_key.as_deref(),
            LocalSendFailureAction::WithdrawVerificationAndResend,
        ),
    ] {
        assert!(matches!(
            service
                .resolve_local_send_failure(
                    "client-1",
                    room.room_id().as_str(),
                    &transaction_id,
                    revision,
                    incident_key,
                    LocalSendFailureScope::ThisEntry,
                    action,
                )
                .await
                .expect("stale remediation returns a typed result"),
            LocalSendFailureResolutionResult::Stale { .. }
        ));
        assert_eq!(device.local_trust_state(), initial_trust);
    }
}

#[tokio::test]
async fn discarded_or_changed_persisted_wedges_cannot_authorize_stale_trust_changes() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!changed-queue:example.com"))
        .await;
    let user = client.user_id().expect("authenticated user").to_owned();
    let device_id = client.device_id().expect("authenticated device").to_owned();
    let device = client
        .encryption()
        .get_device(&user, &device_id)
        .await
        .expect("device lookup")
        .expect("local device");
    let trust = device.local_trust_state();
    let transaction = queue_pending_text(&room, "stale UI entry").await;
    wedge_queue_entry(
        &room,
        &transaction,
        QueueWedgeError::InsecureDevices {
            user_device_map: BTreeMap::from([(user.clone(), vec![device_id])]),
        },
    )
    .await;
    let timeline = Arc::new(TimelineBuilder::new(&room).build().await.expect("timeline"));
    let descriptor = wait_for_failed_descriptor(&timeline, &transaction).await;
    let service = install_service(room.clone(), timeline.clone());

    // Direct SDK fixture writes deliberately omit UI broadcasts: the projected
    // failure remains old while production must consult the authoritative queue.
    wedge_queue_entry(
        &room,
        &transaction,
        QueueWedgeError::IdentityViolations { users: vec![user] },
    )
    .await;
    assert_eq!(
        wait_for_failed_descriptor(&timeline, &transaction).await,
        descriptor
    );
    let resolve = || {
        service.resolve_local_send_failure(
            "client-1",
            room.room_id().as_str(),
            &transaction,
            &descriptor.failure_revision,
            descriptor.incident_key.as_deref(),
            LocalSendFailureScope::ThisEntry,
            LocalSendFailureAction::IgnoreDeviceTrustAndResend,
        )
    };
    assert!(matches!(
        resolve().await.expect("changed wedge rejected"),
        LocalSendFailureResolutionResult::Stale {
            current_failure: Some(LocalSendFailureDescriptor {
                reason: LocalSendFailureReason::IdentityViolations { .. },
                ..
            })
        }
    ));
    assert_eq!(device.local_trust_state(), trust);

    assert!(
        client
            .state_store()
            .remove_send_queue_request(
                room.room_id(),
                &OwnedTransactionId::from(transaction.as_str())
            )
            .await
            .expect("remove persisted request")
    );
    assert_eq!(
        wait_for_failed_descriptor(&timeline, &transaction).await,
        descriptor
    );
    assert_eq!(
        resolve().await.expect("removed request rejected"),
        LocalSendFailureResolutionResult::AlreadyResolved
    );
    assert_eq!(device.local_trust_state(), trust);
}

#[tokio::test]
async fn own_device_route_does_not_start_verification_or_unwedge_the_message() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!own-device-setup:example.com"))
        .await;
    let transaction = queue_pending_text(&room, "original queued message").await;
    wedge_queue_entry(
        &room,
        &transaction,
        QueueWedgeError::CrossVerificationRequired,
    )
    .await;
    let timeline = Arc::new(TimelineBuilder::new(&room).build().await.expect("timeline"));
    let descriptor = wait_for_failed_descriptor(&timeline, &transaction).await;
    let service = install_service(room.clone(), timeline);
    let (_, mut updates) = room
        .send_queue()
        .subscribe()
        .await
        .expect("queue subscription");
    let result = service
        .resolve_local_send_failure(
            "client-1",
            room.room_id().as_str(),
            &transaction,
            &descriptor.failure_revision,
            descriptor.incident_key.as_deref(),
            LocalSendFailureScope::ThisEntry,
            LocalSendFailureAction::VerifyOwnSession,
        )
        .await
        .expect("setup route");
    assert_eq!(
        result,
        LocalSendFailureResolutionResult::DeviceSetupRequired
    );
    assert!(matches!(
        updates.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    let (echoes, _) = room.send_queue().subscribe().await.expect("queue snapshot");
    assert!(
        echoes
            .iter()
            .any(|echo| echo.transaction_id.as_str() == transaction
                && matches!(
                    echo.content,
                    LocalEchoContent::Event {
                        send_error: Some(QueueWedgeError::CrossVerificationRequired),
                        ..
                    }
                ))
    );
}

#[tokio::test]
async fn concurrent_resolution_retries_the_original_request_once() {
    let mock = MatrixMockServer::new().await;
    let client = mock.client_builder().build().await;
    let room = mock
        .sync_joined_room(&client, room_id!("!coalesced-retry:example.com"))
        .await;
    let transaction = queue_pending_text(&room, "one retry").await;
    wedge_queue_entry(
        &room,
        &transaction,
        QueueWedgeError::CrossVerificationRequired,
    )
    .await;
    let timeline = Arc::new(TimelineBuilder::new(&room).build().await.expect("timeline"));
    let descriptor = wait_for_failed_descriptor(&timeline, &transaction).await;
    let service = install_service(room.clone(), timeline);
    mock.mock_room_state_encryption().plain().mount().await;
    let (_, mut updates) = room
        .send_queue()
        .subscribe()
        .await
        .expect("queue subscription");
    let resolve = || {
        service.resolve_local_send_failure(
            "client-1",
            room.room_id().as_str(),
            &transaction,
            &descriptor.failure_revision,
            descriptor.incident_key.as_deref(),
            LocalSendFailureScope::ThisEntry,
            LocalSendFailureAction::Retry,
        )
    };
    let (first, second) = tokio::join!(resolve(), resolve());
    assert_eq!(
        first.expect("first resolution"),
        LocalSendFailureResolutionResult::Resolved { resolved_count: 1 }
    );
    assert_eq!(
        second.expect("duplicate resolution"),
        LocalSendFailureResolutionResult::AlreadyResolved
    );
    assert_retry_update_for(&mut updates, &transaction).await;
    while let Ok(update) = updates.try_recv() {
        assert!(
            !matches!(update, RoomSendQueueUpdate::RetryEvent { .. }),
            "duplicate retry"
        );
    }
}

#[tokio::test]
async fn persisted_sdk_wedge_rehydrates_with_the_same_descriptor_after_restart() {
    let mock = MatrixMockServer::new().await;
    let data_dir = TestDataDir::new("persisted-wedge");
    let room_id = room_id!("!persisted-wedge:example.com");
    let (transaction_id, before_restart) = {
        let client = mock
            .client_builder()
            .on_builder(|builder| builder.sqlite_store(data_dir.path(), None))
            .build()
            .await;
        let room = mock.sync_joined_room(&client, room_id).await;
        let transaction_id = queue_pending_text(&room, "persisted wedge").await;
        let wedge = QueueWedgeError::IdentityViolations {
            users: vec![client.user_id().expect("authenticated user").to_owned()],
        };
        wedge_queue_entry(&room, &transaction_id, wedge.clone()).await;
        (
            transaction_id,
            descriptor_for_reason(reason_from_queue_wedge(&wedge), false),
        )
    };

    let restarted_client = mock
        .client_builder()
        .on_builder(|builder| builder.sqlite_store(data_dir.path(), None))
        .build()
        .await;
    let restarted_room = mock.sync_joined_room(&restarted_client, room_id).await;
    let (local_echoes, _) = restarted_room
        .send_queue()
        .subscribe()
        .await
        .expect("SDK reloads the persisted send queue");
    let after_restart = local_echoes
        .into_iter()
        .find_map(|echo| {
            if echo.transaction_id.as_str() != transaction_id {
                return None;
            }
            let LocalEchoContent::Event {
                send_error: Some(error),
                ..
            } = echo.content
            else {
                return None;
            };
            Some(descriptor_for_reason(
                reason_from_queue_wedge(&error),
                false,
            ))
        })
        .expect("SDK rehydrates the exact wedged queue entry");

    assert_eq!(after_restart, before_restart);
}

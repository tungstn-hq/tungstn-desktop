use std::{path::PathBuf, sync::Arc, time::Duration};

use matrix_sdk::{
    Client,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    ruma::{
        RoomVersionId, device_id, event_id,
        events::{AnySyncTimelineEvent, AnyToDeviceEvent, room::message::RoomMessageEventContent},
        room_id,
        serde::Raw,
        user_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use matrix_sdk_base::crypto::TrustRequirement;
use matrix_sdk_test::{JoinedRoomBuilder, event_factory::EventFactory};
use tokio::{sync::broadcast, time::timeout};
use wiremock::MockServer;

use crate::{
    event_bus::{AppEvent, EventBus},
    search::SearchIndexService,
    timeline::{
        DecryptionFailureCause, EventContent, TimelineDiff, TimelineEventData, TimelineItemData,
    },
    timeline_manager::{TimelineManager, TimelineOpen},
};

use super::super::super::room_key_recipient_strategy;
use super::super::fixture::{MESSAGE, decryption_settings};

mod backup;

const CLIENT_ID: &str = "receive-policy-client";
const ROOM: &str = "!receive-timeline:example.org";
const EVENT: &str = "$receive-policy:example.org";

// Keep the temporary search database alive until all timeline/indexing tasks
// have stopped. Drop also removes it on a failed assertion.
struct SearchDirectory(PathBuf);

impl SearchDirectory {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("tungstn-receive-policy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).expect("create synthetic search directory");
        Self(path)
    }
}

impl Drop for SearchDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) struct ReceiveFixture {
    server: MatrixMockServer,
    alice: Client,
    bob: Client,
    ciphertext: Raw<AnySyncTimelineEvent>,
    key: Raw<AnyToDeviceEvent>,
    manager: TimelineManager,
    open: TimelineOpen,
    updates: broadcast::Receiver<AppEvent>,
    items: Vec<TimelineItemData>,
    _directory: SearchDirectory,
}

fn encryption_settings() -> EncryptionSettings {
    EncryptionSettings {
        auto_enable_cross_signing: false,
        auto_enable_backups: false,
        backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
    }
}

impl ReceiveFixture {
    pub(super) async fn new(requirement: TrustRequirement, signed_sender: bool) -> Self {
        // A dedicated server avoids shared fixture state between policy cases.
        let server = MatrixMockServer::from_server(MockServer::builder().start().await);
        server.mock_crypto_endpoints_preset().await;
        let alice_id = user_id!("@alice:example.org");
        let bob_id = user_id!("@bob:example.org");
        let alice = server
            .client_builder_for_crypto_end_to_end(alice_id, device_id!("ALICE"))
            .on_builder(|builder| {
                builder
                    .with_encryption_settings(encryption_settings())
                    .with_room_key_recipient_strategy(room_key_recipient_strategy())
            })
            .build()
            .await;
        let bob = server
            .client_builder_for_crypto_end_to_end(bob_id, device_id!("BOB"))
            .on_builder(|builder| {
                builder
                    .with_encryption_settings(encryption_settings())
                    .with_decryption_settings(decryption_settings(requirement))
            })
            .build()
            .await;
        if signed_sender {
            alice
                .encryption()
                .bootstrap_cross_signing(None)
                .await
                .expect("bootstrap synthetic sender identity");
        }
        bob.encryption()
            .bootstrap_cross_signing(None)
            .await
            .expect("bootstrap synthetic receiver identity");
        server.exchange_e2ee_identities(&alice, &bob).await;

        let room = room_id!("!receive-timeline:example.org");
        let events = EventFactory::new().room(room).sender(alice_id);
        server
            .mock_get_members()
            .ok(vec![
                events.member(alice_id).into_raw(),
                events.member(bob_id).into_raw(),
            ])
            .mount()
            .await;
        let room_state = JoinedRoomBuilder::new(room)
            .add_state_event(events.create(alice_id, RoomVersionId::V1))
            .add_state_event(events.room_encryption());
        let sender_room = server.sync_room(&alice, room_state.clone()).await;
        let receiver_room = server.sync_room(&bob, room_state).await;

        // Capture real SDK-generated Megolm ciphertext and the Olm key share.
        // Neither is manufactured by this fixture, and delivery is independent.
        let (sent, mock) = server
            .mock_room_send()
            .ok_with_capture(event_id!("$receive-policy:example.org"), alice_id);
        let (capture, key) = server.mock_capture_put_to_device(alice_id).await;
        let send_mock = mock.mock_once().mount_as_scoped().await;
        sender_room
            .send(RoomMessageEventContent::text_plain(MESSAGE))
            .await
            .expect("send synthetic encrypted message");
        let ciphertext = sent.await.expect("capture SDK ciphertext");
        let key = key.await.cast_unchecked();
        drop(send_mock);
        drop(capture);

        let directory = SearchDirectory::new();
        let bus = Arc::new(EventBus::new());
        let updates = bus.subscribe();
        let manager = TimelineManager::new(
            bus,
            Arc::new(
                SearchIndexService::open(directory.0.join("search.sqlite3"))
                    .expect("open synthetic search database"),
            ),
        );
        let open = Box::pin(manager.open_timeline(CLIENT_ID, receiver_room, bob_id.to_string()))
            .await
            .expect("open production timeline projection");
        let items = open.initial_items.clone();
        Self {
            server,
            alice,
            bob,
            ciphertext,
            key,
            manager,
            open,
            updates,
            items,
            _directory: directory,
        }
    }

    pub(super) async fn sync_message(&self, include_key: bool) {
        self.server
            .mock_sync()
            .ok_and_run(&self.bob, |builder| {
                builder.add_joined_room(
                    JoinedRoomBuilder::new(room_id!("!receive-timeline:example.org"))
                        .add_timeline_event(self.ciphertext.clone()),
                );
                if include_key {
                    builder
                        .add_to_device_event(self.key.deserialize_as().expect("SDK key envelope"));
                }
            })
            .await;
    }

    pub(super) async fn sync_key(&self) {
        self.server
            .mock_sync()
            .ok_and_run(&self.bob, |builder| {
                builder.add_to_device_event(self.key.deserialize_as().expect("SDK key envelope"));
            })
            .await;
    }

    pub(super) async fn sign_sender_and_refresh(&self) {
        self.alice
            .encryption()
            .bootstrap_cross_signing(None)
            .await
            .expect("sender publishes its owner signatures");
        let sender = self.alice.user_id().expect("sender user ID");
        self.bob.update_tracked_users_for_testing([sender]).await;
        self.server
            .mock_sync()
            .ok_and_run(&self.bob, |builder| {
                builder.add_change_device(sender);
            })
            .await;
    }

    pub(super) async fn assert_sender_is_not_manually_verified(&self) {
        let machine = self.bob.olm_machine_for_testing().await;
        let identity = machine
            .as_ref()
            .expect("receiver crypto machine")
            .get_identity(self.alice.user_id().expect("sender user ID"), None)
            .await
            .expect("sender identity lookup")
            .expect("published sender identity");
        assert!(!identity.is_verified());
    }

    pub(super) async fn verify_then_replace_sender_identity(&self) {
        let sender = self.alice.user_id().expect("sender user ID");
        self.bob
            .encryption()
            .request_user_identity(sender)
            .await
            .expect("query original sender identity")
            .expect("original sender identity")
            .verify()
            .await
            .expect("explicitly verify the synthetic sender");
        assert!(
            self.bob
                .encryption()
                .request_user_identity(sender)
                .await
                .expect("query verified identity")
                .expect("verified sender identity")
                .is_verified()
        );
        assert!(
            self.alice
                .encryption()
                .reset_cross_signing()
                .await
                .expect("replace synthetic sender identity")
                .is_none(),
            "synthetic server accepts reset without further authentication"
        );
        assert!(
            self.bob
                .encryption()
                .request_user_identity(sender)
                .await
                .expect("query replacement identity")
                .expect("replacement sender identity")
                .has_verification_violation()
        );
    }

    pub(super) async fn withdraw_sender_verification(&self) {
        let sender = self.alice.user_id().expect("sender user ID");
        let identity = self
            .bob
            .encryption()
            .request_user_identity(sender)
            .await
            .expect("query changed identity")
            .expect("changed sender identity");
        assert!(identity.has_verification_violation());
        identity
            .withdraw_verification()
            .await
            .expect("explicitly withdraw previous verification");
        assert!(
            !self
                .bob
                .encryption()
                .request_user_identity(sender)
                .await
                .expect("query resolved identity")
                .expect("resolved sender identity")
                .has_verification_violation()
        );
    }

    pub(super) async fn reopen(&mut self) {
        self.manager.close_timeline(CLIENT_ID, ROOM).await;
        // Old-generation diffs cannot be applied to the newly opened vector.
        while self.updates.try_recv().is_ok() {}
        let room = self
            .bob
            .get_room(room_id!("!receive-timeline:example.org"))
            .expect("receiver room");
        let open = Box::pin(self.manager.open_timeline(
            CLIENT_ID,
            room,
            self.bob.user_id().expect("receiver user ID").to_string(),
        ))
        .await
        .expect("reopen production timeline");
        assert!(open.generation > self.open.generation);
        self.items = open.initial_items.clone();
        let previous = std::mem::replace(&mut self.open, open);
        previous.subscription.shutdown().await;
    }

    pub(super) async fn import_history(&self) {
        let sender_machine = self.alice.olm_machine_for_testing().await;
        let keys = sender_machine
            .as_ref()
            .expect("sender crypto machine")
            .store()
            .export_room_keys(|session| session.room_id().as_str() == ROOM)
            .await
            .expect("export synthetic history");
        assert_eq!(keys.len(), 1);
        self.bob
            .olm_machine_for_testing()
            .await
            .as_ref()
            .expect("receiver crypto machine")
            .store()
            .import_exported_room_keys(keys, |_, _| {})
            .await
            .expect("import synthetic history without direct key delivery");
    }

    pub(super) async fn expect_plaintext(&mut self) -> TimelineEventData {
        self.wait_for_event(
            |content| matches!(content, EventContent::Text { body, .. } if body == MESSAGE),
        )
        .await
    }

    pub(super) async fn expect_encrypted(
        &mut self,
        expected: Option<DecryptionFailureCause>,
    ) -> TimelineEventData {
        self.wait_for_event(|content| {
            matches!(content, EventContent::Encrypted { cause, .. } if expected.is_none_or(|expected| *cause == expected))
        })
        .await
    }

    async fn wait_for_event(
        &mut self,
        expected: impl Fn(&EventContent) -> bool,
    ) -> TimelineEventData {
        timeout(Duration::from_secs(5), async {
            loop {
                let mut matches = self
                    .items
                    .iter()
                    .filter_map(TimelineItemData::as_event)
                    .filter(|event| event.remote_event_id.as_deref() == Some(EVENT));
                if let Some(event) = matches.next() {
                    assert!(matches.next().is_none(), "message must not be duplicated");
                    if expected(&event.content) {
                        return event.clone();
                    }
                }
                if let AppEvent::TimelineUpdate {
                    scope: tungstn_ipc_types::TimelineScope::Room,
                    generation,
                    client_id,
                    room_id,
                    diffs,
                } = self
                    .updates
                    .recv()
                    .await
                    .expect("live timeline event stream")
                {
                    assert_eq!(client_id, CLIENT_ID);
                    assert_eq!(room_id, ROOM);
                    assert_eq!(generation, self.open.generation);
                    for diff in diffs {
                        apply_diff(&mut self.items, diff);
                    }
                }
            }
        })
        .await
        .expect("expected receive state arrives through the subscribed production timeline")
    }

    pub(super) async fn finish(self) {
        self.open.subscription.shutdown().await;
        self.manager
            .shutdown_indexing()
            .await
            .expect("drain synthetic timeline indexing");
        for client in [&self.alice, &self.bob] {
            client
                .encryption()
                .wait_for_e2ee_initialization_tasks()
                .await;
            client.pause().await.expect("close test client stores");
        }
    }
}

fn apply_diff(items: &mut Vec<TimelineItemData>, diff: TimelineDiff) {
    match diff {
        TimelineDiff::Append { values } => items.extend(values),
        TimelineDiff::Clear => items.clear(),
        TimelineDiff::Insert { index, value } => items.insert(index, value),
        TimelineDiff::Set { index, value } => items[index] = value,
        TimelineDiff::Remove { index } => {
            items.remove(index);
        }
        TimelineDiff::PushBack { value } => items.push(value),
        TimelineDiff::PushFront { value } => items.insert(0, value),
        TimelineDiff::PopBack => {
            items.pop();
        }
        TimelineDiff::PopFront => {
            items.remove(0);
        }
        TimelineDiff::Truncate { length } => items.truncate(length),
        TimelineDiff::Reset { values } => *items = values,
    }
}

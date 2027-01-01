//! Multi-account client manager.
//!
//! Central coordinator for all logged-in Matrix client instances.
//! Mirrors the role of `ClientManager` from the Flutter app.

mod authenticated;
mod capabilities;
mod emoticons;
mod ignored_users;
mod lifecycle;
mod media;
mod profile;
mod registry;
mod rooms;
mod runtime;
mod soundboard;
mod soundboard_picker;
mod space_directory;
mod space_notifications;
mod space_rail;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use crate::error::Result;
use matrix_sdk::{
    Client as MatrixClient,
    ruma::{OwnedRoomId, RoomId, events::GlobalAccountDataEventType},
};
use parking_lot::RwLock;

use crate::auth::client_factory::{AuthenticationClientFactory, SdkAuthenticationClientFactory};
use crate::event_bus::EventBus;
use crate::search::SearchIndexService;
pub(crate) use authenticated::MatrixOpenIdToken;
pub use authenticated::{AuthenticatedClient, InvalidRoomId};
pub use capabilities::HomeserverCapabilitiesHandle;
pub(crate) use emoticons::{
    IMAGE_PACK_ROOMS_EVENT_TYPE, LEGACY_GLOBAL_EMOTE_ROOMS_EVENT_TYPE, USER_EMOTES_EVENT_TYPE,
};
use lifecycle::SessionTransitionLocks;
pub use media::{MediaFetchError, MediaHandle};
pub use profile::ProfileHandle;
pub(crate) use runtime::ClientRuntime;
pub use space_directory::{SpaceDirectoryHandle, SpaceOrderError};
pub use tungstn_ipc_types::{
    IgnoredUserEntry, IgnoredUsersState, MyProfile, ProfileFieldSupport,
    RoomVersionCapabilityEntry, RoomVersionStability, RoomVersionsCapability, UserProfile,
};

/// Opaque handle to a client instance, used across the FFI boundary.
pub type ClientId = String;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct Retirement {
    pub owner: String,
    pub store_id: Option<crate::auth::SessionStoreId>,
    pub generation: uuid::Uuid,
}

/// Manages multiple Matrix client sessions.
pub struct ClientManager {
    pub(crate) voice: RwLock<std::sync::Weak<crate::voip::manager::VoipManager>>,
    pub(crate) gif_search: RwLock<std::sync::Weak<crate::gif_search::GifSearchService>>,
    pub(crate) timelines: RwLock<std::sync::Weak<crate::timeline_manager::TimelineManager>>,
    pub(crate) require_desktop_receipt: bool,
    pub(crate) desktop_retirement_directory: Option<PathBuf>,
    pub(crate) revocations: RwLock<HashMap<String, Retirement>>,
    pub(crate) runtimes: RwLock<HashMap<ClientId, Arc<ClientRuntime>>>,
    pub(crate) session_transitions: SessionTransitionLocks,
    pub(crate) oauth_logins: crate::auth::oauth::OAuthLogins,
    pub(crate) qr_logins: crate::auth::qr::QrLogins,
    pub(crate) sso_logins: crate::auth::sso::SsoLoginAttempts,
    pub(crate) authentication_client_factory: Arc<dyn AuthenticationClientFactory>,
    pub(crate) data_dir: PathBuf,
    pub(crate) sessions_path: PathBuf,
    #[cfg(test)]
    pub(crate) fail_session_writes: std::sync::atomic::AtomicBool,
    /// Serializes credential-file read/modify/write across different accounts.
    pub(crate) session_persistence: parking_lot::Mutex<()>,
    /// Shared application event bus — used to push live events to the frontend.
    pub(crate) events: Arc<EventBus>,
    pub(crate) search: Arc<SearchIndexService>,
    pub(crate) emoji_healing: Option<Arc<crate::emoji_healing::EmojiHealingStore>>,
    pub(crate) preferences: Option<Arc<crate::config::PreferenceStore>>,
    pub(crate) gif_search_credentials: Option<Arc<crate::gif_search::GifSearchCredentialStore>>,
    pub(crate) soundboard_inflight: crate::soundboard_cache::SoundboardInFlightDownloads,
    pub(crate) in_flight_room_joins: rooms::InFlightRoomJoins,
}

/// Shared hidden personal soundboard vault-room registry for a [`ClientSession`].
///
/// Tracks both persisted vault rooms (from `com.tungstn.soundboard.personal_rooms`) and
/// locally-provisioned vault rooms pinned via [`PendingVaultRoomGuard`] until account data
/// persistence completes, notifying observers over a monotonic `watch` generation counter so
/// updates between initial snapshots and loop entry can never be lost.
pub(crate) struct HiddenVaultRooms {
    persisted: RwLock<HashSet<OwnedRoomId>>,
    pending: RwLock<HashMap<OwnedRoomId, usize>>,
    changed_tx: tokio::sync::watch::Sender<u64>,
}

impl Default for HiddenVaultRooms {
    fn default() -> Self {
        Self::new()
    }
}

impl HiddenVaultRooms {
    pub(crate) fn new() -> Self {
        let (changed_tx, _rx) = tokio::sync::watch::channel(0);
        Self {
            persisted: RwLock::new(HashSet::new()),
            pending: RwLock::new(HashMap::new()),
            changed_tx,
        }
    }

    fn bump_generation(&self) {
        self.changed_tx
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    pub(crate) fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changed_tx.subscribe()
    }

    pub(crate) fn contains(&self, room_id: &RoomId) -> bool {
        self.persisted.read().contains(room_id) || self.pending.read().contains_key(room_id)
    }

    pub(crate) fn snapshot(&self) -> HashSet<OwnedRoomId> {
        let persisted = self.persisted.read();
        let pending = self.pending.read();
        persisted.iter().chain(pending.keys()).cloned().collect()
    }

    pub(crate) fn add_persisted(&self, room_id: OwnedRoomId) -> bool {
        let inserted = self.persisted.write().insert(room_id);
        if inserted {
            self.bump_generation();
        }
        inserted
    }

    pub(crate) fn pin_pending(self: &Arc<Self>, room_id: OwnedRoomId) -> PendingVaultRoomGuard {
        let was_persisted = self.persisted.read().contains(&room_id);
        let newly_pending = {
            let mut pending = self.pending.write();
            let count = pending.entry(room_id.clone()).or_insert(0);
            *count += 1;
            *count == 1
        };
        if newly_pending && !was_persisted {
            self.bump_generation();
        }
        PendingVaultRoomGuard {
            hidden: Arc::clone(self),
            room_id,
        }
    }

    pub(crate) fn replace_persisted(
        &self,
        next: HashSet<OwnedRoomId>,
    ) -> (Vec<OwnedRoomId>, Vec<OwnedRoomId>) {
        let mut persisted = self.persisted.write();
        let pending = self.pending.read();

        let newly_hidden = next
            .difference(&*persisted)
            .filter(|id| !pending.contains_key(*id))
            .cloned()
            .collect::<Vec<_>>();
        let newly_unhidden = persisted
            .difference(&next)
            .filter(|id| !pending.contains_key(*id))
            .cloned()
            .collect::<Vec<_>>();

        if *persisted != next {
            *persisted = next;
        }
        drop(pending);
        drop(persisted);

        if !newly_hidden.is_empty() || !newly_unhidden.is_empty() {
            self.bump_generation();
        }
        (newly_hidden, newly_unhidden)
    }
}

/// RAII guard keeping a locally-created personal vault room hidden while
/// `com.tungstn.soundboard.personal_rooms` is being persisted on the homeserver.
pub(crate) struct PendingVaultRoomGuard {
    hidden: Arc<HiddenVaultRooms>,
    room_id: OwnedRoomId,
}

impl Drop for PendingVaultRoomGuard {
    fn drop(&mut self) {
        let removed_last = {
            let mut pending = self.hidden.pending.write();
            match pending.get_mut(&self.room_id) {
                Some(count) if *count > 1 => {
                    *count -= 1;
                    false
                }
                Some(_) => {
                    pending.remove(&self.room_id);
                    true
                }
                None => false,
            }
        };
        if removed_last && !self.hidden.persisted.read().contains(&self.room_id) {
            self.hidden.bump_generation();
        }
    }
}

/// A single authenticated Matrix client session.
pub struct ClientSession {
    pub id: ClientId,
    pub client: MatrixClient,
    /// Immutable storage identity of this exact SDK session generation.
    pub(crate) store_id: Option<crate::auth::SessionStoreId>,
    /// Private soundboard vault rooms hidden from chat room lists, search, badges, and notifications.
    pub(crate) hidden_vault_rooms: Arc<HiddenVaultRooms>,
    /// Dedicated shared soundboard pack rooms created during this process lifetime so immediate
    /// pre-`/sync` repeat shares can safely reuse them without trusting arbitrary untyped rooms.
    pub(crate) created_shared_soundboard_rooms: RwLock<HashSet<OwnedRoomId>>,
}

impl ClientSession {
    pub(crate) fn new(
        id: ClientId,
        client: MatrixClient,
        store_id: Option<crate::auth::SessionStoreId>,
    ) -> Self {
        Self {
            id,
            client,
            store_id,
            hidden_vault_rooms: Arc::new(HiddenVaultRooms::new()),
            created_shared_soundboard_rooms: RwLock::new(HashSet::new()),
        }
    }

    pub(crate) fn record_created_shared_soundboard_room(&self, room_id: OwnedRoomId) {
        self.created_shared_soundboard_rooms.write().insert(room_id);
    }

    pub(crate) fn is_created_shared_soundboard_room(&self, room_id: &RoomId) -> bool {
        self.created_shared_soundboard_rooms
            .read()
            .contains(room_id)
    }

    /// Subscribe to monotonic hidden-vault-room change generations (immune to lost wakeups).
    pub(crate) fn subscribe_hidden_vault_rooms(&self) -> tokio::sync::watch::Receiver<u64> {
        self.hidden_vault_rooms.subscribe()
    }

    /// Whether `room_id` is a private soundboard vault room hidden from chat surfaces.
    pub(crate) fn is_hidden_vault_room(&self, room_id: &RoomId) -> bool {
        self.hidden_vault_rooms.contains(room_id)
    }

    /// Snapshot of all currently hidden vault rooms (persisted + pending local creations).
    pub(crate) fn hidden_vault_room_ids(&self) -> HashSet<OwnedRoomId> {
        self.hidden_vault_rooms.snapshot()
    }

    /// Pin a newly-created local vault room as hidden until account data persistence finishes.
    pub(crate) fn pin_pending_vault_room(&self, room_id: OwnedRoomId) -> PendingVaultRoomGuard {
        self.hidden_vault_rooms.pin_pending(room_id)
    }

    /// Add one persisted hidden vault room immediately and notify observers.
    pub(crate) fn add_hidden_vault_room(&self, room_id: OwnedRoomId) -> bool {
        self.hidden_vault_rooms.add_persisted(room_id)
    }

    /// Replace the persisted hidden vault room set (preserving any pending pinned vault rooms)
    /// and return `(newly_hidden, newly_unhidden)`.
    pub(crate) fn replace_hidden_vault_rooms(
        &self,
        next: HashSet<OwnedRoomId>,
    ) -> (Vec<OwnedRoomId>, Vec<OwnedRoomId>) {
        self.hidden_vault_rooms.replace_persisted(next)
    }

    /// Hydrate hidden vault rooms from locally cached `com.tungstn.soundboard.personal_rooms`.
    pub(crate) async fn hydrate_hidden_vault_rooms(&self) {
        let event_type = GlobalAccountDataEventType::from(
            crate::soundboard::PERSONAL_SOUNDBOARD_ROOMS_EVENT_TYPE.to_owned(),
        );
        let Ok(Some(raw)) = self.client.account().account_data_raw(event_type).await else {
            return;
        };
        let Ok(value) = raw.deserialize_as::<serde_json::Value>() else {
            return;
        };
        let Some(map) = value.as_object() else {
            return;
        };
        let parsed = crate::soundboard::parse_personal_soundboard_rooms(map);
        let next = parsed
            .room_ids
            .into_iter()
            .filter_map(|id| OwnedRoomId::try_from(id).ok())
            .collect::<HashSet<_>>();
        let _ = self.replace_hidden_vault_rooms(next);
    }
}

pub use tungstn_ipc_types::{AccountEmoticonState, GlobalEmoticonPack};

impl ClientManager {
    /// Create a new client manager with the given data directory.
    pub fn new(
        data_dir: std::path::PathBuf,
        events: Arc<EventBus>,
        search: Arc<SearchIndexService>,
    ) -> Result<Self> {
        Self::new_with_authentication_client_factory(
            data_dir,
            events,
            search,
            Arc::new(SdkAuthenticationClientFactory),
        )
    }

    pub(crate) fn new_with_authentication_client_factory(
        data_dir: std::path::PathBuf,
        events: Arc<EventBus>,
        search: Arc<SearchIndexService>,
        authentication_client_factory: Arc<dyn AuthenticationClientFactory>,
    ) -> Result<Self> {
        std::fs::create_dir_all(&data_dir)?;
        let sessions_path = data_dir.join("sessions.json");
        let protected = crate::storage_protection::protects(&data_dir);
        let desktop_retirement_directory = std::env::var_os("TUNGSTN_DESKTOP_ACCOUNT_STORAGE")
            .map(PathBuf::from)
            .filter(|directory| protected && directory.is_absolute());
        Ok(Self {
            runtimes: RwLock::new(HashMap::new()),
            voice: RwLock::default(),
            gif_search: RwLock::default(),
            timelines: RwLock::default(),
            require_desktop_receipt: protected,
            desktop_retirement_directory,
            revocations: RwLock::new(HashMap::new()),
            session_transitions: SessionTransitionLocks::default(),
            oauth_logins: crate::auth::oauth::OAuthLogins::default(),
            qr_logins: crate::auth::qr::QrLogins::default(),
            sso_logins: crate::auth::sso::SsoLoginAttempts::default(),
            authentication_client_factory,
            data_dir,
            sessions_path,
            emoji_healing: None,
            preferences: None,
            gif_search_credentials: None,
            soundboard_inflight: crate::soundboard_cache::SoundboardInFlightDownloads::default(),
            in_flight_room_joins: rooms::InFlightRoomJoins::default(),
            #[cfg(test)]
            fail_session_writes: Default::default(),
            session_persistence: parking_lot::Mutex::new(()),
            events,
            search,
        })
    }
}

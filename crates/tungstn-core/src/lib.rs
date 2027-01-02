#![cfg_attr(
    all(test, target_os = "macos"),
    allow(
        linker_messages,
        reason = "macOS compact-unwind metadata exceeds 16 MiB in the Matrix SDK test binary; linker falls back to DWARF __eh_frame unwinding"
    )
)]

//! tungstn-core: Shared Rust backend for the Tungstn Matrix client.
//!
//! This crate contains all protocol logic, encryption, database, media handling,
//! and VoIP management. It is consumed by the Electron desktop app through the
//! `tungstn-node` stdio bridge (see `crates/tungstn-node`).
//!
//! # Architecture
//!
//! ```text
//! ┌─────────────────────────────────────────────────────┐
//! │  App (facade)                                       │
//! │  ├── ClientManager  (multi-account sessions)        │
//! │  ├── PreferenceStore (reactive config)              │
//! │  ├── MediaCache      (file cache with TTL)          │
//! │  ├── AppStore        (persistence coordinator)      │
//! │  └── EventBus        (cross-cutting event dispatch) │
//! │       ↕ broadcasts to all subscribers               │
//! └─────────────────────────────────────────────────────┘
//! ```
//!
//! Every subsystem communicates through the [`EventBus`], keeping
//! modules decoupled. Frontends subscribe to the bus for real-time
//! updates and invoke methods on the [`App`] facade.

pub mod auth;
pub mod background_budget;
pub mod client;
pub mod config;
pub mod desktop_bootstrap;
pub mod emoji_cache;
pub mod emoji_healing;
pub mod emoticons;
pub mod error;
pub mod event_bus;
pub mod gif_search;
pub mod matrix_ops;
pub mod media;
pub mod media_download;
pub mod media_range;
pub mod models;
pub(crate) mod net;
pub mod notifications;
pub mod presence;
pub mod private_storage;
pub mod push;
pub mod room;
pub mod search;
pub mod soundboard;
pub(crate) mod soundboard_audio_bounds;
pub mod soundboard_cache;
pub mod soundboard_defaults;
pub mod space;
pub mod space_warming;
mod storage_protection;
pub mod store;
pub mod subscription;
pub mod sync;
pub mod testing;
pub mod timeline;
pub mod timeline_manager;
pub mod typing;
pub mod url_preview;
pub mod verification;
pub mod voip;
pub mod worker_environment;

#[cfg(test)]
mod app_characterization_tests;

pub use subscription::Subscription;

use std::path::PathBuf;
use std::sync::Arc;

use crate::error::Result;

use crate::background_budget::{ForegroundPreemptionGate, HomeserverBackgroundBudget};
use crate::client::ClientManager;
use crate::config::PreferenceStore;
use crate::emoji_healing::EmojiHealingStore;
use crate::event_bus::EventBus;
use crate::gif_search::{GifSearchCredentialStore, GifSearchService};
use crate::media::MediaCache;
use crate::search::SearchIndexService;
use crate::store::AppStore;
use crate::timeline_manager::TimelineManager;
use crate::voip::manager::VoipManager;

/// Top-level application facade.
///
/// This is the single object the frontend holds a handle to.
/// All operations go through here, keeping the API surface minimal
/// and making the backend trivially testable in isolation.
pub struct App {
    clients: Arc<ClientManager>,
    preferences: Arc<PreferenceStore>,
    media_cache: Arc<MediaCache>,
    /// Persisted local diagnostics/trust state for emoji healing.
    emoji_healing: Arc<EmojiHealingStore>,
    store: Arc<AppStore>,
    events: Arc<EventBus>,
    /// Local FTS index for decrypted encrypted-room message search.
    search: Arc<SearchIndexService>,
    /// Shared foreground activity gate for preempting background work.
    foreground_gate: Arc<ForegroundPreemptionGate>,
    /// Shared priority-ordered per-origin homeserver background request budget.
    background_budget: Arc<HomeserverBackgroundBudget>,
    /// Live matrix-sdk-ui Timeline subscriptions for open rooms.
    timeline_mgr: Arc<TimelineManager>,
    /// VoIP session manager (room voice + direct calls).
    voip: Arc<VoipManager>,
    /// Scoped, SSRF-hardened Matrix OpenID GIF search client & in-memory Bearer cache.
    gif_search: Arc<GifSearchService>,
}

/// Concrete services assembled into an [`App`].
///
/// Callers that already own the application's services can pass this aggregate
/// to [`App::from_parts`] without reopening stores or starting lifecycle work.
///
/// # Invariants
///
/// Correlated services must use coherent storage roots and share event and
/// search handles where they consume those facilities. Preferences remain
/// application-owned. [`App::new`] is the canonical production constructor
/// that establishes those relationships.
pub struct AppServices {
    /// Multi-account Matrix client manager.
    pub clients: Arc<ClientManager>,
    /// Reactive application preference store.
    pub preferences: Arc<PreferenceStore>,
    /// Cached Matrix media store.
    pub media_cache: Arc<MediaCache>,
    /// Persisted local diagnostics/trust state for emoji healing.
    pub emoji_healing: Arc<EmojiHealingStore>,
    /// Encrypted, on-demand per-account GIF search API key store.
    pub gif_search_credentials: Arc<GifSearchCredentialStore>,
    /// Persistence coordinator for application-owned data.
    pub store: Arc<AppStore>,
    /// Cross-cutting application event bus.
    pub events: Arc<EventBus>,
    /// Local full-text index for decrypted encrypted-room messages.
    pub search: Arc<SearchIndexService>,
    /// Shared foreground activity gate for preempting background work.
    pub foreground_gate: Arc<ForegroundPreemptionGate>,
    /// Shared priority-ordered per-origin homeserver background request budget.
    pub background_budget: Arc<HomeserverBackgroundBudget>,
    /// Live matrix-sdk-ui timeline subscriptions for open rooms.
    pub timeline_mgr: Arc<TimelineManager>,
    /// VoIP session manager for room voice and direct calls.
    pub voip: Arc<VoipManager>,
}

impl AppServices {
    fn open(data_dir: PathBuf) -> Result<Self> {
        let store = Arc::new(AppStore::open(&data_dir)?);
        let preferences = PreferenceStore::open(&store.preferences_path())?;
        let media_cache = Arc::new(MediaCache::new(store.media_cache_dir())?);
        let emoji_healing = EmojiHealingStore::open(&store.emoji_healing_path())?;
        let gif_search_credentials = Arc::new(GifSearchCredentialStore::new(
            store.gif_search_credentials_path(),
        ));
        let events = Arc::new(EventBus::new());
        let foreground_gate = Arc::new(ForegroundPreemptionGate::new());
        let background_budget = Arc::new(HomeserverBackgroundBudget::new(foreground_gate.clone()));
        let search = Arc::new(SearchIndexService::open_with_budget(
            store.search_index_path(),
            background_budget.clone(),
        )?);
        let mut clients = ClientManager::new(data_dir, events.clone(), search.clone())?;
        clients.emoji_healing = Some(emoji_healing.clone());
        clients.preferences = Some(preferences.clone());
        clients.gif_search_credentials = Some(gif_search_credentials.clone());
        let clients = Arc::new(clients);
        let timeline_mgr = Arc::new(TimelineManager::new_with_foreground_gate(
            events.clone(),
            search.clone(),
            foreground_gate.clone(),
        ));

        let voip = VoipManager::new(events.clone());

        Ok(Self {
            clients,
            preferences,
            media_cache,
            emoji_healing,
            gif_search_credentials,
            store,
            events,
            search,
            foreground_gate,
            background_budget,
            timeline_mgr,
            voip,
        })
    }
}

impl App {
    /// Open the desktop profile with its OS-protected master key. All SDK
    /// pools and search connections are initialized after the SQLCipher hook.
    pub fn open_protected(
        data_dir: PathBuf,
        key: zeroize::Zeroizing<[u8; 32]>,
    ) -> Result<Arc<Self>> {
        storage_protection::initialize(&data_dir, key)?;
        let app = Self::new(data_dir)?;
        app.clients.cleanup_stale_session_temp_file()?;
        app.clients.retry_pending_cleanup()?;
        Ok(app)
    }

    /// Bootstrap the application with the given data directory.
    pub fn new(data_dir: PathBuf) -> Result<Arc<Self>> {
        init_logging();

        Ok(Self::from_parts(AppServices::open(data_dir)?))
    }

    /// Assemble the application from already constructed concrete services.
    ///
    /// This only establishes ownership of the supplied services. It does not
    /// initialize tracing, open stores, restore sessions, or start background
    /// lifecycle work.
    pub fn from_parts(services: AppServices) -> Arc<Self> {
        let AppServices {
            clients,
            preferences,
            media_cache,
            emoji_healing,
            gif_search_credentials,
            store,
            events,
            search,
            foreground_gate,
            background_budget,
            timeline_mgr,
            voip,
        } = services;
        *clients.voice.write() = Arc::downgrade(&voip);
        *clients.timelines.write() = Arc::downgrade(&timeline_mgr);
        let gif_search = Arc::new(GifSearchService::new(gif_search_credentials));
        *clients.gif_search.write() = Arc::downgrade(&gif_search);
        preferences.attach_gif_search(&gif_search);

        Arc::new(Self {
            clients,
            preferences,
            media_cache,
            emoji_healing,
            store,
            events,
            search,
            foreground_gate,
            background_budget,
            timeline_mgr,
            voip,
            gif_search,
        })
    }

    /// Borrow the multi-account client capability.
    pub fn clients(&self) -> &Arc<ClientManager> {
        &self.clients
    }

    /// Borrow the reactive preference capability.
    pub fn preferences(&self) -> &Arc<PreferenceStore> {
        &self.preferences
    }

    /// Borrow the cached Matrix media capability.
    pub fn media_cache(&self) -> &Arc<MediaCache> {
        &self.media_cache
    }

    /// Borrow the persisted emoji-healing capability.
    pub fn emoji_healing(&self) -> &Arc<EmojiHealingStore> {
        &self.emoji_healing
    }

    /// Borrow the application persistence capability.
    pub fn store(&self) -> &Arc<AppStore> {
        &self.store
    }

    /// Borrow the cross-cutting event capability.
    pub fn events(&self) -> &Arc<EventBus> {
        &self.events
    }

    /// Borrow the local encrypted-message search capability.
    pub fn search(&self) -> &Arc<SearchIndexService> {
        &self.search
    }

    /// Borrow the shared foreground preemption gate.
    pub fn foreground_gate(&self) -> &Arc<ForegroundPreemptionGate> {
        &self.foreground_gate
    }

    /// Borrow the shared priority-ordered per-origin homeserver background budget.
    pub fn background_budget(&self) -> &Arc<HomeserverBackgroundBudget> {
        &self.background_budget
    }

    /// Borrow the live timeline orchestration capability.
    pub fn timelines(&self) -> &Arc<TimelineManager> {
        &self.timeline_mgr
    }

    /// Borrow the room-voice and direct-call capability.
    pub fn voip(&self) -> &Arc<VoipManager> {
        &self.voip
    }

    /// Borrow the Matrix-authenticated GIF search capability.
    pub fn gif_search(&self) -> &Arc<GifSearchService> {
        &self.gif_search
    }

    /// Bootstrap with the platform-default data directory.
    #[expect(
        clippy::should_implement_trait,
        reason = "fallible platform-directory discovery cannot implement Default"
    )]
    pub fn default() -> Result<Arc<Self>> {
        Self::new(default_data_dir()?)
    }
}

/// Initialize the core logging infrastructure.
pub fn init_logging() {
    use std::sync::Once;
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .try_init();
    });
}

/// Returns the default data directory for the application.
pub fn default_data_dir() -> Result<PathBuf> {
    let dirs = directories::ProjectDirs::from("", "", "Tungstn")
        .ok_or_else(|| anyhow::anyhow!("Could not determine data directory"))?;
    Ok(dirs.data_dir().to_path_buf())
}
pub use tungstn_image_upload as image_upload;

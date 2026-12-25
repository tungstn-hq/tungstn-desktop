//! Configuration and user preferences.
//!
//! Provides a typed, reactive preference store backed by a JSON file.
//! Preferences emit change events so frontends can subscribe to updates.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use parking_lot::{Mutex, RwLock};
use tokio::sync::broadcast;

pub use tungstn_ipc_types::PreferenceValue;

use crate::error::Result;

/// Well-known preference keys with type safety.
/// Add new preferences here — the store accepts arbitrary keys,
/// but these provide compile-time documentation.
pub mod keys {
    // ── UI / Theme ──
    pub const THEME: &str = "ui.theme";
    pub const FOLLOW_SYSTEM_THEME: &str = "ui.follow_system_theme";
    pub const THEME_PRESET: &str = "ui.theme_preset";
    pub const USE_SYSTEM_COLORS: &str = "ui.use_system_colors";
    pub const THEME_CUSTOM_COLORS: &str = "ui.theme_custom_colors";
    pub const SHOW_MEMBER_CARD_BACKGROUNDS: &str = "ui.show_member_card_backgrounds";
    pub const TEXT_SCALE: &str = "ui.text_scale";
    pub const APP_SCALE: &str = "ui.app_scale";

    // ── Media ──
    pub const SHOW_ROOM_AVATARS: &str = "media.show_room_avatars";
    pub const PREVIEW_MEDIA_PRIVATE: &str = "media.preview_in_private";
    pub const PREVIEW_MEDIA_PUBLIC: &str = "media.preview_in_public";
    pub const GIF_SEARCH_AUTH_MODE: &str = "media.gif_search_auth_mode";
    pub const GIF_SEARCH_MATRIX_AUTH: &str = "media.gif_search_matrix_auth";
    pub const GIF_SEARCH_URL: &str = "media.gif_search_url";

    // ── Notifications ──
    pub const SILENCE_NOTIFICATIONS: &str = "notifications.silence";
    pub const SHOW_MEDIA_IN_NOTIFICATIONS: &str = "notifications.show_media";
    pub const DESKTOP_NOTIFICATIONS_ENABLED: &str = "notifications.desktop_enabled";
    pub const NOTIFICATION_LEVEL: &str = "notifications.level";
    pub const NOTIFICATION_AUDIO_ENABLED: &str = "notifications.audio_enabled";
    pub const NOTIFICATION_AUDIO_ONLY_WHEN_UNFOCUSED: &str =
        "notifications.audio_only_when_unfocused";
    pub const NOTIFICATION_AUDIO_VOLUME: &str = "notifications.audio_volume";
    pub const NOTIFICATION_SOUND_MESSAGE: &str = "notifications.sound.message";
    pub const NOTIFICATION_SOUND_MENTION: &str = "notifications.sound.mention";
    pub const NOTIFICATION_SOUND_CALL_INCOMING: &str = "notifications.sound.call_incoming";
    pub const NOTIFICATION_SOUND_CALL_OUTGOING: &str = "notifications.sound.call_outgoing";
    pub const NOTIFICATION_AUDIO_SUPPRESSED_BY_PRESENCE: &str =
        "notifications.audio_suppressed_by_presence";
    pub const NOTIFICATION_DELIVERED_LEDGER: &str = "notifications.delivered_ledger";

    // ── VoIP ──
    pub const VOIP_NOISE_GATE: &str = "voip.noise_gate";
    pub const VOIP_NOISE_GATE_THRESHOLD: &str = "voip.noise_gate_threshold";
    pub const VOIP_BITRATE: &str = "voip.bitrate";
    pub const VOIP_FRAMERATE: &str = "voip.framerate";
    pub const VOIP_CODEC: &str = "voip.codec";
    pub const VOIP_RESOLUTION: &str = "voip.resolution";

    // ── Emoji ──
    /// When `true`, opted-in clients eagerly download and cache all emoji
    /// for joined rooms so they survive server media expiry.
    pub const EMOJI_EAGER_CACHE: &str = "emoji.eager_cache";
    /// When `true`, opted-in clients may use verified local emoji cache entries
    /// to answer repair requests by uploading and publishing fresh repair sidecars.
    pub const EMOJI_REPAIR_PARTICIPATION: &str = "emoji.repair_participation";

    // ── Developer ──
    pub const DEVELOPER_MODE: &str = "dev.enabled";
}

/// Emitted when a preference changes.
#[derive(Debug, Clone)]
pub struct PreferenceChanged {
    pub key: String,
    pub value: PreferenceValue,
}

/// Reactive preference store.
pub struct PreferenceStore {
    values: RwLock<HashMap<String, PreferenceValue>>,
    change_tx: broadcast::Sender<PreferenceChanged>,
    gif_search_observers: RwLock<Vec<Weak<crate::gif_search::GifSearchService>>>,
    path: PathBuf,
    save_lock: Mutex<()>,
}

impl PreferenceStore {
    /// Load preferences from the given file, starting empty if it does not exist.
    pub fn open(path: &Path) -> Result<Arc<Self>> {
        let (change_tx, _) = broadcast::channel(64);
        let store = Arc::new(Self {
            values: RwLock::new(HashMap::new()),
            change_tx,
            gif_search_observers: RwLock::new(Vec::new()),
            path: path.to_path_buf(),
            save_lock: Mutex::new(()),
        });
        store.load_from_disk()?;
        Ok(store)
    }

    pub(crate) fn attach_gif_search(&self, service: &Arc<crate::gif_search::GifSearchService>) {
        let mut observers = self.gif_search_observers.write();
        observers.retain(|entry| entry.strong_count() > 0);
        if !observers.iter().any(|entry| {
            entry
                .upgrade()
                .is_some_and(|existing| Arc::ptr_eq(&existing, service))
        }) {
            observers.push(Arc::downgrade(service));
        }
    }

    pub fn get(&self, key: &str) -> PreferenceValue {
        self.values
            .read()
            .get(key)
            .cloned()
            .unwrap_or(PreferenceValue::Null)
    }

    pub fn get_bool(&self, key: &str) -> Option<bool> {
        match self.get(key) {
            PreferenceValue::Bool(v) => Some(v),
            _ => None,
        }
    }

    pub fn get_string(&self, key: &str) -> Option<String> {
        match self.get(key) {
            PreferenceValue::String(v) => Some(v),
            _ => None,
        }
    }

    pub fn get_float(&self, key: &str) -> Option<f64> {
        match self.get(key) {
            PreferenceValue::Float(v) => Some(v),
            _ => None,
        }
    }

    /// Update the value and notify subscribers, then attempt to save it before returning.
    pub fn set(&self, key: &str, value: PreferenceValue) {
        self.values.write().insert(key.to_string(), value.clone());
        let gif_search_observers: Vec<_> = self
            .gif_search_observers
            .read()
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        for observer in gif_search_observers {
            observer.invalidate_for_preference_key(key);
        }
        let _ = self.change_tx.send(PreferenceChanged {
            key: key.to_string(),
            value,
        });
        if let Err(e) = self.save_to_disk() {
            tracing::warn!("Failed to persist preference: {}", e);
        }
    }

    /// Remove all account-scoped preferences (`accounts.{client_id}.*`) from memory and disk.
    ///
    /// Invalidates any attached GIF search caches for `client_id` and persists the updated
    /// preference map atomically. Propagates persistence failures and restores in-memory keys
    /// on I/O failure so account retirement cleanup retries cleanly.
    pub fn forget_account(&self, client_id: &str) -> Result<()> {
        let prefix = format!("accounts.{client_id}.");
        let removed: Vec<(String, PreferenceValue)> = {
            let mut values = self.values.write();
            values
                .extract_if(|key, _| key.starts_with(&prefix))
                .collect()
        };

        let gif_search_observers: Vec<_> = self
            .gif_search_observers
            .read()
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        for observer in gif_search_observers {
            observer.clear_client(client_id);
        }

        if !removed.is_empty() {
            if let Err(err) = self.save_to_disk() {
                let mut values = self.values.write();
                for (key, value) in removed {
                    values.entry(key).or_insert(value);
                }
                return Err(err);
            }
            for (key, _) in removed {
                let _ = self.change_tx.send(PreferenceChanged {
                    key,
                    value: PreferenceValue::Null,
                });
            }
        }
        Ok(())
    }

    /// Subscribe to preference changes.
    pub fn subscribe(&self) -> broadcast::Receiver<PreferenceChanged> {
        self.change_tx.subscribe()
    }

    fn load_from_disk(&self) -> Result<()> {
        if !self.path.exists() {
            return Ok(());
        }
        let data = std::fs::read_to_string(&self.path)?;
        let map: HashMap<String, PreferenceValue> = serde_json::from_str(&data)?;
        *self.values.write() = map;
        Ok(())
    }

    fn save_to_disk(&self) -> Result<()> {
        // Serialize snapshot creation and replacement together to preserve their order on disk.
        let _save_guard = self.save_lock.lock();
        let data = serde_json::to_string_pretty(&*self.values.read())?;
        crate::private_storage::atomic_write(&self.path, data.as_bytes())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Barrier;
    use std::thread;

    use super::{PreferenceStore, PreferenceValue};
    use crate::error::Result;

    #[test]
    fn concurrent_updates_survive_reopening() -> Result<()> {
        const WRITERS: usize = 8;
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("preferences.json");
        let store = PreferenceStore::open(&path)?;
        let keys: Vec<_> = (0..WRITERS).map(|i| format!("writer-{i}")).collect();
        let start = Barrier::new(WRITERS);

        for round in 1..=8 {
            let value = PreferenceValue::Float(f64::from(round));
            thread::scope(|scope| {
                for key in &keys {
                    scope.spawn(|| {
                        start.wait();
                        store.set(key, value.clone());
                    });
                }
            });
            let reopened = PreferenceStore::open(&path)?;
            for key in &keys {
                assert_eq!(reopened.get(key), value, "{key}, round {round}");
            }
        }
        Ok(())
    }

    #[test]
    fn forget_account_removes_only_target_account_keys_from_memory_and_disk() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("preferences.json");
        let store = PreferenceStore::open(&path)?;

        let alice = "@alice:example.org";
        let bob = "@bob:example.org";
        let alice_sound_key =
            format!("accounts.{alice}.rooms.!secret:example.org.notifications.sound.message");
        let alice_gif_key = format!("accounts.{alice}.media.gif_search_url");
        let bob_privacy_key = format!("accounts.{bob}.privacy.mark_read");
        let alice_prefix_key = "accounts.alice.privacy.mark_read";
        let alice2_prefix_key = "accounts.alice2.privacy.mark_read";

        store.set(
            &alice_sound_key,
            PreferenceValue::String("custom:550e8400-e29b-41d4-a716-446655440000.ogg".to_owned()),
        );
        store.set(
            &alice_gif_key,
            PreferenceValue::String("https://gifs.example.org".to_owned()),
        );
        store.set(&bob_privacy_key, PreferenceValue::Bool(true));
        store.set(alice_prefix_key, PreferenceValue::Bool(true));
        store.set(alice2_prefix_key, PreferenceValue::Bool(true));
        store.set(
            super::keys::THEME,
            PreferenceValue::String("dark".to_owned()),
        );

        let mut rx = store.subscribe();
        store.forget_account(alice)?;

        assert_eq!(store.get(&alice_sound_key), PreferenceValue::Null);
        assert_eq!(store.get(&alice_gif_key), PreferenceValue::Null);
        assert_eq!(store.get(&bob_privacy_key), PreferenceValue::Bool(true));
        assert_eq!(
            store.get(super::keys::THEME),
            PreferenceValue::String("dark".to_owned())
        );

        let mut cleared_events = Vec::new();
        while let Ok(changed) = rx.try_recv() {
            assert_eq!(changed.value, PreferenceValue::Null);
            cleared_events.push(changed.key);
        }
        cleared_events.sort();
        assert_eq!(cleared_events, vec![alice_gif_key, alice_sound_key.clone()]);

        // Verify disk contents contain zero traces of retired account or its room ID.
        let disk_contents = std::fs::read_to_string(&path)?;
        assert!(!disk_contents.contains(alice));
        assert!(!disk_contents.contains("!secret:example.org"));
        assert!(disk_contents.contains(bob));
        assert!(disk_contents.contains(super::keys::THEME));

        // Prefix boundary check: forgetting "alice" must NOT touch "alice2".
        store.forget_account("alice")?;
        assert_eq!(store.get(alice_prefix_key), PreferenceValue::Null);
        assert_eq!(store.get(alice2_prefix_key), PreferenceValue::Bool(true));

        let reopened = PreferenceStore::open(&path)?;
        assert_eq!(reopened.get(&alice_sound_key), PreferenceValue::Null);
        assert_eq!(reopened.get(alice_prefix_key), PreferenceValue::Null);
        assert_eq!(reopened.get(alice2_prefix_key), PreferenceValue::Bool(true));
        assert_eq!(reopened.get(&bob_privacy_key), PreferenceValue::Bool(true));
        assert_eq!(
            reopened.get(super::keys::THEME),
            PreferenceValue::String("dark".to_owned())
        );
        Ok(())
    }
}

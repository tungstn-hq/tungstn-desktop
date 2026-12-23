use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::Result;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EmojiHealingRecord {
    pub last_fetch_failed_at: Option<i64>,
    pub last_validated_at: Option<i64>,
    pub last_request_opened_at: Option<i64>,
    pub last_request_claimed_at: Option<i64>,
    pub last_repair_published_at: Option<i64>,
    pub last_validated_url: Option<String>,
    pub bad_candidate_urls: Vec<String>,
    pub bad_publishers: Vec<String>,
}

pub struct EmojiHealingStore {
    path: PathBuf,
    values: RwLock<HashMap<String, EmojiHealingRecord>>,
    save_lock: Mutex<()>,
}

impl EmojiHealingStore {
    pub fn open(path: &Path) -> Result<Arc<Self>> {
        let store = Arc::new(Self {
            path: path.to_path_buf(),
            values: RwLock::new(HashMap::new()),
            save_lock: Mutex::new(()),
        });
        store.load_from_disk()?;
        Ok(store)
    }

    pub(crate) fn stored_account_ids(&self) -> Vec<String> {
        self.values
            .read()
            .keys()
            .filter_map(|key| key.split_once('\0').map(|(id, _)| id.to_owned()))
            .collect()
    }

    pub(crate) fn forget_account(&self, client_id: &str) -> Result<()> {
        let prefix = format!("{client_id}\0");
        self.values
            .write()
            .retain(|key, _| !key.starts_with(&prefix));
        self.save_to_disk()
    }

    pub fn get(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
    ) -> Option<EmojiHealingRecord> {
        self.values
            .read()
            .get(&record_key(client_id, room_id, emoji_id))
            .cloned()
    }

    pub fn note_fetch_failure(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
        url: Option<String>,
    ) -> Result<()> {
        self.mutate(client_id, room_id, emoji_id, |entry| {
            let now = now_ms();
            entry.last_fetch_failed_at = Some(now);
            if let Some(url) = url
                && !entry
                    .bad_candidate_urls
                    .iter()
                    .any(|existing| existing == &url)
            {
                entry.bad_candidate_urls.push(url);
            }
        })
    }

    pub fn note_validated(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
        url: Option<String>,
    ) -> Result<()> {
        self.mutate(client_id, room_id, emoji_id, |entry| {
            let now = now_ms();
            entry.last_fetch_failed_at = None;
            entry.last_validated_at = Some(now);
            entry.last_validated_url = url.clone();
            if let Some(url) = url {
                entry.bad_candidate_urls.retain(|existing| existing != &url);
            }
        })
    }

    pub fn note_request_opened(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
    ) -> Result<()> {
        self.mutate(client_id, room_id, emoji_id, |entry| {
            entry.last_request_opened_at = Some(now_ms());
        })
    }

    pub fn note_request_claimed(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
    ) -> Result<()> {
        self.mutate(client_id, room_id, emoji_id, |entry| {
            entry.last_request_claimed_at = Some(now_ms());
        })
    }

    pub fn note_repair_published(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
        publisher: Option<String>,
    ) -> Result<()> {
        self.mutate(client_id, room_id, emoji_id, |entry| {
            entry.last_repair_published_at = Some(now_ms());
            entry.last_fetch_failed_at = None;
            if let Some(publisher) = publisher
                && entry
                    .bad_publishers
                    .iter()
                    .any(|existing| existing == &publisher)
            {
                entry
                    .bad_publishers
                    .retain(|existing| existing != &publisher);
            }
        })
    }

    pub fn note_repair_error(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
        publisher: Option<String>,
    ) -> Result<()> {
        self.mutate(client_id, room_id, emoji_id, |entry| {
            if let Some(publisher) = publisher
                && !entry
                    .bad_publishers
                    .iter()
                    .any(|existing| existing == &publisher)
            {
                entry.bad_publishers.push(publisher);
            }
        })
    }

    fn mutate(
        &self,
        client_id: &str,
        room_id: &str,
        emoji_id: &str,
        f: impl FnOnce(&mut EmojiHealingRecord),
    ) -> Result<()> {
        let key = record_key(client_id, room_id, emoji_id);
        let mut values = self.values.write();
        let entry = values.entry(key).or_default();
        f(entry);
        drop(values);
        self.save_to_disk()
    }

    fn load_from_disk(&self) -> Result<()> {
        if !self.path.exists() {
            return Ok(());
        }
        let data = std::fs::read_to_string(&self.path)?;
        let map: HashMap<String, EmojiHealingRecord> = serde_json::from_str(&data)?;
        *self.values.write() = map;
        Ok(())
    }

    fn save_to_disk(&self) -> Result<()> {
        let _save_guard = self.save_lock.lock();
        let data = serde_json::to_string_pretty(&*self.values.read())?;
        crate::private_storage::atomic_write(&self.path, data.as_bytes())?;
        Ok(())
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn record_key(client_id: &str, room_id: &str, emoji_id: &str) -> String {
    format!("{client_id}\u{0}{room_id}\u{0}{emoji_id}")
}

#[cfg(test)]
mod tests {
    use super::EmojiHealingStore;

    fn test_path(suffix: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("tungstn-emoji-healing-{suffix}.json"))
    }

    #[test]
    fn persists_and_restores_healing_record() {
        let path = test_path("persist");
        let store = EmojiHealingStore::open(&path).expect("open store");
        store
            .note_fetch_failure(
                "alice",
                "!room:example.org",
                "te_1",
                Some("mxc://example.org/a".to_string()),
            )
            .expect("note failure");

        let reopened = EmojiHealingStore::open(&path).expect("reopen store");
        let record = reopened
            .get("alice", "!room:example.org", "te_1")
            .expect("record present");
        assert!(record.last_fetch_failed_at.is_some());
        assert_eq!(
            record.bad_candidate_urls,
            vec!["mxc://example.org/a".to_string()]
        );

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn validated_url_clears_bad_candidate_history() {
        let path = test_path("validated");
        let store = EmojiHealingStore::open(&path).expect("open store");
        store
            .note_fetch_failure(
                "alice",
                "!room:example.org",
                "te_1",
                Some("mxc://example.org/a".to_string()),
            )
            .expect("note failure");
        store
            .note_validated(
                "alice",
                "!room:example.org",
                "te_1",
                Some("mxc://example.org/a".to_string()),
            )
            .expect("note validated");

        let record = store
            .get("alice", "!room:example.org", "te_1")
            .expect("record present");
        assert!(record.bad_candidate_urls.is_empty());
        assert_eq!(
            record.last_validated_url.as_deref(),
            Some("mxc://example.org/a")
        );

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn successful_publish_clears_bad_publisher() {
        let path = test_path("publisher");
        let store = EmojiHealingStore::open(&path).expect("open store");
        store
            .note_repair_error(
                "alice",
                "!room:example.org",
                "te_1",
                Some("@alice:example.org".to_string()),
            )
            .expect("note error");
        store
            .note_repair_published(
                "alice",
                "!room:example.org",
                "te_1",
                Some("@alice:example.org".to_string()),
            )
            .expect("note publish");

        let record = store
            .get("alice", "!room:example.org", "te_1")
            .expect("record present");
        assert!(record.bad_publishers.is_empty());

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn concurrent_validations_do_not_race_on_temp_file() {
        let path = test_path(&format!("concurrent-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(path.with_extension("tmp"));

        let store = EmojiHealingStore::open(&path).expect("open store");
        let mut threads = Vec::new();

        for thread_index in 0..16 {
            let store = store.clone();
            threads.push(std::thread::spawn(move || {
                for emoji_index in 0..16 {
                    let emoji_id = format!("te_{thread_index}_{emoji_index}");
                    let url = format!("mxc://example.org/{thread_index}/{emoji_index}");
                    store
                        .note_validated("alice", "!room:example.org", &emoji_id, Some(url))
                        .expect("note validated");
                }
            }));
        }

        for thread in threads {
            thread.join().expect("validation thread should finish");
        }

        let reopened = EmojiHealingStore::open(&path).expect("reopen store");
        assert_eq!(reopened.values.read().len(), 16 * 16);

        let _ = std::fs::remove_file(path);
    }
}

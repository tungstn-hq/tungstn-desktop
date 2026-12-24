//! Persistent storage abstraction.
//!
//! Provides a unified store interface that the rest of the core
//! uses for any persistence needs beyond what matrix-sdk manages internally.

use std::path::{Path, PathBuf};

use crate::error::Result;

/// Central storage coordinator. Creates and manages sub-stores
/// for each client session and shared app data.
pub struct AppStore {
    root: PathBuf,
}

impl AppStore {
    pub fn open(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir)?;
        Ok(Self {
            root: data_dir.to_path_buf(),
        })
    }

    /// Root data directory.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Per-client subdirectory for matrix-sdk's SQLite store.
    pub fn client_db_dir(&self, client_id: &str) -> PathBuf {
        self.root.join("clients").join(client_id)
    }

    /// Shared media cache directory.
    pub fn media_cache_dir(&self) -> PathBuf {
        self.root.join("cache").join("media")
    }

    /// Preferences file path.
    pub fn preferences_path(&self) -> PathBuf {
        self.root.join("preferences.json")
    }

    /// Custom themes directory.
    pub fn themes_dir(&self) -> PathBuf {
        self.root.join("themes")
    }

    /// Logs directory.
    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }

    /// Persisted local emoji healing/trust state.
    pub fn emoji_healing_path(&self) -> PathBuf {
        self.root.join("emoji-healing.json")
    }

    /// SQLite FTS index for local message search.
    pub fn search_index_path(&self) -> PathBuf {
        self.root.join("search").join("search-index.sqlite3")
    }

    /// Persisted sessions file (JSON array of StoredSession).
    pub fn sessions_path(&self) -> PathBuf {
        self.root.join("sessions.json")
    }

    /// Persisted AEAD-encrypted GIF search API keys.
    pub fn gif_search_credentials_path(&self) -> PathBuf {
        self.root.join("gif-search-credentials.enc")
    }
}

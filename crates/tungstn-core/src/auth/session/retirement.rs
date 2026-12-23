//! A receipt for one retirement generation gates re-adoption in the desktop.
use crate::{
    auth::{SessionStoreId, session_store_path},
    client::{ClientManager, Retirement},
    error::{CoreError, Result},
};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

#[derive(serde::Serialize, serde::Deserialize)]
struct DesktopRuntime {
    generation: uuid::Uuid,
    directory: Option<PathBuf>,
}

impl ClientManager {
    pub(in crate::auth) fn publish_runtime_generation(
        &self,
        owner: &str,
        generation: uuid::Uuid,
    ) -> Result<()> {
        let hash = Sha256::digest(owner.as_bytes());
        crate::private_storage::atomic_write(
            &self.data_dir.join(format!(".account-runtime-{hash:x}")),
            &serde_json::to_vec(&DesktopRuntime {
                generation,
                directory: self.desktop_retirement_directory.clone(),
            })?,
        )?;
        Ok(())
    }

    // Only read the named profile's fixed, private recovery file. Never
    // modify another Electron profile. Its generation must match the runtime
    // that published the location before credentials were committed.
    pub(super) fn desktop_retirement(&self, hash: &str) -> Result<Option<Retirement>> {
        let runtime =
            match fs::read_to_string(self.data_dir.join(format!(".account-runtime-{hash}"))) {
                Ok(value) => value,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e.into()),
            };
        if uuid::Uuid::parse_str(&runtime).is_ok() {
            return Ok(None); // Older witness contained only the runtime UUID.
        }
        let runtime: DesktopRuntime = serde_json::from_str(&runtime)?;
        let Some(directory) = runtime.directory else {
            return Ok(None);
        };
        if !directory.is_absolute()
            || directory.file_name() != Some(std::ffi::OsStr::new("account-storage"))
            || directory
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err(CoreError::msg("Invalid desktop recovery directory"));
        }
        match fs::read_to_string(self.data_dir.join(format!(".last-retirement-{hash}"))) {
            Ok(last) if last == runtime.generation.to_string() => return Ok(None),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let path = directory.join(format!(".pending-hard-{hash}"));
        let metadata = match fs::symlink_metadata(&path) {
            Ok(value) => value,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if !metadata.is_file() || metadata.len() > 16 * 1024 {
            return Err(CoreError::msg("Invalid desktop recovery file"));
        }
        let record: Retirement = serde_json::from_slice(&fs::read(path)?)?;
        if record.generation != runtime.generation {
            return Ok(None);
        }
        if format!("{:x}", Sha256::digest(record.owner.as_bytes())) != hash {
            return Err(CoreError::msg("Invalid desktop recovery owner"));
        }
        session_store_path(&self.data_dir, &record.owner, record.store_id.as_ref())?;
        Ok(Some(record))
    }

    pub(super) fn retirement_path(&self, owner: &str) -> PathBuf {
        self.data_dir.join(format!(
            ".retirement-{:x}",
            Sha256::digest(owner.as_bytes())
        ))
    }

    pub(super) fn retirement(&self, owner: &str) -> Result<Option<Retirement>> {
        if let Some(record) = self.revocations.read().get(owner) {
            return Ok(Some(record.clone()));
        }
        if let Some(record) =
            self.desktop_retirement(&format!("{:x}", Sha256::digest(owner.as_bytes())))?
        {
            return Ok(Some(record));
        }
        let path = self.retirement_path(owner);
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let record: Retirement = serde_json::from_slice(&bytes)?;
        if record.owner != owner {
            return Err(CoreError::msg("Invalid account retirement owner"));
        }
        session_store_path(&self.data_dir, owner, record.store_id.as_ref())?;
        Ok(Some(record))
    }

    // Capture the runtime-owned locator before dropping the genuine runtime.
    // The in-memory barrier continues to apply if all disk writes fail.
    pub(super) fn record_retirement(
        &self,
        owner: &str,
        store_id: Option<&SessionStoreId>,
        generation: uuid::Uuid,
    ) {
        let record = Retirement {
            owner: owner.to_owned(),
            store_id: store_id.cloned(),
            generation,
        };
        self.revocations
            .write()
            .insert(owner.to_owned(), record.clone());
        if self.persist_retirement(&record).is_err() {
            tracing::warn!("Account retirement durability incomplete; retry required");
            // A full/unwritable native volume and a dropped invalidation event
            // can coincide. Electron independently gates this profile journal.
            if let Some(directory) = &self.desktop_retirement_directory {
                let hash = Sha256::digest(owner.as_bytes());
                if serde_json::to_vec(&record).ok().is_none_or(|bytes| {
                    crate::private_storage::atomic_write(
                        &directory.join(format!(".pending-hard-{hash:x}")),
                        &bytes,
                    )
                    .is_err()
                }) {
                    tracing::warn!("Independent desktop retirement durability incomplete");
                }
            }
        }
    }

    pub(super) fn persist_retirement(&self, record: &Retirement) -> Result<()> {
        crate::private_storage::atomic_write(
            &self.retirement_path(&record.owner),
            &serde_json::to_vec(record)?,
        )?;
        Ok(())
    }

    pub(super) fn verify_cleanup_receipt(&self, record: &Retirement) -> Result<PathBuf> {
        let hash = Sha256::digest(record.owner.as_bytes());
        let receipt = self
            .data_dir
            .join(format!(".desktop-clean-{hash:x}-{}", record.generation));
        if self.require_desktop_receipt
            && !fs::symlink_metadata(&receipt).is_ok_and(|m| m.is_file())
        {
            // Re-publish after a transient storage failure so the next reconciliation can finish.
            self.persist_retirement(record)?;
            return Err(CoreError::msg(
                "Desktop account cleanup must finish before signing in again",
            ));
        }
        Ok(receipt)
    }
}

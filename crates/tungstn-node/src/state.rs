//! Shared application state.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;

use tungstn_core::{App, Subscription};
use uuid::Uuid;

use crate::desktop_integration::GlobalShortcutController;

mod qr_logins;
mod timeline_subscriptions;
use timeline_subscriptions::{TimelineSubscriptionInstall, TimelineSubscriptionRegistry};

/// Wrapper around `Arc<App>` shared across all command handlers.
pub struct AppState {
    pub app: Arc<App>,
    pub(crate) image_staging_dir: Option<PathBuf>,
    subscriptions: Mutex<TimelineSubscriptionRegistry<Subscription>>,
    global_shortcuts: Arc<GlobalShortcutController>,
    qr_logins: qr_logins::QrLoginRegistry,
}

impl AppState {
    pub fn init(storage_key: zeroize::Zeroizing<[u8; 32]>) -> tungstn_core::error::Result<Self> {
        let app = App::open_protected(tungstn_core::default_data_dir()?, storage_key)?;
        Ok(Self::from_app(app))
    }

    fn from_app(app: Arc<App>) -> Self {
        Self {
            global_shortcuts: Arc::new(GlobalShortcutController::new(app.events().clone())),
            app,
            image_staging_dir: std::env::var_os("TUNGSTN_IMAGE_STAGING_DIR")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute()),
            subscriptions: Mutex::new(TimelineSubscriptionRegistry::new()),
            qr_logins: qr_logins::QrLoginRegistry::default(),
        }
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(app: Arc<App>) -> Self {
        Self::from_app(app)
    }

    #[cfg(test)]
    pub(crate) fn with_image_staging_dir(mut self, dir: PathBuf) -> Self {
        self.image_staging_dir = Some(dir);
        self
    }

    pub(crate) fn global_shortcuts(&self) -> &GlobalShortcutController {
        self.global_shortcuts.as_ref()
    }

    pub(crate) fn sweep_orphaned_uploads(&self) {
        let Some(root) = self.image_staging_dir.as_deref() else {
            return;
        };
        sweep_orphaned_uploads_in(root);
    }

    pub async fn install_timeline_subscription(
        &self,
        view: tungstn_ipc_types::TimelineView,
        generation: u64,
        parent_generation: Option<u64>,
        subscription: Subscription,
    ) -> Option<Uuid> {
        let installed = {
            self.subscriptions
                .lock()
                .expect("subscription registry poisoned")
                .install(view, generation, parent_generation, subscription)
        };

        match installed {
            TimelineSubscriptionInstall::Installed {
                subscription_id,
                retired,
            } => {
                for retired in retired {
                    retired.shutdown().await;
                }
                Some(subscription_id)
            }
            TimelineSubscriptionInstall::Rejected { owner } => {
                owner.shutdown().await;
                None
            }
        }
    }

    pub async fn unsubscribe(&self, subscription_id: Uuid) -> bool {
        let retired = self
            .subscriptions
            .lock()
            .expect("subscription registry poisoned")
            .take_exact(subscription_id);
        let removed = !retired.is_empty();
        for subscription in retired {
            subscription.shutdown().await;
        }
        removed
    }

    pub async fn close_timeline_subscription_generation(
        &self,
        view: &tungstn_ipc_types::TimelineView,
        generation: u64,
    ) {
        let retired = self
            .subscriptions
            .lock()
            .expect("subscription registry poisoned")
            .take_generation(view, generation);
        for subscription in retired {
            subscription.shutdown().await;
        }
    }

    pub async fn close_timeline_subscriptions_through(
        &self,
        view: tungstn_ipc_types::TimelineView,
        barrier: u64,
    ) {
        let retired = {
            let mut registry = self
                .subscriptions
                .lock()
                .expect("subscription registry poisoned");
            if view.scope.is_room() {
                registry.close_room_through(view, barrier)
            } else {
                registry.close_through(view, barrier).into_iter().collect()
            }
        };
        for subscription in retired {
            subscription.shutdown().await;
        }
    }

    pub async fn shutdown_all_subscriptions(&self) {
        let subscriptions = self
            .subscriptions
            .lock()
            .expect("subscription registry poisoned")
            .take_all();
        for subscription in subscriptions {
            subscription.shutdown().await;
        }
    }

    pub async fn shutdown_timeline_runtime(&self) -> tungstn_core::error::Result<()> {
        self.app.gif_search().clear_all();
        self.app.timelines().close_all_timelines().await;
        self.shutdown_all_subscriptions().await;
        self.app.timelines().shutdown_indexing().await
    }
}

fn is_orphaned_upload_temp_name(name: &str) -> bool {
    name.starts_with("tungstn-prepared-upload-") || name.starts_with("tungstn-e2ee-upload-")
}

fn sweep_orphaned_temp_files_in_dir(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !is_orphaned_upload_temp_name(&name.to_string_lossy()) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let _ = std::fs::remove_file(entry.path());
    }
}

fn sweep_orphaned_uploads_in(root: &Path) {
    let Ok(root_meta) = std::fs::symlink_metadata(root) else {
        return;
    };
    if !root_meta.file_type().is_dir() {
        return;
    }

    tungstn_core::image_upload::sweep_orphaned_staging_dirs(root);
    sweep_orphaned_temp_files_in_dir(root);

    let desktop_uploads = root.join("desktop-uploads");
    let Ok(uploads_meta) = std::fs::symlink_metadata(&desktop_uploads) else {
        return;
    };
    if !uploads_meta.file_type().is_dir() {
        return;
    }
    let Ok(subdirs) = std::fs::read_dir(&desktop_uploads) else {
        return;
    };
    for entry in subdirs.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let subdir_path = entry.path();
        sweep_orphaned_temp_files_in_dir(&subdir_path);
        let _ = std::fs::remove_dir(&subdir_path);
    }
}

#[cfg(test)]
mod upload_sweep_tests {
    use super::sweep_orphaned_uploads_in;
    use std::fs;
    use std::io::Write;
    use std::path::PathBuf;

    struct TempDirGuard(PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn startup_sweep_removes_orphaned_jobs_and_upload_temps_without_touching_foreign_files() {
        let root_path = std::env::temp_dir().join(format!(
            "tungstn-upload-sweep-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root_path).expect("create temp root");
        let root = TempDirGuard(root_path);

        // Orphaned owned job-* dir.
        let orphan_job = root.0.join("job-orphan");
        fs::create_dir(&orphan_job).expect("create job dir");
        let mut lock = fs::File::create(orphan_job.join("owner.lock")).expect("create lock");
        lock.write_all(b"tungstn-image-upload-v1\n")
            .expect("write marker");
        drop(lock);

        // Orphaned temp files in root and in desktop-uploads/<uuid>.
        let root_prepared = root.0.join("tungstn-prepared-upload-abc");
        let root_e2ee = root.0.join("tungstn-e2ee-upload-def");
        let root_keep = root.0.join("unrelated.bin");
        fs::write(&root_prepared, b"temp1").expect("write root prepared");
        fs::write(&root_e2ee, b"temp2").expect("write root e2ee");
        fs::write(&root_keep, b"keep").expect("write unrelated");

        let empty_grant = root
            .0
            .join("desktop-uploads")
            .join("11111111-1111-4111-8111-111111111111");
        fs::create_dir_all(&empty_grant).expect("create grant dir");
        fs::write(empty_grant.join("tungstn-e2ee-upload-1"), b"cipher").expect("write e2ee");

        let active_grant = root
            .0
            .join("desktop-uploads")
            .join("22222222-2222-4222-8222-222222222222");
        fs::create_dir_all(&active_grant).expect("create active grant dir");
        fs::write(active_grant.join("source"), b"active").expect("write source");
        fs::write(active_grant.join("tungstn-prepared-upload-2"), b"orphan").expect("write prep");

        sweep_orphaned_uploads_in(&root.0);

        assert!(!orphan_job.exists());
        assert!(!root_prepared.exists());
        assert!(!root_e2ee.exists());
        assert!(root_keep.exists());
        assert!(!empty_grant.exists());
        assert!(active_grant.join("source").exists());
        assert!(!active_grant.join("tungstn-prepared-upload-2").exists());
    }
}

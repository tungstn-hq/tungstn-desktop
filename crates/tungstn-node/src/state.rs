//! Shared application state.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;

use tungstn_core::{App, Subscription};
use uuid::Uuid;

use crate::desktop_integration::GlobalShortcutController;

mod downloads;
pub(crate) use downloads::StartDownloadParams;
mod qr_logins;
mod timeline_subscriptions;
use timeline_subscriptions::{TimelineSubscriptionInstall, TimelineSubscriptionRegistry};

/// Wrapper around `Arc<App>` shared across all command handlers.
pub(crate) struct AppState {
    pub app: Arc<App>,
    pub(crate) image_staging_dir: Option<PathBuf>,
    pub(crate) download_staging_dir: Option<PathBuf>,
    subscriptions: Mutex<TimelineSubscriptionRegistry<Subscription>>,
    global_shortcuts: Arc<GlobalShortcutController>,
    qr_logins: qr_logins::QrLoginRegistry,
    downloads: downloads::MediaDownloadRegistry,
}

impl AppState {
    pub(crate) fn init(
        storage_key: zeroize::Zeroizing<[u8; 32]>,
    ) -> tungstn_core::error::Result<Self> {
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
            download_staging_dir: std::env::var_os("TUNGSTN_DOWNLOAD_STAGING_DIR")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute()),
            subscriptions: Mutex::new(TimelineSubscriptionRegistry::new()),
            qr_logins: qr_logins::QrLoginRegistry::default(),
            downloads: downloads::MediaDownloadRegistry::default(),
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

    #[cfg(test)]
    pub(crate) fn with_download_staging_dir(mut self, dir: PathBuf) -> Self {
        self.download_staging_dir = Some(dir);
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

    pub(crate) fn sweep_orphaned_downloads(&self) {
        let Some(root) = self.download_staging_dir.as_deref() else {
            return;
        };
        sweep_orphaned_downloads_in(root);
    }

    pub(crate) async fn install_timeline_subscription(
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

    pub(crate) async fn unsubscribe(&self, subscription_id: Uuid) -> bool {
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

    pub(crate) async fn close_timeline_subscription_generation(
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

    pub(crate) async fn close_timeline_subscriptions_through(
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

    pub(crate) async fn shutdown_all_subscriptions(&self) {
        let subscriptions = self
            .subscriptions
            .lock()
            .expect("subscription registry poisoned")
            .take_all();
        for subscription in subscriptions {
            subscription.shutdown().await;
        }
    }

    pub(crate) async fn shutdown_timeline_runtime(&self) -> tungstn_core::error::Result<()> {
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

fn is_canonical_lowercase_uuid(value: &str) -> bool {
    Uuid::try_parse(value).is_ok_and(|parsed| parsed.hyphenated().to_string() == value)
}

fn is_orphaned_download_filename(name: &str) -> bool {
    if matches!(name, ".private-permissions-v1" | ".private-permissions-v2") {
        return false;
    }
    if name.starts_with("tungstn-dl-") && name.ends_with(".part") {
        return true;
    }
    name.strip_suffix(".verified")
        .is_some_and(is_canonical_lowercase_uuid)
}

fn sweep_orphaned_downloads_in(root: &Path) {
    sweep_orphaned_downloads_in_at(root, None);
}

fn sweep_orphaned_downloads_in_at(root: &Path, now_ms: Option<u64>) {
    let Ok(root_meta) = std::fs::symlink_metadata(root) else {
        return;
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !is_orphaned_download_filename(name) {
            continue;
        }
        let _ = std::fs::remove_file(&path);
    }

    match now_ms {
        Some(ts) => tungstn_core::media_download::sweep_resumable_downloads_in_at(root, ts),
        None => tungstn_core::media_download::sweep_resumable_downloads_in(root),
    }
}

#[cfg(test)]
mod upload_sweep_tests {
    use super::{
        sweep_orphaned_downloads_in, sweep_orphaned_downloads_in_at, sweep_orphaned_uploads_in,
    };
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

    #[test]
    fn download_orphan_sweep_removes_owned_artifacts_and_preserves_markers_and_symlinks() {
        let root_path = std::env::temp_dir().join(format!(
            "tungstn-download-sweep-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root_path).expect("create staging root");
        let root = TempDirGuard(root_path);

        let outside_path = std::env::temp_dir().join(format!(
            "tungstn-download-sweep-outside-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&outside_path).expect("create outside dir");
        let outside = TempDirGuard(outside_path);
        let outside_secret = outside.0.join("secret.txt");
        fs::write(&outside_secret, b"must-not-be-touched").expect("write outside secret");

        let owned_part = root
            .0
            .join("tungstn-dl-11111111-1111-4111-8111-111111111111-abc.part");
        let owned_verified = root.0.join("22222222-2222-4222-8222-222222222222.verified");
        let marker_v1 = root.0.join(".private-permissions-v1");
        let marker_v2 = root.0.join(".private-permissions-v2");
        let foreign_file = root.0.join("keep.bin");
        let uppercase_verified = root.0.join("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA.verified");
        let non_uuid_verified = root.0.join("not-a-uuid.verified");

        fs::write(&owned_part, b"partial").expect("write owned part");
        fs::write(&owned_verified, b"verified").expect("write owned verified");
        fs::write(&marker_v1, b"1").expect("write v1 marker");
        fs::write(&marker_v2, b"1").expect("write v2 marker");
        fs::write(&foreign_file, b"keep").expect("write foreign file");
        fs::write(&uppercase_verified, b"upper").expect("write upper");
        fs::write(&non_uuid_verified, b"non-uuid").expect("write non-uuid");

        #[cfg(unix)]
        let (symlink_part, symlink_verified, symlink_root_guard) = {
            use std::os::unix::fs::symlink;
            let sp = root.0.join("tungstn-dl-symlink.part");
            let sv = root.0.join("44444444-4444-4444-8444-444444444444.verified");
            symlink(&outside_secret, &sp).expect("create part symlink");
            symlink(&outside_secret, &sv).expect("create verified symlink");

            // Also verify a symlinked staging root is completely skipped.
            let link_root = std::env::temp_dir().join(format!(
                "tungstn-download-sweep-linkroot-{}",
                uuid::Uuid::new_v4()
            ));
            symlink(&outside.0, &link_root).expect("create symlinked root");
            let outside_part = outside.0.join("tungstn-dl-outside.part");
            fs::write(&outside_part, b"do-not-delete").expect("write outside part");
            sweep_orphaned_downloads_in(&link_root);
            assert!(
                outside_part.exists(),
                "symlinked staging root must not be swept"
            );
            let _ = fs::remove_file(&link_root);
            (sp, sv, outside_part)
        };

        sweep_orphaned_downloads_in(&root.0);

        assert!(!owned_part.exists(), "owned .part should be removed");
        assert!(
            !owned_verified.exists(),
            "owned .verified should be removed"
        );
        assert!(marker_v1.exists(), ".private-permissions-v1 must be kept");
        assert!(marker_v2.exists(), ".private-permissions-v2 must be kept");
        assert!(foreign_file.exists(), "foreign files must be kept");
        assert!(
            uppercase_verified.exists(),
            "non-canonical uppercase verified name must be kept"
        );
        assert!(
            non_uuid_verified.exists(),
            "non-UUID verified name must be kept"
        );
        assert_eq!(
            fs::read(&outside_secret).expect("outside secret intact"),
            b"must-not-be-touched"
        );
        #[cfg(unix)]
        {
            assert!(
                fs::symlink_metadata(&symlink_part).is_ok(),
                "symlink .part must be skipped"
            );
            assert!(
                fs::symlink_metadata(&symlink_verified).is_ok(),
                "symlink .verified must be skipped"
            );
            let _ = fs::remove_file(symlink_root_guard);
        }
    }

    #[test]
    fn download_orphan_sweep_preserves_valid_resumable_pairs_and_removes_invalid_or_expired() {
        let root_path = std::env::temp_dir().join(format!(
            "tungstn-resumable-sweep-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root_path).expect("create staging root");
        let root = TempDirGuard(root_path);

        let outside_path = std::env::temp_dir().join(format!(
            "tungstn-resumable-sweep-outside-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&outside_path).expect("create outside dir");
        let outside = TempDirGuard(outside_path);
        let outside_secret = outside.0.join("secret.bin");
        fs::write(&outside_secret, b"must-not-be-touched").expect("write outside");

        let now_ms: u64 = 1_800_000_000_000;
        let ttl_ms = tungstn_core::media_download::RESUME_PARTIAL_TTL_MS;
        let make_key = |byte: u8| format!("{byte:02x}").repeat(32);
        let write_meta = |key: &str, bytes_written: u64, updated_at_ms: u64| {
            let meta = serde_json::json!({
                "version": 1,
                "resumeKey": key,
                "clientId": "client-1",
                "sourceHash": "a".repeat(64),
                "encrypted": true,
                "bytesWritten": bytes_written,
                "totalBytes": 1000,
                "etag": "\"v1\"",
                "lastModified": null,
                "contentType": "video/mp4",
                "updatedAtMs": updated_at_ms
            });
            fs::write(
                root.0.join(format!("tungstn-res-{key}.meta.json")),
                serde_json::to_vec(&meta).expect("encode meta"),
            )
            .expect("write meta");
        };

        // 1. Valid unexpired resumable pair -> MUST BE RETAINED.
        let k_valid = make_key(0x01);
        fs::write(
            root.0.join(format!("tungstn-res-{k_valid}.part")),
            b"1234567890",
        )
        .expect("write valid part");
        write_meta(&k_valid, 10, now_ms - (ttl_ms - 1000));

        // 2. Expired resumable pair (> 7 days) -> MUST BE DELETED.
        let k_expired = make_key(0x02);
        fs::write(
            root.0.join(format!("tungstn-res-{k_expired}.part")),
            b"1234567890",
        )
        .expect("write expired part");
        write_meta(&k_expired, 10, now_ms - ttl_ms - 1);

        // 3. Orphaned `.part` without `.meta.json` -> MUST BE DELETED.
        let k_orphan_part = make_key(0x03);
        fs::write(
            root.0.join(format!("tungstn-res-{k_orphan_part}.part")),
            b"orphan-part",
        )
        .expect("write orphan part");

        // 4. Orphaned `.meta.json` without `.part` -> MUST BE DELETED.
        let k_orphan_meta = make_key(0x04);
        write_meta(&k_orphan_meta, 10, now_ms);

        // 5. Corrupt `.meta.json` -> BOTH DELETED.
        let k_corrupt = make_key(0x05);
        fs::write(
            root.0.join(format!("tungstn-res-{k_corrupt}.part")),
            b"corrupt",
        )
        .expect("write corrupt part");
        fs::write(
            root.0.join(format!("tungstn-res-{k_corrupt}.meta.json")),
            b"{not valid json",
        )
        .expect("write corrupt meta");

        // 6. Mismatched length (`part.len() != meta.bytesWritten`) -> BOTH DELETED.
        let k_mismatch = make_key(0x06);
        fs::write(
            root.0.join(format!("tungstn-res-{k_mismatch}.part")),
            b"12345",
        )
        .expect("write mismatch part");
        write_meta(&k_mismatch, 99, now_ms);

        // 7. Zero-length `.part` (`bytes_written == 0`) -> BOTH DELETED.
        let k_zero = make_key(0x07);
        fs::write(root.0.join(format!("tungstn-res-{k_zero}.part")), b"").expect("write zero part");
        write_meta(&k_zero, 0, now_ms);

        // 8. Orphaned `.meta.tmp` -> DELETED.
        let tmp_meta = root
            .0
            .join(format!("tungstn-res-{k_valid}-abc123.meta.tmp"));
        fs::write(&tmp_meta, b"temp").expect("write meta tmp");

        // 9. Symlinked `.part` paired with regular `.meta.json` -> symlink skipped, regular meta deleted.
        #[cfg(unix)]
        let (k_sym, sym_part) = {
            use std::os::unix::fs::symlink;
            let k_sym = make_key(0x08);
            let sym_part = root.0.join(format!("tungstn-res-{k_sym}.part"));
            symlink(&outside_secret, &sym_part).expect("symlink part");
            write_meta(&k_sym, 19, now_ms);
            (k_sym, sym_part)
        };

        sweep_orphaned_downloads_in_at(&root.0, Some(now_ms));

        assert!(root.0.join(format!("tungstn-res-{k_valid}.part")).exists());
        assert!(
            root.0
                .join(format!("tungstn-res-{k_valid}.meta.json"))
                .exists()
        );

        for deleted in [
            k_expired,
            k_orphan_part,
            k_orphan_meta,
            k_corrupt,
            k_mismatch,
            k_zero,
        ] {
            assert!(
                !root.0.join(format!("tungstn-res-{deleted}.part")).exists(),
                "part should be deleted for {deleted}"
            );
            assert!(
                !root
                    .0
                    .join(format!("tungstn-res-{deleted}.meta.json"))
                    .exists(),
                "meta should be deleted for {deleted}"
            );
        }
        assert!(!tmp_meta.exists(), "meta.tmp should be deleted");
        assert_eq!(
            fs::read(&outside_secret).expect("outside secret intact"),
            b"must-not-be-touched"
        );
        #[cfg(unix)]
        {
            assert!(
                fs::symlink_metadata(&sym_part).is_ok(),
                "symlinked resumable .part must be skipped"
            );
            assert!(
                !root
                    .0
                    .join(format!("tungstn-res-{k_sym}.meta.json"))
                    .exists(),
                "regular meta paired with symlinked part must be deleted"
            );
        }
    }
}

//! Removal-only image preparation. All new local media must pass this boundary
//! before encryption, uploading, hashing or caching. No source file is modified.

mod container;
mod exif;
mod process;
mod report;
mod staging;

pub use report::MetadataRemoval;
pub use staging::sweep as sweep_orphaned_staging_dirs;

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::Semaphore;
pub use tokio_util::sync::CancellationToken;

tokio::task_local! { static UPLOAD_CANCELLATION: CancellationToken; }

/// Scope preparation cancellation to an IPC upload. Already-started network
/// uploads retain their existing lifecycle; cancellation only stops preparation.
pub async fn cancellable_upload<F: std::future::Future>(
    token: CancellationToken,
    future: F,
) -> F::Output {
    UPLOAD_CANCELLATION.scope(token, future).await
}

/// Returns whether the current task-scoped upload has been cancelled.
pub fn is_upload_cancelled() -> bool {
    UPLOAD_CANCELLATION
        .try_with(CancellationToken::is_cancelled)
        .unwrap_or(false)
}

/// Clones the current task-scoped upload cancellation token, if running inside
/// [`cancellable_upload`].
pub fn current_upload_cancellation_token() -> Option<CancellationToken> {
    UPLOAD_CANCELLATION.try_with(CancellationToken::clone).ok()
}

pub const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;
pub const ENGINE_VERSION: &str = "0.28.9";
const MAX_ACTIVE_JOBS: usize = 2;
const MAX_ADMITTED_JOBS: usize = 16;

pub struct PreparationAdmission(tokio::sync::OwnedSemaphorePermit);

pub(crate) struct PreparationLimiter {
    jobs: Arc<Semaphore>,
    admission: Arc<Semaphore>,
}

impl PreparationLimiter {
    pub(crate) fn new(max_jobs: usize, max_admitted: usize) -> Self {
        Self {
            jobs: Arc::new(Semaphore::new(max_jobs)),
            admission: Arc::new(Semaphore::new(max_admitted)),
        }
    }

    pub(crate) async fn prepare_cancellable(
        &self,
        bytes: Vec<u8>,
        declared_mime: &str,
        executable: Option<PathBuf>,
    ) -> Result<PreparedMedia> {
        self.prepare_cancellable_with_admission(bytes, declared_mime, executable, None)
            .await
    }

    pub(crate) async fn prepare_cancellable_with_admission(
        &self,
        bytes: Vec<u8>,
        declared_mime: &str,
        executable: Option<PathBuf>,
        admission: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Result<PreparedMedia> {
        if let Ok(token) = UPLOAD_CANCELLATION.try_with(Clone::clone) {
            tokio::select! {
                biased;
                _ = token.cancelled() => Err(PreparationError::Cancelled),
                result = self.prepare_with_admission(bytes, declared_mime, executable, admission) => result,
            }
        } else {
            self.prepare_with_admission(bytes, declared_mime, executable, admission)
                .await
        }
    }

    #[cfg(test)]
    pub(crate) async fn prepare(
        &self,
        bytes: Vec<u8>,
        declared_mime: &str,
        executable: Option<PathBuf>,
    ) -> Result<PreparedMedia> {
        self.prepare_with_admission(bytes, declared_mime, executable, None)
            .await
    }

    async fn prepare_with_admission(
        &self,
        bytes: Vec<u8>,
        declared_mime: &str,
        executable: Option<PathBuf>,
        admission: Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Result<PreparedMedia> {
        let format = container::detect(&bytes, declared_mime)?;
        let Some(format) = format else {
            return Ok(PreparedMedia {
                bytes,
                mime_type: declared_mime.to_owned(),
                disposition: Disposition::NonImage,
                metadata_removal: None,
            });
        };
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(PreparationError::TooLarge);
        }
        if format == container::Format::Gif {
            let metadata_removal = Some(container::validate_gif(&bytes)?);
            return Ok(PreparedMedia {
                bytes,
                mime_type: "image/gif".into(),
                disposition: Disposition::UnchangedGif,
                metadata_removal,
            });
        }
        // Bound queued buffers as well as active native processes. Dropping a queued
        // future releases admission; dropping an active future signals its worker.
        let admission = match admission {
            Some(permit) => permit,
            None => Arc::clone(&self.admission)
                .try_acquire_owned()
                .map_err(|_| PreparationError::Busy)?,
        };
        let permit = Arc::clone(&self.jobs)
            .acquire_owned()
            .await
            .map_err(|_| PreparationError::Cancelled)?;
        let executable = executable.map(Ok).unwrap_or_else(bundled_executable)?;
        let cancelled = Arc::new(AtomicBool::new(false));
        let guard = CancelOnDrop(cancelled.clone());
        let result = tokio::task::spawn_blocking(move || {
            let _admission = admission;
            let _permit = permit;
            process::prepare(bytes, format, &executable, &cancelled)
        })
        .await
        .map_err(|_| PreparationError::Failed)?;
        drop(guard);
        result
    }
}

fn global_limiter() -> &'static PreparationLimiter {
    static GLOBAL_LIMITER: LazyLock<PreparationLimiter> =
        LazyLock::new(|| PreparationLimiter::new(MAX_ACTIVE_JOBS, MAX_ADMITTED_JOBS));
    &GLOBAL_LIMITER
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PreparationError {
    #[error(
        "This image format or variant cannot have its metadata removed yet. Choose a JPEG, PNG, WebP, TIFF or BMP image, or a GIF (uploaded unchanged)."
    )]
    Unsupported,
    #[error("This image is damaged or has conflicting metadata. Choose another image.")]
    Invalid,
    #[error("This image is too large to prepare. Choose an image smaller than 64 MiB.")]
    TooLarge,
    #[error(
        "The image preparation tool is unavailable. Restart or reinstall Tungstn and try again."
    )]
    Unavailable,
    #[error("Image metadata could not be removed. Try again or choose another image.")]
    Failed,
    #[error("Image preparation took too long. Try a smaller image.")]
    Timeout,
    #[error("Too many images are being prepared. Wait and try again.")]
    Busy,
    #[error("Image preparation was cancelled.")]
    Cancelled,
}

type Result<T> = std::result::Result<T, PreparationError>;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ImageMetadataPolicy {
    #[default]
    Strip,
    SkipStripping,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    Sanitized,
    UnchangedGif,
    NonImage,
    Skipped,
}

#[derive(Debug)]
pub struct PreparedMedia {
    pub bytes: Vec<u8>,
    pub mime_type: String,
    pub disposition: Disposition,
    pub metadata_removal: Option<MetadataRemoval>,
}

impl PreparedMedia {
    pub fn into_parts(self) -> (Vec<u8>, String) {
        (self.bytes, self.mime_type)
    }
}

struct CancelOnDrop(Arc<AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

/// Used by both the desktop sidecar and native callers. The executable is an
/// app resource, never a command found on PATH. Electron supplies the resource
/// directory explicitly (including its Windows development runtime).
fn bundled_executable() -> Result<PathBuf> {
    let root = std::env::var_os("TUNGSTN_IMAGE_TOOLS_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            let executable = std::env::current_exe().ok()?;
            bundled_image_tools_root(&executable)
        })
        .ok_or(PreparationError::Unavailable)?;
    if !root.is_absolute() {
        return Err(PreparationError::Unavailable);
    }
    Ok(root
        .join("bin")
        .join(if cfg!(windows) { "exiv2.exe" } else { "exiv2" }))
}

fn bundled_image_tools_root(executable: &Path) -> Option<PathBuf> {
    let directory = executable.parent()?;
    let directory = if cfg!(debug_assertions) {
        cargo_debug_profile_dir(directory).unwrap_or(directory)
    } else {
        directory
    };
    Some(directory.join("image-tools"))
}

/// Resolves `<target>/<profile>` from Cargo's test artifact directories in debug builds:
/// - legacy layout: `<target>/<profile>/deps/<bin>`
/// - Cargo 1.100+ build-dir layout: `<target>/<profile>/build/<pkg>/<hash>/out/<bin>`
fn cargo_debug_profile_dir(directory: &Path) -> Option<&Path> {
    if directory.file_name().is_some_and(|n| n == "deps") {
        return directory.parent();
    }
    if directory.file_name().is_some_and(|n| n == "out") {
        let build_dir = directory.parent()?.parent()?.parent()?;
        if build_dir.file_name().is_some_and(|n| n == "build") {
            return build_dir.parent();
        }
    }
    None
}

pub async fn prepare_image_upload(bytes: Vec<u8>, declared_mime: &str) -> Result<PreparedMedia> {
    global_limiter()
        .prepare_cancellable(bytes, declared_mime, None)
        .await
}

/// Reserves a slot in the global image-preparation admission limiter before
/// reading up to `MAX_IMAGE_BYTES` from disk into memory.
pub fn acquire_preparation_admission() -> Result<PreparationAdmission> {
    Arc::clone(&global_limiter().admission)
        .try_acquire_owned()
        .map(PreparationAdmission)
        .map_err(|_| PreparationError::Busy)
}

/// Prepare an attachment upload according to an explicit metadata policy,
/// consuming a pre-acquired [`PreparationAdmission`] permit.
pub async fn prepare_image_upload_admitted(
    bytes: Vec<u8>,
    declared_mime: &str,
    policy: ImageMetadataPolicy,
    admission: PreparationAdmission,
) -> Result<PreparedMedia> {
    match policy {
        ImageMetadataPolicy::Strip => {
            global_limiter()
                .prepare_cancellable_with_admission(bytes, declared_mime, None, Some(admission.0))
                .await
        }
        ImageMetadataPolicy::SkipStripping => {
            drop(admission);
            Ok(PreparedMedia {
                bytes,
                mime_type: declared_mime.to_owned(),
                disposition: Disposition::Skipped,
                metadata_removal: None,
            })
        }
    }
}

/// Prepare an attachment upload according to an explicit metadata policy.
/// `SkipStripping` is only for explicit user-confirmed retries after a failure.
pub async fn prepare_image_upload_with_policy(
    bytes: Vec<u8>,
    declared_mime: &str,
    policy: ImageMetadataPolicy,
) -> Result<PreparedMedia> {
    match policy {
        ImageMetadataPolicy::Strip => prepare_image_upload(bytes, declared_mime).await,
        ImageMetadataPolicy::SkipStripping => Ok(PreparedMedia {
            bytes,
            mime_type: declared_mime.to_owned(),
            disposition: Disposition::Skipped,
            metadata_removal: None,
        }),
    }
}

/// Avatars, banners and emoticons cannot use the non-image attachment branch.
pub async fn prepare_required_image(bytes: Vec<u8>, declared_mime: &str) -> Result<PreparedMedia> {
    let prepared = prepare_image_upload(bytes, declared_mime).await?;
    if prepared.disposition == Disposition::NonImage {
        return Err(PreparationError::Unsupported);
    }
    Ok(prepared)
}

/// Prepare an image-only upload according to an explicit metadata policy.
/// `SkipStripping` preserves original bytes for user-confirmed retries while
/// still rejecting empty payloads and non-image MIME types.
pub async fn prepare_required_image_with_policy(
    bytes: Vec<u8>,
    declared_mime: &str,
    policy: ImageMetadataPolicy,
) -> Result<PreparedMedia> {
    match policy {
        ImageMetadataPolicy::Strip => prepare_required_image(bytes, declared_mime).await,
        ImageMetadataPolicy::SkipStripping => {
            if bytes.is_empty() {
                return Err(PreparationError::Invalid);
            }
            let mime = declared_mime.trim();
            let valid_image_mime = mime
                .split(';')
                .next()
                .map(str::trim)
                .and_then(|essence| essence.split_once('/'))
                .is_some_and(|(kind, subtype)| {
                    kind.eq_ignore_ascii_case("image") && !subtype.is_empty()
                });
            if !valid_image_mime {
                return Err(PreparationError::Unsupported);
            }
            Ok(PreparedMedia {
                bytes,
                mime_type: mime.to_owned(),
                disposition: Disposition::Skipped,
                metadata_removal: None,
            })
        }
    }
}

/// Check a sniffed prefix before allocating/decoding an entire image input.
/// Non-image attachment limits remain owned by the existing upload lifecycle.
pub fn check_input_size(prefix: &[u8], mime: &str, size: u64) -> Result<()> {
    let image = mime.trim().to_ascii_lowercase().starts_with("image/")
        || matches!(
            container::detect(prefix, mime),
            Ok(Some(_)) | Err(PreparationError::Unsupported)
        );
    if image && size > MAX_IMAGE_BYTES as u64 {
        Err(PreparationError::TooLarge)
    } else {
        Ok(())
    }
}

/// Inspects up to 4096 prefix bytes to decide whether a staged file needs
/// buffered image preparation under [`ImageMetadataPolicy::Strip`].
///
/// Returns `Ok(true)` for supported images within [`MAX_IMAGE_BYTES`],
/// `Ok(false)` for non-images that can stream directly from disk without
/// buffering, or `Err(...)` for oversized, unsupported, or invalid images.
pub fn inspect_prefix_for_preparation(prefix: &[u8], mime: &str, size: u64) -> Result<bool> {
    check_input_size(prefix, mime, size)?;
    Ok(container::detect(prefix, mime)?.is_some())
}

#[cfg(test)]
pub(crate) async fn prepare(
    bytes: Vec<u8>,
    declared_mime: &str,
    executable: Option<PathBuf>,
) -> Result<PreparedMedia> {
    PreparationLimiter::new(MAX_ACTIVE_JOBS, MAX_ADMITTED_JOBS)
        .prepare(bytes, declared_mime, executable)
        .await
}

#[cfg(test)]
mod tests;

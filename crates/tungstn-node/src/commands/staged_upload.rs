//! Private desktop upload files are created beneath the prepared profile by Electron main.
use std::io::SeekFrom;
use std::path::{Path, PathBuf};

use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::error::{CommandError, Result, project_core_error};
use crate::state::AppState;

#[derive(Debug)]
pub(super) struct StagedAttachment {
    pub(super) file: std::fs::File,
    pub(super) size: u64,
    pub(super) temp_dir: PathBuf,
}

fn unavailable() -> CommandError {
    CommandError::invalid_arguments("Staged upload file is unavailable")
}

fn image_staging_root(state: &AppState) -> Result<&Path> {
    state.image_staging_dir.as_deref().ok_or_else(unavailable)
}

async fn open_staged_file(base: &Path, path: &Path, name: &str) -> Result<(File, PathBuf)> {
    let job = path.parent().ok_or_else(unavailable)?;
    let id = job
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(unavailable)?;
    let expected_root = base.join("desktop-uploads");
    if path.file_name() != Some(name.as_ref())
        || job.parent() != Some(expected_root.as_path())
        || uuid::Uuid::try_parse(id).is_err()
    {
        return Err(unavailable());
    }
    let canonical_base = fs::canonicalize(base).await.map_err(|_| unavailable())?;
    let expected_job = canonical_base.join("desktop-uploads").join(id);
    if fs::canonicalize(job).await.map_err(|_| unavailable())? != expected_job {
        return Err(unavailable());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32);
    #[cfg(windows)]
    options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    let file = options
        .open(expected_job.join(name))
        .await
        .map_err(|_| unavailable())?;
    let metadata = file.metadata().await.map_err(|_| unavailable())?;
    if !metadata.is_file() {
        return Err(unavailable());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err(unavailable());
        }
    }
    Ok((file, expected_job))
}

pub(super) async fn open_attachment(state: &AppState, path: &str) -> Result<(File, PathBuf)> {
    open_staged_file(image_staging_root(state)?, Path::new(path), "source").await
}

pub(super) async fn prepare_staged_attachment(
    mut file: File,
    temp_dir: PathBuf,
    mime_type: &str,
    max_bytes: Option<u64>,
    skip_metadata_stripping: bool,
) -> Result<StagedAttachment> {
    let size = file.metadata().await.map_err(|_| unavailable())?.len();
    if let Some(max_bytes) = max_bytes
        && size > max_bytes
    {
        return Err(project_core_error(
            tungstn_core::error::CoreError::media_too_large(
                max_bytes,
                size,
                format!(
                    "The provided media is too large to upload. Maximum upload file size is {max_bytes} bytes, tried to upload {size} bytes"
                ),
            ),
        ));
    }
    if !skip_metadata_stripping {
        let mut prefix = vec![0; size.min(4096) as usize];
        file.read_exact(&mut prefix)
            .await
            .map_err(|_| unavailable())?;
        file.seek(SeekFrom::Start(0))
            .await
            .map_err(|_| unavailable())?;
        tungstn_core::image_upload::check_input_size(&prefix, mime_type, size)
            .map_err(|error| project_core_error(error.into()))?;
    }
    Ok(StagedAttachment {
        file: file.into_std().await,
        size,
        temp_dir,
    })
}

async fn read_staged_file_limited(
    base: &Path,
    path: &Path,
    name: &str,
    limit: u64,
    too_large: impl Fn(u64, u64) -> tungstn_core::error::CoreError,
) -> Result<Vec<u8>> {
    let (file, _) = open_staged_file(base, path, name).await?;
    let declared_size = file.metadata().await.map_err(|_| unavailable())?.len();
    if declared_size > limit {
        return Err(project_core_error(too_large(limit, declared_size)));
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    let actual_size = bytes.len() as u64;
    if actual_size > limit {
        return Err(project_core_error(too_large(limit, actual_size)));
    }
    Ok(bytes)
}

pub(super) async fn read_avatar_file(state: &AppState, path: &str) -> Result<Vec<u8>> {
    read_staged_file_limited(
        image_staging_root(state)?,
        Path::new(path),
        "avatar-image",
        tungstn_core::image_upload::MAX_IMAGE_BYTES as u64,
        |_, _| tungstn_core::image_upload::PreparationError::TooLarge.into(),
    )
    .await
}

pub(super) async fn read_emoticon_file(state: &AppState, path: &str) -> Result<Vec<u8>> {
    read_staged_file_limited(
        image_staging_root(state)?,
        Path::new(path),
        "source",
        tungstn_core::emoticons::MAX_EMOTICON_BYTES as u64,
        |max, current| tungstn_core::error::CoreError::EmoticonTooLarge { max, current },
    )
    .await
}

pub(super) async fn read_power_level_tag_icon_file(
    state: &AppState,
    path: &str,
) -> Result<Vec<u8>> {
    read_staged_file_limited(
        image_staging_root(state)?,
        Path::new(path),
        "source",
        tungstn_core::room::MAX_TAG_ICON_BYTES as u64,
        |max, current| {
            tungstn_core::error::PowerLevelTagError::IconTooLarge { max, current }.into()
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn enforces_staging_isolation_server_limits_and_allows_large_streamable_attachments()
    -> anyhow::Result<()> {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let job = root
            .join("desktop-uploads")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&job).await?;
        let outside = root.join("avatar-image");
        fs::write(&outside, b"test").await?;
        assert!(
            open_staged_file(&root, &outside, "avatar-image")
                .await
                .is_err()
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, job.join("avatar-image"))?;
            assert!(
                open_staged_file(&root, &job.join("avatar-image"), "avatar-image")
                    .await
                    .is_err()
            );
        }

        // Files larger than the old 256 MiB cap are allowed when within the homeserver's limit.
        let large_non_image_size: u64 = 300 * 1024 * 1024;
        let source = job.join("source");
        File::create(&source)
            .await?
            .set_len(large_non_image_size)
            .await?;
        let (file, dir) = open_staged_file(&root, &source, "source")
            .await
            .expect("open valid staged source");
        let staged = prepare_staged_attachment(
            file,
            dir,
            "application/octet-stream",
            Some(512 * 1024 * 1024),
            false,
        )
        .await
        .expect("300 MiB non-image streams within 512 MiB homeserver limit");
        assert_eq!(staged.size, large_non_image_size);

        // When homeserver limit is unavailable (None), attachment preparation proceeds without blocking.
        let (file, dir) = open_staged_file(&root, &source, "source").await?;
        let uncached =
            prepare_staged_attachment(file, dir, "application/octet-stream", None, false)
                .await
                .expect("unavailable homeserver limit should defer enforcement to POST");
        assert_eq!(uncached.size, large_non_image_size);

        let (file, dir) = open_staged_file(&root, &source, "source").await?;
        let too_large = prepare_staged_attachment(
            file,
            dir,
            "application/octet-stream",
            Some(large_non_image_size - 1),
            false,
        )
        .await
        .expect_err("homeserver max_bytes must still be enforced");
        assert_eq!(
            too_large.code,
            Some(tungstn_ipc_types::CommandErrorCode::MatrixTooLarge)
        );

        let large_image_size = (tungstn_core::image_upload::MAX_IMAGE_BYTES as u64) + 1;
        let large_image = job.join("source");
        {
            let mut f = File::create(&large_image).await?;
            tokio::io::AsyncWriteExt::write_all(&mut f, b"\xff\xd8\xff\xe0").await?;
            f.set_len(large_image_size).await?;
        }
        let (file, dir) = open_staged_file(&root, &large_image, "source").await?;
        let blocked = prepare_staged_attachment(
            file,
            dir,
            "image/jpeg",
            Some(large_image_size + 1024),
            false,
        )
        .await
        .expect_err("64 MiB image prep cap still enforced by default");
        assert_eq!(
            blocked.code,
            Some(tungstn_ipc_types::CommandErrorCode::ImageTooLarge)
        );

        let (file, dir) = open_staged_file(&root, &large_image, "source").await?;
        let allowed =
            prepare_staged_attachment(file, dir, "image/jpeg", Some(large_image_size + 1024), true)
                .await
                .expect("skip_metadata_stripping allows >64 MiB image within server limit");
        assert_eq!(allowed.size, large_image_size);

        let (file, dir) = open_staged_file(&root, &large_image, "source").await?;
        assert!(
            prepare_staged_attachment(file, dir, "image/jpeg", Some(large_image_size - 1), true)
                .await
                .is_err(),
            "server max_bytes limit must still be enforced when skipping metadata stripping"
        );

        // Emoticon and role tag icon staged readers enforce the 8 MiB bound cleanly.
        let small_source = job.join("source");
        fs::write(&small_source, b"GIF89aok").await?;
        let emoticon_bytes = read_staged_file_limited(
            &root,
            &small_source,
            "source",
            tungstn_core::emoticons::MAX_EMOTICON_BYTES as u64,
            |max, current| tungstn_core::error::CoreError::EmoticonTooLarge { max, current },
        )
        .await?;
        assert_eq!(emoticon_bytes, b"GIF89aok");

        let oversized_limit = tungstn_core::emoticons::MAX_EMOTICON_BYTES as u64;
        File::create(&small_source)
            .await?
            .set_len(oversized_limit + 1)
            .await?;
        let emoticon_err = read_staged_file_limited(
            &root,
            &small_source,
            "source",
            oversized_limit,
            |max, current| tungstn_core::error::CoreError::EmoticonTooLarge { max, current },
        )
        .await
        .expect_err("emoticon over 8 MiB must fail");
        assert_eq!(
            emoticon_err.code,
            Some(tungstn_ipc_types::CommandErrorCode::EmoticonTooLarge)
        );

        let tag_icon_err = read_staged_file_limited(
            &root,
            &small_source,
            "source",
            tungstn_core::room::MAX_TAG_ICON_BYTES as u64,
            |max, current| {
                tungstn_core::error::PowerLevelTagError::IconTooLarge { max, current }.into()
            },
        )
        .await
        .expect_err("role tag icon over 8 MiB must fail");
        assert!(matches!(
            tag_icon_err.kind,
            tungstn_ipc_types::ErrorKind::InvalidArguments
        ));
        assert_eq!(tag_icon_err.message, "Role icon images cannot exceed 8 MiB");

        fs::remove_dir_all(root).await?;
        Ok(())
    }
}

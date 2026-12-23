//! Verified emoji media in the account's private Matrix store. A room may read
//! only blobs independently fetched and hash-checked in that room.
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

use crate::{
    error::{CoreError, Result},
    media::{detect_image_mime, validated_mxc},
};
pub use tungstn_ipc_types::EmojiCacheStats;

pub const MAX_BLOB_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_ROOM_BLOBS: usize = 128;
const MAX_ACCOUNT_BLOBS: u32 = 1024;
const MAX_ACCOUNT_BYTES: u64 = 256 * 1024 * 1024;
static DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub struct RoomEmojiCache {
    account: PathBuf,
    room_prefix: String,
}

impl RoomEmojiCache {
    pub(crate) fn new(account_store: &Path, room_id: &str) -> Self {
        Self {
            account: account_store.join("emoji-cache"),
            room_prefix: format!("{:x}-", Sha256::digest(room_id.as_bytes())),
        }
    }

    fn path_for(&self, sha256: &str) -> Option<PathBuf> {
        Some(
            self.account
                .join(format!("{}{}", self.room_prefix, sha256_to_hex(sha256)?)),
        )
    }

    pub fn has(&self, sha256: &str) -> bool {
        self.path_for(sha256).is_some_and(|path| {
            fs::symlink_metadata(path)
                .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_BLOB_BYTES as u64)
        })
    }

    pub(crate) fn get_bytes(&self, sha256: &str) -> Result<Option<Vec<u8>>> {
        let Some(path) = self.path_for(sha256) else {
            return Ok(None);
        };
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() <= MAX_BLOB_BYTES as u64 => {}
            Ok(_) => return Ok(None),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let file = match fs::File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut bytes = Vec::new();
        file.take((MAX_BLOB_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        Ok(
            (valid_blob(&bytes) && crate::emoticons::verify_sha256(&bytes, sha256))
                .then_some(bytes),
        )
    }

    /// Called under the account's session transition lock, including the quota check and rename.
    pub(crate) fn put(&self, sha256: &str, data: &[u8]) -> Result<bool> {
        if !valid_blob(data) || !crate::emoticons::verify_sha256(data, sha256) {
            return Err(CoreError::msg("Invalid emoji content or digest"));
        }
        let path = self
            .path_for(sha256)
            .ok_or_else(|| CoreError::msg("Invalid emoji digest"))?;
        if self.has(sha256) {
            return Ok(false);
        }
        let (stats, room_count) = usage(&self.account, &self.room_prefix)?;
        if room_count >= MAX_ROOM_BLOBS
            || stats.cached_count >= MAX_ACCOUNT_BLOBS
            || stats.total_size_bytes.saturating_add(data.len() as u64) > MAX_ACCOUNT_BYTES
        {
            return Err(CoreError::msg("Emoji cache quota reached"));
        }
        crate::private_storage::atomic_write(&path, data)?;
        Ok(true)
    }

    pub(crate) fn available_slots(&self) -> Result<usize> {
        let (stats, room_count) = usage(&self.account, &self.room_prefix)?;
        if stats.total_size_bytes >= MAX_ACCOUNT_BYTES {
            return Ok(0);
        }
        Ok(MAX_ROOM_BLOBS
            .saturating_sub(room_count)
            .min(MAX_ACCOUNT_BLOBS.saturating_sub(stats.cached_count) as usize))
    }
}

pub(crate) fn account_stats(account_store: &Path) -> Result<EmojiCacheStats> {
    Ok(usage(&account_store.join("emoji-cache"), "")?.0)
}

fn usage(path: &Path, room_prefix: &str) -> io::Result<(EmojiCacheStats, usize)> {
    let mut stats = EmojiCacheStats {
        cached_count: 0,
        total_size_bytes: 0,
    };
    let mut room_count = 0;
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((stats, 0)),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_file() {
            stats.cached_count = stats.cached_count.saturating_add(1);
            stats.total_size_bytes = stats
                .total_size_bytes
                .saturating_add(entry.metadata()?.len());
            room_count += usize::from(entry.file_name().to_string_lossy().starts_with(room_prefix));
        }
    }
    Ok((stats, room_count))
}

pub(crate) fn sha256_to_hex(sha256: &str) -> Option<String> {
    let encoded = sha256.strip_prefix("base64:")?;
    if encoded.len() != 44 {
        return None;
    }
    let mut digest = [0; 32];
    (STANDARD.decode_slice(encoded, &mut digest).ok()? == digest.len())
        .then(|| digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn valid_blob(bytes: &[u8]) -> bool {
    bytes.len() <= MAX_BLOB_BYTES
        && matches!(
            detect_image_mime(bytes),
            "image/jpeg" | "image/png" | "image/gif" | "image/webp"
        )
}

/// Read through the authenticated client's transport, applying the emoji limit
/// while streaming, before a full media response could be allocated or cached.
pub(crate) async fn fetch_emoticon_media(
    client: &matrix_sdk::Client,
    uri: &str,
) -> Result<(Vec<u8>, String)> {
    use matrix_sdk::ruma::MxcUri;
    use matrix_sdk::ruma::api::{
        Metadata, OutgoingRequestExt,
        auth_scheme::SendAccessToken,
        client::{authenticated_media::get_content, media},
    };
    let mxc = <&MxcUri>::from(
        validated_mxc(uri).ok_or_else(|| CoreError::msg("Invalid emoji media URL"))?,
    );
    let _download = DOWNLOADS.acquire().await.map_err(anyhow::Error::from)?;
    let versions = client.supported_versions().await?;
    let homeserver = client.homeserver();
    let request = if get_content::v1::Request::PATH_BUILDER.is_supported(&versions) {
        let token = client
            .access_token()
            .ok_or_else(|| CoreError::msg("Missing session"))?;
        get_content::v1::Request::from_uri(mxc)?.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::IfRequired(&token),
            std::borrow::Cow::Borrowed(&versions),
        )
    } else {
        #[allow(
            deprecated,
            reason = "Fallback to legacy unauthenticated media v3 endpoint when homeserver lacks authenticated media v1"
        )]
        media::get_content::v3::Request::from_url(mxc)?.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::None,
            std::borrow::Cow::Borrowed(&versions),
        )
    }
    .map_err(anyhow::Error::from)?;
    let response = client
        .http_client()
        .raw()
        .execute(request.try_into()?)
        .await?;
    if !response.status().is_success() {
        return Err(CoreError::msg("Emoji download failed"));
    }
    let bytes = crate::net::ssrf::read_limited(response, MAX_BLOB_BYTES).await?;
    if !valid_blob(&bytes) {
        return Err(CoreError::msg("Unsupported emoji image"));
    }
    let mime = detect_image_mime(&bytes).to_owned();
    Ok((bytes, mime))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn digest(data: &[u8]) -> String {
        format!("base64:{}", STANDARD.encode(Sha256::digest(data)))
    }

    #[test]
    fn cached_images_require_room_and_account_provenance() -> Result<()> {
        let root = tempfile::tempdir()?;
        let alice = root.path().join("alice");
        let room = RoomEmojiCache::new(&alice, "!room:server");
        let image = b"GIF89aemoji";
        let hash = digest(image);
        assert!(room.put(&hash, image)?);
        assert!(!room.put(&hash, image)?);
        assert_eq!(room.get_bytes(&hash)?.as_deref(), Some(image.as_slice()));
        assert!(
            RoomEmojiCache::new(&alice, "!other:server")
                .get_bytes(&hash)?
                .is_none()
        );
        assert!(
            RoomEmojiCache::new(&root.path().join("bob"), "!room:server")
                .get_bytes(&hash)?
                .is_none()
        );
        assert_eq!(account_stats(&alice)?.cached_count, 1);
        fs::write(
            room.path_for(&hash).expect("valid hash should yield path"),
            b"GIF89achanged",
        )?;
        assert!(room.get_bytes(&hash)?.is_none());
        Ok(())
    }

    #[test]
    fn rejects_invalid_images_and_digests_before_writing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let room = RoomEmojiCache::new(root.path(), "!room:server");
        assert!(sha256_to_hex("base64:").is_none());
        assert!(sha256_to_hex(&format!("base64:{}", STANDARD.encode([0; 31]))).is_none());
        assert!(room.get_bytes("base64:")?.is_none());
        let mut large = vec![0; MAX_BLOB_BYTES + 1];
        large[..6].copy_from_slice(b"GIF89a");
        for data in [&large[..], b"<svg></svg>", b"plain"] {
            assert!(room.put(&digest(data), data).is_err());
        }
        assert!(
            room.put(&digest(b"GIF89adifferent"), b"GIF89aoriginal")
                .is_err()
        );
        assert_eq!(account_stats(root.path())?.cached_count, 0);
        Ok(())
    }

    #[test]
    fn room_count_and_account_size_limits_survive_reopening() -> Result<()> {
        let root = tempfile::tempdir()?;
        let room = RoomEmojiCache::new(root.path(), "!room:server");
        for n in 0..MAX_ROOM_BLOBS {
            let data = format!("GIF89a{n}");
            room.put(&digest(data.as_bytes()), data.as_bytes())?;
        }
        let reopened = RoomEmojiCache::new(root.path(), "!room:server");
        assert_eq!(reopened.available_slots()?, 0);
        let image = b"GIF89aextra";
        assert!(reopened.put(&digest(image), image).is_err());
        let other = RoomEmojiCache::new(root.path(), "!other:server");
        let second = b"GIF89adifferent";
        assert!(other.put(&digest(image), image)?);
        let existing = fs::OpenOptions::new().write(true).open(
            other
                .path_for(&digest(image))
                .expect("valid hash should yield path"),
        )?;
        existing.set_len(MAX_ACCOUNT_BYTES)?;
        assert_eq!(other.available_slots()?, 0);
        assert!(other.put(&digest(second), second).is_err());
        Ok(())
    }

    #[test]
    fn accepts_blobs_up_to_eight_mib_and_rejects_larger() -> Result<()> {
        assert_eq!(MAX_BLOB_BYTES, 8 * 1024 * 1024);
        assert!(MAX_ACCOUNT_BYTES >= (MAX_BLOB_BYTES as u64) * 16);

        let root = tempfile::tempdir()?;
        let room = RoomEmojiCache::new(root.path(), "!room:server");

        // Verify a 3 MiB blob (previously rejected by the 2 MiB cap) and an exact 8 MiB blob succeed.
        for size in [3 * 1024 * 1024, MAX_BLOB_BYTES] {
            let mut data = vec![0u8; size];
            data[..6].copy_from_slice(b"GIF89a");
            let hash = digest(&data);
            assert!(room.put(&hash, &data)?);
            assert_eq!(room.get_bytes(&hash)?.map(|b| b.len()), Some(size));
        }

        let mut oversized = vec![0u8; MAX_BLOB_BYTES + 1];
        oversized[..6].copy_from_slice(b"GIF89a");
        assert!(room.put(&digest(&oversized), &oversized).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn fetch_validates_an_mxc_before_connecting() -> Result<()> {
        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        for length in [250, 253] {
            // Four legal DNS labels, with a total server name longer than Ruma's MXC offset permits.
            let name = format!(
                "{}.{}.{}.{}",
                "a".repeat(63),
                "b".repeat(63),
                "c".repeat(63),
                "d".repeat(length - 192)
            );
            let err = fetch_emoticon_media(&client, &format!("mxc://{name}/emoji"))
                .await
                .expect_err("overlong MXC server name must be rejected");
            assert_eq!(err.to_string(), "Invalid emoji media URL");
        }
        Ok(())
    }
}

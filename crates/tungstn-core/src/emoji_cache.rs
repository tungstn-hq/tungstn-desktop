//! Verified emoji media in the account's private Matrix store. A room may read
//! only blobs independently fetched and hash-checked in that room.
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

use crate::{
    error::{CoreError, Result},
    media::{detect_image_mime, valid_emoticon_dimensions, validated_mxc},
};
pub use tungstn_ipc_types::EmojiCacheStats;

pub const MAX_BLOB_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const EMOTICON_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const MAX_ROOM_BLOBS: usize = 128;
const MAX_ACCOUNT_BLOBS: u32 = 1024;
const MAX_ACCOUNT_BYTES: u64 = 256 * 1024 * 1024;
static DOWNLOADS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static INTERACTIVE_EMOTICON_DOWNLOADS: tokio::sync::Semaphore =
    tokio::sync::Semaphore::const_new(4);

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
        Ok((valid_blob(&bytes)
            && valid_emoticon_dimensions(&bytes)
            && crate::emoticons::verify_sha256(&bytes, sha256))
        .then_some(bytes))
    }

    /// Called under the account's session transition lock, including the quota check and rename.
    pub(crate) fn put(&self, sha256: &str, data: &[u8]) -> Result<bool> {
        if !valid_blob(data)
            || !valid_emoticon_dimensions(data)
            || !crate::emoticons::verify_sha256(data, sha256)
        {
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

pub(crate) fn valid_blob(bytes: &[u8]) -> bool {
    bytes.len() <= MAX_BLOB_BYTES
        && matches!(
            detect_image_mime(bytes),
            "image/jpeg" | "image/png" | "image/gif" | "image/webp"
        )
}

async fn build_emoticon_fetch_request(
    client: &matrix_sdk::Client,
    mxc: &matrix_sdk::ruma::MxcUri,
) -> Result<reqwest::Request> {
    use matrix_sdk::ruma::api::{
        Metadata, OutgoingRequestExt,
        auth_scheme::SendAccessToken,
        client::{authenticated_media::get_content, media},
    };
    let versions = client.supported_versions().await?;
    let homeserver = client.homeserver();
    let http_request = if get_content::v1::Request::PATH_BUILDER.is_supported(&versions) {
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
    let mut request: reqwest::Request = http_request.try_into()?;
    *request.timeout_mut() = Some(EMOTICON_FETCH_TIMEOUT);
    Ok(request)
}

async fn build_emoticon_thumbnail_fetch_request(
    client: &matrix_sdk::Client,
    mxc: &matrix_sdk::ruma::MxcUri,
    settings: &matrix_sdk::media::MediaThumbnailSettings,
) -> Result<reqwest::Request> {
    use matrix_sdk::ruma::api::{
        Metadata, OutgoingRequestExt,
        auth_scheme::SendAccessToken,
        client::{authenticated_media::get_content_thumbnail, media},
    };
    let versions = client.supported_versions().await?;
    let homeserver = client.homeserver();
    let http_request = if get_content_thumbnail::v1::Request::PATH_BUILDER.is_supported(&versions) {
        let token = client
            .access_token()
            .ok_or_else(|| CoreError::msg("Missing session"))?;
        let mut req =
            get_content_thumbnail::v1::Request::from_uri(mxc, settings.width, settings.height)?;
        req.method = Some(settings.method.clone());
        req.animated = Some(settings.animated);
        req.try_into_http_request::<Vec<u8>>(
            homeserver.as_str(),
            SendAccessToken::IfRequired(&token),
            std::borrow::Cow::Borrowed(&versions),
        )
    } else {
        #[expect(
            deprecated,
            reason = "Fallback to legacy unauthenticated media thumbnail v3 endpoint when homeserver lacks authenticated media v1"
        )]
        {
            let mut req = media::get_content_thumbnail::v3::Request::from_url(
                mxc,
                settings.width,
                settings.height,
            )?;
            req.method = Some(settings.method.clone());
            req.animated = Some(settings.animated);
            req.try_into_http_request::<Vec<u8>>(
                homeserver.as_str(),
                SendAccessToken::None,
                std::borrow::Cow::Borrowed(&versions),
            )
        }
    }
    .map_err(anyhow::Error::from)?;
    let mut request: reqwest::Request = http_request.try_into()?;
    *request.timeout_mut() = Some(EMOTICON_FETCH_TIMEOUT);
    Ok(request)
}

async fn execute_bounded_emoticon_request(
    client: &matrix_sdk::Client,
    semaphore: &tokio::sync::Semaphore,
    request: reqwest::Request,
) -> Result<(Vec<u8>, String)> {
    let _download = semaphore.acquire().await.map_err(anyhow::Error::from)?;
    let response = client.http_client().raw().execute(request).await?;
    let status = response.status();
    if !status.is_success() {
        let kind = if status == reqwest::StatusCode::NOT_FOUND {
            "M_NOT_FOUND"
        } else {
            "M_UNKNOWN"
        };
        return Err(CoreError::MatrixApi {
            kind: kind.to_owned(),
            code: Some(status.as_u16().to_string()),
            msg: "Emoji download failed".to_owned(),
        });
    }
    let bytes = crate::net::ssrf::read_limited(response, MAX_BLOB_BYTES).await?;
    if !valid_blob(&bytes) {
        return Err(CoreError::msg("Unsupported emoji image"));
    }
    if !valid_emoticon_dimensions(&bytes) {
        return Err(CoreError::msg("Unsupported emoji image dimensions"));
    }
    let mime = detect_image_mime(&bytes).to_owned();
    Ok((bytes, mime))
}

/// Read through the authenticated client's transport on the background download
/// semaphore, applying byte, timeout, MIME, and image-dimension limits.
pub(crate) async fn fetch_emoticon_media(
    client: &matrix_sdk::Client,
    uri: &str,
) -> Result<(Vec<u8>, String)> {
    use matrix_sdk::ruma::MxcUri;
    let mxc = <&MxcUri>::from(
        validated_mxc(uri)
            .ok_or_else(|| CoreError::InvalidInput("Invalid emoji media URL".to_owned()))?,
    );
    let request = build_emoticon_fetch_request(client, mxc).await?;
    execute_bounded_emoticon_request(client, &DOWNLOADS, request).await
}

/// Read an interactive emoticon download on an isolated semaphore so slow or
/// tarpitted foreign reactions cannot starve background emoji caching/repair.
pub(crate) async fn fetch_interactive_emoticon_media(
    client: &matrix_sdk::Client,
    uri: &str,
) -> Result<(Vec<u8>, String)> {
    use matrix_sdk::ruma::MxcUri;
    let mxc = <&MxcUri>::from(
        validated_mxc(uri)
            .ok_or_else(|| CoreError::InvalidInput("Invalid emoji media URL".to_owned()))?,
    );
    let request = build_emoticon_fetch_request(client, mxc).await?;
    execute_bounded_emoticon_request(client, &INTERACTIVE_EMOTICON_DOWNLOADS, request).await
}

/// Read an interactive emoticon thumbnail through the bounded emoticon pipeline
/// (isolated semaphore, 15s timeout, 8 MiB streaming cap, MIME & dimension checks).
pub(crate) async fn fetch_interactive_emoticon_thumbnail(
    client: &matrix_sdk::Client,
    uri: &str,
    settings: &matrix_sdk::media::MediaThumbnailSettings,
) -> Result<(Vec<u8>, String)> {
    use matrix_sdk::ruma::MxcUri;
    let mxc = <&MxcUri>::from(
        validated_mxc(uri)
            .ok_or_else(|| CoreError::InvalidInput("Invalid emoji media URL".to_owned()))?,
    );
    let request = build_emoticon_thumbnail_fetch_request(client, mxc, settings).await?;
    execute_bounded_emoticon_request(client, &INTERACTIVE_EMOTICON_DOWNLOADS, request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn digest(data: &[u8]) -> String {
        format!("base64:{}", STANDARD.encode(Sha256::digest(data)))
    }

    fn tagged_gif(tag: &[u8]) -> Vec<u8> {
        let mut out = gif_bytes(1, 1);
        // Replace trailing 0x3B with a comment extension containing `tag`, then restore 0x3B.
        assert_eq!(out.pop(), Some(0x3B));
        assert!(tag.len() <= u8::MAX as usize);
        out.push(0x21);
        out.push(0xFE);
        out.push(tag.len() as u8);
        out.extend_from_slice(tag);
        out.push(0x00);
        out.push(0x3B);
        out
    }

    fn png_of_exact_size(total_size: usize) -> Vec<u8> {
        // 8 sig + 25 IHDR + 12 IDAT framing + payload + 12 IEND = 57 + payload.
        assert!(total_size >= 57);
        let payload_len = total_size - 57;
        let mut out = Vec::with_capacity(total_size);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13_u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&1_u32.to_be_bytes());
        out.extend_from_slice(&1_u32.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        let idat_len = u32::try_from(payload_len).expect("payload fits in u32");
        out.extend_from_slice(&idat_len.to_be_bytes());
        out.extend_from_slice(b"IDAT");
        out.resize(out.len() + payload_len, 0);
        out.extend_from_slice(&[0; 4]); // IDAT CRC
        out.extend_from_slice(&0_u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&[0xae, 0x42, 0x60, 0x82]);
        assert_eq!(out.len(), total_size);
        out
    }

    #[test]
    fn cached_images_require_room_and_account_provenance() -> Result<()> {
        let root = tempfile::tempdir()?;
        let alice = root.path().join("alice");
        let room = RoomEmojiCache::new(&alice, "!room:server");
        let image = tagged_gif(b"emoji");
        let hash = digest(&image);
        assert!(room.put(&hash, &image)?);
        assert!(!room.put(&hash, &image)?);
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
            tagged_gif(b"changed"),
        )?;
        assert!(room.get_bytes(&hash)?.is_none());
        Ok(())
    }

    #[test]
    fn rejects_invalid_images_bombs_and_digests_on_put_and_get() -> Result<()> {
        let root = tempfile::tempdir()?;
        let room = RoomEmojiCache::new(root.path(), "!room:server");
        assert!(sha256_to_hex("base64:").is_none());
        assert!(sha256_to_hex(&format!("base64:{}", STANDARD.encode([0; 31]))).is_none());
        assert!(room.get_bytes("base64:")?.is_none());
        let large = png_of_exact_size(MAX_BLOB_BYTES + 1);
        let bomb_png = png_bytes(10_000, 10_000);
        // 16x16 GIF Logical Screen Descriptor with 65535x65535 local 0x2C image descriptor.
        let mut bomb_gif = vec![b'G', b'I', b'F', b'8', b'9', b'a'];
        bomb_gif.extend_from_slice(&16_u16.to_le_bytes());
        bomb_gif.extend_from_slice(&16_u16.to_le_bytes());
        bomb_gif.extend_from_slice(&[0, 0, 0, 0x2C, 0, 0, 0, 0]);
        bomb_gif.extend_from_slice(&65535_u16.to_le_bytes());
        bomb_gif.extend_from_slice(&65535_u16.to_le_bytes());
        bomb_gif.extend_from_slice(&[0, 2, 2, 0x4C, 1, 0, 0x3B]);

        for data in [
            &large[..],
            &bomb_png[..],
            &bomb_gif[..],
            b"<svg></svg>",
            b"plain",
        ] {
            assert!(room.put(&digest(data), data).is_err());
        }
        assert!(
            room.put(&digest(&tagged_gif(b"different")), &tagged_gif(b"original"))
                .is_err()
        );
        assert_eq!(account_stats(root.path())?.cached_count, 0);

        // Pre-existing bomb already on disk (even with matching SHA-256) must be refused on read.
        let bomb_hash = digest(&bomb_png);
        let bomb_path = room
            .path_for(&bomb_hash)
            .expect("valid hash should yield path");
        crate::private_storage::atomic_write(&bomb_path, &bomb_png)?;
        assert!(room.get_bytes(&bomb_hash)?.is_none());
        Ok(())
    }

    #[test]
    fn room_count_and_account_size_limits_survive_reopening() -> Result<()> {
        let root = tempfile::tempdir()?;
        let room = RoomEmojiCache::new(root.path(), "!room:server");
        for n in 0..MAX_ROOM_BLOBS {
            let data = tagged_gif(format!("n{n}").as_bytes());
            room.put(&digest(&data), &data)?;
        }
        let reopened = RoomEmojiCache::new(root.path(), "!room:server");
        assert_eq!(reopened.available_slots()?, 0);
        let image = tagged_gif(b"extra");
        assert!(reopened.put(&digest(&image), &image).is_err());
        let other = RoomEmojiCache::new(root.path(), "!other:server");
        let second = tagged_gif(b"different");
        assert!(other.put(&digest(&image), &image)?);
        let existing = fs::OpenOptions::new().write(true).open(
            other
                .path_for(&digest(&image))
                .expect("valid hash should yield path"),
        )?;
        existing.set_len(MAX_ACCOUNT_BYTES)?;
        assert_eq!(other.available_slots()?, 0);
        assert!(other.put(&digest(&second), &second).is_err());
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
            let data = png_of_exact_size(size);
            let hash = digest(&data);
            assert!(room.put(&hash, &data)?);
            assert_eq!(room.get_bytes(&hash)?.map(|b| b.len()), Some(size));
        }

        let oversized = png_of_exact_size(MAX_BLOB_BYTES + 1);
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
        let overlong_id = format!("mxc://example.org/{}", "e".repeat(256));
        let err = fetch_emoticon_media(&client, &overlong_id)
            .await
            .expect_err("overlong MXC media_id must be rejected");
        assert_eq!(err.to_string(), "Invalid emoji media URL");
        Ok(())
    }

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(45);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13_u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(&0_u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&[0xae, 0x42, 0x60, 0x82]);
        out
    }

    fn gif_bytes(width: u16, height: u16) -> Vec<u8> {
        let mut out = Vec::with_capacity(30);
        out.extend_from_slice(b"GIF89a");
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&[0, 0, 0]);
        out.push(0x2C);
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&[0x00, 0x02, 0x02, 0x4C, 0x01, 0x00, 0x3B]);
        out
    }

    fn webp_vp8l_bytes(width: u32, height: u32) -> Vec<u8> {
        let bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
        let mut out = Vec::with_capacity(26);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&18_u32.to_le_bytes());
        out.extend_from_slice(b"WEBP");
        out.extend_from_slice(b"VP8L");
        out.extend_from_slice(&5_u32.to_le_bytes());
        out.push(0x2f);
        out.extend_from_slice(&bits.to_le_bytes());
        out.push(0x00);
        out
    }

    fn jpeg_bytes(width: u16, height: u16) -> Vec<u8> {
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 8];
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&[1, 1, 0x11, 0, 0xFF, 0xD9]);
        out
    }

    #[tokio::test]
    async fn fetch_request_configures_fifteen_second_timeout() -> Result<()> {
        use matrix_sdk::{
            media::MediaThumbnailSettings,
            ruma::{
                MxcUri,
                api::{MatrixVersion, client::media::get_content_thumbnail::v3::Method},
                uint,
            },
        };

        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .build()
            .await;
        let mxc = <&MxcUri>::from("mxc://example.org/timeout_check");
        let request = build_emoticon_fetch_request(&client, mxc).await?;
        assert_eq!(request.timeout(), Some(&Duration::from_secs(15)));

        let settings = MediaThumbnailSettings::with_method(Method::Scale, uint!(64), uint!(64));
        let thumb_request = build_emoticon_thumbnail_fetch_request(&client, mxc, &settings).await?;
        assert_eq!(thumb_request.timeout(), Some(&Duration::from_secs(15)));
        assert!(
            thumb_request
                .url()
                .path()
                .ends_with("/_matrix/client/v1/media/thumbnail/example.org/timeout_check")
        );

        let legacy_client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_10])
            .build()
            .await;
        let legacy_thumb =
            build_emoticon_thumbnail_fetch_request(&legacy_client, mxc, &settings).await?;
        assert_eq!(legacy_thumb.timeout(), Some(&Duration::from_secs(15)));
        assert!(
            legacy_thumb
                .url()
                .path()
                .ends_with("/_matrix/media/v3/thumbnail/example.org/timeout_check")
        );
        Ok(())
    }

    #[tokio::test]
    async fn interactive_semaphore_is_isolated_from_background_downloads() -> Result<()> {
        use matrix_sdk::ruma::api::MatrixVersion;
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .build()
            .await;
        let png = png_bytes(32, 32);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/bg_isolated",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png.clone()))
            .expect(1)
            .mount(&server)
            .await;

        // Exhaust all interactive emoticon download permits; background fetch must still proceed.
        let _held = INTERACTIVE_EMOTICON_DOWNLOADS
            .acquire_many(4)
            .await
            .map_err(anyhow::Error::from)?;
        let (fetched, mime) = tokio::time::timeout(
            Duration::from_secs(5),
            fetch_emoticon_media(&client, "mxc://example.org/bg_isolated"),
        )
        .await
        .expect("background download must not be starved by interactive permits")?;
        assert_eq!(fetched, png);
        assert_eq!(mime, "image/png");
        Ok(())
    }

    #[tokio::test]
    async fn fetch_enforces_size_mime_and_dimension_guards_over_http() -> Result<()> {
        use matrix_sdk::{
            media::MediaThumbnailSettings,
            ruma::{
                api::{MatrixVersion, client::media::get_content_thumbnail::v3::Method},
                uint,
            },
        };
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{method, path},
        };

        let server = matrix_sdk::test_utils::mocks::MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .server_versions(vec![MatrixVersion::V1_11])
            .build()
            .await;

        // 1. Valid raster formats succeed and return detected MIME.
        for (id, body, expected_mime) in [
            ("valid_png", png_bytes(64, 64), "image/png"),
            ("valid_gif", gif_bytes(64, 64), "image/gif"),
            ("valid_webp", webp_vp8l_bytes(64, 64), "image/webp"),
            ("valid_jpeg", jpeg_bytes(64, 64), "image/jpeg"),
        ] {
            Mock::given(method("GET"))
                .and(path(format!(
                    "/_matrix/client/v1/media/download/example.org/{id}"
                )))
                .respond_with(ResponseTemplate::new(200).set_body_bytes(body.clone()))
                .expect(1)
                .mount(&server)
                .await;

            let (fetched, mime) =
                fetch_emoticon_media(&client, &format!("mxc://example.org/{id}")).await?;
            assert_eq!(fetched, body);
            assert_eq!(mime, expected_mime);
        }

        // 2. Non-raster payloads (SVG, HTML, MP4) are rejected.
        for (id, body) in [
            (
                "bad_svg",
                b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec(),
            ),
            ("bad_html", b"<!DOCTYPE html><html></html>".to_vec()),
            (
                "bad_mp4",
                b"\x00\x00\x00\x14ftypisom\x00\x00\x02\x00isom".to_vec(),
            ),
        ] {
            Mock::given(method("GET"))
                .and(path(format!(
                    "/_matrix/client/v1/media/download/example.org/{id}"
                )))
                .respond_with(ResponseTemplate::new(200).set_body_bytes(body))
                .expect(1)
                .mount(&server)
                .await;

            let err = fetch_emoticon_media(&client, &format!("mxc://example.org/{id}"))
                .await
                .expect_err("non-raster payload must be rejected");
            assert_eq!(err.to_string(), "Unsupported emoji image");
        }

        // 3. Decompression-bomb dimensions across PNG, GIF, WebP, JPEG are rejected.
        for (id, body) in [
            ("bomb_png", png_bytes(10_000, 10_000)),
            ("bomb_gif", gif_bytes(2001, 2000)),
            ("bomb_webp", webp_vp8l_bytes(4097, 1)),
            ("bomb_jpeg", jpeg_bytes(10_000, 10_000)),
        ] {
            Mock::given(method("GET"))
                .and(path(format!(
                    "/_matrix/client/v1/media/download/example.org/{id}"
                )))
                .respond_with(ResponseTemplate::new(200).set_body_bytes(body))
                .expect(1)
                .mount(&server)
                .await;

            let err = fetch_emoticon_media(&client, &format!("mxc://example.org/{id}"))
                .await
                .expect_err("decompression bomb must be rejected");
            assert_eq!(err.to_string(), "Unsupported emoji image dimensions");
        }

        // 4. Payloads exceeding 8 MiB are rejected.
        let oversized = png_of_exact_size(MAX_BLOB_BYTES + 1);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/download/example.org/too_big",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(oversized))
            .expect(1)
            .mount(&server)
            .await;

        fetch_emoticon_media(&client, "mxc://example.org/too_big")
            .await
            .expect_err("payload over 8 MiB must be rejected");

        // 5. Interactive thumbnail fetch enforces the same MIME/dimension/size limits.
        let settings = MediaThumbnailSettings::with_method(Method::Scale, uint!(64), uint!(64));
        let thumb_png = png_bytes(64, 64);
        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/example.org/good_thumb",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(thumb_png.clone()))
            .expect(1)
            .mount(&server)
            .await;
        let (fetched_thumb, thumb_mime) = fetch_interactive_emoticon_thumbnail(
            &client,
            "mxc://example.org/good_thumb",
            &settings,
        )
        .await?;
        assert_eq!(fetched_thumb, thumb_png);
        assert_eq!(thumb_mime, "image/png");

        Mock::given(method("GET"))
            .and(path(
                "/_matrix/client/v1/media/thumbnail/example.org/bomb_thumb",
            ))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(png_bytes(10_000, 10_000)))
            .expect(1)
            .mount(&server)
            .await;
        let err = fetch_interactive_emoticon_thumbnail(
            &client,
            "mxc://example.org/bomb_thumb",
            &settings,
        )
        .await
        .expect_err("decompression-bomb thumbnail must be rejected");
        assert_eq!(err.to_string(), "Unsupported emoji image dimensions");

        Ok(())
    }
}

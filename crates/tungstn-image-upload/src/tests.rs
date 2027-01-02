use super::*;

pub(super) fn engine() -> PathBuf {
    let binary = if cfg!(windows) { "exiv2.exe" } else { "exiv2" };
    if let Some(target_dir) = std::env::var_os("CARGO_TARGET_DIR").filter(|v| !v.is_empty()) {
        let candidate = PathBuf::from(target_dir)
            .join("debug/image-tools/bin")
            .join(binary);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/debug/image-tools/bin")
        .join(binary)
}

#[tokio::test]
async fn private_fixtures_preserve_rendering_and_remove_metadata() {
    let mut names: Vec<String> = [
        "private.jpeg",
        "private.png",
        "private.webp",
        "outside-exif.jpeg",
        "outside-exif.png",
        "outside-exif.webp",
        "progressive.jpeg",
        "adobe-extended.jpeg",
        "arot-restarts.jpeg",
        "cmyk.jpeg",
        "lossless.webp",
        "animated.webp",
        "animated.png",
        "indexed.png",
        "16bit.png",
        "plain.jpeg",
        "plain.png",
        "content-credentials.png",
        "content-credentials.jpeg",
        "content-credentials-multipart.jpeg",
        "content-credentials.webp",
        "content-credentials-animated.webp",
        "hdr-pq.png",
        "hdr-hlg.png",
        "color-p3.png",
        "hdr-animated.png",
        "histogram.png",
        "suggested-palettes.png",
        "private.tiff",
        "plain.tiff",
        "plain.webp",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    for format in ["jpeg", "png", "webp", "tiff"] {
        for orientation in 1..=8 {
            names.push(format!("orientation-{orientation}.{format}"));
        }
    }
    let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for entry in std::fs::read_dir(&fixtures).expect("legacy fixtures") {
        let name = entry
            .expect("fixture entry")
            .file_name()
            .into_string()
            .expect("fixture name");
        if name.starts_with("bmp-") || name.starts_with("tiff-") {
            names.push(name);
        }
    }
    names.sort();
    for name in names {
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(&name);
        let bytes = std::fs::read(&source).expect("fixture");
        let source_before = bytes.clone();
        let prepared = prepare(bytes, "image/gif", Some(engine()))
            .await
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
        assert_eq!(prepared.disposition, Disposition::Sanitized);
        assert_eq!(
            prepared.mime_type,
            format!("image/{}", name.rsplit('.').next().expect("extension")),
            "{name}"
        );
        assert!(
            !prepared.bytes.windows(7).any(|w| w == b"PRIVATE"),
            "{name}"
        );
        let again = prepare(
            prepared.bytes.clone(),
            "application/octet-stream",
            Some(engine()),
        )
        .await
        .expect("repeat preparation");
        assert_eq!(again.bytes, prepared.bytes, "{name}: idempotent");
        let report = prepared.metadata_removal.as_ref().expect("metadata report");
        let repeated = again.metadata_removal.expect("repeated report");
        assert_eq!(
            repeated.removed_count, 0,
            "{name}: nothing removed on repeat"
        );
        assert!(repeated.details.is_empty());
        assert!(!repeated.truncated);
        assert_eq!(repeated.retained_count, report.retained_count, "{name}");
        // Native rewriting may move the Adobe header relative to the ICC
        // profile. Reporting order may follow it; all retained values remain.
        let mut original_lines: Vec<_> = report.retained_details.lines().collect();
        let mut repeated_lines: Vec<_> = repeated.retained_details.lines().collect();
        original_lines.sort_unstable();
        repeated_lines.sort_unstable();
        assert_eq!(repeated_lines, original_lines, "{name}");
        assert_eq!(
            std::fs::read(&source).expect("source still exists"),
            source_before
        );
        if let Some(output) = std::env::var_os("TUNGSTN_IMAGE_QUALIFICATION_OUTPUT") {
            std::fs::create_dir_all(&output).expect("output directory");
            std::fs::write(PathBuf::from(output).join(&name), &prepared.bytes)
                .expect("qualification output");
        }
        if let Some(output) = std::env::var_os("TUNGSTN_IMAGE_QUALIFICATION_REPORTS") {
            std::fs::create_dir_all(&output).expect("report directory");
            std::fs::write(PathBuf::from(output).join(format!("{name}.metadata-preview.txt")),
                format!("{name}\nSource: {} bytes\nPrepared: {} bytes\nMIME: {}\n\nRemoved: {}\n{}\nPreview shortened: {}\n\nKept: {}\n{}\nPreview shortened: {}\n",
                    source_before.len(), prepared.bytes.len(), prepared.mime_type, report.removed_count,
                    report.details, report.truncated, report.retained_count, report.retained_details, report.retained_truncated))
                .expect("manual metadata report");
        }
    }
}

#[tokio::test]
async fn gif_exception_requires_genuine_content_and_is_identical() {
    let bytes = include_bytes!("../tests/fixtures/plain.gif").to_vec();
    let prepared = prepare(bytes.clone(), "application/octet-stream", None)
        .await
        .expect("GIF");
    assert_eq!(prepared.bytes, bytes);
    assert_eq!(prepared.mime_type, "image/gif");
    assert_eq!(prepared.disposition, Disposition::UnchangedGif);
    assert_eq!(
        prepared.metadata_removal.expect("GIF report").removed_count,
        0
    );
    assert_eq!(
        prepare(b"GIF89afake".to_vec(), "image/gif", None)
            .await
            .expect_err("fake GIF rejected"),
        PreparationError::Invalid
    );
}

#[tokio::test]
async fn unsupported_images_never_use_the_non_image_path() {
    for bytes in [
        b"II+\0fake".as_slice(),
        b"\xff\x0a",
        b"\0\0\0\x18ftypavif\0\0\0\0mif1avif",
        b"\0\0\0\x18ftypheic\0\0\0\0mif1heic",
    ] {
        assert_eq!(
            prepare(bytes.to_vec(), "application/octet-stream", None)
                .await
                .expect_err("unsupported content rejected"),
            PreparationError::Unsupported
        );
    }
    assert_eq!(
        prepare(b"not a GIF".to_vec(), "image/gif", None)
            .await
            .expect_err("declared image rejected"),
        PreparationError::Unsupported
    );
    let bytes = b"ordinary attachment".to_vec();
    let prepared = prepare(bytes.clone(), "text/plain", None)
        .await
        .expect("non image");
    assert_eq!(prepared.bytes, bytes);
    assert_eq!(prepared.disposition, Disposition::NonImage);
    assert!(prepared.metadata_removal.is_none());
}

#[tokio::test]
async fn unqualified_jpeg_rendering_extensions_are_blocked_before_cleanup() {
    // These signatures share APP markers with removable metadata. Some need
    // auxiliary image data or undocumented display semantics to render fully.
    for (marker, signature) in [
        (0xe2, b"MPF\0".as_slice()),
        (0xe3, b"_JPSJPS_"),
        (0xe8, b"SPIFF\0"),
        (0xea, b"AROT\0\0"),
        (0xeb, b"JP"),
        (0xeb, b"HDR_RI "),
        (0xed, b"Adobe_CM"),
    ] {
        let mut source = vec![0xff, 0xd8, 0xff, marker];
        source.extend(((signature.len() + 18) as u16).to_be_bytes());
        source.extend(signature);
        source.extend([0; 16]);
        source.extend(&include_bytes!("../tests/fixtures/plain.jpeg")[2..]);
        assert_eq!(
            prepare(source, "image/jpeg", Some(engine()))
                .await
                .expect_err("unqualified rendering extension must not be stripped"),
            PreparationError::Unsupported,
            "APP{}: {signature:?}",
            marker - 0xe0
        );
    }
}

fn arot_fixture_parts() -> (&'static [u8], &'static [u8]) {
    let jpeg = include_bytes!("../tests/fixtures/arot-restarts.jpeg");
    assert_eq!(&jpeg[..4], b"\xff\xd8\xff\xea");
    let length = u16::from_be_bytes([jpeg[4], jpeg[5]]) as usize;
    jpeg[2..].split_at(2 + length)
}

fn arot_marker_with_padding(marker: &[u8], padding_len: usize) -> Vec<u8> {
    assert!(marker.ends_with(&[0; 6]));
    let mut resized = marker[..marker.len() - 6].to_vec();
    resized.resize(resized.len() + padding_len, 0);
    let length = (resized.len() - 2) as u16;
    resized[2..4].copy_from_slice(&length.to_be_bytes());
    resized
}

#[tokio::test]
async fn verified_arot_table_survives_jpeg_metadata_removal() {
    let (marker, rest) = arot_fixture_parts();
    for padding_len in [0, 6, 14, 64] {
        let marker = arot_marker_with_padding(marker, padding_len);
        let jpeg = [b"\xff\xd8".as_slice(), &marker, rest].concat();
        let prepared = prepare(jpeg, "image/jpeg", Some(engine()))
            .await
            .expect("verified AROT");
        assert!(prepared.bytes.windows(marker.len()).any(|w| w == marker));
        let report = prepared.metadata_removal.expect("JPEG metadata report");
        assert!(report.retained_details.contains("JPEG.AROT"));
        assert!(report.details.contains("PRIVATE"));
        assert!(!prepared.bytes.windows(7).any(|w| w == b"PRIVATE"));
    }
}

#[test]
fn arot_requires_one_table_matching_every_restart_of_a_single_scan() {
    let (marker, rest) = arot_fixture_parts();
    let soi = b"\xff\xd8".as_slice();
    let reject = |parts: &[&[u8]]| {
        assert!(matches!(
            container::inspect(&parts.concat(), container::Format::Jpeg, false),
            Err(PreparationError::Unsupported)
        ));
    };
    // Change the identifier suffix, count, first offset and padding in turn.
    for index in [9, 13, 14, marker.len() - 1] {
        let mut wrong = marker.to_vec();
        wrong[index] ^= 1;
        reject(&[soi, &wrong, rest]);
    }
    let padded_14 = arot_marker_with_padding(marker, 14);
    for index in [padded_14.len() - 14, padded_14.len() - 1] {
        let mut wrong = padded_14.clone();
        wrong[index] ^= 1;
        reject(&[soi, &wrong, rest]);
    }
    let over_padded = arot_marker_with_padding(marker, 65);
    reject(&[soi, &over_padded, rest]);
    reject(&[soi, marker, marker, rest]);
    let (before_eoi, eoi) = rest.split_at(rest.len() - 2);
    reject(&[soi, before_eoi, marker, eoi]);

    let sos = rest
        .windows(2)
        .rposition(|w| w == b"\xff\xda")
        .expect("SOS");
    let scan = sos + 2 + u16::from_be_bytes([rest[sos + 2], rest[sos + 3]]) as usize;
    let first_restart = rest[scan..]
        .windows(2)
        .position(|w| w == b"\xff\xd0")
        .expect("RST0")
        + scan;
    let mut wrong_sequence = rest.to_vec();
    wrong_sequence[first_restart + 1] = 0xd1;
    reject(&[soi, marker, &wrong_sequence]);
    reject(&[soi, marker, before_eoi, &rest[sos..]]);
    // Ending after the first interval leaves entries without matching markers.
    reject(&[soi, marker, &rest[..first_restart + 2], eoi]);

    let dri = rest[..sos]
        .windows(4)
        .rposition(|w| w == b"\xff\xdd\0\x04")
        .expect("DRI");
    reject(&[soi, marker, &rest[..dri], &rest[dri + 6..]]);
}

#[tokio::test]
async fn missing_engine_fails_closed() {
    let bytes = include_bytes!("../tests/fixtures/plain.jpeg").to_vec();
    assert_eq!(
        prepare(bytes, "image/jpeg", Some(PathBuf::from("/missing/exiv2")))
            .await
            .expect_err("missing tool rejected"),
        PreparationError::Unavailable
    );
}

#[test]
fn malformed_containers_and_image_limits_fail_closed() {
    for (bytes, format) in [
        (
            include_bytes!("../tests/fixtures/plain.jpeg").as_slice(),
            container::Format::Jpeg,
        ),
        (
            include_bytes!("../tests/fixtures/plain.png").as_slice(),
            container::Format::Png,
        ),
        (
            include_bytes!("../tests/fixtures/plain.webp").as_slice(),
            container::Format::Webp,
        ),
    ] {
        for length in [0, 4, bytes.len() / 2, bytes.len() - 1] {
            assert!(container::inspect(&bytes[..length], format, false).is_err());
        }
        let mut trailing = bytes.to_vec();
        trailing.extend(b"PRIVATE-TRAILER");
        assert!(container::inspect(&trailing, format, false).is_err());
        assert_eq!(
            check_input_size(
                bytes,
                "application/octet-stream",
                MAX_IMAGE_BYTES as u64 + 1
            ),
            Err(PreparationError::TooLarge)
        );
    }
    let mut png = include_bytes!("../tests/fixtures/plain.png").to_vec();
    png[30] ^= 1;
    assert!(
        container::inspect(&png, container::Format::Png, false).is_err(),
        "CRC corruption"
    );
    png[24] = 16; // 16-bit indexed color is not a PNG variant.
    png[25] = 3;
    let crc = crc32fast::hash(&png[12..29]);
    png[29..33].copy_from_slice(&crc.to_be_bytes());
    assert!(
        container::inspect(&png, container::Format::Png, false).is_err(),
        "invalid color type/bit depth even with a valid CRC"
    );
    assert!(check_input_size(b"a document", "application/pdf", MAX_IMAGE_BYTES as u64 * 2).is_ok());
}

#[tokio::test]
async fn invalid_or_conflicting_orientation_is_rejected() {
    let directory = tempfile::tempdir().expect("fixture directory");
    let path = directory.path().join("image.jpg");
    for command in [
        "set Exif.Image.Orientation Short 0",
        "set Exif.Image.Orientation Short 9",
        "set Xmp.tiff.Orientation XmpText 3",
    ] {
        std::fs::write(&path, include_bytes!("../tests/fixtures/private.jpeg")).expect("fixture");
        let status = std::process::Command::new(engine())
            .args(["-M", command])
            .arg(&path)
            .status()
            .expect("fixture metadata");
        assert!(status.success());
        let error = prepare(
            std::fs::read(&path).expect("read fixture"),
            "image/jpeg",
            Some(engine()),
        )
        .await
        .expect_err("ambiguous orientation rejected");
        assert!(matches!(
            error,
            PreparationError::Invalid | PreparationError::Unsupported
        ));
    }
}

#[tokio::test]
async fn cancellation_removes_queued_work_without_starting_a_process() {
    let limiter = Arc::new(PreparationLimiter::new(MAX_ACTIVE_JOBS, MAX_ADMITTED_JOBS));
    let permit = limiter
        .jobs
        .acquire_many(MAX_ACTIVE_JOBS as u32)
        .await
        .expect("hold workers");
    let token = CancellationToken::new();
    let cancellation = token.clone();
    let task_limiter = Arc::clone(&limiter);
    let task = tokio::spawn(cancellable_upload(token, async move {
        task_limiter
            .prepare_cancellable(
                include_bytes!("../tests/fixtures/plain.jpeg").to_vec(),
                "image/jpeg",
                None,
            )
            .await
    }));
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while limiter.admission.available_permits() == MAX_ADMITTED_JOBS {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("queued task acquired admission");
    cancellation.cancel();
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("cancelled queue")
            .expect("task")
            .expect_err("queued preparation cancelled"),
        PreparationError::Cancelled
    );
    assert_eq!(limiter.admission.available_permits(), MAX_ADMITTED_JOBS);
    drop(permit);
}

#[tokio::test]
async fn admission_limit_returns_busy_and_recovers_after_release() {
    let limiter = Arc::new(PreparationLimiter::new(1, 2));
    let plain_jpeg = include_bytes!("../tests/fixtures/plain.jpeg").to_vec();
    let worker_permit = limiter.jobs.acquire().await.expect("hold worker");

    let first_limiter = Arc::clone(&limiter);
    let first_bytes = plain_jpeg.clone();
    let queued_first = tokio::spawn(async move {
        first_limiter
            .prepare(first_bytes, "image/jpeg", Some(engine()))
            .await
    });
    let second_limiter = Arc::clone(&limiter);
    let second_bytes = plain_jpeg.clone();
    let queued_second = tokio::spawn(async move {
        second_limiter
            .prepare(second_bytes, "image/jpeg", Some(engine()))
            .await
    });

    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while limiter.admission.available_permits() > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("queued tasks fill admission");

    assert_eq!(
        limiter
            .prepare(plain_jpeg.clone(), "image/jpeg", Some(engine()))
            .await
            .expect_err("full admission returns Busy"),
        PreparationError::Busy
    );

    queued_first.abort();
    queued_second.abort();
    assert!(
        queued_first
            .await
            .expect_err("first queued task aborted")
            .is_cancelled()
    );
    assert!(
        queued_second
            .await
            .expect_err("second queued task aborted")
            .is_cancelled()
    );
    assert_eq!(limiter.admission.available_permits(), 2);
    drop(worker_permit);

    let prepared = limiter
        .prepare(plain_jpeg, "image/jpeg", Some(engine()))
        .await
        .expect("preparation recovers after release");
    assert_eq!(prepared.disposition, Disposition::Sanitized);
    assert_eq!(limiter.admission.available_permits(), 2);
    assert_eq!(limiter.jobs.available_permits(), 1);
}

fn extract_webp_chunk(webp: &[u8], target: &[u8; 4]) -> Vec<u8> {
    let mut at = 12;
    while at < webp.len() {
        let kind = &webp[at..at + 4];
        let len = u32::from_le_bytes(
            webp[at + 4..at + 8]
                .try_into()
                .expect("4-byte WebP chunk length"),
        ) as usize;
        let end = at + 8 + len + (len & 1);
        if kind == target {
            return webp[at..end].to_vec();
        }
        at = end;
    }
    panic!("chunk {target:?} not found");
}

fn wrap_simple_webp(chunk: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(12 + chunk.len());
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&((4 + chunk.len()) as u32).to_le_bytes());
    bytes.extend_from_slice(b"WEBP");
    bytes.extend_from_slice(chunk);
    bytes
}

#[tokio::test]
async fn simple_webp_without_vp8x_sanitizes_and_is_idempotent() {
    let simple_vp8 = wrap_simple_webp(&extract_webp_chunk(
        include_bytes!("../tests/fixtures/plain.webp"),
        b"VP8 ",
    ));
    let simple_vp8l_alpha = wrap_simple_webp(&extract_webp_chunk(
        include_bytes!("../tests/fixtures/lossless.webp"),
        b"VP8L",
    ));
    // Valid 1x1 opaque VP8L bitstream (width=1, height=1, alpha_is_used=0, version=0).
    let simple_vp8l_opaque = wrap_simple_webp(
        b"VP8L\x11\x00\x00\x00\x2f\x00\x00\x00\x00\x07\x50\x8a\x2a\xd4\xa3\xff\x81\x88\xe8\x7f\x00\x00",
    );
    for (name, bytes) in [
        ("simple VP8", simple_vp8.clone()),
        ("simple VP8L alpha", simple_vp8l_alpha),
        ("simple VP8L opaque", simple_vp8l_opaque),
    ] {
        let prepared = prepare(bytes, "image/webp", Some(engine()))
            .await
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
        assert_eq!(prepared.disposition, Disposition::Sanitized, "{name}");
        assert_eq!(prepared.mime_type, "image/webp", "{name}");
        let report = prepared.metadata_removal.as_ref().expect("metadata report");
        assert_eq!(report.removed_count, 0, "{name}");
        let again = prepare(
            prepared.bytes.clone(),
            "application/octet-stream",
            Some(engine()),
        )
        .await
        .unwrap_or_else(|e| panic!("{name} repeat: {e:?}"));
        assert_eq!(again.bytes, prepared.bytes, "{name}: idempotent");
    }

    // Extra chunk without VP8X must remain rejected as invalid.
    let mut invalid_extra = simple_vp8.clone();
    invalid_extra.extend_from_slice(b"EXIF\x04\0\0\0test");
    let size = (invalid_extra.len() - 8) as u32;
    invalid_extra[4..8].copy_from_slice(&size.to_le_bytes());
    assert!(matches!(
        container::inspect(&invalid_extra, container::Format::Webp, false),
        Err(PreparationError::Invalid)
    ));

    // Corrupted VP8 start code without VP8X must be rejected as invalid.
    let mut bad_vp8 = simple_vp8;
    bad_vp8[23] ^= 0xff;
    assert!(matches!(
        container::inspect(&bad_vp8, container::Format::Webp, false),
        Err(PreparationError::Invalid)
    ));
}

#[tokio::test]
async fn skip_stripping_policy_preserves_bytes_and_validates_required_images() {
    let avif = b"\0\0\0\x18ftypavif\0\0\0\0mif1avif".to_vec();
    let bypassed = prepare_image_upload_with_policy(
        avif.clone(),
        "image/avif",
        ImageMetadataPolicy::SkipStripping,
    )
    .await
    .expect("explicit bypass allows unsupported image format");
    assert_eq!(bypassed.bytes, avif);
    assert_eq!(bypassed.mime_type, "image/avif");
    assert_eq!(bypassed.disposition, Disposition::Skipped);
    assert!(bypassed.metadata_removal.is_none());

    let required = prepare_required_image_with_policy(
        avif.clone(),
        "image/avif",
        ImageMetadataPolicy::SkipStripping,
    )
    .await
    .expect("explicit bypass allows required image MIME");
    assert_eq!(required.bytes, avif);
    assert_eq!(required.mime_type, "image/avif");
    assert_eq!(required.disposition, Disposition::Skipped);
    assert!(required.metadata_removal.is_none());

    assert_eq!(
        prepare_required_image_with_policy(
            Vec::new(),
            "image/jpeg",
            ImageMetadataPolicy::SkipStripping
        )
        .await
        .expect_err("empty image rejected even when skipping stripping"),
        PreparationError::Invalid
    );
    assert_eq!(
        prepare_required_image_with_policy(
            b"not an image".to_vec(),
            "text/plain",
            ImageMetadataPolicy::SkipStripping,
        )
        .await
        .expect_err("non-image MIME rejected on required image route"),
        PreparationError::Unsupported
    );
}

#[test]
fn inspect_prefix_distinguishes_buffered_images_from_streamable_non_images() {
    let mp4_prefix = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2";
    assert!(
        !inspect_prefix_for_preparation(mp4_prefix, "video/mp4", 512 * 1024 * 1024)
            .expect("large MP4 video should stream without image preparation")
    );
    assert!(
        !inspect_prefix_for_preparation(b"plain text", "text/plain", 1024 * 1024 * 1024)
            .expect("large text file should stream without image preparation")
    );
    assert!(
        inspect_prefix_for_preparation(b"\xff\xd8\xff\xe0", "image/jpeg", 1024)
            .expect("small JPEG requires image preparation")
    );
    assert_eq!(
        inspect_prefix_for_preparation(
            b"\xff\xd8\xff\xe0",
            "image/jpeg",
            (MAX_IMAGE_BYTES as u64) + 1
        )
        .expect_err("oversized JPEG rejected under Strip policy"),
        PreparationError::TooLarge
    );
    let avif = b"\x00\x00\x00\x18ftypavif\x00\x00\x00\x00mif1avif";
    assert_eq!(
        inspect_prefix_for_preparation(avif, "image/avif", 1024)
            .expect_err("unsupported image rejected during prefix inspection"),
        PreparationError::Unsupported
    );
}

fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = (data.len() as u32).to_be_bytes().to_vec();
    chunk.extend(kind);
    chunk.extend(data);
    chunk.extend(crc32fast::hash(&chunk[4..]).to_be_bytes());
    chunk
}

fn insert_png_chunks_before_idat(base: &[u8], extra: &[Vec<u8>]) -> Vec<u8> {
    let mut at = 8;
    while at < base.len() {
        let len = u32::from_be_bytes(base[at..at + 4].try_into().expect("len")) as usize;
        if &base[at + 4..at + 8] == b"IDAT" {
            break;
        }
        at += 12 + len;
    }
    let mut out = base[..at].to_vec();
    for chunk in extra {
        out.extend_from_slice(chunk);
    }
    out.extend_from_slice(&base[at..]);
    out
}

#[tokio::test]
async fn kde_spectacle_png_with_empty_itxt_sanitizes_and_reports_metadata() {
    use std::io::Write;

    let mut compressed_profile = Vec::new();
    {
        let mut encoder = flate2::write::ZlibEncoder::new(
            &mut compressed_profile,
            flate2::Compression::default(),
        );
        encoder
            .write_all(b"fake-srgb-icc-profile-payload")
            .expect("compress profile");
        encoder.finish().expect("finish zlib");
    }
    let mut iccp = b"sRGB\0\0".to_vec();
    iccp.extend_from_slice(&compressed_profile);

    // `plain.png` already includes a valid `pHYs` chunk.
    let source = insert_png_chunks_before_idat(
        include_bytes!("../tests/fixtures/plain.png"),
        &[
            png_chunk(b"iCCP", &iccp),
            png_chunk(b"tEXt", b"logicalX\x00790"),
            png_chunk(b"tEXt", b"logicalY\x00152.857"),
            png_chunk(b"iTXt", b"subGeometryList\0\0\0UTF-8\0subGeometryList\0"),
        ],
    );

    let original = container::inspect(&source, container::Format::Png, false).expect("original");
    let prepared = prepare(source, "image/png", Some(engine()))
        .await
        .expect("KDE Spectacle PNG should sanitize cleanly");
    assert_eq!(prepared.disposition, Disposition::Sanitized);
    assert_eq!(prepared.mime_type, "image/png");

    let cleaned =
        container::inspect(&prepared.bytes, container::Format::Png, false).expect("cleaned");
    assert_eq!(original.rendering, cleaned.rendering);
    assert!(!prepared.bytes.windows(4).any(|w| w == b"tEXt"));
    assert!(!prepared.bytes.windows(4).any(|w| w == b"iTXt"));
    assert!(prepared.bytes.windows(4).any(|w| w == b"iCCP"));
    assert!(prepared.bytes.windows(4).any(|w| w == b"pHYs"));

    let report = prepared.metadata_removal.expect("metadata report");
    assert_eq!(report.removed_count, 3);
    assert!(report.details.contains("PNG.tEXt.logicalX: 790"));
    assert!(report.details.contains("PNG.tEXt.logicalY: 152.857"));
    assert!(
        report
            .details
            .contains("PNG.iTXt.subGeometryList [UTF-8; subGeometryList]:")
    );
    assert!(report.retained_details.contains("PNG.ICC_PROFILE"));
    assert!(report.retained_details.contains("PNG.pHYs"));

    let again = prepare(prepared.bytes.clone(), "image/png", Some(engine()))
        .await
        .expect("repeat preparation");
    assert_eq!(again.bytes, prepared.bytes);
    assert_eq!(
        again.metadata_removal.expect("repeat report").removed_count,
        0
    );
}

#[tokio::test]
async fn png_empty_text_variants_and_carrier_security_invariants() {
    use std::io::Write;

    let mut empty_zlib = Vec::new();
    {
        let mut encoder =
            flate2::write::ZlibEncoder::new(&mut empty_zlib, flate2::Compression::default());
        encoder.write_all(b"").expect("compress empty");
        encoder.finish().expect("finish empty zlib");
    }
    let mut ztxt_empty = b"CompressedNote\0\0".to_vec();
    ztxt_empty.extend_from_slice(&empty_zlib);
    let mut itxt_compressed_empty = b"CompressedIntl\0\x01\0\0\0".to_vec();
    itxt_compressed_empty.extend_from_slice(&empty_zlib);

    // 1. Valid empty PNG text variants (minimal iTXt, empty tEXt, empty zTXt, empty compressed iTXt).
    let variants = insert_png_chunks_before_idat(
        include_bytes!("../tests/fixtures/plain.png"),
        &[
            png_chunk(b"iTXt", b"Comment\0\0\0\0\0"),
            png_chunk(b"tEXt", b"EmptyNote\0"),
            png_chunk(b"zTXt", &ztxt_empty),
            png_chunk(b"iTXt", &itxt_compressed_empty),
        ],
    );
    let prepared = prepare(variants, "image/png", Some(engine()))
        .await
        .expect("valid empty PNG text chunks should sanitize");
    assert_eq!(prepared.disposition, Disposition::Sanitized);
    assert_eq!(prepared.metadata_removal.expect("report").removed_count, 4);

    // 2. Empty iTXt combined with EXIF orientation keeps orientation while stripping private metadata.
    let oriented_with_empty_itxt = insert_png_chunks_before_idat(
        include_bytes!("../tests/fixtures/orientation-6.png"),
        &[png_chunk(
            b"iTXt",
            b"subGeometryList\0\0\0UTF-8\0subGeometryList\0",
        )],
    );
    let prepared = prepare(oriented_with_empty_itxt, "image/png", Some(engine()))
        .await
        .expect("oriented PNG with empty iTXt should sanitize");
    let report = prepared.metadata_removal.expect("orientation report");
    assert!(report.retained_details.contains("Exif.Image.Orientation"));
    assert!(report.details.contains("PNG.iTXt.subGeometryList"));
    assert!(!prepared.bytes.windows(7).any(|w| w == b"PRIVATE"));

    // 3. Carrier iTXt with XMP display override must still be blocked as Unsupported.
    let xmp_override = concat!(
        "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">",
        "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">",
        "<rdf:Description rdf:about=\"\" xmlns:tiff=\"http://ns.adobe.com/tiff/1.0/\" tiff:Orientation=\"6\"/>",
        "</rdf:RDF></x:xmpmeta>"
    );
    let mut xmp_itxt = b"XML:com.adobe.xmp\0\0\0\0\0".to_vec();
    xmp_itxt.extend_from_slice(xmp_override.as_bytes());
    let xmp_png = insert_png_chunks_before_idat(
        include_bytes!("../tests/fixtures/plain.png"),
        &[png_chunk(b"iTXt", &xmp_itxt)],
    );
    assert_eq!(
        prepare(xmp_png, "image/png", Some(engine()))
            .await
            .expect_err("XMP display override carrier must stay blocked"),
        PreparationError::Unsupported
    );

    // 4. Empty carrier iTXt and malformed iTXt chunks must still fail closed as Invalid.
    for (label, bad_chunk) in [
        (
            "empty_xmp_carrier",
            png_chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0"),
        ),
        (
            "truncated_itxt",
            png_chunk(b"iTXt", b"subGeometryList\0\0\0UTF-8\0"),
        ),
        (
            "bad_comp_flag",
            png_chunk(b"iTXt", b"subGeometryList\0\x02\0\0\0"),
        ),
        (
            "empty_compressed_bad_zlib",
            png_chunk(b"iTXt", b"subGeometryList\0\x01\0\0\0"),
        ),
    ] {
        let bad_png = insert_png_chunks_before_idat(
            include_bytes!("../tests/fixtures/plain.png"),
            &[bad_chunk],
        );
        assert_eq!(
            prepare(bad_png, "image/png", Some(engine()))
                .await
                .expect_err(label),
            PreparationError::Invalid,
            "{label}"
        );
    }
}

#[test]
fn bundled_image_tools_root_supports_adjacent_deps_and_build_dir_layouts() {
    let adjacent = Path::new("/opt/tungstn/bin/tungstn-node");
    assert_eq!(
        bundled_image_tools_root(adjacent),
        Some(PathBuf::from("/opt/tungstn/bin/image-tools"))
    );

    let unrelated_out = Path::new("/opt/tungstn/app/out/tungstn-node");
    assert_eq!(
        bundled_image_tools_root(unrelated_out),
        Some(PathBuf::from("/opt/tungstn/app/out/image-tools"))
    );

    let legacy_test = Path::new("/workspace/target/debug/deps/integration-deadbeef");
    let build_dir_test = Path::new(
        "/workspace/target/debug/build/tungstn-core/9a023cf502532978/out/integration-9a023cf502532978",
    );
    if cfg!(debug_assertions) {
        assert_eq!(
            bundled_image_tools_root(legacy_test),
            Some(PathBuf::from("/workspace/target/debug/image-tools"))
        );
        assert_eq!(
            bundled_image_tools_root(build_dir_test),
            Some(PathBuf::from("/workspace/target/debug/image-tools"))
        );
    } else {
        assert_eq!(
            bundled_image_tools_root(legacy_test),
            Some(PathBuf::from("/workspace/target/debug/deps/image-tools"))
        );
        assert_eq!(
            bundled_image_tools_root(build_dir_test),
            Some(PathBuf::from(
                "/workspace/target/debug/build/tungstn-core/9a023cf502532978/out/image-tools"
            ))
        );
    }
}

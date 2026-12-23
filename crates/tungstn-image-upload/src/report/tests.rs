use super::*;
use crate::{prepare, tests::engine};
use std::{fs, path::PathBuf, process::Command};

#[tokio::test]
async fn report_separates_removed_properties_from_retained_display_data() {
    for (name, count) in [
        ("private.jpeg", 22),
        ("private.png", 20),
        ("private.webp", 16),
        ("outside-exif.jpeg", 3),
        ("outside-exif.png", 5),
        ("outside-exif.webp", 1),
    ] {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name);
        let prepared = prepare(
            fs::read(path).expect("read fixture"),
            "image/jpeg",
            Some(engine()),
        )
        .await
        .expect("prepare fixture");
        let report = prepared.metadata_removal.expect("removal report");
        assert_eq!(report.removed_count, count, "{name}");
        assert!(!report.truncated, "{name}");
        assert!(report.retained_count > 0, "{name}");
        assert!(report.retained_details.contains("ICC_PROFILE"), "{name}");
        assert!(!report.retained_details.contains("PRIVATE"), "{name}");
        if name.starts_with("private") {
            let display = report
                .retained_details
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            assert!(
                display.contains("Exif.Image.Orientation Short 1 6"),
                "{name}"
            );
            assert!(display.contains("Exif.Photo.ColorSpace"), "{name}");
        }
        let native = report
            .details
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert!(native.contains("Xmp.dc.creator PRIVATE-XMP"), "{name}");
        if name.starts_with("private") {
            assert!(native.contains("Exif.Image.Make PRIVATE-CAMERA"), "{name}");
            assert!(
                native.contains("Exif.GPSInfo.GPSLatitude 52/1 1/1 1/1"),
                "{name}"
            );
        }
        if name.ends_with("jpeg") {
            assert!(
                report
                    .details
                    .contains("JPEG.Comment: PRIVATE-JPEG-COMMENT"),
                "{name}"
            );
            assert!(
                native.contains("Iptc.Application2.Byline PRIVATE-IPTC"),
                "{name}"
            );
        }
        if name.ends_with("png") {
            for value in [
                "PRIVATE-PNG-TEXT",
                "PRIVATE-PNG-COMPRESSED",
                "PRIVATE-PNG-INTERNATIONAL",
                "2026-01-02T03:04:05Z",
            ] {
                assert!(report.details.contains(value), "{name}: {value}");
            }
        }
        for retained in [
            "Exif.Image.Orientation",
            "Exif.Image.XResolution",
            "Exif.Photo.ColorSpace",
            "Exif.Image.ExifTag",
            "ICC_PROFILE",
        ] {
            assert!(!report.details.contains(retained), "{name}: {retained}");
        }
        assert!(!format!("{report:?}").contains("PRIVATE"));
    }
}

#[tokio::test]
async fn multiline_values_do_not_inflate_property_count() {
    let directory = tempfile::tempdir().expect("fixture directory");
    let path = directory.path().join("image.jpg");
    fs::write(&path, include_bytes!("../../tests/fixtures/plain.jpeg")).expect("write fixture");
    let value = "First line\nExif.Image.Make: <script>private</script>\nLast line";
    assert!(
        Command::new(engine())
            .args([
                "-M",
                &format!("set Exif.Image.ImageDescription Ascii {value}")
            ])
            .arg(&path)
            .status()
            .expect("write fixture metadata")
            .success()
    );
    let result = prepare(
        fs::read(path).expect("read fixture"),
        "image/jpeg",
        Some(engine()),
    )
    .await
    .expect("prepare fixture");
    let report = result.metadata_removal.expect("removal report");
    assert_eq!(report.removed_count, 1);
    for line in value.lines() {
        assert!(report.details.contains(line));
    }
    assert!(!result.bytes.windows(7).any(|b| b == b"private"));
}

#[tokio::test]
async fn very_large_values_are_stripped_and_preview_is_explicitly_bounded() {
    let directory = tempfile::tempdir().expect("fixture directory");
    let path = directory.path().join("image.png");
    let commands = directory.path().join("metadata.txt");
    fs::write(&path, include_bytes!("../../tests/fixtures/plain.png")).expect("write fixture");
    fs::write(
        &commands,
        format!(
            "set Xmp.dc.description XmpText {}",
            "PRIVATE".repeat(REPORT_LIMIT / 3)
        ),
    )
    .expect("write metadata commands");
    assert!(
        Command::new(engine())
            .arg("-m")
            .arg(commands)
            .arg(&path)
            .status()
            .expect("write fixture metadata")
            .success()
    );
    let result = prepare(
        fs::read(path).expect("read fixture"),
        "image/png",
        Some(engine()),
    )
    .await
    .expect("prepare fixture");
    let report = result.metadata_removal.expect("removal report");
    assert_eq!(report.removed_count, 1);
    assert!(report.truncated);
    assert!(report.details.len() <= REPORT_LIMIT);
    assert!(!result.bytes.windows(7).any(|b| b == b"PRIVATE"));
}

#[test]
fn report_budget_keeps_utf8_valid_and_counts_properties_after_truncation() {
    let mut report = MetadataRemoval::default();
    report.property("First", &"界".repeat(REPORT_LIMIT));
    report.property("Second", "still removed");
    assert_eq!(report.removed_count, 2);
    assert!(report.details.len() <= REPORT_LIMIT);
    assert!(report.truncated);
}

#[tokio::test]
async fn c2pa_png_is_removed_completely_without_changing_other_chunks() {
    let source = include_bytes!("../../tests/fixtures/content-credentials.png").to_vec();
    let prepared = prepare(source.clone(), "image/png", Some(engine()))
        .await
        .expect("C2PA PNG");
    assert_eq!(
        prepared.bytes,
        include_bytes!("../../tests/fixtures/plain.png")
    );
    let report = prepared.metadata_removal.expect("C2PA removal report");
    assert_eq!(report.removed_count, 1);
    assert!(
        report
            .details
            .contains("PNG.caBX (C2PA Content Credentials)")
    );
    // CRC corruption must still fail before any stripping takes place.
    let mut corrupt = source;
    corrupt[45] ^= 1;
    assert!(prepare(corrupt, "image/png", Some(engine())).await.is_err());
}

#[tokio::test]
async fn gif_comment_is_reported_as_retained_without_changing_a_byte() {
    let original = include_bytes!("../../tests/fixtures/plain.gif");
    let comment = b"PRIVATE-GIF-AUTHOR";
    let mut source = original[..original.len() - 1].to_vec();
    source.extend([0x21, 0xfe, comment.len() as u8]);
    source.extend(comment);
    source.extend([0, 0x3b]);
    let prepared = prepare(source.clone(), "image/gif", None)
        .await
        .expect("unchanged GIF");
    assert_eq!(prepared.bytes, source);
    let report = prepared.metadata_removal.expect("GIF review");
    assert_eq!(report.removed_count, 0);
    assert!(report.details.is_empty());
    assert!(
        report
            .retained_details
            .contains("GIF.Comment: PRIVATE-GIF-AUTHOR")
    );
    assert!(!format!("{report:?}").contains("PRIVATE"));
}

#[test]
fn blobs_have_short_previews_without_hiding_following_properties() {
    let mut report = MetadataRemoval::default();
    report.binary("PNG.caBX", &[0xab; 1024]);
    report.retain_binary("ICC_PROFILE", &[0xcd; 1024]);
    assert_eq!(report.details.lines().count(), 6); // Header, four hex lines, ellipsis.
    assert!(report.details.contains("1024 bytes (hex)"));
    assert!(report.details.ends_with("…\n"));
    assert!(report.retained_details.ends_with("…\n"));
    assert!(report.truncated && report.retained_truncated);
    report.native_details(
        format!(
            "Exif.Photo.MakerNote {}\nXmp.test.Encoded {}\nExif.Image.Artist Readable author\n",
            "123 ".repeat(1000),
            "YWJj1234".repeat(1000)
        )
        .as_bytes(),
        false,
    );
    report.native_details(
        format!("Xmp.test.Hex {}\n", "a1b2c3d4".repeat(1000)).as_bytes(),
        false,
    );
    assert!(report.details.len() < 1024);
    assert!(report.details.contains("Readable author"));
    assert_eq!(report.details.matches('…').count(), 4);
}

#[tokio::test]
async fn extended_adobe_marker_preserves_color_header_and_removes_extra_data() {
    let source = include_bytes!("../../tests/fixtures/adobe-extended.jpeg");
    let prepared = prepare(source.to_vec(), "image/jpeg", Some(engine()))
        .await
        .expect("extended Adobe JPEG");
    let report = prepared.metadata_removal.expect("Adobe metadata report");
    assert!(report.details.contains("JPEG.Adobe.Extra"));
    assert!(
        report
            .retained_details
            .contains("JPEG.Adobe.ColorTransform")
    );
    let header = [
        0xff, 0xee, 0, 14, 65, 100, 111, 98, 101, 0, 100, 192, 0, 0, 0, 1,
    ];
    assert!(prepared.bytes.windows(header.len()).any(|b| b == header));
    assert!(!prepared.bytes.windows(7).any(|b| b == b"PRIVATE"));

    // Supporting longer standard Adobe markers must not admit truncated or
    // unrecognized color markers whose rendering meaning is unknown.
    for data in [b"Adobe\0\x64\0\0\0\0".as_slice(), b"Unknown-APP14"] {
        let original = include_bytes!("../../tests/fixtures/plain.jpeg");
        let mut bad = vec![0xff, 0xd8, 0xff, 0xee];
        bad.extend(((data.len() + 2) as u16).to_be_bytes());
        bad.extend(data);
        bad.extend(&original[2..]);
        assert_eq!(
            prepare(bad, "image/jpeg", Some(engine()))
                .await
                .expect_err("unqualified APP14"),
            crate::PreparationError::Unsupported
        );
    }

    let original = include_bytes!("../../tests/fixtures/plain.jpeg");
    let mut late = original[..original.len() - 2].to_vec();
    late.extend(header);
    late.extend([0xff, 0xd9]);
    assert_eq!(
        prepare(late, "image/jpeg", Some(engine()))
            .await
            .expect_err("Adobe color header after scans is unqualified"),
        crate::PreparationError::Unsupported
    );
}

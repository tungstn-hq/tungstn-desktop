use super::*;

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name),
    )
    .expect("synthetic legacy fixture")
}

fn long(bytes: &[u8], at: usize) -> usize {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("long")) as usize
}

fn set_long(bytes: &mut [u8], at: usize, value: usize) {
    bytes[at..at + 4].copy_from_slice(&(value as u32).to_le_bytes());
}

fn field(bytes: &[u8], directory: usize, tag: u16) -> usize {
    let count = u16::from_le_bytes(bytes[directory..directory + 2].try_into().expect("count"));
    (0..count as usize)
        .map(|i| directory + 2 + 12 * i)
        .find(|at| bytes[*at..*at + 2] == tag.to_le_bytes())
        .expect("fixture field")
}

#[test]
fn tiff_rebuild_removes_root_exif_gps_c2pa_and_orphan_metadata() {
    let bytes = fixture("tiff-uncompressed.tiff");
    let before = inspect(&bytes, Format::Tiff, false).expect("TIFF inventory");
    let report = &before.metadata_removal;
    for removed in [
        "PRIVATE-AUTHOR",
        "PRIVATE-CAMERA",
        "PRIVATE-SERIAL",
        "MakerNote",
        "GPS0",
        "C2PA",
        "UnreferencedData",
    ] {
        assert!(report.details.contains(removed), "{removed}");
    }
    for kept in ["ICC_PROFILE", "ColorSpace", "Orientation"] {
        assert!(report.retained_details.contains(kept), "{kept}");
    }
    assert!(!before.bytes.windows(7).any(|v| v == b"PRIVATE"));
    let after = inspect(&before.bytes, Format::Tiff, false).expect("rebuilt TIFF");
    assert_eq!(after.bytes, before.bytes);
    assert_eq!(after.rendering, before.rendering);
    assert_eq!(after.metadata_removal.removed_count, 0);
    assert!(after.xmp_ranges.is_empty());
}

#[test]
fn tiff_rejects_cycles_overlaps_duplicate_fields_and_invalid_references() {
    let source = fixture("tiff-uncompressed.tiff");
    let root = long(&source, 4);
    let count = u16::from_le_bytes(source[root..root + 2].try_into().expect("count")) as usize;
    let strips = field(&source, root, 273);
    let exif = field(&source, root, 34665);
    let mut cases = Vec::new();
    for (at, value) in [
        (4, usize::MAX),
        (root + 2 + count * 12, root),
        (strips + 8, root),
        (strips + 8, source.len()),
        (strips + 4, u32::MAX as usize),
        (exif + 8, root),
    ] {
        let mut bytes = source.clone();
        set_long(&mut bytes, at, value);
        cases.push(bytes);
    }
    let mut duplicate = source.clone();
    let first_tag = source[root + 2..root + 4].to_vec();
    duplicate[root + 14..root + 16].copy_from_slice(&first_tag);
    cases.push(duplicate);
    // Personal metadata may not alias any encoded pixel block.
    let mut overlap = source.clone();
    let artist = field(&source, root, 315);
    set_long(&mut overlap, artist + 8, long(&source, strips + 8));
    cases.push(overlap);
    for (i, bytes) in cases.iter().enumerate() {
        assert!(inspect(bytes, Format::Tiff, false).is_err(), "case {i}");
    }
    for end in [0, 4, 7, root + 2 + count * 12 + 3] {
        assert!(inspect(&source[..end], Format::Tiff, false).is_err());
    }
}

#[test]
fn tiff_raw_private_fields_unqualified_codecs_and_nested_jpeg_metadata_stay_blocked() {
    let source = fixture("tiff-uncompressed.tiff");
    let root = long(&source, 4);
    for (tag, value) in [(259, 6), (262, 32803)] {
        let mut bytes = source.clone();
        let at = field(&bytes, root, tag);
        let value_at = if long(&bytes, at + 4) * 2 <= 4 {
            at + 8
        } else {
            long(&bytes, at + 8)
        };
        bytes[value_at..value_at + 2].copy_from_slice(&(value as u16).to_le_bytes());
        assert!(matches!(
            inspect(&bytes, Format::Tiff, false),
            Err(Error::Unsupported)
        ));
    }
    let mut float = source.clone();
    let orientation = field(&float, root, 274);
    float[orientation..orientation + 2].copy_from_slice(&339_u16.to_le_bytes());
    float[orientation + 8..orientation + 10].copy_from_slice(&3_u16.to_le_bytes());
    assert!(matches!(
        inspect(&float, Format::Tiff, false),
        Err(Error::Unsupported)
    ));
    for tag in [50706_u16, 65000] {
        let mut bytes = source.clone();
        let at = field(&bytes, root, 270);
        bytes[at..at + 2].copy_from_slice(&tag.to_le_bytes());
        assert!(matches!(
            inspect(&bytes, Format::Tiff, false),
            Err(Error::Unsupported)
        ));
    }
    let mut jpeg = fixture("plain.tiff");
    let root = long(&jpeg, 4);
    let tables = field(&jpeg, root, 347);
    let at = long(&jpeg, tables + 8);
    jpeg[at + 3] = 0xfe; // COM marker in JPEGTables.
    assert!(matches!(
        inspect(&jpeg, Format::Tiff, false),
        Err(Error::Unsupported)
    ));
    let mut cr2 = source;
    cr2[8..12].copy_from_slice(b"CR\x02\0");
    assert_eq!(
        detect(&cr2, "application/octet-stream"),
        Err(Error::Unsupported)
    );
}

#[tokio::test]
async fn tiff_checks_display_overrides_in_every_pages_xmp() {
    let source = fixture("tiff-multipage.tiff");
    let ranges = inspect(&source, Format::Tiff, false)
        .expect("TIFF")
        .xmp_ranges;
    assert_eq!(ranges.len(), 2);
    let xmp = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:tiff="http://ns.adobe.com/tiff/1.0/" tiff:Orientation="6"/></rdf:RDF></x:xmpmeta>"#;
    for range in ranges {
        let mut bytes = source.clone();
        assert!(range.len() >= xmp.len());
        bytes[range.clone()].fill(b' ');
        bytes[range.start..range.start + xmp.len()].copy_from_slice(xmp);
        assert_eq!(
            crate::prepare(bytes, "image/tiff", Some(crate::tests::engine()))
                .await
                .expect_err("XMP orientation must block cleanup"),
            Error::Unsupported
        );
    }
}

#[test]
fn bmp_rebuild_removes_reserved_data_and_relocates_embedded_profiles() {
    for name in [
        "bmp-8bit.bmp",
        "bmp-v5-profile.bmp",
        "bmp-v5-profile-first.bmp",
    ] {
        let bytes = fixture(name);
        let before = inspect(&bytes, Format::Bmp, false).expect(name);
        assert!(
            before
                .metadata_removal
                .details
                .contains("BMP.UnreferencedData")
        );
        assert!(before.metadata_removal.details.contains("BMP.FileReserved"));
        assert!(!before.bytes.windows(7).any(|v| v == b"PRIVATE"));
        let after = inspect(&before.bytes, Format::Bmp, false).expect("rebuilt BMP");
        assert_eq!(after.bytes, before.bytes);
        assert_eq!(after.rendering, before.rendering);
        assert_eq!(after.metadata_removal.removed_count, 0);
        if name.contains("profile") {
            assert!(
                before
                    .metadata_removal
                    .retained_details
                    .contains("BMP.ICC_PROFILE")
            );
            let profile = long(&bytes, 126) + 14;
            let size = long(&bytes, 130);
            let relocated = long(&after.bytes, 126) + 14;
            assert_eq!(
                after.bytes[relocated..relocated + size],
                bytes[profile..profile + size]
            );
        }
    }
}

#[test]
fn bmp_rejects_linked_profiles_overlaps_invalid_masks_and_truncated_pixels() {
    let source = fixture("bmp-v5-profile.bmp");
    let mut cases = Vec::new();
    for (at, value) in [
        (70, 0x4c49_4e4b),
        (126, long(&source, 10) - 14),
        (130, source.len()),
        (10, 20),
        (14, 64),
        (30, 5),
        (2, 26),
    ] {
        let mut bytes = source.clone();
        set_long(&mut bytes, at, value);
        cases.push(bytes);
    }
    let mut masks = fixture("bmp-bitfields.bmp");
    set_long(&mut masks, 58, 0xf800); // Overlapping red and green.
    cases.push(masks);
    let mut masks = fixture("bmp-bitfields.bmp");
    set_long(&mut masks, 54, 0xa800); // Non-contiguous mask.
    cases.push(masks);
    for bytes in cases {
        assert!(inspect(&bytes, Format::Bmp, false).is_err());
    }
    let end = long(&source, 10) + long(&source, 34) - 1;
    assert!(inspect(&source[..end], Format::Bmp, false).is_err());
    let mut palette = fixture("bmp-8bit.bmp");
    set_long(&mut palette, 46, 2); // Raster uses indices outside this palette.
    assert!(inspect(&palette, Format::Bmp, false).is_err());
}

#[test]
fn bmp_rle_validates_runs_deltas_termination_and_word_alignment() {
    for name in ["bmp-rle4.bmp", "bmp-rle8.bmp"] {
        let source = fixture(name);
        let at = long(&source, 10);
        for data in [[255, 1, 0, 0], [0, 2, 255, 255], [0, 1, 0, 1]] {
            let mut bytes = source.clone();
            bytes[at..at + 4].copy_from_slice(&data);
            assert!(inspect(&bytes, Format::Bmp, false).is_err());
        }
        let mut odd = source;
        set_long(&mut odd, 10, at + 1);
        assert!(matches!(
            inspect(&odd, Format::Bmp, false),
            Err(Error::Unsupported)
        ));
    }
}

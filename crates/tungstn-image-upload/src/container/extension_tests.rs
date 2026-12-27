use super::*;

fn box_bytes(kind: &[u8; 4], data: &[u8], extended: bool) -> Vec<u8> {
    let size = data.len() + if extended { 16 } else { 8 };
    let mut bytes = if extended { 1_u32 } else { size as u32 }
        .to_be_bytes()
        .to_vec();
    bytes.extend(kind);
    if extended {
        bytes.extend((size as u64).to_be_bytes());
    }
    bytes.extend(data);
    bytes
}

fn store(extended: bool) -> Vec<u8> {
    let mut identity = b"c2pa\0\x11\0\x10\x80\0\0\xaa\0\x38\x9b\x71\x03c2pa\0".to_vec();
    identity = box_bytes(b"jumd", &identity, extended);
    identity.extend(box_bytes(b"free", &b"PRIVATE-C2PA".repeat(100), false));
    box_bytes(b"jumb", &identity, extended)
}

fn packets(store: &[u8], fragment: usize, extended: bool) -> Vec<Vec<u8>> {
    let header_len = if extended { 16 } else { 8 };
    store[header_len..]
        .chunks(fragment)
        .enumerate()
        .map(|(i, data)| {
            let mut packet = b"JP\x02\x11".to_vec();
            packet.extend(((i + 1) as u32).to_be_bytes());
            packet.extend(&store[..header_len]);
            packet.extend(data);
            packet
        })
        .collect()
}

fn jpeg(packets: &[Vec<u8>]) -> Vec<u8> {
    let mut bytes = vec![0xff, 0xd8];
    for data in packets {
        bytes.extend([0xff, 0xeb]);
        bytes.extend(((data.len() + 2) as u16).to_be_bytes());
        bytes.extend(data);
    }
    bytes.extend(&include_bytes!("../../tests/fixtures/plain.jpeg")[2..]);
    bytes
}

#[test]
fn jpeg_c2pa_recognizes_full_identity_and_reassembles_only_a_bounded_preview() {
    for extended in [false, true] {
        for fragment in [1, 17, 65517] {
            let manifest = store(extended);
            let bytes = jpeg(&packets(&manifest, fragment, extended));
            let inspected = inspect(&bytes, Format::Jpeg, false).expect("C2PA inventory");
            assert_eq!(inspected.metadata_removal.removed_count, 1);
            assert!(
                inspected
                    .metadata_removal
                    .details
                    .contains(&format!("{} bytes", manifest.len()))
            );
            assert!(inspected.metadata_removal.truncated);
            assert!(inspected.metadata_removal.details.len() < 400);
            let cleaned = inspect(&bytes, Format::Jpeg, true).expect("C2PA removal");
            assert_eq!(
                cleaned.bytes,
                include_bytes!("../../tests/fixtures/plain.jpeg")
            );
            assert_eq!(cleaned.rendering, inspected.rendering);
        }
    }
    let mut wrong = store(false);
    wrong[20] ^= 1; // Same four-byte "c2pa" prefix, different UUID.
    assert!(matches!(
        inspect(&jpeg(&packets(&wrong, 2000, false)), Format::Jpeg, true),
        Err(Error::Unsupported)
    ));
    let mut wrong = store(false);
    wrong[33] = b'x'; // Correct UUID, wrong description label.
    assert!(inspect(&jpeg(&packets(&wrong, 2000, false)), Format::Jpeg, true).is_err());
}

#[test]
fn malformed_or_noncontiguous_c2pa_packets_never_produce_an_upload() {
    let original = packets(&store(false), 700, false);
    let mut cases = Vec::new();
    let mut wrong = original.clone();
    wrong[1][7] = 3;
    cases.push(wrong); // Missing sequence.
    let mut wrong = original.clone();
    wrong[1][3] ^= 1;
    cases.push(wrong); // Changed entity.
    let mut wrong = original.clone();
    wrong[1][11] ^= 1;
    cases.push(wrong); // Changed length.
    let mut wrong = original.clone();
    wrong[1].push(0);
    cases.push(wrong); // Extra data.
    let mut wrong = original.clone();
    wrong.reverse();
    cases.push(wrong);
    let mut wrong = original.clone();
    wrong.pop();
    cases.push(wrong);
    let mut wrong = original.clone();
    wrong.extend(original.clone());
    cases.push(wrong);
    for wrong in cases {
        assert!(inspect(&jpeg(&wrong), Format::Jpeg, true).is_err());
    }
    let mut interrupted = jpeg(&original);
    let boundary = 2 + 4 + original[0].len();
    interrupted.splice(boundary..boundary, [0xff, 0xfe, 0, 3, b'x']);
    assert!(inspect(&interrupted, Format::Jpeg, true).is_err());
}

#[test]
fn webp_c2pa_padding_is_removed_with_the_whole_chunk() {
    let original = include_bytes!("../../tests/fixtures/plain.webp");
    let mut bytes = original.to_vec();
    bytes.extend(b"C2PA\x03\0\0\0abc\0");
    let size = (bytes.len() - 8) as u32;
    bytes[4..8].copy_from_slice(&size.to_le_bytes());
    let report = inspect(&bytes, Format::Webp, false)
        .expect("inventory")
        .metadata_removal;
    assert_eq!(report.removed_count, 1);
    assert!(report.details.contains("WebP.C2PA"));
    assert_eq!(
        inspect(&bytes, Format::Webp, true).expect("cleanup").bytes,
        original
    );
    bytes.pop();
    assert!(inspect(&bytes, Format::Webp, true).is_err());
}

fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = (data.len() as u32).to_be_bytes().to_vec();
    chunk.extend(kind);
    chunk.extend(data);
    chunk.extend(crc32fast::hash(&chunk[4..]).to_be_bytes());
    chunk
}

fn png(chunks: &[Vec<u8>], late: bool) -> Vec<u8> {
    let original = include_bytes!("../../tests/fixtures/plain.png");
    let at = if late { original.len() - 12 } else { 33 };
    let mut bytes = original[..at].to_vec();
    for chunk in chunks {
        bytes.extend(chunk);
    }
    bytes.extend(&original[at..]);
    bytes
}

#[test]
fn png_display_chunks_are_preserved_and_reported() {
    for name in [
        "hdr-pq.png",
        "hdr-hlg.png",
        "color-p3.png",
        "histogram.png",
        "suggested-palettes.png",
    ] {
        let bytes = std::fs::read(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures")
                .join(name),
        )
        .expect("fixture");
        let before = inspect(&bytes, Format::Png, false).expect(name);
        let after = inspect(&bytes, Format::Png, true).expect(name);
        assert_eq!(before.rendering, after.rendering, "{name}");
        for (kind, expected) in [
            ("cICP", name.starts_with("hdr") || name.starts_with("color")),
            ("hIST", name == "histogram.png"),
            ("sPLT", name == "suggested-palettes.png"),
        ] {
            if expected {
                assert!(
                    before.metadata_removal.retained_details.contains(kind),
                    "{name}: {kind}"
                );
            }
        }
    }
}

#[test]
fn png_display_chunks_validate_framing_order_dependencies_and_duplicate_palettes() {
    let cicp = png_chunk(b"cICP", &[9, 16, 0, 1]);
    let palette = png_chunk(b"sPLT", b"Palette\0\x08\xff\0\0\xff\0\x01");
    for chunks in [
        vec![cicp.clone(), cicp.clone()],
        vec![png_chunk(b"cICP", &[9, 16, 1, 1])],
        vec![png_chunk(b"cICP", &[9, 16, 0, 2])],
        vec![png_chunk(b"mDCV", &[0; 24])], // Requires cICP.
        vec![cicp.clone(), png_chunk(b"mDCV", &[0; 23])],
        vec![png_chunk(b"cLLI", &[0; 7])],
        vec![png_chunk(b"hIST", &[0, 1])], // Requires matching PLTE.
        vec![palette.clone(), palette.clone()],
        vec![png_chunk(b"sPLT", b"Palette\0\x08\xff")],
        vec![png_chunk(b"sPLT", b" Bad name\0\x08\xff\0\0\xff\0\x01")],
        vec![png_chunk(b"PLTE", &[0, 0, 0]), cicp.clone()],
    ] {
        assert!(inspect(&png(&chunks, false), Format::Png, true).is_err());
    }
    for chunk in [cicp, palette] {
        assert!(inspect(&png(&[chunk], true), Format::Png, true).is_err());
    }
}

#[test]
fn png_empty_uncompressed_non_carrier_itxt_skip_rules() {
    let spectacle = png_chunk(b"iTXt", b"subGeometryList\0\0\0UTF-8\0subGeometryList\0");
    let minimal = png_chunk(b"iTXt", b"Comment\0\0\0\0\0");
    let utf8_translated = png_chunk(b"iTXt", "Title\0\0\0ja\0タイトル\0".as_bytes());

    for (label, chunk, late) in [
        ("spectacle", &spectacle, false),
        ("minimal", &minimal, false),
        ("utf8_translated", &utf8_translated, false),
        ("late_after_idat", &spectacle, true),
    ] {
        let bytes = png(std::slice::from_ref(chunk), late);
        let before = inspect(&bytes, Format::Png, false).expect(label);
        assert_eq!(before.native_skip_ranges.len(), 1, "{label}");
        assert_eq!(
            &bytes[before.native_skip_ranges[0].clone()],
            chunk.as_slice(),
            "{label}"
        );
        assert_eq!(before.metadata_removal.removed_count, 1, "{label}");
    }

    let mut empty_zlib = Vec::new();
    {
        use std::io::Write;
        let mut encoder =
            flate2::write::ZlibEncoder::new(&mut empty_zlib, flate2::Compression::default());
        encoder.write_all(b"").expect("compress empty");
        encoder.finish().expect("finish empty zlib");
    }
    let mut compressed_empty = b"Comment\0\x01\0\0\0".to_vec();
    compressed_empty.extend_from_slice(&empty_zlib);

    let never_skipped = [
        (
            "non_empty_itxt",
            png_chunk(b"iTXt", b"Comment\0\0\0\0\0hello"),
        ),
        (
            "compressed_empty_itxt",
            png_chunk(b"iTXt", &compressed_empty),
        ),
        ("empty_text_chunk", png_chunk(b"tEXt", b"Note\0")),
        (
            "carrier_xmp",
            png_chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0"),
        ),
        (
            "carrier_exif",
            png_chunk(b"iTXt", b"Raw profile type exif\0\0\0\0\0"),
        ),
        (
            "carrier_iptc",
            png_chunk(b"iTXt", b"Raw profile type iptc\0\0\0\0\0"),
        ),
        (
            "carrier_xmp_raw",
            png_chunk(b"iTXt", b"Raw profile type xmp\0\0\0\0\0"),
        ),
        (
            "carrier_app1",
            png_chunk(b"iTXt", b"Raw profile type APP1\0\0\0\0\0"),
        ),
        (
            "bad_keyword_leading_space",
            png_chunk(b"iTXt", b" Bad\0\0\0\0\0"),
        ),
        (
            "bad_keyword_double_space",
            png_chunk(b"iTXt", b"A  B\0\0\0\0\0"),
        ),
        (
            "bad_compression_flag",
            png_chunk(b"iTXt", b"Comment\0\x02\0\0\0"),
        ),
        (
            "bad_compression_method",
            png_chunk(b"iTXt", b"Comment\0\0\x01\0\0"),
        ),
        (
            "bad_language_space",
            png_chunk(b"iTXt", b"Comment\0\0\0en us\0\0"),
        ),
        (
            "bad_translated_utf8",
            png_chunk(b"iTXt", b"Comment\0\0\0\0\xff\0"),
        ),
        (
            "bad_translated_ctrl",
            png_chunk(b"iTXt", b"Comment\0\0\0\0\x07\0"),
        ),
        (
            "truncated_missing_nul",
            png_chunk(b"iTXt", b"Comment\0\0\0\0"),
        ),
        (
            "compressed_zero_bytes",
            png_chunk(b"iTXt", b"Comment\0\x01\0\0\0"),
        ),
    ];

    for (label, chunk) in never_skipped {
        let bytes = png(&[chunk], false);
        let before = inspect(&bytes, Format::Png, false).expect(label);
        assert!(
            before.native_skip_ranges.is_empty(),
            "{label} must not be skipped before Exiv2"
        );
    }
}

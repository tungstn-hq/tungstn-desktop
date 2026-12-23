use super::*;

pub(crate) const FIXTURE: &[u8] = include_bytes!("../../../tests/fixtures/apple-idot.png");

fn chunks(bytes: &[u8]) -> Vec<([u8; 4], Vec<u8>)> {
    let mut result = Vec::new();
    let mut at = 8;
    while at < bytes.len() {
        let length = integer(&bytes[at..at + 4]).expect("length") as usize;
        result.push((
            bytes[at + 4..at + 8].try_into().expect("type"),
            bytes[at + 8..at + 8 + length].to_vec(),
        ));
        at += length + 12;
    }
    result
}

fn encode(chunks: &[([u8; 4], Vec<u8>)]) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    for (kind, data) in chunks {
        bytes.extend((data.len() as u32).to_be_bytes());
        let start = bytes.len();
        bytes.extend(kind);
        bytes.extend(data);
        bytes.extend(crc32fast::hash(&bytes[start..]).to_be_bytes());
    }
    bytes
}

fn mutate_hint(change: impl FnOnce(&mut Vec<u8>)) -> Vec<u8> {
    let mut chunks = chunks(FIXTURE);
    change(
        &mut chunks
            .iter_mut()
            .find(|(kind, _)| kind == b"iDOT")
            .expect("hint")
            .1,
    );
    encode(&chunks)
}

fn between_hint_and_pixels() -> Vec<u8> {
    let mut chunks = chunks(FIXTURE);
    let index = chunks
        .iter()
        .position(|(kind, _)| kind == b"tEXt")
        .expect("comment");
    let comment = chunks.remove(index);
    let shift = comment.1.len() as u32 + 12;
    let index = chunks
        .iter()
        .position(|(kind, _)| kind == b"iDOT")
        .expect("hint");
    for segment in chunks[index].1[4..].as_chunks_mut::<12>().0 {
        let offset = integer(&segment[8..]).expect("offset");
        segment[8..].copy_from_slice(&(offset + shift).to_be_bytes());
    }
    chunks.insert(index + 1, comment);
    encode(&chunks)
}

#[test]
fn retains_valid_relative_offsets_when_metadata_before_the_hint_is_removed() {
    let before = inspect(FIXTURE, Format::Png, false).expect("source");
    let after = inspect(FIXTURE, Format::Png, true).expect("cleaned");
    let original_range = before.png_decoding_hint.expect("original hint");
    let final_range = after.png_decoding_hint.clone().expect("retained hint");
    assert!(final_range.start < original_range.start);
    assert_eq!(before.bytes[original_range], after.bytes[final_range]);
    assert_eq!(before.rendering, after.rendering);
    assert!(!after.bytes.windows(7).any(|w| w == b"PRIVATE"));
    let repeated = inspect(&after.bytes, Format::Png, false).expect("valid serialized hint");
    assert_eq!(repeated.png_decoding_hint, after.png_decoding_hint);
    assert_eq!(repeated.bytes, after.bytes);
}

#[test]
fn removes_hint_if_native_rewriting_or_final_cleanup_invalidates_offsets() {
    let source = between_hint_and_pixels();
    let before = inspect(&source, Format::Png, false).expect("valid original references");
    let after = inspect(&source, Format::Png, true).expect("final metadata cleanup");
    assert!(before.png_decoding_hint.is_some());
    assert!(after.png_decoding_hint.is_none());
    assert_eq!(before.rendering, after.rendering);
    let mut rewritten = chunks(&source);
    rewritten.retain(|(kind, _)| kind != b"tEXt");
    let rewritten = encode(&rewritten);
    assert!(matches!(
        inspect(&rewritten, Format::Png, false),
        Err(Error::Invalid)
    ));
    let native = inspect(&rewritten, Format::Png, true).expect("stale native output");
    assert!(native.png_decoding_hint.is_none());
    assert_eq!(native.bytes, after.bytes);
    assert_eq!(native.rendering, before.rendering);
    assert!(inspect(&native.bytes, Format::Png, false).is_ok());
}

#[test]
fn rejects_malformed_hints_and_incorrect_source_references() {
    for (field, value) in [
        (0, 0),
        (0, u32::MAX), // Invalid segment counts.
        (1, 1),
        (2, 0),
        (2, u32::MAX), // Initial row, empty and overflowing ranges.
        (4, 1),
        (4, 3),
        (5, 1), // Overlap, gap and incomplete image coverage.
        (3, 39),
        (3, 41),
        (3, u32::MAX), // Inside hint, inside IDAT and out of bounds.
        (6, 40),
        (6, 41),
        (6, u32::MAX), // Repeated, non-boundary and missing target.
    ] {
        let bytes = mutate_hint(|data| {
            data[field * 4..field * 4 + 4].copy_from_slice(&value.to_be_bytes())
        });
        assert!(
            matches!(inspect(&bytes, Format::Png, false), Err(Error::Invalid)),
            "field {field}: {value}"
        );
    }
    for length in [0, 3, 4, 16, 27, 29] {
        let bytes = mutate_hint(|data| data.resize(length, 0));
        assert!(matches!(
            inspect(&bytes, Format::Png, false),
            Err(Error::Invalid)
        ));
    }
    let mut corrupt = FIXTURE.to_vec();
    let range = inspect(FIXTURE, Format::Png, false)
        .expect("fixture")
        .png_decoding_hint
        .expect("hint");
    corrupt[range.end] ^= 1;
    assert!(matches!(
        inspect(&corrupt, Format::Png, false),
        Err(Error::Invalid)
    ));
    assert!(matches!(
        inspect(&corrupt, Format::Png, true),
        Err(Error::Invalid)
    ));
}

#[test]
fn rejects_duplicate_late_and_interlaced_hints() {
    let source = chunks(FIXTURE);
    let index = source
        .iter()
        .position(|(kind, _)| kind == b"iDOT")
        .expect("hint");
    let mut duplicate = source.clone();
    duplicate.insert(index, source[index].clone());
    let mut late = source.clone();
    let hint = late.remove(index);
    late.insert(late.len() - 1, hint);
    let mut interlaced = source;
    interlaced[0].1[12] = 1;
    for chunks in [duplicate, late, interlaced] {
        assert!(matches!(
            inspect(&encode(&chunks), Format::Png, false),
            Err(Error::Invalid)
        ));
    }
}

#[tokio::test]
async fn native_preparation_reports_retained_and_discarded_hints_and_is_idempotent() {
    for (source, retained) in [(FIXTURE.to_vec(), true), (between_hint_and_pixels(), false)] {
        let prepared = crate::prepare(source.clone(), "image/png", Some(crate::tests::engine()))
            .await
            .expect("native PNG preparation");
        let original = inspect(&source, Format::Png, false).expect("original");
        let inspected = inspect(&prepared.bytes, Format::Png, false).expect("prepared PNG");
        assert_eq!(original.rendering, inspected.rendering);
        assert_eq!(inspected.png_decoding_hint.is_some(), retained);
        if let Some(range) = &inspected.png_decoding_hint {
            let source_range = original.png_decoding_hint.expect("source hint");
            assert_eq!(inspected.bytes[range.clone()], original.bytes[source_range]);
        }
        let report = prepared.metadata_removal.expect("report");
        assert_eq!(report.retained_details.contains("PNG.iDOT"), retained);
        assert_eq!(report.details.contains("PNG.iDOT"), !retained);
        assert!(!prepared.bytes.windows(7).any(|w| w == b"PRIVATE"));
        let again = crate::prepare(
            prepared.bytes.clone(),
            "image/png",
            Some(crate::tests::engine()),
        )
        .await
        .expect("repeat preparation");
        assert_eq!(again.bytes, prepared.bytes);
        let repeated_report = again.metadata_removal.expect("repeat report");
        assert_eq!(repeated_report.removed_count, 0);
        assert_eq!(repeated_report.retained_details, report.retained_details);
    }
}

use crate::{
    MetadataRemoval,
    report::{REPORT_LIMIT, text},
};
use std::io::Read;

pub(super) fn record(kind: &[u8], data: &[u8], report: &mut MetadataRemoval) {
    if kind == b"tIME" && data.len() == 7 {
        report.property(
            "PNG.ModificationTime",
            &format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
                u16::from_be_bytes([data[0], data[1]]),
                data[2],
                data[3],
                data[4],
                data[5],
                data[6],
            ),
        );
        return;
    }
    let Some((keyword, rest)) = nul_string(data) else {
        report.binary(&format!("PNG.{}", text(kind)), data);
        return;
    };
    if keyword.is_empty() || keyword.len() > 79 {
        report.binary(&format!("PNG.{}", text(kind)), data);
        return;
    }
    // These carriers are decoded into individual properties by Exiv2.
    if matches!(
        keyword,
        b"XML:com.adobe.xmp"
            | b"Raw profile type exif"
            | b"Raw profile type iptc"
            | b"Raw profile type xmp"
    ) {
        return;
    }
    let key = format!("PNG.{}.{}", text(kind), text(keyword));
    match kind {
        b"tEXt" => report.text_property(&key, rest),
        b"zTXt" if rest.first() == Some(&0) => compressed(&key, &rest[1..], report),
        b"iTXt" => international(&key, rest, report),
        _ => report.binary(&key, rest),
    }
}

fn nul_string(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let end = bytes.iter().position(|b| *b == 0)?;
    Some((&bytes[..end], &bytes[end + 1..]))
}

fn international(key: &str, bytes: &[u8], report: &mut MetadataRemoval) {
    let parts = bytes
        .get(2..)
        .and_then(nul_string)
        .and_then(|(language, rest)| {
            let (translated, value) = nul_string(rest)?;
            Some((language, translated, value))
        });
    let Some((language, translated, value)) = parts else {
        report.binary(key, bytes);
        return;
    };
    if language.len() + translated.len() > 1024 {
        report.binary(key, bytes);
        return;
    }
    let key = if language.is_empty() && translated.is_empty() {
        key.to_owned()
    } else {
        format!("{key} [{}; {}]", text(language), text(translated))
    };
    match (bytes[0], bytes[1]) {
        (0, 0) => report.text_property(&key, value),
        (1, 0) => compressed(&key, value, report),
        _ => report.binary(&key, bytes),
    }
}

fn compressed(key: &str, bytes: &[u8], report: &mut MetadataRemoval) {
    let remaining = REPORT_LIMIT.saturating_sub(report.details.len());
    if remaining == 0 {
        report.property(key, "");
        report.truncated = true;
        return;
    }
    let mut decoded = Vec::new();
    if flate2::read::ZlibDecoder::new(bytes)
        .take(remaining as u64 + 1)
        .read_to_end(&mut decoded)
        .is_err()
    {
        report.binary(key, bytes);
        return;
    }
    report.truncated |= decoded.len() > remaining;
    report.text_property(key, &decoded);
}

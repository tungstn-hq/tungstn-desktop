//! A local-only explanation of removed and retained metadata. Never used to decide what is
//! safe to upload, and never logged or embedded in the prepared image.
use crate::{PreparationError as Error, Result, exif};
use std::fmt::{self, Write};

pub(crate) const REPORT_LIMIT: usize = 256 * 1024;
const BINARY_PREVIEW_BYTES: usize = 64;

#[cfg(test)]
mod tests;

#[derive(Clone, Default, PartialEq, Eq)]
pub struct MetadataRemoval {
    pub removed_count: u32,
    /// Plain text, including the original values. Treat as sensitive data.
    pub details: String,
    pub truncated: bool,
    pub retained_count: u32,
    /// Includes source color profiles and other retained values; also sensitive.
    pub retained_details: String,
    pub retained_truncated: bool,
}

impl fmt::Debug for MetadataRemoval {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MetadataRemoval")
            .field("removed_count", &self.removed_count)
            .field("truncated", &self.truncated)
            .field("retained_count", &self.retained_count)
            .field("retained_truncated", &self.retained_truncated)
            .finish_non_exhaustive()
    }
}

impl MetadataRemoval {
    pub(crate) fn append(&mut self, text: &str) {
        append(&mut self.details, &mut self.truncated, text);
    }

    pub(crate) fn property(&mut self, key: &str, value: &str) {
        self.removed_count += 1;
        self.append(key);
        self.append(": ");
        self.append(value);
        self.append("\n");
    }

    pub(crate) fn text_property(&mut self, key: &str, bytes: &[u8]) {
        let remaining = REPORT_LIMIT.saturating_sub(self.details.len());
        self.truncated |= bytes.len() > remaining;
        self.property(key, &text(&bytes[..bytes.len().min(remaining)]));
    }

    pub(crate) fn binary(&mut self, key: &str, bytes: &[u8]) {
        self.binary_preview(key, bytes, bytes.len());
    }

    pub(crate) fn binary_preview(&mut self, key: &str, bytes: &[u8], total: usize) {
        self.property(key, &format!("{total} bytes (hex)"));
        binary(&mut self.details, &mut self.truncated, bytes, total);
    }

    pub(crate) fn retain_property(&mut self, key: &str, value: &str) {
        self.retained_count += 1;
        self.retain_append(key);
        self.retain_append(": ");
        self.retain_append(value);
        self.retain_append("\n");
    }

    pub(crate) fn retain_append(&mut self, text: &str) {
        append(
            &mut self.retained_details,
            &mut self.retained_truncated,
            text,
        );
    }

    pub(crate) fn retain_binary(&mut self, key: &str, bytes: &[u8]) {
        self.retain_property(key, &format!("{} bytes (hex)", bytes.len()));
        binary(
            &mut self.retained_details,
            &mut self.retained_truncated,
            bytes,
            bytes.len(),
        );
    }

    pub(crate) fn native_details(&mut self, bytes: &[u8], truncated: bool) {
        // Count separately from values: newlines in a comment must never be
        // mistaken for additional properties. This is display text, not a
        // machine-readable record format or a modification command.
        for line in String::from_utf8_lossy(bytes).split_inclusive('\n') {
            let mut words = line.split_whitespace();
            let key = words.next().unwrap_or_default();
            let value = line.strip_prefix(key).unwrap_or(line).trim();
            // Native Undefined values are printed as byte lists. This only
            // shortens display text; counts and cleanup never depend on it.
            if words.clone().count() > BINARY_PREVIEW_BYTES
                && words.clone().all(|word| word.parse::<u8>().is_ok())
            {
                self.append(key);
                self.append(": ");
                self.append(
                    &words
                        .take(BINARY_PREVIEW_BYTES)
                        .collect::<Vec<_>>()
                        .join(" "),
                );
                self.append("\n…\n");
                self.truncated = true;
            } else if value.len() > 256 && encoded_blob(value) {
                self.append(key);
                self.append(": ");
                self.append(&value[..64]);
                self.append("\n…\n");
                self.truncated = true;
            } else {
                self.append(line);
            }
        }
        self.truncated |= truncated;
    }
}

fn encoded_blob(value: &str) -> bool {
    value.bytes().all(|b| b.is_ascii_hexdigit())
        || (value.len().is_multiple_of(4)
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=_-".contains(&b))
            && value
                .bytes()
                .any(|b| b.is_ascii_digit() || b"+/=_-".contains(&b)))
}

fn append(details: &mut String, truncated: &mut bool, text: &str) {
    let remaining = REPORT_LIMIT.saturating_sub(details.len());
    let mut end = text.len().min(remaining);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    details.push_str(&text[..end]);
    *truncated |= end < text.len();
}

fn binary(details: &mut String, truncated: &mut bool, bytes: &[u8], total: usize) {
    for chunk in bytes[..bytes.len().min(BINARY_PREVIEW_BYTES)].chunks(16) {
        if details.len() + 50 > REPORT_LIMIT {
            *truncated = true;
            break;
        }
        for byte in chunk {
            let _ = write!(details, "{byte:02x} ");
        }
        details.push('\n');
    }
    if total > BINARY_PREVIEW_BYTES {
        append(details, truncated, "…\n");
        *truncated = true;
    }
}

/// Values never enter this parser. Only Exiv2's key-only inventory does.
pub(crate) fn removed_keys(bytes: &[u8]) -> Result<Vec<String>> {
    let mut keys = Vec::new();
    for line in std::str::from_utf8(bytes)
        .map_err(|_| Error::Invalid)?
        .lines()
    {
        let key = line.trim_end();
        if !["Exif.", "Iptc.", "Xmp."]
            .iter()
            .any(|p| key.starts_with(p))
            || key.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(Error::Invalid);
        }
        if exif::FIELDS.iter().any(|field| field.key == key)
            // IFD pointers are structure, not metadata properties. Some are
            // rebuilt for retained display tags at different byte offsets.
            || matches!(key, "Exif.Image.ExifTag" | "Exif.Image.GPSTag" | "Exif.Photo.InteroperabilityTag")
        {
            continue;
        }
        keys.push(key.to_owned());
    }
    Ok(keys)
}

pub(crate) fn text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        // PNG tEXt/zTXt and many JPEG comments use Latin-1.
        Err(_) => bytes.iter().map(|&byte| char::from(byte)).collect(),
    }
}

//! Recognize only C2PA JUMBF stores in JPEG XT APP11 packets. Other JPEG XT
//! boxes may change rendering and remain unsupported. The manifest is opaque:
//! removal does not authenticate signatures or interpret assertions.
use super::*;
use std::collections::HashSet;

const C2PA_UUID: &[u8; 16] = b"c2pa\0\x11\0\x10\x80\0\0\xaa\0\x38\x9b\x71";
const PREFIX_LIMIT: usize = 64;

#[derive(Default)]
pub(super) struct Packets {
    active: Option<Store>,
    entities: HashSet<u16>,
}

struct Store {
    entity: u16,
    next: u32,
    header: Vec<u8>,
    length: usize,
    received: usize,
    prefix: Vec<u8>,
}

impl Packets {
    pub(super) fn push(
        &mut self,
        data: &[u8],
        report: Option<&mut crate::MetadataRemoval>,
    ) -> Result<()> {
        let packet = data.get(..16).ok_or(Error::Invalid)?;
        let entity = u16::from_be_bytes([packet[2], packet[3]]);
        let sequence = u32::from_be_bytes(packet[4..8].try_into().map_err(|_| Error::Invalid)?);
        let (length, header_len) = box_header(&data[8..], b"jumb")?;
        let header = data.get(8..8 + header_len).ok_or(Error::Invalid)?;
        let payload = &data[8 + header_len..];
        if payload.is_empty() {
            return Err(Error::Invalid);
        }
        if self.active.is_none() {
            if sequence != 1 || !self.entities.insert(entity) {
                return Err(Error::Invalid);
            }
            self.active = Some(Store {
                entity,
                next: 1,
                header: header.to_vec(),
                length,
                received: header_len,
                prefix: header.to_vec(),
            });
        }
        let store = self.active.as_mut().ok_or(Error::Invalid)?;
        if entity != store.entity || sequence != store.next || header != store.header {
            return Err(Error::Invalid);
        }
        store.next = sequence.checked_add(1).ok_or(Error::Invalid)?;
        store.received = store
            .received
            .checked_add(payload.len())
            .ok_or(Error::Invalid)?;
        if store.received > store.length {
            return Err(Error::Invalid);
        }
        let preview = payload
            .len()
            .min(PREFIX_LIMIT.saturating_sub(store.prefix.len()));
        store.prefix.extend_from_slice(&payload[..preview]);
        if store.received == store.length {
            validate_store(&store.prefix, store.length)?;
            if let Some(report) = report {
                report.binary_preview(
                    "JPEG.C2PA (Content Credentials)",
                    &store.prefix,
                    store.length,
                );
            }
            self.active = None;
        }
        Ok(())
    }

    // C2PA packets must be contiguous. A different marker cannot interrupt an
    // unfinished manifest, and EOF cannot silently discard a partial store.
    pub(super) fn boundary(&self) -> Result<()> {
        if self.active.is_some() {
            Err(Error::Invalid)
        } else {
            Ok(())
        }
    }
}

fn box_header(bytes: &[u8], kind: &[u8; 4]) -> Result<(usize, usize)> {
    let header = bytes.get(..8).ok_or(Error::Invalid)?;
    if &header[4..8] != kind {
        return Err(Error::Unsupported);
    }
    let short = u32::from_be_bytes(header[..4].try_into().map_err(|_| Error::Invalid)?);
    let (length, header_len) = if short == 1 {
        let extended = bytes.get(8..16).ok_or(Error::Invalid)?;
        (
            u64::from_be_bytes(extended.try_into().map_err(|_| Error::Invalid)?),
            16,
        )
    } else {
        (u64::from(short), 8)
    };
    if length < header_len as u64 || length > crate::MAX_IMAGE_BYTES as u64 {
        return Err(Error::Invalid);
    }
    Ok((length as usize, header_len))
}

fn validate_store(prefix: &[u8], length: usize) -> Result<()> {
    let (declared, header_len) = box_header(prefix, b"jumb")?;
    if declared != length {
        return Err(Error::Invalid);
    }
    let description = prefix.get(header_len..).ok_or(Error::Invalid)?;
    let (description_len, description_header) = box_header(description, b"jumd")?;
    let identity_end = description_header + 22; // UUID, toggles, "c2pa\0"
    if description_len < identity_end || description_len >= length - header_len {
        return Err(Error::Invalid);
    }
    let identity = description
        .get(description_header..identity_end)
        .ok_or(Error::Invalid)?;
    if &identity[..16] != C2PA_UUID || identity[16] & 2 == 0 || &identity[17..] != b"c2pa\0" {
        return Err(Error::Unsupported);
    }
    Ok(())
}

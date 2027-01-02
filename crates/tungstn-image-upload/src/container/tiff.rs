//! Classic TIFF compaction: retain qualified rendering fields and encoded
//! strips/tiles, rebase all retained references, and discard every other byte.
//! BigTIFF, RAW, unknown private tags and unqualified codecs fail closed.
use super::*;
use std::{collections::BTreeMap, ops::Range};

mod policy;
mod reader;
mod writer;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Image,
    Exif,
    Gps,
    Interop,
}

struct Entry<'a> {
    tag: u16,
    kind: u16,
    count: usize,
    at: usize,
    data: &'a [u8],
}

struct Directory<'a> {
    role: Role,
    entries: BTreeMap<u16, Entry<'a>>,
    children: BTreeMap<u16, Vec<Directory<'a>>>,
    next: Option<Box<Directory<'a>>>,
    blocks: Vec<&'a [u8]>,
    offset_tag: Option<u16>,
}

#[derive(Clone, Copy)]
struct Order(bool);

impl Order {
    fn short(self, bytes: &[u8]) -> Result<u16> {
        let v = bytes
            .get(..2)
            .ok_or(Error::Invalid)?
            .try_into()
            .map_err(|_| Error::Invalid)?;
        Ok(if self.0 {
            u16::from_le_bytes(v)
        } else {
            u16::from_be_bytes(v)
        })
    }
    fn long(self, bytes: &[u8]) -> Result<u32> {
        let v = bytes
            .get(..4)
            .ok_or(Error::Invalid)?
            .try_into()
            .map_err(|_| Error::Invalid)?;
        Ok(if self.0 {
            u32::from_le_bytes(v)
        } else {
            u32::from_be_bytes(v)
        })
    }
    fn put_short(self, bytes: &mut [u8], n: u16) {
        bytes[..2].copy_from_slice(&if self.0 {
            n.to_le_bytes()
        } else {
            n.to_be_bytes()
        });
    }
    fn put_long(self, bytes: &mut [u8], n: u32) {
        bytes[..4].copy_from_slice(&if self.0 {
            n.to_le_bytes()
        } else {
            n.to_be_bytes()
        });
    }
}

impl Entry<'_> {
    fn numbers(&self, order: Order) -> Result<Vec<u32>> {
        if self.count > 65_536 {
            return Err(Error::TooLarge);
        }
        match self.kind {
            1 => Ok(self.data.iter().map(|b| u32::from(*b)).collect()),
            3 => self
                .data
                .as_chunks::<2>()
                .0
                .iter()
                .map(|v| order.short(v).map(u32::from))
                .collect(),
            4 | 13 => self
                .data
                .as_chunks::<4>()
                .0
                .iter()
                .map(|v| order.long(v))
                .collect(),
            _ => Err(Error::Invalid),
        }
    }
    fn scalar(&self, order: Order) -> Result<u32> {
        if self.count != 1 {
            return Err(Error::Invalid);
        }
        self.numbers(order)?.first().copied().ok_or(Error::Invalid)
    }
}

pub(super) fn inspect(input: &[u8]) -> Result<Container> {
    let order = match input.get(..4) {
        Some(b"II*\0") => Order(true),
        Some(b"MM\0*") => Order(false),
        _ => return Err(Error::Unsupported),
    };
    if input.len() < 8 {
        return Err(Error::Invalid);
    }
    let mut reader = reader::Reader::new(input, order)?;
    let first = order.long(&input[4..])? as usize;
    let root = reader.directory(first, Role::Image, "IFD0", 0)?;
    reader.report_unused()?;
    let mut rendering = Sha256::new();
    digest(&root, &mut rendering);
    let bytes = writer::encode(&root, order)?;
    let mut result = finish(bytes, rendering, None, reader.report);
    result.xmp_ranges = reader.xmp_ranges;
    Ok(result)
}

fn digest(directory: &Directory<'_>, hash: &mut Sha256) {
    if directory.entries.is_empty() && directory.children.is_empty() {
        return;
    }
    hash.update([directory.role as u8]);
    for (tag, entry) in &directory.entries {
        if Some(*tag) == directory.offset_tag || directory.children.contains_key(tag) {
            continue;
        }
        hash.update(tag.to_be_bytes());
        hash.update(entry.kind.to_be_bytes());
        hash.update((entry.count as u64).to_be_bytes());
        hash.update(entry.data);
    }
    for block in &directory.blocks {
        hash.update((block.len() as u64).to_be_bytes());
        hash.update(block);
    }
    for (tag, children) in &directory.children {
        hash.update(tag.to_be_bytes());
        hash.update((children.len() as u64).to_be_bytes());
        for child in children {
            digest(child, hash);
        }
    }
    hash.update([0xff]);
    if let Some(next) = &directory.next {
        digest(next, hash);
    }
}

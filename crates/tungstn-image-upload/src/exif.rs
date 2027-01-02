//! A fixed rendering-field policy, and an independent validator for the small
//! EXIF block rebuilt by Exiv2. No source metadata text becomes a CLI command.
use crate::{PreparationError as Error, Result};
use std::collections::BTreeMap;

pub(crate) struct Field {
    pub(crate) key: &'static str,
    tag: u16,
    group: u8,
    kind: u16,
    count: usize,
}

pub(crate) const FIELDS: &[Field] = &[
    Field {
        key: "Exif.Iop.InteroperabilityIndex",
        tag: 1,
        group: 2,
        kind: 2,
        count: 4,
    },
    Field {
        key: "Exif.Image.Orientation",
        tag: 0x112,
        group: 0,
        kind: 3,
        count: 1,
    },
    Field {
        key: "Exif.Image.XResolution",
        tag: 0x11a,
        group: 0,
        kind: 5,
        count: 1,
    },
    Field {
        key: "Exif.Image.YResolution",
        tag: 0x11b,
        group: 0,
        kind: 5,
        count: 1,
    },
    Field {
        key: "Exif.Image.ResolutionUnit",
        tag: 0x128,
        group: 0,
        kind: 3,
        count: 1,
    },
    Field {
        key: "Exif.Image.TransferFunction",
        tag: 0x12d,
        group: 0,
        kind: 3,
        count: 768,
    },
    Field {
        key: "Exif.Image.WhitePoint",
        tag: 0x13e,
        group: 0,
        kind: 5,
        count: 2,
    },
    Field {
        key: "Exif.Image.PrimaryChromaticities",
        tag: 0x13f,
        group: 0,
        kind: 5,
        count: 6,
    },
    Field {
        key: "Exif.Image.YCbCrPositioning",
        tag: 0x213,
        group: 0,
        kind: 3,
        count: 1,
    },
    Field {
        key: "Exif.Photo.ColorSpace",
        tag: 0xa001,
        group: 1,
        kind: 3,
        count: 1,
    },
    Field {
        key: "Exif.Photo.Gamma",
        tag: 0xa500,
        group: 1,
        kind: 5,
        count: 1,
    },
];

pub(crate) type Values = BTreeMap<&'static str, Vec<u32>>;

pub(crate) fn parse_listing(text: &[u8]) -> Result<Values> {
    let mut values = Values::new();
    for line in std::str::from_utf8(text)
        .map_err(|_| Error::Invalid)?
        .lines()
    {
        let mut words = line.split_whitespace();
        let key = words.next().ok_or(Error::Invalid)?;
        let field = FIELDS
            .iter()
            .find(|f| f.key == key)
            .ok_or(Error::Unsupported)?;
        let kind = words.next().ok_or(Error::Invalid)?;
        let count: usize = words
            .next()
            .ok_or(Error::Invalid)?
            .parse()
            .map_err(|_| Error::Invalid)?;
        if count != field.count
            || kind
                != match field.kind {
                    2 => "Ascii",
                    3 => "Short",
                    _ => "Rational",
                }
        {
            return Err(Error::Invalid);
        }
        let mut numbers = Vec::new();
        for word in words {
            if field.kind == 5 {
                let (n, d) = word.split_once('/').ok_or(Error::Invalid)?;
                let n = n.parse::<u32>().map_err(|_| Error::Invalid)?;
                let d = d.parse::<u32>().map_err(|_| Error::Invalid)?;
                if d == 0 {
                    return Err(Error::Invalid);
                }
                numbers.extend([n, d]);
            } else if field.kind == 2 {
                if !matches!(word, "R98" | "R03") {
                    return Err(Error::Unsupported);
                }
                numbers.extend(word.bytes().map(u32::from));
                numbers.push(0);
            } else {
                numbers.push(word.parse::<u16>().map_err(|_| Error::Invalid)? as u32);
            }
        }
        if numbers.len() != count * if field.kind == 5 { 2 } else { 1 } {
            return Err(Error::Invalid);
        }
        match key {
            "Exif.Image.Orientation" if !(1..=8).contains(&numbers[0]) => {
                return Err(Error::Invalid);
            }
            "Exif.Image.ResolutionUnit" if !(1..=3).contains(&numbers[0]) => {
                return Err(Error::Invalid);
            }
            "Exif.Image.YCbCrPositioning" if !(1..=2).contains(&numbers[0]) => {
                return Err(Error::Invalid);
            }
            _ => {}
        }
        if values.insert(field.key, numbers).is_some() {
            return Err(Error::Invalid);
        }
    }
    Ok(values)
}

pub(crate) fn commands(values: &Values) -> String {
    let mut commands = String::new();
    for field in FIELDS {
        let Some(numbers) = values.get(field.key) else {
            continue;
        };
        let data = if field.kind == 5 {
            numbers
                .as_chunks::<2>()
                .0
                .iter()
                .map(|v| format!("{}/{}", v[0], v[1]))
                .collect::<Vec<_>>()
                .join(" ")
        } else if field.kind == 2 {
            numbers
                .iter()
                .take(3)
                .map(|v| char::from(*v as u8))
                .collect()
        } else {
            numbers
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(" ")
        };
        commands.push_str(&format!(
            "set {} {} {}\n",
            field.key,
            match field.kind {
                2 => "Ascii",
                3 => "Short",
                _ => "Rational",
            },
            data
        ));
    }
    commands
}

pub(crate) fn validate(bytes: Option<&[u8]>, expected: &Values) -> Result<()> {
    let Some(bytes) = bytes else {
        return if expected.is_empty() {
            Ok(())
        } else {
            Err(Error::Failed)
        };
    };
    if bytes.len() < 8 || bytes.len() > 16 * 1024 {
        return Err(Error::Failed);
    }
    let le = match &bytes[..4] {
        b"II*\0" => true,
        b"MM\0*" => false,
        _ => return Err(Error::Failed),
    };
    let mut reader = Reader {
        bytes,
        le,
        used: vec![false; bytes.len()],
        values: Values::new(),
    };
    reader.used[..8].fill(true);
    let first = reader.u32(4)? as usize;
    reader.ifd(first, 0)?;
    if &reader.values != expected {
        return Err(Error::Failed);
    }
    // Deleted payloads must not survive in unreferenced padding or trailers.
    if bytes
        .iter()
        .zip(reader.used)
        .any(|(byte, used)| !used && *byte != 0)
    {
        return Err(Error::Failed);
    }
    Ok(())
}

struct Reader<'a> {
    bytes: &'a [u8],
    le: bool,
    used: Vec<bool>,
    values: Values,
}
impl Reader<'_> {
    fn u16(&self, at: usize) -> Result<u16> {
        let v = self
            .bytes
            .get(at..at + 2)
            .ok_or(Error::Failed)?
            .try_into()
            .map_err(|_| Error::Failed)?;
        Ok(if self.le {
            u16::from_le_bytes(v)
        } else {
            u16::from_be_bytes(v)
        })
    }
    fn u32(&self, at: usize) -> Result<u32> {
        let v = self
            .bytes
            .get(at..at + 4)
            .ok_or(Error::Failed)?
            .try_into()
            .map_err(|_| Error::Failed)?;
        Ok(if self.le {
            u32::from_le_bytes(v)
        } else {
            u32::from_be_bytes(v)
        })
    }
    fn ifd(&mut self, at: usize, group: u8) -> Result<()> {
        let count = self.u16(at)? as usize;
        if count > FIELDS.len() + 1 {
            return Err(Error::Failed);
        }
        let end = at + 2 + count * 12 + 4;
        let used = self.used.get_mut(at..end).ok_or(Error::Failed)?;
        if used.iter().any(|used| *used) {
            return Err(Error::Failed);
        }
        used.fill(true);
        if self.u32(end - 4)? != 0 {
            return Err(Error::Failed);
        }
        let mut child = None;
        for i in 0..count {
            let pos = at + 2 + i * 12;
            let tag = self.u16(pos)?;
            let kind = self.u16(pos + 2)?;
            let count = self.u32(pos + 4)? as usize;
            if group < 2
                && tag == if group == 0 { 0x8769 } else { 0xa005 }
                && kind == 4
                && count == 1
                && child.is_none()
            {
                child = Some(self.u32(pos + 8)? as usize);
                continue;
            }
            let field = FIELDS
                .iter()
                .find(|f| f.tag == tag && f.group == group)
                .ok_or(Error::Failed)?;
            if kind != field.kind || count != field.count {
                return Err(Error::Failed);
            }
            let size = count
                * match kind {
                    2 => 1,
                    3 => 2,
                    _ => 8,
                };
            let data = if size <= 4 {
                pos + 8
            } else {
                self.u32(pos + 8)? as usize
            };
            if size > 4 {
                let used = self.used.get_mut(data..data + size).ok_or(Error::Failed)?;
                if used.iter().any(|used| *used) {
                    return Err(Error::Failed);
                }
                used.fill(true);
            } else if self
                .bytes
                .get(data + size..pos + 12)
                .ok_or(Error::Failed)?
                .iter()
                .any(|b| *b != 0)
            {
                return Err(Error::Failed);
            }
            let numbers = if kind == 2 {
                self.bytes
                    .get(data..data + count)
                    .ok_or(Error::Failed)?
                    .iter()
                    .map(|b| u32::from(*b))
                    .collect()
            } else if kind == 3 {
                (0..count)
                    .map(|n| self.u16(data + n * 2).map(u32::from))
                    .collect::<Result<Vec<_>>>()?
            } else {
                (0..count * 2)
                    .map(|n| self.u32(data + n * 4))
                    .collect::<Result<Vec<_>>>()?
            };
            if self.values.insert(field.key, numbers).is_some() {
                return Err(Error::Failed);
            }
        }
        if let Some(child) = child {
            self.ifd(child, group + 1)?;
        }
        Ok(())
    }
}

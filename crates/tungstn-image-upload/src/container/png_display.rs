//! Additional standard PNG display chunks (PNG Third Edition, section 11).
use super::*;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct DisplayChunks {
    palette_entries: Option<usize>,
    palette_names: HashSet<Vec<u8>>,
    cicp: bool,
    mdcv: bool,
}

impl DisplayChunks {
    pub(super) fn inspect(&mut self, kind: &[u8], data: &[u8], image_data: bool) -> Result<()> {
        if image_data {
            return Err(Error::Invalid);
        }
        if matches!(kind, b"cICP" | b"mDCV" | b"cLLI") && self.palette_entries.is_some() {
            return Err(Error::Invalid);
        }
        match kind {
            b"PLTE" => {
                if data.is_empty() || data.len() > 768 || !data.len().is_multiple_of(3) {
                    return Err(Error::Invalid);
                }
                self.palette_entries = Some(data.len() / 3);
            }
            b"cICP" => {
                if data.len() != 4 || data[2] != 0 || data[3] > 1 {
                    return Err(Error::Invalid);
                }
                self.cicp = true;
            }
            b"mDCV" => {
                if data.len() != 24 {
                    return Err(Error::Invalid);
                }
                for xy in data[..16].as_chunks::<4>().0 {
                    let x = u16::from_be_bytes([xy[0], xy[1]]) as u32;
                    let y = u16::from_be_bytes([xy[2], xy[3]]) as u32;
                    if x + y > 50_000 {
                        return Err(Error::Invalid);
                    }
                }
                let max = integer(&data[16..20])?;
                let min = integer(&data[20..24])?;
                if min > max {
                    return Err(Error::Invalid);
                }
                self.mdcv = true;
            }
            b"cLLI" => {
                if data.len() != 8 {
                    return Err(Error::Invalid);
                }
                let max = integer(&data[..4])?;
                let average = integer(&data[4..])?;
                if max != 0 && average > max {
                    return Err(Error::Invalid);
                }
            }
            b"hIST" => {
                if self.palette_entries.is_none_or(|n| data.len() != n * 2) {
                    return Err(Error::Invalid);
                }
            }
            b"sPLT" => {
                let name_len = data.iter().position(|b| *b == 0).ok_or(Error::Invalid)?;
                let name = &data[..name_len];
                if !(1..=79).contains(&name_len)
                    || name.iter().any(|b| !matches!(b, 32..=126 | 161..=255))
                    || name.first() == Some(&b' ')
                    || name.last() == Some(&b' ')
                    || name.windows(2).any(|pair| pair == b"  ")
                    || !self.palette_names.insert(name.to_vec())
                {
                    return Err(Error::Invalid);
                }
                let entry_len = match data.get(name_len + 1) {
                    Some(8) => 6,
                    Some(16) => 10,
                    _ => return Err(Error::Invalid),
                };
                let entries = &data[name_len + 2..];
                if entries.is_empty() || !entries.len().is_multiple_of(entry_len) {
                    return Err(Error::Invalid);
                }
                let mut previous = u16::MAX;
                for entry in entries.chunks_exact(entry_len) {
                    let frequency =
                        u16::from_be_bytes([entry[entry_len - 2], entry[entry_len - 1]]);
                    if frequency > previous {
                        return Err(Error::Invalid);
                    }
                    previous = frequency;
                }
            }
            _ => return Err(Error::Unsupported),
        }
        Ok(())
    }

    pub(super) fn finish(&self) -> Result<()> {
        if self.mdcv && !self.cicp {
            Err(Error::Invalid)
        } else {
            Ok(())
        }
    }
}

fn integer(bytes: &[u8]) -> Result<u32> {
    let value = u32::from_be_bytes(bytes.try_into().map_err(|_| Error::Invalid)?);
    if value > 0x7fff_ffff {
        Err(Error::Invalid)
    } else {
        Ok(value)
    }
}

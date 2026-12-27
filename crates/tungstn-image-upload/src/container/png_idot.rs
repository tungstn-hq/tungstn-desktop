//! Apple's optional parallel-decoding index. Offsets are relative to the start
//! of iDOT, not the file. Keep it only while all referenced IDAT chunks stay at
//! those offsets, including after our own metadata removal.
//! <https://w3c.github.io/png/extensions/Overview.html#iDOT>
use super::*;
use std::ops::Range;

#[cfg(test)]
mod tests;

pub(super) struct Hint<'a> {
    data: &'a [u8],
    source_start: usize,
    output_start: usize,
    last_offset: usize,
    next_segment: usize,
    saw_image_data: bool,
    source_valid: bool,
    output_valid: bool,
}

impl<'a> Hint<'a> {
    pub(super) fn new(
        data: &'a [u8],
        source_start: usize,
        output_start: usize,
        height: u32,
    ) -> Result<Self> {
        let count = integer(data.get(..4).ok_or(Error::Invalid)?)?;
        if count == 0 || u64::from(count) * 12 + 4 != data.len() as u64 {
            return Err(Error::Invalid);
        }
        let mut next_row = 0_u32;
        let mut previous_offset = data.len() + 11;
        for segment in data[4..].as_chunks::<12>().0 {
            let first_row = integer(&segment[..4])?;
            let rows = integer(&segment[4..8])?;
            let offset = integer(&segment[8..])? as usize;
            if first_row != next_row || rows == 0 || offset <= previous_offset {
                return Err(Error::Invalid);
            }
            next_row = next_row.checked_add(rows).ok_or(Error::Invalid)?;
            if next_row > height || source_start.checked_add(offset).is_none() {
                return Err(Error::Invalid);
            }
            previous_offset = offset;
        }
        if next_row != height {
            return Err(Error::Invalid);
        }
        Ok(Self {
            data,
            source_start,
            output_start,
            last_offset: previous_offset,
            next_segment: 0,
            saw_image_data: false,
            source_valid: true,
            output_valid: true,
        })
    }

    pub(super) fn source_chunk_range(&self) -> Range<usize> {
        self.source_start..self.source_start + self.data.len() + 12
    }

    pub(super) fn referenced_span(&self) -> Range<usize> {
        self.source_start..self.source_start + self.last_offset
    }

    pub(super) fn image_data(&mut self, source_start: usize, output_start: usize, length: usize) {
        let Some(segment) = self.data[4..].as_chunks::<12>().0.get(self.next_segment) else {
            return;
        };
        // All fields and additions were checked in new().
        let offset =
            u32::from_be_bytes([segment[8], segment[9], segment[10], segment[11]]) as usize;
        let target = self.source_start + offset;
        if !self.saw_image_data && target != source_start {
            self.source_valid = false;
        }
        self.saw_image_data = true;
        if target == source_start {
            self.source_valid &= length > 0;
            self.output_valid &= output_start.checked_sub(self.output_start) == Some(offset);
            self.next_segment += 1;
        } else if target < source_start {
            self.source_valid = false;
        }
    }

    pub(super) fn finish(self, output: &mut Vec<u8>, clean: bool) -> Result<Option<Range<usize>>> {
        let source_valid = self.source_valid && self.next_segment == (self.data.len() - 4) / 12;
        if !source_valid && !clean {
            return Err(Error::Invalid);
        }
        if !source_valid || !self.output_valid {
            // Native rewriting or our final removal moved referenced chunks.
            // The pixel stream is intact; discard only the unusable hint.
            output.drain(self.output_start..self.output_start + self.data.len() + 12);
            return Ok(None);
        }
        Ok(Some(
            self.output_start + 8..self.output_start + 8 + self.data.len(),
        ))
    }
}

fn integer(bytes: &[u8]) -> Result<u32> {
    Ok(u32::from_be_bytes(
        bytes.try_into().map_err(|_| Error::Invalid)?,
    ))
}

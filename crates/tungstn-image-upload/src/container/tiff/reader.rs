use super::*;
use std::collections::HashSet;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Use {
    Directory,
    Value,
    Pixels,
}

pub(super) struct Reader<'a> {
    input: &'a [u8],
    order: Order,
    ranges: BTreeMap<usize, (usize, Use)>,
    directories: HashSet<usize>,
    entries: usize,
    blocks: usize,
    pub(super) report: crate::MetadataRemoval,
    pub(super) xmp_ranges: Vec<Range<usize>>,
}

impl<'a> Reader<'a> {
    pub(super) fn new(input: &'a [u8], order: Order) -> Result<Self> {
        let mut reader = Self {
            input,
            order,
            ranges: BTreeMap::new(),
            directories: HashSet::new(),
            entries: 0,
            blocks: 0,
            report: crate::MetadataRemoval::default(),
            xmp_ranges: Vec::new(),
        };
        reader.range(0, 8, Use::Directory)?;
        Ok(reader)
    }

    fn range(&mut self, at: usize, length: usize, usage: Use) -> Result<&'a [u8]> {
        let end = at
            .checked_add(length)
            .filter(|end| *end <= self.input.len())
            .ok_or(Error::Invalid)?;
        if length == 0 {
            return Ok(&self.input[at..end]);
        }
        if let Some((&start, &(previous_end, previous_usage))) =
            self.ranges.range(..=at).next_back()
        {
            if start == at
                && previous_end == end
                && usage == previous_usage
                && usage != Use::Directory
            {
                return Ok(&self.input[at..end]);
            }
            if previous_end > at {
                return Err(Error::Invalid);
            }
        }
        if self
            .ranges
            .range(at..)
            .next()
            .is_some_and(|(&next, _)| next < end)
        {
            return Err(Error::Invalid);
        }
        self.ranges.insert(at, (end, usage));
        Ok(&self.input[at..end])
    }

    pub(super) fn directory(
        &mut self,
        at: usize,
        role: Role,
        path: &str,
        depth: usize,
    ) -> Result<Directory<'a>> {
        if depth >= 32 || self.directories.len() >= 128 {
            return Err(Error::TooLarge);
        }
        if at < 8 || !at.is_multiple_of(2) || !self.directories.insert(at) {
            return Err(Error::Invalid);
        }
        let count = self
            .order
            .short(self.input.get(at..).ok_or(Error::Invalid)?)? as usize;
        self.entries = self.entries.checked_add(count).ok_or(Error::TooLarge)?;
        if self.entries > 65_536 {
            return Err(Error::TooLarge);
        }
        let bytes = self.range(at, 2 + count * 12 + 4, Use::Directory)?;
        let next = self.order.long(&bytes[2 + count * 12..])? as usize;
        if role != Role::Image && next != 0 {
            return Err(Error::Unsupported);
        }
        let mut directory = Directory {
            role,
            entries: BTreeMap::new(),
            children: BTreeMap::new(),
            next: None,
            blocks: Vec::new(),
            offset_tag: None,
        };
        let mut seen = HashSet::new();
        for i in 0..count {
            let value = &bytes[2 + i * 12..2 + (i + 1) * 12];
            let tag = self.order.short(value)?;
            if !seen.insert(tag) {
                return Err(Error::Invalid);
            }
            let kind = self.order.short(&value[2..])?;
            let count = self.order.long(&value[4..])? as usize;
            let unit = match kind {
                1 | 2 | 6 | 7 => 1,
                3 | 8 => 2,
                4 | 9 | 11 | 13 => 4,
                5 | 10 | 12 => 8,
                _ => return Err(Error::Unsupported),
            };
            let length = count
                .checked_mul(unit)
                .filter(|n| *n <= self.input.len())
                .ok_or(Error::Invalid)?;
            let location = if length <= 4 {
                at + 2 + i * 12 + 8
            } else {
                self.order.long(&value[8..])? as usize
            };
            let data = if length <= 4 {
                if value[8 + length..].iter().any(|b| *b != 0) {
                    self.report
                        .binary("TIFF.InlinePadding", &value[8 + length..]);
                }
                &value[8..8 + length]
            } else {
                if location < 8 || !location.is_multiple_of(2) {
                    return Err(Error::Invalid);
                }
                self.range(location, length, Use::Value)?
            };
            let entry = Entry {
                tag,
                kind,
                count,
                at: location,
                data,
            };
            match policy::action(role, &entry, self.order)? {
                policy::Action::Keep => {
                    if role != Role::Image || policy::display_tag(tag) {
                        policy::describe(&mut self.report, path, &entry, self.order, true);
                    }
                    directory.entries.insert(tag, entry);
                }
                policy::Action::Drop => {
                    if role == Role::Image && tag == 700 {
                        let range = entry.at..entry.at + entry.data.len();
                        if !self.xmp_ranges.contains(&range) {
                            self.xmp_ranges.push(range);
                        }
                    }
                    policy::describe(&mut self.report, path, &entry, self.order, false);
                }
                policy::Action::Child(child_role) => {
                    let offsets = entry.numbers(self.order)?;
                    let mut children = Vec::new();
                    for (n, offset) in offsets.into_iter().enumerate() {
                        let suffix = match child_role {
                            Role::Image => "SubIFD",
                            Role::Exif => "EXIF",
                            Role::Gps => "GPS",
                            Role::Interop => "Interop",
                        };
                        let child = self.directory(
                            offset as usize,
                            child_role,
                            &format!("{path}.{suffix}{n}"),
                            depth + 1,
                        )?;
                        if child.role == Role::Image
                            || !child.entries.is_empty()
                            || !child.children.is_empty()
                        {
                            children.push(child);
                        }
                    }
                    if !children.is_empty() {
                        directory.children.insert(tag, children);
                        directory.entries.insert(tag, entry);
                    }
                }
            }
        }
        if role == Role::Image {
            self.raster(&mut directory)?;
        }
        if next != 0 {
            directory.next = Some(Box::new(self.directory(
                next,
                role,
                &format!("{path}.Next"),
                depth + 1,
            )?));
        }
        Ok(directory)
    }

    fn raster(&mut self, directory: &mut Directory<'a>) -> Result<()> {
        let scalar = |tag, default| -> Result<u32> {
            directory
                .entries
                .get(&tag)
                .map_or(Ok(default), |v| v.scalar(self.order))
        };
        let width = scalar(256, 0)?;
        let height = scalar(257, 0)?;
        let samples = scalar(277, 1)?;
        let compression = scalar(259, 1)?;
        let photo = scalar(262, u32::MAX)?;
        let planar = scalar(284, 1)?;
        let predictor = scalar(317, 1)?;
        if width == 0 || height == 0 {
            return Err(Error::Invalid);
        }
        if !(1..=8).contains(&samples)
            || !matches!(planar, 1 | 2)
            || !matches!(compression, 1 | 2 | 3 | 4 | 5 | 7 | 8 | 32773 | 32946)
            || !matches!(photo, 0 | 1 | 2 | 3 | 5 | 6 | 8)
            || !matches!(predictor, 1 | 2)
        {
            return Err(Error::Unsupported);
        }
        let bits = directory
            .entries
            .get(&258)
            .map_or(Ok(vec![1]), |v| v.numbers(self.order))?;
        if bits.len() != samples as usize
            || bits
                .iter()
                .any(|b| *b != bits[0] || !matches!(b, 1 | 2 | 4 | 8 | 16))
        {
            return Err(Error::Unsupported);
        }
        if let Some(format) = directory.entries.get(&339)
            && (format.count != samples as usize
                || format.numbers(self.order)?.iter().any(|n| *n != 1))
        {
            return Err(Error::Unsupported);
        }
        // Only standard CMYK separations are qualified. Spot inks require
        // interpreting InkNames and printer-specific color data.
        if photo == 5 && (scalar(332, 1)? != 1 || scalar(334, 4)? != 4) {
            return Err(Error::Unsupported);
        }
        let base_samples = match photo {
            0 | 1 | 3 => 1,
            5 => 4,
            _ => 3,
        };
        if samples < base_samples {
            return Err(Error::Invalid);
        }
        let extras = directory
            .entries
            .get(&338)
            .map_or(Ok(Vec::new()), |v| v.numbers(self.order))?;
        if extras.len() != (samples - base_samples) as usize || extras.iter().any(|n| *n > 2) {
            return Err(Error::Invalid);
        }
        if photo == 3
            && directory
                .entries
                .get(&320)
                .is_none_or(|v| v.count != 3 * (1 << bits[0]))
        {
            return Err(Error::Invalid);
        }
        if matches!(compression, 2..=4) && (samples != 1 || bits[0] != 1 || !matches!(photo, 0 | 1))
        {
            return Err(Error::Unsupported);
        }
        if predictor == 2 && (!matches!(bits[0], 8 | 16) || !matches!(compression, 5 | 8 | 32946)) {
            return Err(Error::Unsupported);
        }
        if photo == 6 && compression != 7 {
            return Err(Error::Unsupported);
        }
        if compression == 7 && (bits[0] != 8 || planar != 1 || !matches!(photo, 0 | 1 | 2 | 5 | 6))
        {
            return Err(Error::Unsupported);
        }
        let tiled = directory.entries.contains_key(&324);
        if tiled
            && [273, 278, 279]
                .iter()
                .any(|tag| directory.entries.contains_key(tag))
        {
            return Err(Error::Invalid);
        }
        if !tiled
            && [322, 323, 325]
                .iter()
                .any(|tag| directory.entries.contains_key(tag))
        {
            return Err(Error::Invalid);
        }
        let (offset_tag, count_tag, columns, rows, across) = if tiled {
            let w = scalar(322, 0)?;
            let h = scalar(323, 0)?;
            if w == 0 || h == 0 || !w.is_multiple_of(16) || !h.is_multiple_of(16) {
                return Err(Error::Invalid);
            }
            (324, 325, w, h, width.div_ceil(w))
        } else {
            let rows = scalar(278, u32::MAX)?;
            if rows == 0 {
                return Err(Error::Invalid);
            }
            (273, 279, width, rows, 1)
        };
        let per_plane = u64::from(across) * u64::from(height.div_ceil(rows));
        let planes = if planar == 2 { samples } else { 1 };
        let count = per_plane
            .checked_mul(u64::from(planes))
            .filter(|n| *n <= 65_536)
            .ok_or(Error::TooLarge)? as usize;
        let offsets = directory
            .entries
            .get(&offset_tag)
            .ok_or(Error::Invalid)?
            .numbers(self.order)?;
        let lengths = directory
            .entries
            .get(&count_tag)
            .ok_or(Error::Invalid)?
            .numbers(self.order)?;
        if offsets.len() != count || lengths.len() != count {
            return Err(Error::Invalid);
        }
        self.blocks += count;
        if self.blocks > 65_536 {
            return Err(Error::TooLarge);
        }
        for (i, (offset, length)) in offsets.into_iter().zip(lengths).enumerate() {
            if offset < 8 || length == 0 {
                return Err(Error::Invalid);
            }
            if compression == 1 {
                let row_bits = u64::from(columns)
                    * u64::from(bits[0])
                    * u64::from(if planar == 2 { 1 } else { samples });
                let block_rows = if tiled {
                    rows
                } else {
                    rows.min(height - (i % per_plane as usize) as u32 * rows)
                };
                if u64::from(length) != row_bits.div_ceil(8) * u64::from(block_rows) {
                    return Err(Error::Invalid);
                }
            }
            let data = self.range(offset as usize, length as usize, Use::Pixels)?;
            if compression == 7 {
                policy::validate_jpeg_stream(data, false)?;
            }
            directory.blocks.push(data);
        }
        directory.offset_tag = Some(offset_tag);
        Ok(())
    }

    pub(super) fn report_unused(&mut self) -> Result<()> {
        let mut end = 0;
        for (&start, &(next, _)) in &self.ranges {
            let bytes = &self.input[end..start];
            if bytes.iter().any(|b| *b != 0) {
                self.report.binary("TIFF.UnreferencedData", bytes);
            }
            end = next;
        }
        let bytes = &self.input[end..];
        if bytes.iter().any(|b| *b != 0) {
            self.report.binary("TIFF.UnreferencedData", bytes);
        }
        Ok(())
    }
}

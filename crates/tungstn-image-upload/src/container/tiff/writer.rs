use super::*;

pub(super) fn encode(root: &Directory<'_>, order: Order) -> Result<Vec<u8>> {
    let mut writer = Writer {
        bytes: if order.0 {
            b"II*\0\0\0\0\0"
        } else {
            b"MM\0*\0\0\0\0"
        }
        .to_vec(),
        order,
    };
    let root = writer.directory(root)?;
    order.put_long(&mut writer.bytes[4..], root as u32);
    Ok(writer.bytes)
}

struct Writer {
    bytes: Vec<u8>,
    order: Order,
}

impl Writer {
    fn append(&mut self, bytes: &[u8]) -> Result<usize> {
        let alignment = self.bytes.len() & 1;
        let at = self.bytes.len() + alignment;
        if at
            .checked_add(bytes.len())
            .is_none_or(|end| end > crate::MAX_IMAGE_BYTES)
        {
            return Err(Error::TooLarge);
        }
        self.bytes.resize(at, 0);
        self.bytes.extend(bytes);
        Ok(at)
    }

    fn value(&mut self, at: usize, bytes: &[u8]) -> Result<usize> {
        if bytes.len() <= 4 {
            self.bytes[at..at + bytes.len()].copy_from_slice(bytes);
            Ok(at)
        } else {
            let location = self.append(bytes)?;
            self.order.put_long(&mut self.bytes[at..], location as u32);
            Ok(location)
        }
    }

    fn directory(&mut self, directory: &Directory<'_>) -> Result<usize> {
        let count = directory.entries.len();
        let at = self.append(&vec![0; 2 + count * 12 + 4])?;
        self.order.put_short(&mut self.bytes[at..], count as u16);
        let mut locations = BTreeMap::new();
        for (i, (tag, entry)) in directory.entries.iter().enumerate() {
            let pos = at + 2 + i * 12;
            self.order.put_short(&mut self.bytes[pos..], *tag);
            let references = if Some(*tag) == directory.offset_tag {
                Some(directory.blocks.len())
            } else {
                directory.children.get(tag).map(Vec::len)
            };
            let (kind, count) = references.map_or((entry.kind, entry.count), |n| (4, n));
            self.order.put_short(&mut self.bytes[pos + 2..], kind);
            self.order
                .put_long(&mut self.bytes[pos + 4..], count as u32);
            let value = if references.is_some() {
                self.value(pos + 8, &vec![0; count * 4])?
            } else {
                self.value(pos + 8, entry.data)?
            };
            if references.is_some() {
                locations.insert(*tag, value);
            }
        }
        if let Some(tag) = directory.offset_tag {
            let values = *locations.get(&tag).ok_or(Error::Failed)?;
            for (i, block) in directory.blocks.iter().enumerate() {
                let location = self.append(block)?;
                self.order
                    .put_long(&mut self.bytes[values + i * 4..], location as u32);
            }
        }
        for (tag, children) in &directory.children {
            let values = *locations.get(tag).ok_or(Error::Failed)?;
            for (i, child) in children.iter().enumerate() {
                let location = self.directory(child)?;
                self.order
                    .put_long(&mut self.bytes[values + i * 4..], location as u32);
            }
        }
        if let Some(next) = &directory.next {
            let location = self.directory(next)?;
            self.order
                .put_long(&mut self.bytes[at + 2 + count * 12..], location as u32);
        }
        Ok(at)
    }
}

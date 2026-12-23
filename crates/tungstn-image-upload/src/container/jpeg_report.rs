use crate::MetadataRemoval;

/// IPTC properties are listed by Exiv2. Include other Photoshop resources too,
/// without counting the IPTC carrier a second time.
pub(super) fn photoshop(data: &[u8], report: &mut MetadataRemoval) {
    let mut remaining = &data[b"Photoshop 3.0\0".len()..];
    while !remaining.is_empty() {
        let Some((id, value, rest)) = resource(remaining) else {
            report.binary("JPEG.Photoshop", remaining);
            return;
        };
        if id != 0x0404 {
            report.binary(&format!("JPEG.Photoshop.0x{id:04x}"), value);
        }
        remaining = rest;
    }
}

fn resource(bytes: &[u8]) -> Option<(u16, &[u8], &[u8])> {
    if bytes.get(..4)? != b"8BIM" {
        return None;
    }
    let id = u16::from_be_bytes(bytes.get(4..6)?.try_into().ok()?);
    let name_length = usize::from(*bytes.get(6)?) + 1;
    let at = 6 + name_length + name_length % 2;
    let length = u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?) as usize;
    let end = at.checked_add(4)?.checked_add(length)?;
    Some((id, bytes.get(at + 4..end)?, bytes.get(end + length % 2..)?))
}

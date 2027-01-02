use super::*;

pub(super) enum Action {
    Keep,
    Drop,
    Child(Role),
}

pub(super) fn action(role: Role, entry: &Entry<'_>, order: Order) -> Result<Action> {
    let tag = entry.tag;
    if role == Role::Gps {
        return Ok(Action::Drop);
    }
    if matches!(
        (role, tag),
        (Role::Image, 330 | 34665 | 34853) | (Role::Exif, 40965)
    ) {
        if !matches!(entry.kind, 4 | 13) || entry.count == 0 || (tag != 330 && entry.count != 1) {
            return Err(Error::Invalid);
        }
        return Ok(Action::Child(match tag {
            330 => Role::Image,
            34853 => Role::Gps,
            40965 => Role::Interop,
            _ => Role::Exif,
        }));
    }
    if role != Role::Image {
        match (role, tag) {
            (Role::Exif, 40961) => shape(entry, &[3], Some(1))?, // ColorSpace
            (Role::Exif, 42240) => shape(entry, &[5], Some(1))?, // Gamma
            (Role::Interop, 1) => {
                shape(entry, &[2], Some(4))?;
                if !matches!(entry.data, b"R98\0" | b"R03\0") {
                    return Err(Error::Unsupported);
                }
            }
            _ => return Ok(Action::Drop),
        }
    } else {
        match tag {
            // Defined private-information carriers. Unknown private tags are
            // blocked: they might be RAW calibration or additional image data.
            269..=272
            | 285
            | 288
            | 289
            | 305
            | 306
            | 315
            | 316
            | 337
            | 700
            | 33432
            | 33723
            | 34377
            | 40091..=40095
            | 52545 => return Ok(Action::Drop),
            254 | 292 | 293 => shape(entry, &[4], Some(1))?,
            256 | 257 | 278 | 322 | 323 => shape(entry, &[3, 4], Some(1))?,
            255 | 259 | 262..=266 | 274 | 277 | 284 | 290 | 296 | 317 | 332 | 334 | 531 => {
                shape(entry, &[3], Some(1))?
            }
            258 | 280 | 281 | 291 | 301 | 320 | 338 | 339 => shape(entry, &[3], None)?,
            273 | 279 | 325 => shape(entry, &[3, 4], None)?,
            324 => shape(entry, &[4], None)?,
            282 | 283 | 286 | 287 => shape(entry, &[5], Some(1))?,
            297 | 321 | 530 => shape(entry, &[3], Some(2))?,
            318 => shape(entry, &[5], Some(2))?,
            319 | 532 => shape(entry, &[5], Some(6))?,
            529 => shape(entry, &[5], Some(3))?,
            336 => shape(entry, &[1, 3], None)?,
            340 | 341 => shape(entry, &[1, 3, 4], None)?,
            347 | 34675 => shape(entry, &[7], None)?,
            _ => return Err(Error::Unsupported),
        }
        if tag == 274 && !(1..=8).contains(&entry.scalar(order)?) {
            return Err(Error::Invalid);
        }
        if tag == 296 && !(1..=3).contains(&entry.scalar(order)?) {
            return Err(Error::Invalid);
        }
        if tag == 266 && !(1..=2).contains(&entry.scalar(order)?) {
            return Err(Error::Invalid);
        }
        if tag == 531 && !(1..=2).contains(&entry.scalar(order)?) {
            return Err(Error::Invalid);
        }
        if tag == 34675 && (entry.data.len() < 128 || entry.data.get(36..40) != Some(b"acsp")) {
            return Err(Error::Invalid);
        }
        if tag == 347 {
            validate_jpeg_stream(entry.data, true)?;
        }
    }
    if entry.kind == 5 {
        for rational in entry.data.as_chunks::<8>().0 {
            if order.long(&rational[4..])? == 0 {
                return Err(Error::Invalid);
            }
        }
    }
    Ok(Action::Keep)
}

fn shape(entry: &Entry<'_>, kinds: &[u16], count: Option<usize>) -> Result<()> {
    if !kinds.contains(&entry.kind) || entry.count == 0 || count.is_some_and(|n| n != entry.count) {
        Err(Error::Invalid)
    } else {
        Ok(())
    }
}

pub(super) fn describe(
    report: &mut crate::MetadataRemoval,
    path: &str,
    entry: &Entry<'_>,
    order: Order,
    retained: bool,
) {
    let name = match entry.tag {
        269 => "DocumentName",
        270 => "ImageDescription",
        271 => "Make",
        272 => "Model",
        274 => "Orientation",
        282 => "XResolution",
        283 => "YResolution",
        285 => "PageName",
        305 => "Software",
        306 => "DateTime",
        315 => "Artist",
        316 => "HostComputer",
        337 => "TargetPrinter",
        700 => "XMP",
        33432 => "Copyright",
        33723 => "IPTC",
        34377 => "Photoshop",
        34675 => "ICC_PROFILE",
        37500 => "MakerNote",
        37510 => "UserComment",
        40961 => "ColorSpace",
        42240 => "Gamma",
        52545 => "C2PA",
        _ => "Tag",
    };
    let key = format!("TIFF.{path}.{name} (0x{:04x})", entry.tag);
    if matches!(entry.kind, 2) || entry.tag == 700 {
        let text =
            crate::report::text(&entry.data[..entry.data.len().min(crate::report::REPORT_LIMIT)]);
        if retained {
            report.retain_property(&key, text.trim_end_matches('\0'));
            report.retained_truncated |= entry.data.len() > crate::report::REPORT_LIMIT;
        } else {
            report.property(&key, text.trim_end_matches('\0'));
            report.truncated |= entry.data.len() > crate::report::REPORT_LIMIT;
        }
    } else if matches!(entry.kind, 1 | 3 | 4 | 5) && entry.count <= 16 {
        let values = if entry.kind == 5 {
            entry
                .data
                .as_chunks::<8>()
                .0
                .iter()
                .map(|v| Ok(format!("{}/{}", order.long(v)?, order.long(&v[4..])?)))
                .collect::<Result<Vec<_>>>()
        } else {
            entry
                .numbers(order)
                .map(|n| n.into_iter().map(|n| n.to_string()).collect())
        };
        if let Ok(values) = values {
            if retained {
                report.retain_property(&key, &values.join(" "));
            } else {
                report.property(&key, &values.join(" "));
            }
        }
    } else if retained {
        report.retain_binary(&key, entry.data);
    } else {
        report.binary(&key, entry.data);
    }
}

pub(super) fn display_tag(tag: u16) -> bool {
    matches!(tag, 274 | 282 | 283 | 286 | 287 | 290 | 291 | 296 | 301 | 318..=321 | 332 | 334 | 336 | 529..=532 | 34675)
}

// TIFF JPEG strips/tables can carry nested APP/COM metadata. Qualify coding-only
// streams; metadata-bearing or compound JPEG streams remain blocked.
pub(super) fn validate_jpeg_stream(bytes: &[u8], tables: bool) -> Result<()> {
    if !bytes.starts_with(b"\xff\xd8") {
        return Err(Error::Invalid);
    }
    let mut at = 2;
    let (mut frame, mut scan) = (false, false);
    while at < bytes.len() {
        if bytes[at] != 0xff {
            return Err(Error::Invalid);
        }
        while bytes.get(at) == Some(&0xff) {
            at += 1;
        }
        let marker = *bytes.get(at).ok_or(Error::Invalid)?;
        at += 1;
        if marker == 0xd9 {
            return if !tables && (!frame || !scan) {
                Err(Error::Invalid)
            } else if at == bytes.len() {
                Ok(())
            } else {
                Err(Error::Unsupported)
            };
        }
        if !matches!(marker, 0xc0..=0xc2 | 0xc4 | 0xda | 0xdb | 0xdd) {
            return Err(Error::Unsupported);
        }
        let length = bytes.get(at..at + 2).ok_or(Error::Invalid)?;
        let length = u16::from_be_bytes([length[0], length[1]]) as usize;
        if length < 2 {
            return Err(Error::Invalid);
        }
        if matches!(marker, 0xc0..=0xc2) {
            if tables || frame || length < 11 {
                return Err(Error::Invalid);
            }
            frame = true;
        }
        if marker == 0xda {
            if tables || !frame || length < 6 {
                return Err(Error::Invalid);
            }
            scan = true;
        }
        at = at
            .checked_add(length)
            .filter(|end| *end <= bytes.len())
            .ok_or(Error::Invalid)?;
        if marker == 0xda {
            loop {
                let value = *bytes.get(at).ok_or(Error::Invalid)?;
                if value != 0xff {
                    at += 1;
                    continue;
                }
                let mut next = at + 1;
                while bytes.get(next) == Some(&0xff) {
                    next += 1;
                }
                match bytes.get(next).ok_or(Error::Invalid)? {
                    0 | 0xd0..=0xd7 => at = next + 1,
                    _ => break,
                }
            }
        }
    }
    Err(Error::Invalid)
}

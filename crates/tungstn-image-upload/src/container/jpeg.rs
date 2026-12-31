use super::*;

pub(super) fn inspect(input: &[u8], clean: bool) -> Result<Container> {
    if !input.starts_with(b"\xff\xd8") {
        return Err(Error::Invalid);
    }
    let mut output = vec![0xff, 0xd8];
    let mut rendering = Sha256::new();
    let mut adobe_rendering = Sha256::new();
    let mut arot = None;
    let mut has_restart_interval = false;
    let mut exif = None;
    let mut metadata_removal = crate::MetadataRemoval::default();
    let mut c2pa = super::jpeg_c2pa::Packets::default();
    let mut at = 2;
    let mut frame = false;
    let mut scan = false;
    while at < input.len() {
        let start = at;
        if input[at] != 0xff {
            return Err(Error::Invalid);
        }
        while input.get(at) == Some(&0xff) {
            at += 1;
        }
        let marker = *input.get(at).ok_or(Error::Invalid)?;
        at += 1;
        if marker == 0xd9 {
            c2pa.boundary()?;
            // MPO, gain maps and motion-photo trailers need a separate policy.
            if at != input.len() {
                return Err(Error::Unsupported);
            }
            if !frame || !scan {
                return Err(Error::Invalid);
            }
            output.extend_from_slice(&input[start..at]);
            // Exiv2 may move Adobe headers relative to ICC/EXIF. Their values
            // and relative order must remain identical, not their byte offsets.
            rendering.update(adobe_rendering.finalize());
            if let Some(data) = arot {
                // Verified offsets are relative to the scan. Moving the table
                // among pre-scan headers leaves those offsets valid.
                rendering.update(data);
            }
            return Ok(finish(output, rendering, exif, metadata_removal));
        }
        if matches!(marker, 0x00 | 0x01 | 0xd0..=0xd8) {
            return Err(Error::Invalid);
        }
        let length = u16::from_be_bytes(
            input
                .get(at..at + 2)
                .ok_or(Error::Invalid)?
                .try_into()
                .map_err(|_| Error::Invalid)?,
        ) as usize;
        if length < 2 {
            return Err(Error::Invalid);
        }
        let end = at
            .checked_add(length)
            .filter(|v| *v <= input.len())
            .ok_or(Error::Invalid)?;
        let data = &input[at + 2..end];
        if marker != 0xeb || !data.starts_with(b"JP") {
            c2pa.boundary()?;
        }
        let mut retained = true;
        let mut display = true;
        match marker {
            0xe1 => {
                display = false;
                if let Some(tiff) = data.strip_prefix(b"Exif\0\0") {
                    set_exif(&mut exif, tiff)?;
                } else {
                    retained = !clean;
                    if !clean
                        && !data.starts_with(b"http://ns.adobe.com/xap/1.0/\0")
                        && !data.starts_with(b"http://ns.adobe.com/xmp/extension/\0")
                    {
                        metadata_removal.binary("JPEG.APP1", data);
                    }
                }
            }
            0xe0 if data.starts_with(b"JFIF\0") => {
                if data.len() < 14 || data.len() != 14 + 3 * data[12] as usize * data[13] as usize {
                    return Err(Error::Invalid);
                }
                // Keep density/version, remove the embedded RGB thumbnail.
                if !clean && data.len() > 14 {
                    metadata_removal.binary("JPEG.JFIF.Thumbnail", &data[14..]);
                }
                if !clean {
                    metadata_removal
                        .retain_property("JPEG.JFIF.Version", &format!("{}.{}", data[5], data[6]));
                    metadata_removal.retain_property("JPEG.JFIF.DensityUnit", &data[7].to_string());
                    metadata_removal.retain_property(
                        "JPEG.JFIF.XDensity",
                        &u16::from_be_bytes([data[8], data[9]]).to_string(),
                    );
                    metadata_removal.retain_property(
                        "JPEG.JFIF.YDensity",
                        &u16::from_be_bytes([data[10], data[11]]).to_string(),
                    );
                }
                let mut jfif = data[..14].to_vec();
                jfif[12..14].fill(0);
                rendering.update(&jfif);
                if clean {
                    output.extend_from_slice(&[0xff, 0xe0, 0, 16]);
                    output.extend_from_slice(&jfif);
                    at = end;
                    continue;
                }
                display = false;
            }
            0xe2 if data.starts_with(b"ICC_PROFILE\0") => {
                if data.len() < 14 || data[12] == 0 || data[13] < data[12] {
                    return Err(Error::Invalid);
                }
                if !clean {
                    metadata_removal.retain_binary(
                        &format!("JPEG.ICC_PROFILE ({}/{})", data[12], data[13]),
                        &data[14..],
                    );
                }
            }
            0xe2 if data.starts_with(b"MPF\0") => return Err(Error::Unsupported),
            // Known stereo/HDR/color extensions need their own preservation
            // policy. Do not classify them as generic removable APP metadata.
            0xe3 if data.starts_with(b"_JPSJPS_") => return Err(Error::Unsupported),
            0xe8 if data.starts_with(b"SPIFF\0") => return Err(Error::Unsupported),
            0xea if data.starts_with(b"AROT") => {
                if scan || arot.replace(data).is_some() {
                    return Err(Error::Unsupported);
                }
                display = false;
                if !clean {
                    metadata_removal.retain_binary("JPEG.AROT (restart offsets)", data);
                }
            }
            0xeb if data.starts_with(b"JP") => {
                c2pa.push(
                    data,
                    if clean {
                        None
                    } else {
                        Some(&mut metadata_removal)
                    },
                )?;
                retained = !clean;
                display = false;
            }
            0xeb if data.starts_with(b"HDR_RI ") => return Err(Error::Unsupported),
            0xed if data.starts_with(b"Adobe_CM") => return Err(Error::Unsupported),
            0xee if data.starts_with(b"Adobe") && data.len() >= 12 => {
                // Adobe APP14 may contain extra data after its standard header.
                // JPEG decoders use the first 12 bytes (including the color
                // transform) and skip the rest. Preserve that header exactly.
                if scan {
                    return Err(Error::Unsupported);
                }
                if !clean {
                    metadata_removal.retain_binary("JPEG.Adobe.ColorTransform", &data[5..12]);
                    if data.len() > 12 {
                        metadata_removal.binary("JPEG.Adobe.Extra", &data[12..]);
                    }
                }
                adobe_rendering.update(&data[..12]);
                if clean {
                    output.extend_from_slice(&[0xff, 0xee, 0, 14]);
                    output.extend_from_slice(&data[..12]);
                    at = end;
                    continue;
                }
                display = false;
            }
            0xee => return Err(Error::Unsupported),
            0xe0..=0xef | 0xfe => {
                retained = !clean;
                display = false;
                if !clean {
                    if marker == 0xfe {
                        metadata_removal.property("JPEG.Comment", &crate::report::text(data));
                    } else if marker == 0xed && data.starts_with(b"Photoshop 3.0\0") {
                        super::jpeg_report::photoshop(data, &mut metadata_removal);
                    } else {
                        metadata_removal.binary(&format!("JPEG.APP{}", marker - 0xe0), data);
                    }
                }
            }
            0xc0..=0xc2 => {
                if frame
                    || data.len() < 6
                    || data[0] != 8
                    || data[1..3] == [0, 0]
                    || data[3..5] == [0, 0]
                {
                    return Err(Error::Unsupported);
                }
                frame = true;
            }
            0xdd => has_restart_interval = data.len() == 2 && data != [0, 0],
            0xda | 0xc4 | 0xdb => {}
            _ => return Err(Error::Unsupported),
        }
        if retained {
            output.extend_from_slice(&input[start..end]);
        }
        if display {
            rendering.update(&input[start..end]);
        }
        at = end;
        if marker == 0xda {
            if !frame {
                return Err(Error::Invalid);
            }
            if arot.is_some() && (scan || !has_restart_interval) {
                return Err(Error::Unsupported);
            }
            scan = true;
            let scan_start = at;
            at = scan_end(input, scan_start, arot.map(arot_offsets).transpose()?)?;
            output.extend_from_slice(&input[scan_start..at]);
            rendering.update(&input[scan_start..at]);
        }
    }
    Err(Error::Invalid)
}

// Apple pads AROT segments with trailing zero bytes for alignment (observed
// with 6 or 14 zero bytes); cap accepted zero padding so unexpected trailers
// fail closed.
const MAX_AROT_PADDING: usize = 64;

// This observed APP10 layout contains only a count, scan-relative restart
// offsets and optional zero padding. Other AROT layouts may have other uses.
fn arot_offsets(data: &[u8]) -> Result<&[[u8; 4]]> {
    let (count, body) = data
        .strip_prefix(b"AROT\0\0")
        .and_then(|body| body.split_first_chunk::<4>())
        .ok_or(Error::Unsupported)?;
    let count = u32::from_be_bytes(*count) as usize;
    if count == 0 || count > body.len() / 4 {
        return Err(Error::Unsupported);
    }
    let (offsets, padding) = body.split_at(count * 4);
    if padding.len() > MAX_AROT_PADDING || padding.iter().any(|&byte| byte != 0) {
        return Err(Error::Unsupported);
    }
    Ok(offsets.as_chunks::<4>().0)
}

fn scan_end(input: &[u8], start: usize, restart_offsets: Option<&[[u8; 4]]>) -> Result<usize> {
    let mut at = start;
    let mut restart = 0;
    loop {
        if *input.get(at).ok_or(Error::Invalid)? != 0xff {
            at += 1;
            continue;
        }
        let mut next = at + 1;
        while input.get(next) == Some(&0xff) {
            next += 1;
        }
        match *input.get(next).ok_or(Error::Invalid)? {
            0 => {}
            marker @ 0xd0..=0xd7 => {
                if let Some(offsets) = restart_offsets {
                    let entry = offsets.get(restart).ok_or(Error::Unsupported)?;
                    // The marker starts at the last FF after any fill bytes.
                    if u32::from_le_bytes(*entry) as usize != next - 1 - start
                        || usize::from(marker - 0xd0) != restart % 8
                    {
                        return Err(Error::Unsupported);
                    }
                    restart += 1;
                }
            }
            _ => {
                if restart_offsets.is_some_and(|offsets| restart != offsets.len()) {
                    return Err(Error::Unsupported);
                }
                return Ok(at);
            }
        }
        at = next + 1;
    }
}

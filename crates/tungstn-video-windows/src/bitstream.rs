//! Normalize hardware MFT Annex B output into self-contained constrained-baseline units.
use crate::WindowsVideoError;
use bytes::Bytes;
use memchr::memmem::Finder;
use std::sync::LazyLock;
use tungstn_media::EncodedFrameType;

const MAX_H264_ACCESS_UNIT_BYTES: usize = 8 * 1024 * 1024;

static START_CODE_FINDER: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(&[0, 0, 1]));

struct RbspBitReader<'a> {
    data: &'a [u8],
    pos: usize,
    zero_count: usize,
    current_byte: u8,
    bits_left: u8,
}

impl<'a> RbspBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            zero_count: 0,
            current_byte: 0,
            bits_left: 0,
        }
    }

    fn next_rbsp_byte(&mut self) -> Option<u8> {
        loop {
            let byte = *self.data.get(self.pos)?;
            self.pos += 1;
            if self.zero_count == 2 {
                if byte == 0x03 {
                    // Per ITU-T H.264 §7.4.1, 0x00 0x00 0x03 may only precede 0x00..=0x03.
                    let next = *self.data.get(self.pos)?;
                    if next > 0x03 {
                        return None;
                    }
                    self.zero_count = 0;
                    continue;
                }
                if byte <= 0x02 {
                    return None;
                }
                self.zero_count = 0;
            }
            if byte == 0x00 {
                self.zero_count += 1;
            } else {
                self.zero_count = 0;
            }
            return Some(byte);
        }
    }

    fn read_bit(&mut self) -> Option<u8> {
        if self.bits_left == 0 {
            self.current_byte = self.next_rbsp_byte()?;
            self.bits_left = 8;
        }
        self.bits_left -= 1;
        Some((self.current_byte >> self.bits_left) & 1)
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut leading_zeros = 0_u32;
        loop {
            if self.read_bit()? == 1 {
                break;
            }
            leading_zeros += 1;
            if leading_zeros > 30 {
                return None;
            }
        }
        if leading_zeros == 0 {
            return Some(0);
        }
        let mut suffix = 0_u32;
        for _ in 0..leading_zeros {
            suffix = (suffix << 1) | u32::from(self.read_bit()?);
        }
        ((1_u32 << leading_zeros) - 1).checked_add(suffix)
    }
}

/// Validates that a VCL slice NAL (`kind == 1` or `kind == 5`) obeys H.264 Constrained Baseline
/// slice-type rules (H.264 §7.3.3 / Annex A.2.1.1): IDR allows only I-slices (`2 | 7`); non-IDR
/// allows only P- or I-slices (`0 | 2 | 5 | 7`), strictly rejecting B/SP/SI/reserved slices.
fn validate_constrained_baseline_slice(
    nal: &[u8],
    header: u8,
    kind: u8,
) -> Result<(), WindowsVideoError> {
    if kind == 5 && (header & 0x60) == 0 {
        return Err(WindowsVideoError::Platform(
            "H.264 IDR slice has zero nal_ref_idc".into(),
        ));
    }
    let payload = nal
        .get(1..)
        .filter(|bytes| !bytes.is_empty())
        .ok_or_else(|| WindowsVideoError::Platform("truncated H.264 slice header".into()))?;
    let mut reader = RbspBitReader::new(payload);
    let _first_mb_in_slice = reader
        .read_ue()
        .ok_or_else(|| WindowsVideoError::Platform("invalid H.264 slice header".into()))?;
    let slice_type = reader
        .read_ue()
        .ok_or_else(|| WindowsVideoError::Platform("invalid H.264 slice type".into()))?;
    let allowed = match kind {
        5 => matches!(slice_type, 2 | 7),
        1 => matches!(slice_type, 0 | 2 | 5 | 7),
        _ => false,
    };
    if !allowed {
        return Err(WindowsVideoError::Platform(format!(
            "H.264 slice_type {slice_type} on NAL type {kind} is not allowed in constrained baseline"
        )));
    }
    Ok(())
}

fn validate_sps(nal: &[u8], header: u8) -> Result<(), WindowsVideoError> {
    if (header & 0x60) == 0 || nal.len() < 4 {
        return Err(WindowsVideoError::Platform(
            "invalid or incompatible H.264 access unit".into(),
        ));
    }
    if nal[1] != 66 || nal[2] & 0x40 == 0 {
        return Err(WindowsVideoError::Platform(format!(
            "H.264 profile/constraints {:02x}/{:02x} are not constrained baseline",
            nal[1], nal[2]
        )));
    }
    Ok(())
}

fn validate_pps(nal: &[u8], header: u8) -> Result<(), WindowsVideoError> {
    if (header & 0x60) == 0 || nal.len() < 2 {
        return Err(WindowsVideoError::Platform(
            "invalid or incompatible H.264 access unit".into(),
        ));
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct H264 {
    sps: Vec<u8>,
    pps: Vec<u8>,
    epoch: u32,
}
impl H264 {
    pub(crate) fn configuration_epoch(&self) -> u32 {
        self.epoch
    }
    pub(crate) fn normalize(
        &mut self,
        sample: &[u8],
    ) -> Result<(Bytes, EncodedFrameType), WindowsVideoError> {
        let invalid =
            || WindowsVideoError::Platform("invalid or incompatible H.264 access unit".into());
        if sample.is_empty() || sample.len() > MAX_H264_ACCESS_UNIT_BYTES {
            return Err(invalid());
        }
        let prefix = if sample.starts_with(&[0, 0, 0, 1]) {
            4
        } else if sample.starts_with(&[0, 0, 1]) {
            3
        } else {
            return Err(invalid());
        };
        let mut rest = &sample[prefix..];
        let (mut key, mut non_idr) = (false, false);
        let mut next_sps: Option<&[u8]> = None;
        let mut next_pps: Option<&[u8]> = None;
        let mut changed = false;
        let mut projected_output_len = 0_usize;
        let mut slices = Vec::new();
        loop {
            let next = START_CODE_FINDER.find(rest);
            let mut nal = &rest[..next.unwrap_or(rest.len())];
            while nal.last() == Some(&0) {
                nal = &nal[..nal.len() - 1];
            }
            let header = *nal.first().ok_or_else(invalid)?;
            let kind = header & 31;
            if header & 0x80 != 0 || kind == 0 || kind >= 24 {
                return Err(invalid());
            }
            match kind {
                2..=4 => {
                    return Err(WindowsVideoError::Platform(format!(
                        "H.264 slice data partition NAL {kind} is not allowed in constrained baseline"
                    )));
                }
                7 => {
                    validate_sps(nal, header)?;
                    let prev = next_sps.or((!self.sps.is_empty()).then_some(self.sps.as_slice()));
                    changed |= prev.is_some_and(|existing| existing != nal);
                    next_sps = Some(nal);
                }
                8 => {
                    validate_pps(nal, header)?;
                    let prev = next_pps.or((!self.pps.is_empty()).then_some(self.pps.as_slice()));
                    changed |= prev.is_some_and(|existing| existing != nal);
                    next_pps = Some(nal);
                }
                12 => {
                    // Hardware CBR can fill almost the entire bitrate budget with
                    // filler_data NALs, even for a simple screen. Filler has no
                    // picture data and must have nal_ref_idc == 0. Omit it before
                    // IPC/RTP publication; keep the encoder's rate control and all
                    // picture, parameter-set and SEI bytes unchanged.
                    if header & 0x60 != 0 {
                        return Err(invalid());
                    }
                }
                1 | 5 => {
                    validate_constrained_baseline_slice(nal, header, kind)?;
                    if kind == 5 {
                        key = true;
                    } else {
                        non_idr = true;
                    }
                    projected_output_len = projected_output_len
                        .checked_add(nal.len().saturating_add(4))
                        .filter(|&len| len <= MAX_H264_ACCESS_UNIT_BYTES)
                        .ok_or_else(invalid)?;
                    slices.push(nal);
                }
                6 | 9 | 10 | 11 => {
                    projected_output_len = projected_output_len
                        .checked_add(nal.len().saturating_add(4))
                        .filter(|&len| len <= MAX_H264_ACCESS_UNIT_BYTES)
                        .ok_or_else(invalid)?;
                    slices.push(nal);
                }
                _ => {
                    return Err(WindowsVideoError::Platform(format!(
                        "H.264 NAL type {kind} is not allowed in constrained baseline"
                    )));
                }
            }
            let Some(next) = next else {
                break;
            };
            rest = &rest[next + 3..];
        }
        if key && non_idr {
            return Err(WindowsVideoError::Platform(
                "H.264 sample mixes IDR and non-IDR slices".into(),
            ));
        }
        if !key && !non_idr {
            return Err(WindowsVideoError::Platform(
                "H.264 sample has no picture".into(),
            ));
        }
        let effective_sps = next_sps.unwrap_or(self.sps.as_slice());
        let effective_pps = next_pps.unwrap_or(self.pps.as_slice());
        if key && (effective_sps.is_empty() || effective_pps.is_empty()) {
            return Err(WindowsVideoError::Platform(
                "H.264 keyframe has no parameter sets".into(),
            ));
        }
        let next_epoch = if changed {
            if !key {
                return Err(invalid());
            }
            self.epoch.checked_add(1).ok_or_else(invalid)?
        } else {
            self.epoch
        };
        let cached_headers = [effective_sps, effective_pps];
        let parameter_sets: &[&[u8]] = if key { &cached_headers } else { &[] };
        let header_bytes: usize = parameter_sets.iter().map(|nal| nal.len() + 4).sum();
        let total_output_len = projected_output_len
            .checked_add(header_bytes)
            .filter(|&len| len <= MAX_H264_ACCESS_UNIT_BYTES)
            .ok_or_else(invalid)?;
        let mut output = Vec::with_capacity(total_output_len);
        for nal in parameter_sets.iter().copied().chain(slices) {
            output.extend_from_slice(&[0, 0, 0, 1]);
            output.extend_from_slice(nal);
        }
        // Commit parser state only after the full access unit has been validated and assembled.
        if let Some(sps) = next_sps {
            self.sps = sps.to_vec();
        }
        if let Some(pps) = next_pps {
            self.pps = pps.to_vec();
        }
        self.epoch = next_epoch;
        Ok((
            output.into(),
            if key {
                EncodedFrameType::Key
            } else {
                EncodedFrameType::Delta
            },
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys_retain_parameter_sets_and_reject_incompatible_profiles() {
        let mut parser = H264::default();
        let key = [
            0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0x80, 0, 0, 1, 0x65, 0x88,
        ];
        let (_, kind) = parser.normalize(&key).expect("key");
        assert_eq!(kind, EncodedFrameType::Key);
        assert_eq!(
            parser
                .normalize(&[0, 0, 1, 0x65, 0x88])
                .expect("cached headers")
                .1,
            kind
        );
        assert_eq!(
            parser.normalize(&[0, 0, 1, 0x41, 0x88]).expect("delta").1,
            EncodedFrameType::Delta
        );
        assert!(H264::default().normalize(&[0, 0, 1, 0x65, 0x88]).is_err());
        let mut bad = key;
        bad[4] = 100;
        assert!(parser.normalize(&bad).is_err());
        assert!(parser.normalize(&[0, 0, 1]).is_err());
    }
    #[test]
    fn changed_parameter_sets_require_a_key_and_advance_configuration_epoch() {
        let initial = [
            0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0x80, 0, 0, 1, 0x65, 0x88,
        ];
        let mut parser = H264::default();
        parser.normalize(&initial).expect("initial key");
        assert_eq!(parser.configuration_epoch(), 0);
        let mut updated = initial;
        updated[6] = 0x20;
        parser.normalize(&updated).expect("new level on key");
        assert_eq!(parser.configuration_epoch(), 1);
        parser.normalize(&updated).expect("repeated key");
        assert_eq!(parser.configuration_epoch(), 1);
        updated[6] = 0x21;
        updated[15] = 0x41;
        assert!(parser.normalize(&updated).is_err());
    }

    #[test]
    fn removes_cbr_filler_without_changing_picture_or_metadata_nals() {
        let key = [
            0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 1, 0x68, 0x80, 0, 0, 1, 0x09, 0xf0, 0, 0, 1,
            0x06, 0x0c, 0x80, 0, 0, 1, 0x65, 0x88,
        ];
        let delta = [
            0, 0, 1, 0x09, 0xf0, 0, 0, 1, 0x41, 0x88, 0, 0, 1, 0x41, 0x99,
        ];
        let mut original = H264::default();
        let mut padded = H264::default();
        for sample in [&key[..], &delta[..]] {
            let mut with_filler = vec![0, 0, 0, 1, 0x0c, 0xff, 0x80];
            with_filler.extend_from_slice(sample);
            with_filler.extend_from_slice(&[0, 0, 1, 0x0c]);
            with_filler.extend(std::iter::repeat_n(0xff, 100_000));
            with_filler.push(0x80);
            assert_eq!(
                padded.normalize(&with_filler).expect("padded access unit"),
                original.normalize(sample).expect("original access unit"),
            );
            assert_eq!(padded.configuration_epoch(), original.configuration_epoch());
        }
        assert!(padded.normalize(&[0, 0, 1, 0x0c, 0xff, 0x80]).is_err());
        assert!(
            padded
                .normalize(&[0, 0, 1, 0x41, 0x88, 0, 0, 1, 0x2c, 0xff, 0x80])
                .is_err()
        );
    }

    #[test]
    fn start_code_finder_matches_naive_window_scan_across_annex_b_patterns() {
        let corpus: &[&[u8]] = &[
            &[],
            &[0, 0],
            &[0, 0, 1],
            &[0, 0, 0, 1],
            &[0, 0, 0, 0, 1],
            &[0x67, 0x42, 0xe0, 0x34, 0, 0, 3, 1, 0, 0, 1, 0x68, 0xce],
            &[
                0x41, 0, 0, 0, 3, 0, 0, 1, 0x41, 0, 0, 0, 1, 0x0c, 0xff, 0x80,
            ],
            &[0, 1, 0, 0, 2, 0, 0, 3, 1, 0, 0, 0, 0, 0, 1, 0x65, 0, 0],
        ];
        for bytes in corpus {
            let mut offset = 0_usize;
            while offset <= bytes.len() {
                let rest = &bytes[offset..];
                let simd = START_CODE_FINDER.find(rest);
                let naive = rest.windows(3).position(|p| p == [0, 0, 1]);
                assert_eq!(simd, naive, "mismatch at offset {offset} in {bytes:02x?}");
                let Some(pos) = simd else {
                    break;
                };
                offset += pos + 3;
            }
        }

        // End-to-end normalization with 3/4/5-byte separators, emulation prevention, and trailing zeros.
        let mut parser = H264::default();
        let sample = [
            0, 0, 1, 0x67, 0x42, 0xe0, 0x34, 0, 0, 3, 1, // SPS with EPB
            0, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // 5-byte separator + PPS
            0, 0, 0, 1, 0x65, 0x88, 0, 0, 3, 1, 0xaa, 0, 0, // IDR + EPB + trailing zeros
        ];
        let (au, kind) = parser.normalize(&sample).expect("normalized");
        assert_eq!(kind, EncodedFrameType::Key);
        assert_eq!(
            au.as_ref(),
            &[
                0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x34, 0, 0, 3, 1, //
                0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                0, 0, 0, 1, 0x65, 0x88, 0, 0, 3, 1, 0xaa,
            ]
        );
    }

    #[test]
    fn rejects_b_sp_si_slices_data_partitions_mixed_idr_and_malformed_slice_headers() {
        let mut parser = H264::default();
        // Prime valid Constrained Baseline SPS + PPS with an I-slice IDR (slice_type=2 -> 0xb0).
        let idr_i = [
            0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x68, 0x80, 0, 0, 0, 1, 0x65, 0xb0,
        ];
        assert_eq!(
            parser.normalize(&idr_i).expect("IDR I-slice").1,
            EncodedFrameType::Key
        );

        // Non-IDR P-slice (0xc0: slice_type=0) and I-slice (0xb0: slice_type=2) are accepted.
        assert_eq!(
            parser
                .normalize(&[0, 0, 0, 1, 0x41, 0xc0])
                .expect("P-slice")
                .1,
            EncodedFrameType::Delta
        );
        assert_eq!(
            parser
                .normalize(&[0, 0, 0, 1, 0x41, 0xb0])
                .expect("non-IDR I-slice")
                .1,
            EncodedFrameType::Delta
        );

        // Reject B (1 -> 0xa0, 6 -> 0x9c), SP (3 -> 0x90, 8 -> 0x89), SI (4 -> 0x94, 9 -> 0x8a),
        // and reserved (10 -> 0x8b) slice types on non-IDR NALs even with Constrained Baseline SPS.
        for bad_header_byte in [0xa0_u8, 0x9c, 0x90, 0x94, 0x89, 0x8a, 0x8b] {
            assert!(
                parser
                    .normalize(&[0, 0, 0, 1, 0x41, bad_header_byte])
                    .is_err(),
                "expected non-IDR slice byte 0x{bad_header_byte:02x} to fail closed"
            );
        }

        // Reject P-slice (0xc0, 0x99) and B-slice (0xa0, 0x9c) inside IDR NALs.
        for bad_idr_slice in [0xc0_u8, 0x99, 0xa0, 0x9c] {
            assert!(
                parser
                    .normalize(&[0, 0, 0, 1, 0x65, bad_idr_slice])
                    .is_err(),
                "expected IDR slice byte 0x{bad_idr_slice:02x} to fail closed"
            );
        }

        // Reject IDR with nal_ref_idc == 0 (0x05).
        assert!(parser.normalize(&[0, 0, 0, 1, 0x05, 0x88]).is_err());

        // Reject truncated 1-byte slice NALs.
        assert!(parser.normalize(&[0, 0, 0, 1, 0x65]).is_err());
        assert!(parser.normalize(&[0, 0, 0, 1, 0x41]).is_err());

        // Reject slice data partitions A/B/C (NAL types 2, 3, 4).
        for partition_nal in [0x42_u8, 0x43, 0x44] {
            assert!(
                parser
                    .normalize(&[0, 0, 0, 1, 0x41, 0xc0, 0, 0, 0, 1, partition_nal, 0x88])
                    .is_err(),
                "expected slice data partition 0x{partition_nal:02x} to fail closed"
            );
        }

        // Reject mixed IDR and non-IDR slices in the same access unit.
        assert!(
            parser
                .normalize(&[0, 0, 0, 1, 0x65, 0x88, 0, 0, 0, 1, 0x41, 0xc0])
                .is_err()
        );

        // Accept multi-slice P-picture with H.264 §7.4.1-conformant EPB-escaped first_mb_in_slice
        // (RBSP: 00 00 02 00 00 04 -> 22 leading zeros + 22 zero suffix bits + slice_type=0 (P)).
        let epb_p_slice = [0, 0, 0, 1, 0x41, 0x00, 0x00, 0x03, 0x02, 0x00, 0x00, 0x04];
        assert_eq!(
            parser.normalize(&epb_p_slice).expect("EPB P-slice").1,
            EncodedFrameType::Delta
        );

        // Same conformant first_mb_in_slice with a second conformant EPB followed by B-slice
        // (RBSP: 00 00 02 00 00 02 -> slice_type=1 (B)) must fail closed.
        let epb_b_slice = [
            0, 0, 0, 1, 0x41, 0x00, 0x00, 0x03, 0x02, 0x00, 0x00, 0x03, 0x02,
        ];
        assert!(parser.normalize(&epb_b_slice).is_err());

        // Illegal EPB 0x00 0x00 0x03 >=0x04 (parser-differential smuggling vector) and EOF-truncated
        // 0x00 0x00 0x03 must fail closed.
        let illegal_epb = [0, 0, 0, 1, 0x41, 0x00, 0x00, 0x03, 0x80, 0x00, 0x62];
        assert!(parser.normalize(&illegal_epb).is_err());
        let truncated_epb = [0, 0, 0, 1, 0x41, 0x00, 0x00, 0x03];
        assert!(parser.normalize(&truncated_epb).is_err());

        // Illegal unescaped 0x00 0x00 0x02 inside slice-header prefix must fail closed.
        let unescaped = [0, 0, 0, 1, 0x41, 0x00, 0x00, 0x02, 0x80, 0x00, 0x60];
        assert!(parser.normalize(&unescaped).is_err());

        // Reject extension, subset SPS, auxiliary slice, and reserved NAL types 13..=23.
        for disallowed_kind in 13_u8..=23 {
            let nal_header = 0x60 | disallowed_kind;
            assert!(
                parser
                    .normalize(&[
                        0, 0, 0, 1, nal_header, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x41, 0xc0
                    ])
                    .is_err(),
                "expected NAL type {disallowed_kind} to fail closed"
            );
        }

        // Reject SPS/PPS with nal_ref_idc == 0 and 1-byte truncated PPS.
        assert!(
            parser
                .normalize(&[
                    0, 0, 0, 1, 0x07, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x68, 0x80, 0, 0, 0, 1, 0x65,
                    0xb0
                ])
                .is_err()
        );
        assert!(
            parser
                .normalize(&[
                    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x08, 0x80, 0, 0, 0, 1, 0x65,
                    0xb0
                ])
                .is_err()
        );
        assert!(
            parser
                .normalize(&[
                    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 0, 1, 0x68, 0, 0, 0, 1, 0x65, 0xb0
                ])
                .is_err()
        );

        // Transactional safety: a rejected AU carrying mutated SPS/PPS (here with a B-slice)
        // must not overwrite cached SPS/PPS or bump configuration_epoch.
        let epoch_before = parser.configuration_epoch();
        let poisoned_au = [
            0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x28, 0, 0, 0, 1, 0x68, 0x99, 0, 0, 0, 1, 0x41, 0xa0,
        ];
        assert!(parser.normalize(&poisoned_au).is_err());
        assert_eq!(parser.configuration_epoch(), epoch_before);
        let (re_idr, re_kind) = parser
            .normalize(&[0, 0, 0, 1, 0x65, 0xb0])
            .expect("cached headers remain intact");
        assert_eq!(re_kind, EncodedFrameType::Key);
        assert_eq!(re_idr.as_ref(), &idr_i);
    }
}

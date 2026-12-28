//! WebRTC-compliant H.264 Annex-B and AV1 OBU bitstream normalization and epoch tracking.

use std::sync::LazyLock;

use bytes::Bytes;
use memchr::memmem::Finder;
use tungstn_media::{CodecConfigEpoch, EncodedFrameType, VideoResolution, av1::Av1Samples};

use crate::error::NvencError;

const MAX_H264_ACCESS_UNIT_BYTES: usize = 8 * 1024 * 1024;
const H264_PROFILE_BASELINE: u8 = 0x42;
const INLINE_BODY_NALS: usize = 8;

static START_CODE_FINDER: LazyLock<Finder<'static>> = LazyLock::new(|| Finder::new(&[0, 0, 1]));

/// Stack-first storage for body NAL byte ranges so typical access units (1–8 NALs) avoid heap
/// allocation during Annex-B scanning.
struct NalRangeList {
    inline: [(usize, usize); INLINE_BODY_NALS],
    inline_len: usize,
    overflow: Vec<(usize, usize)>,
}

impl NalRangeList {
    const fn new() -> Self {
        Self {
            inline: [(0, 0); INLINE_BODY_NALS],
            inline_len: 0,
            overflow: Vec::new(),
        }
    }

    fn push(&mut self, range: (usize, usize)) {
        if self.inline_len < INLINE_BODY_NALS {
            self.inline[self.inline_len] = range;
            self.inline_len += 1;
        } else {
            self.overflow.push(range);
        }
    }

    fn iter(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        self.inline[..self.inline_len]
            .iter()
            .copied()
            .chain(self.overflow.iter().copied())
    }
}

struct ParsedH264AccessUnit {
    is_key: bool,
    next_epoch: u32,
    last_sps: Option<(usize, usize, u8)>,
    last_pps: Option<(usize, usize)>,
    body_nals: NalRangeList,
    in_place_ok: bool,
    exact_output_len: usize,
}

/// Normalizes NVENC H.264 Annex-B bitstreams into WebRTC Constrained Baseline access units.
///
/// - Rejects any SPS with `profile_idc != 0x42`.
/// - Normalizes SPS constraint flags to Constrained Baseline (`sps[2] = (sps[2] | 0xE0) & 0xFC`)
///   so NVENC's `42 00 xx` headers conform to `42e0xx` SDP expectations.
/// - Strips filler NAL units (type 12) when `nal_ref_idc == 0`, rejecting malformed filler.
/// - Caches normalized SPS and PPS so every IDR access unit is self-contained with 4-byte
///   Annex-B start codes (`00 00 00 01`).
/// - Advances [`CodecConfigEpoch`] only on IDR parameter-set changes; rejects non-IDR changes.
#[derive(Default)]
pub(crate) struct H264BitstreamNormalizer {
    sps: Vec<u8>,
    pps: Vec<u8>,
    epoch: u32,
}

impl H264BitstreamNormalizer {
    pub(crate) fn epoch(&self) -> CodecConfigEpoch {
        CodecConfigEpoch::new(self.epoch)
    }

    /// Normalizes an owned Annex-B access unit buffer, reusing `sample` in place (zero copy)
    /// whenever all 7 bit-exactness invariants hold, and falling back to an exact-sized rebuild
    /// otherwise.
    pub(crate) fn normalize_owned(
        &mut self,
        mut sample: Vec<u8>,
    ) -> Result<(Bytes, EncodedFrameType, CodecConfigEpoch), NvencError> {
        let parsed = self.parse_and_validate(&sample)?;
        self.commit_parsed(&sample, &parsed);

        let bytes = if parsed.in_place_ok {
            if let Some((sps_start, _sps_end, norm_c)) = parsed.last_sps {
                sample[sps_start + 2] = norm_c;
            }
            debug_assert_eq!(sample.len(), parsed.exact_output_len);
            Bytes::from(sample)
        } else {
            self.rebuild_output(&sample, &parsed)
        };

        let frame_type = if parsed.is_key {
            EncodedFrameType::Key
        } else {
            EncodedFrameType::Delta
        };
        Ok((bytes, frame_type, self.epoch()))
    }

    #[cfg(test)]
    pub(crate) fn normalize(
        &mut self,
        sample: &[u8],
    ) -> Result<(Bytes, EncodedFrameType, CodecConfigEpoch), NvencError> {
        let parsed = self.parse_and_validate(sample)?;
        self.commit_parsed(sample, &parsed);
        let bytes = self.rebuild_output(sample, &parsed);
        let frame_type = if parsed.is_key {
            EncodedFrameType::Key
        } else {
            EncodedFrameType::Delta
        };
        Ok((bytes, frame_type, self.epoch()))
    }

    fn parse_and_validate(&self, sample: &[u8]) -> Result<ParsedH264AccessUnit, NvencError> {
        if sample.is_empty() || sample.len() > MAX_H264_ACCESS_UNIT_BYTES {
            return Err(NvencError::BitstreamContract(
                "H.264 sample is empty or exceeds 8 MiB limit".into(),
            ));
        }

        // Invariant 1: initial start code must be strictly 4 bytes (00 00 00 01) for in-place reuse.
        let (prefix, mut in_place_ok) = if sample.starts_with(&[0, 0, 0, 1]) {
            (4, true)
        } else if sample.starts_with(&[0, 0, 1]) {
            (3, false)
        } else {
            return Err(NvencError::BitstreamContract(
                "H.264 sample does not begin with an Annex-B start code".into(),
            ));
        };

        let mut pos = prefix;
        let mut nal_index = 0_usize;
        let mut is_key = false;
        let mut has_picture = false;
        let mut params_changed = false;
        let mut last_sps: Option<(usize, usize, u8)> = None;
        let mut last_pps: Option<(usize, usize)> = None;
        let mut sps_at_0 = false;
        let mut pps_at_1 = false;
        let mut body_nals = NalRangeList::new();

        loop {
            let rest = &sample[pos..];
            let next = START_CODE_FINDER.find(rest);
            let raw_end = pos + next.unwrap_or(rest.len());
            let mut nal_end = raw_end;
            while nal_end > pos && sample[nal_end - 1] == 0 {
                nal_end -= 1;
            }
            let stripped_zeros = raw_end - nal_end;
            if next.is_some() {
                // Invariant 2: every internal separator must be strictly 4 bytes (exactly one 0
                // preceding [0, 0, 1], never 3-byte or 5+-byte).
                if stripped_zeros != 1 {
                    in_place_ok = false;
                }
            } else if stripped_zeros != 0 {
                // Invariant 3: final NAL must have zero trailing 0 bytes.
                in_place_ok = false;
            }

            let nal = &sample[pos..nal_end];
            let header = *nal.first().ok_or_else(|| {
                NvencError::BitstreamContract("empty NAL unit in H.264 sample".into())
            })?;
            let kind = header & 0x1F;
            if header & 0x80 != 0 || kind == 0 || kind >= 24 {
                return Err(NvencError::BitstreamContract(format!(
                    "invalid H.264 NAL header 0x{header:02x}"
                )));
            }

            match kind {
                7 => {
                    let norm_c = validate_baseline_sps(nal)?;
                    if !self.sps.is_empty() && !normalized_sps_matches(&self.sps, nal, norm_c) {
                        params_changed = true;
                    }
                    if nal_index == 0 && last_sps.is_none() {
                        sps_at_0 = true;
                    } else {
                        in_place_ok = false;
                    }
                    last_sps = Some((pos, nal_end, norm_c));
                }
                8 => {
                    if !self.pps.is_empty() && self.pps.as_slice() != nal {
                        params_changed = true;
                    }
                    if nal_index == 1 && last_pps.is_none() {
                        pps_at_1 = true;
                    } else {
                        in_place_ok = false;
                    }
                    last_pps = Some((pos, nal_end));
                }
                12 => {
                    // Filler data (NAL type 12) must have nal_ref_idc == 0; strip from output.
                    if header & 0x60 != 0 {
                        return Err(NvencError::BitstreamContract(
                            "H.264 filler NAL has non-zero nal_ref_idc".into(),
                        ));
                    }
                    // Invariant 4: zero filler NALs present for in-place reuse.
                    in_place_ok = false;
                }
                _ => {
                    is_key |= kind == 5;
                    has_picture |= matches!(kind, 1 | 5);
                    body_nals.push((pos, nal_end));
                }
            }

            nal_index += 1;
            let Some(next_offset) = next else {
                break;
            };
            pos = pos + next_offset + 3;
        }

        // Invariant 7: perform every validation check before mutating `sample` or `self`.
        if !has_picture {
            return Err(NvencError::BitstreamContract(
                "H.264 access unit contains no picture slice".into(),
            ));
        }

        if params_changed && !is_key {
            return Err(NvencError::BitstreamContract(
                "H.264 SPS/PPS changed on a non-IDR frame".into(),
            ));
        }

        let sps_len = last_sps.map_or(self.sps.len(), |(s, e, _)| e - s);
        let pps_len = last_pps.map_or(self.pps.len(), |(s, e)| e - s);
        if is_key && (sps_len == 0 || pps_len == 0) {
            return Err(NvencError::BitstreamContract(
                "H.264 IDR frame has no SPS/PPS parameter sets".into(),
            ));
        }

        let next_epoch = if params_changed {
            self.epoch.checked_add(1).ok_or_else(|| {
                NvencError::BitstreamContract("H.264 codec configuration epoch overflow".into())
            })?
        } else {
            self.epoch
        };

        if is_key {
            // Invariant 6: IDR frames must carry exactly [SPS as NAL #0, PPS as NAL #1] with no
            // duplicate or later SPS/PPS.
            if !(sps_at_0 && pps_at_1) {
                in_place_ok = false;
            }
        } else if last_sps.is_some() || last_pps.is_some() {
            // Invariant 5: Delta frames must carry zero SPS and zero PPS NALs.
            in_place_ok = false;
        }

        let mut exact_output_len = 0_usize;
        if is_key {
            exact_output_len = exact_output_len
                .saturating_add(4)
                .saturating_add(sps_len)
                .saturating_add(4)
                .saturating_add(pps_len);
        }
        for (start, end) in body_nals.iter() {
            exact_output_len = exact_output_len
                .saturating_add(4)
                .saturating_add(end - start);
        }
        if exact_output_len > MAX_H264_ACCESS_UNIT_BYTES {
            return Err(NvencError::BitstreamContract(
                "normalized H.264 access unit exceeds 8 MiB limit".into(),
            ));
        }

        Ok(ParsedH264AccessUnit {
            is_key,
            next_epoch,
            last_sps,
            last_pps,
            body_nals,
            in_place_ok,
            exact_output_len,
        })
    }

    fn commit_parsed(&mut self, sample: &[u8], parsed: &ParsedH264AccessUnit) {
        if let Some((start, end, norm_c)) = parsed.last_sps {
            let raw_sps = &sample[start..end];
            if self.sps.is_empty() || !normalized_sps_matches(&self.sps, raw_sps, norm_c) {
                self.sps.clear();
                self.sps.extend_from_slice(raw_sps);
                self.sps[2] = norm_c;
            }
        }
        if let Some((start, end)) = parsed.last_pps {
            let raw_pps = &sample[start..end];
            if self.pps.as_slice() != raw_pps {
                self.pps.clear();
                self.pps.extend_from_slice(raw_pps);
            }
        }
        self.epoch = parsed.next_epoch;
    }

    fn rebuild_output(&self, sample: &[u8], parsed: &ParsedH264AccessUnit) -> Bytes {
        let mut output = Vec::with_capacity(parsed.exact_output_len);
        let cached_headers = [self.sps.as_slice(), self.pps.as_slice()];
        let header_nals: &[&[u8]] = if parsed.is_key { &cached_headers } else { &[] };
        for nal in header_nals.iter().copied() {
            output.extend_from_slice(&[0, 0, 0, 1]);
            output.extend_from_slice(nal);
        }
        for (start, end) in parsed.body_nals.iter() {
            output.extend_from_slice(&[0, 0, 0, 1]);
            output.extend_from_slice(&sample[start..end]);
        }
        debug_assert_eq!(output.len(), parsed.exact_output_len);
        output.into()
    }
}

fn validate_baseline_sps(nal: &[u8]) -> Result<u8, NvencError> {
    if nal.len() < 4 {
        return Err(NvencError::BitstreamContract(
            "H.264 SPS NAL unit is shorter than 4 bytes".into(),
        ));
    }
    if nal[1] != H264_PROFILE_BASELINE {
        return Err(NvencError::BitstreamContract(format!(
            "H.264 SPS profile_idc 0x{:02x} is not Baseline (0x42)",
            nal[1]
        )));
    }
    Ok((nal[2] | 0xE0) & 0xFC)
}

fn normalized_sps_matches(cached: &[u8], raw_nal: &[u8], norm_c: u8) -> bool {
    cached.len() == raw_nal.len()
        && cached.len() >= 4
        && cached[0] == raw_nal[0]
        && cached[1] == raw_nal[1]
        && cached[2] == norm_c
        && cached[3..] == raw_nal[3..]
}

/// Validates and normalizes NVENC AV1 low-overhead OBU temporal units via [`Av1Samples`].
#[derive(Default)]
pub(crate) struct Av1BitstreamNormalizer {
    samples: Av1Samples,
    epoch: u32,
}

impl Av1BitstreamNormalizer {
    pub(crate) fn normalize(
        &mut self,
        sample: &[u8],
        is_keyframe: bool,
        resolution: VideoResolution,
    ) -> Result<(Bytes, EncodedFrameType, CodecConfigEpoch), NvencError> {
        let (bytes, changed) = self
            .samples
            .access_unit(sample, None, is_keyframe, resolution)
            .map_err(|error| NvencError::BitstreamContract(error.to_string()))?;
        if changed {
            self.epoch = self.epoch.checked_add(1).ok_or_else(|| {
                NvencError::BitstreamContract("AV1 codec configuration epoch overflow".into())
            })?;
        }
        let frame_type = if is_keyframe {
            EncodedFrameType::Key
        } else {
            EncodedFrameType::Delta
        };
        Ok((bytes, frame_type, CodecConfigEpoch::new(self.epoch)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h264_normalizes_baseline_sps_strips_filler_and_caches_headers() {
        let mut norm = H264BitstreamNormalizer::default();
        // NVENC Baseline emits 42 00 1f (constraint_set flags cleared); must normalize to 42 e0 1f.
        let key_with_filler = [
            0, 0, 1, 0x0c, 0xff, 0x80, // filler before SPS
            0, 0, 1, 0x67, 0x42, 0x00, 0x1f, // Baseline SPS
            0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS
            0, 0, 0, 1, 0x65, 0x88, 0x84, // IDR slice
            0, 0, 1, 0x0c, 0xff, 0xff, 0x80, // trailing filler
        ];
        let (au, kind, epoch) = norm.normalize(&key_with_filler).expect("key");
        assert_eq!(kind, EncodedFrameType::Key);
        assert_eq!(epoch, CodecConfigEpoch::INITIAL);
        assert_eq!(
            au.as_ref(),
            &[
                0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, // normalized 42e01f
                0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS
                0, 0, 0, 1, 0x65, 0x88, 0x84, // IDR
            ]
        );

        // Subsequent IDR without inline SPS/PPS gets cached headers prepended.
        let (au2, kind2, epoch2) = norm.normalize(&[0, 0, 1, 0x65, 0x99]).expect("cached key");
        assert_eq!(kind2, EncodedFrameType::Key);
        assert_eq!(epoch2, CodecConfigEpoch::INITIAL);
        assert_eq!(
            au2.as_ref(),
            &[
                0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, //
                0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                0, 0, 0, 1, 0x65, 0x99, //
            ]
        );

        // Delta frame omits SPS/PPS and strips filler.
        let (delta, delta_kind, delta_epoch) = norm
            .normalize(&[0, 0, 1, 0x41, 0x88, 0, 0, 1, 0x0c, 0xff, 0x80])
            .expect("delta");
        assert_eq!(delta_kind, EncodedFrameType::Delta);
        assert_eq!(delta_epoch, CodecConfigEpoch::INITIAL);
        assert_eq!(delta.as_ref(), &[0, 0, 0, 1, 0x41, 0x88]);
    }

    #[test]
    fn h264_tracks_epoch_on_idr_change_and_rejects_non_idr_or_non_baseline() {
        let mut norm = H264BitstreamNormalizer::default();
        let initial = [
            0, 0, 0, 1, 0x67, 0x42, 0x03, 0x1f, // reserved bits cleared by & 0xFC -> 0xe0
            0, 0, 0, 1, 0x68, 0x80, //
            0, 0, 0, 1, 0x65, 0x88,
        ];
        let (au, _, epoch) = norm.normalize(&initial).expect("initial");
        assert_eq!(epoch, CodecConfigEpoch::INITIAL);
        assert_eq!(au[6], 0xe0);

        // Same normalized SPS does not advance epoch.
        let same_normalized = [
            0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, //
            0, 0, 0, 1, 0x68, 0x80, //
            0, 0, 0, 1, 0x65, 0x88,
        ];
        assert_eq!(
            norm.normalize(&same_normalized).expect("same").2,
            CodecConfigEpoch::INITIAL
        );

        // Parameter-set change on non-IDR is rejected without mutating state.
        let bad_delta = [
            0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x20, //
            0, 0, 0, 1, 0x68, 0x80, //
            0, 0, 0, 1, 0x41, 0x88,
        ];
        assert!(norm.normalize(&bad_delta).is_err());
        assert_eq!(norm.epoch(), CodecConfigEpoch::INITIAL);

        // Parameter-set change on IDR advances epoch cleanly.
        let new_idr = [
            0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x20, //
            0, 0, 0, 1, 0x68, 0x80, //
            0, 0, 0, 1, 0x65, 0x88,
        ];
        assert_eq!(
            norm.normalize(&new_idr).expect("new idr").2,
            CodecConfigEpoch::new(1)
        );

        // High profile (0x64) is rejected.
        let high_profile = [
            0, 0, 0, 1, 0x67, 0x64, 0x00, 0x20, //
            0, 0, 0, 1, 0x68, 0x80, //
            0, 0, 0, 1, 0x65, 0x88,
        ];
        assert!(norm.normalize(&high_profile).is_err());

        // Malformed filler with nal_ref_idc != 0 is rejected.
        assert!(
            norm.normalize(&[0, 0, 1, 0x41, 0x88, 0, 0, 1, 0x2c, 0xff, 0x80])
                .is_err()
        );
    }

    #[test]
    fn h264_normalize_owned_reuses_buffer_in_place_for_canonical_idr_and_delta() {
        let mut norm = H264BitstreamNormalizer::default();

        // Canonical 4-byte IDR with NVENC 42 00 34 SPS -> patches constraint byte to 0xe0 in place.
        let idr = vec![
            0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, // SPS at NAL #0
            0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS at NAL #1
            0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x00, 0x03, 0x01, 0xaa, // IDR with EPB
        ];
        let idr_ptr = idr.as_ptr();
        let (au, kind, epoch) = norm.normalize_owned(idr).expect("in-place idr");
        assert_eq!(
            au.as_ptr(),
            idr_ptr,
            "canonical IDR must reuse Vec in place"
        );
        assert_eq!(kind, EncodedFrameType::Key);
        assert_eq!(epoch, CodecConfigEpoch::INITIAL);
        assert_eq!(au[6], 0xe0);

        // Canonical 4-byte multi-slice Delta with EPB -> zero copy, zero mutation.
        let delta = vec![
            0, 0, 0, 1, 0x41, 0x9a, 0x00, 0x00, 0x03, 0x01, 0x55, // slice 1
            0, 0, 0, 1, 0x41, 0x9b, 0x77, // slice 2
        ];
        let delta_ptr = delta.as_ptr();
        let (au_d, kind_d, epoch_d) = norm.normalize_owned(delta).expect("in-place delta");
        assert_eq!(
            au_d.as_ptr(),
            delta_ptr,
            "canonical Delta must reuse Vec in place"
        );
        assert_eq!(kind_d, EncodedFrameType::Delta);
        assert_eq!(epoch_d, CodecConfigEpoch::INITIAL);
    }

    #[test]
    fn h264_normalize_owned_matches_normalize_differentially_across_all_edge_cases() {
        let mut owned_norm = H264BitstreamNormalizer::default();
        let mut slice_norm = H264BitstreamNormalizer::default();

        // Build a 12-slice Delta to exercise NalRangeList overflow beyond INLINE_BODY_NALS (8).
        let mut twelve_slices = Vec::new();
        for idx in 0_u8..12 {
            twelve_slices.extend_from_slice(&[0, 0, 0, 1, 0x41, 0x80 + idx, 0x11]);
        }

        let valid_sequence: Vec<(&str, Vec<u8>)> = vec![
            (
                "3-byte initial + 3-byte internal + filler + EPB",
                vec![
                    0, 0, 1, 0x0c, 0xff, 0x80, // leading filler
                    0, 0, 1, 0x67, 0x42, 0x00, 0x34, // SPS
                    0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS
                    0, 0, 0, 1, 0x65, 0x88, 0x00, 0x00, 0x03, 0x01, 0x99, // IDR + EPB
                    0, 0, 1, 0x0c, 0xff, 0xff, 0x80, // trailing filler
                ],
            ),
            (
                "in-place canonical IDR (unchanged SPS/PPS)",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x65, 0x88, 0x84,
                ],
            ),
            (
                "cached-header IDR prepend (no inline SPS/PPS)",
                vec![0, 0, 0, 1, 0x65, 0xaa, 0xbb],
            ),
            (
                "IDR with swapped PPS before SPS",
                vec![
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, //
                    0, 0, 0, 1, 0x65, 0xcc,
                ],
            ),
            (
                "IDR with duplicate SPS",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, //
                    0, 0, 0, 1, 0x65, 0xdd,
                ],
            ),
            (
                "in-place canonical Delta",
                vec![0, 0, 0, 1, 0x41, 0x88, 0x00, 0x00, 0x03, 0x01, 0x42],
            ),
            (
                "Delta with 5-byte internal separator",
                vec![
                    0, 0, 0, 1, 0x41, 0x88, //
                    0, 0, 0, 0, 1, 0x41, 0x99,
                ],
            ),
            (
                "Delta with 3-byte internal separator",
                vec![
                    0, 0, 0, 1, 0x41, 0x88, //
                    0, 0, 1, 0x41, 0x99,
                ],
            ),
            (
                "Delta with trailing zero bytes",
                vec![0, 0, 0, 1, 0x41, 0x88, 0x00, 0x00],
            ),
            (
                "Delta with unchanged inline SPS/PPS (must strip on output)",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x34, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x41, 0x77,
                ],
            ),
            (
                "Delta with filler stripping",
                vec![
                    0, 0, 0, 1, 0x41, 0x88, //
                    0, 0, 0, 1, 0x0c, 0xff, 0x80,
                ],
            ),
            ("12-slice Delta exercising overflow storage", twelve_slices),
            (
                "IDR changing SPS level advances epoch",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0x03, 0x33, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x65, 0xee,
                ],
            ),
        ];

        for (label, buf) in valid_sequence {
            let expected = slice_norm
                .normalize(&buf)
                .unwrap_or_else(|e| panic!("slice normalize failed for {label}: {e}"));
            let actual = owned_norm
                .normalize_owned(buf)
                .unwrap_or_else(|e| panic!("owned normalize failed for {label}: {e}"));
            assert_eq!(actual, expected, "mismatch on case: {label}");
            assert_eq!(
                owned_norm.epoch(),
                slice_norm.epoch(),
                "epoch mismatch on {label}"
            );
        }

        // Validation-before-mutation & malformed input rejections must match and leave state untouched.
        let epoch_before = owned_norm.epoch();
        let invalid_cases: Vec<(&str, Vec<u8>)> = vec![
            ("empty sample", vec![]),
            ("missing start code", vec![0x65, 0x88]),
            ("5-byte initial start code", vec![0, 0, 0, 0, 1, 0x41, 0x88]),
            ("empty NAL unit", vec![0, 0, 0, 1, 0, 0, 0, 1, 0x41, 0x88]),
            ("trailing empty NAL", vec![0, 0, 0, 1, 0x41, 0x88, 0, 0, 1]),
            (
                "malformed filler with nal_ref_idc != 0",
                vec![0, 0, 0, 1, 0x41, 0x88, 0, 0, 0, 1, 0x2c, 0xff, 0x80],
            ),
            (
                "High profile SPS rejected",
                vec![
                    0, 0, 0, 1, 0x67, 0x64, 0x00, 0x34, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x65, 0x88,
                ],
            ),
            (
                "non-IDR SPS change rejected without mutating state",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x41, 0x88,
                ],
            ),
            (
                "valid SPS/PPS followed by invalid NAL (validation before mutation)",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x34, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, //
                    0, 0, 0, 1, 0x65, 0x88, //
                    0, 0, 0, 1, 0x2c, 0xff, 0x80, // bad filler at end
                ],
            ),
            (
                "no picture slice (only SPS/PPS)",
                vec![
                    0, 0, 0, 1, 0x67, 0x42, 0x00, 0x33, //
                    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
                ],
            ),
        ];

        for (label, buf) in invalid_cases {
            assert!(
                slice_norm.normalize(&buf).is_err(),
                "slice normalize should reject: {label}"
            );
            assert!(
                owned_norm.normalize_owned(buf).is_err(),
                "owned normalize should reject: {label}"
            );
            assert_eq!(owned_norm.epoch(), epoch_before, "state mutated on {label}");
            assert_eq!(slice_norm.epoch(), epoch_before, "state mutated on {label}");
        }
    }

    #[test]
    fn av1_normalizer_validates_key_and_delta_through_av1_samples() {
        // Synthetic 128x128 Profile 0 AV1 access units (same format verified by tungstn-media).
        const KEY: &[u8] = &[
            0x12, 0, 0x0a, 0x0b, 2, 0, 0, 4, 0x19, 0xbf, 0xff, 0x12, 0xbe, 0x40, 0x10, 0x32, 0x0f,
            0x10, 0, 0x85, 0xa0, 4, 0x10, 0x20, 0x80, 0, 0, 0, 0xec, 0x89, 0x5c, 0xa8,
        ];
        const DELTA: &[u8] = &[
            0x12, 0, 0x32, 0x12, 0x30, 2, 0x3f, 0x40, 0, 0, 0x22, 0x46, 0, 0, 0, 0x80, 0, 0x80, 0,
            0x94, 0x5f, 0x40,
        ];
        let res = VideoResolution::new(128, 128).expect("128x128");
        let mut norm = Av1BitstreamNormalizer::default();
        let (k, k_kind, k_epoch) = norm.normalize(KEY, true, res).expect("av1 key");
        assert_eq!(k.as_ref(), KEY);
        assert_eq!(k_kind, EncodedFrameType::Key);
        assert_eq!(k_epoch, CodecConfigEpoch::INITIAL);

        let (d, d_kind, d_epoch) = norm.normalize(DELTA, false, res).expect("av1 delta");
        assert_eq!(d.as_ref(), DELTA);
        assert_eq!(d_kind, EncodedFrameType::Delta);
        assert_eq!(d_epoch, CodecConfigEpoch::INITIAL);

        // Wrong resolution fails closed.
        assert!(
            norm.normalize(KEY, true, VideoResolution::new(256, 128).expect("256x128"))
                .is_err()
        );
    }
}

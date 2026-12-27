//! WebRTC-compliant H.264 Annex-B and AV1 OBU bitstream normalization and epoch tracking.

use bytes::Bytes;
use tungstn_media::{CodecConfigEpoch, EncodedFrameType, VideoResolution, av1::Av1Samples};

use crate::error::NvencError;

const MAX_H264_ACCESS_UNIT_BYTES: usize = 8 * 1024 * 1024;
const H264_PROFILE_BASELINE: u8 = 0x42;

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

    pub(crate) fn normalize(
        &mut self,
        sample: &[u8],
    ) -> Result<(Bytes, EncodedFrameType, CodecConfigEpoch), NvencError> {
        if sample.is_empty() || sample.len() > MAX_H264_ACCESS_UNIT_BYTES {
            return Err(NvencError::BitstreamContract(
                "H.264 sample is empty or exceeds 8 MiB limit".into(),
            ));
        }

        let prefix = if sample.starts_with(&[0, 0, 0, 1]) {
            4
        } else if sample.starts_with(&[0, 0, 1]) {
            3
        } else {
            return Err(NvencError::BitstreamContract(
                "H.264 sample does not begin with an Annex-B start code".into(),
            ));
        };

        let mut rest = &sample[prefix..];
        let mut is_key = false;
        let mut has_picture = false;
        let mut params_changed = false;
        let mut next_sps: Option<Vec<u8>> = None;
        let mut next_pps: Option<Vec<u8>> = None;
        let mut body_nals: Vec<&[u8]> = Vec::new();

        loop {
            let next = rest.windows(3).position(|window| window == [0, 0, 1]);
            let mut nal = &rest[..next.unwrap_or(rest.len())];
            while nal.last() == Some(&0) {
                nal = &nal[..nal.len() - 1];
            }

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
                    let normalized = normalize_baseline_sps(nal)?;
                    if !self.sps.is_empty() && self.sps != normalized {
                        params_changed = true;
                    }
                    next_sps = Some(normalized);
                }
                8 => {
                    if !self.pps.is_empty() && self.pps != nal {
                        params_changed = true;
                    }
                    next_pps = Some(nal.to_vec());
                }
                12 => {
                    // Filler data (NAL type 12) must have nal_ref_idc == 0; strip from output.
                    if header & 0x60 != 0 {
                        return Err(NvencError::BitstreamContract(
                            "H.264 filler NAL has non-zero nal_ref_idc".into(),
                        ));
                    }
                }
                _ => {
                    is_key |= kind == 5;
                    has_picture |= matches!(kind, 1 | 5);
                    body_nals.push(nal);
                }
            }

            let Some(next_offset) = next else {
                break;
            };
            rest = &rest[next_offset + 3..];
        }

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

        let candidate_sps = next_sps.as_deref().unwrap_or(self.sps.as_slice());
        let candidate_pps = next_pps.as_deref().unwrap_or(self.pps.as_slice());
        if is_key && (candidate_sps.is_empty() || candidate_pps.is_empty()) {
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

        let mut output = Vec::with_capacity(sample.len());
        let header_nals = if is_key {
            vec![candidate_sps, candidate_pps]
        } else {
            Vec::new()
        };
        for nal in header_nals.into_iter().chain(body_nals) {
            if output.len().saturating_add(nal.len()).saturating_add(4) > MAX_H264_ACCESS_UNIT_BYTES
            {
                return Err(NvencError::BitstreamContract(
                    "normalized H.264 access unit exceeds 8 MiB limit".into(),
                ));
            }
            output.extend_from_slice(&[0, 0, 0, 1]);
            output.extend_from_slice(nal);
        }

        // Commit state updates only after the entire access unit passes validation.
        if let Some(sps) = next_sps {
            self.sps = sps;
        }
        if let Some(pps) = next_pps {
            self.pps = pps;
        }
        self.epoch = next_epoch;

        let frame_type = if is_key {
            EncodedFrameType::Key
        } else {
            EncodedFrameType::Delta
        };
        Ok((output.into(), frame_type, self.epoch()))
    }
}

fn normalize_baseline_sps(nal: &[u8]) -> Result<Vec<u8>, NvencError> {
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
    let mut normalized = nal.to_vec();
    normalized[2] = (normalized[2] | 0xE0) & 0xFC;
    Ok(normalized)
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

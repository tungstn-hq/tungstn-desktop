//! Normalize hardware MFT Annex B output into self-contained constrained-baseline units.
use crate::WindowsVideoError;
use bytes::Bytes;
use tungstn_media::EncodedFrameType;

#[derive(Default)]
pub(crate) struct H264 {
    sps: Vec<u8>,
    pps: Vec<u8>,
    epoch: u32,
}
impl H264 {
    pub fn configuration_epoch(&self) -> u32 {
        self.epoch
    }
    pub fn normalize(
        &mut self,
        sample: &[u8],
    ) -> Result<(Bytes, EncodedFrameType), WindowsVideoError> {
        let invalid =
            || WindowsVideoError::Platform("invalid or incompatible H.264 access unit".into());
        if sample.is_empty() || sample.len() > 8 * 1024 * 1024 {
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
        let (mut key, mut picture) = (false, false);
        let mut changed = false;
        let mut slices = Vec::new();
        loop {
            let next = rest.windows(3).position(|p| p == [0, 0, 1]);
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
                7 => {
                    if nal.len() < 4 {
                        return Err(invalid());
                    }
                    if nal[1] != 66 || nal[2] & 0x40 == 0 {
                        return Err(WindowsVideoError::Platform(format!(
                            "H.264 profile/constraints {:02x}/{:02x} are not constrained baseline",
                            nal[1], nal[2]
                        )));
                    }
                    changed |= !self.sps.is_empty() && self.sps != nal;
                    self.sps = nal.to_vec();
                }
                8 => {
                    changed |= !self.pps.is_empty() && self.pps != nal;
                    self.pps = nal.to_vec();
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
                _ => {
                    key |= kind == 5;
                    picture |= matches!(kind, 1 | 5);
                    slices.push(nal);
                }
            }
            let Some(next) = next else {
                break;
            };
            rest = &rest[next + 3..];
        }
        if !picture {
            return Err(WindowsVideoError::Platform(
                "H.264 sample has no picture".into(),
            ));
        }
        if key && (self.sps.is_empty() || self.pps.is_empty()) {
            return Err(WindowsVideoError::Platform(
                "H.264 keyframe has no parameter sets".into(),
            ));
        }
        if changed {
            if !key {
                return Err(invalid());
            }
            self.epoch = self.epoch.checked_add(1).ok_or_else(invalid)?;
        }
        let mut output = Vec::new();
        let parameter_sets = if key {
            vec![self.sps.as_slice(), self.pps.as_slice()]
        } else {
            Vec::new()
        };
        for nal in parameter_sets.into_iter().chain(slices) {
            if output.len() + nal.len() + 4 > 8 * 1024 * 1024 {
                return Err(invalid());
            }
            output.extend_from_slice(&[0, 0, 0, 1]);
            output.extend_from_slice(nal);
        }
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
}

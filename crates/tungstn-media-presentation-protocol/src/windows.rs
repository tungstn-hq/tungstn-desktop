//! Windows presentation records. Handles name objects in the authenticated pipe peer's
//! process and must be duplicated before use; they are never renderer supplied pointers.

use serde::{Deserialize, Serialize};

use crate::{
    PRESENTATION_MAX_DIMENSION, PRESENTATION_PROTOCOL_VERSION, PRESENTATION_TRACK_ID_CAPACITY,
};

// H.273 metadata and tightly packed I420 layout are platform independent.
pub use crate::common::{Color, MAX_CPU_PIXELS, Release, i420_size, parse_nonce};

pub const MAX_RECORD_BYTES: usize = 16 * 1024;
/// Software layout identifier in the explicitly separate `cpu` namespace, not DXGI.
pub const CPU_I420: u32 = 1;
pub const DXGI_BGRA8: u32 = 87;
pub const DXGI_NV12: u32 = 103;

/// The first GPU route is a single immutable BGRA NT shared allocation, mip/slice
/// zero, without a keyed mutex. Producer GPU writes must complete before sending.
/// NV12 import has a different synchronization contract and is not admitted here.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SharedTexture {
    pub nt_handle: u64,
    pub dxgi_format: u32,
    pub source_format: u32,
    pub adapter_luid: String,
    pub subresource: u32,
    pub cpu_upload: bool,
}

/// A connection belongs to one track generation. Releasing a frame never makes
/// its token admissible again, and a new generation requires a new connection.
#[derive(Default)]
pub struct FrameSequence {
    identity: Option<(u64, String)>,
    last_token: u64,
}
impl FrameSequence {
    pub fn observe(&mut self, frame: &Frame, nonce: &[u8; 16]) -> Result<(), &'static str> {
        frame.validate(nonce)?;
        if self.identity.as_ref().is_some_and(|(generation, track)| {
            *generation != frame.generation || track != &frame.track_id
        }) || frame.token <= self.last_token
        {
            return Err("presentation connection identity changed or token was replayed");
        }
        self.identity
            .get_or_insert_with(|| (frame.generation, frame.track_id.clone()));
        self.last_token = frame.token;
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub version: u16,
    pub nonce: [u8; 16],
    pub generation: u64,
    pub token: u64,
    pub track_id: String,
    pub width: u32,
    pub height: u32,
    pub rotation: u32,
    pub color: Color,
    pub preparation_us: u32,
    /// True only if converting a native decoder buffer required CPU readback.
    pub cpu_readback: bool,
    pub webrtc_deadline_us: i64,
    pub webrtc_clock_us: i64,
    pub decode_monotonic_us: i64,
    pub decode_epoch_us: i64,
    pub mapping_handle: u64,
    pub size: u64,
    pub texture: Option<SharedTexture>,
}

impl Frame {
    pub fn validate(&self, nonce: &[u8; 16]) -> Result<u64, &'static str> {
        if self.version != PRESENTATION_PROTOCOL_VERSION
            || !crate::nonce_matches(&self.nonce, nonce)
        {
            return Err("presentation version or nonce mismatch");
        }
        if self.generation == 0
            || self.token == 0
            || self.track_id.is_empty()
            || self.track_id.len() > PRESENTATION_TRACK_ID_CAPACITY
        {
            return Err("invalid frame identity or handle");
        }
        if self.width == 0
            || self.height == 0
            || self.width > PRESENTATION_MAX_DIMENSION
            || self.height > PRESENTATION_MAX_DIMENSION
            || u64::from(self.width) * u64::from(self.height) > MAX_CPU_PIXELS
            || !matches!(self.rotation, 0 | 90 | 180 | 270)
        {
            return Err("invalid CPU frame layout or budget");
        }
        if let Some(texture) = &self.texture {
            if self.mapping_handle != 0
                || texture.nt_handle == 0
                || texture.nt_handle > isize::MAX as u64
                || texture.dxgi_format != DXGI_BGRA8
                || !matches!(texture.source_format, DXGI_BGRA8 | DXGI_NV12)
                || texture.subresource != 0
                || texture.adapter_luid.len() != 16
                || !texture.adapter_luid.bytes().all(|c| c.is_ascii_hexdigit())
                || self.size != u64::from(self.width) * u64::from(self.height) * 4
                || self.color.matrix != 0
                || self.color.full_range != Some(true)
            {
                return Err("invalid Windows shared texture");
            }
        } else if self.mapping_handle == 0
            || self.mapping_handle > isize::MAX as u64
            || self.size != i420_size(self.width, self.height)
        {
            return Err("invalid CPU mapping");
        }
        Ok(self.size)
    }

    pub fn release(&self) -> Release {
        Release {
            version: self.version,
            nonce: self.nonce,
            generation: self.generation,
            token: self.token,
            import_failed: false,
            import_succeeded: false,
            import_device: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn frame() -> Frame {
        Frame {
            version: PRESENTATION_PROTOCOL_VERSION,
            nonce: [7; 16],
            generation: 1,
            token: 1,
            track_id: "track".into(),
            width: 3,
            height: 3,
            rotation: 90,
            color: Color::default(),
            preparation_us: 0,
            cpu_readback: false,
            webrtc_deadline_us: 100,
            webrtc_clock_us: 50,
            decode_monotonic_us: 25,
            decode_epoch_us: 0,
            mapping_handle: 4,
            size: 17,
            texture: None,
        }
    }

    #[test]
    fn rejects_stale_malformed_and_over_budget_frames_before_mapping() {
        let good = frame();
        assert_eq!(good.validate(&[7; 16]), Ok(17));
        assert!(good.validate(&[8; 16]).is_err());
        for mutate in [
            |f: &mut Frame| f.version -= 1,
            |f: &mut Frame| f.generation = 0,
            |f: &mut Frame| f.token = 0,
            |f: &mut Frame| f.mapping_handle = u64::MAX,
            |f: &mut Frame| f.mapping_handle = 0,
            |f: &mut Frame| f.width = u32::MAX,
            |f: &mut Frame| f.height = 0,
            |f: &mut Frame| f.rotation = 45,
            |f: &mut Frame| f.size -= 1,
            |f: &mut Frame| f.track_id = "x".repeat(129),
        ] {
            let mut invalid = good.clone();
            mutate(&mut invalid);
            assert!(invalid.validate(&[7; 16]).is_err());
        }
        let mut oversized = good;
        oversized.width = 4096;
        oversized.height = 2160;
        oversized.size = i420_size(4096, 2160);
        assert!(oversized.validate(&[7; 16]).is_err());
    }

    #[test]
    fn unknown_wire_fields_fail_closed() {
        let mut wire = serde_json::to_value(frame()).expect("serialize");
        wire["nt_handle"] = 1.into();
        assert!(serde_json::from_value::<Frame>(wire).is_err());
    }

    #[test]
    fn gpu_contract_rejects_unqualified_formats_and_ambiguous_ownership() {
        let mut gpu = frame();
        gpu.mapping_handle = 0;
        gpu.size = 3 * 3 * 4;
        gpu.color.matrix = 0;
        gpu.color.full_range = Some(true);
        gpu.texture = Some(SharedTexture {
            nt_handle: 8,
            dxgi_format: DXGI_BGRA8,
            source_format: DXGI_NV12,
            adapter_luid: "00000000000123de".into(),
            subresource: 0,
            cpu_upload: false,
        });
        assert_eq!(gpu.validate(&[7; 16]), Ok(36));
        for mutate in [
            |f: &mut Frame| f.mapping_handle = 4,
            |f: &mut Frame| f.texture.as_mut().expect("texture").nt_handle = 0,
            |f: &mut Frame| f.texture.as_mut().expect("texture").dxgi_format = DXGI_NV12,
            |f: &mut Frame| f.texture.as_mut().expect("texture").subresource = 1,
            |f: &mut Frame| f.texture.as_mut().expect("texture").adapter_luid = "gpu 0".into(),
            |f: &mut Frame| f.color.full_range = Some(false),
            |f: &mut Frame| f.size -= 1,
        ] {
            let mut invalid = gpu.clone();
            mutate(&mut invalid);
            assert!(invalid.validate(&[7; 16]).is_err());
        }
    }

    #[test]
    fn connection_rejects_replays_and_identity_changes_after_release() {
        let mut sequence = FrameSequence::default();
        let mut frame = frame();
        sequence.observe(&frame, &[7; 16]).expect("first frame");
        assert!(sequence.observe(&frame, &[7; 16]).is_err());
        frame.token = 2;
        frame.generation = 2;
        assert!(sequence.observe(&frame, &[7; 16]).is_err());
        frame.generation = 1;
        frame.track_id = "other".into();
        assert!(sequence.observe(&frame, &[7; 16]).is_err());
        frame.track_id = "track".into();
        sequence.observe(&frame, &[7; 16]).expect("next token");
        frame.token = 1;
        assert!(sequence.observe(&frame, &[7; 16]).is_err());
    }
}

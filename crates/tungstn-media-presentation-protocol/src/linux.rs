//! Linux wire metadata. File descriptors are carried exclusively by SCM_RIGHTS.
//!
//! This is deliberately separate from the CoreVideo descriptor: DRM fourcc values use little
//! endian byte order and a DMA-BUF object can back several planes (including modifier planes).

use serde::{Deserialize, Serialize};

use crate::{PRESENTATION_MAX_DIMENSION, PRESENTATION_PROTOCOL_VERSION};

pub const MAX_RECORD_BYTES: usize = 16 * 1024;
pub const MAX_OBJECTS: usize = 4;
pub const MAX_PLANES: usize = 4;
pub use crate::MAX_ALLOCATION_BYTES;
pub use crate::common::{Color, MAX_CPU_PIXELS, Release, i420_size, parse_nonce};
pub const DRM_NV12: u32 = u32::from_le_bytes(*b"NV12");
pub const DRM_ARGB8888: u32 = u32::from_le_bytes(*b"AR24");
pub const DRM_XRGB8888: u32 = u32::from_le_bytes(*b"XR24");
pub const DRM_I420: u32 = u32::from_le_bytes(*b"YU12");

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Object {
    pub size: u64,
    pub modifier: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Plane {
    pub object_index: usize,
    pub offset: u32,
    pub stride: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Surface {
    /// An immutable, sealed memfd with tightly packed Y, U and V planes.
    CpuI420 { size: u64 },
    /// Producer writes have completed before this descriptor is sent.
    DmaBuf {
        drm_fourcc: u32,
        objects: Vec<Object>,
        planes: Vec<Plane>,
    },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Preparation {
    Direct,
    GpuConversion,
    CpuUpload,
    CpuReadback,
    CpuFrame,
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
    pub visible: [u32; 4],
    pub rotation: u32,
    pub color: Color,
    /// Logical decoder format in the DRM namespace, before presentation conversion.
    pub source_pixel_format: u32,
    pub preparation: Preparation,
    pub preparation_us: u32,
    pub webrtc_deadline_us: i64,
    pub webrtc_clock_us: i64,
    pub decode_monotonic_us: i64,
    pub decode_epoch_us: i64,
    pub surface: Surface,
}

impl Frame {
    pub fn validate(&self, nonce: &[u8; 16], fd_count: usize) -> Result<u64, &'static str> {
        if self.version != PRESENTATION_PROTOCOL_VERSION
            || !crate::nonce_matches(&self.nonce, nonce)
        {
            return Err("presentation version or nonce mismatch");
        }
        if self.generation == 0
            || self.token == 0
            || self.track_id.is_empty()
            || self.track_id.len() > crate::PRESENTATION_TRACK_ID_CAPACITY
        {
            return Err("invalid frame identity");
        }
        if self.width == 0
            || self.height == 0
            || self.width > PRESENTATION_MAX_DIMENSION
            || self.height > PRESENTATION_MAX_DIMENSION
        {
            return Err("invalid coded size");
        }
        let [x, y, width, height] = self.visible;
        if width == 0
            || height == 0
            || x.checked_add(width).is_none_or(|right| right > self.width)
            || y.checked_add(height)
                .is_none_or(|bottom| bottom > self.height)
            || !matches!(self.rotation, 0 | 90 | 180 | 270)
        {
            return Err("invalid visible rectangle or rotation");
        }
        if !matches!(
            self.source_pixel_format,
            DRM_I420 | DRM_NV12 | DRM_ARGB8888 | DRM_XRGB8888
        ) {
            return Err("unsupported decoded pixel format");
        }
        let size = match &self.surface {
            Surface::CpuI420 { size } => {
                if fd_count != 1
                    || *size != i420_size(self.width, self.height)
                    || u64::from(self.width) * u64::from(self.height) > MAX_CPU_PIXELS
                    || !matches!(
                        self.preparation,
                        Preparation::CpuFrame | Preparation::CpuReadback
                    )
                {
                    return Err("invalid CPU frame layout or budget");
                }
                *size
            }
            Surface::DmaBuf {
                drm_fourcc,
                objects,
                planes,
            } => {
                if fd_count != objects.len()
                    || objects.is_empty()
                    || objects.len() > MAX_OBJECTS
                    || planes.is_empty()
                    || planes.len() > MAX_PLANES
                {
                    return Err("invalid DMA-BUF object or plane count");
                }
                if !matches!(*drm_fourcc, DRM_NV12 | DRM_ARGB8888 | DRM_XRGB8888)
                    || matches!(
                        self.preparation,
                        Preparation::CpuFrame | Preparation::CpuReadback
                    )
                {
                    return Err("unsupported DMA-BUF presentation format");
                }
                let mut bytes = 0_u64;
                for (index, object) in objects.iter().enumerate() {
                    if object.size == 0 || !planes.iter().any(|p| p.object_index == index) {
                        return Err("empty or unused DMA-BUF object");
                    }
                    bytes = bytes
                        .checked_add(object.size)
                        .ok_or("allocation size overflow")?;
                }
                for plane in planes {
                    let object = objects
                        .get(plane.object_index)
                        .ok_or("plane object out of bounds")?;
                    if plane.stride == 0 || u64::from(plane.offset) >= object.size {
                        return Err("plane offset or stride out of bounds");
                    }
                }
                // Linear layouts have exact row bounds. Tiled/compressed auxiliary planes are
                // opaque to us: retain them intact for the importer, never relabel as linear.
                if objects.iter().all(|object| object.modifier == 0) {
                    let expected = if *drm_fourcc == DRM_NV12 { 2 } else { 1 };
                    if planes.len() != expected {
                        return Err("invalid linear plane count");
                    }
                    for (index, plane) in planes.iter().enumerate() {
                        let (row_bytes, rows) = if *drm_fourcc != DRM_NV12 {
                            (u64::from(self.width) * 4, u64::from(self.height))
                        } else if index == 0 {
                            (u64::from(self.width), u64::from(self.height))
                        } else {
                            (
                                u64::from(self.width.div_ceil(2)) * 2,
                                u64::from(self.height.div_ceil(2)),
                            )
                        };
                        let end = u64::from(plane.offset)
                            + (rows - 1) * u64::from(plane.stride)
                            + row_bytes;
                        if u64::from(plane.stride) < row_bytes
                            || end > objects[plane.object_index].size
                        {
                            return Err("linear plane exceeds object storage");
                        }
                    }
                }
                bytes
            }
        };
        if size > MAX_ALLOCATION_BYTES {
            return Err("presentation allocation budget exceeded");
        }
        Ok(size)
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

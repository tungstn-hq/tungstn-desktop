use std::fs::File;

use thiserror::Error;

pub(crate) const MAX_DRM_OBJECTS: usize = 4;
pub(crate) const MAX_DRM_PLANES: usize = 4;

/// One owned DMA-BUF object imported by the Linux video backend.
#[derive(Debug)]
pub struct DmaBufObject {
    file: File,
    size: u64,
    modifier: u64,
}

impl DmaBufObject {
    pub fn new(file: File, size: u64, modifier: u64) -> Result<Self, DmaBufFrameError> {
        if size == 0 {
            return Err(DmaBufFrameError::InvalidObjectSize);
        }
        Ok(Self {
            file,
            size,
            modifier,
        })
    }

    pub fn file(&self) -> &File {
        &self.file
    }

    pub const fn size(&self) -> u64 {
        self.size
    }

    pub const fn modifier(&self) -> u64 {
        self.modifier
    }
}

/// Layout of one image plane within a DMA-BUF object.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DmaBufPlane {
    object_index: usize,
    offset: u32,
    pitch: u32,
}

impl DmaBufPlane {
    pub fn new(object_index: usize, offset: u32, pitch: u32) -> Result<Self, DmaBufFrameError> {
        if pitch == 0 {
            return Err(DmaBufFrameError::ZeroPlanePitch);
        }
        Ok(Self {
            object_index,
            offset,
            pitch,
        })
    }

    pub const fn object_index(self) -> usize {
        self.object_index
    }

    pub const fn offset(self) -> u32 {
        self.offset
    }

    pub const fn pitch(self) -> u32 {
        self.pitch
    }
}

/// Owned, validated DRM PRIME frame descriptor suitable for EGL import.
#[derive(Debug)]
pub struct DmaBufFrame {
    objects: Vec<DmaBufObject>,
    planes: Vec<DmaBufPlane>,
    drm_fourcc: u32,
    width: u32,
    height: u32,
}

impl DmaBufFrame {
    pub fn new(
        objects: Vec<DmaBufObject>,
        planes: Vec<DmaBufPlane>,
        drm_fourcc: u32,
        width: u32,
        height: u32,
    ) -> Result<Self, DmaBufFrameError> {
        if objects.is_empty() || objects.len() > MAX_DRM_OBJECTS {
            return Err(DmaBufFrameError::InvalidObjectCount(objects.len()));
        }
        if planes.is_empty() || planes.len() > MAX_DRM_PLANES {
            return Err(DmaBufFrameError::InvalidPlaneCount(planes.len()));
        }
        if width == 0 || height == 0 {
            return Err(DmaBufFrameError::InvalidDimensions { width, height });
        }
        if let Some(plane) = planes
            .iter()
            .find(|plane| plane.object_index >= objects.len())
        {
            return Err(DmaBufFrameError::InvalidPlaneObjectIndex {
                object_index: plane.object_index,
                object_count: objects.len(),
            });
        }

        for (index, plane) in planes.iter().enumerate() {
            let object = &objects[plane.object_index];
            if u64::from(plane.offset) >= object.size {
                return Err(DmaBufFrameError::PlaneOutOfBounds(index));
            }
            // Modifier auxiliary planes are opaque; only linear formats have byte rows.
            if object.modifier == 0 {
                let nv12 = drm_fourcc == u32::from_le_bytes(*b"NV12");
                let rgb = [*b"XR24", *b"AR24", *b"XB24", *b"AB24"]
                    .map(u32::from_le_bytes)
                    .contains(&drm_fourcc);
                let layout = if nv12 && index < 2 {
                    Some(if index == 0 {
                        (u64::from(width), u64::from(height))
                    } else {
                        (
                            u64::from(width.div_ceil(2)) * 2,
                            u64::from(height.div_ceil(2)),
                        )
                    })
                } else if rgb && index == 0 {
                    Some((u64::from(width) * 4, u64::from(height)))
                } else {
                    None
                };
                if let Some((bytes, rows)) = layout {
                    let end = (rows - 1)
                        .checked_mul(u64::from(plane.pitch))
                        .and_then(|size| size.checked_add(u64::from(plane.offset)))
                        .and_then(|size| size.checked_add(bytes));
                    if u64::from(plane.pitch) < bytes || end.is_none_or(|end| end > object.size) {
                        return Err(DmaBufFrameError::PlaneOutOfBounds(index));
                    }
                }
            }
        }
        Ok(Self {
            objects,
            planes,
            drm_fourcc,
            width,
            height,
        })
    }

    pub const fn drm_fourcc(&self) -> u32 {
        self.drm_fourcc
    }

    pub const fn width(&self) -> u32 {
        self.width
    }

    pub const fn height(&self) -> u32 {
        self.height
    }

    pub fn objects(&self) -> &[DmaBufObject] {
        &self.objects
    }

    pub fn planes(&self) -> &[DmaBufPlane] {
        &self.planes
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DmaBufFrameError {
    #[error("DMA-BUF object size must be non-zero")]
    InvalidObjectSize,
    #[error("DMA-BUF plane {0} exceeds its object storage")]
    PlaneOutOfBounds(usize),
    #[error("DMA-BUF frame must contain 1..=4 objects, got {0}")]
    InvalidObjectCount(usize),
    #[error("DMA-BUF frame must contain 1..=4 planes, got {0}")]
    InvalidPlaneCount(usize),
    #[error("DMA-BUF plane pitch must be non-zero")]
    ZeroPlanePitch,
    #[error("DMA-BUF frame dimensions must be non-zero, got {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    #[error("DMA-BUF plane references object {object_index}, but only {object_count} exist")]
    InvalidPlaneObjectIndex {
        object_index: usize,
        object_count: usize,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    const DRM_FORMAT_XRGB8888: u32 = u32::from_le_bytes(*b"XR24");

    #[test]
    fn frame_layout_rejects_planes_outside_the_owned_object_set() {
        let file = File::open("/dev/null").expect("test descriptor");
        let object = DmaBufObject::new(file, 4_096, 0).expect("valid object");
        let plane = DmaBufPlane::new(1, 0, 256).expect("valid plane");

        assert_eq!(
            DmaBufFrame::new(vec![object], vec![plane], DRM_FORMAT_XRGB8888, 64, 64)
                .expect_err("plane must reference an owned object"),
            DmaBufFrameError::InvalidPlaneObjectIndex {
                object_index: 1,
                object_count: 1,
            }
        );
    }

    #[test]
    fn frame_preserves_the_egl_drm_layout() {
        let file = File::open("/dev/null").expect("test descriptor");
        let object = DmaBufObject::new(file, 16_416, 0).expect("valid object");
        let plane = DmaBufPlane::new(0, 32, 256).expect("valid plane");
        let frame = DmaBufFrame::new(vec![object], vec![plane], DRM_FORMAT_XRGB8888, 64, 64)
            .expect("valid frame");

        assert_eq!(frame.drm_fourcc(), DRM_FORMAT_XRGB8888);
        assert_eq!(frame.planes()[0].offset(), 32);
        assert_eq!(frame.planes()[0].pitch(), 256);
    }

    #[test]
    fn frame_preserves_multiple_planes_in_one_dma_buf_object() {
        let modifier = 0x0100_0000_0000_0002;
        let file = File::open("/dev/null").expect("test descriptor");
        let object = DmaBufObject::new(file, 8_192, modifier).expect("valid object");
        let planes = vec![
            DmaBufPlane::new(0, 0, 256).expect("main plane"),
            DmaBufPlane::new(0, 4_096, 64).expect("auxiliary plane"),
        ];
        let frame = DmaBufFrame::new(vec![object], planes, DRM_FORMAT_XRGB8888, 64, 64)
            .expect("valid multi-plane frame");

        assert_eq!(frame.objects().len(), 1);
        assert_eq!(frame.objects()[0].modifier(), modifier);
        assert_eq!(frame.planes().len(), 2);
        assert_eq!(frame.planes()[0].object_index(), 0);
        assert_eq!(frame.planes()[1].object_index(), 0);
        assert_eq!(frame.planes()[1].offset(), 4_096);
        assert_eq!(frame.planes()[1].pitch(), 64);
    }
}

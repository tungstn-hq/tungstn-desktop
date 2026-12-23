use std::fs::File;

use libspa::buffer::{
    ChunkFlags, DataType,
    meta::{MetaHeader, MetaHeaderFlags, MetaVideoDamage},
};
use pipewire as pw;

use crate::{DmaBufFrame, DmaBufObject, DmaBufPlane};

use super::{PipeWireCaptureError, params::NegotiatedFormat};

/// A dequeued PipeWire buffer that is requeued exactly once when this value is dropped.
///
/// `pipewire-rs` implements the actual requeue in `Buffer::drop`. Keeping that buffer private in
/// this wrapper prevents a DMA-BUF descriptor from escaping the process callback independently of
/// the dequeue lease.
pub(super) struct CapturedFrameLease<'stream> {
    buffer: pw::buffer::Buffer<'stream>,
}

pub(super) enum CapturedFrameDisposition {
    Discard,
    Process {
        timestamp_ns: Option<u64>,
        sequence: Option<u64>,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum CapturedFrameDamage {
    /// The producer did not provide damage metadata for this buffer.
    Unavailable,
    /// Damage metadata is present but contains no valid regions.
    Unchanged,
    /// Damage metadata contains at least one valid region.
    Changed,
}

impl<'stream> CapturedFrameLease<'stream> {
    pub(super) fn new(buffer: pw::buffer::Buffer<'stream>) -> Self {
        Self { buffer }
    }

    pub(super) fn buffer_mut(&mut self) -> &mut pw::buffer::Buffer<'stream> {
        &mut self.buffer
    }

    pub(super) fn disposition(&mut self) -> CapturedFrameDisposition {
        let (timestamp_ns, sequence) = if let Some(header) = self.buffer.find_meta::<MetaHeader>() {
            if header
                .flags()
                .intersects(MetaHeaderFlags::CORRUPTED | MetaHeaderFlags::GAP)
            {
                return CapturedFrameDisposition::Discard;
            }
            (u64::try_from(header.pts()).ok(), Some(header.seq()))
        } else {
            (None, None)
        };
        let datas = self.buffer.datas_mut();
        if datas.is_empty()
            || datas.iter().any(|data| {
                let chunk = data.chunk();
                chunk.flags().contains(ChunkFlags::CORRUPTED)
                    || (chunk.stride() <= 0 && chunk.size() == 0)
            })
        {
            return CapturedFrameDisposition::Discard;
        }
        CapturedFrameDisposition::Process {
            timestamp_ns,
            sequence,
        }
    }

    pub(super) fn damage(&mut self) -> CapturedFrameDamage {
        let Some(damage) = self.buffer.find_meta::<MetaVideoDamage>() else {
            return CapturedFrameDamage::Unavailable;
        };
        if damage.iter().next().is_some() {
            CapturedFrameDamage::Changed
        } else {
            CapturedFrameDamage::Unchanged
        }
    }

    pub(super) fn duplicate_packed_dma_buf(
        &mut self,
        negotiated: NegotiatedFormat,
    ) -> Result<DmaBufFrame, PipeWireCaptureError> {
        let modifier = negotiated.modifier.ok_or_else(|| {
            PipeWireCaptureError::detail(
                "DMA-BUF import",
                "PipeWire selected DMA-BUF memory without a negotiated DRM modifier",
            )
        })?;
        let datas = self.buffer.datas_mut();
        let expected_plane_count = usize::try_from(negotiated.plane_count).map_err(|_| {
            PipeWireCaptureError::detail(
                "DMA-BUF import",
                format!(
                    "negotiated DMA-BUF plane count {} does not fit this platform",
                    negotiated.plane_count
                ),
            )
        })?;
        if datas.len() != expected_plane_count {
            return Err(PipeWireCaptureError::detail(
                "DMA-BUF import",
                format!(
                    "negotiated DMA-BUF layout requires {expected_plane_count} planes, got {}",
                    datas.len()
                ),
            ));
        }
        let mut objects = Vec::with_capacity(datas.len());
        let mut object_indices = Vec::with_capacity(datas.len());
        let mut planes = Vec::with_capacity(datas.len());
        for (plane_index, data) in datas.iter_mut().enumerate() {
            if data.type_() != DataType::DmaBuf {
                return Err(PipeWireCaptureError::detail(
                    "DMA-BUF import",
                    format!(
                        "PipeWire plane {plane_index} has unexpected memory type {:?}",
                        data.type_()
                    ),
                ));
            }
            let raw_fd = data.fd();
            if raw_fd < 0 {
                return Err(PipeWireCaptureError::detail(
                    "DMA-BUF import",
                    format!("PipeWire plane {plane_index} has an invalid file descriptor"),
                ));
            }
            let object_index = if let Some((_, object_index)) = object_indices
                .iter()
                .find(|(candidate_fd, _)| *candidate_fd == raw_fd)
            {
                *object_index
            } else {
                let file = raw_fd::duplicate_pipewire_fd(raw_fd)
                    .map(File::from)
                    .map_err(|error| {
                        PipeWireCaptureError::operation("DMA-BUF duplication", error)
                    })?;
                let object_size = file
                    .metadata()
                    .map_err(|error| PipeWireCaptureError::operation("DMA-BUF size query", error))?
                    .len();
                let object = DmaBufObject::new(file, object_size, modifier).map_err(|error| {
                    PipeWireCaptureError::operation("DMA-BUF object validation", error)
                })?;
                let object_index = objects.len();
                objects.push(object);
                object_indices.push((raw_fd, object_index));
                object_index
            };
            let chunk = data.chunk();
            let pitch = u32::try_from(chunk.stride())
                .ok()
                .filter(|pitch| *pitch > 0)
                .ok_or_else(|| {
                    PipeWireCaptureError::detail(
                        "DMA-BUF import",
                        format!(
                            "PipeWire plane {plane_index} returned invalid pitch {}",
                            chunk.stride()
                        ),
                    )
                })?;
            let plane = DmaBufPlane::new(object_index, chunk.offset(), pitch).map_err(|error| {
                PipeWireCaptureError::operation("DMA-BUF plane validation", error)
            })?;
            planes.push(plane);
        }
        DmaBufFrame::new(
            objects,
            planes,
            negotiated.format.drm_fourcc(),
            negotiated.width,
            negotiated.height,
        )
        .map_err(|error| PipeWireCaptureError::operation("DMA-BUF frame validation", error))
    }
}

mod raw_fd {
    #![allow(
        unsafe_code,
        reason = "pipewire-rs exposes spa_data.fd only as RawFd; this adapter borrows it solely while the owning dequeued Buffer lease is live"
    )]

    use std::io;
    use std::os::fd::{BorrowedFd, OwnedFd, RawFd};

    pub(super) fn duplicate_pipewire_fd(raw_fd: RawFd) -> io::Result<OwnedFd> {
        // SAFETY: The caller obtained this descriptor from a live `spa_data` owned by a dequeued
        // PipeWire `Buffer`. `CapturedFrameLease` retains that buffer for the duration of this
        // call, and the borrowed descriptor is used only to create an independently owned dup.
        unsafe { BorrowedFd::borrow_raw(raw_fd) }.try_clone_to_owned()
    }
}

#[cfg(test)]
mod tests {
    use std::os::fd::AsRawFd;

    use super::*;

    #[test]
    fn duplicated_pipewire_fd_has_independent_ownership() {
        let original = File::open("/dev/null").expect("test descriptor");
        let duplicate = raw_fd::duplicate_pipewire_fd(original.as_raw_fd())
            .expect("descriptor duplication should succeed");
        drop(original);

        assert!(duplicate.as_raw_fd() >= 0);
    }
}

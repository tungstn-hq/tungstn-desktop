use std::time::Instant;

use libspa as spa;
use pipewire as pw;
use spa::buffer::{
    ChunkFlags, DataType,
    meta::{MetaHeader, MetaHeaderFlags, MetaVideoCrop, MetaVideoDamage, MetaVideoTransform},
};

use super::{PipeWireCaptureError, params::NegotiatedFormat};

const MAX_DAMAGE_REGIONS: usize = 64;

/// Packed raw formats accepted by the Linux capture path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RawPixelFormat {
    Bgrx,
    Bgra,
    Rgbx,
    Rgba,
}

impl RawPixelFormat {
    pub(super) const ALL: [Self; 4] = [Self::Bgrx, Self::Bgra, Self::Rgbx, Self::Rgba];

    pub(super) const fn bytes_per_pixel(self) -> u32 {
        4
    }

    pub(super) fn from_spa(format: spa::param::video::VideoFormat) -> Option<Self> {
        use spa::param::video::VideoFormat;

        match format {
            VideoFormat::BGRx => Some(Self::Bgrx),
            VideoFormat::BGRA => Some(Self::Bgra),
            VideoFormat::RGBx => Some(Self::Rgbx),
            VideoFormat::RGBA => Some(Self::Rgba),
            _ => None,
        }
    }

    pub(super) const fn to_spa(self) -> spa::param::video::VideoFormat {
        use spa::param::video::VideoFormat;

        match self {
            Self::Bgrx => VideoFormat::BGRx,
            Self::Bgra => VideoFormat::BGRA,
            Self::Rgbx => VideoFormat::RGBx,
            Self::Rgba => VideoFormat::RGBA,
        }
    }

    pub(super) const fn drm_fourcc(self) -> u32 {
        match self {
            Self::Bgrx => u32::from_le_bytes(*b"XR24"),
            Self::Bgra => u32::from_le_bytes(*b"AR24"),
            Self::Rgbx => u32::from_le_bytes(*b"XB24"),
            Self::Rgba => u32::from_le_bytes(*b"AB24"),
        }
    }
}

/// The mapped PipeWire memory type copied into a CPU-owned frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureMemoryType {
    MemoryPointer,
    MemoryFileDescriptor,
    DmaBuf,
}

impl CaptureMemoryType {
    fn from_spa(data_type: DataType) -> Option<Self> {
        match data_type {
            DataType::MemPtr => Some(Self::MemoryPointer),
            DataType::MemFd => Some(Self::MemoryFileDescriptor),
            DataType::DmaBuf => Some(Self::DmaBuf),
            _ => None,
        }
    }
}

/// A valid region in source-frame coordinates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaptureRegion {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl CaptureRegion {
    pub(super) fn from_parts(x: i32, y: i32, width: u32, height: u32) -> Option<Self> {
        (width > 0 && height > 0).then_some(Self {
            x,
            y,
            width,
            height,
        })
    }
}

/// PipeWire's source orientation metadata, retained without rotating the CPU frame.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CaptureTransform {
    #[default]
    None,
    Rotated90,
    Rotated180,
    Rotated270,
    Flipped,
    Flipped90,
    Flipped180,
    Flipped270,
    Unknown(u32),
}

impl CaptureTransform {
    pub(super) fn from_raw(raw: u32) -> Self {
        match raw {
            spa::sys::SPA_META_TRANSFORMATION_None => Self::None,
            spa::sys::SPA_META_TRANSFORMATION_90 => Self::Rotated90,
            spa::sys::SPA_META_TRANSFORMATION_180 => Self::Rotated180,
            spa::sys::SPA_META_TRANSFORMATION_270 => Self::Rotated270,
            spa::sys::SPA_META_TRANSFORMATION_Flipped => Self::Flipped,
            spa::sys::SPA_META_TRANSFORMATION_Flipped90 => Self::Flipped90,
            spa::sys::SPA_META_TRANSFORMATION_Flipped180 => Self::Flipped180,
            spa::sys::SPA_META_TRANSFORMATION_Flipped270 => Self::Flipped270,
            unknown => Self::Unknown(unknown),
        }
    }
}

/// One CPU-owned frame copied from the restricted PipeWire stream.
#[derive(Debug)]
pub struct CpuVideoFrame {
    pub data: Box<[u8]>,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub format: RawPixelFormat,
    pub memory_type: CaptureMemoryType,
    pub presentation_timestamp_ns: Option<i64>,
    pub sequence: Option<u64>,
    pub discontinuity: bool,
    pub crop: Option<CaptureRegion>,
    pub damage: Vec<CaptureRegion>,
    pub transform: CaptureTransform,
    pub received_at: Instant,
}

pub(super) fn copy_cpu_frame(
    buffer: &mut pw::buffer::Buffer<'_>,
    negotiated: NegotiatedFormat,
) -> Result<Option<CpuVideoFrame>, PipeWireCaptureError> {
    let header = buffer.find_meta::<MetaHeader>().map(|header| {
        let flags = header.flags();
        (
            (header.pts() >= 0).then_some(header.pts()),
            Some(header.seq()),
            flags,
        )
    });
    let crop = buffer.find_meta::<MetaVideoCrop>().and_then(|crop| {
        let region = crop.meta_region();
        region.is_valid().then(|| {
            let position = region.position();
            let size = region.size();
            CaptureRegion::from_parts(position.x, position.y, size.width, size.height)
        })?
    });
    let damage = buffer
        .find_meta::<MetaVideoDamage>()
        .map(|damage| {
            damage
                .iter()
                .take(MAX_DAMAGE_REGIONS)
                .filter_map(|region| {
                    let position = region.position();
                    let size = region.size();
                    CaptureRegion::from_parts(position.x, position.y, size.width, size.height)
                })
                .collect()
        })
        .unwrap_or_default();
    let transform = buffer
        .find_meta::<MetaVideoTransform>()
        .map(|meta| CaptureTransform::from_raw(meta.transform().as_raw()))
        .unwrap_or_default();

    let (presentation_timestamp_ns, sequence, header_flags) =
        header.unwrap_or((None, None, MetaHeaderFlags::empty()));
    if header_flags.intersects(MetaHeaderFlags::CORRUPTED | MetaHeaderFlags::GAP) {
        return Ok(None);
    }

    let Some(pipewire_data) = buffer.datas_mut().first_mut() else {
        return Ok(None);
    };
    let data_type = pipewire_data.type_();
    let memory_type = CaptureMemoryType::from_spa(data_type).ok_or_else(|| {
        PipeWireCaptureError::detail(
            "CPU frame mapping",
            format!("unsupported memory type {data_type:?}"),
        )
    })?;
    if memory_type == CaptureMemoryType::DmaBuf {
        return Err(PipeWireCaptureError::detail(
            "CPU frame mapping",
            "DMA-BUF frames must use the hardware import path",
        ));
    }
    let chunk = pipewire_data.chunk();
    if chunk.flags().contains(ChunkFlags::CORRUPTED) {
        return Ok(None);
    }
    let stride = u32::try_from(chunk.stride())
        .ok()
        .filter(|stride| *stride > 0)
        .ok_or_else(|| {
            PipeWireCaptureError::detail(
                "CPU frame mapping",
                format!("invalid stride {}", chunk.stride()),
            )
        })?;
    let minimum_stride = negotiated
        .width
        .checked_mul(negotiated.format.bytes_per_pixel())
        .ok_or(PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    if stride < minimum_stride {
        return Err(PipeWireCaptureError::detail(
            "CPU frame mapping",
            format!("stride {stride} is smaller than required {minimum_stride}"),
        ));
    }
    let frame_size = stride
        .checked_mul(negotiated.height)
        .ok_or(PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    if chunk.size() < frame_size {
        return Err(PipeWireCaptureError::detail(
            "CPU frame mapping",
            format!(
                "chunk size {} is smaller than frame size {frame_size}",
                chunk.size()
            ),
        ));
    }
    let start = chunk.offset() as usize;
    let end = start
        .checked_add(frame_size as usize)
        .ok_or(PipeWireCaptureError::NegotiatedFrameTooLarge)?;
    let mapped = pipewire_data.data().ok_or_else(|| {
        PipeWireCaptureError::detail(
            "CPU frame mapping",
            "PipeWire did not map the negotiated MemPtr/MemFd buffer",
        )
    })?;
    let frame_bytes = mapped.get(start..end).ok_or_else(|| {
        PipeWireCaptureError::detail(
            "CPU frame mapping",
            format!(
                "mapped buffer has {} bytes but frame ends at {end}",
                mapped.len()
            ),
        )
    })?;

    Ok(Some(CpuVideoFrame {
        data: frame_bytes.to_vec().into_boxed_slice(),
        width: negotiated.width,
        height: negotiated.height,
        stride,
        format: negotiated.format,
        memory_type,
        presentation_timestamp_ns,
        sequence,
        discontinuity: header_flags.contains(MetaHeaderFlags::DISCONT),
        crop,
        damage,
        transform,
        received_at: Instant::now(),
    }))
}

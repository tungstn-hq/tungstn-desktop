//! IOSurface upload for software-decoded macOS video frames.

#![allow(
    unsafe_code,
    reason = "CoreVideo CPU mapping is isolated to the software decoder presentation adapter"
)]

use std::{ffi::c_void, ptr, slice};

use livekit::webrtc::{native::yuv_helper, video_frame::BoxVideoFrame};
use objc2_core_foundation::{CFDictionary, CFRetained, CFString, CFType};
use objc2_io_surface::IOSurfaceRef;
use tungstn_media_presentation_protocol::PRESENTATION_MAX_DIMENSION;

const PIXEL_FORMAT_NV12_VIDEO: u32 = u32::from_be_bytes(*b"420v");
const PLANE_COUNT_NV12: usize = 2;
const PLANE_Y: usize = 0;
const PLANE_UV: usize = 1;

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    static kCVPixelBufferIOSurfacePropertiesKey: &'static CFString;

    fn CVPixelBufferCreate(
        allocator: *const c_void,
        width: usize,
        height: usize,
        pixel_format_type: u32,
        pixel_buffer_attributes: *const c_void,
        pixel_buffer_out: *mut *mut c_void,
    ) -> i32;
    fn CVPixelBufferGetBaseAddressOfPlane(
        pixel_buffer: *mut c_void,
        plane_index: usize,
    ) -> *mut c_void;
    fn CVPixelBufferGetBytesPerRowOfPlane(pixel_buffer: *mut c_void, plane_index: usize) -> usize;
    fn CVPixelBufferGetHeightOfPlane(pixel_buffer: *mut c_void, plane_index: usize) -> usize;
    fn CVPixelBufferGetIOSurface(pixel_buffer: *mut c_void) -> *mut IOSurfaceRef;
    fn CVPixelBufferGetPlaneCount(pixel_buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetWidthOfPlane(pixel_buffer: *mut c_void, plane_index: usize) -> usize;
    fn CVPixelBufferLockBaseAddress(pixel_buffer: *mut c_void, lock_flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(pixel_buffer: *mut c_void, unlock_flags: u64) -> i32;
}

/// Owns a CoreVideo pixel buffer so its shareable IOSurface remains alive while it is sent.
pub(super) struct SoftwareNv12Surface {
    _pixel_buffer: CFRetained<CFType>,
    pixel_buffer_pointer: *mut c_void,
    surface: *mut IOSurfaceRef,
}

impl SoftwareNv12Surface {
    pub(super) fn from_frame(frame: &BoxVideoFrame) -> Result<Self, String> {
        let width = usize::try_from(frame.buffer.width())
            .map_err(|_| "decoded frame width is unsupported".to_owned())?;
        let height = usize::try_from(frame.buffer.height())
            .map_err(|_| "decoded frame height is unsupported".to_owned())?;
        validate_dimensions(width, height)?;

        let iosurface_properties = CFDictionary::<CFType, CFType>::empty();
        let iosurface_properties_value: &CFType = (*iosurface_properties).as_ref();
        // SAFETY: CoreVideo exports this immutable CFString for the process lifetime.
        let iosurface_properties_key = unsafe { kCVPixelBufferIOSurfacePropertiesKey };
        let attributes = CFDictionary::<CFString, CFType>::from_slices(
            &[iosurface_properties_key],
            &[iosurface_properties_value],
        );
        let mut pixel_buffer_pointer = ptr::null_mut();
        // SAFETY: The dimensions are validated, attributes stay alive for the call, and
        // the output points to writable storage. A null allocator selects the default.
        let create_result = unsafe {
            CVPixelBufferCreate(
                ptr::null(),
                width,
                height,
                PIXEL_FORMAT_NV12_VIDEO,
                (&*attributes as *const CFDictionary<CFString, CFType>).cast(),
                &raw mut pixel_buffer_pointer,
            )
        };
        if create_result != 0 {
            return Err(format!(
                "NV12 CVPixelBuffer allocation failed with status {create_result}"
            ));
        }
        let pixel_buffer = ptr::NonNull::new(pixel_buffer_pointer.cast::<CFType>())
            .ok_or_else(|| "NV12 CVPixelBuffer allocation returned null".to_owned())?;
        // SAFETY: A successful Create returned a non-null CF object with a +1 reference,
        // which is transferred into this sole owning wrapper.
        let pixel_buffer = unsafe { CFRetained::from_raw(pixel_buffer) };
        // SAFETY: `pixel_buffer` keeps this valid CVPixelBuffer alive through the query.
        let surface = unsafe { CVPixelBufferGetIOSurface(pixel_buffer_pointer) };
        if surface.is_null() {
            return Err("NV12 CVPixelBuffer is not backed by an IOSurface".to_owned());
        }

        let uploaded = Self {
            _pixel_buffer: pixel_buffer,
            pixel_buffer_pointer,
            surface,
        };
        uploaded.write_frame(frame, width, height)?;
        Ok(uploaded)
    }

    pub(super) fn as_surface(&self) -> &IOSurfaceRef {
        // SAFETY: `surface` is owned by `_pixel_buffer`, which outlives the returned borrow.
        unsafe { &*self.surface }
    }

    fn write_frame(
        &self,
        frame: &BoxVideoFrame,
        width: usize,
        height: usize,
    ) -> Result<(), String> {
        // SAFETY: `_pixel_buffer` owns this live buffer, which has not been shared yet.
        // Flags 0 request CPU write access before any plane storage is used.
        let lock_result = unsafe { CVPixelBufferLockBaseAddress(self.pixel_buffer_pointer, 0) };
        if lock_result != 0 {
            return Err(format!(
                "NV12 CVPixelBuffer write lock failed with status {lock_result}"
            ));
        }

        let write_result = self.write_locked_frame(frame, width, height);
        // SAFETY: The matching lock succeeded above. Plane borrows have ended, the
        // buffer is still owned, and the same flags release the write lock once.
        let unlock_result = unsafe { CVPixelBufferUnlockBaseAddress(self.pixel_buffer_pointer, 0) };
        write_result?;
        if unlock_result != 0 {
            return Err(format!(
                "NV12 CVPixelBuffer write unlock failed with status {unlock_result}"
            ));
        }
        Ok(())
    }

    fn write_locked_frame(
        &self,
        frame: &BoxVideoFrame,
        width: usize,
        height: usize,
    ) -> Result<(), String> {
        // SAFETY: `write_frame` holds the owned buffer's CPU write lock for this call.
        let plane_count = unsafe { CVPixelBufferGetPlaneCount(self.pixel_buffer_pointer) };
        if plane_count != PLANE_COUNT_NV12 {
            return Err(format!(
                "NV12 CVPixelBuffer exposed {plane_count} planes instead of {PLANE_COUNT_NV12}"
            ));
        }

        let chroma_width = width.div_ceil(2);
        let chroma_height = height.div_ceil(2);
        let y_plane = self.plane(PLANE_Y, width, height, width)?;
        let uv_plane = self.plane(PLANE_UV, chroma_width, chroma_height, chroma_width * 2)?;
        let y_stride = u32::try_from(y_plane.stride)
            .map_err(|_| "NV12 luma stride is too large".to_owned())?;
        let uv_stride = u32::try_from(uv_plane.stride)
            .map_err(|_| "NV12 chroma stride is too large".to_owned())?;

        // SAFETY: `plane` checked non-null storage and lengths from CoreVideo's layout.
        // The two NV12 planes are disjoint, remain write-locked, and this newly created
        // buffer has no other pixel readers or writers until these borrows end.
        let (destination_y, destination_uv) = unsafe {
            (
                slice::from_raw_parts_mut(y_plane.pointer, y_plane.length),
                slice::from_raw_parts_mut(uv_plane.pointer, uv_plane.length),
            )
        };

        if let Some(source) = frame.buffer.as_nv12() {
            let (source_y, source_uv) = source.data();
            let (source_y_stride, source_uv_stride) = source.strides();
            copy_plane(
                source_y,
                usize::try_from(source_y_stride).map_err(|_| "source luma stride is too large")?,
                destination_y,
                y_plane.stride,
                width,
                height,
            )?;
            copy_plane(
                source_uv,
                usize::try_from(source_uv_stride)
                    .map_err(|_| "source chroma stride is too large")?,
                destination_uv,
                uv_plane.stride,
                chroma_width * 2,
                chroma_height,
            )?;
            return Ok(());
        }

        let converted_i420 = frame
            .buffer
            .as_i420()
            .is_none()
            .then(|| frame.buffer.to_i420());
        let source = frame
            .buffer
            .as_i420()
            .or(converted_i420.as_ref())
            .ok_or_else(|| "decoded frame could not be converted to I420".to_owned())?;
        let (source_y, source_u, source_v) = source.data();
        let (source_y_stride, source_u_stride, source_v_stride) = source.strides();
        yuv_helper::i420_to_nv12(
            source_y,
            source_y_stride,
            source_u,
            source_u_stride,
            source_v,
            source_v_stride,
            destination_y,
            y_stride,
            destination_uv,
            uv_stride,
            i32::try_from(width).map_err(|_| "NV12 width is too large".to_owned())?,
            i32::try_from(height).map_err(|_| "NV12 height is too large".to_owned())?,
        );
        Ok(())
    }

    fn plane(
        &self,
        index: usize,
        required_width: usize,
        required_height: usize,
        required_row_bytes: usize,
    ) -> Result<PixelPlane, String> {
        // SAFETY: Only `write_locked_frame` calls this, with Y/UV indices after checking
        // the plane count. The owned buffer remains write-locked throughout these queries.
        let (width, height, stride, pointer) = unsafe {
            (
                CVPixelBufferGetWidthOfPlane(self.pixel_buffer_pointer, index),
                CVPixelBufferGetHeightOfPlane(self.pixel_buffer_pointer, index),
                CVPixelBufferGetBytesPerRowOfPlane(self.pixel_buffer_pointer, index),
                CVPixelBufferGetBaseAddressOfPlane(self.pixel_buffer_pointer, index).cast::<u8>(),
            )
        };
        if pointer.is_null()
            || width < required_width
            || height < required_height
            || stride < required_row_bytes
        {
            return Err(format!(
                "NV12 CVPixelBuffer plane {index} is smaller than the decoded frame"
            ));
        }
        let length = stride
            .checked_mul(height)
            .ok_or_else(|| format!("NV12 CVPixelBuffer plane {index} size overflowed"))?;
        Ok(PixelPlane {
            pointer,
            stride,
            length,
        })
    }
}

struct PixelPlane {
    pointer: *mut u8,
    stride: usize,
    length: usize,
}

fn validate_dimensions(width: usize, height: usize) -> Result<(), String> {
    if width == 0
        || height == 0
        || width > PRESENTATION_MAX_DIMENSION as usize
        || height > PRESENTATION_MAX_DIMENSION as usize
    {
        return Err("decoded frame dimensions are invalid".to_owned());
    }
    Ok(())
}

fn copy_plane(
    source: &[u8],
    source_stride: usize,
    destination: &mut [u8],
    destination_stride: usize,
    row_bytes: usize,
    rows: usize,
) -> Result<(), String> {
    if source_stride < row_bytes
        || destination_stride < row_bytes
        || source.len() < source_stride.saturating_mul(rows)
        || destination.len() < destination_stride.saturating_mul(rows)
    {
        return Err("NV12 plane storage is smaller than its declared layout".to_owned());
    }
    for row in 0..rows {
        let source_offset = row * source_stride;
        let destination_offset = row * destination_stride;
        destination[destination_offset..destination_offset + row_bytes]
            .copy_from_slice(&source[source_offset..source_offset + row_bytes]);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use livekit::webrtc::video_frame::{BoxVideoBuffer, I420Buffer, VideoFrame, VideoRotation};

    use super::{
        CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRowOfPlane,
        CVPixelBufferLockBaseAddress, CVPixelBufferUnlockBaseAddress, PIXEL_FORMAT_NV12_VIDEO,
        PLANE_COUNT_NV12, PLANE_UV, PLANE_Y, SoftwareNv12Surface,
    };

    const CV_PIXEL_BUFFER_LOCK_READ_ONLY: u64 = 1;

    #[test]
    fn software_i420_frame_is_uploaded_to_nv12_iosurface() {
        let buffer: BoxVideoBuffer = Box::new(I420Buffer::new_black(64, 32));
        let frame = VideoFrame::new(VideoRotation::VideoRotation0, buffer);
        let uploaded = SoftwareNv12Surface::from_frame(&frame).expect("software upload");
        let surface = uploaded.as_surface();

        assert_eq!(surface.width(), 64);
        assert_eq!(surface.height(), 32);
        assert_eq!(surface.pixel_format(), PIXEL_FORMAT_NV12_VIDEO);
        assert_eq!(surface.plane_count(), PLANE_COUNT_NV12);

        // SAFETY: `uploaded` owns the initialized NV12 buffer for this entire read lock.
        let lock_result = unsafe {
            CVPixelBufferLockBaseAddress(
                uploaded.pixel_buffer_pointer,
                CV_PIXEL_BUFFER_LOCK_READ_ONLY,
            )
        };
        assert_eq!(lock_result, 0);
        // SAFETY: Upload validated both nonempty NV12 planes, and the successful read
        // lock keeps their initialized storage accessible while `uploaded` owns it.
        let y = unsafe {
            *CVPixelBufferGetBaseAddressOfPlane(uploaded.pixel_buffer_pointer, PLANE_Y).cast::<u8>()
        };
        // SAFETY: The same read lock covers the validated UV plane's first row; CoreVideo
        // supplies its byte stride and no writer accesses this buffer during the borrow.
        let uv = unsafe {
            std::slice::from_raw_parts(
                CVPixelBufferGetBaseAddressOfPlane(uploaded.pixel_buffer_pointer, PLANE_UV)
                    .cast::<u8>(),
                CVPixelBufferGetBytesPerRowOfPlane(uploaded.pixel_buffer_pointer, PLANE_UV),
            )
        };
        assert_eq!(y, 0);
        assert_eq!(&uv[..2], &[128, 128]);
        // SAFETY: The read-only lock succeeded above, all pixel reads have ended, and
        // the matching flags release that lock while `uploaded` still owns the buffer.
        let unlock_result = unsafe {
            CVPixelBufferUnlockBaseAddress(
                uploaded.pixel_buffer_pointer,
                CV_PIXEL_BUFFER_LOCK_READ_ONLY,
            )
        };
        assert_eq!(unlock_result, 0);
    }
}

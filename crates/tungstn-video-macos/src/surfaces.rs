//! Bounded, application-owned NV12 snapshots. No captured pixels are mapped into Rust/JS.

use crate::{
    MacCaptureError, check_status, encoder::PIXEL_FORMAT, encoder_backend::Encoder,
    metrics::MAX_IN_FLIGHT,
};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_video::*;
use objc2_video_toolbox::VTPixelTransferSession;
use std::ptr::{self, NonNull};
use tungstn_media::VideoResolution;

pub(crate) struct SurfacePool {
    resolution: VideoResolution,
    transfer: CFRetained<VTPixelTransferSession>,
    limit: CFRetained<CFDictionary<CFString, CFType>>,
}

#[allow(
    unsafe_code,
    reason = "bounded CoreVideo pool allocation and native pixel transfers require checked FFI out parameters"
)]
impl SurfacePool {
    /// Negotiate only the public image contract; VT chooses strides/alignment for its encoder.
    pub(crate) fn input_attributes(
        resolution: VideoResolution,
    ) -> CFRetained<CFDictionary<CFString, CFType>> {
        let surface = CFDictionary::<CFString, CFType>::from_slices(&[], &[]);
        // SAFETY: all attributes have Apple's documented CFNumber/CFDictionary value types.
        unsafe {
            CFDictionary::<CFString, CFType>::from_slices(
                &[
                    kCVPixelBufferWidthKey,
                    kCVPixelBufferHeightKey,
                    kCVPixelBufferPixelFormatTypeKey,
                    kCVPixelBufferIOSurfacePropertiesKey,
                ],
                &[
                    &CFNumber::new_i64(i64::from(resolution.width())),
                    &CFNumber::new_i64(i64::from(resolution.height())),
                    &CFNumber::new_i64(i64::from(PIXEL_FORMAT)),
                    surface.as_ref(),
                ],
            )
        }
    }

    pub(crate) fn new(resolution: VideoResolution) -> Result<Self, MacCaptureError> {
        let mut transfer = ptr::null_mut();
        // SAFETY: initialized out slot for one +1 pixel-transfer session.
        check_status("pixel transfer session", unsafe {
            VTPixelTransferSession::create(None, NonNull::from(&mut transfer))
        })?;
        let transfer = NonNull::new(transfer).ok_or(MacCaptureError::EncoderUnavailable)?;
        // SAFETY: successful Create transferred one retain to this owner.
        let transfer = unsafe { CFRetained::from_raw(transfer) };
        // SAFETY: documented numeric allocation threshold; every allocation uses this dictionary.
        let limit = unsafe {
            CFDictionary::<CFString, CFType>::from_slices(
                &[kCVPixelBufferPoolAllocationThresholdKey],
                // Three VT inputs, one retained recovery image, one next snapshot.
                &[&CFNumber::new_i64((MAX_IN_FLIGHT + 2) as i64)],
            )
        };
        Ok(Self {
            resolution,
            transfer,
            limit,
        })
    }

    pub(crate) fn allocate(
        &self,
        encoder: &Encoder,
    ) -> Result<Option<CFRetained<CVPixelBuffer>>, MacCaptureError> {
        // Session property changes may replace the ideal pool. Never cache an obsolete generic
        // pool or impose our own stride. The returned retain survives this bounded allocation.
        let pool = encoder.pixel_buffer_pool()?;
        let mut buffer = ptr::null_mut();
        // SAFETY: pool is alive, threshold is typed, and out slot receives one owned buffer.
        let status = unsafe {
            CVPixelBufferPool::create_pixel_buffer_with_aux_attributes(
                None,
                &pool,
                Some(self.limit.as_opaque()),
                NonNull::from(&mut buffer),
            )
        };
        if status == kCVReturnWouldExceedAllocationThreshold {
            return Ok(None);
        }
        check_status("pixel buffer allocation", status)?;
        let buffer = NonNull::new(buffer).ok_or(MacCaptureError::EncoderUnavailable)?;
        // SAFETY: successful allocation transfers a +1 retain.
        let buffer = unsafe { CFRetained::from_raw(buffer) };
        if CVPixelBufferGetIOSurface(Some(&buffer)).is_none()
            || CVPixelBufferGetPixelFormatType(&buffer) != PIXEL_FORMAT
            || CVPixelBufferGetWidth(&buffer) != self.resolution.width() as usize
            || CVPixelBufferGetHeight(&buffer) != self.resolution.height() as usize
        {
            return Err(MacCaptureError::EncoderUnavailable);
        }
        Ok(Some(buffer))
    }

    pub(crate) fn snapshot(
        &self,
        encoder: &Encoder,
        source: &CVPixelBuffer,
    ) -> Result<Option<CFRetained<CVPixelBuffer>>, MacCaptureError> {
        let Some(destination) = self.allocate(encoder)? else {
            return Ok(None);
        };
        // Both source and destination use the same fixed NV12/range/SDR color contract. Clear
        // pooled metadata and preserve the source's propagatable color/aperture attachments.
        destination.remove_all_attachments();
        source.propagate_attachments(&destination);
        // SAFETY: both pixel buffers are retained across this synchronous native transfer; destination
        // is exclusively owned and not yet submitted to VT. Attachments/color metadata are propagated.
        check_status("native pixel transfer", unsafe {
            self.transfer.transfer_image(source, &destination)
        })?;
        Ok(Some(destination))
    }
}

#[allow(
    unsafe_code,
    reason = "invalidate the exclusively owned native transfer session before releasing its CF retain"
)]
impl Drop for SurfacePool {
    fn drop(&mut self) {
        // SAFETY: this owner is no longer borrowed and synchronous transfers have returned.
        unsafe { self.transfer.invalidate() };
    }
}

/// Only synthetic capability probes map pixels. Never call this with a captured source buffer.
#[allow(
    unsafe_code,
    reason = "initialize a fresh probe-only NV12 buffer with checked planes and balanced CPU map/unmap"
)]
pub(crate) fn fill_probe(buffer: &CVPixelBuffer) -> Result<(), MacCaptureError> {
    // SAFETY: caller supplies an unshared newly allocated probe buffer; empty flags grant write access.
    check_status("probe pixel lock", unsafe {
        CVPixelBufferLockBaseAddress(buffer, CVPixelBufferLockFlags(0))
    })?;
    let result = (|| {
        for plane in 0..CVPixelBufferGetPlaneCount(buffer) {
            let height = CVPixelBufferGetHeightOfPlane(buffer, plane);
            let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane);
            let length = height
                .checked_mul(stride)
                .filter(|length| *length <= 64 * 1024 * 1024)
                .ok_or(MacCaptureError::InvalidConfiguration)?;
            let address = CVPixelBufferGetBaseAddressOfPlane(buffer, plane);
            if address.is_null() {
                return Err(MacCaptureError::InvalidConfiguration);
            }
            // SAFETY: CoreVideo exposes height rows of stride bytes under the write lock, and the
            // checked allocation is exclusively probe-owned. Chroma is neutral; luma is mid-gray.
            unsafe {
                ptr::write_bytes(
                    address.cast::<u8>(),
                    if plane == 0 { 96 } else { 128 },
                    length,
                )
            };
        }
        Ok(())
    })();
    // SAFETY: balances the successful write lock even when plane validation fails.
    let unlock = unsafe { CVPixelBufferUnlockBaseAddress(buffer, CVPixelBufferLockFlags(0)) };
    result?;
    check_status("probe pixel unlock", unlock)
}

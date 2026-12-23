//! Exact macOS IOSurface preparation for Electron SharedTexture import.

#![allow(
    unsafe_code,
    reason = "CoreVideo and VideoToolbox ownership is isolated in this platform adapter"
)]

use std::{
    collections::VecDeque,
    ffi::c_void,
    fmt, ptr,
    time::{Duration, Instant},
};

use livekit::webrtc::video_frame::BoxVideoFrame;
use objc2::rc::autoreleasepool;
use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_io_surface::IOSurfaceRef;
use tungstn_media_presentation_protocol::{
    PRESENTATION_MAX_DIMENSION, PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC,
    PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
    PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC, PresentationPixelFormat,
    PresentationPreparationPath, format_pixel_format_fourcc,
};

use super::remote_video_software_surface::SoftwareNv12Surface;

const MAX_RETAINED_NORMALIZED_SURFACES: usize = 3;
const PIXEL_BUFFER_POOL_ALLOCATION_THRESHOLD: i32 = 4;
const CV_RETURN_WOULD_EXCEED_ALLOCATION_THRESHOLD: i32 = -6689;

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    static kCVPixelBufferHeightKey: &'static CFString;
    static kCVPixelBufferIOSurfacePropertiesKey: &'static CFString;
    static kCVPixelBufferMetalCompatibilityKey: &'static CFString;
    static kCVPixelBufferPixelFormatTypeKey: &'static CFString;
    static kCVPixelBufferPoolAllocationThresholdKey: &'static CFString;
    static kCVPixelBufferPoolMinimumBufferCountKey: &'static CFString;
    static kCVPixelBufferWidthKey: &'static CFString;

    fn CVPixelBufferGetHeight(pixel_buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetIOSurface(pixel_buffer: *mut c_void) -> *mut IOSurfaceRef;
    fn CVPixelBufferGetPixelFormatType(pixel_buffer: *mut c_void) -> u32;
    fn CVPixelBufferGetWidth(pixel_buffer: *mut c_void) -> usize;
    fn CVPixelBufferPoolCreate(
        allocator: *const c_void,
        pool_attributes: *const c_void,
        pixel_buffer_attributes: *const c_void,
        pool_out: *mut *mut c_void,
    ) -> i32;
    fn CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(
        allocator: *const c_void,
        pool: *mut c_void,
        auxiliary_attributes: *const c_void,
        pixel_buffer_out: *mut *mut c_void,
    ) -> i32;
}

#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    fn VTPixelTransferSessionCreate(allocator: *const c_void, session_out: *mut *mut c_void)
    -> i32;
    fn VTPixelTransferSessionInvalidate(session: *mut c_void);
    fn VTPixelTransferSessionTransferImage(
        session: *mut c_void,
        source: *mut c_void,
        destination: *mut c_void,
    ) -> i32;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NativeSurfaceAction {
    Direct(PresentationPixelFormat),
    NormalizeFullRangeNv12,
}

fn classify_native_surface(
    pixel_buffer_format: u32,
    iosurface_format: u32,
) -> Result<NativeSurfaceAction, SurfacePreparationError> {
    if pixel_buffer_format != iosurface_format {
        return Err(SurfacePreparationError::SourceSurfaceFormatMismatch {
            pixel_buffer_format,
            iosurface_format,
        });
    }
    match pixel_buffer_format {
        PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC => {
            Ok(NativeSurfaceAction::Direct(PresentationPixelFormat::Bgra))
        }
        PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC => {
            Ok(NativeSurfaceAction::Direct(PresentationPixelFormat::Nv12))
        }
        PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC => {
            Ok(NativeSurfaceAction::NormalizeFullRangeNv12)
        }
        value => Err(SurfacePreparationError::UnsupportedNativeFormat(value)),
    }
}

pub(super) struct MacPresentationSurfacePreparer {
    last_transition: Option<SurfaceTransition>,
    pool: Option<PixelBufferPool>,
    retained_normalized: VecDeque<NormalizedNv12Surface>,
    transfer_session: Option<PixelTransferSession>,
}

impl MacPresentationSurfacePreparer {
    pub(super) fn new() -> Self {
        Self {
            last_transition: None,
            pool: None,
            retained_normalized: VecDeque::with_capacity(MAX_RETAINED_NORMALIZED_SURFACES),
            transfer_session: None,
        }
    }

    pub(super) fn prepare<'frame>(
        &mut self,
        track_sid: &str,
        frame: &'frame BoxVideoFrame,
    ) -> Result<PreparedPresentationSurface<'frame>, SurfacePreparationError> {
        // The SDK's native-buffer getter returns an autoreleased Objective-C
        // wrapper even though its CVPixelBuffer pointer is borrowed. This runs
        // on a Rust thread without an AppKit run loop, so drain those temporary
        // references for every frame, including preparation failures. Returned
        // surfaces remain owned by `frame` or by their explicit CF owners.
        autoreleasepool(|_| self.prepare_surface(track_sid, frame))
    }

    fn prepare_surface<'frame>(
        &mut self,
        track_sid: &str,
        frame: &'frame BoxVideoFrame,
    ) -> Result<PreparedPresentationSurface<'frame>, SurfacePreparationError> {
        let width = checked_dimension(frame.buffer.width())?;
        let height = checked_dimension(frame.buffer.height())?;

        let prepared = if let Some(native) = frame.buffer.as_native() {
            let pixel_buffer = native.get_cv_pixel_buffer();
            if pixel_buffer.is_null() {
                return Err(SurfacePreparationError::MissingNativePixelBuffer);
            }
            validate_pixel_buffer_dimensions(pixel_buffer, width, height)?;
            // SAFETY: The SDK returned a non-null CVPixelBuffer borrowed from `frame`,
            // whose lifetime covers both metadata queries and the prepared surface.
            let (source_pixel_format, source_surface) = unsafe {
                (
                    CVPixelBufferGetPixelFormatType(pixel_buffer),
                    CVPixelBufferGetIOSurface(pixel_buffer),
                )
            };
            if source_surface.is_null() {
                return Err(SurfacePreparationError::MissingNativeIosurface);
            }
            // SAFETY: The surface is non-null and owned by the frame's CVPixelBuffer.
            // The returned PreparedPresentationSurface is bounded by that frame borrow.
            let source_surface = unsafe { &*source_surface };
            let source_surface_format = source_surface.pixel_format();
            let action = classify_native_surface(source_pixel_format, source_surface_format)?;
            match action {
                NativeSurfaceAction::Direct(pixel_format) => PreparedPresentationSurface::new(
                    PreparedBacking::Borrowed(source_surface),
                    source_pixel_format,
                    pixel_format,
                    PresentationPreparationPath::Direct,
                    Duration::ZERO,
                    width,
                    height,
                )?,
                NativeSurfaceAction::NormalizeFullRangeNv12 => {
                    let (normalized, transfer_duration) =
                        self.normalize_full_range_nv12(pixel_buffer, width, height)?;
                    PreparedPresentationSurface::new(
                        PreparedBacking::Normalized(normalized),
                        source_pixel_format,
                        PresentationPixelFormat::Nv12,
                        PresentationPreparationPath::NativePixelTransfer,
                        transfer_duration,
                        width,
                        height,
                    )?
                }
            }
        } else {
            let started_at = Instant::now();
            let surface = SoftwareNv12Surface::from_frame(frame)
                .map_err(SurfacePreparationError::SoftwareUpload)?;
            PreparedPresentationSurface::new(
                PreparedBacking::Software(surface),
                0,
                PresentationPixelFormat::Nv12,
                PresentationPreparationPath::CpuUpload,
                started_at.elapsed(),
                width,
                height,
            )?
        };

        self.report_transition(track_sid, frame, &prepared);
        Ok(prepared)
    }

    pub(super) fn retain_after_send(&mut self, prepared: PreparedPresentationSurface<'_>) {
        let Some(normalized) = prepared.into_normalized() else {
            return;
        };
        self.retained_normalized.push_back(normalized);
        while self.retained_normalized.len() > MAX_RETAINED_NORMALIZED_SURFACES {
            self.retained_normalized.pop_front();
        }
    }

    fn normalize_full_range_nv12(
        &mut self,
        source: *mut c_void,
        width: usize,
        height: usize,
    ) -> Result<(NormalizedNv12Surface, Duration), SurfacePreparationError> {
        let pool_matches = self
            .pool
            .as_ref()
            .is_some_and(|pool| pool.width == width && pool.height == height);
        if !pool_matches {
            self.retained_normalized.clear();
            self.pool = Some(PixelBufferPool::new(width, height)?);
        }
        if self.transfer_session.is_none() {
            self.transfer_session = Some(PixelTransferSession::new()?);
        }

        let destination = self
            .pool
            .as_ref()
            .expect("pixel-buffer pool was initialized")
            .allocate()?;
        let started_at = Instant::now();
        let status = self
            .transfer_session
            .as_ref()
            .expect("pixel-transfer session was initialized")
            .transfer(source, destination.pixel_buffer_pointer);
        let transfer_duration = started_at.elapsed();
        if status != 0 {
            self.transfer_session = PixelTransferSession::new().ok();
            return Err(SurfacePreparationError::PixelTransfer(status));
        }
        Ok((destination, transfer_duration))
    }

    fn report_transition(
        &mut self,
        track_sid: &str,
        frame: &BoxVideoFrame,
        prepared: &PreparedPresentationSurface<'_>,
    ) {
        let transition = SurfaceTransition {
            source_pixel_format: prepared.source_pixel_format,
            surface_pixel_format: prepared.surface().pixel_format(),
            path: prepared.preparation_path,
            width: prepared.width,
            height: prepared.height,
        };
        if self.last_transition == Some(transition) {
            return;
        }
        self.last_transition = Some(transition);
        tracing::info!(
            track_sid,
            width = transition.width,
            height = transition.height,
            buffer_type = ?frame.buffer.buffer_type(),
            source_pixel_format = %format_pixel_format_fourcc(transition.source_pixel_format),
            transmitted_surface_format = %format_pixel_format_fourcc(transition.surface_pixel_format),
            preparation_path = ?transition.path,
            "native macOS presentation surface path changed"
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SurfaceTransition {
    source_pixel_format: u32,
    surface_pixel_format: u32,
    path: PresentationPreparationPath,
    width: usize,
    height: usize,
}

enum PreparedBacking<'frame> {
    Borrowed(&'frame IOSurfaceRef),
    Normalized(NormalizedNv12Surface),
    Software(SoftwareNv12Surface),
}

impl PreparedBacking<'_> {
    fn surface(&self) -> &IOSurfaceRef {
        match self {
            Self::Borrowed(surface) => surface,
            Self::Normalized(surface) => surface.as_surface(),
            Self::Software(surface) => surface.as_surface(),
        }
    }
}

pub(super) struct PreparedPresentationSurface<'frame> {
    backing: PreparedBacking<'frame>,
    height: usize,
    pixel_format: PresentationPixelFormat,
    preparation_duration: Duration,
    preparation_path: PresentationPreparationPath,
    source_pixel_format: u32,
    width: usize,
}

impl<'frame> PreparedPresentationSurface<'frame> {
    fn new(
        backing: PreparedBacking<'frame>,
        source_pixel_format: u32,
        pixel_format: PresentationPixelFormat,
        preparation_path: PresentationPreparationPath,
        preparation_duration: Duration,
        width: usize,
        height: usize,
    ) -> Result<Self, SurfacePreparationError> {
        let surface = backing.surface();
        let actual_format = surface.pixel_format();
        let expected_format = pixel_format.surface_fourcc();
        if actual_format != expected_format {
            return Err(SurfacePreparationError::PreparedSurfaceFormatMismatch {
                actual: actual_format,
                expected: expected_format,
            });
        }
        if surface.width() != width || surface.height() != height {
            return Err(SurfacePreparationError::PreparedSurfaceDimensions {
                actual_width: surface.width(),
                actual_height: surface.height(),
                expected_width: width,
                expected_height: height,
            });
        }
        Ok(Self {
            backing,
            height,
            pixel_format,
            preparation_duration,
            preparation_path,
            source_pixel_format,
            width,
        })
    }

    pub(super) fn surface(&self) -> &IOSurfaceRef {
        self.backing.surface()
    }

    pub(super) fn pixel_format(&self) -> PresentationPixelFormat {
        self.pixel_format
    }

    pub(super) fn source_pixel_format(&self) -> u32 {
        self.source_pixel_format
    }

    pub(super) fn preparation_path(&self) -> PresentationPreparationPath {
        self.preparation_path
    }

    pub(super) fn preparation_duration(&self) -> Duration {
        self.preparation_duration
    }

    fn into_normalized(self) -> Option<NormalizedNv12Surface> {
        match self.backing {
            PreparedBacking::Normalized(surface) => Some(surface),
            PreparedBacking::Borrowed(_) | PreparedBacking::Software(_) => None,
        }
    }
}

struct PixelBufferPool {
    _allocation_attributes: CFRetained<CFDictionary<CFString, CFType>>,
    _pool: CFRetained<CFType>,
    height: usize,
    pool_pointer: *mut c_void,
    width: usize,
}

impl PixelBufferPool {
    fn new(width: usize, height: usize) -> Result<Self, SurfacePreparationError> {
        let width_number = CFNumber::new_i64(width as i64);
        let height_number = CFNumber::new_i64(height as i64);
        let pixel_format_number =
            CFNumber::new_i64(i64::from(PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC));
        let iosurface_properties = CFDictionary::<CFType, CFType>::empty();
        let width_value: &CFType = (*width_number).as_ref();
        let height_value: &CFType = (*height_number).as_ref();
        let pixel_format_value: &CFType = (*pixel_format_number).as_ref();
        let iosurface_properties_value: &CFType = (*iosurface_properties).as_ref();
        let metal_compatible_value: &CFType = CFBoolean::new(true).as_ref();
        // SAFETY: CoreVideo exports these immutable CFStrings for the process lifetime.
        let pixel_buffer_keys = unsafe {
            [
                kCVPixelBufferPixelFormatTypeKey,
                kCVPixelBufferWidthKey,
                kCVPixelBufferHeightKey,
                kCVPixelBufferIOSurfacePropertiesKey,
                kCVPixelBufferMetalCompatibilityKey,
            ]
        };
        let pixel_buffer_attributes = CFDictionary::<CFString, CFType>::from_slices(
            &pixel_buffer_keys,
            &[
                pixel_format_value,
                width_value,
                height_value,
                iosurface_properties_value,
                metal_compatible_value,
            ],
        );

        let minimum_buffer_count = CFNumber::new_i32(PIXEL_BUFFER_POOL_ALLOCATION_THRESHOLD);
        let minimum_buffer_count_value: &CFType = (*minimum_buffer_count).as_ref();
        // SAFETY: CoreVideo exports this immutable CFString for the process lifetime.
        let minimum_buffer_count_key = unsafe { kCVPixelBufferPoolMinimumBufferCountKey };
        let pool_attributes = CFDictionary::<CFString, CFType>::from_slices(
            &[minimum_buffer_count_key],
            &[minimum_buffer_count_value],
        );
        let mut pool_pointer = ptr::null_mut();
        // SAFETY: Both attribute dictionaries remain alive for the synchronous call,
        // and `pool_pointer` is writable output storage. Null selects the default allocator.
        let status = unsafe {
            CVPixelBufferPoolCreate(
                ptr::null(),
                (&*pool_attributes as *const CFDictionary<CFString, CFType>).cast(),
                (&*pixel_buffer_attributes as *const CFDictionary<CFString, CFType>).cast(),
                &raw mut pool_pointer,
            )
        };
        if status != 0 {
            return Err(SurfacePreparationError::PoolCreation(status));
        }
        let pool = retain_created_cf(pool_pointer, "pixel-buffer pool")?;

        let allocation_threshold = CFNumber::new_i32(PIXEL_BUFFER_POOL_ALLOCATION_THRESHOLD);
        let allocation_threshold_value: &CFType = (*allocation_threshold).as_ref();
        // SAFETY: CoreVideo exports this immutable CFString for the process lifetime.
        let allocation_threshold_key = unsafe { kCVPixelBufferPoolAllocationThresholdKey };
        let allocation_attributes = CFDictionary::<CFString, CFType>::from_slices(
            &[allocation_threshold_key],
            &[allocation_threshold_value],
        );
        Ok(Self {
            _allocation_attributes: allocation_attributes,
            _pool: pool,
            height,
            pool_pointer,
            width,
        })
    }

    fn allocate(&self) -> Result<NormalizedNv12Surface, SurfacePreparationError> {
        let mut pixel_buffer_pointer = ptr::null_mut();
        // SAFETY: `self` retains the valid pool and auxiliary dictionary for the call;
        // the output slot is writable and a null allocator selects the default.
        let status = unsafe {
            CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(
                ptr::null(),
                self.pool_pointer,
                (&*self._allocation_attributes as *const CFDictionary<CFString, CFType>).cast(),
                &raw mut pixel_buffer_pointer,
            )
        };
        if status == CV_RETURN_WOULD_EXCEED_ALLOCATION_THRESHOLD {
            return Err(SurfacePreparationError::PoolExhausted);
        }
        if status != 0 {
            return Err(SurfacePreparationError::PoolAllocation(status));
        }
        NormalizedNv12Surface::from_created_pixel_buffer(
            pixel_buffer_pointer,
            self.width,
            self.height,
        )
    }
}

struct NormalizedNv12Surface {
    _pixel_buffer: CFRetained<CFType>,
    pixel_buffer_pointer: *mut c_void,
    surface: *mut IOSurfaceRef,
}

impl NormalizedNv12Surface {
    fn from_created_pixel_buffer(
        pixel_buffer_pointer: *mut c_void,
        width: usize,
        height: usize,
    ) -> Result<Self, SurfacePreparationError> {
        let pixel_buffer = retain_created_cf(pixel_buffer_pointer, "pooled pixel buffer")?;
        validate_pixel_buffer_dimensions(pixel_buffer_pointer, width, height)?;
        // SAFETY: `pixel_buffer` owns the non-null CVPixelBuffer created by the pool.
        let format = unsafe { CVPixelBufferGetPixelFormatType(pixel_buffer_pointer) };
        if format != PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC {
            return Err(SurfacePreparationError::PreparedSurfaceFormatMismatch {
                actual: format,
                expected: PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            });
        }
        // SAFETY: The retained pixel buffer is live and owns the queried IOSurface.
        let surface = unsafe { CVPixelBufferGetIOSurface(pixel_buffer_pointer) };
        if surface.is_null() {
            return Err(SurfacePreparationError::MissingPreparedIosurface);
        }
        Ok(Self {
            _pixel_buffer: pixel_buffer,
            pixel_buffer_pointer,
            surface,
        })
    }

    fn as_surface(&self) -> &IOSurfaceRef {
        // SAFETY: Construction checked `surface` is non-null, and `_pixel_buffer`
        // keeps its IOSurface alive for the entire borrow of `self`.
        unsafe { &*self.surface }
    }
}

struct PixelTransferSession {
    _session: CFRetained<CFType>,
    session_pointer: *mut c_void,
}

impl PixelTransferSession {
    fn new() -> Result<Self, SurfacePreparationError> {
        let mut session_pointer = ptr::null_mut();
        // SAFETY: The output slot is writable for this synchronous call, and null
        // selects the default allocator.
        let status = unsafe { VTPixelTransferSessionCreate(ptr::null(), &raw mut session_pointer) };
        if status != 0 {
            return Err(SurfacePreparationError::PixelTransferSession(status));
        }
        Ok(Self {
            _session: retain_created_cf(session_pointer, "pixel-transfer session")?,
            session_pointer,
        })
    }

    fn transfer(&self, source: *mut c_void, destination: *mut c_void) -> i32 {
        // SAFETY: `_session` retains a valid session. The preparer (or test fixture)
        // keeps both CVPixelBuffers alive and the destination unshared until this
        // synchronous transfer completes; no CPU plane borrows are active.
        unsafe { VTPixelTransferSessionTransferImage(self.session_pointer, source, destination) }
    }
}

impl Drop for PixelTransferSession {
    fn drop(&mut self) {
        // SAFETY: `_session` still owns the valid session during Drop; no transfer can
        // overlap this exclusive borrow. Its CF reference is released after invalidation.
        unsafe { VTPixelTransferSessionInvalidate(self.session_pointer) };
    }
}

fn retain_created_cf(
    pointer: *mut c_void,
    object_name: &'static str,
) -> Result<CFRetained<CFType>, SurfacePreparationError> {
    let pointer = ptr::NonNull::new(pointer.cast::<CFType>())
        .ok_or(SurfacePreparationError::NullCreatedObject(object_name))?;
    // SAFETY: All callers pass a successful CoreVideo/VideoToolbox Create result with
    // a +1 CF reference. After the null check, this wrapper takes that reference once.
    Ok(unsafe { CFRetained::from_raw(pointer) })
}

fn checked_dimension(value: u32) -> Result<usize, SurfacePreparationError> {
    let value = usize::try_from(value).map_err(|_| SurfacePreparationError::InvalidDimensions)?;
    if value == 0 || value > PRESENTATION_MAX_DIMENSION as usize {
        return Err(SurfacePreparationError::InvalidDimensions);
    }
    Ok(value)
}

fn validate_pixel_buffer_dimensions(
    pixel_buffer: *mut c_void,
    expected_width: usize,
    expected_height: usize,
) -> Result<(), SurfacePreparationError> {
    // SAFETY: Callers pass either a non-null SDK buffer kept alive by its frame or
    // a newly created buffer held by CFRetained, both live throughout these queries.
    let (actual_width, actual_height) = unsafe {
        (
            CVPixelBufferGetWidth(pixel_buffer),
            CVPixelBufferGetHeight(pixel_buffer),
        )
    };
    if actual_width != expected_width || actual_height != expected_height {
        return Err(SurfacePreparationError::PixelBufferDimensions {
            actual_width,
            actual_height,
            expected_width,
            expected_height,
        });
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SurfacePreparationErrorKind {
    FormatRejection,
    PoolExhaustion,
    TransferFailure,
    Other,
}

#[derive(Debug)]
pub(super) enum SurfacePreparationError {
    InvalidDimensions,
    MissingNativeIosurface,
    MissingNativePixelBuffer,
    MissingPreparedIosurface,
    NullCreatedObject(&'static str),
    PixelBufferDimensions {
        actual_width: usize,
        actual_height: usize,
        expected_width: usize,
        expected_height: usize,
    },
    PixelTransfer(i32),
    PixelTransferSession(i32),
    PoolAllocation(i32),
    PoolCreation(i32),
    PoolExhausted,
    PreparedSurfaceDimensions {
        actual_width: usize,
        actual_height: usize,
        expected_width: usize,
        expected_height: usize,
    },
    PreparedSurfaceFormatMismatch {
        actual: u32,
        expected: u32,
    },
    SoftwareUpload(String),
    SourceSurfaceFormatMismatch {
        pixel_buffer_format: u32,
        iosurface_format: u32,
    },
    UnsupportedNativeFormat(u32),
}

impl SurfacePreparationError {
    pub(super) fn kind(&self) -> SurfacePreparationErrorKind {
        match self {
            Self::PoolExhausted => SurfacePreparationErrorKind::PoolExhaustion,
            Self::PixelTransfer(_) | Self::PixelTransferSession(_) => {
                SurfacePreparationErrorKind::TransferFailure
            }
            Self::MissingNativeIosurface
            | Self::MissingNativePixelBuffer
            | Self::MissingPreparedIosurface
            | Self::PixelBufferDimensions { .. }
            | Self::PreparedSurfaceDimensions { .. }
            | Self::PreparedSurfaceFormatMismatch { .. }
            | Self::SourceSurfaceFormatMismatch { .. }
            | Self::UnsupportedNativeFormat(_) => SurfacePreparationErrorKind::FormatRejection,
            Self::InvalidDimensions
            | Self::NullCreatedObject(_)
            | Self::PoolAllocation(_)
            | Self::PoolCreation(_)
            | Self::SoftwareUpload(_) => SurfacePreparationErrorKind::Other,
        }
    }
}

impl fmt::Display for SurfacePreparationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidDimensions => formatter.write_str("decoded frame dimensions are invalid"),
            Self::MissingNativeIosurface => {
                formatter.write_str("native CVPixelBuffer has no IOSurface")
            }
            Self::MissingNativePixelBuffer => {
                formatter.write_str("native video frame has no CVPixelBuffer")
            }
            Self::MissingPreparedIosurface => {
                formatter.write_str("prepared CVPixelBuffer has no IOSurface")
            }
            Self::NullCreatedObject(name) => write!(formatter, "{name} creation returned null"),
            Self::PixelBufferDimensions {
                actual_width,
                actual_height,
                expected_width,
                expected_height,
            } => write!(
                formatter,
                "CVPixelBuffer dimensions {actual_width}x{actual_height} do not match frame {expected_width}x{expected_height}"
            ),
            Self::PixelTransfer(status) => {
                write!(
                    formatter,
                    "VideoToolbox pixel transfer failed with status {status}"
                )
            }
            Self::PixelTransferSession(status) => write!(
                formatter,
                "VideoToolbox pixel-transfer session creation failed with status {status}"
            ),
            Self::PoolAllocation(status) => {
                write!(
                    formatter,
                    "pixel-buffer pool allocation failed with status {status}"
                )
            }
            Self::PoolCreation(status) => {
                write!(
                    formatter,
                    "pixel-buffer pool creation failed with status {status}"
                )
            }
            Self::PoolExhausted => {
                formatter.write_str("pixel-buffer pool allocation threshold reached")
            }
            Self::PreparedSurfaceDimensions {
                actual_width,
                actual_height,
                expected_width,
                expected_height,
            } => write!(
                formatter,
                "prepared IOSurface dimensions {actual_width}x{actual_height} do not match frame {expected_width}x{expected_height}"
            ),
            Self::PreparedSurfaceFormatMismatch { actual, expected } => write!(
                formatter,
                "prepared IOSurface format {} does not match required {}",
                format_pixel_format_fourcc(*actual),
                format_pixel_format_fourcc(*expected)
            ),
            Self::SoftwareUpload(error) => formatter.write_str(error),
            Self::SourceSurfaceFormatMismatch {
                pixel_buffer_format,
                iosurface_format,
            } => write!(
                formatter,
                "CVPixelBuffer format {} does not match its IOSurface format {}",
                format_pixel_format_fourcc(*pixel_buffer_format),
                format_pixel_format_fourcc(*iosurface_format)
            ),
            Self::UnsupportedNativeFormat(format) => write!(
                formatter,
                "unsupported native CVPixelBuffer format {}",
                format_pixel_format_fourcc(*format)
            ),
        }
    }
}

impl std::error::Error for SurfacePreparationError {}

#[cfg(test)]
mod tests {
    use std::{ffi::c_void, ptr, slice};

    use livekit::webrtc::video_frame::{BoxVideoFrame, VideoRotation, native::NativeBuffer};
    use objc2::rc::autoreleasepool;
    use objc2_core_foundation::{CFDictionary, CFRetained, CFString, CFType};
    use objc2_io_surface::IOSurfaceRef;

    use super::{
        MacPresentationSurfacePreparer, NativeSurfaceAction, NormalizedNv12Surface,
        PixelBufferPool, PixelTransferSession, SurfacePreparationError, classify_native_surface,
        retain_created_cf,
    };
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC, PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
        PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC, PresentationPixelFormat,
        PresentationPreparationPath,
    };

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
        fn CVPixelBufferGetBytesPerRowOfPlane(
            pixel_buffer: *mut c_void,
            plane_index: usize,
        ) -> usize;
        fn CVPixelBufferGetHeightOfPlane(pixel_buffer: *mut c_void, plane_index: usize) -> usize;
        fn CVPixelBufferGetIOSurface(pixel_buffer: *mut c_void) -> *mut IOSurfaceRef;
        fn CVPixelBufferGetPixelFormatType(pixel_buffer: *mut c_void) -> u32;
        fn CVPixelBufferLockBaseAddress(pixel_buffer: *mut c_void, lock_flags: u64) -> i32;
        fn CVPixelBufferUnlockBaseAddress(pixel_buffer: *mut c_void, unlock_flags: u64) -> i32;
    }

    struct TestPixelBuffer {
        _owner: CFRetained<CFType>,
        pointer: *mut c_void,
    }

    impl TestPixelBuffer {
        fn full_range_nv12(width: usize, height: usize, luma: u8) -> Self {
            let iosurface_properties = CFDictionary::<CFType, CFType>::empty();
            let iosurface_properties_value: &CFType = (*iosurface_properties).as_ref();
            // SAFETY: CoreVideo exports this immutable CFString for the process lifetime.
            let iosurface_properties_key = unsafe { kCVPixelBufferIOSurfacePropertiesKey };
            let attributes = CFDictionary::<CFString, CFType>::from_slices(
                &[iosurface_properties_key],
                &[iosurface_properties_value],
            );
            let mut pointer = ptr::null_mut();
            // SAFETY: The fixture uses valid NV12 dimensions, attributes stay alive
            // during the call, and `pointer` is writable output with the default allocator.
            let status = unsafe {
                CVPixelBufferCreate(
                    ptr::null(),
                    width,
                    height,
                    PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
                    (&*attributes as *const CFDictionary<CFString, CFType>).cast(),
                    &raw mut pointer,
                )
            };
            assert_eq!(status, 0);
            let owner = retain_created_cf(pointer, "test 420f pixel buffer")
                .expect("test pixel-buffer owner");
            assert_eq!(
                // SAFETY: `owner` retains the successfully created, non-null pixel buffer.
                unsafe { CVPixelBufferGetPixelFormatType(pointer) },
                PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC
            );
            // SAFETY: The live pixel buffer retained by `owner` owns the queried surface.
            let surface = unsafe { CVPixelBufferGetIOSurface(pointer) };
            assert!(!surface.is_null());
            assert_eq!(
                // SAFETY: The surface is non-null and its pixel-buffer owner is still live.
                unsafe { &*surface }.pixel_format(),
                PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC
            );
            write_plane(pointer, PLANE_Y, luma);
            write_plane(pointer, PLANE_UV, 128);
            Self {
                _owner: owner,
                pointer,
            }
        }
    }

    fn write_plane(pixel_buffer: *mut c_void, plane: usize, value: u8) {
        // SAFETY: The fixture owns this newly created NV12 buffer and has not shared it.
        assert_eq!(unsafe { CVPixelBufferLockBaseAddress(pixel_buffer, 0) }, 0);
        // SAFETY: The write lock succeeded, the fixture keeps the buffer alive, and
        // callers select one of its two NV12 planes using PLANE_Y or PLANE_UV.
        let (stride, height, pointer) = unsafe {
            (
                CVPixelBufferGetBytesPerRowOfPlane(pixel_buffer, plane),
                CVPixelBufferGetHeightOfPlane(pixel_buffer, plane),
                CVPixelBufferGetBaseAddressOfPlane(pixel_buffer, plane).cast::<u8>(),
            )
        };
        assert!(!pointer.is_null());
        // SAFETY: CoreVideo provides stride * height bytes for this locked plane in
        // the small test buffer. The pointer is non-null and no other pixel borrows exist.
        unsafe { slice::from_raw_parts_mut(pointer, stride * height) }.fill(value);
        assert_eq!(
            // SAFETY: Pixel borrows ended; this matches the successful write lock's flags.
            unsafe { CVPixelBufferUnlockBaseAddress(pixel_buffer, 0) },
            0
        );
    }

    fn first_plane_byte(pixel_buffer: *mut c_void, plane: usize) -> u8 {
        const READ_ONLY: u64 = 1;
        assert_eq!(
            // SAFETY: The caller retains the initialized pixel buffer for the whole read.
            unsafe { CVPixelBufferLockBaseAddress(pixel_buffer, READ_ONLY) },
            0
        );
        // SAFETY: The read lock succeeded and callers select a valid, nonempty NV12 plane.
        let pointer =
            unsafe { CVPixelBufferGetBaseAddressOfPlane(pixel_buffer, plane) }.cast::<u8>();
        assert!(!pointer.is_null());
        // SAFETY: The non-null plane storage is initialized and remains read-locked.
        let value = unsafe { *pointer };
        assert_eq!(
            // SAFETY: The byte read has ended; this matches the successful read-only lock.
            unsafe { CVPixelBufferUnlockBaseAddress(pixel_buffer, READ_ONLY) },
            0
        );
        value
    }

    fn transfer(
        session: &PixelTransferSession,
        pool: &PixelBufferPool,
        source: &TestPixelBuffer,
    ) -> NormalizedNv12Surface {
        let destination = pool.allocate().expect("pooled 420v destination");
        assert_eq!(
            session.transfer(source.pointer, destination.pixel_buffer_pointer),
            0
        );
        destination
    }

    #[test]
    fn exact_native_formats_select_the_expected_paths() {
        assert_eq!(
            classify_native_surface(
                PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC,
                PRESENTATION_PIXEL_FORMAT_BGRA_FOURCC,
            )
            .expect("BGRA classification"),
            NativeSurfaceAction::Direct(PresentationPixelFormat::Bgra)
        );
        assert_eq!(
            classify_native_surface(
                PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
                PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            )
            .expect("420v classification"),
            NativeSurfaceAction::Direct(PresentationPixelFormat::Nv12)
        );
        assert_eq!(
            classify_native_surface(
                PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
                PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
            )
            .expect("420f classification"),
            NativeSurfaceAction::NormalizeFullRangeNv12
        );
    }

    #[test]
    fn mismatched_or_unknown_native_formats_are_rejected() {
        assert!(
            classify_native_surface(
                PRESENTATION_PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
                PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
            )
            .is_err()
        );
        assert!(
            classify_native_surface(u32::from_be_bytes(*b"2vuy"), u32::from_be_bytes(*b"2vuy"))
                .is_err()
        );
    }

    #[test]
    fn pixel_transfer_produces_a_real_video_range_iosurface() {
        let width = 64;
        let height = 32;
        let session = PixelTransferSession::new().expect("pixel-transfer session");
        let pool = PixelBufferPool::new(width, height).expect("pixel-buffer pool");
        let black_source = TestPixelBuffer::full_range_nv12(width, height, 0);
        let black_output = transfer(&session, &pool, &black_source);
        let white_source = TestPixelBuffer::full_range_nv12(width, height, 255);
        let white_output = transfer(&session, &pool, &white_source);

        for output in [&black_output, &white_output] {
            assert_eq!(
                // SAFETY: `output` retains the successfully allocated CVPixelBuffer.
                unsafe { CVPixelBufferGetPixelFormatType(output.pixel_buffer_pointer) },
                PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC
            );
            assert_eq!(
                output.as_surface().pixel_format(),
                PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC
            );
            assert_eq!(first_plane_byte(output.pixel_buffer_pointer, PLANE_UV), 128);
        }
        assert!((14..=18).contains(&first_plane_byte(
            black_output.pixel_buffer_pointer,
            PLANE_Y,
        )));
        assert!((233..=237).contains(&first_plane_byte(
            white_output.pixel_buffer_pointer,
            PLANE_Y,
        )));
    }

    fn frame_from_pooled_buffer(source: NormalizedNv12Surface) -> (BoxVideoFrame, *mut c_void) {
        let source_pointer = source.pixel_buffer_pointer;
        // Transfer the fixture's only owned CVPixelBuffer reference into the SDK
        // constructor, which consumes it. Only the resulting frame keeps it live.
        let owned_pointer = CFRetained::into_raw(source._pixel_buffer).as_ptr().cast();
        let frame = BoxVideoFrame::new(
            VideoRotation::VideoRotation0,
            // SAFETY: `into_raw` transfers a valid CVPixelBuffer's +1 reference to the
            // SDK constructor, which consumes it and keeps the buffer alive in the frame.
            Box::new(unsafe { NativeBuffer::from_cv_pixel_buffer(owned_pointer) }),
        );
        (frame, source_pointer)
    }

    #[test]
    fn native_frame_preparation_recycles_source_pixel_buffers() {
        // Keep an outer pool alive across all frames: relying on the caller's
        // pool would retain every SDK wrapper and exhaust this four-buffer pool.
        autoreleasepool(|_| {
            let pool = PixelBufferPool::new(64, 32).expect("source pixel-buffer pool");
            let mut preparer = MacPresentationSurfacePreparer::new();

            // Control: the old path has no local pool. Even after every frame
            // owner is dropped, its autoreleased wrapper exhausts the pool.
            // This nested pool cleans up the control's references afterwards.
            autoreleasepool(|_| {
                for _ in 0..4 {
                    let source = pool.allocate().expect("control source buffer");
                    let (frame, _) = frame_from_pooled_buffer(source);
                    let prepared = preparer
                        .prepare_surface("buffer-ownership-test", &frame)
                        .expect("preparation without a local autorelease pool");
                    drop(prepared);
                    drop(frame);
                }
                assert!(matches!(
                    pool.allocate(),
                    Err(SurfacePreparationError::PoolExhausted)
                ));
            });

            // The fixed path must recycle the same pool indefinitely while
            // retaining each source for the entire lifetime of its frame.
            for _ in 0..16 {
                let source = pool
                    .allocate()
                    .expect("previous source buffer was released");
                let (frame, source_pointer) = frame_from_pooled_buffer(source);
                let prepared = preparer
                    .prepare("buffer-ownership-test", &frame)
                    .expect("native frame preparation");
                assert_eq!(
                    prepared.preparation_path(),
                    PresentationPreparationPath::Direct
                );
                // The borrowed surface must still be valid after the inner
                // autorelease pool drains, until its frame owner is dropped.
                assert_eq!(
                    prepared.surface().pixel_format(),
                    PRESENTATION_PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC
                );
                let other = pool.allocate().expect("another live buffer");
                assert_ne!(other.pixel_buffer_pointer, source_pointer);
                drop(other);
                drop(prepared);
                drop(frame);
            }
        });
    }

    #[test]
    fn pixel_buffer_pool_refuses_a_fifth_live_surface() {
        let pool = PixelBufferPool::new(64, 32).expect("pixel-buffer pool");
        let live = (0..4)
            .map(|_| pool.allocate().expect("bounded pool allocation"))
            .collect::<Vec<_>>();
        assert!(matches!(
            pool.allocate(),
            Err(SurfacePreparationError::PoolExhausted)
        ));
        drop(live);
        pool.allocate().expect("released pool buffer is reusable");
    }
}

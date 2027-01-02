//! Auditable FFmpeg boundary. Contexts and AVFrames never leave their owning worker thread.
#![allow(
    unsafe_code,
    reason = "opaque FFmpeg owners and borrowed export FDs are confined to this worker-only FFI module"
)]

use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    io,
    os::fd::{BorrowedFd, OwnedFd},
    ptr::NonNull,
};
use tungstn_media_presentation_protocol::linux::{Frame, Object, Plane, Surface, i420_size};

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct NativeObject {
    fd: i32,
    size: u64,
    modifier: u64,
}
#[repr(C)]
#[derive(Default, Clone, Copy)]
struct NativePlane {
    object_index: u32,
    offset: u32,
    stride: u32,
}
#[repr(C)]
#[derive(Default)]
pub(crate) struct FrameInfo {
    pub input_id: i64,
    pub width: u32,
    pub height: u32,
    pub visible_x: u32,
    pub visible_y: u32,
    pub visible_width: u32,
    pub visible_height: u32,
    pub hardware: u32,
    drm_fourcc: u32,
    object_count: u32,
    plane_count: u32,
    pub source_fourcc: u32,
    pub primaries: u32,
    pub transfer: u32,
    pub matrix: u32,
    pub range: u32,
    objects: [NativeObject; 4],
    planes: [NativePlane; 4],
}

unsafe extern "C" {
    fn tn_uploader_new() -> *mut c_void;
    fn tn_frame_i420(
        data: *const u8,
        size: usize,
        info: *mut FrameInfo,
        frame: *mut *mut c_void,
    ) -> c_int;
    fn tn_decoder_new(
        codec: *const c_char,
        backend: *const c_char,
        device: *const c_char,
        error: *mut c_int,
    ) -> *mut c_void;
    fn tn_decoder_free(decoder: *mut c_void);
    fn tn_decoder_send(decoder: *mut c_void, data: *const u8, size: usize, id: i64) -> c_int;
    fn tn_decoder_receive(
        decoder: *mut c_void,
        frame: *mut *mut c_void,
        info: *mut FrameInfo,
    ) -> c_int;
    fn tn_decoder_reset(decoder: *mut c_void);
    fn tn_decoder_upload_device(decoder: *mut c_void, device: *const c_char) -> c_int;
    fn tn_frame_prepare(decoder: *mut c_void, frame: *mut c_void) -> c_int;
    fn tn_frame_export(frame: *mut c_void, info: *mut FrameInfo) -> c_int;
    fn tn_frame_copy(frame: *mut c_void, data: *mut u8, size: usize) -> c_int;
    fn tn_frame_free(frame: *mut c_void);
    fn tn_configuration() -> *const c_char;
    fn tn_license() -> *const c_char;
    fn tn_version() -> *const c_char;
    fn tn_error(error: c_int, message: *mut c_char, size: usize);
}

pub(crate) const AGAIN: i32 = -11;
pub(crate) const EOF: i32 = -541_478_725;

pub(crate) struct Decoder(NonNull<c_void>);
impl Decoder {
    pub(crate) fn uploader() -> Result<Self, String> {
        // SAFETY: returns an opaque, uniquely owned presentation context, freed by Drop.
        NonNull::new(unsafe { tn_uploader_new() })
            .map(Self)
            .ok_or_else(|| error_string(-12))
    }

    pub(crate) fn new(codec: &str, backend: &str, device: &str) -> Result<Self, String> {
        let codec = CString::new(codec).map_err(|error| error.to_string())?;
        let backend = CString::new(backend).map_err(|error| error.to_string())?;
        let device = CString::new(device).map_err(|error| error.to_string())?;
        let mut error = 0;
        // SAFETY: strings are NUL terminated and live through initialization. The returned
        // context is uniquely owned and freed by Drop on this same thread.
        let pointer = unsafe {
            tn_decoder_new(
                codec.as_ptr(),
                backend.as_ptr(),
                device.as_ptr(),
                &mut error,
            )
        };
        NonNull::new(pointer)
            .map(Self)
            .ok_or_else(|| error_string(error))
    }

    pub(crate) fn upload_device(&mut self, device: &str) -> Result<(), String> {
        let device = CString::new(device).map_err(|error| error.to_string())?;
        // SAFETY: the decoder is uniquely borrowed and the C string lives through the call.
        let result = unsafe { tn_decoder_upload_device(self.0.as_ptr(), device.as_ptr()) };
        if result < 0 {
            Err(error_string(result))
        } else {
            Ok(())
        }
    }

    pub(crate) fn prepare(&mut self, frame: &mut Decoded) -> Result<(), String> {
        // SAFETY: both opaque owners are live and uniquely borrowed on this worker thread.
        // The prepared AVFrame retains its FFmpeg pool independently of the decoder.
        let result = unsafe { tn_frame_prepare(self.0.as_ptr(), frame.pointer.as_ptr()) };
        if result < 0 {
            Err(error_string(result))
        } else {
            Ok(())
        }
    }

    pub(crate) fn send(&mut self, data: Option<&[u8]>, id: i64) -> i32 {
        // SAFETY: tn_decoder_send copies the bounded packet and does not retain the slice.
        unsafe {
            tn_decoder_send(
                self.0.as_ptr(),
                data.map_or(std::ptr::null(), |data| data.as_ptr()),
                data.map_or(0, <[u8]>::len),
                id,
            )
        }
    }

    pub(crate) fn receive(&mut self) -> Result<Decoded, i32> {
        let mut pointer = std::ptr::null_mut();
        let mut info = FrameInfo::default();
        // SAFETY: both output slots are correctly sized and writable. Success transfers an
        // owned AVFrame wrapper; failure transfers nothing.
        let result = unsafe { tn_decoder_receive(self.0.as_ptr(), &mut pointer, &mut info) };
        if result < 0 {
            return Err(result);
        }
        let pointer = NonNull::new(pointer).ok_or(-12)?;
        Ok(Decoded { pointer, info })
    }

    pub(crate) fn reset(&mut self) {
        // SAFETY: unique access to the live context; outstanding frames retain their own refs.
        unsafe {
            tn_decoder_reset(self.0.as_ptr());
        }
    }
}
impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: this owner is the sole context owner and cannot be moved to another thread.
        unsafe {
            tn_decoder_free(self.0.as_ptr());
        }
    }
}

pub(crate) struct Decoded {
    pointer: NonNull<c_void>,
    pub info: FrameInfo,
}
impl Decoded {
    pub(crate) fn i420(data: &[u8], source: &Frame) -> Result<Self, String> {
        let mut info = FrameInfo {
            width: source.width,
            height: source.height,
            visible_x: source.visible[0],
            visible_y: source.visible[1],
            visible_width: source.visible[2],
            visible_height: source.visible[3],
            primaries: u32::from(source.color.primaries),
            transfer: u32::from(source.color.transfer),
            matrix: u32::from(source.color.matrix),
            range: source
                .color
                .full_range
                .map_or(0, |full| if full { 2 } else { 1 }),
            ..FrameInfo::default()
        };
        let mut pointer = std::ptr::null_mut();
        // SAFETY: C validates layout/size again and copies the borrowed slice into an owned
        // AVFrame. The initialized output slots live through the call; failure owns nothing.
        let result = unsafe { tn_frame_i420(data.as_ptr(), data.len(), &mut info, &mut pointer) };
        if result < 0 {
            return Err(error_string(result));
        }
        let pointer = NonNull::new(pointer).ok_or_else(|| error_string(-12))?;
        Ok(Self { pointer, info })
    }

    pub(crate) fn export(&mut self) -> Result<(Surface, Vec<OwnedFd>), String> {
        // SAFETY: wrapper and metadata are uniquely borrowed; exported descriptors remain
        // borrowed from its retained mapping until we duplicate them below.
        let result = unsafe { tn_frame_export(self.pointer.as_ptr(), &mut self.info) };
        if result < 0 {
            return Err(error_string(result));
        }
        let objects = self
            .info
            .objects
            .get(..self.info.object_count as usize)
            .ok_or("invalid export object count")?;
        let planes = self
            .info
            .planes
            .get(..self.info.plane_count as usize)
            .ok_or("invalid export plane count")?;
        let mut fds = Vec::new();
        for object in objects {
            if object.fd < 0 {
                return Err("invalid exported FD".into());
            }
            // SAFETY: FFmpeg's mapped AVFrame owns each FD for the lifetime of self. Clone
            // creates an independently owned CLOEXEC descriptor, not a borrowed Rust owner.
            let fd = unsafe { BorrowedFd::borrow_raw(object.fd) }
                .try_clone_to_owned()
                .map_err(|error| error.to_string())?;
            fds.push(fd);
        }
        Ok((
            Surface::DmaBuf {
                drm_fourcc: self.info.drm_fourcc,
                objects: objects
                    .iter()
                    .map(|object| Object {
                        size: object.size,
                        modifier: object.modifier,
                    })
                    .collect(),
                planes: planes
                    .iter()
                    .map(|plane| Plane {
                        object_index: plane.object_index as usize,
                        offset: plane.offset,
                        stride: plane.stride,
                    })
                    .collect(),
            },
            fds,
        ))
    }

    pub(crate) fn pixels(&mut self) -> io::Result<Vec<u8>> {
        if u64::from(self.info.width) * u64::from(self.info.height)
            > tungstn_media_presentation_protocol::linux::MAX_CPU_PIXELS
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "CPU presentation resolution budget exceeded",
            ));
        }
        let mut bytes = vec![0; i420_size(self.info.width, self.info.height) as usize];
        // SAFETY: FFmpeg verifies the supplied allocation size before writing tightly packed
        // I420. The borrowed output vector cannot move or be observed during the call.
        let result =
            unsafe { tn_frame_copy(self.pointer.as_ptr(), bytes.as_mut_ptr(), bytes.len()) };
        if result < 0 {
            return Err(io::Error::other(error_string(result)));
        }
        Ok(bytes)
    }
}
impl Drop for Decoded {
    fn drop(&mut self) {
        // SAFETY: sole wrapper owner; mapping and decoder surface refs are both released once.
        unsafe {
            tn_frame_free(self.pointer.as_ptr());
        }
    }
}

pub(crate) fn build_info() -> serde_json::Value {
    // SAFETY: upstream returns static NUL-terminated strings valid for the process lifetime.
    unsafe {
        serde_json::json!({"version": CStr::from_ptr(tn_version()).to_string_lossy(),
        "configuration": CStr::from_ptr(tn_configuration()).to_string_lossy(), "license": CStr::from_ptr(tn_license()).to_string_lossy()})
    }
}

pub(crate) fn error_string(error: i32) -> String {
    let mut bytes = [0_i8; 128];
    // SAFETY: av_strerror writes at most the given length and NUL terminates this live buffer.
    unsafe {
        tn_error(error, bytes.as_mut_ptr(), bytes.len());
        CStr::from_ptr(bytes.as_ptr())
            .to_string_lossy()
            .into_owned()
    }
}

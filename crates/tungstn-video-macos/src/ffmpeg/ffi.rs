//! The only Rust view of the private FFmpeg C ABI. No FFmpeg layouts escape it.
#![allow(
    unsafe_code,
    reason = "checked C ABI and retained, immutable CoreVideo handoff to the serial encoder owner"
)]

use crate::{MacCaptureError, check_status, encoder::EncoderConfig};
use bytes::Bytes;
use objc2_core_foundation::CFRetained;
use objc2_core_video::{CVPixelBuffer, CVPixelBufferPool};
use std::{
    ffi::c_void,
    ptr::{self, NonNull},
};

#[repr(C)]
struct PacketView {
    data: *const u8,
    size: usize,
    timestamp_us: i64,
    keyframe: i32,
}

unsafe extern "C" {
    fn tungstn_ffmpeg_encoder_open(
        width: u32,
        height: u32,
        bitrate: u64,
        fps: u32,
        out: *mut *mut c_void,
    ) -> i32;
    fn tungstn_ffmpeg_encoder_close(encoder: *mut c_void);
    fn tungstn_ffmpeg_encoder_set_rate(encoder: *mut c_void, bitrate: u64, fps: u32) -> i32;
    fn tungstn_ffmpeg_encoder_copy_pool(encoder: *mut c_void) -> *mut CVPixelBufferPool;
    fn tungstn_ffmpeg_encoder_encode(
        encoder: *mut c_void,
        frame: *const CVPixelBuffer,
        timestamp: i64,
        force: i32,
        packet: *mut PacketView,
    ) -> i32;
}

pub(super) struct InputBuffer(CFRetained<CVPixelBuffer>);

// SAFETY: these are application-owned immutable snapshots. The capture path
// finishes the synchronous transfer before handing off a retain, never writes
// a submitted image, and CoreVideo reference counting supports this handoff.
unsafe impl Send for InputBuffer {}

impl InputBuffer {
    pub(super) fn retain(buffer: &CVPixelBuffer) -> Self {
        // SAFETY: the caller owns this buffer throughout the retain operation.
        Self(unsafe { CFRetained::retain(NonNull::from(buffer)) })
    }
}

pub(super) struct Pool(pub CFRetained<CVPixelBufferPool>);

// SAFETY: CoreVideo pools support retained cross-thread allocation ownership.
// This owner moves to capture only after the encoder has completed its property
// changes. The encoder thread never mutates pool attributes through this retain.
unsafe impl Send for Pool {}

pub(super) struct Packet {
    pub bytes: Bytes,
    pub keyframe: bool,
}

/// Created, used and destroyed only on the encoder thread. Deliberately not Send.
pub(super) struct Codec(NonNull<c_void>);

impl Codec {
    pub(super) fn open(config: EncoderConfig) -> Result<Self, MacCaptureError> {
        let mut raw = ptr::null_mut();
        // SAFETY: scalar configuration and initialized out slot. C transfers its
        // sole owner on success and frees every partially initialized failure.
        check_status("FFmpeg encoder creation", unsafe {
            tungstn_ffmpeg_encoder_open(
                config.resolution.width(),
                config.resolution.height(),
                config.bitrate_bps,
                config.fps_millihertz,
                &mut raw,
            )
        })?;
        NonNull::new(raw)
            .map(Self)
            .ok_or(MacCaptureError::EncoderUnavailable)
    }

    pub(super) fn pool(&self) -> Result<Pool, MacCaptureError> {
        // SAFETY: this thread owns the codec. Copy returns a +1 retain; a missing
        // compatible pool fails setup instead of allocating a generic substitute.
        let raw = unsafe { tungstn_ffmpeg_encoder_copy_pool(self.0.as_ptr()) };
        let raw = NonNull::new(raw).ok_or(MacCaptureError::EncoderUnavailable)?;
        // SAFETY: the C API explicitly transfers its retained pool reference.
        Ok(Pool(unsafe { CFRetained::from_raw(raw) }))
    }

    pub(super) fn set_rate(&mut self, bitrate: u64, fps: u32) -> Result<Pool, MacCaptureError> {
        // SAFETY: exclusive codec access; C validates rates and updates the live
        // VT session. No session restart or raw frame mapping is involved.
        check_status("FFmpeg encoder rate", unsafe {
            tungstn_ffmpeg_encoder_set_rate(self.0.as_ptr(), bitrate, fps)
        })?;
        self.pool()
    }

    pub(super) fn encode(
        &mut self,
        buffer: &InputBuffer,
        timestamp: u64,
        force: bool,
    ) -> Result<Option<Packet>, MacCaptureError> {
        let timestamp =
            i64::try_from(timestamp).map_err(|_| MacCaptureError::InvalidConfiguration)?;
        let mut packet = PacketView {
            data: ptr::null(),
            size: 0,
            timestamp_us: 0,
            keyframe: 0,
        };
        // SAFETY: buffer retains immutable native storage for the call; C creates
        // its own AVBufferRef retain for asynchronous FFmpeg/VT ownership. The
        // returned packet remains borrowed until the next mutable codec call.
        let status = unsafe {
            tungstn_ffmpeg_encoder_encode(
                self.0.as_ptr(),
                &*buffer.0,
                timestamp,
                i32::from(force),
                &mut packet,
            )
        };
        if status == 1 {
            return Ok(None);
        }
        check_status("FFmpeg encode", status)?;
        if packet.data.is_null()
            || !(1..=16 * 1024 * 1024).contains(&packet.size)
            || packet.timestamp_us != timestamp
            || !matches!(packet.keyframe, 0 | 1)
        {
            return Err(crate::BitstreamError::InvalidSample.into());
        }
        // SAFETY: C guarantees this checked AVPacket allocation until the next
        // call; copy compressed bytes before releasing that borrow. No pixels.
        let bytes =
            Bytes::copy_from_slice(unsafe { std::slice::from_raw_parts(packet.data, packet.size) });
        Ok(Some(Packet {
            bytes,
            keyframe: packet.keyframe != 0,
        }))
    }
}

impl Drop for Codec {
    fn drop(&mut self) {
        // SAFETY: unique native owner, on its original serial thread. Closing
        // waits for callbacks before freeing input and FFmpeg state.
        unsafe { tungstn_ffmpeg_encoder_close(self.0.as_ptr()) };
    }
}

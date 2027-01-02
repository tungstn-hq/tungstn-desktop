//! VideoToolbox compression ownership. Native objects never enter Tokio channels.

use crate::{
    MacCaptureError,
    bitstream::{Av1Samples, h264_annex_b},
    check_status,
    metrics::{InFlightFrames, MAX_IN_FLIGHT, record_timing},
    surfaces::SurfacePool,
};
use objc2_core_foundation::{
    CFBoolean, CFData, CFDictionary, CFNumber, CFRetained, CFString, CFType,
};
use objc2_core_media::{
    CMFormatDescription, CMSampleBuffer, CMTime, CMVideoFormatDescriptionGetDimensions,
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex,
    kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms, kCMSampleAttachmentKey_NotSync,
    kCMTimeInvalid,
};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferPool, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
};
use objc2_video_toolbox::*;
use std::{
    ffi::c_void,
    ptr::{self, NonNull},
    sync::{Arc, Mutex, atomic::Ordering},
    time::Instant,
};
use tungstn_media::{
    CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp, ScreenShareStageTiming,
    VideoCodec, VideoResolution,
};

pub(crate) use tungstn_media::codec::EncoderConfig;
pub(crate) type EncoderOutput = tungstn_media::codec::EncoderOutput<MacCaptureError>;

struct OutputState {
    config: EncoderConfig,
    epoch: CodecConfigEpoch,
    parameter_sets: Option<Vec<Vec<u8>>>,
    av1: Av1Samples,
    last_timestamp: Option<u64>,
    output: Arc<EncoderOutput>,
    in_flight: InFlightFrames,
}

/// Callback context remains allocated until CompleteFrames + Invalidate have quiesced VT.
pub(crate) struct NativeEncoder {
    session: CFRetained<VTCompressionSession>,
    callback: Box<Mutex<OutputState>>,
    pub implementation_id: String,
    pub config: EncoderConfig,
    submit_timing: ScreenShareStageTiming,
    frame_cookies: Box<[usize; MAX_IN_FLIGHT]>,
}

#[allow(
    unsafe_code,
    reason = "VideoToolbox session creation, properties, and submission are an audited FFI boundary"
)]
impl NativeEncoder {
    pub(crate) fn open(
        config: EncoderConfig,
        output: Arc<EncoderOutput>,
        epoch: CodecConfigEpoch,
    ) -> Result<Self, MacCaptureError> {
        if !matches!(config.codec, VideoCodec::H264 | VideoCodec::Av1) {
            return Err(MacCaptureError::EncoderUnavailable);
        }
        let mut callback = Box::new(Mutex::new(OutputState {
            config,
            epoch,
            parameter_sets: None,
            av1: Av1Samples::default(),
            last_timestamp: None,
            output,
            in_flight: InFlightFrames::default(),
        }));
        // SAFETY: exported immutable CF constants; the dictionary retains CF objects with their
        // correct value types. Hardware is required, never merely requested as a preference.
        let specification = unsafe {
            CFDictionary::<CFString, CFType>::from_slices(
                &[kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder],
                &[CFBoolean::new(true).as_ref()],
            )
        };
        let input_attributes = SurfacePool::input_attributes(config.resolution);
        let mut raw = ptr::null_mut();
        // SAFETY: dimensions are bounded by capture options; callback is boxed at a stable address
        // and survives the session. Create writes one owned CF reference to the initialized out slot.
        let status = unsafe {
            VTCompressionSession::create(
                None,
                i32::try_from(config.resolution.width())
                    .map_err(|_| MacCaptureError::InvalidConfiguration)?,
                i32::try_from(config.resolution.height())
                    .map_err(|_| MacCaptureError::InvalidConfiguration)?,
                codec_type(config.codec)?,
                Some(specification.as_opaque()),
                Some(input_attributes.as_opaque()),
                None,
                Some(encoded_callback),
                ptr::from_mut(callback.as_mut()).cast(),
                NonNull::from(&mut raw),
            )
        };
        if status != 0 {
            tracing::warn!(
                status,
                width = config.resolution.width(),
                height = config.resolution.height(),
                codec = ?config.codec,
                "VTCompressionSessionCreate failed"
            );
            return Err(MacCaptureError::EncoderUnavailable);
        }
        let raw = NonNull::new(raw).ok_or(MacCaptureError::EncoderUnavailable)?;
        // SAFETY: successful Create transfers a +1 retain, now exclusively owned by this wrapper.
        let session = unsafe { CFRetained::from_raw(raw) };
        let mut encoder = Self {
            session,
            callback,
            implementation_id: String::new(),
            config,
            submit_timing: ScreenShareStageTiming::default(),
            frame_cookies: Box::new(std::array::from_fn(|index| index)),
        };
        // SAFETY: each property has its documented CF value type; no input frames are active yet.
        unsafe {
            encoder.set_property(
                kVTCompressionPropertyKey_RealTime,
                CFBoolean::new(true).as_ref(),
            )?;
            encoder.set_property(
                kVTCompressionPropertyKey_AllowFrameReordering,
                CFBoolean::new(false).as_ref(),
            )?;
            encoder.set_property(
                kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                &CFNumber::new_f64(30.0),
            )?;
            if config.codec == VideoCodec::H264 {
                encoder.set_property(
                    kVTCompressionPropertyKey_ProfileLevel,
                    kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel.as_ref(),
                )?;
            }
            encoder.set_rate(config.bitrate_bps, config.fps_millihertz)?;
            check_status(
                "encoder preparation",
                encoder.session.prepare_to_encode_frames(),
            )?;
            let hardware =
                encoder.property(kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder)?;
            if !hardware
                .downcast_ref::<CFBoolean>()
                .is_some_and(CFBoolean::as_bool)
            {
                return Err(MacCaptureError::EncoderUnavailable);
            }
            let id = encoder.property(kVTCompressionPropertyKey_EncoderID)?;
            encoder.implementation_id = id
                .downcast_ref::<CFString>()
                .ok_or(MacCaptureError::EncoderUnavailable)?
                .to_string();
        }
        if encoder.implementation_id.is_empty() || encoder.implementation_id.len() > 256 {
            return Err(MacCaptureError::EncoderUnavailable);
        }
        Ok(encoder)
    }

    pub(crate) fn pixel_buffer_pool(
        &self,
    ) -> Result<CFRetained<CVPixelBufferPool>, MacCaptureError> {
        // SAFETY: session is prepared and remains owned by this encoder; the binding retains the
        // borrowed pool before returning it. A missing compatible pool is a failed native contract.
        unsafe { self.session.pixel_buffer_pool() }.ok_or(MacCaptureError::EncoderUnavailable)
    }

    pub(crate) fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
        let state = self
            .callback
            .lock()
            .expect("encoder callback mutex poisoned");
        (self.submit_timing, state.in_flight.completed)
    }

    fn set_property(&self, key: &CFString, value: &CFType) -> Result<(), MacCaptureError> {
        // SAFETY: private call sites supply a compression property and its documented value type.
        check_status("encoder property", unsafe {
            VTSessionSetProperty(self.session.as_ref(), key, Some(value))
        })
    }

    fn property(&self, key: &CFString) -> Result<CFRetained<CFType>, MacCaptureError> {
        let mut value: *mut CFType = ptr::null_mut();
        // SAFETY: session remains alive; out points to an initialized CF reference slot. Copy returns +1.
        check_status("encoder property query", unsafe {
            VTSessionCopyProperty(
                self.session.as_ref(),
                key,
                None,
                ptr::from_mut(&mut value).cast(),
            )
        })?;
        let value = NonNull::new(value).ok_or(MacCaptureError::EncoderUnavailable)?;
        // SAFETY: successful Copy transferred ownership; consumers downcast by runtime CF type ID.
        Ok(unsafe { CFRetained::from_raw(value) })
    }

    pub(crate) fn set_rate(
        &mut self,
        bitrate_bps: u64,
        fps_millihertz: u32,
    ) -> Result<(), MacCaptureError> {
        if !(1..=200_000_000).contains(&bitrate_bps) || !(1_000..=240_000).contains(&fps_millihertz)
        {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        // SAFETY: immutable exported keys, each set with a CFNumber of the documented units.
        unsafe {
            self.set_property(
                kVTCompressionPropertyKey_AverageBitRate,
                &CFNumber::new_i64(bitrate_bps as i64),
            )?;
            self.set_property(
                kVTCompressionPropertyKey_ExpectedFrameRate,
                &CFNumber::new_f64(f64::from(fps_millihertz) / 1_000.0),
            )?;
        }
        self.config.bitrate_bps = bitrate_bps;
        self.config.fps_millihertz = fps_millihertz;
        Ok(())
    }

    pub(crate) fn encode(
        &mut self,
        buffer: &CVPixelBuffer,
        timestamp_us: u64,
        force: bool,
    ) -> Result<bool, MacCaptureError> {
        let output = self
            .callback
            .lock()
            .expect("encoder callback mutex poisoned")
            .output
            .clone();
        if !output.can_admit() {
            output.stats.dropped.fetch_add(1, Ordering::Relaxed);
            return Ok(false);
        }
        let requested = output.force_keyframe.swap(false, Ordering::AcqRel);
        let recovery = output.frames.take_keyframe_request();
        let force = force || requested || recovery;
        // SAFETY: ForceKeyFrame's value is a retained CFBoolean; only this frame receives the property.
        let properties = unsafe {
            CFDictionary::<CFString, CFType>::from_slices(
                &[kVTEncodeFrameOptionKey_ForceKeyFrame],
                &[CFBoolean::new(force).as_ref()],
            )
        };
        let timestamp =
            i64::try_from(timestamp_us).map_err(|_| MacCaptureError::InvalidConfiguration)?;
        let started = Instant::now();
        let slot = self
            .callback
            .lock()
            .expect("encoder callback mutex poisoned")
            .in_flight
            .reserve(started, self.config.fps_millihertz)
            .ok_or(MacCaptureError::InvalidConfiguration)?;
        output.stats.pending.fetch_add(1, Ordering::AcqRel);
        let mut flags = VTEncodeInfoFlags(0);
        // SAFETY: the caller holds the pixel buffer alive for submission; VT retains input while
        // asynchronous encoding is in flight. Output context survives until session invalidation.
        // The per-frame refcon points into immutable, encoder-lifetime boxed slot cookies. The
        // slot exists before submission and the mutex is unlocked: VT may call back synchronously.
        let status = unsafe {
            self.session.encode_frame(
                buffer,
                CMTime::new(timestamp, 1_000_000),
                CMTime::new(1_000, self.config.fps_millihertz as i32),
                Some(properties.as_opaque()),
                ptr::from_ref(&self.frame_cookies[slot]).cast_mut().cast(),
                &mut flags,
            )
        };
        record_timing(
            &mut self.submit_timing,
            started.elapsed(),
            self.config.fps_millihertz,
        );
        if status != 0 {
            if self
                .callback
                .lock()
                .expect("encoder callback mutex poisoned")
                .in_flight
                .cancel(slot)
            {
                output.stats.pending.fetch_sub(1, Ordering::AcqRel);
            }
            return Err(MacCaptureError::Platform {
                operation: "hardware encode",
                status: i64::from(status),
            });
        }
        output.stats.submitted.fetch_add(1, Ordering::Relaxed);
        // Some encoders report a synchronous drop instead of invoking the callback. If the
        // callback did run, it has already taken the slot; never release/count it twice.
        if flags.contains(VTEncodeInfoFlags::FrameDropped)
            && !flags.contains(VTEncodeInfoFlags::Asynchronous)
            && self
                .callback
                .lock()
                .expect("encoder callback mutex poisoned")
                .in_flight
                .cancel(slot)
        {
            output.stats.pending.fetch_sub(1, Ordering::AcqRel);
            output.stats.dropped.fetch_add(1, Ordering::Relaxed);
            output.frames.require_keyframe();
            output.force_keyframe.store(true, Ordering::Release);
        }
        Ok(true)
    }

    pub(crate) fn complete(&self) -> Result<(), MacCaptureError> {
        // SAFETY: exclusively owned session; invalid CMTime requests completion of all pending frames.
        check_status("encoder drain", unsafe {
            self.session.complete_frames(kCMTimeInvalid)
        })
    }
}

#[allow(
    unsafe_code,
    reason = "VT callbacks must be quiesced before freeing the boxed callback context"
)]
impl Drop for NativeEncoder {
    fn drop(&mut self) {
        // SAFETY: no concurrent submissions can borrow this exclusive wrapper; completion and
        // invalidation finish callbacks before Rust drops callback state and the +1 session retain.
        unsafe {
            let _ = self.session.complete_frames(kCMTimeInvalid);
            self.session.invalidate();
        }
    }
}

pub(crate) fn codec_type(codec: VideoCodec) -> Result<u32, MacCaptureError> {
    match codec {
        VideoCodec::H264 => Ok(u32::from_be_bytes(*b"avc1")),
        VideoCodec::Av1 => Ok(u32::from_be_bytes(*b"av01")),
        _ => Err(MacCaptureError::EncoderUnavailable),
    }
}

#[allow(
    unsafe_code,
    reason = "VideoToolbox owns the callback sample for this invocation; all borrowed data is checked and copied"
)]
unsafe extern "C-unwind" fn encoded_callback(
    context: *mut c_void,
    frame_cookie: *mut c_void,
    status: i32,
    _: VTEncodeInfoFlags,
    sample: *mut CMSampleBuffer,
) {
    // SAFETY: Encoder::open installs a stable Box<Mutex<OutputState>> until VT is invalidated.
    let state = unsafe { &*context.cast::<Mutex<OutputState>>() };
    let Ok(mut state) = state.lock() else {
        return;
    };
    // SAFETY: submission supplies an immutable boxed cookie kept alive until VT invalidation.
    // Taking its slot also makes failure/drop cleanup idempotent for synchronous callbacks.
    let completed = unsafe { frame_cookie.cast::<usize>().as_ref() }
        .is_some_and(|&slot| state.in_flight.complete(slot, Instant::now()));
    if !completed {
        state.output.fail(MacCaptureError::InvalidConfiguration);
        return;
    }
    state.output.stats.pending.fetch_sub(1, Ordering::AcqRel);
    if state.output.stopped.load(Ordering::Acquire) {
        return;
    }
    if status != 0 {
        state.output.fail(MacCaptureError::Platform {
            operation: "encoder callback",
            status: i64::from(status),
        });
        return;
    }
    // SAFETY: a non-null sample is valid for the duration of this VT callback only.
    let Some(sample) = (unsafe { sample.as_ref() }) else {
        state.output.stats.dropped.fetch_add(1, Ordering::Relaxed);
        state.output.frames.require_keyframe();
        state.output.force_keyframe.store(true, Ordering::Release);
        return;
    };
    match state.access_unit(sample) {
        Ok(unit) => state.output.deliver(unit),
        Err(error) => state.output.fail(error),
    }
}

#[allow(
    unsafe_code,
    reason = "CoreMedia sample inspection uses retained descriptions and copies only bounded compressed bytes"
)]
impl OutputState {
    fn access_unit(
        &mut self,
        sample: &CMSampleBuffer,
    ) -> Result<EncodedAccessUnit, MacCaptureError> {
        // SAFETY: VT supplied a valid compressed sample; retained buffers/descriptions outlive reads.
        let (data, format, timestamp, attachments) = unsafe {
            (
                sample.data_buffer(),
                sample.format_description(),
                sample.presentation_time_stamp(),
                sample.sample_attachments_array(false),
            )
        };
        let data = data.ok_or(crate::BitstreamError::InvalidSample)?;
        let format = format.ok_or(crate::BitstreamError::InvalidSample)?;
        // SAFETY: data is a retained, valid CMBlockBuffer from this compressed sample.
        let length = unsafe { data.data_length() };
        if length == 0 || length > 16 * 1024 * 1024 {
            return Err(crate::BitstreamError::InvalidSample.into());
        }
        let mut bytes = vec![0; length];
        // SAFETY: destination has exactly length writable bytes. Copy handles segmented CMBlockBuffers.
        check_status("compressed sample copy", unsafe {
            data.copy_data_bytes(
                0,
                length,
                NonNull::new(bytes.as_mut_ptr())
                    .expect("nonempty sample")
                    .cast(),
            )
        })?;
        let keyframe = !attachments
            .as_ref()
            .and_then(|array| {
                // SAFETY: CoreMedia's sample attachment array contains CF dictionaries, retained by array.
                let first =
                    unsafe { array.cast_unchecked::<CFDictionary<CFString, CFType>>() }.get(0)?;
                // SAFETY: exported immutable CF key and the documented dictionary value type.
                unsafe { first.get(kCMSampleAttachmentKey_NotSync) }
                    .and_then(|value| value.downcast_ref::<CFBoolean>().map(CFBoolean::as_bool))
            })
            .unwrap_or(false);
        let timestamp_us = timestamp_micros(timestamp)?;
        if self.last_timestamp.is_some_and(|last| timestamp_us <= last) {
            return Err(crate::BitstreamError::InvalidSample.into());
        }
        // SAFETY: VT returned a video format description for the configured compression session.
        let dimensions = unsafe { CMVideoFormatDescriptionGetDimensions(&format) };
        let resolution = VideoResolution::new(
            u32::try_from(dimensions.width).map_err(|_| crate::BitstreamError::InvalidSample)?,
            u32::try_from(dimensions.height).map_err(|_| crate::BitstreamError::InvalidSample)?,
        )
        .map_err(|_| crate::BitstreamError::InvalidSample)?;
        if resolution != self.config.resolution {
            return Err(crate::BitstreamError::InvalidSample.into());
        }
        let payload = match self.config.codec {
            VideoCodec::H264 => {
                let (sets, length_bytes) = parameter_sets(&format)?;
                if self
                    .parameter_sets
                    .as_ref()
                    .is_some_and(|previous| previous != &sets)
                {
                    if !keyframe {
                        return Err(crate::BitstreamError::InvalidH264.into());
                    }
                    self.epoch = CodecConfigEpoch::new(
                        self.epoch
                            .get()
                            .checked_add(1)
                            .ok_or(MacCaptureError::InvalidConfiguration)?,
                    );
                }
                let payload = h264_annex_b(&bytes, length_bytes, &sets, keyframe)?;
                self.parameter_sets = Some(sets);
                payload
            }
            VideoCodec::Av1 => {
                let config = if keyframe {
                    av1_configuration(&format)?
                } else {
                    None
                };
                let (payload, changed) =
                    self.av1
                        .access_unit(&bytes, config.as_deref(), keyframe, resolution)?;
                if changed {
                    self.epoch = CodecConfigEpoch::new(
                        self.epoch
                            .get()
                            .checked_add(1)
                            .ok_or(MacCaptureError::InvalidConfiguration)?,
                    );
                }
                payload
            }
            _ => return Err(MacCaptureError::EncoderUnavailable),
        };
        self.last_timestamp = Some(timestamp_us);
        EncodedAccessUnit::new(
            self.config.codec,
            payload,
            MediaTimestamp::from_micros(timestamp_us),
            if keyframe {
                EncodedFrameType::Key
            } else {
                EncodedFrameType::Delta
            },
            resolution,
            self.epoch,
        )
        .map_err(|_| crate::BitstreamError::InvalidSample.into())
    }
}

pub(crate) fn timestamp_micros(timestamp: CMTime) -> Result<u64, MacCaptureError> {
    if timestamp.timescale <= 0
        || timestamp.epoch != 0
        || timestamp.value < 0
        || timestamp.flags.0 & 1 == 0
        || timestamp.flags.0 & 0x1c != 0
    {
        return Err(crate::BitstreamError::InvalidSample.into());
    }
    let micros = u128::try_from(timestamp.value)
        .map_err(|_| crate::BitstreamError::InvalidSample)?
        * 1_000_000
        / timestamp.timescale as u128;
    u64::try_from(micros).map_err(|_| crate::BitstreamError::InvalidSample.into())
}

#[allow(
    unsafe_code,
    reason = "H.264 parameter-set pointers are borrowed from a retained CMFormatDescription and copied with checked lengths"
)]
fn parameter_sets(format: &CMFormatDescription) -> Result<(Vec<Vec<u8>>, usize), MacCaptureError> {
    let mut count = 0;
    let mut prefix = 0;
    // SAFETY: valid retained H.264 format description; nullable unused outputs and valid scalar slots.
    check_status("H.264 parameter set count", unsafe {
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format,
            0,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut count,
            &mut prefix,
        )
    })?;
    if !(2..=32).contains(&count) {
        return Err(crate::BitstreamError::InvalidH264.into());
    }
    let mut sets = Vec::with_capacity(count);
    for index in 0..count {
        let mut data = ptr::null();
        let mut length = 0;
        // SAFETY: index is inside the queried count and all outputs refer to initialized slots.
        check_status("H.264 parameter set", unsafe {
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format,
                index,
                &mut data,
                &mut length,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        })?;
        if data.is_null() || length == 0 || length > 64 * 1024 {
            return Err(crate::BitstreamError::InvalidH264.into());
        }
        // SAFETY: CoreMedia guarantees length bytes while format is retained; copy ends that borrow.
        sets.push(unsafe { std::slice::from_raw_parts(data, length) }.to_vec());
    }
    Ok((
        sets,
        usize::try_from(prefix).map_err(|_| crate::BitstreamError::InvalidH264)?,
    ))
}

pub(crate) const PIXEL_FORMAT: u32 = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;

#[allow(
    unsafe_code,
    reason = "read an optional, bounded AV1 configuration atom from a retained CoreMedia format description"
)]
fn av1_configuration(format: &CMFormatDescription) -> Result<Option<Vec<u8>>, MacCaptureError> {
    // SAFETY: exported immutable key and live format description; every CF value is type checked.
    let Some(extension) = (unsafe {
        format.extension(kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms)
    }) else {
        return Ok(None);
    };
    let dictionary = extension
        .downcast::<CFDictionary>()
        .map_err(|_| crate::BitstreamError::InvalidAv1)?;
    // SAFETY: the runtime CF dictionary type was checked; CoreMedia documents string keys and
    // property-list values for this extension. The selected atom is separately checked as CFData.
    let dictionary =
        unsafe { CFRetained::cast_unchecked::<CFDictionary<CFString, CFType>>(dictionary) };
    let Some(value) = dictionary.get(&CFString::from_str("av1C")) else {
        return Ok(None);
    };
    let data = value
        .downcast_ref::<CFData>()
        .ok_or(crate::BitstreamError::InvalidAv1)?;
    if data.len() > 64 * 1024 {
        return Err(crate::BitstreamError::InvalidAv1.into());
    }
    Ok(Some(data.to_vec()))
}

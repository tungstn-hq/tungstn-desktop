//! ScreenCaptureKit's concrete native owner. Only owned bytes and scalar snapshots leave it.

use crate::{
    MacCaptureError, MacCaptureOptions,
    admission::SourceFrameAdmission,
    encoder::{EncoderConfig, EncoderOutput, PIXEL_FORMAT, timestamp_micros},
    encoder_backend::Encoder,
    fit_resolution,
    metrics::{CaptureCadence, micros, record_display_age, record_timing},
    picker::{
        PickerEvent, PickerSession, SendContentFilter, is_system_picker_available,
        is_window_filter, resolution_from_filter,
    },
    resize::{FrameGeometry, WindowResizeTracker},
    surfaces::SurfacePool,
};
use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchRetained};
use objc2::{
    AnyThread, DefinedClass, define_class, msg_send,
    rc::{Retained, autoreleasepool},
    runtime::ProtocolObject,
};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType, CGRect};
use objc2_core_graphics::{
    CGDisplayPixelsHigh, CGDisplayPixelsWide, CGRectMakeWithDictionaryRepresentation,
    kCGColorSpaceITUR_709,
};
use objc2_core_media::{CMClock, CMSampleBuffer, kCMTimeZero};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetHeight, CVPixelBufferGetIOSurface,
    CVPixelBufferGetPixelFormatType, CVPixelBufferGetWidth, kCVImageBufferYCbCrMatrix_ITU_R_709_2,
};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol, NSString};
use objc2_screen_capture_kit::{
    SCCaptureResolutionType, SCContentFilter, SCFrameStatus, SCShareableContent, SCStream,
    SCStreamConfiguration, SCStreamDelegate, SCStreamFrameInfoContentRect,
    SCStreamFrameInfoContentScale, SCStreamFrameInfoDisplayTime, SCStreamFrameInfoScaleFactor,
    SCStreamFrameInfoStatus, SCStreamOutput, SCStreamOutputType,
};
use std::{
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        mpsc as sync_mpsc,
    },
    time::{Duration, Instant},
};
use tokio::{sync::watch, task::JoinHandle};
use tungstn_media::codec::EncoderSession;
use tungstn_media::{
    CodecConfigEpoch, EncodedFrameReceiver, ScreenShareMacosMetrics, ScreenShareSource,
    VideoResolution, encoded_frame_channel,
};

// Apple's high-rate YUV streaming example uses five server-side surfaces. This is
// separate from the application-owned encoder pool and its three in-flight inputs.
// https://developer.apple.com/videos/play/wwdc2022/10155/
const CAPTURE_QUEUE_DEPTH: u32 = 5;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MacCaptureSnapshot {
    pub selecting: bool,
    pub started: bool,
    pub stopped: bool,
    pub error: Option<MacCaptureError>,
    pub encoder_id: Option<String>,
    pub resolution: Option<VideoResolution>,
    pub capture_arrivals: u64,
    pub admission_skips: u64,
    pub surface_drops: u64,
    pub conversions: u64,
    pub encoder_pressure_drops: u64,
    pub submitted: u64,
    pub encoded: u64,
    pub delivered: u64,
    pub dropped: u64,
    pub actual_fps_millihertz: u32,
    pub macos: ScreenShareMacosMetrics,
}

struct Control {
    cancelled: Arc<AtomicBool>,
    bitrate_bps: AtomicU64,
    fps_millihertz: AtomicU32,
    force_keyframe: AtomicBool,
}

pub struct MacCaptureSession {
    control: Arc<Control>,
    snapshots: watch::Receiver<MacCaptureSnapshot>,
    owner: Option<JoinHandle<()>>,
    limits: MacCaptureOptions,
}

impl MacCaptureSession {
    pub fn start(
        options: MacCaptureOptions,
    ) -> Result<(Self, EncodedFrameReceiver), MacCaptureError> {
        let options = options.validate()?;
        if !objc2::available!(macos = 12.3) {
            return Err(MacCaptureError::UnsupportedSystem);
        }
        if options.source == ScreenShareSource::SystemPicker && !is_system_picker_available() {
            return Err(MacCaptureError::UnsupportedSystem);
        }
        let (frames, receiver) = encoded_frame_channel(4).expect("nonzero native frame capacity");
        let control = Arc::new(Control {
            cancelled: Arc::new(AtomicBool::new(false)),
            bitrate_bps: AtomicU64::new(options.bitrate_bps),
            fps_millihertz: AtomicU32::new(u32::from(options.max_fps) * 1_000),
            force_keyframe: AtomicBool::new(false),
        });
        let (snapshots, snapshot_rx) = watch::channel(MacCaptureSnapshot {
            selecting: options.source == ScreenShareSource::SystemPicker,
            ..MacCaptureSnapshot::default()
        });
        let owner_control = control.clone();
        // No Objective-C/CF objects cross this boundary. The blocking owner creates, supervises,
        // and drains the native stream; Apple's serial callback queue owns ordered frame admission.
        let owner = tokio::task::spawn_blocking(move || {
            let output = Arc::new(EncoderOutput::new(frames));
            let result =
                autoreleasepool(|_| run_capture(options, &owner_control, &output, &snapshots));
            snapshots.send_modify(|snapshot| {
                snapshot.selecting = false;
                snapshot.stopped = true;
                let caller_cancelled = owner_control.cancelled.load(Ordering::Acquire);
                // Preserve user picker cancellation (`SelectionCancelled`) while still suppressing
                // caller-initiated shutdown cancellations from surfacing as faults.
                snapshot.error = result
                    .err()
                    .filter(|error| !caller_cancelled || *error != MacCaptureError::Cancelled);
            });
        });
        Ok((
            Self {
                control,
                snapshots: snapshot_rx,
                owner: Some(owner),
                limits: options,
            },
            receiver,
        ))
    }

    pub fn subscribe(&self) -> watch::Receiver<MacCaptureSnapshot> {
        self.snapshots.clone()
    }
    pub fn request_keyframe(&self) {
        self.control.force_keyframe.store(true, Ordering::Release);
    }
    pub fn set_rate(&self, bitrate_bps: u64, fps_millihertz: u32) {
        self.control.bitrate_bps.store(
            bitrate_bps.clamp(1, self.limits.bitrate_bps),
            Ordering::Release,
        );
        self.control.fps_millihertz.store(
            fps_millihertz.clamp(1_000, u32::from(self.limits.max_fps) * 1_000),
            Ordering::Release,
        );
    }

    pub async fn shutdown(mut self) {
        self.control.cancelled.store(true, Ordering::Release);
        if let Some(owner) = self.owner.take() {
            let _ = owner.await;
        }
    }
}

impl Drop for MacCaptureSession {
    fn drop(&mut self) {
        self.control.cancelled.store(true, Ordering::Release);
        // A native call cannot be safely aborted mid-FFI. The worker process's existing supervised
        // shutdown deadline is the final bound if the OS/driver fails to return.
    }
}

struct NativeFrames {
    encoder: Encoder,
    surfaces: SurfacePool,
    resize: WindowResizeTracker,
    latest: Option<CFRetained<CVPixelBuffer>>,
    latest_source_time: Option<(u64, Instant)>,
    last_recovery_refresh: Option<Instant>,
    last_submitted: Option<u64>,
    admission: SourceFrameAdmission,
    arrivals: u64,
    skips: u64,
    surface_drops: u64,
    conversions: u64,
    encoder_pressure_drops: u64,
    cadence: CaptureCadence,
    metrics: ScreenShareMacosMetrics,
}

fn record_frame_status(
    metrics: &mut ScreenShareMacosMetrics,
    status: Option<i64>,
) -> Result<bool, MacCaptureError> {
    let counter = match status {
        Some(value) if value == SCFrameStatus::Complete.0 as i64 => &mut metrics.complete_frames,
        Some(value) if value == SCFrameStatus::Idle.0 as i64 => &mut metrics.idle_frames,
        Some(value) if value == SCFrameStatus::Blank.0 as i64 => &mut metrics.blank_frames,
        Some(value) if value == SCFrameStatus::Suspended.0 as i64 => &mut metrics.suspended_frames,
        Some(value) if value == SCFrameStatus::Started.0 as i64 => &mut metrics.started_frames,
        Some(value) if value == SCFrameStatus::Stopped.0 as i64 => &mut metrics.stopped_frames,
        _ => &mut metrics.other_frames,
    };
    *counter = counter.saturating_add(1);
    if status == Some(SCFrameStatus::Stopped.0 as i64) {
        tracing::warn!("ScreenCaptureKit delivered SCFrameStatus::Stopped");
        return Err(MacCaptureError::SourceUnavailable);
    }
    Ok(status == Some(SCFrameStatus::Complete.0 as i64))
}

struct OutputIvars {
    frames: Mutex<NativeFrames>,
    host_clock: CFRetained<CMClock>,
    output: Arc<EncoderOutput>,
    control: Arc<Control>,
}

// objc2 0.6 supports ivar alignment up to eight bytes. Reject incompatible
// nested Rust state at build time instead of panicking when capture starts.
const _: () = assert!(std::mem::align_of::<OutputIvars>() <= 8);

// SAFETY: protocol signatures match Apple's declarations. SCK invokes screen output on our
// serial queue. All native frame state is additionally serialized with the owner via its mutex;
// the delegate touches only thread-safe error state. No unsafe Send/Sync assertions are needed.
define_class!(
    #[unsafe(super(NSObject))]
    #[name = "TungstnNativeScreenOutput"]
    #[ivars = OutputIvars]
    struct NativeOutput;

    unsafe impl NSObjectProtocol for NativeOutput {}

    unsafe impl SCStreamOutput for NativeOutput {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        unsafe fn sample(
            &self,
            _stream: &SCStream,
            sample: &CMSampleBuffer,
            kind: SCStreamOutputType,
        ) {
            if kind != SCStreamOutputType::Screen
                || self.ivars().output.stopped.load(Ordering::Acquire)
            {
                return;
            }
            let started = Instant::now();
            // Sample before the state lock so display age excludes our own mutex contention.
            let callback_host_us = host_time_micros(&self.ivars().host_clock);
            let fps = self.ivars().control.fps_millihertz.load(Ordering::Acquire);
            let result = autoreleasepool(|_| {
                let lock_started = Instant::now();
                let mut frames = self
                    .ivars()
                    .frames
                    .lock()
                    .expect("capture state mutex poisoned");
                record_timing(
                    &mut frames.metrics.capture_lock_wait,
                    lock_started.elapsed(),
                    fps,
                );
                let NativeFrames {
                    cadence, metrics, ..
                } = &mut *frames;
                cadence.callback(started, fps, metrics);
                let result = frames.accept(
                    sample,
                    callback_host_us,
                    &self.ivars().control,
                    &self.ivars().output,
                );
                // Include contention acquiring the native-state mutex, not just time in accept.
                record_timing(&mut frames.metrics.capture_callback, started.elapsed(), fps);
                result
            });
            if let Err(error) = result {
                self.ivars().output.fail(error);
            }
        }
    }

    unsafe impl SCStreamDelegate for NativeOutput {
        #[unsafe(method(stream:didStopWithError:))]
        unsafe fn stopped(&self, _stream: &SCStream, error: &NSError) {
            if !self.ivars().control.cancelled.load(Ordering::Acquire) {
                tracing::warn!(
                    code = error.code(),
                    domain = %error.domain(),
                    "ScreenCaptureKit stream stopped with error"
                );
                self.ivars()
                    .output
                    .fail(native_error("screen stream", error));
            }
        }
    }
);

#[allow(
    unsafe_code,
    reason = "initialize Objective-C superclass only after installing all callback ivars"
)]
impl NativeOutput {
    fn new(ivars: OutputIvars) -> Retained<Self> {
        let this = Self::alloc().set_ivars(ivars);
        // SAFETY: NSObject init is called once on this fresh allocation with initialized Rust ivars.
        unsafe { msg_send![super(this), init] }
    }
}

#[allow(
    unsafe_code,
    reason = "read the retained immutable CoreMedia host clock"
)]
fn host_time_micros(clock: &CMClock) -> Option<u64> {
    // SAFETY: this immutable clock supports concurrent reads; convert only numeric host time.
    timestamp_micros(unsafe { clock.time() }).ok()
}

#[allow(
    unsafe_code,
    reason = "inspect borrowed ScreenCaptureKit samples, retaining only application-owned converted surfaces"
)]
impl NativeFrames {
    fn accept(
        &mut self,
        sample: &CMSampleBuffer,
        callback_host_us: Option<u64>,
        control: &Control,
        output: &EncoderOutput,
    ) -> Result<(), MacCaptureError> {
        self.arrivals = self.arrivals.saturating_add(1);
        if control.cancelled.load(Ordering::Acquire) {
            return Ok(());
        }
        // SAFETY: SCK supplies a valid sample; its attachment dictionaries contain Foundation/CF
        // values. Every immutable attachment key is an NSString toll-free bridged to CFString and
        // available on macOS 12.3+.
        let metadata = unsafe {
            sample.sample_attachments_array(false).and_then(|array| {
                let dictionary = array
                    .cast_unchecked::<CFDictionary<CFString, CFType>>()
                    .get(0)?;
                let number = |key: &NSString| {
                    let key = &*ptr::from_ref(key).cast::<CFString>();
                    dictionary.get(key).and_then(|value| {
                        value.downcast_ref::<CFNumber>().and_then(CFNumber::as_i64)
                    })
                };
                let geometry = if self.resize.is_enabled() {
                    let float_number = |key: &NSString| {
                        let key = &*ptr::from_ref(key).cast::<CFString>();
                        dictionary.get(key).and_then(|value| {
                            value.downcast_ref::<CFNumber>().and_then(CFNumber::as_f64)
                        })
                    };
                    let rect_key = &*ptr::from_ref(SCStreamFrameInfoContentRect).cast::<CFString>();
                    let content_rect = dictionary.get(rect_key).and_then(|value| {
                        let rect_dict = value.downcast_ref::<CFDictionary>()?;
                        let mut rect = CGRect::ZERO;
                        CGRectMakeWithDictionaryRepresentation(Some(rect_dict), &mut rect)
                            .then_some(rect)
                    });
                    match (
                        content_rect,
                        float_number(SCStreamFrameInfoContentScale),
                        float_number(SCStreamFrameInfoScaleFactor),
                    ) {
                        (Some(rect), Some(content_scale), Some(scale_factor)) => {
                            Some(FrameGeometry {
                                content_rect_width_pt: rect.size.width,
                                content_rect_height_pt: rect.size.height,
                                content_scale,
                                scale_factor,
                            })
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                Some((
                    number(SCStreamFrameInfoStatus),
                    number(SCStreamFrameInfoDisplayTime),
                    geometry,
                ))
            })
        };
        let (status, display_time, geometry) = metadata.unwrap_or_default();
        if !record_frame_status(&mut self.metrics, status)? {
            return Ok(());
        }
        let fps = control.fps_millihertz.load(Ordering::Acquire);
        let display_host_us = display_time
            .and_then(|value| u64::try_from(value).ok())
            .filter(|value| *value > 0)
            .and_then(|ticks| {
                // SAFETY: SCK documents displayTime as Mach absolute ticks. CoreMedia converts
                // those native units to the same clock domain as host_clock, not a PTS epoch.
                timestamp_micros(unsafe { CMClock::make_host_time_from_system_units(ticks) }).ok()
            });
        record_display_age(&mut self.metrics, callback_host_us, display_host_us, fps);
        // SAFETY: sample remains borrowed until return; we take a local image retain for conversion.
        let (buffer, pts) = unsafe { (sample.image_buffer(), sample.presentation_time_stamp()) };
        let Some(buffer) = buffer else {
            self.metrics.missing_image_frames = self.metrics.missing_image_frames.saturating_add(1);
            return Ok(());
        };
        if CVPixelBufferGetPixelFormatType(&buffer) != PIXEL_FORMAT
            || CVPixelBufferGetIOSurface(Some(&buffer)).is_none()
        {
            return Err(MacCaptureError::InvalidConfiguration);
        }
        let expected = self.encoder.config().resolution;
        if CVPixelBufferGetWidth(&buffer) != expected.width() as usize
            || CVPixelBufferGetHeight(&buffer) != expected.height() as usize
        {
            // Skip in-flight surfaces from an adjacent SCStreamConfiguration transition cleanly
            // instead of stretching stale pixels into the new SurfacePool or faulting the stream.
            return Ok(());
        }
        if let Some(geometry) = geometry {
            // Observe live window size before cadence admission so a final resize frame is never
            // lost when display refresh exceeds the configured output FPS.
            self.resize.observe_geometry(geometry, Instant::now());
        }
        let timestamp = timestamp_micros(pts)?;
        self.cadence.source(timestamp, &mut self.metrics);
        if self
            .latest_source_time
            .is_some_and(|(last, _)| timestamp < last)
        {
            return Err(crate::BitstreamError::InvalidSample.into());
        }
        // Native-rate supply may exceed the output budget. Reject surplus real timestamps
        // before any GPU transfer; the gate never schedules or retimestamps an image.
        if !self.admission.select(timestamp, self.last_submitted, fps) {
            self.skips = self.skips.saturating_add(1);
            return Ok(());
        }
        // VT backpressure is checked before the native transfer; never waste a capture surface
        // or a conversion while every permitted encoder input is already outstanding.
        if !output.can_admit() {
            self.encoder_pressure_drops = self.encoder_pressure_drops.saturating_add(1);
            return Ok(());
        }
        // Apply properties before retrieving the current encoder-compatible buffer pool.
        self.apply_rate(control)?;
        let transfer_started = Instant::now();
        let result = self.surfaces.snapshot(&self.encoder, &buffer);
        record_timing(
            &mut self.metrics.surface_transfer,
            transfer_started.elapsed(),
            fps,
        );
        let Some(snapshot) = result? else {
            self.surface_drops = self.surface_drops.saturating_add(1);
            return Ok(());
        };
        self.conversions = self.conversions.saturating_add(1);
        let force = control.force_keyframe.swap(false, Ordering::AcqRel);
        if self.encoder.encode(&snapshot, timestamp, force)? {
            self.last_submitted = Some(timestamp);
        }
        self.latest_source_time = Some((timestamp, Instant::now()));
        self.latest = Some(snapshot);
        if output.frames.is_awaiting_keyframe() {
            output.force_keyframe.store(true, Ordering::Release);
        }
        Ok(())
    }

    fn apply_rate(&mut self, control: &Control) -> Result<(), MacCaptureError> {
        let bitrate = control.bitrate_bps.load(Ordering::Acquire);
        let fps = control.fps_millihertz.load(Ordering::Acquire);
        if self.encoder.config().bitrate_bps != bitrate
            || self.encoder.config().fps_millihertz != fps
        {
            self.encoder.set_rate(bitrate, fps)?;
        }
        Ok(())
    }

    fn refresh_if_requested(
        &mut self,
        control: &Control,
        output: &EncoderOutput,
    ) -> Result<(), MacCaptureError> {
        if !control.force_keyframe.load(Ordering::Acquire)
            && !output.force_keyframe.load(Ordering::Acquire)
            && !output.frames.is_awaiting_keyframe()
        {
            return Ok(());
        }
        let Some((pts, arrived)) = self.latest_source_time else {
            return Ok(());
        };
        if arrived.elapsed() < Duration::from_millis(100)
            || self
                .last_recovery_refresh
                .is_some_and(|last| last.elapsed() < Duration::from_millis(100))
            || !output.can_admit()
        {
            return Ok(());
        }
        self.apply_rate(control)?;
        let Some(buffer) = self.latest.as_ref() else {
            return Ok(());
        };
        let timestamp =
            pts.saturating_add(u64::try_from(arrived.elapsed().as_micros()).unwrap_or(u64::MAX));
        let requested = control.force_keyframe.swap(false, Ordering::AcqRel);
        if self.encoder.encode(buffer, timestamp, true)? {
            self.last_submitted = Some(timestamp);
            self.last_recovery_refresh = Some(Instant::now());
        } else if requested {
            control.force_keyframe.store(true, Ordering::Release);
        }
        Ok(())
    }
}

struct NativeSession {
    stream: Retained<SCStream>,
    output: Retained<NativeOutput>,
    queue: DispatchRetained<DispatchQueue>,
}

#[allow(
    unsafe_code,
    reason = "ScreenCaptureKit creation and lifecycle are serialized by the dedicated native owner"
)]
fn run_capture(
    options: MacCaptureOptions,
    control: &Arc<Control>,
    output: &Arc<EncoderOutput>,
    snapshots: &watch::Sender<MacCaptureSnapshot>,
) -> Result<(), MacCaptureError> {
    let (picker_session, filter, resolution, track_window_resize) =
        if options.source == ScreenShareSource::SystemPicker {
            let picker = PickerSession::present(&control.cancelled)?;
            let selected = picker.wait_initial_filter(&control.cancelled)?;
            snapshots.send_modify(|snapshot| {
                snapshot.selecting = false;
            });
            let resolution = resolution_from_filter(selected.as_filter(), options.max_resolution)?;
            let track_window_resize = is_window_filter(selected.as_filter());
            (Some(picker), selected, resolution, track_window_resize)
        } else {
            let content = shareable_content(control)?;
            let (filter, resolution) = resolve_source(&content, options)?;
            let track_window_resize = matches!(options.source, ScreenShareSource::Window { .. });
            (
                None,
                SendContentFilter::new(filter),
                resolution,
                track_window_resize,
            )
        };
    if control.cancelled.load(Ordering::Acquire) {
        return Err(MacCaptureError::Cancelled);
    }
    let mut sizing = StreamSizing {
        resolution,
        codec_config_epoch: CodecConfigEpoch::INITIAL,
    };
    let encoder = Encoder::open(
        EncoderConfig {
            codec: options.codec,
            resolution: sizing.resolution,
            bitrate_bps: options.bitrate_bps,
            fps_millihertz: u32::from(options.max_fps) * 1_000,
        },
        output.clone(),
        sizing.codec_config_epoch,
    )?;
    let encoder_id = encoder.implementation_id().to_owned();
    let native_output = NativeOutput::new(OutputIvars {
        frames: Mutex::new(NativeFrames {
            encoder,
            surfaces: SurfacePool::new(resolution)?,
            resize: WindowResizeTracker::new(
                track_window_resize,
                resolution,
                options.max_resolution,
            ),
            latest: None,
            latest_source_time: None,
            last_recovery_refresh: None,
            last_submitted: None,
            admission: SourceFrameAdmission::default(),
            arrivals: 0,
            skips: 0,
            surface_drops: 0,
            conversions: 0,
            encoder_pressure_drops: 0,
            cadence: CaptureCadence::default(),
            metrics: ScreenShareMacosMetrics::default(),
        }),
        // SAFETY: CoreMedia returns a retained reference to its immutable host clock singleton.
        host_clock: unsafe { CMClock::host_time_clock() },
        control: control.clone(),
        output: output.clone(),
    });
    let queue = DispatchQueue::new("chat.tungstn.screen-capture", None);
    let config = stream_configuration(resolution, options.shows_cursor);
    // SAFETY: exact validated filter, retained config/delegate, and one serial output queue. All
    // objects remain owned by NativeSession until stop, output removal, and queue drain.
    let stream = unsafe {
        SCStream::initWithFilter_configuration_delegate(
            SCStream::alloc(),
            filter.as_filter(),
            &config,
            Some(ProtocolObject::from_ref(&*native_output)),
        )
    };
    let session = NativeSession {
        stream,
        output: native_output,
        queue,
    };
    // SAFETY: the output implements SCStreamOutput and its ivars are synchronized for this queue.
    unsafe {
        session
            .stream
            .addStreamOutput_type_sampleHandlerQueue_error(
                ProtocolObject::from_ref(&*session.output),
                SCStreamOutputType::Screen,
                Some(&session.queue),
            )
    }
    .map_err(|error| native_error("capture output", &error))?;
    let (tx, rx) = sync_mpsc::sync_channel(1);
    let block = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: SCK passes either null or a valid NSError for this completion invocation.
        let result = unsafe { error.as_ref() }
            .map_or(Ok(()), |error| Err(native_error("capture start", error)));
        let _ = tx.try_send(result);
    });
    // SAFETY: SCK copies the block; it captures an owned channel, not a stack borrow.
    unsafe {
        session
            .stream
            .startCaptureWithCompletionHandler(Some(&block))
    };
    wait_completion(&rx, control, Duration::from_secs(10))??;
    snapshots.send_modify(|snapshot| {
        snapshot.started = true;
        snapshot.encoder_id = Some(encoder_id);
        snapshot.resolution = Some(resolution);
    });
    let mut last_metrics = Instant::now();
    let mut last_encoded = 0;
    let metrics_started = Instant::now();
    while !control.cancelled.load(Ordering::Acquire) && !output.stopped.load(Ordering::Acquire) {
        if let Some(picker) = picker_session.as_ref() {
            while let Some(event) = picker.try_recv() {
                handle_mid_share_picker_event(
                    event,
                    &session,
                    options,
                    &mut sizing,
                    control,
                    output,
                    snapshots,
                )?;
            }
        }
        let ready_resize = {
            let mut frames = session
                .output
                .ivars()
                .frames
                .lock()
                .expect("capture state mutex poisoned");
            frames.resize.take_ready(Instant::now())
        };
        if let Some(next_resolution) = ready_resize {
            reconfigure_stream_resolution(
                &session,
                options,
                &mut sizing,
                next_resolution,
                ReconfigurePolicy::KeepActiveOnPrepareFailure,
                control,
                output,
                snapshots,
            )?;
        }
        // Output-rate changes belong to source admission and VideoToolbox properties.
        // Reconfiguring native-rate SCK supply would only disturb capture delivery.
        session
            .output
            .ivars()
            .frames
            .lock()
            .expect("capture state mutex poisoned")
            .refresh_if_requested(control, output)?;
        if last_metrics.elapsed() >= Duration::from_secs(1) {
            let state = session
                .output
                .ivars()
                .frames
                .lock()
                .expect("capture state mutex poisoned");
            let encoded = output.stats.encoded.load(Ordering::Acquire);
            let actual_fps = ((encoded.saturating_sub(last_encoded) as f64
                / last_metrics.elapsed().as_secs_f64())
                * 1_000.0) as u32;
            snapshots.send_modify(|snapshot| {
                snapshot.capture_arrivals = state.arrivals;
                snapshot.admission_skips = state.skips;
                snapshot.surface_drops = state.surface_drops;
                snapshot.conversions = state.conversions;
                snapshot.encoder_pressure_drops = state.encoder_pressure_drops;
                snapshot.submitted = output.stats.submitted.load(Ordering::Acquire);
                snapshot.encoded = encoded;
                snapshot.delivered = output.stats.delivered.load(Ordering::Acquire);
                snapshot.dropped = output
                    .stats
                    .dropped
                    .load(Ordering::Acquire)
                    .saturating_add(state.surface_drops)
                    .saturating_add(state.encoder_pressure_drops);
                snapshot.actual_fps_millihertz = actual_fps;
                let (encode_submit, encode_completion) = state.encoder.timings();
                snapshot.macos = ScreenShareMacosMetrics {
                    elapsed_us: micros(metrics_started.elapsed()),
                    applied_fps_millihertz: state.encoder.config().fps_millihertz,
                    capture_queue_depth: CAPTURE_QUEUE_DEPTH,
                    encoder_pending_frames: output.stats.pending.load(Ordering::Acquire),
                    encode_submit,
                    encode_completion,
                    ..state.metrics
                };
            });
            last_encoded = encoded;
            last_metrics = Instant::now();
        }
        std::thread::park_timeout(Duration::from_millis(20));
    }
    drop(session);
    drop(picker_session);
    output
        .error
        .lock()
        .expect("encoder error mutex poisoned")
        .take()
        .map_or(Ok(()), Err)
}

struct StreamSizing {
    resolution: VideoResolution,
    codec_config_epoch: CodecConfigEpoch,
}

impl StreamSizing {
    fn next_epoch(&self) -> Result<CodecConfigEpoch, MacCaptureError> {
        self.codec_config_epoch
            .get()
            .checked_add(1)
            .map(CodecConfigEpoch::new)
            .ok_or(MacCaptureError::InvalidConfiguration)
    }

    fn commit(&mut self, resolution: VideoResolution, epoch: CodecConfigEpoch) {
        self.resolution = resolution;
        self.codec_config_epoch = epoch;
    }
}

fn handle_mid_share_picker_event(
    event: PickerEvent,
    session: &NativeSession,
    options: MacCaptureOptions,
    sizing: &mut StreamSizing,
    control: &Control,
    output: &Arc<EncoderOutput>,
    snapshots: &watch::Sender<MacCaptureSnapshot>,
) -> Result<(), MacCaptureError> {
    match event {
        PickerEvent::FilterUpdated { filter } => {
            update_stream_filter(&session.stream, filter.as_filter(), control)?;
            let track_window_resize = is_window_filter(filter.as_filter());
            let next_resolution =
                resolution_from_filter(filter.as_filter(), options.max_resolution)?;
            {
                let mut frames = session
                    .output
                    .ivars()
                    .frames
                    .lock()
                    .expect("capture state mutex poisoned");
                frames.resize.set_tracking(track_window_resize);
            }
            if next_resolution != sizing.resolution {
                reconfigure_stream_resolution(
                    session,
                    options,
                    sizing,
                    next_resolution,
                    ReconfigurePolicy::Required,
                    control,
                    output,
                    snapshots,
                )?;
            } else {
                control.force_keyframe.store(true, Ordering::Release);
            }
            Ok(())
        }
        PickerEvent::Cancelled => {
            // Cancelling a mid-share repick from the menu bar keeps the active stream running.
            Ok(())
        }
        PickerEvent::Failed(error) => {
            tracing::warn!(%error, "mid-share content sharing picker update failed; keeping active capture");
            Ok(())
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReconfigurePolicy {
    Required,
    KeepActiveOnPrepareFailure,
}

#[allow(
    clippy::too_many_arguments,
    reason = "reconfigure needs the active native session, capture options, sizing state, target, policy, and channels"
)]
fn reconfigure_stream_resolution(
    session: &NativeSession,
    options: MacCaptureOptions,
    sizing: &mut StreamSizing,
    next_resolution: VideoResolution,
    policy: ReconfigurePolicy,
    control: &Control,
    output: &Arc<EncoderOutput>,
    snapshots: &watch::Sender<MacCaptureSnapshot>,
) -> Result<(), MacCaptureError> {
    if next_resolution == sizing.resolution {
        return Ok(());
    }
    let current_rate = {
        let frames = session
            .output
            .ivars()
            .frames
            .lock()
            .expect("capture state mutex poisoned");
        frames.encoder.config()
    };
    let next_epoch = sizing.next_epoch()?;
    let prepared = Encoder::open(
        EncoderConfig {
            codec: options.codec,
            resolution: next_resolution,
            bitrate_bps: current_rate.bitrate_bps,
            fps_millihertz: current_rate.fps_millihertz,
        },
        output.clone(),
        next_epoch,
    )
    .and_then(|encoder| SurfacePool::new(next_resolution).map(|surfaces| (encoder, surfaces)));
    let (next_encoder, next_surfaces) = match prepared {
        Ok(prepared) => prepared,
        Err(error) if policy == ReconfigurePolicy::KeepActiveOnPrepareFailure => {
            tracing::warn!(
                width = next_resolution.width(),
                height = next_resolution.height(),
                %error,
                "failed to prepare encoder for resized macOS window; keeping active stream resolution"
            );
            session
                .output
                .ivars()
                .frames
                .lock()
                .expect("capture state mutex poisoned")
                .resize
                .mark_rejected(next_resolution);
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    // Install the new encoder and surface pool BEFORE updating SCStreamConfiguration so the very
    // first frame emitted at `next_resolution` is never skipped (critical for static windows that
    // stop repainting right after a resize). Any trailing old-size frames arriving during the brief
    // SCStream transition are cleanly skipped by the pixel-buffer dimension guard in `accept`.
    {
        let mut frames = session
            .output
            .ivars()
            .frames
            .lock()
            .expect("capture state mutex poisoned");
        frames.encoder.complete()?;
        frames.encoder = next_encoder;
        frames.surfaces = next_surfaces;
        frames.latest = None;
        frames.resize.set_current(next_resolution);
        control.force_keyframe.store(true, Ordering::Release);
    }
    let next_config = stream_configuration(next_resolution, options.shows_cursor);
    update_stream_configuration(&session.stream, &next_config, control)?;
    sizing.commit(next_resolution, next_epoch);
    snapshots.send_modify(|snapshot| {
        snapshot.resolution = Some(next_resolution);
    });
    tracing::info!(
        width = next_resolution.width(),
        height = next_resolution.height(),
        codec_config_epoch = next_epoch.get(),
        "reconfigured macOS screen-share stream resolution"
    );
    Ok(())
}

#[allow(
    unsafe_code,
    reason = "apply an updated SCContentFilter on the live SCStream via its completion block"
)]
fn update_stream_filter(
    stream: &SCStream,
    filter: &SCContentFilter,
    control: &Control,
) -> Result<(), MacCaptureError> {
    let (tx, rx) = sync_mpsc::sync_channel(1);
    let block = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: SCK supplies null or a valid borrowed NSError for this completion invocation.
        let result = unsafe { error.as_ref() }
            .map_or(Ok(()), |error| Err(native_error("filter update", error)));
        let _ = tx.try_send(result);
    });
    // SAFETY: SCK copies the completion block; filter and stream remain retained for this call.
    unsafe {
        stream.updateContentFilter_completionHandler(filter, Some(&block));
    }
    wait_completion(&rx, control, Duration::from_secs(10))?
}

#[allow(
    unsafe_code,
    reason = "apply an updated SCStreamConfiguration on the live SCStream via its completion block"
)]
fn update_stream_configuration(
    stream: &SCStream,
    config: &SCStreamConfiguration,
    control: &Control,
) -> Result<(), MacCaptureError> {
    let (tx, rx) = sync_mpsc::sync_channel(1);
    let block = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: SCK supplies null or a valid borrowed NSError for this completion invocation.
        let result = unsafe { error.as_ref() }.map_or(Ok(()), |error| {
            Err(native_error("configuration update", error))
        });
        let _ = tx.try_send(result);
    });
    // SAFETY: SCK copies the completion block; config and stream remain retained for this call.
    unsafe {
        stream.updateConfiguration_completionHandler(config, Some(&block));
    }
    wait_completion(&rx, control, Duration::from_secs(10))?
}

#[allow(
    unsafe_code,
    reason = "SCK is stopped and its serial output queue drained before callback ivars and encoders are released"
)]
impl Drop for NativeSession {
    fn drop(&mut self) {
        self.output
            .ivars()
            .output
            .stopped
            .store(true, Ordering::Release);
        let (tx, rx) = sync_mpsc::sync_channel(1);
        let completion = RcBlock::new(move |_: *mut NSError| {
            let _ = tx.try_send(());
        });
        // SAFETY: retained stream and callback context remain alive throughout stop/removal/drain.
        unsafe {
            self.stream
                .stopCaptureWithCompletionHandler(Some(&completion));
            let _ = rx.recv_timeout(Duration::from_secs(3));
            let _ = self.stream.removeStreamOutput_type_error(
                ProtocolObject::from_ref(&*self.output),
                SCStreamOutputType::Screen,
            );
        }
        self.queue.exec_sync(|| {});
    }
}

#[allow(
    unsafe_code,
    reason = "retrieve an immutable SCK source snapshot through its copied completion block"
)]
fn shareable_content(control: &Control) -> Result<Retained<SCShareableContent>, MacCaptureError> {
    let (tx, rx) = sync_mpsc::sync_channel(1);
    let completion = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            // SAFETY: SCK's completion supplies valid borrowed immutable content/error objects; retain
            // the content snapshot before the callback returns. It has no main-thread affinity and
            // is consumed exactly once by the native owner; mutable stream state is never sent here.
            let result = unsafe {
                if let Some(error) = error.as_ref() {
                    Err(native_error("source inventory", error))
                } else {
                    Retained::retain(content).ok_or(MacCaptureError::SourceUnavailable)
                }
            };
            let _ = tx.try_send(result);
        },
    );
    // SAFETY: the copied block owns its sender even if cancellation drops the receiving owner.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(false, false, &completion)
    };
    wait_completion(&rx, control, Duration::from_secs(10))?
}

fn wait_completion<T>(
    rx: &sync_mpsc::Receiver<T>,
    control: &Control,
    limit: Duration,
) -> Result<T, MacCaptureError> {
    let deadline = Instant::now() + limit;
    loop {
        if control.cancelled.load(Ordering::Acquire) {
            return Err(MacCaptureError::Cancelled);
        }
        if Instant::now() >= deadline {
            return Err(MacCaptureError::Timeout);
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(value) => return Ok(value),
            Err(sync_mpsc::RecvTimeoutError::Timeout) => {}
            Err(sync_mpsc::RecvTimeoutError::Disconnected) => {
                return Err(MacCaptureError::Cancelled);
            }
        }
    }
}

#[allow(
    unsafe_code,
    reason = "resolve only exact validated native identities against a fresh immutable SCK inventory"
)]
fn resolve_source(
    content: &SCShareableContent,
    options: MacCaptureOptions,
) -> Result<(Retained<SCContentFilter>, VideoResolution), MacCaptureError> {
    // SAFETY: inventory objects are retained for all lookups and filter initialization; no arbitrary
    // identifier creates a filter. Missing identity or mismatched window owner always fails closed.
    unsafe {
        match options.source {
            ScreenShareSource::SystemPicker
            | ScreenShareSource::WindowsDisplay { .. }
            | ScreenShareSource::WindowsWindow { .. } => Err(MacCaptureError::SourceUnavailable),
            ScreenShareSource::Display { display_id } => {
                let displays = content.displays();
                let display = (0..displays.count())
                    .map(|index| displays.objectAtIndex(index))
                    .find(|display| display.displayID() == display_id.get())
                    .ok_or(MacCaptureError::SourceUnavailable)?;
                let width = u32::try_from(CGDisplayPixelsWide(display_id.get()))
                    .map_err(|_| MacCaptureError::InvalidConfiguration)?;
                let height = u32::try_from(CGDisplayPixelsHigh(display_id.get()))
                    .map_err(|_| MacCaptureError::InvalidConfiguration)?;
                let filter = SCContentFilter::initWithDisplay_excludingWindows(
                    SCContentFilter::alloc(),
                    &display,
                    &NSArray::new(),
                );
                Ok((
                    filter,
                    fit_resolution(width, height, options.max_resolution)?,
                ))
            }
            ScreenShareSource::Window {
                window_id,
                owner_pid,
            } => {
                let windows = content.windows();
                let window = (0..windows.count())
                    .map(|index| windows.objectAtIndex(index))
                    .find(|window| {
                        window.windowID() == window_id.get()
                            && window.owningApplication().is_some_and(|app| {
                                u32::try_from(app.processID()).ok() == Some(owner_pid.get())
                            })
                    })
                    .ok_or(MacCaptureError::SourceUnavailable)?;
                let filter = SCContentFilter::initWithDesktopIndependentWindow(
                    SCContentFilter::alloc(),
                    &window,
                );
                let scale = if objc2::available!(macos = 14.0) {
                    f64::from(filter.pointPixelScale())
                } else {
                    let displays = content.displays();
                    (0..displays.count())
                        .map(|index| displays.objectAtIndex(index))
                        .map(|display| {
                            CGDisplayPixelsWide(display.displayID()) as f64
                                / display.frame().size.width.max(1.0)
                        })
                        .fold(1.0_f64, f64::max)
                };
                let rect = window.frame();
                let width = (rect.size.width * scale).round();
                let height = (rect.size.height * scale).round();
                if !width.is_finite()
                    || !height.is_finite()
                    || width <= 0.0
                    || height <= 0.0
                    || width > 32_768.0
                    || height > 32_768.0
                {
                    return Err(MacCaptureError::SourceUnavailable);
                }
                Ok((
                    filter,
                    fit_resolution(width as u32, height as u32, options.max_resolution)?,
                ))
            }
        }
    }
}

#[allow(
    unsafe_code,
    reason = "configure ScreenCaptureKit with bounded NV12 output and explicit cursor/audio policy"
)]
fn stream_configuration(
    resolution: VideoResolution,
    shows_cursor: bool,
) -> Retained<SCStreamConfiguration> {
    // SAFETY: fresh configuration with validated sizes and a fixed bounded source queue.
    unsafe {
        let config = SCStreamConfiguration::new();
        config.setWidth(resolution.width() as usize);
        config.setHeight(resolution.height() as usize);
        // SCK's interval-limited path skipped refreshes in the controlled 60-Hz A/B/A
        // probe. Request native display updates; source-PTS admission bounds the work
        // sent to the encoder without a timer, retained source queue, or rewritten PTS.
        // https://developer.apple.com/documentation/screencapturekit/scstreamconfiguration/minimumframeinterval
        config.setMinimumFrameInterval(kCMTimeZero);
        config.setPixelFormat(PIXEL_FORMAT);
        // Static CF strings outlive this unretained property. Convert wide-gamut displays to
        // the sender's explicit SDR/709 contract instead of tagging display-native colors as SDR.
        config.setColorSpaceName(kCGColorSpaceITUR_709);
        config.setColorMatrix(kCVImageBufferYCbCrMatrix_ITU_R_709_2);
        config.setShowsCursor(shows_cursor);
        config.setQueueDepth(CAPTURE_QUEUE_DEPTH as isize);
        config.setScalesToFit(true);
        if objc2::available!(macos = 14.0) {
            config.setPreservesAspectRatio(true);
            config.setCaptureResolution(SCCaptureResolutionType::Best);
        }
        if objc2::available!(macos = 13.0) {
            config.setCapturesAudio(false);
        }
        config
    }
}

pub(crate) fn native_error(operation: &'static str, error: &NSError) -> MacCaptureError {
    match error.code() {
        -3801 => MacCaptureError::PermissionDenied,
        -3813 | -3814 | -3815 | -3817 | -3821 => MacCaptureError::SourceUnavailable,
        code => MacCaptureError::Platform {
            operation,
            status: code as i64,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_output_registers_and_allocates_without_capture_permission() {
        // Exercise the production Objective-C class registration, including its
        // complete ivar layout, without starting capture or allocating an encoder.
        autoreleasepool(|_| {
            let output = NativeOutput::alloc();
            assert!(!objc2::rc::Allocated::as_ptr(&output).is_null());
        });
    }

    #[test]
    #[allow(
        unsafe_code,
        reason = "read fresh SCK configurations without capturing user content"
    )]
    fn streaming_configuration_uses_native_rate_and_bounded_apple_queue_policy() {
        if !objc2::available!(macos = 12.3) {
            return;
        }
        let resolution = VideoResolution::new(1728, 1116).expect("resolution");
        for _ in 0..32 {
            for shows_cursor in [false, true] {
                let config = stream_configuration(resolution, shows_cursor);
                // SAFETY: all property getters operate on this live retained configuration.
                unsafe {
                    assert_eq!(config.minimumFrameInterval(), kCMTimeZero);
                    assert_eq!(config.queueDepth(), 5);
                    assert_eq!(config.pixelFormat(), PIXEL_FORMAT);
                    assert_eq!((config.width(), config.height()), (1728, 1116));
                    assert_eq!(config.showsCursor(), shows_cursor);
                    if objc2::available!(macos = 13.0) {
                        assert!(!config.capturesAudio());
                    }
                    if objc2::available!(macos = 14.0) {
                        assert!(config.preservesAspectRatio());
                        assert_eq!(config.captureResolution(), SCCaptureResolutionType::Best);
                    }
                }
            }
        }
    }

    #[test]
    fn stream_sizing_advances_epoch_monotonically_and_rejects_overflow() {
        let initial = VideoResolution::new(1280, 720).expect("initial");
        let resized = VideoResolution::new(1600, 900).expect("resized");
        let mut sizing = StreamSizing {
            resolution: initial,
            codec_config_epoch: CodecConfigEpoch::INITIAL,
        };
        let next_epoch = sizing.next_epoch().expect("increment epoch");
        assert_eq!(next_epoch, CodecConfigEpoch::new(1));
        sizing.commit(resized, next_epoch);
        assert_eq!(sizing.resolution, resized);
        assert_eq!(sizing.codec_config_epoch, CodecConfigEpoch::new(1));

        let saturated = StreamSizing {
            resolution: resized,
            codec_config_epoch: CodecConfigEpoch::new(u32::MAX),
        };
        assert_eq!(
            saturated.next_epoch(),
            Err(MacCaptureError::InvalidConfiguration)
        );
    }

    #[test]
    #[allow(
        unsafe_code,
        reason = "read the immutable host clock and convert its documented native units"
    )]
    fn display_time_conversion_uses_the_host_clock_not_a_guessed_mach_timescale() {
        // SAFETY: host time is a process-independent monotonic clock; no screen permission needed.
        unsafe {
            let host = CMClock::host_time_clock().time();
            let ticks = CMClock::convert_host_time_to_system_units(host);
            let round_trip = CMClock::make_host_time_from_system_units(ticks);
            let before = timestamp_micros(host).expect("numeric host time");
            let after = timestamp_micros(round_trip).expect("numeric converted time");
            assert!(before.abs_diff(after) <= 1);
        }
    }

    #[test]
    fn only_complete_status_is_an_image_and_idle_is_not_a_drop() {
        let mut metrics = ScreenShareMacosMetrics::default();
        assert_eq!(
            record_frame_status(&mut metrics, Some(SCFrameStatus::Complete.0 as i64)),
            Ok(true)
        );
        for status in [
            SCFrameStatus::Idle,
            SCFrameStatus::Blank,
            SCFrameStatus::Suspended,
            SCFrameStatus::Started,
        ] {
            assert_eq!(
                record_frame_status(&mut metrics, Some(status.0 as i64)),
                Ok(false)
            );
        }
        for status in [None, Some(-1), Some(99)] {
            assert_eq!(record_frame_status(&mut metrics, status), Ok(false));
        }
        assert_eq!(
            record_frame_status(&mut metrics, Some(SCFrameStatus::Stopped.0 as i64)),
            Err(MacCaptureError::SourceUnavailable)
        );
        assert_eq!(
            (
                metrics.complete_frames,
                metrics.idle_frames,
                metrics.blank_frames,
                metrics.suspended_frames
            ),
            (1, 1, 1, 1)
        );
        assert_eq!(
            (
                metrics.started_frames,
                metrics.stopped_frames,
                metrics.other_frames,
                metrics.missing_image_frames
            ),
            (1, 1, 3, 0)
        );
    }
}

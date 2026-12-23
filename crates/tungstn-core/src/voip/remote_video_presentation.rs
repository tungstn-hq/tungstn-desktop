//! Nonblocking macOS transport for decoded native remote-video frames.

#![allow(
    unsafe_code,
    reason = "CoreVideo IOSurface access and Mach message ownership are isolated in this platform adapter"
)]

use std::{
    collections::VecDeque,
    env,
    ffi::CString,
    mem::size_of,
    sync::{
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use livekit::webrtc::video_frame::{BoxVideoFrame, VideoRotation};
use mach2::{
    bootstrap::{BOOTSTRAP_SUCCESS, bootstrap_look_up, bootstrap_port},
    kern_return::KERN_SUCCESS,
    mach_port::mach_port_deallocate,
    mach_time::{mach_continuous_time, mach_timebase_info, mach_timebase_info_data_t},
    message::{
        MACH_MSG_TYPE_COPY_SEND, MACH_MSGH_BITS, MACH_MSGH_BITS_COMPLEX, MACH_SEND_MSG,
        MACH_SEND_TIMEOUT, mach_msg, mach_msg_body_t, mach_msg_header_t,
        mach_msg_port_descriptor_t,
    },
    port::{MACH_PORT_NULL, mach_port_t},
    traps::mach_task_self,
};
use tungstn_media_presentation_protocol::{
    PRESENTATION_MAX_RENDER_LEAD_US, PRESENTATION_NONCE_SIZE, PresentationFrameDescriptor,
    PresentationFrameMetadata, PresentationPreparationPath, format_pixel_format_fourcc,
};

use super::remote_video_surface_preparation::{
    MacPresentationSurfacePreparer, PreparedPresentationSurface, SurfacePreparationErrorKind,
};

const FRAME_MESSAGE_ID: i32 = 0x5450_4631;
const SERVICE_ENV: &str = "TUNGSTN_PRESENTATION_MACH_SERVICE";
const WORKER_MAX_PENDING_FRAMES: usize = 2;
const WORKER_TELEMETRY_INTERVAL: Duration = Duration::from_secs(5);
const MAX_REASONABLE_RENDER_LATENESS_US: i64 = 1_000_000;

#[repr(C)]
struct FrameMessage {
    header: mach_msg_header_t,
    body: mach_msg_body_t,
    surface: mach_msg_port_descriptor_t,
    descriptor: PresentationFrameDescriptor,
}

#[derive(Clone, Default)]
pub(super) struct NativeRemoteVideoPresenter {
    sender: Option<Arc<MacPresentationSender>>,
}

impl NativeRemoteVideoPresenter {
    pub(super) fn from_environment() -> Self {
        let Ok(service_name) = env::var(SERVICE_ENV) else {
            return Self::default();
        };
        let Some(nonce) = crate::desktop_bootstrap::presentation_nonce() else {
            tracing::warn!("native macOS presentation nonce is unavailable");
            return Self::default();
        };
        match MacPresentationSender::connect(&service_name, nonce) {
            Ok(sender) => {
                tracing::info!(
                    service_name,
                    "native macOS presentation transport connected"
                );
                Self {
                    sender: Some(Arc::new(sender)),
                }
            }
            Err(error) => {
                tracing::warn!(%error, "native macOS presentation transport is unavailable");
                Self::default()
            }
        }
    }

    pub(super) fn worker(&self, track_sid: String) -> NativeRemoteVideoPresentationWorker {
        self.sender
            .as_ref()
            .map_or_else(NativeRemoteVideoPresentationWorker::default, |sender| {
                NativeRemoteVideoPresentationWorker::new(Arc::clone(sender), track_sid)
            })
    }
}

/// Decouples decoded-frame consumption from software upload and presentation transport.
///
/// At most two waiting frames are retained in addition to the frame currently being uploaded.
/// Replacing the oldest waiting frame keeps latency bounded when conversion temporarily falls
/// behind.
#[derive(Clone, Default)]
pub(super) struct NativeRemoteVideoPresentationWorker {
    inner: Option<Arc<PresentationWorkerInner>>,
}

impl NativeRemoteVideoPresentationWorker {
    fn new(sender: Arc<MacPresentationSender>, track_sid: String) -> Self {
        let shared = Arc::new(PresentationWorkerShared::default());
        let worker_shared = Arc::clone(&shared);
        let worker_track_sid = track_sid.clone();
        let worker_sender = Arc::clone(&sender);
        let thread = thread::Builder::new()
            .name("remote-video-upload".to_owned())
            .spawn(move || {
                presentation_worker_loop(worker_sender, worker_track_sid, worker_shared);
            });

        match thread {
            Ok(thread) => Self {
                inner: Some(Arc::new(PresentationWorkerInner {
                    sender,
                    shared,
                    thread: Mutex::new(Some(thread)),
                })),
            },
            Err(error) => {
                tracing::warn!(%error, track_sid, "native macOS presentation worker failed to start");
                Self::default()
            }
        }
    }

    pub(super) fn submit(&self, frame: BoxVideoFrame) {
        let Some(inner) = &self.inner else {
            return;
        };
        let mut state = inner.shared.lock_state();
        if state.closed {
            return;
        }
        let token = inner.sender.next_frame_token();
        let timing = PresentationTiming::from_webrtc_deadline(frame.timestamp_us);
        state.submitted = state.submitted.saturating_add(1);
        if state.pending.len() >= WORKER_MAX_PENDING_FRAMES {
            state.pending.pop_front();
            state.replaced = state.replaced.saturating_add(1);
        }
        state.pending.push_back(PresentationWorkerFrame {
            frame,
            timing,
            token,
        });
        drop(state);
        inner.shared.ready.notify_one();
    }

    pub(super) fn close(&self) {
        let Some(inner) = &self.inner else {
            return;
        };
        let mut state = inner.shared.lock_state();
        state.closed = true;
        state.pending.clear();
        drop(state);
        inner.shared.ready.notify_one();
    }
}

struct PresentationWorkerInner {
    sender: Arc<MacPresentationSender>,
    shared: Arc<PresentationWorkerShared>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl Drop for PresentationWorkerInner {
    fn drop(&mut self) {
        {
            let mut state = self.shared.lock_state();
            state.closed = true;
            state.pending.clear();
        }
        self.shared.ready.notify_one();
        let thread = self
            .thread
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(thread) = thread {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
struct PresentationWorkerShared {
    state: Mutex<PresentationWorkerState>,
    ready: Condvar,
}

impl PresentationWorkerShared {
    fn lock_state(&self) -> MutexGuard<'_, PresentationWorkerState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[derive(Default)]
struct PresentationWorkerState {
    closed: bool,
    pending: VecDeque<PresentationWorkerFrame>,
    replaced: u64,
    submitted: u64,
}

struct PresentationWorkerFrame {
    frame: BoxVideoFrame,
    timing: PresentationTiming,
    token: u64,
}

#[derive(Clone, Copy)]
struct PresentationTiming {
    decode_output_monotonic_us: i64,
    decode_output_epoch_us: i64,
    decode_output_webrtc_clock_us: i64,
    render_lead_us: i64,
    render_deadline_epoch_us: i64,
    webrtc_render_deadline_us: i64,
}

impl PresentationTiming {
    fn from_webrtc_deadline(webrtc_render_deadline_us: i64) -> Self {
        let decode_output_epoch_us = unix_time_us();
        let decode_output_monotonic_us = macos_continuous_time_us();
        let decode_output_webrtc_clock_us = livekit::webrtc::native::time_micros();
        let render_lead_us =
            webrtc_render_deadline_us.saturating_sub(decode_output_webrtc_clock_us);
        let render_deadline_epoch_us = if webrtc_render_deadline_us > 0
            && (-MAX_REASONABLE_RENDER_LATENESS_US..=PRESENTATION_MAX_RENDER_LEAD_US)
                .contains(&render_lead_us)
        {
            decode_output_epoch_us.saturating_add(render_lead_us)
        } else {
            // A missing or discontinuous WebRTC deadline must not create an
            // unbounded renderer queue. Present it at the next compositor tick.
            decode_output_epoch_us
        };
        Self {
            decode_output_monotonic_us,
            decode_output_epoch_us,
            decode_output_webrtc_clock_us,
            render_lead_us,
            render_deadline_epoch_us,
            webrtc_render_deadline_us,
        }
    }
}

fn presentation_worker_loop(
    sender: Arc<MacPresentationSender>,
    track_sid: String,
    shared: Arc<PresentationWorkerShared>,
) {
    let mut telemetry = PresentationWorkerTelemetry::new();
    let mut surface_preparer = MacPresentationSurfacePreparer::new();
    let mut last_preparation_error = None;
    loop {
        let frame = {
            let mut state = shared.lock_state();
            while state.pending.is_empty() && !state.closed {
                state = shared
                    .ready
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            if state.closed {
                break;
            }
            state.pending.pop_front()
        };
        let Some(queued) = frame else {
            continue;
        };

        let started_at = Instant::now();
        let prepared = match surface_preparer.prepare(&track_sid, &queued.frame) {
            Ok(prepared) => {
                last_preparation_error = None;
                prepared
            }
            Err(error) => {
                let error_kind = error.kind();
                telemetry.record_preparation_failure(started_at.elapsed(), error_kind);
                if last_preparation_error != Some(error_kind) {
                    last_preparation_error = Some(error_kind);
                    tracing::warn!(%error, track_sid, ?error_kind, "native macOS surface preparation rejected a frame");
                }
                telemetry.maybe_report(&track_sid, &shared);
                continue;
            }
        };
        let preparation_path = prepared.preparation_path();
        let preparation_duration = prepared.preparation_duration();
        let result = sender.send(
            &track_sid,
            &queued.frame,
            queued.token,
            queued.timing,
            &prepared,
        );
        telemetry.record(
            started_at.elapsed(),
            result.is_ok(),
            preparation_path,
            preparation_duration,
        );
        match result {
            Ok(()) => surface_preparer.retain_after_send(prepared),
            Err(error) => {
                if !sender.warned_send_failure.swap(true, Ordering::Relaxed) {
                    tracing::warn!(%error, track_sid, "native macOS video presentation failed");
                }
            }
        }
        telemetry.maybe_report(&track_sid, &shared);
    }
    telemetry.report(&track_sid, &shared);
}

struct PresentationWorkerTelemetry {
    cpu_upload: u64,
    direct: u64,
    failed: u64,
    format_rejected: u64,
    max_upload: Duration,
    max_native_transfer: Duration,
    native_transfer: u64,
    pool_exhausted: u64,
    presented: u64,
    started_at: Instant,
    submitted_baseline: u64,
    replaced_baseline: u64,
    total_upload: Duration,
    total_native_transfer: Duration,
    transfer_failed: u64,
}

impl PresentationWorkerTelemetry {
    fn new() -> Self {
        Self {
            cpu_upload: 0,
            direct: 0,
            failed: 0,
            format_rejected: 0,
            max_upload: Duration::ZERO,
            max_native_transfer: Duration::ZERO,
            native_transfer: 0,
            pool_exhausted: 0,
            presented: 0,
            started_at: Instant::now(),
            submitted_baseline: 0,
            replaced_baseline: 0,
            total_upload: Duration::ZERO,
            total_native_transfer: Duration::ZERO,
            transfer_failed: 0,
        }
    }

    fn record(
        &mut self,
        elapsed: Duration,
        succeeded: bool,
        preparation_path: PresentationPreparationPath,
        preparation_duration: Duration,
    ) {
        self.presented = self.presented.saturating_add(1);
        self.total_upload = self.total_upload.saturating_add(elapsed);
        self.max_upload = self.max_upload.max(elapsed);
        match preparation_path {
            PresentationPreparationPath::Direct => {
                self.direct = self.direct.saturating_add(1);
            }
            PresentationPreparationPath::NativePixelTransfer => {
                self.native_transfer = self.native_transfer.saturating_add(1);
                self.total_native_transfer = self
                    .total_native_transfer
                    .saturating_add(preparation_duration);
                self.max_native_transfer = self.max_native_transfer.max(preparation_duration);
            }
            PresentationPreparationPath::CpuUpload => {
                self.cpu_upload = self.cpu_upload.saturating_add(1);
            }
        }
        if !succeeded {
            self.failed = self.failed.saturating_add(1);
        }
    }

    fn record_preparation_failure(
        &mut self,
        elapsed: Duration,
        error_kind: SurfacePreparationErrorKind,
    ) {
        self.record(
            elapsed,
            false,
            PresentationPreparationPath::Direct,
            Duration::ZERO,
        );
        self.direct = self.direct.saturating_sub(1);
        match error_kind {
            SurfacePreparationErrorKind::FormatRejection => {
                self.format_rejected = self.format_rejected.saturating_add(1);
            }
            SurfacePreparationErrorKind::PoolExhaustion => {
                self.pool_exhausted = self.pool_exhausted.saturating_add(1);
            }
            SurfacePreparationErrorKind::TransferFailure => {
                self.transfer_failed = self.transfer_failed.saturating_add(1);
            }
            SurfacePreparationErrorKind::Other => {}
        }
    }

    fn maybe_report(&mut self, track_sid: &str, shared: &PresentationWorkerShared) {
        if self.started_at.elapsed() >= WORKER_TELEMETRY_INTERVAL {
            self.report(track_sid, shared);
        }
    }

    fn report(&mut self, track_sid: &str, shared: &PresentationWorkerShared) {
        if self.presented == 0 {
            return;
        }
        let elapsed = self.started_at.elapsed();
        let state = shared.lock_state();
        let submitted = state.submitted.saturating_sub(self.submitted_baseline);
        let replaced = state.replaced.saturating_sub(self.replaced_baseline);
        self.submitted_baseline = state.submitted;
        self.replaced_baseline = state.replaced;
        drop(state);

        let average_upload_ms =
            self.total_upload.as_secs_f64() * 1_000.0 / self.presented.max(1) as f64;
        let average_native_transfer_ms =
            self.total_native_transfer.as_secs_f64() * 1_000.0 / self.native_transfer.max(1) as f64;
        tracing::debug!(
            track_sid,
            elapsed_ms = elapsed.as_secs_f64() * 1_000.0,
            submitted,
            presented = self.presented,
            replaced,
            failed = self.failed,
            direct = self.direct,
            native_transfer = self.native_transfer,
            cpu_upload = self.cpu_upload,
            format_rejected = self.format_rejected,
            pool_exhausted = self.pool_exhausted,
            transfer_failed = self.transfer_failed,
            average_upload_ms,
            max_upload_ms = self.max_upload.as_secs_f64() * 1_000.0,
            average_native_transfer_ms,
            max_native_transfer_ms = self.max_native_transfer.as_secs_f64() * 1_000.0,
            "native macOS presentation worker cadence"
        );
        self.cpu_upload = 0;
        self.direct = 0;
        self.failed = 0;
        self.format_rejected = 0;
        self.max_upload = Duration::ZERO;
        self.max_native_transfer = Duration::ZERO;
        self.native_transfer = 0;
        self.pool_exhausted = 0;
        self.presented = 0;
        self.started_at = Instant::now();
        self.total_upload = Duration::ZERO;
        self.total_native_transfer = Duration::ZERO;
        self.transfer_failed = 0;
    }
}

struct MacPresentationSender {
    destination: mach_port_t,
    nonce: [u8; PRESENTATION_NONCE_SIZE],
    next_token: AtomicU64,
    presentation_epoch: u64,
    reported_frame_sent: AtomicBool,
    warned_send_failure: AtomicBool,
}

impl MacPresentationSender {
    fn connect(service_name: &str, nonce: [u8; PRESENTATION_NONCE_SIZE]) -> Result<Self, String> {
        let service_name = CString::new(service_name)
            .map_err(|_| "invalid presentation Mach service name".to_owned())?;
        let mut destination = MACH_PORT_NULL;
        // SAFETY: The system initializes `bootstrap_port`; the NUL-terminated service name
        // and writable port output remain alive for the synchronous lookup.
        let result = unsafe {
            bootstrap_look_up(bootstrap_port, service_name.as_ptr(), &raw mut destination)
        };
        if result != BOOTSTRAP_SUCCESS as i32 || destination == MACH_PORT_NULL {
            return Err(format!("Mach service lookup failed with status {result}"));
        }
        Ok(Self {
            destination,
            nonce,
            next_token: AtomicU64::new(1),
            presentation_epoch: new_presentation_epoch(),
            reported_frame_sent: AtomicBool::new(false),
            warned_send_failure: AtomicBool::new(false),
        })
    }

    fn next_frame_token(&self) -> u64 {
        self.next_token.fetch_add(1, Ordering::Relaxed).max(1)
    }

    fn send(
        &self,
        track_sid: &str,
        frame: &BoxVideoFrame,
        token: u64,
        timing: PresentationTiming,
        prepared: &PreparedPresentationSurface<'_>,
    ) -> Result<(), String> {
        let surface = prepared.surface();
        let pixel_format = prepared.pixel_format();
        let expected_surface_format = pixel_format.surface_fourcc();
        let actual_surface_format = surface.pixel_format();
        if actual_surface_format != expected_surface_format {
            return Err(format!(
                "refusing to send IOSurface format {} as {}",
                format_pixel_format_fourcc(actual_surface_format),
                format_pixel_format_fourcc(expected_surface_format)
            ));
        }
        let width = usize::try_from(frame.buffer.width())
            .map_err(|_| "decoded frame width is unsupported".to_owned())?;
        let height = usize::try_from(frame.buffer.height())
            .map_err(|_| "decoded frame height is unsupported".to_owned())?;
        if surface.width() != width || surface.height() != height {
            return Err(format!(
                "refusing to send IOSurface dimensions {}x{} for frame {width}x{height}",
                surface.width(),
                surface.height()
            ));
        }
        let descriptor = PresentationFrameDescriptor::new(PresentationFrameMetadata {
            track_id: track_sid,
            frame_token: token,
            pixel_format,
            source_pixel_format: prepared.source_pixel_format(),
            preparation_path: prepared.preparation_path(),
            preparation_duration_us: u32::try_from(prepared.preparation_duration().as_micros())
                .unwrap_or(u32::MAX),
            width: frame.buffer.width(),
            height: frame.buffer.height(),
            rotation_degrees: rotation_degrees(frame.rotation),
            webrtc_render_deadline_us: timing.webrtc_render_deadline_us,
            decode_output_webrtc_clock_us: timing.decode_output_webrtc_clock_us,
            render_lead_us: timing.render_lead_us,
            decode_output_monotonic_us: timing.decode_output_monotonic_us,
            render_deadline_epoch_us: timing.render_deadline_epoch_us,
            decode_output_epoch_us: timing.decode_output_epoch_us,
            presentation_epoch: self.presentation_epoch,
            nonce: self.nonce,
        })
        .map_err(|error| format!("invalid presentation frame: {error:?}"))?;
        let surface_port = surface.create_mach_port();
        if surface_port == MACH_PORT_NULL {
            return Err("IOSurface Mach port creation failed".to_owned());
        }
        let mut message = FrameMessage {
            header: mach_msg_header_t {
                msgh_bits: MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, 0) | MACH_MSGH_BITS_COMPLEX,
                msgh_size: u32::try_from(size_of::<FrameMessage>())
                    .map_err(|_| "presentation message is too large".to_owned())?,
                msgh_remote_port: self.destination,
                msgh_local_port: MACH_PORT_NULL,
                msgh_voucher_port: MACH_PORT_NULL,
                msgh_id: FRAME_MESSAGE_ID,
            },
            body: mach_msg_body_t {
                msgh_descriptor_count: 1,
            },
            surface: mach_msg_port_descriptor_t::new(surface_port, MACH_MSG_TYPE_COPY_SEND),
            descriptor,
        };
        // SAFETY: `FrameMessage` is repr(C), starts with this header, and has the
        // declared size and port-descriptor layout. Both send rights
        // remain owned here; COPY_SEND copies them during this synchronous send.
        let result = unsafe {
            mach_msg(
                &raw mut message.header,
                MACH_SEND_MSG | MACH_SEND_TIMEOUT,
                message.header.msgh_size,
                0,
                MACH_PORT_NULL,
                0,
                MACH_PORT_NULL,
            )
        };
        // SAFETY: `create_mach_port` returned this task's owned send right. COPY_SEND
        // does not consume it, so release it once whether the send succeeded or failed.
        unsafe {
            mach_port_deallocate(mach_task_self(), surface_port);
        }
        if result != KERN_SUCCESS {
            return Err(format!("Mach frame send failed with status {result}"));
        }
        if !self.reported_frame_sent.swap(true, Ordering::Relaxed) {
            tracing::info!(
                track_sid,
                width = frame.buffer.width(),
                height = frame.buffer.height(),
                ?pixel_format,
                source_pixel_format = %format_pixel_format_fourcc(prepared.source_pixel_format()),
                surface_pixel_format = %format_pixel_format_fourcc(actual_surface_format),
                preparation_path = ?prepared.preparation_path(),
                "native macOS presentation transport sent its first frame"
            );
        }
        Ok(())
    }
}

fn new_presentation_epoch() -> u64 {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos() as u64);
    (time ^ u64::from(std::process::id()).rotate_left(32)).max(1)
}

fn unix_time_us() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_micros()).ok())
        .unwrap_or_default()
}

fn macos_continuous_time_us() -> i64 {
    static TIMEBASE: OnceLock<mach_timebase_info_data_t> = OnceLock::new();
    let timebase = TIMEBASE.get_or_init(|| {
        let mut info = mach_timebase_info_data_t::default();
        // SAFETY: `info` is a writable, correctly aligned output for this synchronous call.
        let result = unsafe { mach_timebase_info(&raw mut info) };
        if result != KERN_SUCCESS || info.denom == 0 {
            return mach_timebase_info_data_t { numer: 1, denom: 1 };
        }
        info
    });
    // SAFETY: This system clock query takes no pointers and has no caller preconditions.
    let ticks = unsafe { mach_continuous_time() };
    let nanos =
        u128::from(ticks).saturating_mul(u128::from(timebase.numer)) / u128::from(timebase.denom);
    i64::try_from(nanos / 1_000).unwrap_or(i64::MAX)
}

impl Drop for MacPresentationSender {
    fn drop(&mut self) {
        // SAFETY: A successful bootstrap lookup gave this instance one send right in
        // the current task; sends only copy it, and Drop releases it exactly once.
        unsafe {
            mach_port_deallocate(mach_task_self(), self.destination);
        }
    }
}

fn rotation_degrees(rotation: VideoRotation) -> u32 {
    rotation as u32
}

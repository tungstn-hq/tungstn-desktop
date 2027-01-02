//! One native thread owns WGC, the D3D11 context, and the active hardware encoder (`Nvenc` or
//! Media Foundation MFT). Only bounded encoded output, controls, and low-frequency snapshots cross
//! that boundary.
//!
//! Pure-Rust display color transitions and Optimus startup fallback decisions live at module scope
//! under `#[cfg(any(target_os = "windows", test))]` so Linux CI verifies every fallback and
//! quarantine policy branch without a GPU.

use crate::{
    WindowsVideoError,
    display_color::DisplayColorMode,
    encoder::WindowsEncoderPreference,
    gpu::{AdapterLuid, HardwareAdapterInfo, select_nvidia_adapter},
};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
use tungstn_media::{ScreenShareStageTiming, VideoCodec, VideoResolution};

/// Maximum wait for the first captured frame on a cross-adapter Optimus NVIDIA session before
/// tearing down dGPU resources and falling back to adapter 0 + Media Foundation.
pub(crate) const OPTIMUS_CROSS_ADAPTER_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(2);

/// Standard startup wait for the first captured frame before timing out.
pub(crate) const STARTUP_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum age of an in-flight WGC frame's GPU completion query before declaring a timeout.
const WGC_RETIREMENT_TIMEOUT: Duration = Duration::from_secs(2);

/// Bounded drain timeout for in-flight WGC frames before `Recreate` or clean shutdown.
const WGC_RECREATE_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// Minimum interval between repeated non-timeout polls of the same in-flight WGC event query.
const WGC_QUERY_MIN_REPOLL_INTERVAL: Duration = Duration::from_millis(1);

/// Upper bound on recycled event queries cached in `PendingFrameQueue`.
const MAX_CACHED_RETIREMENT_QUERIES: usize = 8;

#[cfg_attr(
    not(target_os = "windows"),
    expect(
        dead_code,
        unreachable_pub,
        reason = "WindowsCaptureSnapshot is publicly re-exported on Windows and compiled under non-Windows cfg(test) for ColorModeTransition verification"
    )
)]
#[derive(Clone, Default, Debug)]
pub struct WindowsCaptureSnapshot {
    pub encoder_id: Option<String>,
    pub resolution: Option<VideoResolution>,
    pub default_min_update_interval_us: Option<u64>,
    pub applied_min_update_interval_us: Option<u64>,
    pub actual_fps_millihertz: u32,
    pub capture_arrivals: u64,
    pub admission_skips: u64,
    pub encoder_pressure_drops: u64,
    pub conversions: u64,
    pub submitted: u64,
    pub encoded: u64,
    pub delivered: u64,
    pub delivery_drops: u64,
    pub dropped: u64,
    pub source_check: ScreenShareStageTiming,
    pub display_check: ScreenShareStageTiming,
    pub gpu_conversion: ScreenShareStageTiming,
    pub encoder_submit: ScreenShareStageTiming,
    pub encoder_poll: ScreenShareStageTiming,
    pub source_age: ScreenShareStageTiming,
    /// Whether the captured source is currently hosted in an HDR display color mode.
    pub hdr_active: bool,
    /// Number of display color-mode transitions that either recreated the WGC frame pool
    /// (BGRA8 <-> FP16) or toggled `hdr_active` (including `WideColorSdr` <-> `Hdr`).
    pub hdr_transitions: u64,
    pub stopped: bool,
    pub error: Option<WindowsVideoError>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaptureBackendPlan {
    /// Capture and encode on the selected NVIDIA DXGI adapter (`0x10DE`) via `NvencD3D11Encoder`.
    Nvenc {
        adapter_luid: AdapterLuid,
        cross_adapter: bool,
        allow_mf_fallback: bool,
    },
    /// Capture and encode on system adapter 0 (`Gpu::new()`) via `MfEncoder`.
    MediaFoundation,
}

/// Pure-Rust startup backend planner for Windows capture.
pub(crate) fn plan_capture_backend(
    preference: WindowsEncoderPreference,
    codec: VideoCodec,
    av1_opt_in: bool,
    nvenc_library_available: bool,
    adapters: &[HardwareAdapterInfo],
    target_monitor_luid: Option<AdapterLuid>,
) -> Result<CaptureBackendPlan, WindowsVideoError> {
    if preference == WindowsEncoderPreference::MediaFoundation {
        return Ok(CaptureBackendPlan::MediaFoundation);
    }

    if codec == VideoCodec::Av1 && !av1_opt_in {
        return match preference {
            WindowsEncoderPreference::Nvenc => Err(WindowsVideoError::EncoderUnavailable),
            WindowsEncoderPreference::Auto => Ok(CaptureBackendPlan::MediaFoundation),
            WindowsEncoderPreference::MediaFoundation => unreachable!(),
        };
    }

    if nvenc_library_available
        && let Some(nv_adapter) = select_nvidia_adapter(adapters, target_monitor_luid)
    {
        let cross_adapter = target_monitor_luid.is_some_and(|mon| mon != nv_adapter.luid);
        return Ok(CaptureBackendPlan::Nvenc {
            adapter_luid: nv_adapter.luid,
            cross_adapter,
            allow_mf_fallback: preference == WindowsEncoderPreference::Auto,
        });
    }

    match preference {
        WindowsEncoderPreference::Nvenc => Err(WindowsVideoError::EncoderUnavailable),
        WindowsEncoderPreference::Auto | WindowsEncoderPreference::MediaFoundation => {
            Ok(CaptureBackendPlan::MediaFoundation)
        }
    }
}

/// Returns the startup first-frame timeout for `plan`: 2.0 s for fallback-eligible cross-adapter
/// Optimus NVENC sessions so black/stalled cross-adapter capture falls back swiftly, and 5.0 s
/// otherwise.
pub(crate) const fn startup_first_frame_timeout(plan: CaptureBackendPlan) -> Duration {
    match plan {
        CaptureBackendPlan::Nvenc {
            cross_adapter: true,
            allow_mf_fallback: true,
            ..
        } => OPTIMUS_CROSS_ADAPTER_FIRST_FRAME_TIMEOUT,
        _ => STARTUP_FIRST_FRAME_TIMEOUT,
    }
}

/// Returns `true` when `snapshot.encoder_id` must wait until the first encoded frame is produced
/// so any pre-first-frame NVENC -> Media Foundation fallback (cross-adapter or same-adapter)
/// never announces an NVENC ID that is subsequently replaced.
pub(crate) const fn should_defer_encoder_announcement(plan: CaptureBackendPlan) -> bool {
    matches!(
        plan,
        CaptureBackendPlan::Nvenc {
            allow_mf_fallback: true,
            ..
        }
    )
}

/// Decides whether an NVIDIA NVENC startup failure may cleanly tear down dGPU resources and retry
/// on `Gpu::new()` (adapter 0) + `MfEncoder`.
///
/// Fallback is strictly forbidden:
/// - after capture has been stopped (`stopped == true`, preserving user capture revocation even
///   when shutdown teardown fails before the first encoded frame),
/// - after the first encoded frame has been delivered (preserving Tungstn's no-silent-reacquire
///   security invariant on mid-stream `DeviceLost`/`Timeout`),
/// - when `TUNGSTN_WINDOWS_ENCODER=nvenc` disables fallback, or
/// - on non-backend errors such as `PermissionDenied` or `SourceUnavailable`.
pub(crate) const fn should_fallback_nvenc_to_mf_before_first_frame(
    allow_mf_fallback: bool,
    delivered_first_frame: bool,
    stopped: bool,
    error: &WindowsVideoError,
) -> bool {
    if !allow_mf_fallback || delivered_first_frame || stopped {
        return false;
    }
    matches!(
        error,
        WindowsVideoError::DeviceLost
            | WindowsVideoError::EncoderUnavailable
            | WindowsVideoError::Timeout
            | WindowsVideoError::Platform(_)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ColorModeTransition {
    recreate_pool: bool,
    clear_retained: bool,
    count_hdr_transition: bool,
}

impl ColorModeTransition {
    fn plan(previous: DisplayColorMode, next: DisplayColorMode, current_hdr_active: bool) -> Self {
        let recreate_pool = next.uses_fp16() != previous.uses_fp16();
        let next_hdr_active = next.is_hdr();
        Self {
            recreate_pool,
            clear_retained: next != previous,
            count_hdr_transition: recreate_pool || next_hdr_active != current_hdr_active,
        }
    }

    fn apply_snapshot(self, next: DisplayColorMode, snapshot: &mut WindowsCaptureSnapshot) {
        if self.count_hdr_transition {
            snapshot.hdr_transitions = snapshot.hdr_transitions.saturating_add(1);
        }
        snapshot.hdr_active = next.is_hdr();
    }

    #[cfg(test)]
    fn apply<T>(
        self,
        next: DisplayColorMode,
        snapshot: &mut WindowsCaptureSnapshot,
        retained: &mut Option<T>,
    ) {
        if self.clear_retained {
            *retained = None;
        }
        self.apply_snapshot(next, snapshot);
    }
}

struct RetiredFrameEntry<F, Q> {
    _frame: F,
    query: Q,
    submitted_at: Instant,
    last_polled_at: Instant,
    completed: bool,
}

/// Pure-Rust FIFO retirement queue pairing in-flight captured frames with GPU completion queries.
///
/// Compiled under `#[cfg(any(target_os = "windows", test))]` so deterministic unit tests on Linux
/// CI verify FIFO retirement, post-submit `kick_back`, repoll throttling, timeout final-poll
/// bypass, error non-recycling, and bounded draining without a GPU.
struct PendingFrameQueue<F, Q> {
    in_flight: VecDeque<RetiredFrameEntry<F, Q>>,
    free_queries: Vec<Q>,
}

impl<F, Q> Default for PendingFrameQueue<F, Q> {
    fn default() -> Self {
        Self {
            in_flight: VecDeque::new(),
            free_queries: Vec::new(),
        }
    }
}

impl<F, Q> PendingFrameQueue<F, Q> {
    fn len(&self) -> usize {
        self.in_flight.len()
    }

    fn is_empty(&self) -> bool {
        self.in_flight.is_empty()
    }

    fn oldest_age(&self, now: Instant) -> Option<Duration> {
        self.in_flight
            .front()
            .map(|entry| now.saturating_duration_since(entry.submitted_at))
    }

    fn take_query<E>(&mut self, create: impl FnOnce() -> Result<Q, E>) -> Result<Q, E> {
        if let Some(query) = self.free_queries.pop() {
            Ok(query)
        } else {
            create()
        }
    }

    fn return_query(&mut self, query: Q) {
        if self.free_queries.len() < MAX_CACHED_RETIREMENT_QUERIES {
            self.free_queries.push(query);
        }
    }

    fn push(&mut self, frame: F, query: Q, now: Instant) {
        self.in_flight.push_back(RetiredFrameEntry {
            _frame: frame,
            query,
            submitted_at: now,
            last_polled_at: now,
            completed: false,
        });
    }

    fn kick_back<E>(
        &mut self,
        now: Instant,
        mut poll: impl FnMut(&Q) -> Result<bool, E>,
    ) -> Result<(), E> {
        let len = self.in_flight.len();
        let Some(back) = self.in_flight.back_mut() else {
            return Ok(());
        };
        let done = poll(&back.query)?;
        back.last_polled_at = now;
        if done {
            if len == 1 {
                if let Some(entry) = self.in_flight.pop_back() {
                    self.return_query(entry.query);
                }
            } else {
                back.completed = true;
            }
        }
        Ok(())
    }

    fn retire_completed<E>(
        &mut self,
        now: Instant,
        min_repoll: Duration,
        timeout: Duration,
        timeout_err: impl Fn() -> E,
        mut poll: impl FnMut(&Q) -> Result<bool, E>,
    ) -> Result<(), E> {
        while let Some(front) = self.in_flight.front_mut() {
            if !front.completed {
                let timed_out = now.saturating_duration_since(front.submitted_at) >= timeout;
                if !timed_out && now.saturating_duration_since(front.last_polled_at) < min_repoll {
                    break;
                }
                let done = poll(&front.query)?;
                front.last_polled_at = now;
                if !done {
                    if timed_out {
                        return Err(timeout_err());
                    }
                    break;
                }
            }
            if let Some(entry) = self.in_flight.pop_front() {
                self.return_query(entry.query);
            }
        }
        Ok(())
    }

    fn drain_bounded<E>(
        &mut self,
        drain_timeout: Duration,
        timeout_err: impl Fn() -> E,
        mut poll: impl FnMut(&Q) -> Result<bool, E>,
        mut now_fn: impl FnMut() -> Instant,
        mut sleep: impl FnMut(Duration),
    ) -> Result<(), E> {
        if self.is_empty() {
            return Ok(());
        }
        let deadline = now_fn() + drain_timeout;
        while !self.is_empty() {
            self.retire_completed(
                now_fn(),
                Duration::ZERO,
                WGC_RETIREMENT_TIMEOUT,
                &timeout_err,
                &mut poll,
            )?;
            if self.is_empty() {
                break;
            }
            if now_fn() >= deadline {
                return Err(timeout_err());
            }
            sleep(Duration::from_millis(1));
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub(crate) use imp::Win32Event;
#[cfg(target_os = "windows")]
pub use imp::WindowsCaptureSession;

#[cfg(target_os = "windows")]
mod imp {
    #![allow(
        unsafe_code,
        reason = "audited WGC/D3D11/Win32 event interop with thread-owned COM resources"
    )]

    use super::{
        CaptureBackendPlan, ColorModeTransition, PendingFrameQueue, WGC_QUERY_MIN_REPOLL_INTERVAL,
        WGC_RECREATE_DRAIN_TIMEOUT, WGC_RETIREMENT_TIMEOUT, WindowsCaptureSnapshot,
        plan_capture_backend, should_defer_encoder_announcement,
        should_fallback_nvenc_to_mf_before_first_frame, startup_first_frame_timeout,
    };
    use crate::{
        WindowsCaptureOptions, WindowsVideoError,
        display_color::{DisplayColorMode, DisplayColorResolver},
        encoder::{Encoder, WindowsEncoderPreference, windows_encoder_preference},
        fit_resolution,
        gpu::{AdapterLuid, Converter, Gpu, enumerate_hardware_adapters, monitor_adapter_luid},
        local_preview::{LocalPreviewTap, WindowsLocalPreviewChannel},
        runtime::Runtime,
        sources,
    };
    use std::{
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        thread::JoinHandle,
        time::{Duration, Instant},
    };
    use tokio::sync::watch;
    use tungstn_media::{
        EncodedFrameReceiver, ScreenShareSource, ScreenShareStageTiming, VideoResolution,
        admission::SourceFrameAdmission,
        codec::{EncoderConfig, EncoderOutput, EncoderSession},
        encoded_frame_channel,
    };
    use tungstn_nvenc::{NvencLibrary, av1_opt_in_enabled};
    use windows::{
        Foundation::{TimeSpan, TypedEventHandler},
        Graphics::{
            Capture::{
                Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureAccess,
                GraphicsCaptureAccessKind, GraphicsCaptureItem, GraphicsCaptureSession,
            },
            DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
            SizeInt32,
        },
        Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
        Win32::{
            Foundation::{CloseHandle, E_NOINTERFACE, HANDLE, HWND},
            Graphics::{
                Direct3D11::{D3D11_TEXTURE2D_DESC, ID3D11Query, ID3D11Texture2D},
                Dxgi::IDXGIDevice,
                Gdi::HMONITOR,
            },
            System::{
                Threading::{CreateEventW, SetEvent, WaitForMultipleObjects},
                WinRT::{
                    Direct3D11::{
                        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
                    },
                    Graphics::Capture::IGraphicsCaptureItemInterop,
                },
            },
        },
        core::{Interface, factory},
    };

    const WGC_POOL_FRAMES: i32 = 4;
    const MODESET_RETRY_INTERVAL: Duration = Duration::from_millis(50);
    const MODESET_UNRESOLVED_TIMEOUT: Duration = Duration::from_secs(2);
    const PERIODIC_TELEMETRY_LOG_INTERVAL: Duration = Duration::from_secs(5);

    /// Ref-counted Win32 auto-reset event handle shared safely between the WinRT `FrameArrived`
    /// threadpool callback, Media Foundation async callbacks, session control methods, and the
    /// capture loop's `WaitForMultipleObjects`.
    pub(crate) struct Win32Event(HANDLE);

    // SAFETY: Win32 event kernel objects are explicitly designed for cross-thread signaling and
    // waiting (`SetEvent` / `WaitForMultipleObjects`).
    unsafe impl Send for Win32Event {}
    // SAFETY: Concurrent `SetEvent` and `WaitForMultipleObjects` on a live handle kept alive by
    // `Arc<Win32Event>` is thread-safe; `CloseHandle` only runs after all holders drop.
    unsafe impl Sync for Win32Event {}

    impl Win32Event {
        pub(crate) fn new() -> Result<Self, WindowsVideoError> {
            // SAFETY: unnamed auto-reset Win32 event with default security attributes.
            let handle = unsafe { CreateEventW(None, false, false, None)? };
            Ok(Self(handle))
        }

        pub(crate) fn signal(&self) {
            // SAFETY: `self.0` is a live owned Win32 event handle.
            unsafe {
                let _ = SetEvent(self.0);
            }
        }

        pub(crate) fn handle(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for Win32Event {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: closes the owned Win32 event handle once after the last `Arc` drops.
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    pub struct WindowsCaptureSession {
        output: Arc<EncoderOutput<WindowsVideoError>>,
        rate: Arc<Mutex<Option<(u64, u32)>>>,
        control_event: Arc<Win32Event>,
        snapshots: watch::Receiver<WindowsCaptureSnapshot>,
        thread: Option<JoinHandle<()>>,
    }

    impl WindowsCaptureSession {
        pub fn start(
            options: WindowsCaptureOptions,
        ) -> Result<(Self, EncodedFrameReceiver), WindowsVideoError> {
            Self::start_with_local_preview(options, None)
        }

        pub fn start_with_local_preview(
            options: WindowsCaptureOptions,
            local_preview: Option<WindowsLocalPreviewChannel>,
        ) -> Result<(Self, EncodedFrameReceiver), WindowsVideoError> {
            let options = options.validate()?;
            let (sender, receiver) =
                encoded_frame_channel(3).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
            let output = Arc::new(EncoderOutput::new(sender));
            let rate = Arc::new(Mutex::new(None));
            let control_event = Arc::new(Win32Event::new()?);
            let (snapshots, state) = watch::channel(WindowsCaptureSnapshot::default());
            let worker_output = output.clone();
            let worker_rate = rate.clone();
            let worker_control_event = control_event.clone();
            let thread = std::thread::Builder::new()
                .name("windows-video".into())
                .spawn(move || {
                    let mut snapshot = WindowsCaptureSnapshot::default();
                    if let Err(error) = run(
                        options,
                        local_preview,
                        &worker_output,
                        &worker_rate,
                        &worker_control_event,
                        &snapshots,
                        &mut snapshot,
                    ) {
                        snapshot.error = Some(error.clone());
                        worker_output.fail(error);
                    }
                    snapshot.stopped = true;
                    snapshots.send_replace(snapshot);
                })
                .map_err(|error| WindowsVideoError::Platform(error.to_string()))?;
            Ok((
                Self {
                    output,
                    rate,
                    control_event,
                    snapshots: state,
                    thread: Some(thread),
                },
                receiver,
            ))
        }

        pub fn subscribe(&self) -> watch::Receiver<WindowsCaptureSnapshot> {
            self.snapshots.clone()
        }

        pub fn request_keyframe(&self) {
            self.output.force_keyframe.store(true, Ordering::Release);
            self.control_event.signal();
        }

        pub fn set_rate(&self, bitrate_bps: u64, fps_millihertz: u32) {
            {
                let mut pending = self.rate.lock().expect("capture rate mutex poisoned");
                *pending = Some((bitrate_bps, fps_millihertz));
            }
            self.control_event.signal();
        }

        pub async fn shutdown(mut self) {
            self.output.stopped.store(true, Ordering::Release);
            self.control_event.signal();
            if let Some(thread) = self.thread.take() {
                let _ = tokio::task::spawn_blocking(move || thread.join()).await;
            }
        }
    }

    impl Drop for WindowsCaptureSession {
        fn drop(&mut self) {
            self.output.stopped.store(true, Ordering::Release);
            self.control_event.signal();
        }
    }

    struct Capture {
        d3d_device: IDirect3DDevice,
        session: GraphicsCaptureSession,
        pool: Direct3D11CaptureFramePool,
        pool_frames: i32,
        item: GraphicsCaptureItem,
        closed_token: i64,
        frame_arrived_token: i64,
        frame_arrived_event: Arc<Win32Event>,
        closed: Arc<AtomicBool>,
        borderless_access_granted: Arc<AtomicBool>,
        min_update_interval_us: Option<(u64, u64)>,
    }

    struct Frame(Direct3D11CaptureFrame);

    impl std::ops::Deref for Frame {
        type Target = Direct3D11CaptureFrame;
        fn deref(&self) -> &Self::Target {
            &self.0
        }
    }

    impl Drop for Frame {
        fn drop(&mut self) {
            let _ = self.0.Close();
        }
    }

    impl Drop for Capture {
        fn drop(&mut self) {
            let _ = self.session.Close();
            let _ = self.pool.RemoveFrameArrived(self.frame_arrived_token);
            let _ = self.pool.Close();
            let _ = self.item.RemoveClosed(self.closed_token);
        }
    }

    impl Capture {
        fn new(
            gpu: &Gpu,
            options: WindowsCaptureOptions,
            initial_mode: DisplayColorMode,
            pool_frames: i32,
        ) -> Result<Self, WindowsVideoError> {
            if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
                return Err(WindowsVideoError::UnsupportedSystem);
            }
            sources::revalidate(options.source)?;
            sources::require_interactive(options.source)?;
            let interop: IGraphicsCaptureItemInterop =
                factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
            // SAFETY: trusted source was revalidated above, and CreateFor* validates it again.
            let item: GraphicsCaptureItem = unsafe {
                match options.source {
                    ScreenShareSource::WindowsDisplay { monitor, .. } => {
                        interop.CreateForMonitor(HMONITOR(monitor.get() as usize as *mut _))?
                    }
                    ScreenShareSource::WindowsWindow { window, .. } => {
                        interop.CreateForWindow(HWND(window.get() as usize as *mut _))?
                    }
                    _ => return Err(WindowsVideoError::SourceUnavailable),
                }
            };
            let size = item.Size()?;
            // Avoid an unbounded WGC allocation even for an unusually large virtual display.
            if size.Width < 2
                || size.Height < 2
                || i64::from(size.Width) * i64::from(size.Height) > 7680 * 4320
            {
                return Err(WindowsVideoError::InvalidConfiguration);
            }
            let dxgi: IDXGIDevice = gpu.device.cast()?;
            // SAFETY: native COM device and WinRT wrapper refer to the same owned device.
            let d3d_device: IDirect3DDevice =
                unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &d3d_device,
                initial_mode.wgc_pixel_format(),
                pool_frames,
                size,
            )?;
            let frame_arrived_event = Arc::new(Win32Event::new()?);
            let arrived_signal = frame_arrived_event.clone();
            let frame_arrived_token = pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
                arrived_signal.signal();
                Ok(())
            }))?;
            let session = pool.CreateCaptureSession(&item)?;
            session.SetIsCursorCaptureEnabled(options.shows_cursor)?;
            // A consent prompt must not block capture startup or shutdown. The callback
            // only signals this thread, so a late response cannot retain WGC resources.
            // Older Windows versions and denied access retain the system border.
            let borderless_access_granted = Arc::new(AtomicBool::new(false));
            if let Ok(request) =
                GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless)
            {
                let signal = borderless_access_granted.clone();
                let _ = request.when(move |status| {
                    if matches!(status, Ok(AppCapabilityAccessStatus::Allowed)) {
                        signal.store(true, Ordering::Release);
                    }
                });
            }
            // Windows 11's default 16 ms throttle rounds up to whole display refreshes:
            // a 160 Hz source then supplies only 53.3 FPS. SourceFrameAdmission owns the
            // output rate; let WGC supply real updates without a second cadence limiter.
            // Older WGC versions lack this property and retain their existing behavior.
            let min_update_interval_us = match session.MinUpdateInterval() {
                Ok(previous) => {
                    session.SetMinUpdateInterval(TimeSpan { Duration: 10_000 })?;
                    let applied = session.MinUpdateInterval()?;
                    Some((
                        previous.Duration.max(0) as u64 / 10,
                        applied.Duration.max(0) as u64 / 10,
                    ))
                }
                Err(error) if error.code() == E_NOINTERFACE => None,
                Err(error) => return Err(error.into()),
            };
            let closed = Arc::new(AtomicBool::new(false));
            let signal = closed.clone();
            let closed_token = item.Closed(&TypedEventHandler::new(move |_, _| {
                signal.store(true, Ordering::Release);
                Ok(())
            }))?;
            let capture = Self {
                d3d_device,
                session,
                pool,
                pool_frames,
                item,
                closed_token,
                frame_arrived_token,
                frame_arrived_event,
                closed,
                borderless_access_granted,
                min_update_interval_us,
            };
            capture.apply_borderless_access();
            capture.session.StartCapture()?;
            Ok(capture)
        }

        fn recreate_pool(
            &self,
            format: DirectXPixelFormat,
            size: SizeInt32,
        ) -> Result<(), WindowsVideoError> {
            self.pool
                .Recreate(&self.d3d_device, format, self.pool_frames, size)?;
            Ok(())
        }

        fn apply_borderless_access(&self) {
            if self.borderless_access_granted.swap(false, Ordering::AcqRel) {
                // This optional preference must not fail an otherwise valid capture.
                let _ = self.session.SetIsBorderRequired(false);
            }
        }
    }

    /// Retires WGC `Frame` objects non-blockingly via `D3D11_QUERY_EVENT` (`GetData(..., 0)`) so
    /// `Frame::Close()` never hands a surface back to DWM while `VideoProcessorBlt` /
    /// `HdrToneMapper` is still reading it on the GPU.
    #[derive(Default)]
    struct PendingWgcFrames {
        queue: PendingFrameQueue<Frame, ID3D11Query>,
    }

    impl PendingWgcFrames {
        fn len(&self) -> usize {
            self.queue.len()
        }

        fn is_empty(&self) -> bool {
            self.queue.is_empty()
        }

        fn oldest_age_ms(&self) -> Option<u64> {
            self.queue
                .oldest_age(Instant::now())
                .map(|age| age.as_millis().min(u128::from(u64::MAX)) as u64)
        }

        fn take_query(&mut self, gpu: &Gpu) -> Result<ID3D11Query, WindowsVideoError> {
            self.queue.take_query(|| gpu.create_event_query())
        }

        fn return_query(&mut self, query: ID3D11Query) {
            self.queue.return_query(query);
        }

        fn push(&mut self, frame: Frame, query: ID3D11Query) {
            self.queue.push(frame, query, Instant::now());
        }

        fn kick_back(&mut self, gpu: &Gpu) -> Result<(), WindowsVideoError> {
            self.queue
                .kick_back(Instant::now(), |query| gpu.poll_event_query(query))
        }

        fn retire_completed(&mut self, gpu: &Gpu) -> Result<(), WindowsVideoError> {
            self.queue.retire_completed(
                Instant::now(),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |query| gpu.poll_event_query(query),
            )
        }

        fn drain_bounded(&mut self, gpu: &Gpu) -> Result<(), WindowsVideoError> {
            self.queue.drain_bounded(
                WGC_RECREATE_DRAIN_TIMEOUT,
                || WindowsVideoError::Timeout,
                |query| gpu.poll_event_query(query),
                Instant::now,
                std::thread::sleep,
            )
        }
    }

    struct DisplayColorMonitor {
        resolver: DisplayColorResolver,
        mode: DisplayColorMode,
        unresolved_since: Option<Instant>,
        next_retry_at: Option<Instant>,
    }

    impl DisplayColorMonitor {
        fn new(source: ScreenShareSource) -> Result<Self, WindowsVideoError> {
            sources::revalidate(source)?;
            let mut resolver = DisplayColorResolver::new()?;
            let mode = resolver
                .query(source)?
                .ok_or(WindowsVideoError::SourceUnavailable)?;
            tracing::info!(?mode, "Windows capture initial display color mode resolved");
            Ok(Self {
                resolver,
                mode,
                unresolved_since: None,
                next_retry_at: None,
            })
        }

        fn mode(&self) -> DisplayColorMode {
            self.mode
        }

        fn poll(
            &mut self,
            now: Instant,
            periodic_due: bool,
            source: ScreenShareSource,
            snapshot: &mut WindowsCaptureSnapshot,
            max_fps: u16,
        ) -> Result<Option<(DisplayColorMode, DisplayColorMode)>, WindowsVideoError> {
            let should_query = if let Some(retry_at) = self.next_retry_at {
                now >= retry_at
            } else {
                periodic_due || !self.resolver.is_current()
            };
            if !should_query {
                return Ok(None);
            }
            let display_started = Instant::now();
            let queried = self.resolver.query(source)?;
            record_timing(
                &mut snapshot.display_check,
                display_started.elapsed(),
                max_fps,
            );
            match queried {
                Some(next_mode) => {
                    self.unresolved_since = None;
                    self.next_retry_at = None;
                    if next_mode != self.mode {
                        let previous = self.mode;
                        self.mode = next_mode;
                        Ok(Some((previous, next_mode)))
                    } else {
                        Ok(None)
                    }
                }
                None => {
                    sources::revalidate(source)?;
                    let since = *self.unresolved_since.get_or_insert(now);
                    if now.duration_since(since) >= MODESET_UNRESOLVED_TIMEOUT {
                        return Err(WindowsVideoError::SourceUnavailable);
                    }
                    self.next_retry_at = Some(now + MODESET_RETRY_INTERVAL);
                    Ok(None)
                }
            }
        }
    }

    fn resolve_initial_plan(
        options: WindowsCaptureOptions,
    ) -> Result<CaptureBackendPlan, WindowsVideoError> {
        let preference = windows_encoder_preference();
        if preference == WindowsEncoderPreference::MediaFoundation {
            tracing::info!("TUNGSTN_WINDOWS_ENCODER=mf; starting capture on Media Foundation");
            return Ok(CaptureBackendPlan::MediaFoundation);
        }

        let adapters = match enumerate_hardware_adapters() {
            Ok(adapters) => adapters,
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "DXGI hardware adapter enumeration failed; falling back to default adapter"
                );
                Vec::new()
            }
        };
        let target_monitor_luid = match monitor_adapter_luid(options.source) {
            Ok(luid) => luid,
            Err(WindowsVideoError::SourceUnavailable) => {
                return Err(WindowsVideoError::SourceUnavailable);
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "failed to resolve hosting monitor DXGI adapter LUID"
                );
                None
            }
        };
        let nvenc_library_available = NvencLibrary::load().is_ok();
        let plan = plan_capture_backend(
            preference,
            options.codec,
            av1_opt_in_enabled(),
            nvenc_library_available,
            &adapters,
            target_monitor_luid,
        )?;
        tracing::info!(
            ?preference,
            ?plan,
            codec = ?options.codec,
            target_monitor_luid = ?target_monitor_luid.map(AdapterLuid::to_hex),
            nvenc_library_available,
            "resolved Windows capture backend plan"
        );
        Ok(plan)
    }

    fn run(
        options: WindowsCaptureOptions,
        mut local_preview: Option<WindowsLocalPreviewChannel>,
        output: &Arc<EncoderOutput<WindowsVideoError>>,
        rate: &Mutex<Option<(u64, u32)>>,
        control_event: &Win32Event,
        snapshots: &watch::Sender<WindowsCaptureSnapshot>,
        snapshot: &mut WindowsCaptureSnapshot,
    ) -> Result<(), WindowsVideoError> {
        // Declared first, dropped last: no COM/WinRT objects outlive apartment/MF shutdown.
        let _runtime = Runtime::new()?;
        let plan = resolve_initial_plan(options)?;
        match run_with_plan(
            plan,
            options,
            &mut local_preview,
            output,
            rate,
            control_event,
            snapshots,
            snapshot,
        ) {
            Ok(()) => Ok(()),
            Err(error) => {
                let delivered_first_frame = output.stats.encoded.load(Ordering::Acquire) > 0;
                let stopped = output.stopped.load(Ordering::Acquire);
                if let CaptureBackendPlan::Nvenc {
                    adapter_luid,
                    cross_adapter,
                    allow_mf_fallback,
                } = plan
                    && should_fallback_nvenc_to_mf_before_first_frame(
                        allow_mf_fallback,
                        delivered_first_frame,
                        stopped,
                        &error,
                    )
                {
                    tracing::warn!(
                        nvenc_luid = %adapter_luid.to_hex(),
                        cross_adapter,
                        codec = ?options.codec,
                        error = %error,
                        "NVIDIA NVENC capture failed before first encoded frame; retrying on adapter 0 + Media Foundation"
                    );
                    *snapshot = WindowsCaptureSnapshot::default();
                    output.stats.pending.store(0, Ordering::Release);
                    output.stats.submitted.store(0, Ordering::Release);
                    output.force_keyframe.store(true, Ordering::Release);
                    return run_with_plan(
                        CaptureBackendPlan::MediaFoundation,
                        options,
                        &mut local_preview,
                        output,
                        rate,
                        control_event,
                        snapshots,
                        snapshot,
                    );
                }
                Err(error)
            }
        }
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "capture session runner explicitly threads plan, options, preview channel, rate control, and telemetry owners"
    )]
    fn run_with_plan(
        plan: CaptureBackendPlan,
        options: WindowsCaptureOptions,
        local_preview: &mut Option<WindowsLocalPreviewChannel>,
        output: &Arc<EncoderOutput<WindowsVideoError>>,
        rate: &Mutex<Option<(u64, u32)>>,
        control_event: &Win32Event,
        snapshots: &watch::Sender<WindowsCaptureSnapshot>,
        snapshot: &mut WindowsCaptureSnapshot,
    ) -> Result<(), WindowsVideoError> {
        let gpu = match plan {
            CaptureBackendPlan::Nvenc { adapter_luid, .. } => Gpu::new_for_luid(adapter_luid)?,
            CaptureBackendPlan::MediaFoundation => Gpu::new()?,
        };
        let mut color_monitor = DisplayColorMonitor::new(options.source)?;
        let capture = Capture::new(&gpu, options, color_monitor.mode(), WGC_POOL_FRAMES)?;
        let size = capture.item.Size()?;
        let source_size = VideoResolution::new(size.Width as u32, size.Height as u32)
            .map_err(|_| WindowsVideoError::SourceUnavailable)?;
        let resolution = fit_resolution(
            source_size.width(),
            source_size.height(),
            options.max_resolution,
            options.codec,
        )?;
        let mut converter = Converter::new(&gpu, source_size, resolution)?;
        converter.set_mode(&gpu, color_monitor.mode())?;
        let encoder_config = EncoderConfig {
            codec: options.codec,
            resolution,
            bitrate_bps: options.bitrate_bps,
            fps_millihertz: u32::from(options.max_fps) * 1000,
        };
        let mut encoder = match plan {
            CaptureBackendPlan::Nvenc { .. } => {
                Encoder::new_nvenc(&gpu, encoder_config, output.clone())?
            }
            CaptureBackendPlan::MediaFoundation => {
                Encoder::new_mf(&gpu, encoder_config, output.clone())?
            }
        };
        encoder.attach_converter_views(&gpu, &converter)?;

        let defer_encoder_announcement = should_defer_encoder_announcement(plan);
        if !defer_encoder_announcement {
            snapshot.encoder_id = Some(encoder.implementation_id().to_owned());
        }
        snapshot.resolution = Some(resolution);
        snapshot.hdr_active = color_monitor.mode().is_hdr();
        snapshot.default_min_update_interval_us =
            capture.min_update_interval_us.map(|interval| interval.0);
        snapshot.applied_min_update_interval_us =
            capture.min_update_interval_us.map(|interval| interval.1);
        snapshots.send_replace(snapshot.clone());

        let first_frame_timeout = startup_first_frame_timeout(plan);
        let mut pending_wgc = PendingWgcFrames::default();
        let mut already_quarantined = false;
        let mut preview_tap = local_preview
            .take()
            .map(|channel| LocalPreviewTap::new(&gpu, channel));

        let loop_result = (|| -> Result<(), WindowsVideoError> {
            let mut admission = SourceFrameAdmission::default();
            let mut last_submitted = None;
            let mut staged_handoffs = 0_u64;
            let mut staged_supersedes = 0_u64;
            let start = Instant::now();
            let mut sampled = start;
            let mut last_turn = start;
            let mut last_count = 0;
            let mut periodic_debug = PeriodicDebugTelemetry::new(start);

            while !output.stopped.load(Ordering::Acquire) {
                capture.apply_borderless_access();
                let now = Instant::now();
                // Sleep/lock, removal, closure, resize and minimization end this selection.
                // A restart always requires a new catalog reference; never reacquire silently.
                if now.duration_since(last_turn) > Duration::from_secs(3)
                    || capture.closed.load(Ordering::Acquire)
                {
                    return Err(WindowsVideoError::SourceUnavailable);
                }
                last_turn = now;

                if let Err(error) = pending_wgc.retire_completed(&gpu) {
                    already_quarantined |= log_and_quarantine_wgc_failure(
                        &gpu,
                        &encoder,
                        &pending_wgc,
                        color_monitor.mode(),
                        output,
                        "WGC frame retirement failed",
                        &error,
                    );
                    return Err(error);
                }

                if let Some(preview) = preview_tap.as_mut() {
                    preview.poll(&gpu);
                }

                let pending_rate = rate.lock().expect("capture rate mutex poisoned").take();
                if let Some((bitrate, fps)) = pending_rate
                    && let Err(error) =
                        encoder.set_rate(bitrate, fps.min(u32::from(options.max_fps) * 1000))
                {
                    already_quarantined |=
                        log_and_quarantine_fatal(&gpu, &encoder, "encoder set_rate failed", &error);
                    return Err(error);
                }

                let poll_started = Instant::now();
                if let Err(error) = encoder.poll() {
                    already_quarantined |=
                        log_and_quarantine_fatal(&gpu, &encoder, "encoder poll failed", &error);
                    return Err(error);
                }
                record_timing(
                    &mut snapshot.encoder_poll,
                    poll_started.elapsed(),
                    options.max_fps,
                );

                if snapshot.encoder_id.is_none() && output.stats.encoded.load(Ordering::Acquire) > 0
                {
                    snapshot.encoder_id = Some(encoder.implementation_id().to_owned());
                    snapshots.send_replace(snapshot.clone());
                }

                if output.frames.take_keyframe_request() {
                    output.force_keyframe.store(true, Ordering::Release);
                }

                // Enforce startup first-frame timeout in the main loop so nonstop high-refresh WGC
                // arrivals cannot starve the timeout when an encoder fails to grant initial credit.
                if last_submitted.is_none() && now.duration_since(start) >= first_frame_timeout {
                    let err = WindowsVideoError::Timeout;
                    already_quarantined |= log_and_quarantine_fatal(
                        &gpu,
                        &encoder,
                        "capture startup timed out before first frame",
                        &err,
                    );
                    return Err(err);
                }

                let periodic_due = now.duration_since(sampled) >= Duration::from_millis(500);
                if let Some((previous, next_mode)) = color_monitor.poll(
                    now,
                    periodic_due,
                    options.source,
                    snapshot,
                    options.max_fps,
                )? {
                    let transition =
                        ColorModeTransition::plan(previous, next_mode, snapshot.hdr_active);
                    if transition.recreate_pool || transition.clear_retained {
                        let _ = encoder.clear_staged();
                    }
                    if transition.recreate_pool {
                        if let Err(error) = pending_wgc.drain_bounded(&gpu) {
                            already_quarantined |= log_and_quarantine_wgc_failure(
                                &gpu,
                                &encoder,
                                &pending_wgc,
                                previous,
                                output,
                                "WGC drain before Recreate failed",
                                &error,
                            );
                            return Err(error);
                        }
                        capture.recreate_pool(next_mode.wgc_pixel_format(), size)?;
                        converter.set_mode(&gpu, next_mode)?;
                    }
                    if transition.clear_retained {
                        encoder.clear_retained();
                        if let Some(preview) = preview_tap.as_mut() {
                            preview.on_color_mode_changed();
                        }
                    }
                    transition.apply_snapshot(next_mode, snapshot);
                    tracing::info!(
                        ?previous,
                        next = ?next_mode,
                        hdr_transitions = snapshot.hdr_transitions,
                        "Windows display color mode changed"
                    );
                    snapshots.send_replace(snapshot.clone());
                }

                try_flush_staged(
                    &gpu,
                    &encoder,
                    output,
                    snapshot,
                    options.max_fps,
                    &mut last_submitted,
                    &mut staged_handoffs,
                    &mut already_quarantined,
                )?;

                if periodic_due {
                    let check_started = Instant::now();
                    sources::revalidate(options.source)?;
                    sources::require_interactive(options.source)?;
                    record_timing(
                        &mut snapshot.source_check,
                        check_started.elapsed(),
                        options.max_fps,
                    );
                    update_output_stats(snapshot, output);
                    snapshot.actual_fps_millihertz = ((snapshot.encoded - last_count)
                        * 1_000_000_000
                        / now.duration_since(sampled).as_micros().max(1) as u64)
                        as u32;
                    last_count = snapshot.encoded;
                    sampled = now;
                    periodic_debug.maybe_log(
                        now,
                        snapshot,
                        pending_wgc.len(),
                        staged_handoffs,
                        staged_supersedes,
                    );
                    snapshots.send_replace(snapshot.clone());
                }

                match capture.pool.TryGetNextFrame() {
                    Ok(frame) => {
                        let frame = Frame(frame);
                        snapshot.capture_arrivals += 1;
                        let content = frame.ContentSize()?;
                        if content != size {
                            return Err(WindowsVideoError::SourceUnavailable);
                        }
                        let surface: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
                        // SAFETY: the capture frame owns this texture through format check and
                        // deferred D3D11_QUERY_EVENT retirement on both NVENC and Media Foundation.
                        let texture: ID3D11Texture2D = unsafe { surface.GetInterface()? };
                        let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
                        // SAFETY: owned D3D11 texture with valid output descriptor pointer.
                        unsafe {
                            texture.GetDesc(&mut tex_desc);
                        }
                        let current_mode = color_monitor.mode();
                        // Skip stale pre-Recreate transitional frames before mutating
                        // SourceFrameAdmission or counting admission_skips / conversions /
                        // last_submitted.
                        if tex_desc.Format != current_mode.expected_dxgi_format() {
                            continue;
                        }
                        let pts = u64::try_from(frame.SystemRelativeTime()?.Duration)
                            .map_err(|_| WindowsVideoError::InvalidConfiguration)?
                            / 10;
                        record_timing(
                            &mut snapshot.source_age,
                            Duration::from_micros(sources::monotonic_us()?.saturating_sub(pts)),
                            options.max_fps,
                        );
                        let last_admitted_pts = encoder.staged_pts().or(last_submitted);
                        let selected = admission.select(
                            pts,
                            last_admitted_pts,
                            encoder.config().fps_millihertz,
                        );
                        if selected && (!encoder.can_admit() || encoder.has_staged()) {
                            let poll_started = Instant::now();
                            if let Err(error) = encoder.poll() {
                                already_quarantined |= log_and_quarantine_fatal(
                                    &gpu,
                                    &encoder,
                                    "encoder pre-admit poll failed",
                                    &error,
                                );
                                return Err(error);
                            }
                            record_timing(
                                &mut snapshot.encoder_poll,
                                poll_started.elapsed(),
                                options.max_fps,
                            );
                        }
                        if selected && encoder.can_flush_staged() {
                            try_flush_staged(
                                &gpu,
                                &encoder,
                                output,
                                snapshot,
                                options.max_fps,
                                &mut last_submitted,
                                &mut staged_handoffs,
                                &mut already_quarantined,
                            )?;
                        }
                        if selected && !encoder.has_staged() && encoder.can_admit() {
                            let Some(slot_idx) = convert_wgc_frame_to_slot(
                                &gpu,
                                &encoder,
                                &mut converter,
                                &mut pending_wgc,
                                &mut preview_tap,
                                frame,
                                &texture,
                                options.source,
                                source_size,
                                resolution,
                                current_mode,
                                pts,
                                options.max_fps,
                                snapshot,
                                &mut already_quarantined,
                            )?
                            else {
                                continue;
                            };
                            let force = output.force_keyframe.load(Ordering::Acquire);
                            let submit_started = Instant::now();
                            let accepted = match encoder.submit_slot(slot_idx, pts, force) {
                                Ok(accepted) => accepted,
                                Err(error) => {
                                    already_quarantined |= log_and_quarantine_fatal(
                                        &gpu,
                                        &encoder,
                                        "encoder submit_slot failed",
                                        &error,
                                    );
                                    return Err(error);
                                }
                            };
                            record_timing(
                                &mut snapshot.encoder_submit,
                                submit_started.elapsed(),
                                options.max_fps,
                            );
                            if accepted {
                                if force {
                                    output.force_keyframe.store(false, Ordering::Release);
                                }
                                last_submitted = Some(pts);
                            } else {
                                snapshot.encoder_pressure_drops += 1;
                            }
                            if let Err(error) = pending_wgc.kick_back(&gpu) {
                                already_quarantined |= log_and_quarantine_wgc_failure(
                                    &gpu,
                                    &encoder,
                                    &pending_wgc,
                                    current_mode,
                                    output,
                                    "WGC post-submit kick_back failed",
                                    &error,
                                );
                                return Err(error);
                            }
                            if let Some(preview) = preview_tap.as_mut() {
                                preview.poll(&gpu);
                            }
                        } else if selected && encoder.can_stage() {
                            if encoder.clear_staged() {
                                snapshot.encoder_pressure_drops += 1;
                                staged_supersedes = staged_supersedes.saturating_add(1);
                            }
                            let Some(slot_idx) = convert_wgc_frame_to_slot(
                                &gpu,
                                &encoder,
                                &mut converter,
                                &mut pending_wgc,
                                &mut preview_tap,
                                frame,
                                &texture,
                                options.source,
                                source_size,
                                resolution,
                                current_mode,
                                pts,
                                options.max_fps,
                                snapshot,
                                &mut already_quarantined,
                            )?
                            else {
                                continue;
                            };
                            if let Err(error) = encoder.stage_slot(slot_idx, pts) {
                                already_quarantined |= log_and_quarantine_fatal(
                                    &gpu,
                                    &encoder,
                                    "encoder stage_slot failed",
                                    &error,
                                );
                                return Err(error);
                            }
                            if let Err(error) = pending_wgc.kick_back(&gpu) {
                                already_quarantined |= log_and_quarantine_wgc_failure(
                                    &gpu,
                                    &encoder,
                                    &pending_wgc,
                                    current_mode,
                                    output,
                                    "WGC post-stage kick_back failed",
                                    &error,
                                );
                                return Err(error);
                            }
                            if let Some(preview) = preview_tap.as_mut() {
                                preview.poll(&gpu);
                            }
                        } else if selected {
                            snapshot.encoder_pressure_drops += 1;
                        } else {
                            snapshot.admission_skips += 1;
                        }
                    }
                    // WinRT returns S_OK + null when the pool has no frame. windows-core
                    // 0.62's Type::from_abi maps null to Error::empty (code S_OK). A real
                    // failing HRESULT, including E_POINTER, remains fatal.
                    Err(error) if error.code().0 == 0 => {
                        try_flush_staged(
                            &gpu,
                            &encoder,
                            output,
                            snapshot,
                            options.max_fps,
                            &mut last_submitted,
                            &mut staged_handoffs,
                            &mut already_quarantined,
                        )?;
                        if !encoder.has_staged()
                            && encoder.has_retained()
                            && output.force_keyframe.load(Ordering::Acquire)
                            && encoder.can_admit()
                        {
                            // Explicit recovery only: sample the same QPC clock as WGC.
                            // Normal admission never repeats an image or manufactures source
                            // timestamps.
                            let pts = sources::monotonic_us()?;
                            if last_submitted.is_none_or(|last| pts > last) {
                                match encoder.encode_retained_keyframe(pts) {
                                    Ok(true) => {
                                        last_submitted = Some(pts);
                                        output.force_keyframe.store(false, Ordering::Release);
                                    }
                                    Ok(false) => {}
                                    Err(err) => {
                                        already_quarantined |= log_and_quarantine_fatal(
                                            &gpu,
                                            &encoder,
                                            "encoder retained keyframe recovery failed",
                                            &err,
                                        );
                                        return Err(err);
                                    }
                                }
                            }
                        }

                        if let Some(preview) = preview_tap.as_mut() {
                            preview.poll(&gpu);
                        }
                        let preview_in_flight = preview_tap
                            .as_ref()
                            .is_some_and(LocalPreviewTap::has_in_flight_work);
                        let preview_control_handle = preview_tap
                            .as_ref()
                            .and_then(LocalPreviewTap::control_wait_handle);
                        wait_for_capture_work(
                            &capture,
                            control_event,
                            &encoder,
                            &pending_wgc,
                            preview_in_flight,
                            preview_control_handle,
                        );
                    }
                    Err(error) => {
                        let converted = WindowsVideoError::from(error);
                        already_quarantined |= log_and_quarantine_fatal(
                            &gpu,
                            &encoder,
                            "WGC TryGetNextFrame failed",
                            &converted,
                        );
                        return Err(converted);
                    }
                }
            }

            Ok(())
        })();

        // Release all GPU preview resources BEFORE teardown/device drop, returning any healthy
        // preview channel so pre-first-frame NVENC -> MF fallback preserves the connected pipe.
        if let Some(tap) = preview_tap.take() {
            *local_preview = tap.into_channel();
        }
        let _ = encoder.clear_staged();

        let outcome = match loop_result {
            Ok(()) => CaptureLoopOutcome::Stopped,
            Err(error) => CaptureLoopOutcome::Failed {
                error,
                already_quarantined,
            },
        };
        teardown_capture_session(
            &gpu,
            &encoder,
            &mut pending_wgc,
            color_monitor.mode(),
            output,
            snapshot,
            outcome,
        )
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "capture-loop helper threads GPU/encoder quarantine, keyframe flag, timing, and staged handoff counters"
    )]
    fn try_flush_staged(
        gpu: &Gpu,
        encoder: &Encoder,
        output: &EncoderOutput<WindowsVideoError>,
        snapshot: &mut WindowsCaptureSnapshot,
        max_fps: u16,
        last_submitted: &mut Option<u64>,
        staged_handoffs: &mut u64,
        already_quarantined: &mut bool,
    ) -> Result<(), WindowsVideoError> {
        if !encoder.can_flush_staged() {
            return Ok(());
        }
        let force = output.force_keyframe.load(Ordering::Acquire);
        let submit_started = Instant::now();
        let flushed = match encoder.flush_staged(force) {
            Ok(flushed) => flushed,
            Err(error) => {
                *already_quarantined |=
                    log_and_quarantine_fatal(gpu, encoder, "encoder flush_staged failed", &error);
                return Err(error);
            }
        };
        record_timing(
            &mut snapshot.encoder_submit,
            submit_started.elapsed(),
            max_fps,
        );
        if let Some(flushed_pts) = flushed {
            if force {
                output.force_keyframe.store(false, Ordering::Release);
            }
            *last_submitted = Some(flushed_pts);
            *staged_handoffs = staged_handoffs.saturating_add(1);
        }
        Ok(())
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "shared zero-copy WGC frame conversion + preview tap helper used by both direct submit and 1-deep staged handoff"
    )]
    fn convert_wgc_frame_to_slot(
        gpu: &Gpu,
        encoder: &Encoder,
        converter: &mut Converter,
        pending_wgc: &mut PendingWgcFrames,
        preview_tap: &mut Option<LocalPreviewTap>,
        frame: Frame,
        texture: &ID3D11Texture2D,
        source: ScreenShareSource,
        source_size: VideoResolution,
        resolution: VideoResolution,
        current_mode: DisplayColorMode,
        pts: u64,
        max_fps: u16,
        snapshot: &mut WindowsCaptureSnapshot,
        already_quarantined: &mut bool,
    ) -> Result<Option<usize>, WindowsVideoError> {
        let query = pending_wgc.take_query(gpu)?;
        if !current_mode.uses_fp16()
            && let Some(preview) = preview_tap.as_mut()
        {
            // SDR: run preview blit reading WGC `texture` BEFORE `convert_into_free_slot` so the
            // single `End(&query)` + `Flush()` fences BOTH NV12 encode and preview before
            // `Direct3D11CaptureFrame` closes.
            preview.submit_bgra(gpu, texture, source_size, pts, false);
        }
        let conversion_started = Instant::now();
        let slot_opt = match encoder.convert_into_free_slot(
            gpu,
            converter,
            texture,
            source,
            current_mode,
            Some(&query),
        ) {
            Ok(slot_opt) => slot_opt,
            Err(error) => {
                // Drop error-tainted queries instead of recycling them.
                *already_quarantined |=
                    log_and_quarantine_fatal(gpu, encoder, "async NV12 conversion failed", &error);
                return Err(error);
            }
        };
        let Some(slot_idx) = slot_opt else {
            // Stale pre-Recreate format returned before `End(query)` ran.
            pending_wgc.return_query(query);
            return Ok(None);
        };
        // Retain the WGC frame until its GPU event query signals completion; push BEFORE
        // submit/stage so a subsequent error never drops an un-fenced frame.
        pending_wgc.push(frame, query);
        if current_mode.uses_fp16()
            && let Some(preview) = preview_tap.as_mut()
            && let Some(tonemapped) = converter.tonemapped_bgra()
        {
            // HDR/WCG: tap the already-tonemapped BGRA8 sRGB output of `HdrToneMapper` on the same
            // immediate context (zero duplicate tone-mapping, OBS-parity SDR colors).
            preview.submit_bgra(gpu, tonemapped, resolution, pts, true);
        }
        record_timing(
            &mut snapshot.gpu_conversion,
            conversion_started.elapsed(),
            max_fps,
        );
        snapshot.conversions += 1;
        Ok(Some(slot_idx))
    }

    enum CaptureLoopOutcome {
        Stopped,
        Failed {
            error: WindowsVideoError,
            already_quarantined: bool,
        },
    }

    fn wait_for_capture_work(
        capture: &Capture,
        control_event: &Win32Event,
        encoder: &Encoder,
        pending_wgc: &PendingWgcFrames,
        preview_in_flight: bool,
        preview_control_handle: Option<HANDLE>,
    ) {
        let enc_event = encoder.wakeup_event();
        let wgc_near_full = pending_wgc.len() >= (WGC_POOL_FRAMES as usize).saturating_sub(1);
        let wait_ms =
            if preview_in_flight || (encoder.has_staged() && !encoder.is_async_event_driven()) {
                1
            } else if (!pending_wgc.is_empty() && (enc_event.is_none() || wgc_near_full))
                || (encoder.has_pending() && !encoder.is_async_event_driven())
            {
                2
            } else {
                16
            };

        let mut handles = [HANDLE::default(); 4];
        let mut count = 0;
        handles[count] = capture.frame_arrived_event.handle();
        count += 1;
        handles[count] = control_event.handle();
        count += 1;
        if let Some(handle) = enc_event
            && !handle.is_invalid()
        {
            handles[count] = handle;
            count += 1;
        }
        if let Some(handle) = preview_control_handle
            && !handle.is_invalid()
        {
            handles[count] = handle;
            count += 1;
        }
        // SAFETY: all `count` handles in `handles[..count]` are live Win32 waitable handles owned
        // by `capture`, `control_event`, `encoder`, or `preview_tap` across this bounded wait.
        unsafe {
            let _ = WaitForMultipleObjects(&handles[..count], false, wait_ms);
        }
    }

    fn best_effort_drain_wgc(
        gpu: &Gpu,
        encoder: &Encoder,
        pending_wgc: &mut PendingWgcFrames,
        color_mode: DisplayColorMode,
        output: &EncoderOutput<WindowsVideoError>,
        stage: &'static str,
    ) {
        if let Err(drain_err) = pending_wgc.drain_bounded(gpu) {
            tracing::warn!(
                luid = %gpu.luid,
                adapter = %gpu.description(),
                encoder = %encoder.implementation_id(),
                device_removed_reason = ?gpu.device_removed_reason(),
                in_flight_wgc = pending_wgc.len(),
                oldest_age_ms = ?pending_wgc.oldest_age_ms(),
                color_mode = ?color_mode,
                encoder_pending = output.stats.pending.load(Ordering::Acquire),
                error = %drain_err,
                "{stage}"
            );
            if is_fatal_gpu_error(&drain_err) {
                encoder.mark_poisoned();
            }
        }
    }

    fn teardown_capture_session(
        gpu: &Gpu,
        encoder: &Encoder,
        pending_wgc: &mut PendingWgcFrames,
        color_mode: DisplayColorMode,
        output: &EncoderOutput<WindowsVideoError>,
        snapshot: &mut WindowsCaptureSnapshot,
        outcome: CaptureLoopOutcome,
    ) -> Result<(), WindowsVideoError> {
        match outcome {
            CaptureLoopOutcome::Stopped => {
                if let Err(error) = encoder.complete() {
                    let complete_quarantined = log_and_quarantine_fatal(
                        gpu,
                        encoder,
                        "encoder complete on shutdown failed",
                        &error,
                    );
                    if !complete_quarantined {
                        tracing::warn!(
                            luid = %gpu.luid,
                            adapter = %gpu.description(),
                            encoder = %encoder.implementation_id(),
                            device_removed_reason = ?gpu.device_removed_reason(),
                            error = %error,
                            "encoder complete on shutdown returned non-fatal error"
                        );
                        best_effort_drain_wgc(
                            gpu,
                            encoder,
                            pending_wgc,
                            color_mode,
                            output,
                            "WGC drain on shutdown after non-fatal encoder complete error failed",
                        );
                    }
                    update_output_stats(snapshot, output);
                    return Err(error);
                }
                if let Err(error) = pending_wgc.drain_bounded(gpu) {
                    log_and_quarantine_wgc_failure(
                        gpu,
                        encoder,
                        pending_wgc,
                        color_mode,
                        output,
                        "WGC drain on shutdown failed",
                        &error,
                    );
                    update_output_stats(snapshot, output);
                    return Err(error);
                }
                update_output_stats(snapshot, output);
                Ok(())
            }
            CaptureLoopOutcome::Failed {
                error,
                already_quarantined,
            } if !already_quarantined && !is_fatal_gpu_error(&error) => {
                let mut complete_quarantined = false;
                if let Err(complete_err) = encoder.complete() {
                    complete_quarantined = log_and_quarantine_fatal(
                        gpu,
                        encoder,
                        "encoder complete on early exit failed",
                        &complete_err,
                    );
                    if !complete_quarantined {
                        tracing::warn!(
                            luid = %gpu.luid,
                            adapter = %gpu.description(),
                            encoder = %encoder.implementation_id(),
                            device_removed_reason = ?gpu.device_removed_reason(),
                            error = %complete_err,
                            "encoder complete on early exit returned non-fatal error"
                        );
                    }
                }
                if !complete_quarantined {
                    best_effort_drain_wgc(
                        gpu,
                        encoder,
                        pending_wgc,
                        color_mode,
                        output,
                        "WGC drain on early exit failed",
                    );
                }
                update_output_stats(snapshot, output);
                Err(error)
            }
            CaptureLoopOutcome::Failed {
                error,
                already_quarantined,
            } => {
                if !already_quarantined {
                    log_and_quarantine_fatal(
                        gpu,
                        encoder,
                        "capture loop terminated with fatal GPU/encoder error",
                        &error,
                    );
                } else {
                    encoder.mark_poisoned();
                }
                update_output_stats(snapshot, output);
                Err(error)
            }
        }
    }

    const fn is_fatal_gpu_error(error: &WindowsVideoError) -> bool {
        matches!(
            error,
            WindowsVideoError::DeviceLost | WindowsVideoError::Timeout
        )
    }

    fn log_and_quarantine_fatal(
        gpu: &Gpu,
        encoder: &Encoder,
        stage: &'static str,
        error: &WindowsVideoError,
    ) -> bool {
        if is_fatal_gpu_error(error) {
            tracing::error!(
                luid = %gpu.luid,
                adapter = %gpu.description(),
                encoder = %encoder.implementation_id(),
                device_removed_reason = ?gpu.device_removed_reason(),
                error = %error,
                "{stage}"
            );
            encoder.mark_poisoned();
            true
        } else {
            false
        }
    }

    fn log_and_quarantine_wgc_failure(
        gpu: &Gpu,
        encoder: &Encoder,
        pending_wgc: &PendingWgcFrames,
        color_mode: DisplayColorMode,
        output: &EncoderOutput<WindowsVideoError>,
        stage: &'static str,
        error: &WindowsVideoError,
    ) -> bool {
        tracing::error!(
            luid = %gpu.luid,
            adapter = %gpu.description(),
            encoder = %encoder.implementation_id(),
            device_removed_reason = ?gpu.device_removed_reason(),
            in_flight_wgc = pending_wgc.len(),
            oldest_age_ms = ?pending_wgc.oldest_age_ms(),
            color_mode = ?color_mode,
            encoder_pending = output.stats.pending.load(Ordering::Acquire),
            error = %error,
            "{stage}"
        );
        if is_fatal_gpu_error(error) {
            encoder.mark_poisoned();
            true
        } else {
            false
        }
    }

    fn update_output_stats(
        snapshot: &mut WindowsCaptureSnapshot,
        output: &EncoderOutput<WindowsVideoError>,
    ) {
        snapshot.submitted = output.stats.submitted.load(Ordering::Relaxed);
        snapshot.encoded = output.stats.encoded.load(Ordering::Relaxed);
        snapshot.delivered = output.stats.delivered.load(Ordering::Relaxed);
        snapshot.delivery_drops = output.stats.dropped.load(Ordering::Relaxed);
        // Intentional downsampling from a faster display is not a lost selected frame.
        snapshot.dropped = snapshot
            .delivery_drops
            .saturating_add(snapshot.encoder_pressure_drops);
    }

    fn record_timing(timing: &mut ScreenShareStageTiming, elapsed: Duration, fps: u16) {
        let micros = elapsed.as_micros().min(u128::from(u64::MAX)) as u64;
        timing.samples = timing.samples.saturating_add(1);
        timing.total_us = timing.total_us.saturating_add(micros);
        timing.max_us = timing.max_us.max(micros);
        timing.over_budget += u64::from(micros > 1_000_000 / u64::from(fps));
    }

    struct PeriodicDebugTelemetry {
        last_logged_at: Instant,
        prev_arrivals: u64,
        prev_admission_skips: u64,
        prev_encoder_pressure_drops: u64,
        prev_conversions: u64,
        prev_encoded: u64,
        prev_delivery_drops: u64,
        prev_staged_handoffs: u64,
        prev_staged_supersedes: u64,
        prev_gpu_conversion: ScreenShareStageTiming,
        prev_encoder_submit: ScreenShareStageTiming,
        prev_encoder_poll: ScreenShareStageTiming,
        prev_source_age: ScreenShareStageTiming,
    }

    impl PeriodicDebugTelemetry {
        fn new(now: Instant) -> Self {
            Self {
                last_logged_at: now,
                prev_arrivals: 0,
                prev_admission_skips: 0,
                prev_encoder_pressure_drops: 0,
                prev_conversions: 0,
                prev_encoded: 0,
                prev_delivery_drops: 0,
                prev_staged_handoffs: 0,
                prev_staged_supersedes: 0,
                prev_gpu_conversion: ScreenShareStageTiming::default(),
                prev_encoder_submit: ScreenShareStageTiming::default(),
                prev_encoder_poll: ScreenShareStageTiming::default(),
                prev_source_age: ScreenShareStageTiming::default(),
            }
        }

        fn maybe_log(
            &mut self,
            now: Instant,
            snapshot: &WindowsCaptureSnapshot,
            pending_wgc: usize,
            total_staged_handoffs: u64,
            total_staged_supersedes: u64,
        ) {
            if now.duration_since(self.last_logged_at) < PERIODIC_TELEMETRY_LOG_INTERVAL {
                return;
            }
            let arrivals = snapshot.capture_arrivals.saturating_sub(self.prev_arrivals);
            let admission_skips = snapshot
                .admission_skips
                .saturating_sub(self.prev_admission_skips);
            let encoder_pressure_drops = snapshot
                .encoder_pressure_drops
                .saturating_sub(self.prev_encoder_pressure_drops);
            let conversions = snapshot.conversions.saturating_sub(self.prev_conversions);
            let encoded = snapshot.encoded.saturating_sub(self.prev_encoded);
            let delivery_drops = snapshot
                .delivery_drops
                .saturating_sub(self.prev_delivery_drops);
            let staged_handoffs = total_staged_handoffs.saturating_sub(self.prev_staged_handoffs);
            let staged_supersedes =
                total_staged_supersedes.saturating_sub(self.prev_staged_supersedes);

            let gpu_conversion_avg_us =
                stage_window_avg_us(snapshot.gpu_conversion, self.prev_gpu_conversion);
            let encoder_submit_avg_us =
                stage_window_avg_us(snapshot.encoder_submit, self.prev_encoder_submit);
            let encoder_poll_avg_us =
                stage_window_avg_us(snapshot.encoder_poll, self.prev_encoder_poll);
            let source_age_avg_us = stage_window_avg_us(snapshot.source_age, self.prev_source_age);

            tracing::debug!(
                arrivals,
                admission_skips,
                encoder_pressure_drops,
                conversions,
                encoded,
                delivery_drops,
                staged_handoffs,
                staged_supersedes,
                gpu_conversion_avg_us,
                gpu_conversion_max_us = snapshot.gpu_conversion.max_us,
                encoder_submit_avg_us,
                encoder_submit_max_us = snapshot.encoder_submit.max_us,
                encoder_poll_avg_us,
                encoder_poll_max_us = snapshot.encoder_poll.max_us,
                source_age_avg_us,
                source_age_max_us = snapshot.source_age.max_us,
                pending_wgc,
                hdr_active = snapshot.hdr_active,
                "Windows capture periodic pipeline telemetry"
            );

            self.last_logged_at = now;
            self.prev_arrivals = snapshot.capture_arrivals;
            self.prev_admission_skips = snapshot.admission_skips;
            self.prev_encoder_pressure_drops = snapshot.encoder_pressure_drops;
            self.prev_conversions = snapshot.conversions;
            self.prev_encoded = snapshot.encoded;
            self.prev_delivery_drops = snapshot.delivery_drops;
            self.prev_staged_handoffs = total_staged_handoffs;
            self.prev_staged_supersedes = total_staged_supersedes;
            self.prev_gpu_conversion = snapshot.gpu_conversion;
            self.prev_encoder_submit = snapshot.encoder_submit;
            self.prev_encoder_poll = snapshot.encoder_poll;
            self.prev_source_age = snapshot.source_age;
        }
    }

    fn stage_window_avg_us(current: ScreenShareStageTiming, prev: ScreenShareStageTiming) -> u64 {
        let samples = current.samples.saturating_sub(prev.samples);
        current
            .total_us
            .saturating_sub(prev.total_us)
            .checked_div(samples)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::{DXGI_ADAPTER_FLAG_SOFTWARE_BIT, MICROSOFT_VENDOR_ID, NVIDIA_VENDOR_ID};

    const HDR_200: DisplayColorMode = DisplayColorMode::Hdr {
        sdr_white_level_milli: 2_500,
        max_luminance_nits: 1_000,
    };
    const HDR_320: DisplayColorMode = DisplayColorMode::Hdr {
        sdr_white_level_milli: 4_000,
        max_luminance_nits: 1_000,
    };

    fn hw_adapter(low: u32, vendor_id: u32, vram_gb: u64, name: &str) -> HardwareAdapterInfo {
        HardwareAdapterInfo {
            luid: AdapterLuid { high: 0, low },
            vendor_id,
            device_id: 0x2520,
            dedicated_video_memory: vram_gb * 1024 * 1024 * 1024,
            description: name.to_owned(),
            flags: 0,
        }
    }

    #[test]
    fn optimus_plan_marks_cross_adapter_and_uses_2s_first_frame_timeout() {
        let igpu = hw_adapter(1, 0x1002, 1, "AMD Radeon(TM) Graphics");
        let dgpu = hw_adapter(2, NVIDIA_VENDOR_ID, 6, "NVIDIA GeForce RTX 3060 Laptop GPU");
        let adapters = vec![igpu.clone(), dgpu.clone()];

        let plan = plan_capture_backend(
            WindowsEncoderPreference::Auto,
            VideoCodec::H264,
            false,
            true,
            &adapters,
            Some(igpu.luid),
        )
        .expect("optimus plan");
        assert_eq!(
            plan,
            CaptureBackendPlan::Nvenc {
                adapter_luid: dgpu.luid,
                cross_adapter: true,
                allow_mf_fallback: true,
            }
        );
        assert_eq!(
            startup_first_frame_timeout(plan),
            OPTIMUS_CROSS_ADAPTER_FIRST_FRAME_TIMEOUT
        );
        assert!(should_defer_encoder_announcement(plan));

        // Same-adapter monitor on dGPU keeps standard 5 s startup timeout, and still defers
        // encoder announcement until the first encoded frame whenever MF fallback is allowed.
        let same_gpu_plan = plan_capture_backend(
            WindowsEncoderPreference::Auto,
            VideoCodec::H264,
            false,
            true,
            &adapters,
            Some(dgpu.luid),
        )
        .expect("same gpu plan");
        assert_eq!(
            same_gpu_plan,
            CaptureBackendPlan::Nvenc {
                adapter_luid: dgpu.luid,
                cross_adapter: false,
                allow_mf_fallback: true,
            }
        );
        assert_eq!(
            startup_first_frame_timeout(same_gpu_plan),
            STARTUP_FIRST_FRAME_TIMEOUT
        );
        assert!(should_defer_encoder_announcement(same_gpu_plan));

        // Forced NVENC (no MF fallback) and direct Media Foundation announce immediately.
        assert!(!should_defer_encoder_announcement(
            CaptureBackendPlan::Nvenc {
                adapter_luid: dgpu.luid,
                cross_adapter: true,
                allow_mf_fallback: false,
            }
        ));
        assert!(!should_defer_encoder_announcement(
            CaptureBackendPlan::Nvenc {
                adapter_luid: dgpu.luid,
                cross_adapter: false,
                allow_mf_fallback: false,
            }
        ));
        assert!(!should_defer_encoder_announcement(
            CaptureBackendPlan::MediaFoundation
        ));
    }

    #[test]
    fn plan_respects_av1_opt_in_and_windows_encoder_override() {
        let dgpu = hw_adapter(2, NVIDIA_VENDOR_ID, 12, "NVIDIA GeForce RTX 4070");
        let adapters = vec![
            dgpu.clone(),
            HardwareAdapterInfo {
                luid: AdapterLuid { high: 0, low: 9 },
                vendor_id: MICROSOFT_VENDOR_ID,
                device_id: 0,
                dedicated_video_memory: 0,
                description: "Microsoft Basic Render Driver".to_owned(),
                flags: DXGI_ADAPTER_FLAG_SOFTWARE_BIT,
            },
        ];

        // AV1 without opt-in in Auto mode routes seamlessly to Media Foundation.
        assert_eq!(
            plan_capture_backend(
                WindowsEncoderPreference::Auto,
                VideoCodec::Av1,
                false,
                true,
                &adapters,
                Some(dgpu.luid),
            ),
            Ok(CaptureBackendPlan::MediaFoundation)
        );
        // AV1 without opt-in when forced to NVENC fails closed.
        assert_eq!(
            plan_capture_backend(
                WindowsEncoderPreference::Nvenc,
                VideoCodec::Av1,
                false,
                true,
                &adapters,
                Some(dgpu.luid),
            ),
            Err(WindowsVideoError::EncoderUnavailable)
        );
        // AV1 with opt-in selects NVENC.
        assert_eq!(
            plan_capture_backend(
                WindowsEncoderPreference::Auto,
                VideoCodec::Av1,
                true,
                true,
                &adapters,
                Some(dgpu.luid),
            ),
            Ok(CaptureBackendPlan::Nvenc {
                adapter_luid: dgpu.luid,
                cross_adapter: false,
                allow_mf_fallback: true,
            })
        );
        // TUNGSTN_WINDOWS_ENCODER=mf always forces Media Foundation.
        assert_eq!(
            plan_capture_backend(
                WindowsEncoderPreference::MediaFoundation,
                VideoCodec::H264,
                true,
                true,
                &adapters,
                Some(dgpu.luid),
            ),
            Ok(CaptureBackendPlan::MediaFoundation)
        );
        // Missing nvEncodeAPI64.dll falls back to MF in Auto mode, fails in Nvenc mode.
        assert_eq!(
            plan_capture_backend(
                WindowsEncoderPreference::Auto,
                VideoCodec::H264,
                false,
                false,
                &adapters,
                Some(dgpu.luid),
            ),
            Ok(CaptureBackendPlan::MediaFoundation)
        );
        assert_eq!(
            plan_capture_backend(
                WindowsEncoderPreference::Nvenc,
                VideoCodec::H264,
                false,
                false,
                &adapters,
                Some(dgpu.luid),
            ),
            Err(WindowsVideoError::EncoderUnavailable)
        );
    }

    #[test]
    fn optimus_fallback_triggers_only_before_first_frame_on_recoverable_backend_errors() {
        for recoverable in [
            WindowsVideoError::DeviceLost,
            WindowsVideoError::EncoderUnavailable,
            WindowsVideoError::Timeout,
            WindowsVideoError::Platform("E_FAIL".to_owned()),
        ] {
            assert!(
                should_fallback_nvenc_to_mf_before_first_frame(true, false, false, &recoverable),
                "expected startup fallback for {recoverable:?}"
            );
            // Mid-stream: NEVER fallback or silently reacquire after first encoded frame!
            assert!(
                !should_fallback_nvenc_to_mf_before_first_frame(true, true, false, &recoverable),
                "mid-stream fallback must be forbidden for {recoverable:?}"
            );
            // Post-shutdown: NEVER fallback or reacquire WGC after capture has been stopped!
            assert!(
                !should_fallback_nvenc_to_mf_before_first_frame(true, false, true, &recoverable),
                "post-shutdown fallback must be forbidden for {recoverable:?}"
            );
            // Explicit TUNGSTN_WINDOWS_ENCODER=nvenc: NEVER fallback!
            assert!(
                !should_fallback_nvenc_to_mf_before_first_frame(false, false, false, &recoverable),
                "forced NVENC must not fallback for {recoverable:?}"
            );
        }

        // PermissionDenied / SourceUnavailable / config errors NEVER fallback even at startup!
        for non_recoverable in [
            WindowsVideoError::PermissionDenied,
            WindowsVideoError::SourceUnavailable,
            WindowsVideoError::UnsupportedSystem,
            WindowsVideoError::UnsupportedHdr,
            WindowsVideoError::InvalidConfiguration,
        ] {
            assert!(
                !should_fallback_nvenc_to_mf_before_first_frame(
                    true,
                    false,
                    false,
                    &non_recoverable
                ),
                "must NEVER fallback for {non_recoverable:?}"
            );
        }
    }

    #[test]
    fn hdr_sdr_transition_recreates_pool_clears_retained_and_counts_transition() {
        let mut snapshot = WindowsCaptureSnapshot {
            hdr_active: true,
            ..Default::default()
        };
        let mut retained = Some("stale-hdr-frame");

        let to_sdr = ColorModeTransition::plan(HDR_200, DisplayColorMode::Sdr, snapshot.hdr_active);
        assert_eq!(
            to_sdr,
            ColorModeTransition {
                recreate_pool: true,
                clear_retained: true,
                count_hdr_transition: true,
            }
        );
        to_sdr.apply(DisplayColorMode::Sdr, &mut snapshot, &mut retained);
        assert_eq!(retained, None);
        assert!(!snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 1);

        retained = Some("sdr-frame");
        let to_hdr = ColorModeTransition::plan(DisplayColorMode::Sdr, HDR_200, snapshot.hdr_active);
        assert_eq!(
            to_hdr,
            ColorModeTransition {
                recreate_pool: true,
                clear_retained: true,
                count_hdr_transition: true,
            }
        );
        to_hdr.apply(HDR_200, &mut snapshot, &mut retained);
        assert_eq!(retained, None);
        assert!(snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 2);
    }

    #[test]
    fn wide_color_sdr_transitions_update_retained_and_hdr_transitions_accurately() {
        let mut snapshot = WindowsCaptureSnapshot {
            hdr_active: false,
            ..Default::default()
        };
        let mut retained = Some("sdr-frame");

        // SDR -> WideColorSdr recreates pool (BGRA8 -> FP16) while hdr_active stays false.
        let to_wcg = ColorModeTransition::plan(
            DisplayColorMode::Sdr,
            DisplayColorMode::WideColorSdr,
            snapshot.hdr_active,
        );
        assert_eq!(
            to_wcg,
            ColorModeTransition {
                recreate_pool: true,
                clear_retained: true,
                count_hdr_transition: true,
            }
        );
        to_wcg.apply(DisplayColorMode::WideColorSdr, &mut snapshot, &mut retained);
        assert_eq!(retained, None);
        assert!(!snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 1);

        // WideColorSdr -> Hdr keeps the FP16 pool but toggles hdr_active and tone-mapping scale.
        retained = Some("wcg-frame");
        let to_hdr =
            ColorModeTransition::plan(DisplayColorMode::WideColorSdr, HDR_200, snapshot.hdr_active);
        assert_eq!(
            to_hdr,
            ColorModeTransition {
                recreate_pool: false,
                clear_retained: true,
                count_hdr_transition: true,
            }
        );
        to_hdr.apply(HDR_200, &mut snapshot, &mut retained);
        assert_eq!(retained, None);
        assert!(snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 2);

        // Hdr -> WideColorSdr keeps FP16, clears retained, and counts the hdr_active toggle.
        retained = Some("hdr-frame");
        let back_to_wcg =
            ColorModeTransition::plan(HDR_200, DisplayColorMode::WideColorSdr, snapshot.hdr_active);
        assert_eq!(
            back_to_wcg,
            ColorModeTransition {
                recreate_pool: false,
                clear_retained: true,
                count_hdr_transition: true,
            }
        );
        back_to_wcg.apply(DisplayColorMode::WideColorSdr, &mut snapshot, &mut retained);
        assert_eq!(retained, None);
        assert!(!snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 3);
    }

    #[test]
    fn hdr_scale_change_clears_retained_without_pool_recreation_or_noop_clearing() {
        let mut snapshot = WindowsCaptureSnapshot {
            hdr_active: true,
            ..Default::default()
        };
        let mut retained = Some("hdr-200-frame");

        // Changing HDR white level invalidates retained scale without recreating the pool or
        // toggling hdr_active.
        let white_level_change = ColorModeTransition::plan(HDR_200, HDR_320, snapshot.hdr_active);
        assert_eq!(
            white_level_change,
            ColorModeTransition {
                recreate_pool: false,
                clear_retained: true,
                count_hdr_transition: false,
            }
        );
        white_level_change.apply(HDR_320, &mut snapshot, &mut retained);
        assert_eq!(retained, None);
        assert!(snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 0);

        // Identical mode preserves retained and leaves counters untouched.
        retained = Some("hdr-320-frame");
        let noop = ColorModeTransition::plan(HDR_320, HDR_320, snapshot.hdr_active);
        assert_eq!(
            noop,
            ColorModeTransition {
                recreate_pool: false,
                clear_retained: false,
                count_hdr_transition: false,
            }
        );
        noop.apply(HDR_320, &mut snapshot, &mut retained);
        assert_eq!(retained, Some("hdr-320-frame"));
        assert!(snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 0);
    }

    struct TrackedFrame {
        id: u32,
        dropped: std::rc::Rc<std::cell::RefCell<Vec<u32>>>,
    }

    impl Drop for TrackedFrame {
        fn drop(&mut self) {
            self.dropped.borrow_mut().push(self.id);
        }
    }

    fn tracked_frame(id: u32, dropped: &std::rc::Rc<std::cell::RefCell<Vec<u32>>>) -> TrackedFrame {
        TrackedFrame {
            id,
            dropped: std::rc::Rc::clone(dropped),
        }
    }

    #[test]
    fn pending_frame_queue_retires_fifo_and_bounds_query_cache_to_8() {
        let dropped = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut queue: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        let t0 = Instant::now();
        let mut next_query_id = 100_u32;

        for id in 0..10_u32 {
            let query = queue
                .take_query(|| -> Result<u32, WindowsVideoError> {
                    let q = next_query_id;
                    next_query_id += 1;
                    Ok(q)
                })
                .expect("create query");
            queue.push(tracked_frame(id, &dropped), query, t0);
        }
        assert_eq!(queue.len(), 10);
        assert!(!queue.is_empty());
        assert_eq!(
            queue.oldest_age(t0 + Duration::from_millis(5)),
            Some(Duration::from_millis(5))
        );

        // Front query (100) still pending: must block FIFO retirement of later entries.
        let mut polled = Vec::new();
        queue
            .retire_completed(
                t0 + Duration::from_millis(2),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |&q| {
                    polled.push(q);
                    Ok(q != 100)
                },
            )
            .expect("retire blocked on front");
        assert_eq!(polled, vec![100]);
        assert_eq!(queue.len(), 10);
        assert!(dropped.borrow().is_empty());

        // Once all queries signal completion, frames drop in strict FIFO order and cache caps at 8.
        queue
            .retire_completed(
                t0 + Duration::from_millis(4),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| Ok(true),
            )
            .expect("retire all");
        assert!(queue.is_empty());
        assert_eq!(queue.oldest_age(t0 + Duration::from_millis(4)), None);
        assert_eq!(*dropped.borrow(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert_eq!(queue.free_queries.len(), MAX_CACHED_RETIREMENT_QUERIES);
        queue.return_query(777);
        assert_eq!(queue.free_queries.len(), MAX_CACHED_RETIREMENT_QUERIES);

        // First 8 take_query calls reuse cached queries; 9th allocates fresh.
        let mut allocations = 0_u32;
        for _ in 0..MAX_CACHED_RETIREMENT_QUERIES {
            let _ = queue
                .take_query(|| -> Result<u32, WindowsVideoError> {
                    allocations += 1;
                    Ok(999)
                })
                .expect("reuse cached query");
        }
        assert_eq!(allocations, 0);
        let fresh = queue
            .take_query(|| -> Result<u32, WindowsVideoError> {
                allocations += 1;
                Ok(999)
            })
            .expect("allocate fresh query");
        assert_eq!(allocations, 1);
        assert_eq!(fresh, 999);
    }

    #[test]
    fn pending_frame_queue_kick_back_pops_single_and_preserves_fifo_without_double_poll() {
        let dropped = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut queue: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        let t0 = Instant::now();

        // Single-entry kick_back retires and recycles immediately when complete.
        queue.push(tracked_frame(1, &dropped), 10, t0);
        let mut polled = Vec::new();
        queue
            .kick_back(t0, |&q| -> Result<bool, WindowsVideoError> {
                polled.push(q);
                Ok(true)
            })
            .expect("kick_back single");
        assert_eq!(polled, vec![10]);
        assert!(queue.is_empty());
        assert_eq!(*dropped.borrow(), vec![1]);
        assert_eq!(queue.free_queries, vec![10]);

        // Multi-entry kick_back marks back completed without violating FIFO or double-polling.
        dropped.borrow_mut().clear();
        polled.clear();
        let q1 = queue
            .take_query(|| -> Result<u32, WindowsVideoError> { Ok(10) })
            .expect("take q1");
        queue.push(tracked_frame(2, &dropped), q1, t0);
        queue
            .kick_back(t0, |&q| -> Result<bool, WindowsVideoError> {
                polled.push(q);
                Ok(false)
            })
            .expect("kick_back front pending");

        queue.push(
            tracked_frame(3, &dropped),
            20,
            t0 + Duration::from_micros(500),
        );
        queue
            .kick_back(
                t0 + Duration::from_micros(500),
                |&q| -> Result<bool, WindowsVideoError> {
                    polled.push(q);
                    Ok(true)
                },
            )
            .expect("kick_back back complete");
        assert_eq!(polled, vec![10, 20]);
        assert_eq!(queue.len(), 2);
        assert!(dropped.borrow().is_empty());
        assert!(queue.free_queries.is_empty());

        // When front completes, back retires immediately in FIFO order without re-polling query 20.
        polled.clear();
        queue
            .retire_completed(
                t0 + Duration::from_millis(2),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |&q| {
                    polled.push(q);
                    assert_ne!(q, 20, "already-completed back entry must not be re-polled");
                    Ok(true)
                },
            )
            .expect("retire front and completed back");
        assert_eq!(polled, vec![10]);
        assert!(queue.is_empty());
        assert_eq!(*dropped.borrow(), vec![2, 3]);
        assert_eq!(queue.free_queries, vec![10, 20]);
    }

    #[test]
    fn pending_frame_queue_throttles_sub_millisecond_repolls() {
        let dropped = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let mut queue: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        let t0 = Instant::now();
        queue.push(tracked_frame(1, &dropped), 42, t0);

        let mut poll_count = 0_u32;
        for elapsed_us in [100_u64, 500, 999] {
            queue
                .retire_completed(
                    t0 + Duration::from_micros(elapsed_us),
                    WGC_QUERY_MIN_REPOLL_INTERVAL,
                    WGC_RETIREMENT_TIMEOUT,
                    || WindowsVideoError::Timeout,
                    |_| {
                        poll_count += 1;
                        Ok(true)
                    },
                )
                .expect("throttled repoll");
        }
        assert_eq!(poll_count, 0);
        assert_eq!(queue.len(), 1);

        // At >= 1 ms, performs a real poll and updates last_polled_at.
        queue
            .retire_completed(
                t0 + WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| {
                    poll_count += 1;
                    Ok(false)
                },
            )
            .expect("first real repoll");
        assert_eq!(poll_count, 1);
        assert_eq!(queue.len(), 1);

        // Sub-1ms after the poll at t0 + 1ms is throttled again.
        queue
            .retire_completed(
                t0 + Duration::from_micros(1_500),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| {
                    poll_count += 1;
                    Ok(true)
                },
            )
            .expect("second throttled window");
        assert_eq!(poll_count, 1);

        // Once another 1 ms elapses, retires cleanly.
        queue
            .retire_completed(
                t0 + Duration::from_millis(2),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| {
                    poll_count += 1;
                    Ok(true)
                },
            )
            .expect("retire after min_repoll");
        assert_eq!(poll_count, 2);
        assert!(queue.is_empty());
        assert_eq!(*dropped.borrow(), vec![1]);
    }

    #[test]
    fn pending_frame_queue_timeout_bypasses_throttle_for_final_poll() {
        let dropped = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let t0 = Instant::now();
        let just_before_timeout = t0 + WGC_RETIREMENT_TIMEOUT - Duration::from_micros(200);
        let at_timeout = t0 + WGC_RETIREMENT_TIMEOUT;

        // Succeeds when the final unthrottled poll at timeout returns true.
        let mut queue_ok: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        queue_ok.push(tracked_frame(1, &dropped), 11, t0);
        queue_ok
            .retire_completed(
                just_before_timeout,
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| Ok(false),
            )
            .expect("poll just before timeout");
        let mut final_polls = 0_u32;
        queue_ok
            .retire_completed(
                at_timeout,
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| {
                    final_polls += 1;
                    Ok(true)
                },
            )
            .expect("final poll at timeout succeeds");
        assert_eq!(final_polls, 1);
        assert!(queue_ok.is_empty());
        assert_eq!(*dropped.borrow(), vec![1]);
        assert_eq!(queue_ok.free_queries, vec![11]);

        // Returns Timeout without recycling the timed-out query when final poll returns false.
        dropped.borrow_mut().clear();
        let mut queue_err: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        queue_err.push(tracked_frame(2, &dropped), 22, t0);
        queue_err
            .retire_completed(
                just_before_timeout,
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| Ok(false),
            )
            .expect("poll just before timeout");
        let mut timeout_polls = 0_u32;
        let err = queue_err.retire_completed(
            at_timeout,
            WGC_QUERY_MIN_REPOLL_INTERVAL,
            WGC_RETIREMENT_TIMEOUT,
            || WindowsVideoError::Timeout,
            |_| {
                timeout_polls += 1;
                Ok(false)
            },
        );
        assert_eq!(err, Err(WindowsVideoError::Timeout));
        assert_eq!(timeout_polls, 1);
        assert_eq!(queue_err.len(), 1);
        assert!(queue_err.free_queries.is_empty());
        assert!(dropped.borrow().is_empty());
    }

    #[test]
    fn pending_frame_queue_propagates_device_lost_without_recycling_query() {
        let dropped = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let t0 = Instant::now();

        let mut kick_queue: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        kick_queue.push(tracked_frame(1, &dropped), 31, t0);
        assert_eq!(
            kick_queue.kick_back(t0, |_| Err(WindowsVideoError::DeviceLost)),
            Err(WindowsVideoError::DeviceLost)
        );
        assert_eq!(kick_queue.len(), 1);
        assert!(kick_queue.free_queries.is_empty());

        let mut retire_queue: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        retire_queue.push(tracked_frame(2, &dropped), 32, t0);
        assert_eq!(
            retire_queue.retire_completed(
                t0 + Duration::from_millis(2),
                WGC_QUERY_MIN_REPOLL_INTERVAL,
                WGC_RETIREMENT_TIMEOUT,
                || WindowsVideoError::Timeout,
                |_| Err(WindowsVideoError::DeviceLost),
            ),
            Err(WindowsVideoError::DeviceLost)
        );
        assert_eq!(retire_queue.len(), 1);
        assert!(retire_queue.free_queries.is_empty());
    }

    #[test]
    fn pending_frame_queue_drain_bounded_completes_or_returns_timeout() {
        let dropped = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let t0 = Instant::now();

        // Completes cleanly when queries finish within the drain timeout.
        let mut queue: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        queue.push(tracked_frame(1, &dropped), 1, t0);
        queue.push(tracked_frame(2, &dropped), 2, t0);
        let clock = std::cell::Cell::new(t0);
        let mut sleeps = 0_u32;
        queue
            .drain_bounded(
                WGC_RECREATE_DRAIN_TIMEOUT,
                || WindowsVideoError::Timeout,
                |&q| {
                    let elapsed = clock.get().saturating_duration_since(t0);
                    Ok(elapsed >= Duration::from_millis(u64::from(q) * 2))
                },
                || clock.get(),
                |step| {
                    sleeps += 1;
                    clock.set(clock.get() + step);
                },
            )
            .expect("drain completes");
        assert!(queue.is_empty());
        assert_eq!(*dropped.borrow(), vec![1, 2]);
        assert_eq!(sleeps, 4);
        assert_eq!(queue.free_queries, vec![1, 2]);

        // Returns Timeout (never swallowed) when a query remains pending past drain_timeout.
        dropped.borrow_mut().clear();
        let mut stuck: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        stuck.push(tracked_frame(3, &dropped), 3, t0);
        let clock = std::cell::Cell::new(t0);
        let mut polls = 0_u32;
        let mut stuck_sleeps = 0_u32;
        let result = stuck.drain_bounded(
            Duration::from_millis(5),
            || WindowsVideoError::Timeout,
            |_| {
                polls += 1;
                Ok(false)
            },
            || clock.get(),
            |step| {
                stuck_sleeps += 1;
                clock.set(clock.get() + step);
            },
        );
        assert_eq!(result, Err(WindowsVideoError::Timeout));
        assert_eq!(stuck_sleeps, 5);
        assert_eq!(polls, 6);
        assert_eq!(stuck.len(), 1);
        assert!(stuck.free_queries.is_empty());

        // Succeeds if the query finishes on the final unthrottled poll right at the deadline.
        let mut edge: PendingFrameQueue<TrackedFrame, u32> = PendingFrameQueue::default();
        edge.push(tracked_frame(4, &dropped), 4, t0);
        let clock = std::cell::Cell::new(t0);
        let mut edge_sleeps = 0_u32;
        edge.drain_bounded(
            Duration::from_millis(5),
            || WindowsVideoError::Timeout,
            |_| Ok(clock.get().saturating_duration_since(t0) >= Duration::from_millis(5)),
            || clock.get(),
            |step| {
                edge_sleeps += 1;
                clock.set(clock.get() + step);
            },
        )
        .expect("drain succeeds at deadline");
        assert!(edge.is_empty());
        assert_eq!(*dropped.borrow(), vec![4]);
        assert_eq!(edge_sleeps, 5);
    }

    #[derive(Debug)]
    struct SimSubmitted {
        pts_us: u64,
        submitted_at_us: u64,
        keyframe: bool,
        from_staged: bool,
    }

    /// Pure-Rust discrete-event simulator modeling the capture loop's `SourceFrameAdmission` +
    /// 1-deep MFT short-interval staged handoff contract (including latest-wins supersession,
    /// static-tail flush, `force_keyframe` precedence over `retained`, and color-mode clear).
    struct OneDeepMftSimulator {
        encode_time_us: u64,
        fps_millihertz: u32,
        admission: tungstn_media::admission::SourceFrameAdmission,
        input_credits: u32,
        mft_free_at_us: Option<u64>,
        staged: Option<(u64, u64)>, // (pts_us, staged_at_us)
        retained: Option<u64>,
        last_submitted: Option<u64>,
        force_keyframe: bool,
        submitted: Vec<SimSubmitted>,
        admission_skips: u64,
        encoder_pressure_drops: u64,
        staged_handoffs: u64,
        staged_supersedes: u64,
        max_staged_depth: usize,
        max_handoff_wait_us: u64,
    }

    impl OneDeepMftSimulator {
        fn new(encode_time_us: u64, fps_millihertz: u32) -> Self {
            Self {
                encode_time_us,
                fps_millihertz,
                admission: tungstn_media::admission::SourceFrameAdmission::default(),
                input_credits: 1,
                mft_free_at_us: None,
                staged: None,
                retained: None,
                last_submitted: None,
                force_keyframe: false,
                submitted: Vec::new(),
                admission_skips: 0,
                encoder_pressure_drops: 0,
                staged_handoffs: 0,
                staged_supersedes: 0,
                max_staged_depth: 0,
                max_handoff_wait_us: 0,
            }
        }

        fn advance_mft_to(&mut self, now_us: u64) {
            if let Some(done_at) = self.mft_free_at_us
                && now_us >= done_at
            {
                self.mft_free_at_us = None;
                self.input_credits = 1;
                // Wakeup fires immediately at `done_at` -> flush staged before any later arrival.
                self.try_flush_staged(done_at);
            }
        }

        fn try_flush_staged(&mut self, now_us: u64) -> bool {
            if self.input_credits == 0 {
                return false;
            }
            let Some((pts_us, staged_at_us)) = self.staged.take() else {
                return false;
            };
            let keyframe = self.force_keyframe;
            self.force_keyframe = false;
            self.input_credits = 0;
            self.mft_free_at_us = Some(now_us + self.encode_time_us);
            self.last_submitted = Some(pts_us);
            self.retained = Some(pts_us);
            self.staged_handoffs += 1;
            self.max_handoff_wait_us = self
                .max_handoff_wait_us
                .max(now_us.saturating_sub(staged_at_us));
            self.submitted.push(SimSubmitted {
                pts_us,
                submitted_at_us: now_us,
                keyframe,
                from_staged: true,
            });
            true
        }

        fn on_wgc_frame(&mut self, arrival_us: u64) {
            self.advance_mft_to(arrival_us);
            let last_admitted_pts = self.staged.map(|(pts, _)| pts).or(self.last_submitted);
            let selected =
                self.admission
                    .select(arrival_us, last_admitted_pts, self.fps_millihertz);
            if !selected {
                self.admission_skips += 1;
                return;
            }
            if self.staged.is_some() && self.input_credits > 0 {
                self.try_flush_staged(arrival_us);
            }
            if self.staged.is_none() && self.input_credits > 0 {
                let keyframe = self.force_keyframe;
                self.force_keyframe = false;
                self.input_credits = 0;
                self.mft_free_at_us = Some(arrival_us + self.encode_time_us);
                self.last_submitted = Some(arrival_us);
                self.retained = Some(arrival_us);
                self.submitted.push(SimSubmitted {
                    pts_us: arrival_us,
                    submitted_at_us: arrival_us,
                    keyframe,
                    from_staged: false,
                });
            } else {
                // 1-deep stage (latest-wins supersession under sustained overload).
                if self.staged.take().is_some() {
                    self.encoder_pressure_drops += 1;
                    self.staged_supersedes += 1;
                }
                self.staged = Some((arrival_us, arrival_us));
                self.max_staged_depth = self.max_staged_depth.max(1);
            }
        }

        fn on_idle_tick(&mut self, now_us: u64) {
            self.advance_mft_to(now_us);
            self.try_flush_staged(now_us);
            if self.staged.is_none()
                && self.retained.is_some()
                && self.force_keyframe
                && self.input_credits > 0
                && self.last_submitted.is_none_or(|last| now_us > last)
            {
                self.force_keyframe = false;
                self.input_credits = 0;
                self.mft_free_at_us = Some(now_us + self.encode_time_us);
                self.last_submitted = Some(now_us);
                self.submitted.push(SimSubmitted {
                    pts_us: now_us,
                    submitted_at_us: now_us,
                    keyframe: true,
                    from_staged: false,
                });
            }
        }

        fn on_color_mode_transition(
            &mut self,
            previous: DisplayColorMode,
            next: DisplayColorMode,
            snapshot: &mut WindowsCaptureSnapshot,
        ) {
            let transition = ColorModeTransition::plan(previous, next, snapshot.hdr_active);
            if transition.recreate_pool || transition.clear_retained {
                self.staged = None;
            }
            if transition.clear_retained {
                self.retained = None;
            }
            transition.apply_snapshot(next, snapshot);
        }
    }

    #[test]
    fn staged_handoff_eliminates_short_interval_drops_across_refresh_rates() {
        for encode_time_us in [13_500_u64, 15_500] {
            for refresh_hz in [160_u64, 144, 90, 75] {
                let mut sim = OneDeepMftSimulator::new(encode_time_us, 60_000);
                let total_duration_us = 3_000_000_u64;
                let total_ticks = (total_duration_us * refresh_hz) / 1_000_000;
                let mut source_pts = std::collections::HashSet::new();

                for tick in 0..total_ticks {
                    let pts_us = 1_000_000 + (tick * 1_000_000 + refresh_hz / 2) / refresh_hz;
                    source_pts.insert(pts_us);
                    sim.on_wgc_frame(pts_us);
                }
                // Let the final staged frame (if any) flush after the 3.0 s burst.
                sim.on_idle_tick(1_000_000 + total_duration_us + encode_time_us * 2);

                assert_eq!(
                    sim.encoder_pressure_drops, 0,
                    "expected 0 drops at {refresh_hz} Hz -> 60 Hz with T_enc={encode_time_us} us"
                );
                assert_eq!(sim.staged_supersedes, 0);
                // At 144 Hz, the shortest selected interval is 2/144 s = 13_889 us, so T_enc = 13.5 ms
                // finishes before every arrival; all other (refresh_hz, T_enc) pairs require staging.
                let min_interval_us = match refresh_hz {
                    160 => 12_500,
                    144 => 13_889,
                    90 => 11_111,
                    75 => 13_333,
                    _ => unreachable!(),
                };
                if encode_time_us > min_interval_us {
                    assert!(
                        sim.staged_handoffs > 0,
                        "expected staged handoffs to bridge short intervals at {refresh_hz} Hz -> 60 Hz (T_enc={encode_time_us} us)"
                    );
                } else {
                    assert_eq!(sim.staged_handoffs, 0);
                }
                assert!(
                    sim.submitted.len() >= 179,
                    "expected ~180 frames over 3.0 s at {refresh_hz} Hz, got {}",
                    sim.submitted.len()
                );
                assert!(
                    sim.max_handoff_wait_us <= encode_time_us,
                    "handoff wait {} us exceeded encode_time {} us at {refresh_hz} Hz",
                    sim.max_handoff_wait_us,
                    encode_time_us
                );
                assert!(sim.staged.is_none());

                for entry in &sim.submitted {
                    assert!(
                        source_pts.contains(&entry.pts_us),
                        "submitted PTS {} must be an original source timestamp",
                        entry.pts_us
                    );
                }
                for pair in sim.submitted.windows(2) {
                    assert!(
                        pair[1].pts_us > pair[0].pts_us,
                        "submitted PTS must strictly increase at {refresh_hz} Hz"
                    );
                    assert!(
                        pair[1].submitted_at_us >= pair[0].submitted_at_us + encode_time_us,
                        "1-deep MFT submissions must be spaced by at least T_enc"
                    );
                }
            }
        }
    }

    #[test]
    fn staged_handoff_overload_supersession_static_tail_keyframe_and_color_transition() {
        // 1. Sustained overload (T_enc = 40 ms @ 160 Hz -> 60 Hz): bounded depth <= 1, supersession
        //    accounting, monotonic original PTS, and static-tail preservation.
        let mut sim = OneDeepMftSimulator::new(40_000, 60_000);
        let mut last_selected_pts = 0_u64;
        for tick in 0..80_u64 {
            let pts_us = 1_000_000 + tick * 6_250;
            let prev_skips = sim.admission_skips;
            sim.on_wgc_frame(pts_us);
            if sim.admission_skips == prev_skips {
                last_selected_pts = pts_us;
            }
        }
        assert!(sim.staged_supersedes > 0);
        assert_eq!(sim.encoder_pressure_drops, sim.staged_supersedes);
        assert_eq!(sim.max_staged_depth, 1);
        assert!(
            sim.staged.is_some(),
            "latest selected frame should remain staged at end of overload burst"
        );
        // Source goes static: MFT completion must flush the final staged frame so viewer sees it.
        sim.on_idle_tick(1_000_000 + 80 * 6_250 + 50_000);
        assert!(sim.staged.is_none());
        assert_eq!(
            sim.submitted.last().map(|s| s.pts_us),
            Some(last_selected_pts),
            "static-tail preservation must flush the freshest staged frame"
        );
        for pair in sim.submitted.windows(2) {
            assert!(pair[1].pts_us > pair[0].pts_us);
        }

        // 2. `force_keyframe` precedence: fresher staged frame takes priority over stale retained.
        let mut kf_sim = OneDeepMftSimulator::new(15_000, 60_000);
        kf_sim.on_wgc_frame(1_000_000); // submitted immediately; MFT busy until 1_015_000.
        kf_sim.on_wgc_frame(1_012_500); // short interval -> staged (pts = 1_012_500).
        assert_eq!(kf_sim.staged.map(|(pts, _)| pts), Some(1_012_500));
        kf_sim.force_keyframe = true;
        // Idle tick before MFT finishes must NOT emit a stale retained keyframe while staged exists.
        kf_sim.on_idle_tick(1_013_000);
        assert_eq!(kf_sim.submitted.len(), 1);
        assert!(kf_sim.force_keyframe);
        // When MFT finishes at 1_015_000, the fresher staged frame flushes WITH keyframe=true!
        kf_sim.on_idle_tick(1_015_000);
        assert_eq!(kf_sim.submitted.len(), 2);
        let flushed = &kf_sim.submitted[1];
        assert_eq!(flushed.pts_us, 1_012_500);
        assert!(flushed.keyframe);
        assert!(flushed.from_staged);
        assert!(!kf_sim.force_keyframe);

        // 3. `ColorModeTransition` clears staged SDR frame so it is never flushed into HDR mode.
        let mut cm_sim = OneDeepMftSimulator::new(15_000, 60_000);
        let mut snapshot = WindowsCaptureSnapshot::default();
        cm_sim.on_wgc_frame(2_000_000); // submitted SDR; MFT busy until 2_015_000.
        cm_sim.on_wgc_frame(2_012_500); // staged SDR frame.
        assert_eq!(cm_sim.staged.map(|(pts, _)| pts), Some(2_012_500));
        cm_sim.on_color_mode_transition(DisplayColorMode::Sdr, HDR_200, &mut snapshot);
        assert!(cm_sim.staged.is_none());
        assert!(cm_sim.retained.is_none());
        assert!(snapshot.hdr_active);
        assert_eq!(snapshot.hdr_transitions, 1);
        // When MFT credit returns at 2_015_000, the cleared SDR frame must NOT be flushed.
        cm_sim.on_idle_tick(2_015_000);
        assert_eq!(cm_sim.submitted.len(), 1);
    }
}

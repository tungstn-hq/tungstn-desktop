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
use std::time::Duration;
use tungstn_media::{ScreenShareStageTiming, VideoCodec, VideoResolution};

/// Maximum wait for the first captured frame on a cross-adapter Optimus NVIDIA session before
/// tearing down dGPU resources and falling back to adapter 0 + Media Foundation.
pub(crate) const OPTIMUS_CROSS_ADAPTER_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(2);

/// Standard startup wait for the first captured frame before timing out.
pub(crate) const STARTUP_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg_attr(
    not(target_os = "windows"),
    allow(
        dead_code,
        reason = "public Windows snapshot fields are compiled under non-Windows cfg(test) for ColorModeTransition verification"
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

/// Decides whether an NVIDIA NVENC startup failure may cleanly tear down dGPU resources and retry
/// on `Gpu::new()` (adapter 0) + `MfEncoder`.
///
/// Fallback is strictly forbidden:
/// - after the first encoded frame has been delivered (preserving Tungstn's no-silent-reacquire
///   security invariant on mid-stream `DeviceLost`/`Timeout`),
/// - when `TUNGSTN_WINDOWS_ENCODER=nvenc` disables fallback, or
/// - on non-backend errors such as `PermissionDenied` or `SourceUnavailable`.
pub(crate) const fn should_fallback_nvenc_to_mf_before_first_frame(
    allow_mf_fallback: bool,
    delivered_first_frame: bool,
    error: &WindowsVideoError,
) -> bool {
    if !allow_mf_fallback || delivered_first_frame {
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

    fn apply<T>(
        self,
        next: DisplayColorMode,
        snapshot: &mut WindowsCaptureSnapshot,
        retained: &mut Option<T>,
    ) {
        if self.clear_retained {
            *retained = None;
        }
        if self.count_hdr_transition {
            snapshot.hdr_transitions = snapshot.hdr_transitions.saturating_add(1);
        }
        snapshot.hdr_active = next.is_hdr();
    }
}

#[cfg(target_os = "windows")]
pub use imp::WindowsCaptureSession;

#[cfg(target_os = "windows")]
mod imp {
    #![allow(
        unsafe_code,
        reason = "audited WGC/D3D11/Win32 event interop with thread-owned COM resources"
    )]

    use super::{
        CaptureBackendPlan, ColorModeTransition, WindowsCaptureSnapshot, plan_capture_backend,
        should_fallback_nvenc_to_mf_before_first_frame, startup_first_frame_timeout,
    };
    use crate::{
        WindowsCaptureOptions, WindowsVideoError,
        display_color::{DisplayColorMode, DisplayColorResolver},
        encoder::{Encoder, WindowsEncoderPreference, windows_encoder_preference},
        fit_resolution,
        gpu::{AdapterLuid, Converter, Gpu, enumerate_hardware_adapters, monitor_adapter_luid},
        runtime::Runtime,
        sources,
    };
    use std::{
        collections::VecDeque,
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

    const NVENC_WGC_POOL_FRAMES: i32 = 4;
    const MF_WGC_POOL_FRAMES: i32 = 2;
    const WGC_RETIREMENT_TIMEOUT: Duration = Duration::from_secs(2);
    const WGC_RECREATE_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);
    const MODESET_RETRY_INTERVAL: Duration = Duration::from_millis(50);
    const MODESET_UNRESOLVED_TIMEOUT: Duration = Duration::from_secs(2);

    /// Ref-counted Win32 auto-reset event handle shared safely between the WinRT `FrameArrived`
    /// threadpool callback and the capture loop's `WaitForMultipleObjects`.
    struct Win32Event(HANDLE);

    // SAFETY: Win32 event kernel objects are explicitly designed for cross-thread signaling and
    // waiting (`SetEvent` / `WaitForMultipleObjects`).
    unsafe impl Send for Win32Event {}
    // SAFETY: Concurrent `SetEvent` and `WaitForMultipleObjects` on a live handle kept alive by
    // `Arc<Win32Event>` is thread-safe; `CloseHandle` only runs after all holders drop.
    unsafe impl Sync for Win32Event {}

    impl Win32Event {
        fn new_auto_reset() -> Result<Self, WindowsVideoError> {
            // SAFETY: unnamed auto-reset Win32 event with default security attributes.
            let handle = unsafe { CreateEventW(None, false, false, None)? };
            Ok(Self(handle))
        }

        fn signal(&self) {
            // SAFETY: `self.0` is a live owned Win32 event handle.
            unsafe {
                let _ = SetEvent(self.0);
            }
        }

        fn handle(&self) -> HANDLE {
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
        snapshots: watch::Receiver<WindowsCaptureSnapshot>,
        thread: Option<JoinHandle<()>>,
    }

    impl WindowsCaptureSession {
        pub fn start(
            options: WindowsCaptureOptions,
        ) -> Result<(Self, EncodedFrameReceiver), WindowsVideoError> {
            let options = options.validate()?;
            let (sender, receiver) =
                encoded_frame_channel(3).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
            let output = Arc::new(EncoderOutput::new(sender));
            let rate = Arc::new(Mutex::new(None));
            let (snapshots, state) = watch::channel(WindowsCaptureSnapshot::default());
            let worker_output = output.clone();
            let worker_rate = rate.clone();
            let thread = std::thread::Builder::new()
                .name("windows-video".into())
                .spawn(move || {
                    let mut snapshot = WindowsCaptureSnapshot::default();
                    if let Err(error) = run(
                        options,
                        &worker_output,
                        &worker_rate,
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
        }

        pub fn set_rate(&self, bitrate_bps: u64, fps_millihertz: u32) {
            *self.rate.lock().expect("capture rate mutex poisoned") =
                Some((bitrate_bps, fps_millihertz));
        }

        pub async fn shutdown(mut self) {
            self.output.stopped.store(true, Ordering::Release);
            if let Some(thread) = self.thread.take() {
                let _ = tokio::task::spawn_blocking(move || thread.join()).await;
            }
        }
    }

    impl Drop for WindowsCaptureSession {
        fn drop(&mut self) {
            self.output.stopped.store(true, Ordering::Release);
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
            let frame_arrived_event = Arc::new(Win32Event::new_auto_reset()?);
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

    struct RetiredWgcFrame {
        _frame: Frame,
        query: ID3D11Query,
        submitted_at: Instant,
    }

    /// Retires WGC `Frame` objects non-blockingly via `D3D11_QUERY_EVENT` +
    /// `D3D11_ASYNC_GETDATA_DONOTFLUSH` so `Frame::Close()` never hands a surface back to DWM
    /// while `VideoProcessorBlt` / `HdrToneMapper` is still reading it on the GPU.
    #[derive(Default)]
    struct PendingWgcFrames {
        in_flight: VecDeque<RetiredWgcFrame>,
        free_queries: Vec<ID3D11Query>,
    }

    impl PendingWgcFrames {
        fn take_query(&mut self, gpu: &Gpu) -> Result<ID3D11Query, WindowsVideoError> {
            if let Some(query) = self.free_queries.pop() {
                Ok(query)
            } else {
                gpu.create_event_query()
            }
        }

        fn return_query(&mut self, query: ID3D11Query) {
            if self.free_queries.len() < 8 {
                self.free_queries.push(query);
            }
        }

        fn push(&mut self, frame: Frame, query: ID3D11Query) {
            self.in_flight.push_back(RetiredWgcFrame {
                _frame: frame,
                query,
                submitted_at: Instant::now(),
            });
        }

        fn retire_completed(&mut self, gpu: &Gpu) -> Result<(), WindowsVideoError> {
            while let Some(front) = self.in_flight.front() {
                if gpu.poll_event_query_nonblocking(&front.query)? {
                    if let Some(done) = self.in_flight.pop_front() {
                        self.return_query(done.query);
                    }
                } else {
                    if front.submitted_at.elapsed() >= WGC_RETIREMENT_TIMEOUT {
                        return Err(WindowsVideoError::Timeout);
                    }
                    break;
                }
            }
            Ok(())
        }

        fn drain_bounded(&mut self, gpu: &Gpu) -> Result<(), WindowsVideoError> {
            let deadline = Instant::now() + WGC_RECREATE_DRAIN_TIMEOUT;
            while !self.in_flight.is_empty() {
                self.retire_completed(gpu)?;
                if self.in_flight.is_empty() {
                    break;
                }
                if Instant::now() >= deadline {
                    return Err(WindowsVideoError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(())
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
        output: &Arc<EncoderOutput<WindowsVideoError>>,
        rate: &Mutex<Option<(u64, u32)>>,
        snapshots: &watch::Sender<WindowsCaptureSnapshot>,
        snapshot: &mut WindowsCaptureSnapshot,
    ) -> Result<(), WindowsVideoError> {
        // Declared first, dropped last: no COM/WinRT objects outlive apartment/MF shutdown.
        let _runtime = Runtime::new()?;
        let plan = resolve_initial_plan(options)?;
        match run_with_plan(plan, options, output, rate, snapshots, snapshot) {
            Ok(()) => Ok(()),
            Err(error) => {
                let delivered_first_frame = output.stats.encoded.load(Ordering::Acquire) > 0;
                if let CaptureBackendPlan::Nvenc {
                    adapter_luid,
                    cross_adapter,
                    allow_mf_fallback,
                } = plan
                    && should_fallback_nvenc_to_mf_before_first_frame(
                        allow_mf_fallback,
                        delivered_first_frame,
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
                        output,
                        rate,
                        snapshots,
                        snapshot,
                    );
                }
                Err(error)
            }
        }
    }

    fn run_with_plan(
        plan: CaptureBackendPlan,
        options: WindowsCaptureOptions,
        output: &Arc<EncoderOutput<WindowsVideoError>>,
        rate: &Mutex<Option<(u64, u32)>>,
        snapshots: &watch::Sender<WindowsCaptureSnapshot>,
        snapshot: &mut WindowsCaptureSnapshot,
    ) -> Result<(), WindowsVideoError> {
        let gpu = match plan {
            CaptureBackendPlan::Nvenc { adapter_luid, .. } => Gpu::new_for_luid(adapter_luid)?,
            CaptureBackendPlan::MediaFoundation => Gpu::new()?,
        };
        let mut color_monitor = DisplayColorMonitor::new(options.source)?;
        let pool_frames = match plan {
            CaptureBackendPlan::Nvenc { .. } => NVENC_WGC_POOL_FRAMES,
            CaptureBackendPlan::MediaFoundation => MF_WGC_POOL_FRAMES,
        };
        let capture = Capture::new(&gpu, options, color_monitor.mode(), pool_frames)?;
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
                let enc = Encoder::new_nvenc(&gpu, encoder_config, output.clone())?;
                if let Some(nvenc) = enc.as_nvenc() {
                    nvenc.attach_converter_views(&gpu, &converter)?;
                }
                enc
            }
            CaptureBackendPlan::MediaFoundation => {
                Encoder::new_mf(&gpu, encoder_config, output.clone())?
            }
        };

        let defer_encoder_announcement = matches!(
            plan,
            CaptureBackendPlan::Nvenc {
                cross_adapter: true,
                allow_mf_fallback: true,
                ..
            }
        );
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
        let mut admission = SourceFrameAdmission::default();
        let mut last_submitted = None;
        let mut retained = None;
        let mut pending_wgc = PendingWgcFrames::default();
        let start = Instant::now();
        let mut sampled = start;
        let mut last_turn = start;
        let mut last_count = 0;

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
                log_and_quarantine_fatal(&gpu, &encoder, "WGC frame retirement failed", &error);
                return Err(error);
            }

            if let Some((bitrate, fps)) = rate.lock().expect("capture rate mutex poisoned").take()
                && let Err(error) =
                    encoder.set_rate(bitrate, fps.min(u32::from(options.max_fps) * 1000))
            {
                log_and_quarantine_fatal(&gpu, &encoder, "encoder set_rate failed", &error);
                return Err(error);
            }

            let poll_started = Instant::now();
            if let Err(error) = encoder.poll() {
                log_and_quarantine_fatal(&gpu, &encoder, "encoder poll failed", &error);
                return Err(error);
            }
            record_timing(
                &mut snapshot.encoder_poll,
                poll_started.elapsed(),
                options.max_fps,
            );

            if snapshot.encoder_id.is_none() && output.stats.encoded.load(Ordering::Acquire) > 0 {
                snapshot.encoder_id = Some(encoder.implementation_id().to_owned());
                snapshots.send_replace(snapshot.clone());
            }

            if output.frames.take_keyframe_request() {
                output.force_keyframe.store(true, Ordering::Release);
            }

            let periodic_due = now.duration_since(sampled) >= Duration::from_millis(500);
            if periodic_due {
                let check_started = Instant::now();
                sources::revalidate(options.source)?;
                sources::require_interactive(options.source)?;
                record_timing(
                    &mut snapshot.source_check,
                    check_started.elapsed(),
                    options.max_fps,
                );
            }

            if let Some((previous, next_mode)) =
                color_monitor.poll(now, periodic_due, options.source, snapshot, options.max_fps)?
            {
                let transition =
                    ColorModeTransition::plan(previous, next_mode, snapshot.hdr_active);
                if transition.recreate_pool {
                    if let Err(error) = pending_wgc.drain_bounded(&gpu) {
                        log_and_quarantine_fatal(
                            &gpu,
                            &encoder,
                            "WGC drain before Recreate failed",
                            &error,
                        );
                        return Err(error);
                    }
                    capture.recreate_pool(next_mode.wgc_pixel_format(), size)?;
                    converter.set_mode(&gpu, next_mode)?;
                }
                if transition.clear_retained
                    && let Some(nvenc) = encoder.as_nvenc()
                {
                    nvenc.clear_retained();
                }
                transition.apply(next_mode, snapshot, &mut retained);
                tracing::info!(
                    ?previous,
                    next = ?next_mode,
                    hdr_transitions = snapshot.hdr_transitions,
                    "Windows display color mode changed"
                );
                snapshots.send_replace(snapshot.clone());
            }

            if periodic_due {
                update_output_stats(snapshot, output);
                snapshot.actual_fps_millihertz = ((snapshot.encoded - last_count) * 1_000_000_000
                    / now.duration_since(sampled).as_micros().max(1) as u64)
                    as u32;
                last_count = snapshot.encoded;
                sampled = now;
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
                    // SAFETY: the capture frame owns this texture through format check and GPU
                    // conversion (either `gpu.wait()` on MF or deferred query retirement on NVENC).
                    let texture: ID3D11Texture2D = unsafe { surface.GetInterface()? };
                    let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
                    // SAFETY: owned D3D11 texture with valid output descriptor pointer.
                    unsafe {
                        texture.GetDesc(&mut tex_desc);
                    }
                    let current_mode = color_monitor.mode();
                    // Skip stale pre-Recreate transitional frames before mutating
                    // SourceFrameAdmission or counting admission_skips / conversions / last_submitted.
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
                    let selected =
                        admission.select(pts, last_submitted, encoder.config().fps_millihertz);
                    if selected && encoder.can_admit() {
                        if let Some(nvenc) = encoder.as_nvenc() {
                            let query = pending_wgc.take_query(&gpu)?;
                            let conversion_started = Instant::now();
                            let slot_opt = match nvenc.convert_into_free_slot(
                                &gpu,
                                &mut converter,
                                &texture,
                                options.source,
                                current_mode,
                                Some(&query),
                            ) {
                                Ok(slot_opt) => slot_opt,
                                Err(error) => {
                                    pending_wgc.return_query(query);
                                    log_and_quarantine_fatal(
                                        &gpu,
                                        &encoder,
                                        "async NV12 conversion failed",
                                        &error,
                                    );
                                    return Err(error);
                                }
                            };
                            let Some(slot_idx) = slot_opt else {
                                pending_wgc.return_query(query);
                                continue;
                            };
                            // Retain the WGC frame until its GPU event query signals completion.
                            pending_wgc.push(frame, query);
                            record_timing(
                                &mut snapshot.gpu_conversion,
                                conversion_started.elapsed(),
                                options.max_fps,
                            );
                            snapshot.conversions += 1;
                            let force = output.force_keyframe.load(Ordering::Acquire);
                            let submit_started = Instant::now();
                            let accepted = match nvenc.submit_slot(slot_idx, pts, force) {
                                Ok(accepted) => accepted,
                                Err(error) => {
                                    log_and_quarantine_fatal(
                                        &gpu,
                                        &encoder,
                                        "NVENC submit_slot failed",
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
                        } else {
                            let conversion_started = Instant::now();
                            let Some(converted) = converter.convert_frame(
                                &gpu,
                                &texture,
                                options.source,
                                current_mode,
                            )?
                            else {
                                continue;
                            };
                            record_timing(
                                &mut snapshot.gpu_conversion,
                                conversion_started.elapsed(),
                                options.max_fps,
                            );
                            snapshot.conversions += 1;
                            let force = output.force_keyframe.load(Ordering::Acquire);
                            let submit_started = Instant::now();
                            let accepted = encoder.encode(&converted, pts, force)?;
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
                                retained = Some(converted);
                            } else {
                                snapshot.encoder_pressure_drops += 1;
                            }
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
                    if let Some(nvenc) = encoder.as_nvenc() {
                        if nvenc.has_retained() {
                            if output.force_keyframe.load(Ordering::Acquire) && nvenc.can_admit() {
                                let pts = sources::monotonic_us()?;
                                if last_submitted.is_none_or(|last| pts > last) {
                                    match nvenc.encode_retained_keyframe(pts) {
                                        Ok(true) => {
                                            last_submitted = Some(pts);
                                            output.force_keyframe.store(false, Ordering::Release);
                                        }
                                        Ok(false) => {}
                                        Err(err) => {
                                            log_and_quarantine_fatal(
                                                &gpu,
                                                &encoder,
                                                "NVENC retained keyframe recovery failed",
                                                &err,
                                            );
                                            return Err(err);
                                        }
                                    }
                                }
                            }
                        } else if last_submitted.is_none()
                            && now.duration_since(start) >= first_frame_timeout
                        {
                            let err = WindowsVideoError::Timeout;
                            log_and_quarantine_fatal(
                                &gpu,
                                &encoder,
                                "NVENC startup timed out before first frame",
                                &err,
                            );
                            return Err(err);
                        }

                        // Wake immediately on either a newly arrived WGC frame or the oldest
                        // in-flight NVENC completion event (bounded to 16 ms for control/stop checks).
                        if let Some(nvenc_event) = nvenc.oldest_async_event() {
                            let handles = [capture.frame_arrived_event.handle(), nvenc_event];
                            // SAFETY: both handles remain live across the bounded 16 ms wait.
                            unsafe {
                                let _ = WaitForMultipleObjects(&handles, false, 16);
                            }
                        } else {
                            let wait_ms = if nvenc.has_pending() && !nvenc.is_async_enabled() {
                                2
                            } else {
                                16
                            };
                            let handles = [capture.frame_arrived_event.handle()];
                            // SAFETY: `frame_arrived_event` handle stays live for the wait.
                            unsafe {
                                let _ = WaitForMultipleObjects(&handles, false, wait_ms);
                            }
                        }
                    } else {
                        if let Some(texture) = retained.as_ref() {
                            if output.force_keyframe.load(Ordering::Acquire) && encoder.can_admit()
                            {
                                // Explicit recovery only: sample the same QPC clock as WGC. Normal
                                // admission never repeats an image or manufactures source timestamps.
                                let pts = sources::monotonic_us()?;
                                if last_submitted.is_none_or(|last| pts > last)
                                    && encoder.encode(texture, pts, true)?
                                {
                                    last_submitted = Some(pts);
                                    output.force_keyframe.store(false, Ordering::Release);
                                }
                            }
                        } else if last_submitted.is_none()
                            && now.duration_since(start) > first_frame_timeout
                        {
                            // Only enforce the startup timeout before the first submitted frame;
                            // `retained` is intentionally cleared across display color-mode transitions.
                            return Err(WindowsVideoError::Timeout);
                        }
                        std::thread::sleep(Duration::from_millis(2));
                    }
                }
                Err(error) => {
                    let converted = WindowsVideoError::from(error);
                    log_and_quarantine_fatal(
                        &gpu,
                        &encoder,
                        "WGC TryGetNextFrame failed",
                        &converted,
                    );
                    return Err(converted);
                }
            }
        }

        if let Err(error) = encoder.complete() {
            log_and_quarantine_fatal(
                &gpu,
                &encoder,
                "encoder complete on shutdown failed",
                &error,
            );
            return Err(error);
        }
        let _ = pending_wgc.drain_bounded(&gpu);
        update_output_stats(snapshot, output);
        Ok(())
    }

    fn log_and_quarantine_fatal(
        gpu: &Gpu,
        encoder: &Encoder,
        stage: &'static str,
        error: &WindowsVideoError,
    ) {
        if matches!(
            error,
            WindowsVideoError::DeviceLost | WindowsVideoError::Timeout
        ) {
            tracing::error!(
                luid = %gpu.luid,
                adapter = %gpu.description(),
                encoder = %encoder.implementation_id(),
                device_removed_reason = ?gpu.device_removed_reason(),
                error = %error,
                "{stage}"
            );
            encoder.mark_poisoned();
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

        // Same-adapter monitor on dGPU keeps standard 5 s startup timeout.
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
                should_fallback_nvenc_to_mf_before_first_frame(true, false, &recoverable),
                "expected startup fallback for {recoverable:?}"
            );
            // Mid-stream: NEVER fallback or silently reacquire after first encoded frame!
            assert!(
                !should_fallback_nvenc_to_mf_before_first_frame(true, true, &recoverable),
                "mid-stream fallback must be forbidden for {recoverable:?}"
            );
            // Explicit TUNGSTN_WINDOWS_ENCODER=nvenc: NEVER fallback!
            assert!(
                !should_fallback_nvenc_to_mf_before_first_frame(false, false, &recoverable),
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
                !should_fallback_nvenc_to_mf_before_first_frame(true, false, &non_recoverable),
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
}

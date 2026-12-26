//! One native thread owns WGC, the D3D context and the asynchronous MFT. Only
//! bounded encoded output, controls and low-frequency snapshots cross that boundary.
#![allow(
    unsafe_code,
    reason = "audited WGC/D3D interop with thread-owned COM resources"
)]
use crate::{
    WindowsCaptureOptions, WindowsVideoError,
    display_color::{DisplayColorMode, DisplayColorResolver},
    encoder::Encoder,
    fit_resolution,
    gpu::{Converter, Gpu},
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
        Foundation::{E_NOINTERFACE, HWND},
        Graphics::{
            Direct3D11::{D3D11_TEXTURE2D_DESC, ID3D11Texture2D},
            Dxgi::IDXGIDevice,
            Gdi::HMONITOR,
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
    },
    core::{Interface, factory},
};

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
    item: GraphicsCaptureItem,
    closed_token: i64,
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
        let _ = self.pool.Close();
        let _ = self.item.RemoveClosed(self.closed_token);
    }
}
impl Capture {
    fn new(
        gpu: &Gpu,
        options: WindowsCaptureOptions,
        initial_mode: DisplayColorMode,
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
            2,
            size,
        )?;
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
            item,
            closed_token,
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
        self.pool.Recreate(&self.d3d_device, format, 2, size)?;
        Ok(())
    }

    fn apply_borderless_access(&self) {
        if self.borderless_access_granted.swap(false, Ordering::AcqRel) {
            // This optional preference must not fail an otherwise valid capture.
            let _ = self.session.SetIsBorderRequired(false);
        }
    }
}

const MODESET_RETRY_INTERVAL: Duration = Duration::from_millis(50);
const MODESET_UNRESOLVED_TIMEOUT: Duration = Duration::from_secs(2);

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

fn run(
    options: WindowsCaptureOptions,
    output: &Arc<EncoderOutput<WindowsVideoError>>,
    rate: &Mutex<Option<(u64, u32)>>,
    snapshots: &watch::Sender<WindowsCaptureSnapshot>,
    snapshot: &mut WindowsCaptureSnapshot,
) -> Result<(), WindowsVideoError> {
    // Declared first, dropped last: no COM/WinRT objects outlive apartment/MF shutdown.
    let _runtime = Runtime::new()?;
    let gpu = Gpu::new()?;
    let mut color_monitor = DisplayColorMonitor::new(options.source)?;
    let capture = Capture::new(&gpu, options, color_monitor.mode())?;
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
    let mut encoder = Encoder::new(
        &gpu,
        EncoderConfig {
            codec: options.codec,
            resolution,
            bitrate_bps: options.bitrate_bps,
            fps_millihertz: u32::from(options.max_fps) * 1000,
        },
        output.clone(),
    )?;
    snapshot.encoder_id = Some(encoder.implementation_id().to_owned());
    snapshot.resolution = Some(resolution);
    snapshot.hdr_active = color_monitor.mode().is_hdr();
    snapshot.default_min_update_interval_us =
        capture.min_update_interval_us.map(|interval| interval.0);
    snapshot.applied_min_update_interval_us =
        capture.min_update_interval_us.map(|interval| interval.1);
    snapshots.send_replace(snapshot.clone());
    let mut admission = SourceFrameAdmission::default();
    let mut last_submitted = None;
    let mut retained = None;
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
        if let Some((bitrate, fps)) = rate.lock().expect("capture rate mutex poisoned").take() {
            encoder.set_rate(bitrate, fps.min(u32::from(options.max_fps) * 1000))?;
        }
        let poll_started = Instant::now();
        encoder.poll()?; // A single quiet frame must produce output without another capture.
        record_timing(
            &mut snapshot.encoder_poll,
            poll_started.elapsed(),
            options.max_fps,
        );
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
            let transition = ColorModeTransition::plan(previous, next_mode, snapshot.hdr_active);
            if transition.recreate_pool {
                capture.recreate_pool(next_mode.wgc_pixel_format(), size)?;
                converter.set_mode(&gpu, next_mode)?;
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
                // SAFETY: the capture frame owns this texture through format check and GPU conversion/wait.
                let texture: ID3D11Texture2D = unsafe { surface.GetInterface()? };
                let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
                // SAFETY: owned D3D11 texture with valid output descriptor pointer.
                unsafe {
                    texture.GetDesc(&mut tex_desc);
                }
                let current_mode = color_monitor.mode();
                // Skip stale pre-Recreate transitional frames before mutating SourceFrameAdmission
                // or counting admission_skips / conversions / last_submitted.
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
                    let conversion_started = Instant::now();
                    let Some(converted) =
                        converter.convert_frame(&gpu, &texture, options.source, current_mode)?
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
                if let Some(texture) = retained.as_ref() {
                    if output.force_keyframe.load(Ordering::Acquire) && encoder.can_admit() {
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
                    && now.duration_since(start) > Duration::from_secs(5)
                {
                    // Only enforce the 5 s startup timeout before the first submitted frame;
                    // `retained` is intentionally cleared across display color-mode transitions.
                    return Err(WindowsVideoError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(error) => return Err(error.into()),
        }
    }
    encoder.complete()?;
    update_output_stats(snapshot, output);
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;

    const HDR_200: DisplayColorMode = DisplayColorMode::Hdr {
        sdr_white_level_milli: 2_500,
        max_luminance_nits: 1_000,
    };
    const HDR_320: DisplayColorMode = DisplayColorMode::Hdr {
        sdr_white_level_milli: 4_000,
        max_luminance_nits: 1_000,
    };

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

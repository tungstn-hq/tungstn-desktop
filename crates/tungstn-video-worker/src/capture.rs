use std::{future::Future, pin::Pin, sync::Arc};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos::run_native_capture;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use windows::run_native_capture;

#[cfg(target_os = "linux")]
use std::time::{Duration, Instant};

use tokio::{sync::mpsc, task::AbortHandle};
use tokio_util::sync::CancellationToken;
use tungstn_media_worker_protocol::{
    CaptureId, CaptureStatus, ScreenShareRequest, VideoCodecSet, WorkerEvent, WorkerEventEnvelope,
    WorkerFaultCode, WorkerGeneration, WorkerMediaCapabilities, WorkerScreenCaptureBackend,
};
#[cfg(target_os = "linux")]
use tungstn_media_worker_protocol::{
    CaptureMemoryPath, CaptureMetrics, CapturePipelineMetrics, CaptureSourceTypes,
};

#[cfg(target_os = "linux")]
use tungstn_media::{
    CodecConfigEpoch, EncodedAccessUnit, EncodedFrameType, MediaTimestamp, VideoCodec,
    VideoCodecProfile, VideoResolution,
};
#[cfg(target_os = "linux")]
use tungstn_video_linux::{
    CaptureMemoryType, NvencPortalStartError, PipeWireCaptureError, PipeWireCaptureOptions,
    PipeWireCaptureState, PipeWireCaptureStatus, PipeWireNvencVideoCaptureSession,
    PipeWireNvencVideoConfig, PipeWireVaapiAv1Config, PipeWireVaapiH264Config,
    PipeWireVaapiVideoConfig, PipeWireVideoCaptureSession, PipeWireVideoFrame,
    PipeWireVideoPipelineMetrics, PortalCapabilities, PortalCaptureError, PortalCaptureRequest,
    PortalCaptureSession, PortalCursorMode, PortalSourceKind, VaapiAv1EncoderConfig,
    VaapiAv1EncoderSession, VaapiProbeReport, nvenc_av1_opt_in_enabled, probe_dma_buf_modifiers,
    probe_linux_nvenc_capabilities, probe_vaapi_encoder_capabilities,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaptureTaskCompletion {
    Completed,
    Panicked,
    Aborted,
}

#[derive(Debug)]
#[allow(
    clippy::large_enum_variant,
    reason = "the bounded capture event queue carries frame events inline without another allocation per frame"
)]
pub(crate) enum CaptureTaskEvent {
    Protocol(WorkerEventEnvelope),
    Finished {
        capture_id: CaptureId,
        completion: CaptureTaskCompletion,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaptureControl {
    RequestKeyframe,
    // Keep wire units through the platform seam; each backend owns any required conversion.
    SetRate {
        bitrate_bps: u64,
        framerate_millihertz: u32,
    },
}

const CAPTURE_CONTROL_CAPACITY: usize = 8;

pub(crate) type CaptureFuture = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;

/// The one intentionally dynamic platform seam in the video worker.
///
/// Dispatch happens once when a capture starts. Frames stay inside the concrete platform future,
/// so the hot path does not pay for virtual calls or cross-platform type erasure per frame.
pub(crate) trait CapturePlatform: Send + Sync + 'static {
    fn run_capture(
        &self,
        generation: WorkerGeneration,
        request: ScreenShareRequest,
        cancellation: CancellationToken,
        control_rx: mpsc::Receiver<CaptureControl>,
        event_tx: mpsc::Sender<CaptureTaskEvent>,
    ) -> CaptureFuture;
}

#[derive(Debug, Default)]
pub(crate) struct NativeCapturePlatform {
    #[cfg(target_os = "windows")]
    local_preview: std::sync::Mutex<Option<tungstn_video_windows::WindowsLocalPreviewChannel>>,
}

#[cfg(target_os = "windows")]
impl NativeCapturePlatform {
    pub(crate) fn with_local_preview(
        local_preview: Option<tungstn_video_windows::WindowsLocalPreviewChannel>,
    ) -> Self {
        Self {
            local_preview: std::sync::Mutex::new(local_preview),
        }
    }
}

impl CapturePlatform for NativeCapturePlatform {
    fn run_capture(
        &self,
        generation: WorkerGeneration,
        request: ScreenShareRequest,
        cancellation: CancellationToken,
        control_rx: mpsc::Receiver<CaptureControl>,
        event_tx: mpsc::Sender<CaptureTaskEvent>,
    ) -> CaptureFuture {
        #[cfg(target_os = "windows")]
        {
            let local_preview = self
                .local_preview
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            Box::pin(run_native_capture(
                generation,
                request,
                cancellation,
                control_rx,
                event_tx,
                local_preview,
            ))
        }
        #[cfg(not(target_os = "windows"))]
        {
            Box::pin(run_native_capture(
                generation,
                request,
                cancellation,
                control_rx,
                event_tx,
            ))
        }
    }
}

#[cfg(target_os = "linux")]
const LINUX_ENCODER_ENV: &str = "TUNGSTN_LINUX_ENCODER";

#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LinuxEncoderPreference {
    Auto,
    Nvenc,
    Vaapi,
}

#[cfg(any(target_os = "linux", test))]
impl LinuxEncoderPreference {
    fn from_str_or_auto(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => Some(Self::Auto),
            "nvenc" => Some(Self::Nvenc),
            "vaapi" => Some(Self::Vaapi),
            _ => None,
        }
    }

    #[cfg(target_os = "linux")]
    fn from_env() -> Self {
        let Ok(raw) = std::env::var(LINUX_ENCODER_ENV) else {
            return Self::Auto;
        };
        if let Some(pref) = Self::from_str_or_auto(&raw) {
            return pref;
        }
        tracing::warn!(
            value = %raw,
            env = LINUX_ENCODER_ENV,
            "ignoring unknown Linux encoder override; defaulting to auto (NVENC > VA-API)"
        );
        Self::Auto
    }

    #[cfg(target_os = "linux")]
    const fn allows_nvenc(self) -> bool {
        matches!(self, Self::Auto | Self::Nvenc)
    }

    #[cfg(target_os = "linux")]
    const fn allows_vaapi(self) -> bool {
        matches!(self, Self::Auto | Self::Vaapi)
    }
}

#[cfg(target_os = "linux")]
pub(crate) async fn probe_native_media_capabilities() -> WorkerMediaCapabilities {
    let preference = LinuxEncoderPreference::from_env();
    let (portal, nvenc, vaapi) = tokio::join!(
        PortalCapabilities::probe(),
        async {
            if preference.allows_nvenc() {
                tokio::task::spawn_blocking(probe_linux_nvenc_capabilities)
                    .await
                    .ok()
            } else {
                None
            }
        },
        async {
            if preference.allows_vaapi() {
                tokio::task::spawn_blocking(|| {
                    let report = probe_vaapi_encoder_capabilities();
                    let av1_publishable = probe_av1_publication(&report);
                    (report, av1_publishable)
                })
                .await
                .ok()
            } else {
                None
            }
        },
    );
    let (portal_interface_version, source_types) = portal.map_or((None, None), |capabilities| {
        let mut bits = 0_u8;
        if capabilities.supports_source(PortalSourceKind::Monitor) {
            bits |= CaptureSourceTypes::MONITOR.bits();
        }
        if capabilities.supports_source(PortalSourceKind::Window) {
            bits |= CaptureSourceTypes::WINDOW.bits();
        }
        (
            Some(capabilities.interface_version()),
            CaptureSourceTypes::from_bits(bits).ok(),
        )
    });

    let mut detected_hardware_codecs = VideoCodecSet::EMPTY;
    let mut publishable_hardware_codecs = VideoCodecSet::EMPTY;

    if let Some(nvenc) = nvenc {
        let av1_opt_in = nvenc_av1_opt_in_enabled();
        for codec in [VideoCodec::H264, VideoCodec::Av1] {
            if codec == VideoCodec::Av1 && !av1_opt_in {
                continue;
            }
            if nvenc.supports_codec(codec) {
                detected_hardware_codecs = detected_hardware_codecs.with(codec);
            }
            if nvenc.can_publish_codec(codec) {
                publishable_hardware_codecs = publishable_hardware_codecs.with(codec);
            }
        }
    }

    if let Some((vaapi, av1_publishable)) = vaapi {
        for codec in [VideoCodec::H264, VideoCodec::Av1] {
            if vaapi.supports_codec(codec) {
                detected_hardware_codecs = detected_hardware_codecs.with(codec);
            }
        }
        if vaapi.preferred_h264_encoder().is_some() {
            publishable_hardware_codecs = publishable_hardware_codecs.with(VideoCodec::H264);
        }
        if av1_publishable {
            publishable_hardware_codecs = publishable_hardware_codecs.with(VideoCodec::Av1);
        }
    }

    WorkerMediaCapabilities::new(
        WorkerScreenCaptureBackend::LinuxPortalPipeWire,
        portal_interface_version,
        source_types,
        detected_hardware_codecs,
        publishable_hardware_codecs,
        VideoCodecSet::EMPTY,
        !publishable_hardware_codecs.is_empty(),
    )
    .expect("native Linux capability probe builds consistent codec sets")
}

#[cfg(target_os = "linux")]
fn probe_av1_publication(report: &VaapiProbeReport) -> bool {
    let Some(selection) = report.preferred_av1_encoder() else {
        return false;
    };
    let Ok(config) =
        VaapiAv1EncoderConfig::new(1_280, 720, 30, 8_000_000, VideoCodecProfile::Av1Profile0)
    else {
        return false;
    };
    let Ok(mut encoder) =
        VaapiAv1EncoderSession::open(selection.render_node(), selection.entrypoint(), config)
    else {
        return false;
    };
    for (timestamp_ns, force_keyframe) in [(0, true), (33_333_333, false)] {
        let Some(input) = encoder.acquire_input_surface() else {
            return false;
        };
        if encoder.encode(input, timestamp_ns, force_keyframe).is_err() {
            return false;
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        loop {
            match encoder.poll() {
                Ok(Some(_)) => break,
                Ok(None) if std::time::Instant::now() < deadline => std::thread::yield_now(),
                Ok(None) | Err(_) => return false,
            }
        }
    }
    true
}

#[cfg(target_os = "macos")]
pub(crate) async fn probe_native_media_capabilities() -> WorkerMediaCapabilities {
    let report = tokio::task::spawn_blocking(tungstn_video_macos::probe_encoder_capabilities)
        .await
        .unwrap_or_default();
    let publishable = VideoCodecSet::from_codecs(report.publishable_hardware());
    let detected = VideoCodecSet::from_codecs(report.detected_hardware);
    WorkerMediaCapabilities::new(
        WorkerScreenCaptureBackend::MacScreenCaptureKit,
        None,
        report
            .capture_supported
            .then_some(tungstn_media_worker_protocol::CaptureSourceTypes::MONITOR_AND_WINDOW),
        detected,
        publishable,
        VideoCodecSet::EMPTY,
        !publishable.is_empty(),
    )
    .expect("macOS encoder output probe is a subset of the hardware inventory")
}

#[cfg(target_os = "windows")]
pub(crate) async fn probe_native_media_capabilities() -> WorkerMediaCapabilities {
    let report = tokio::task::spawn_blocking(tungstn_video_windows::probe_encoder_capabilities)
        .await
        .unwrap_or_default();
    if let Some(failure) = &report.failure {
        tracing::info!(%failure, "Windows local encoder probe unavailable");
    }
    let publishable = VideoCodecSet::from_codecs(report.publishable_hardware);
    WorkerMediaCapabilities::new(
        WorkerScreenCaptureBackend::WindowsGraphicsCapture,
        None,
        report
            .capture_supported
            .then_some(tungstn_media_worker_protocol::CaptureSourceTypes::MONITOR_AND_WINDOW),
        VideoCodecSet::from_codecs(report.detected_hardware),
        publishable,
        VideoCodecSet::EMPTY,
        !publishable.is_empty(),
    )
    .expect("Windows output probe is a subset of its hardware inventory")
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub(crate) async fn probe_native_media_capabilities() -> WorkerMediaCapabilities {
    let backend = if cfg!(target_os = "windows") {
        WorkerScreenCaptureBackend::WindowsGraphicsCapture
    } else {
        WorkerScreenCaptureBackend::Unsupported
    };
    WorkerMediaCapabilities::new(
        backend,
        None,
        None,
        VideoCodecSet::EMPTY,
        VideoCodecSet::EMPTY,
        VideoCodecSet::EMPTY,
        false,
    )
    .expect("empty unsupported capability snapshot is consistent")
}

pub(crate) struct CaptureTaskHandle {
    capture_id: CaptureId,
    cancellation: CancellationToken,
    control_tx: mpsc::Sender<CaptureControl>,
    abort: AbortHandle,
}

impl CaptureTaskHandle {
    pub(crate) fn spawn(
        platform: Arc<dyn CapturePlatform>,
        generation: WorkerGeneration,
        request: ScreenShareRequest,
        event_tx: mpsc::Sender<CaptureTaskEvent>,
    ) -> Self {
        let capture_id = request.capture_id();
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let task_events = event_tx.clone();
        let (control_tx, control_rx) = mpsc::channel(CAPTURE_CONTROL_CAPACITY);
        let task = tokio::spawn(async move {
            platform
                .run_capture(
                    generation,
                    request,
                    task_cancellation,
                    control_rx,
                    task_events,
                )
                .await;
        });
        let abort = task.abort_handle();
        tokio::spawn(async move {
            let completion = match task.await {
                Ok(()) => CaptureTaskCompletion::Completed,
                Err(error) if error.is_panic() => CaptureTaskCompletion::Panicked,
                Err(_) => CaptureTaskCompletion::Aborted,
            };
            let _ = event_tx
                .send(CaptureTaskEvent::Finished {
                    capture_id,
                    completion,
                })
                .await;
        });

        Self {
            capture_id,
            cancellation,
            control_tx,
            abort,
        }
    }

    pub(crate) const fn capture_id(&self) -> CaptureId {
        self.capture_id
    }

    pub(crate) fn cancel(&self) {
        self.cancellation.cancel();
    }

    pub(crate) fn request_keyframe(&self) -> bool {
        self.control_tx
            .try_send(CaptureControl::RequestKeyframe)
            .is_ok()
    }

    pub(crate) fn set_rate(&self, bitrate_bps: u64, framerate_millihertz: u32) -> bool {
        self.control_tx
            .try_send(CaptureControl::SetRate {
                bitrate_bps,
                framerate_millihertz,
            })
            .is_ok()
    }

    pub(crate) fn abort(&self) {
        self.abort.abort();
    }
}

impl Drop for CaptureTaskHandle {
    fn drop(&mut self) {
        self.cancellation.cancel();
        self.abort.abort();
    }
}

async fn emit(
    event_tx: &mpsc::Sender<CaptureTaskEvent>,
    generation: WorkerGeneration,
    event: WorkerEvent,
) -> bool {
    event_tx
        .send(CaptureTaskEvent::Protocol(WorkerEventEnvelope::new(
            generation, event,
        )))
        .await
        .is_ok()
}

async fn emit_status(
    event_tx: &mpsc::Sender<CaptureTaskEvent>,
    generation: WorkerGeneration,
    capture_id: CaptureId,
    status: CaptureStatus,
) -> bool {
    emit(
        event_tx,
        generation,
        WorkerEvent::CaptureStatus { capture_id, status },
    )
    .await
}

async fn emit_fault(
    event_tx: &mpsc::Sender<CaptureTaskEvent>,
    generation: WorkerGeneration,
    capture_id: CaptureId,
    code: WorkerFaultCode,
) -> bool {
    emit(
        event_tx,
        generation,
        WorkerEvent::Fault {
            capture_id: Some(capture_id),
            code,
        },
    )
    .await
}

#[cfg(target_os = "linux")]
async fn run_native_capture(
    generation: WorkerGeneration,
    request: ScreenShareRequest,
    cancellation: CancellationToken,
    mut control_rx: mpsc::Receiver<CaptureControl>,
    event_tx: mpsc::Sender<CaptureTaskEvent>,
) {
    let context = LinuxCaptureContext {
        generation,
        capture_id: request.capture_id(),
        event_tx,
    };
    if !context.status(CaptureStatus::Selecting).await {
        return;
    }

    let preparation = match prepare_linux_capture(&request).await {
        Ok(preparation) => preparation,
        Err(code) => {
            let _ = context.fault(code).await;
            return;
        }
    };
    let Some(mut session) = open_linux_capture(&context, &cancellation, preparation).await else {
        return;
    };

    if !context.status(CaptureStatus::Starting).await {
        let _ = session.shutdown().await;
        return;
    }

    let implementation = session.encoder_implementation_name(request.codec());
    let encoder = tungstn_media_worker_protocol::CaptureEncoderInfo::new(
        implementation,
        request.codec(),
        tungstn_media::VideoAccelerationKind::Hardware,
    )
    .expect("static Linux hardware encoder implementation identifier is valid");
    if !emit(
        &context.event_tx,
        generation,
        WorkerEvent::CaptureEncoder {
            capture_id: request.capture_id(),
            encoder,
        },
    )
    .await
    {
        let _ = session.shutdown().await;
        return;
    }

    run_linux_capture_loop(&context, &cancellation, &mut control_rx, &mut session).await;
}

#[cfg(target_os = "linux")]
enum LinuxVideoCaptureSession {
    Nvenc(PipeWireNvencVideoCaptureSession),
    Vaapi(PipeWireVideoCaptureSession),
}

#[cfg(target_os = "linux")]
impl LinuxVideoCaptureSession {
    fn encoder_implementation_name(&self, codec: VideoCodec) -> &'static str {
        match (self, codec) {
            (Self::Nvenc(_), VideoCodec::H264) => "nvenc-h264",
            (Self::Nvenc(_), VideoCodec::Av1) => "nvenc-av1",
            (Self::Nvenc(_), _) => "nvenc",
            (Self::Vaapi(_), _) => "vaapi",
        }
    }

    fn status(&self) -> PipeWireCaptureStatus {
        match self {
            Self::Nvenc(session) => session.status(),
            Self::Vaapi(session) => session.status(),
        }
    }

    fn pipeline_metrics(&self) -> PipeWireVideoPipelineMetrics {
        match self {
            Self::Nvenc(session) => session.pipeline_metrics(),
            Self::Vaapi(session) => session.pipeline_metrics(),
        }
    }

    async fn recv_access_unit(&mut self) -> Option<Result<EncodedAccessUnit, WorkerFaultCode>> {
        match self {
            Self::Nvenc(session) => session.recv_frame().await.map(Ok),
            Self::Vaapi(session) => session.recv_frame().await.map(native_access_unit),
        }
    }

    fn request_keyframe(&self) {
        match self {
            Self::Nvenc(session) => session.request_keyframe(),
            Self::Vaapi(session) => session.request_keyframe(),
        }
    }

    fn set_rate(
        &self,
        bitrate_bps: u64,
        framerate_millihertz: u32,
    ) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::Nvenc(session) => session.set_rate(bitrate_bps, framerate_millihertz),
            Self::Vaapi(session) => {
                session.set_rate(bitrate_bps, linux_framerate_fps(framerate_millihertz))
            }
        }
    }

    async fn shutdown(&mut self) -> Result<(), PipeWireCaptureError> {
        match self {
            Self::Nvenc(session) => session.shutdown().await,
            Self::Vaapi(session) => session.shutdown().await,
        }
    }
}

#[cfg(target_os = "linux")]
struct LinuxCaptureContext {
    generation: WorkerGeneration,
    capture_id: CaptureId,
    event_tx: mpsc::Sender<CaptureTaskEvent>,
}

#[cfg(target_os = "linux")]
impl LinuxCaptureContext {
    async fn status(&self, status: CaptureStatus) -> bool {
        emit_status(&self.event_tx, self.generation, self.capture_id, status).await
    }

    async fn fault(&self, code: WorkerFaultCode) -> bool {
        emit_fault(&self.event_tx, self.generation, self.capture_id, code).await
    }

    async fn access_unit(&self, access_unit: EncodedAccessUnit) -> bool {
        emit(
            &self.event_tx,
            self.generation,
            WorkerEvent::EncodedAccessUnit {
                capture_id: self.capture_id,
                access_unit,
            },
        )
        .await
    }

    async fn metrics(&self, metrics: CaptureMetrics) -> bool {
        emit(
            &self.event_tx,
            self.generation,
            WorkerEvent::CaptureMetrics {
                capture_id: self.capture_id,
                metrics: Box::new(metrics),
            },
        )
        .await
    }
}

#[cfg(target_os = "linux")]
struct LinuxCapturePreparation {
    portal_request: PortalCaptureRequest,
    options: PipeWireCaptureOptions,
    primary_nvenc: Option<PipeWireNvencVideoConfig>,
    fallback_vaapi: Option<PipeWireVaapiVideoConfig>,
}

#[cfg(target_os = "linux")]
async fn prepare_linux_capture(
    request: &ScreenShareRequest,
) -> Result<LinuxCapturePreparation, WorkerFaultCode> {
    if request.source() != tungstn_media::ScreenShareSource::SystemPicker {
        return Err(WorkerFaultCode::CaptureFailed);
    }
    let preference = LinuxEncoderPreference::from_env();
    let codec = request.codec();
    let bitrate_bps = request.target_bitrate_bps();
    let max_resolution = request.max_resolution();

    let (nvenc_report, vaapi_report) = tokio::join!(
        async {
            if preference.allows_nvenc() {
                tokio::task::spawn_blocking(probe_linux_nvenc_capabilities)
                    .await
                    .ok()
            } else {
                None
            }
        },
        async {
            if preference.allows_vaapi() {
                tokio::task::spawn_blocking(probe_vaapi_encoder_capabilities)
                    .await
                    .ok()
            } else {
                None
            }
        },
    );

    let primary_nvenc = nvenc_report
        .as_ref()
        .and_then(|report| report.preferred_device_for(codec))
        .and_then(|device| {
            PipeWireNvencVideoConfig::new(codec, device.cuda_ordinal(), bitrate_bps, max_resolution)
                .ok()
        });

    let fallback_vaapi = vaapi_report.as_ref().and_then(|capabilities| match codec {
        VideoCodec::H264 => capabilities.preferred_h264_encoder().and_then(|selection| {
            PipeWireVaapiH264Config::new(
                selection.render_node(),
                selection.entrypoint(),
                selection.profile(),
                bitrate_bps,
                max_resolution,
            )
            .map(PipeWireVaapiVideoConfig::from)
            .ok()
        }),
        VideoCodec::Av1 => capabilities.preferred_av1_encoder().and_then(|selection| {
            PipeWireVaapiAv1Config::new(
                selection.render_node(),
                selection.entrypoint(),
                selection.profile(),
                bitrate_bps,
                max_resolution,
            )
            .map(PipeWireVaapiVideoConfig::from)
            .ok()
        }),
        VideoCodec::H265 | VideoCodec::Vp8 | VideoCodec::Vp9 => None,
    });

    if primary_nvenc.is_none() && fallback_vaapi.is_none() {
        return Err(WorkerFaultCode::EncoderUnavailable);
    }

    let mut source_kinds = Vec::with_capacity(2);
    if request.source_types().includes_monitor() {
        source_kinds.push(PortalSourceKind::Monitor);
    }
    if request.source_types().includes_window() {
        source_kinds.push(PortalSourceKind::Window);
    }
    let cursor_mode = match request.cursor_mode() {
        tungstn_media_worker_protocol::CaptureCursorMode::Hidden => PortalCursorMode::Hidden,
        tungstn_media_worker_protocol::CaptureCursorMode::Embedded => PortalCursorMode::Embedded,
        tungstn_media_worker_protocol::CaptureCursorMode::Metadata => PortalCursorMode::Metadata,
    };
    let portal_request = PortalCaptureRequest::new(source_kinds, cursor_mode)
        .map_err(|_| WorkerFaultCode::CaptureFailed)?;
    let options = PipeWireCaptureOptions::new(
        max_resolution.width(),
        max_resolution.height(),
        u32::from(request.max_fps()),
        3,
    )
    .map_err(|_| WorkerFaultCode::CaptureFailed)?;

    Ok(LinuxCapturePreparation {
        portal_request,
        options,
        primary_nvenc,
        fallback_vaapi,
    })
}

#[cfg(target_os = "linux")]
async fn open_linux_capture(
    context: &LinuxCaptureContext,
    cancellation: &CancellationToken,
    preparation: LinuxCapturePreparation,
) -> Option<LinuxVideoCaptureSession> {
    let open = open_linux_capture_inner(preparation);
    tokio::pin!(open);
    tokio::select! {
        () = cancellation.cancelled() => {
            let _ = context.status(CaptureStatus::Stopped).await;
            None
        }
        result = &mut open => match result {
            Ok(session) => Some(session),
            Err(error) => {
                let fault = capture_open_fault(&error);
                tracing::error!(
                    capture_id = ?context.capture_id,
                    ?fault,
                    error = %error,
                    "native Linux capture startup failed"
                );
                let _ = context.fault(fault).await;
                let _ = context.status(CaptureStatus::Stopped).await;
                None
            }
        }
    }
}

#[cfg(target_os = "linux")]
async fn open_linux_capture_inner(
    preparation: LinuxCapturePreparation,
) -> Result<LinuxVideoCaptureSession, PipeWireCaptureError> {
    match (preparation.primary_nvenc, preparation.fallback_vaapi) {
        (Some(nvenc_config), Some(vaapi_config)) => {
            let portal = PortalCaptureSession::open(preparation.portal_request).await?;
            match PipeWireNvencVideoCaptureSession::try_from_portal(
                portal,
                preparation.options,
                nvenc_config,
            )
            .await
            {
                Ok(session) => Ok(LinuxVideoCaptureSession::Nvenc(session)),
                Err(NvencPortalStartError::FallbackToVaapi { portal, error }) => {
                    tracing::warn!(
                        %error,
                        codec = ?nvenc_config.codec(),
                        "Linux NVENC capture startup unavailable; falling back automatically to VA-API without re-prompting portal"
                    );
                    let render_node = vaapi_config.render_node().to_path_buf();
                    let modifiers =
                        tokio::task::spawn_blocking(move || probe_dma_buf_modifiers(&render_node))
                            .await
                            .map_err(PipeWireCaptureError::StartupTask)?
                            .map_err(|probe_err| PipeWireCaptureError::Operation {
                                operation: "VA-API fallback modifier probe",
                                detail: probe_err.to_string(),
                            })?;
                    PipeWireVideoCaptureSession::from_portal(
                        *portal,
                        preparation.options,
                        vaapi_config,
                        modifiers,
                    )
                    .await
                    .map(LinuxVideoCaptureSession::Vaapi)
                }
                Err(NvencPortalStartError::Fatal(error)) => Err(error),
            }
        }
        (Some(nvenc_config), None) => PipeWireNvencVideoCaptureSession::open(
            preparation.portal_request,
            preparation.options,
            nvenc_config,
        )
        .await
        .map(LinuxVideoCaptureSession::Nvenc),
        (None, Some(vaapi_config)) => PipeWireVideoCaptureSession::open(
            preparation.portal_request,
            preparation.options,
            vaapi_config,
        )
        .await
        .map(LinuxVideoCaptureSession::Vaapi),
        (None, None) => unreachable!("prepare_linux_capture requires at least one backend"),
    }
}

#[cfg(target_os = "linux")]
const fn capture_open_fault(error: &PipeWireCaptureError) -> WorkerFaultCode {
    match error {
        PipeWireCaptureError::Portal(PortalCaptureError::Cancelled) => {
            WorkerFaultCode::SelectionCancelled
        }
        PipeWireCaptureError::Portal(PortalCaptureError::PermissionDenied) => {
            WorkerFaultCode::PermissionDenied
        }
        PipeWireCaptureError::Portal(
            PortalCaptureError::UnsupportedDisplaySession
            | PortalCaptureError::UnsupportedSourceKind(_)
            | PortalCaptureError::UnsupportedCursorMode(_),
        ) => WorkerFaultCode::PortalUnavailable,
        PipeWireCaptureError::SourceNodeUnavailable(_) => WorkerFaultCode::SourceEnded,
        PipeWireCaptureError::NvencFallbackRequired { .. } => WorkerFaultCode::EncoderUnavailable,
        _ => WorkerFaultCode::CaptureFailed,
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CaptureLoopDirective {
    Continue,
    Stop,
}

#[cfg(target_os = "linux")]
async fn run_linux_capture_loop(
    context: &LinuxCaptureContext,
    cancellation: &CancellationToken,
    control_rx: &mut mpsc::Receiver<CaptureControl>,
    session: &mut LinuxVideoCaptureSession,
) {
    let mut announced_capture = false;
    let mut metrics = LinuxCaptureMetrics::new();
    let mut metrics_interval = tokio::time::interval(Duration::from_secs(1));
    metrics_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    metrics_interval.tick().await;
    loop {
        let directive = tokio::select! {
            () = cancellation.cancelled() => stop_linux_capture(context, session).await,
            control = control_rx.recv() => {
                apply_linux_capture_control(context, session, control).await
            }
            frame = session.recv_access_unit() => {
                forward_linux_capture_frame(
                    context,
                    session,
                    frame,
                    &mut announced_capture,
                    &mut metrics,
                ).await
            }
            _ = metrics_interval.tick() => {
                let status = session.status();
                if let Some(snapshot) =
                    metrics.take_snapshot(&status, session.pipeline_metrics())
                    && !context.metrics(snapshot).await
                {
                    let _ = session.shutdown().await;
                    return;
                }
                CaptureLoopDirective::Continue
            }
        };
        if directive == CaptureLoopDirective::Stop {
            return;
        }
    }
}

#[cfg(target_os = "linux")]
struct LinuxCaptureMetrics {
    resolution: Option<VideoResolution>,
    encoded_frames: u64,
    window_frames: u64,
    window_started_at: Instant,
}

#[cfg(target_os = "linux")]
impl LinuxCaptureMetrics {
    fn new() -> Self {
        Self {
            resolution: None,
            encoded_frames: 0,
            window_frames: 0,
            window_started_at: Instant::now(),
        }
    }

    fn record_frame(&mut self, resolution: VideoResolution) -> bool {
        let first_frame = self.resolution.is_none();
        self.resolution = Some(resolution);
        self.encoded_frames = self.encoded_frames.saturating_add(1);
        self.window_frames = self.window_frames.saturating_add(1);
        first_frame
    }

    fn initial_snapshot(
        &self,
        status: &PipeWireCaptureStatus,
        pipeline: PipeWireVideoPipelineMetrics,
    ) -> Option<CaptureMetrics> {
        Some(CaptureMetrics::new(
            capture_memory_path(status),
            self.resolution?,
            0,
            self.encoded_frames,
            status.dropped_frames,
            capture_pipeline_metrics(pipeline),
        ))
    }

    fn take_snapshot(
        &mut self,
        status: &PipeWireCaptureStatus,
        pipeline: PipeWireVideoPipelineMetrics,
    ) -> Option<CaptureMetrics> {
        let resolution = self.resolution?;
        let elapsed = self.window_started_at.elapsed();
        let actual_fps_millihertz = measured_fps_millihertz(self.window_frames, elapsed);
        self.window_frames = 0;
        self.window_started_at = Instant::now();
        Some(CaptureMetrics::new(
            capture_memory_path(status),
            resolution,
            actual_fps_millihertz,
            self.encoded_frames,
            status.dropped_frames,
            capture_pipeline_metrics(pipeline),
        ))
    }
}

#[cfg(target_os = "linux")]
fn capture_pipeline_metrics(metrics: PipeWireVideoPipelineMetrics) -> CapturePipelineMetrics {
    CapturePipelineMetrics::new(
        metrics.capture_arrivals,
        metrics.admission_skips,
        metrics.ring_full_drops,
        metrics.surface_starvation_drops,
        metrics.conversions_submitted,
        metrics.conversions_completed,
        metrics.frames_forwarded,
        metrics.vpp_fallbacks,
        metrics.cadence_frames_received,
        metrics.cadence_buffer_overflow_drops,
        metrics.cadence_buffer_depth,
        metrics.cadence_rebuffer_events,
        metrics.cadence_ticks,
        metrics.cadence_scheduler_missed_ticks,
        metrics.ticks_without_frame,
        metrics.static_suppression_ticks,
        metrics.frames_submitted,
        metrics.encode_submit_total_us,
        metrics.encode_submit_max_us,
        metrics.encoder_poll_total_us,
        metrics.encoder_poll_max_us,
        metrics.deadline_lateness_max_us,
        metrics.outputs_ready,
        metrics.outputs_delivered,
        metrics.delivery_drops,
    )
}

#[cfg(target_os = "linux")]
const fn capture_memory_path(status: &PipeWireCaptureStatus) -> CaptureMemoryPath {
    match status.memory_type {
        Some(CaptureMemoryType::DmaBuf) => CaptureMemoryPath::DmaBuf,
        Some(CaptureMemoryType::MemoryFileDescriptor | CaptureMemoryType::MemoryPointer) | None => {
            CaptureMemoryPath::Cpu
        }
    }
}

#[cfg(target_os = "linux")]
fn measured_fps_millihertz(frames: u64, elapsed: Duration) -> u32 {
    let elapsed_ns = elapsed.as_nanos();
    if elapsed_ns == 0 {
        return 0;
    }
    let millihertz = u128::from(frames)
        .saturating_mul(1_000_000_000_000)
        .checked_div(elapsed_ns)
        .unwrap_or(0);
    u32::try_from(millihertz).unwrap_or(u32::MAX)
}

#[cfg(target_os = "linux")]
async fn stop_linux_capture(
    context: &LinuxCaptureContext,
    session: &mut LinuxVideoCaptureSession,
) -> CaptureLoopDirective {
    if session.shutdown().await.is_err() {
        let _ = context.fault(WorkerFaultCode::CaptureFailed).await;
    }
    let _ = context.status(CaptureStatus::Stopped).await;
    CaptureLoopDirective::Stop
}

#[cfg(target_os = "linux")]
async fn apply_linux_capture_control(
    context: &LinuxCaptureContext,
    session: &mut LinuxVideoCaptureSession,
    control: Option<CaptureControl>,
) -> CaptureLoopDirective {
    let Some(control) = control else {
        let _ = session.shutdown().await;
        return CaptureLoopDirective::Stop;
    };
    let result = match control {
        CaptureControl::RequestKeyframe => {
            session.request_keyframe();
            Ok(())
        }
        CaptureControl::SetRate {
            bitrate_bps,
            framerate_millihertz,
        } => session.set_rate(bitrate_bps, framerate_millihertz),
    };
    match result {
        Ok(()) => return CaptureLoopDirective::Continue,
        Err(error) => {
            tracing::error!(
                capture_id = ?context.capture_id,
                error = %error,
                "native Linux encoder control failed"
            );
        }
    }
    let _ = context.fault(WorkerFaultCode::EncoderUnavailable).await;
    let _ = session.shutdown().await;
    CaptureLoopDirective::Stop
}

#[cfg(target_os = "linux")]
async fn forward_linux_capture_frame(
    context: &LinuxCaptureContext,
    session: &mut LinuxVideoCaptureSession,
    frame: Option<Result<EncodedAccessUnit, WorkerFaultCode>>,
    announced_capture: &mut bool,
    metrics: &mut LinuxCaptureMetrics,
) -> CaptureLoopDirective {
    let Some(frame) = frame else {
        let status = session.status();
        let source_ended = status.state == PipeWireCaptureState::SourceEnded;
        if !source_ended {
            tracing::error!(
                capture_id = ?context.capture_id,
                state = ?status.state,
                error = status.error.as_deref().unwrap_or("capture frame channel closed"),
                "native Linux capture stopped before producing another frame"
            );
        }
        let _ = session.shutdown().await;
        if source_ended {
            let _ = context.status(CaptureStatus::SourceEnded).await;
        } else {
            let _ = context.fault(WorkerFaultCode::CaptureFailed).await;
            let _ = context.status(CaptureStatus::Stopped).await;
        }
        return CaptureLoopDirective::Stop;
    };
    let access_unit = match frame {
        Ok(access_unit) => access_unit,
        Err(code) => {
            let _ = context.fault(code).await;
            let _ = session.shutdown().await;
            return CaptureLoopDirective::Stop;
        }
    };
    if !*announced_capture {
        *announced_capture = true;
        if !context.status(CaptureStatus::Capturing).await {
            let _ = session.shutdown().await;
            return CaptureLoopDirective::Stop;
        }
    }
    if metrics.record_frame(access_unit.resolution()) {
        let status = session.status();
        if let Some(snapshot) = metrics.initial_snapshot(&status, session.pipeline_metrics())
            && !context.metrics(snapshot).await
        {
            let _ = session.shutdown().await;
            return CaptureLoopDirective::Stop;
        }
    }
    if !context.access_unit(access_unit).await {
        let _ = session.shutdown().await;
        return CaptureLoopDirective::Stop;
    }
    CaptureLoopDirective::Continue
}

#[cfg(target_os = "linux")]
fn native_access_unit(frame: PipeWireVideoFrame) -> Result<EncodedAccessUnit, WorkerFaultCode> {
    match frame {
        PipeWireVideoFrame::H264 {
            output,
            codec_config_epoch,
        } => encoded_access_unit(
            VideoCodec::H264,
            output.bitstream,
            output.timestamp_ns,
            output.width,
            output.height,
            output.is_keyframe,
            codec_config_epoch,
        ),
        PipeWireVideoFrame::Av1 {
            output,
            codec_config_epoch,
        } => encoded_access_unit(
            VideoCodec::Av1,
            output.bitstream,
            output.timestamp_ns,
            output.width,
            output.height,
            output.is_keyframe,
            codec_config_epoch,
        ),
    }
}

#[cfg(target_os = "linux")]
fn encoded_access_unit(
    codec: VideoCodec,
    bitstream: Box<[u8]>,
    timestamp_ns: u64,
    width: u32,
    height: u32,
    is_keyframe: bool,
    codec_config_epoch: u32,
) -> Result<EncodedAccessUnit, WorkerFaultCode> {
    let resolution = VideoResolution::new(width, height).map_err(|_| WorkerFaultCode::Internal)?;
    let frame_type = if is_keyframe {
        EncodedFrameType::Key
    } else {
        EncodedFrameType::Delta
    };
    EncodedAccessUnit::new(
        codec,
        bytes::Bytes::from(bitstream),
        MediaTimestamp::from_micros(timestamp_ns / 1_000),
        frame_type,
        resolution,
        CodecConfigEpoch::new(codec_config_epoch),
    )
    .map_err(|_| WorkerFaultCode::Internal)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
async fn run_native_capture(
    generation: WorkerGeneration,
    request: ScreenShareRequest,
    _cancellation: CancellationToken,
    _control_rx: mpsc::Receiver<CaptureControl>,
    event_tx: mpsc::Sender<CaptureTaskEvent>,
) {
    let capture_id = request.capture_id();
    let _ = emit_fault(
        &event_tx,
        generation,
        capture_id,
        WorkerFaultCode::UnsupportedPlatform,
    )
    .await;
    let _ = emit_status(&event_tx, generation, capture_id, CaptureStatus::Stopped).await;
}

/// Preserve the Linux capture API's whole-FPS ceiling at its platform boundary.
#[cfg(any(target_os = "linux", test))]
fn linux_framerate_fps(framerate_millihertz: u32) -> u32 {
    framerate_millihertz.div_ceil(1_000)
}

#[cfg(test)]
mod control_tests {
    use super::{LinuxEncoderPreference, linux_framerate_fps};

    #[test]
    fn linux_rate_conversion_preserves_whole_fps_and_fractional_ceiling() {
        for (millihertz, fps) in [
            (1, 1),
            (1_000, 1),
            (29_970, 30),
            (30_000, 30),
            (59_940, 60),
            (60_000, 60),
            (60_001, 61),
            (240_000, 240),
        ] {
            assert_eq!(linux_framerate_fps(millihertz), fps);
        }
    }

    #[test]
    fn linux_encoder_preference_parses_auto_nvenc_vaapi_and_rejects_unknown() {
        assert_eq!(
            LinuxEncoderPreference::from_str_or_auto(""),
            Some(LinuxEncoderPreference::Auto)
        );
        assert_eq!(
            LinuxEncoderPreference::from_str_or_auto("AUTO"),
            Some(LinuxEncoderPreference::Auto)
        );
        assert_eq!(
            LinuxEncoderPreference::from_str_or_auto(" nvenc "),
            Some(LinuxEncoderPreference::Nvenc)
        );
        assert_eq!(
            LinuxEncoderPreference::from_str_or_auto("vaapi"),
            Some(LinuxEncoderPreference::Vaapi)
        );
        assert_eq!(LinuxEncoderPreference::from_str_or_auto("ffmpeg"), None);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_metrics_tests {
    use std::time::Duration;

    use super::measured_fps_millihertz;

    #[test]
    fn measured_frame_rate_uses_millihertz_without_integer_fps_truncation() {
        assert_eq!(
            measured_fps_millihertz(60, Duration::from_millis(1_001)),
            59_940
        );
        assert_eq!(measured_fps_millihertz(0, Duration::from_secs(1)), 0);
    }
}

//! Lean 2-tier zero-decode Windows local preview tap.
//!
//! - **Tier 0 (same adapter)**: Zero-copy GPU downscale (`<= 1280x720`, up to 60 FPS) into an
//!   immutable `SharedBgra` NT texture fenced with non-blocking `D3D11_QUERY_EVENT`.
//! - **Tier 1 (cross-adapter Optimus / Tier 0 import fallback)**: Zero secondary D3D11 device;
//!   GPU downscale to `<= 960x540` NV12 (up to 30 FPS) + 2-slot async `D3D11_USAGE_STAGING` ring
//!   fenced with `D3D11_QUERY_EVENT` -> off-capture-thread `NV12 -> I420` packer into immutable
//!   pagefile-backed `Pixels`.
//!
//! Strict invariants:
//! - Never calls `gpu.wait()` or blocks on staging/packer/pipe on the WGC+NVENC capture thread.
//! - Never propagates preview errors out of capture or poisons the hardware encoder.

use crate::gpu::{AdapterLuid, HardwareAdapterInfo};
use tungstn_media::VideoResolution;
use tungstn_media_presentation_protocol::windows::i420_size;

const TIER0_MAX_WIDTH: u32 = 1_280;
const TIER0_MAX_HEIGHT: u32 = 720;
const TIER0_MAX_FPS_MILLIHERTZ: u32 = 60_000;

const TIER1_MAX_WIDTH: u32 = 960;
const TIER1_MAX_HEIGHT: u32 = 540;
const TIER1_MAX_FPS_MILLIHERTZ: u32 = 30_000;

/// Diagnostic override parsed from `TUNGSTN_WINDOWS_LOCAL_PREVIEW`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PreviewModeOverride {
    Auto,
    Tier0,
    Tier1,
    Off,
}

/// Active native preview transport tier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PreviewTier {
    Tier0SameAdapter,
    Tier1CrossAdapterCpu,
}

impl PreviewTier {
    /// Maximum `(width, height)` local-preview resolution for this tier.
    pub(crate) const fn max_dimensions(self) -> (u32, u32) {
        match self {
            Self::Tier0SameAdapter => (TIER0_MAX_WIDTH, TIER0_MAX_HEIGHT),
            Self::Tier1CrossAdapterCpu => (TIER1_MAX_WIDTH, TIER1_MAX_HEIGHT),
        }
    }

    /// Maximum local-preview frame admission rate in millihertz for this tier.
    pub(crate) const fn max_fps_millihertz(self) -> u32 {
        match self {
            Self::Tier0SameAdapter => TIER0_MAX_FPS_MILLIHERTZ,
            Self::Tier1CrossAdapterCpu => TIER1_MAX_FPS_MILLIHERTZ,
        }
    }

    /// Computes an aspect-preserving, even-dimension preview resolution bounded by this tier's
    /// [`Self::max_dimensions`].
    pub(crate) fn fit_resolution(self, source: VideoResolution) -> VideoResolution {
        let (max_width, max_height) = self.max_dimensions();
        fit_preview_resolution(source, max_width, max_height)
    }
}

/// Resource class owned by an exported local-preview lease.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LeaseKind {
    SharedBgra,
    Pixels,
}

/// Policy transition for a `Release { import_failed: true }` acknowledgment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ImportFailureAction {
    Ignore,
    DowngradeToTier1,
    Disable,
}

/// Decides how an `import_failed` release affects the active preview session based on the removed
/// lease's own kind rather than `current_tier` alone.
///
/// This prevents a second in-flight Tier 0 `SharedBgra` lease from disabling Tier 1 after the
/// first Tier 0 failure has already downgraded the session, and ignores stale/unknown tokens.
pub(crate) const fn decide_import_failure_action(
    current_tier: Option<PreviewTier>,
    removed_lease: Option<LeaseKind>,
) -> ImportFailureAction {
    match removed_lease {
        Some(LeaseKind::SharedBgra) => match current_tier {
            Some(PreviewTier::Tier0SameAdapter) => ImportFailureAction::DowngradeToTier1,
            Some(PreviewTier::Tier1CrossAdapterCpu) | None => ImportFailureAction::Ignore,
        },
        Some(LeaseKind::Pixels) => ImportFailureAction::Disable,
        None => ImportFailureAction::Ignore,
    }
}

/// Computes an aspect-preserving, even-dimension preview resolution bounded by `(max_width,
/// max_height)` that never upscales `source` and always yields dimensions `>= 2`.
pub(crate) fn fit_preview_resolution(
    source: VideoResolution,
    max_width: u32,
    max_height: u32,
) -> VideoResolution {
    let bound_w = (max_width.clamp(2, 16_384)) & !1;
    let bound_h = (max_height.clamp(2, 16_384)) & !1;
    let scale = (f64::from(bound_w) / f64::from(source.width()))
        .min(f64::from(bound_h) / f64::from(source.height()))
        .min(1.0);
    let width = (((f64::from(source.width()) * scale).floor() as u32) & !1).clamp(2, bound_w);
    let height = (((f64::from(source.height()) * scale).floor() as u32) & !1).clamp(2, bound_h);
    VideoResolution::new(width, height).expect("clamped even preview resolution is always valid")
}

/// Parses `TUNGSTN_WINDOWS_LOCAL_PREVIEW` (`auto`, `tier0`/`native`, `tier1`/`cpu`,
/// `off`/`encoded`). Unknown values log a warning and default to `Auto`.
pub(crate) fn parse_preview_mode_override(raw: Option<&str>) -> PreviewModeOverride {
    let Some(value) = raw.map(str::trim).filter(|text| !text.is_empty()) else {
        return PreviewModeOverride::Auto;
    };
    match value.to_ascii_lowercase().as_str() {
        "auto" => PreviewModeOverride::Auto,
        "tier0" | "native" => PreviewModeOverride::Tier0,
        "tier1" | "cpu" => PreviewModeOverride::Tier1,
        "off" | "encoded" => PreviewModeOverride::Off,
        other => {
            tracing::warn!(
                value = other,
                "unrecognized TUNGSTN_WINDOWS_LOCAL_PREVIEW value; defaulting to auto"
            );
            PreviewModeOverride::Auto
        }
    }
}

/// Parses a case-insensitive `pci:VVVV:DDDD` GPU identifier into `(vendor_id, device_id)`.
pub(crate) fn parse_pci_device_id(spec: &str) -> Option<(u32, u32)> {
    let mut parts = spec.trim().split(':');
    let prefix = parts.next()?;
    let vendor_hex = parts.next()?;
    let device_hex = parts.next()?;
    if parts.next().is_some()
        || !prefix.eq_ignore_ascii_case("pci")
        || !(1..=4).contains(&vendor_hex.len())
        || !(1..=4).contains(&device_hex.len())
        || !vendor_hex.bytes().all(|b| b.is_ascii_hexdigit())
        || !device_hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let vendor_id = u32::from(u16::from_str_radix(vendor_hex, 16).ok()?);
    let device_id = u32::from(u16::from_str_radix(device_hex, 16).ok()?);
    if vendor_id == 0 {
        return None;
    }
    Some((vendor_id, device_id))
}

/// Resolves Electron's presentation adapter LUID by matching `target_gpu_device` (`pci:VVVV:DDDD`,
/// case-insensitive) against enumerated hardware DXGI adapters **only if** it uniquely matches
/// exactly one hardware adapter; otherwise falls back to `default_adapter_luid` (DXGI adapter 0).
pub(crate) fn resolve_target_adapter_luid(
    target_gpu_device: Option<&str>,
    adapters: &[HardwareAdapterInfo],
    default_adapter_luid: AdapterLuid,
) -> AdapterLuid {
    let Some((vendor_id, device_id)) = target_gpu_device.and_then(parse_pci_device_id) else {
        return default_adapter_luid;
    };
    let mut matched = None;
    for adapter in adapters {
        if adapter.is_hardware() && adapter.vendor_id == vendor_id && adapter.device_id == device_id
        {
            if matched.is_some() {
                // Ambiguous duplicate PCI vendor/device pair: fall back to adapter 0.
                return default_adapter_luid;
            }
            matched = Some(adapter.luid);
        }
    }
    matched.unwrap_or(default_adapter_luid)
}

/// Chooses the native local-preview tier given the override policy, capture GPU LUID, and target
/// Electron adapter LUID.
pub(crate) const fn select_preview_tier(
    override_mode: PreviewModeOverride,
    capture_luid: AdapterLuid,
    target_luid: AdapterLuid,
) -> Option<PreviewTier> {
    match override_mode {
        PreviewModeOverride::Off => None,
        PreviewModeOverride::Tier0 => Some(PreviewTier::Tier0SameAdapter),
        PreviewModeOverride::Tier1 => Some(PreviewTier::Tier1CrossAdapterCpu),
        PreviewModeOverride::Auto => {
            if capture_luid.high == target_luid.high && capture_luid.low == target_luid.low {
                Some(PreviewTier::Tier0SameAdapter)
            } else {
                Some(PreviewTier::Tier1CrossAdapterCpu)
            }
        }
    }
}

/// De-interleaves an NV12 buffer (with arbitrary `y_pitch`, `uv_offset`, and `uv_pitch`, including
/// padded D3D11 staging row pitches) into tightly packed I420 (`Y` + `U` + `V`) matching
/// `i420_size(width, height)`.
pub(crate) fn pack_nv12_to_i420(
    nv12: &[u8],
    width: u32,
    height: u32,
    y_pitch: usize,
    uv_offset: usize,
    uv_pitch: usize,
    out: &mut Vec<u8>,
) -> Result<(), &'static str> {
    if width < 2 || height < 2 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
        return Err("NV12 preview dimensions must be even and >= 2");
    }
    let w = width as usize;
    let h = height as usize;
    let cw = w / 2;
    let ch = h / 2;
    if y_pitch < w || uv_pitch < w {
        return Err("NV12 row pitch smaller than width");
    }
    let y_end = (h - 1)
        .checked_mul(y_pitch)
        .and_then(|v| v.checked_add(w))
        .ok_or("NV12 Y plane overflow")?;
    let uv_end = (ch - 1)
        .checked_mul(uv_pitch)
        .and_then(|v| v.checked_add(w))
        .and_then(|v| uv_offset.checked_add(v))
        .ok_or("NV12 UV plane overflow")?;
    if y_end > nv12.len() || uv_end > nv12.len() || y_end > uv_offset {
        return Err("NV12 source buffer truncated or overlapping planes");
    }

    let expected_len =
        usize::try_from(i420_size(width, height)).map_err(|_| "I420 size overflow")?;
    let y_len = w * h;
    let chroma_len = cw * ch;
    debug_assert_eq!(expected_len, y_len + 2 * chroma_len);

    out.clear();
    out.resize(expected_len, 0);
    let (y_dst, uv_dst) = out.split_at_mut(y_len);
    let (u_dst, v_dst) = uv_dst.split_at_mut(chroma_len);

    if y_pitch == w {
        y_dst.copy_from_slice(&nv12[..y_len]);
    } else {
        for row in 0..h {
            let src = &nv12[row * y_pitch..row * y_pitch + w];
            let dst = &mut y_dst[row * w..(row + 1) * w];
            dst.copy_from_slice(src);
        }
    }

    for row in 0..ch {
        let src_start = uv_offset + row * uv_pitch;
        let src_row = &nv12[src_start..src_start + w];
        let u_row = &mut u_dst[row * cw..(row + 1) * cw];
        let v_row = &mut v_dst[row * cw..(row + 1) * cw];
        for (col, pair) in src_row.chunks_exact(2).enumerate() {
            u_row[col] = pair[0];
            v_row[col] = pair[1];
        }
    }

    Ok(())
}

#[cfg(target_os = "windows")]
pub(crate) use imp::LocalPreviewTap;
#[cfg(target_os = "windows")]
pub use imp::WindowsLocalPreviewChannel;

#[cfg(target_os = "windows")]
mod imp {
    #![allow(
        unsafe_code,
        reason = "audited D3D11 staging Map/Unmap, CopyResource, and non-blocking event query fences"
    )]

    use super::{
        ImportFailureAction, LeaseKind, PreviewModeOverride, PreviewTier,
        decide_import_failure_action, pack_nv12_to_i420, parse_preview_mode_override,
        resolve_target_adapter_luid, select_preview_tier,
    };
    use crate::{
        WindowsVideoError,
        gpu::{AdapterLuid, Gpu, HardwareAdapterInfo, VideoProcessor, enumerate_hardware_adapters},
        presentation::SharedBgra,
    };
    use std::{
        collections::{HashMap, VecDeque},
        fmt, io,
        os::windows::io::AsRawHandle,
        sync::mpsc::{self, Receiver, SyncSender, TrySendError},
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use tungstn_media::{VideoResolution, admission::SourceFrameAdmission};
    use tungstn_media_presentation_protocol::{
        PRESENTATION_NONCE_SIZE, PRESENTATION_PROTOCOL_VERSION,
        windows::{Color, DXGI_BGRA8, Frame, SharedTexture, i420_size},
        windows_preview::{MAX_LOCAL_PREVIEW_LEASES, PreviewControl},
        windows_transport::{Connection, Pixels, monotonic_us},
    };
    use windows::Win32::Graphics::{
        Direct3D11::{
            D3D11_CPU_ACCESS_READ, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_TEXTURE2D_DESC,
            D3D11_USAGE_STAGING, ID3D11Query, ID3D11Texture2D, ID3D11VideoProcessorOutputView,
        },
        Dxgi::Common::{
            DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC,
        },
    };
    use zeroize::Zeroizing;

    const LOCAL_PREVIEW_TRACK_ID: &str = "screen_share";
    const TIER1_STAGING_SLOTS: usize = 2;
    const PREVIEW_GPU_QUERY_TIMEOUT: Duration = Duration::from_secs(2);
    const MAX_CONTROL_DRAIN_PER_TICK: usize = 16;

    /// Connected, authenticated local preview pipe handed from `tungstn-video-worker` startup into
    /// `WindowsCaptureSession`. Survives pre-first-frame NVENC -> Media Foundation fallback.
    pub struct WindowsLocalPreviewChannel {
        connection: Connection,
        nonce: Zeroizing<[u8; PRESENTATION_NONCE_SIZE]>,
        generation: u64,
        next_token: u64,
        configured_target_gpu: Option<String>,
        configured_enabled: bool,
    }

    impl fmt::Debug for WindowsLocalPreviewChannel {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.debug_struct("WindowsLocalPreviewChannel")
                .field("peer_pid", &self.connection.peer_pid())
                .field("generation", &self.generation)
                .field("next_token", &self.next_token)
                .field("configured_target_gpu", &self.configured_target_gpu)
                .field("configured_enabled", &self.configured_enabled)
                .field("nonce", &"[redacted]")
                .finish()
        }
    }

    impl WindowsLocalPreviewChannel {
        pub fn new(
            connection: Connection,
            nonce: Zeroizing<[u8; PRESENTATION_NONCE_SIZE]>,
        ) -> Self {
            Self {
                connection,
                nonce,
                generation: 1,
                next_token: 0,
                configured_target_gpu: None,
                configured_enabled: false,
            }
        }

        fn next_token(&mut self) -> Option<u64> {
            self.next_token = self.next_token.checked_add(1)?;
            Some(self.next_token)
        }
    }

    enum HeldLease {
        SharedBgra { _texture: SharedBgra },
        Pixels { _pixels: Pixels },
    }

    impl HeldLease {
        const fn kind(&self) -> LeaseKind {
            match self {
                Self::SharedBgra { .. } => LeaseKind::SharedBgra,
                Self::Pixels { .. } => LeaseKind::Pixels,
            }
        }
    }

    struct Tier0InFlight {
        shared: SharedBgra,
        query: ID3D11Query,
        color_epoch: u64,
        started: Instant,
    }

    #[derive(Default)]
    struct Tier0State {
        vp: Option<VideoProcessor>,
        in_flight: Option<Tier0InFlight>,
        free_queries: Vec<ID3D11Query>,
        retained: Option<(ID3D11Texture2D, VideoResolution)>,
    }

    impl Tier0State {
        fn take_query(&mut self, gpu: &Gpu) -> Result<ID3D11Query, WindowsVideoError> {
            if let Some(query) = self.free_queries.pop() {
                Ok(query)
            } else {
                gpu.create_event_query()
            }
        }

        fn return_query(&mut self, query: ID3D11Query) {
            if self.free_queries.len() < 2 {
                self.free_queries.push(query);
            }
        }
    }

    struct StagingInFlight {
        width: u32,
        height: u32,
        color_epoch: u64,
        started: Instant,
    }

    struct StagingSlot {
        staging: ID3D11Texture2D,
        query: ID3D11Query,
        in_flight: Option<StagingInFlight>,
    }

    pub(super) enum PackJob {
        PackNv12 {
            nv12: Vec<u8>,
            width: u32,
            height: u32,
            color_epoch: u64,
            started: Instant,
        },
        EmitRetained {
            color_epoch: u64,
        },
    }

    pub(super) enum PackResult {
        Packed {
            pixels: Pixels,
            width: u32,
            height: u32,
            color_epoch: u64,
            preparation_us: u32,
            recycled_nv12: Option<Vec<u8>>,
        },
        Skipped {
            recycled_nv12: Option<Vec<u8>>,
        },
    }

    pub(super) struct Tier1Packer {
        pub(super) tx: Option<SyncSender<PackJob>>,
        pub(super) rx: Option<Receiver<PackResult>>,
        pub(super) in_flight: usize,
        thread: Option<JoinHandle<()>>,
    }

    impl Tier1Packer {
        pub(super) fn spawn() -> Result<Self, WindowsVideoError> {
            // Bounded capacity 1: capture thread uses non-blocking `try_send` and drops preview
            // frames silently when the packer is busy.
            let (job_tx, job_rx) = mpsc::sync_channel::<PackJob>(1);
            let (res_tx, res_rx) = mpsc::sync_channel::<PackResult>(MAX_LOCAL_PREVIEW_LEASES);
            let thread = thread::Builder::new()
                .name("windows-preview-pack".into())
                .spawn(move || run_tier1_packer(job_rx, res_tx))
                .map_err(|error| WindowsVideoError::Platform(error.to_string()))?;
            Ok(Self {
                tx: Some(job_tx),
                rx: Some(res_rx),
                in_flight: 0,
                thread: Some(thread),
            })
        }
    }

    impl Drop for Tier1Packer {
        fn drop(&mut self) {
            // Drop BOTH `tx` and `rx` BEFORE joining: dropping `rx` immediately unblocks any
            // worker thread parked on a full `res_tx.send(...)` so teardown can never deadlock.
            self.tx.take();
            self.rx.take();
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn run_tier1_packer(job_rx: Receiver<PackJob>, res_tx: SyncSender<PackResult>) {
        let mut i420_buf = Vec::new();
        let mut retained: Option<(Vec<u8>, u32, u32, u64)> = None;

        while let Ok(job) = job_rx.recv() {
            match job {
                PackJob::EmitRetained { color_epoch } => {
                    let started = Instant::now();
                    let result = if let Some((bytes, width, height, retained_epoch)) =
                        retained.as_ref()
                        && *retained_epoch == color_epoch
                    {
                        match Pixels::new(bytes) {
                            Ok(pixels) => PackResult::Packed {
                                pixels,
                                width: *width,
                                height: *height,
                                color_epoch,
                                preparation_us: started
                                    .elapsed()
                                    .as_micros()
                                    .min(u128::from(u32::MAX))
                                    as u32,
                                recycled_nv12: None,
                            },
                            Err(error) => {
                                tracing::warn!(
                                    %error,
                                    "failed to allocate pagefile mapping for retained local preview frame"
                                );
                                PackResult::Skipped {
                                    recycled_nv12: None,
                                }
                            }
                        }
                    } else {
                        PackResult::Skipped {
                            recycled_nv12: None,
                        }
                    };
                    if res_tx.send(result).is_err() {
                        break;
                    }
                }
                PackJob::PackNv12 {
                    nv12,
                    width,
                    height,
                    color_epoch,
                    started,
                } => {
                    let w = width as usize;
                    let h = height as usize;
                    let pack_result =
                        pack_nv12_to_i420(&nv12, width, height, w, w * h, w, &mut i420_buf);
                    let result = match pack_result {
                        Ok(()) => match Pixels::new(&i420_buf) {
                            Ok(pixels) => {
                                let retained_slot = retained.get_or_insert_with(|| {
                                    (Vec::new(), width, height, color_epoch)
                                });
                                if color_epoch >= retained_slot.3 {
                                    retained_slot.0.clear();
                                    retained_slot.0.extend_from_slice(&i420_buf);
                                    retained_slot.1 = width;
                                    retained_slot.2 = height;
                                    retained_slot.3 = color_epoch;
                                }
                                PackResult::Packed {
                                    pixels,
                                    width,
                                    height,
                                    color_epoch,
                                    preparation_us: started
                                        .elapsed()
                                        .as_micros()
                                        .min(u128::from(u32::MAX))
                                        as u32,
                                    recycled_nv12: Some(nv12),
                                }
                            }
                            Err(error) => {
                                tracing::warn!(
                                    %error,
                                    "failed to allocate pagefile mapping for Tier 1 local preview frame"
                                );
                                PackResult::Skipped {
                                    recycled_nv12: Some(nv12),
                                }
                            }
                        },
                        Err(reason) => {
                            tracing::warn!(reason, "Tier 1 NV12->I420 packing failed");
                            PackResult::Skipped {
                                recycled_nv12: Some(nv12),
                            }
                        }
                    };
                    if res_tx.send(result).is_err() {
                        break;
                    }
                }
            }
        }
    }

    /// Tier 1 D3D11 resources and off-thread I420 packer.
    ///
    /// Field declaration order is load-bearing: child `ID3D11VideoProcessorOutputView` inside
    /// `nv12_rt` drops BEFORE parent `vp` (`VideoProcessor`).
    #[derive(Default)]
    struct Tier1State {
        nv12_rt: Option<(
            ID3D11Texture2D,
            ID3D11VideoProcessorOutputView,
            VideoResolution,
        )>,
        vp: Option<VideoProcessor>,
        staging_ring: Vec<StagingSlot>,
        staging_size: Option<VideoResolution>,
        in_flight_order: VecDeque<usize>,
        nv12_scratch: Vec<Vec<u8>>,
        packer: Option<Tier1Packer>,
    }

    impl Tier1State {
        fn has_in_flight_work(&self) -> bool {
            !self.in_flight_order.is_empty()
                || self.packer.as_ref().is_some_and(|p| p.in_flight > 0)
        }

        fn ensure_pipeline(
            &mut self,
            gpu: &Gpu,
            input_size: VideoResolution,
            out_size: VideoResolution,
        ) -> Result<(), WindowsVideoError> {
            let needs_vp = self
                .vp
                .as_ref()
                .is_none_or(|vp| vp.input_size() != input_size || vp.output_size() != out_size);
            if needs_vp {
                self.nv12_rt = None;
                self.vp = Some(VideoProcessor::new(gpu, input_size, out_size)?);
            }
            if self
                .nv12_rt
                .as_ref()
                .is_none_or(|(_, _, size)| *size != out_size)
            {
                let vp = self
                    .vp
                    .as_ref()
                    .ok_or(WindowsVideoError::EncoderUnavailable)?;
                let rt = gpu.texture(out_size, DXGI_FORMAT_NV12)?;
                let view = vp.create_output_view(&rt)?;
                self.nv12_rt = Some((rt, view, out_size));
            }
            if self.staging_size != Some(out_size) || self.staging_ring.len() != TIER1_STAGING_SLOTS
            {
                self.staging_ring.clear();
                self.in_flight_order.clear();
                let desc = D3D11_TEXTURE2D_DESC {
                    Width: out_size.width(),
                    Height: out_size.height(),
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_NV12,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_STAGING,
                    BindFlags: 0,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    ..Default::default()
                };
                for _ in 0..TIER1_STAGING_SLOTS {
                    let mut staging = None;
                    // SAFETY: valid D3D11 NV12 staging texture descriptor on `gpu.device`.
                    unsafe {
                        gpu.device
                            .CreateTexture2D(&desc, None, Some(&mut staging))?;
                    }
                    let staging = staging.ok_or(WindowsVideoError::EncoderUnavailable)?;
                    let query = gpu.create_event_query()?;
                    self.staging_ring.push(StagingSlot {
                        staging,
                        query,
                        in_flight: None,
                    });
                }
                self.staging_size = Some(out_size);
            }
            if self.packer.is_none() {
                self.packer = Some(Tier1Packer::spawn()?);
            }
            Ok(())
        }

        fn find_idle_staging_slot(&self) -> Option<usize> {
            self.staging_ring
                .iter()
                .position(|slot| slot.in_flight.is_none())
        }

        fn recycle_nv12(&mut self, mut buf: Vec<u8>) {
            buf.clear();
            if self.nv12_scratch.len() < TIER1_STAGING_SLOTS {
                self.nv12_scratch.push(buf);
            }
        }
    }

    fn windows_preview_mode_override() -> PreviewModeOverride {
        let raw = std::env::var("TUNGSTN_WINDOWS_LOCAL_PREVIEW").ok();
        parse_preview_mode_override(raw.as_deref())
    }

    /// Capture-thread-owned local preview tap.
    ///
    /// Field declaration order ensures all D3D11 child interfaces (`tier0`, `tier1`, `leases`) drop
    /// before `channel` and before the caller's `Gpu`.
    pub(crate) struct LocalPreviewTap {
        tier0: Tier0State,
        tier1: Tier1State,
        leases: HashMap<u64, HeldLease>,
        capture_luid: AdapterLuid,
        adapters: Vec<HardwareAdapterInfo>,
        default_luid: AdapterLuid,
        override_mode: PreviewModeOverride,
        tier: Option<PreviewTier>,
        downgraded_to_tier1: bool,
        enabled: bool,
        color_epoch: u64,
        admission: SourceFrameAdmission,
        channel: Option<WindowsLocalPreviewChannel>,
    }

    impl LocalPreviewTap {
        pub(crate) fn new(gpu: &Gpu, channel: WindowsLocalPreviewChannel) -> Self {
            let override_mode = windows_preview_mode_override();
            let adapters = enumerate_hardware_adapters().unwrap_or_default();
            let capture_luid = gpu.luid_raw();
            let default_luid = adapters
                .first()
                .map_or(capture_luid, |adapter| adapter.luid);
            let target_luid = resolve_target_adapter_luid(
                channel.configured_target_gpu.as_deref(),
                &adapters,
                default_luid,
            );
            let tier = select_preview_tier(override_mode, capture_luid, target_luid);
            let enabled = channel.configured_enabled;
            let channel = if tier.is_some() {
                tracing::info!(
                    ?tier,
                    ?override_mode,
                    capture_luid = %capture_luid.to_hex(),
                    target_luid = %target_luid.to_hex(),
                    target_gpu_device = ?channel.configured_target_gpu,
                    enabled,
                    "initialized Windows local preview tap"
                );
                Some(channel)
            } else {
                tracing::info!(
                    ?override_mode,
                    "Windows native local preview disabled via TUNGSTN_WINDOWS_LOCAL_PREVIEW"
                );
                None
            };
            Self {
                tier0: Tier0State::default(),
                tier1: Tier1State::default(),
                leases: HashMap::new(),
                capture_luid,
                adapters,
                default_luid,
                override_mode,
                tier,
                downgraded_to_tier1: false,
                enabled,
                color_epoch: 0,
                admission: SourceFrameAdmission::default(),
                channel,
            }
        }

        /// Drops all GPU preview state and joins the Tier 1 packer thread, returning the healthy
        /// `WindowsLocalPreviewChannel` so pre-first-frame NVENC -> MF fallback preserves the
        /// connected pipe.
        pub(crate) fn into_channel(mut self) -> Option<WindowsLocalPreviewChannel> {
            self.tier0 = Tier0State::default();
            self.tier1 = Tier1State::default();
            self.leases.clear();
            self.channel.take()
        }

        pub(crate) fn has_in_flight_work(&self) -> bool {
            if self.channel.is_none() {
                return false;
            }
            self.tier0.in_flight.is_some() || self.tier1.has_in_flight_work()
        }

        #[allow(
            dead_code,
            reason = "exposed for event-driven capture wait loop integration"
        )]
        pub(crate) fn control_wait_handle(&self) -> Option<windows::Win32::Foundation::HANDLE> {
            self.channel
                .as_ref()
                .and_then(|ch| ch.connection.read_event().ok())
                .map(|handle| windows::Win32::Foundation::HANDLE(handle.as_raw_handle()))
        }

        pub(crate) fn on_color_mode_changed(&mut self) {
            self.color_epoch = self.color_epoch.wrapping_add(1);
            self.tier0.retained = None;
        }

        /// Non-blockingly drains incoming `PreviewControl` messages and retires completed GPU
        /// queries / off-thread Tier 1 packs. Never returns an error to the capture loop.
        pub(crate) fn poll(&mut self, gpu: &Gpu) {
            if self.channel.is_none() {
                return;
            }
            self.poll_controls(gpu);
            if self.channel.is_none() {
                return;
            }
            self.poll_tier0(gpu);
            self.poll_tier1_packer();
            self.poll_tier1_staging(gpu);
        }

        /// Submits one SDR BGRA8 frame (`WGC texture` in SDR mode, or `converter.tonemapped_bgra()`
        /// in HDR/WCG mode) to the active preview tier without ever calling `gpu.wait()`.
        ///
        /// Passing `flush = false` lets a following `nvenc.convert_into_free_slot` or
        /// `converter.convert_frame` batch both operations into a single `Flush()`.
        pub(crate) fn submit_bgra(
            &mut self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            input_size: VideoResolution,
            pts: u64,
            flush: bool,
        ) {
            if self.channel.is_none() || !self.enabled {
                return;
            }
            let Some(tier) = self.tier else {
                return;
            };
            if self.leases.len() >= MAX_LOCAL_PREVIEW_LEASES {
                return;
            }

            match tier {
                PreviewTier::Tier0SameAdapter => {
                    if self.tier0.in_flight.is_some() {
                        return;
                    }
                    if !self.admission.select(pts, None, tier.max_fps_millihertz()) {
                        return;
                    }
                    if let Err(error) = self.submit_tier0_blit(gpu, input, input_size, flush) {
                        tracing::warn!(
                            %error,
                            "Tier 0 SharedBgra local preview blit failed; downgrading to Tier 1 CPU I420"
                        );
                        self.downgrade_to_tier1();
                    }
                }
                PreviewTier::Tier1CrossAdapterCpu => {
                    let packer_busy = self
                        .tier1
                        .packer
                        .as_ref()
                        .is_some_and(|p| p.in_flight >= MAX_LOCAL_PREVIEW_LEASES);
                    let staging_full = !self.tier1.staging_ring.is_empty()
                        && self.tier1.find_idle_staging_slot().is_none();
                    if packer_busy || staging_full {
                        return;
                    }
                    if !self.admission.select(pts, None, tier.max_fps_millihertz()) {
                        return;
                    }
                    if let Err(error) = self.submit_tier1_blit(gpu, input, input_size, flush) {
                        tracing::warn!(
                            %error,
                            "Tier 1 local preview staging blit failed; disabling native local preview"
                        );
                        self.disable();
                    }
                }
            }
        }

        fn submit_tier0_blit(
            &mut self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            input_size: VideoResolution,
            flush: bool,
        ) -> Result<(), WindowsVideoError> {
            let out_size = PreviewTier::Tier0SameAdapter.fit_resolution(input_size);
            let needs_vp = self
                .tier0
                .vp
                .as_ref()
                .is_none_or(|vp| vp.input_size() != input_size || vp.output_size() != out_size);
            if needs_vp {
                self.tier0.vp = Some(VideoProcessor::new(gpu, input_size, out_size)?);
            }
            let shared = SharedBgra::allocate(gpu, out_size)?;
            let vp = self
                .tier0
                .vp
                .as_ref()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let output_view = vp.create_output_view(&shared.texture)?;
            let colors = (
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
            );
            vp.submit_blit(input, 0, &output_view, colors)?;
            let query = self.tier0.take_query(gpu)?;
            // SAFETY: serialized immediate context; `End(&query)` fences the preceding
            // `VideoProcessorBlt` write into `shared.texture` before it is exported.
            unsafe {
                gpu.context.End(&query);
                if flush {
                    gpu.context.Flush();
                }
            }
            self.tier0.in_flight = Some(Tier0InFlight {
                shared,
                query,
                color_epoch: self.color_epoch,
                started: Instant::now(),
            });
            Ok(())
        }

        fn submit_tier1_blit(
            &mut self,
            gpu: &Gpu,
            input: &ID3D11Texture2D,
            input_size: VideoResolution,
            flush: bool,
        ) -> Result<(), WindowsVideoError> {
            let out_size = PreviewTier::Tier1CrossAdapterCpu.fit_resolution(input_size);
            self.tier1.ensure_pipeline(gpu, input_size, out_size)?;
            let Some(slot_idx) = self.tier1.find_idle_staging_slot() else {
                return Ok(());
            };
            let vp = self
                .tier1
                .vp
                .as_ref()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let (nv12_rt, nv12_rt_view, _) = self
                .tier1
                .nv12_rt
                .as_ref()
                .ok_or(WindowsVideoError::EncoderUnavailable)?;
            let colors = (
                DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
            );
            vp.submit_blit(input, 0, nv12_rt_view, colors)?;
            let slot = &mut self.tier1.staging_ring[slot_idx];
            // SAFETY: `nv12_rt` and `slot.staging` are same-device NV12 textures of identical
            // `out_size`; `End(&slot.query)` fences GPU copy completion before `Map(MAP_READ)`.
            unsafe {
                gpu.context.CopyResource(&slot.staging, nv12_rt);
                gpu.context.End(&slot.query);
                if flush {
                    gpu.context.Flush();
                }
            }
            slot.in_flight = Some(StagingInFlight {
                width: out_size.width(),
                height: out_size.height(),
                color_epoch: self.color_epoch,
                started: Instant::now(),
            });
            self.tier1.in_flight_order.push_back(slot_idx);
            Ok(())
        }

        fn poll_controls(&mut self, gpu: &Gpu) {
            for _ in 0..MAX_CONTROL_DRAIN_PER_TICK {
                let received = {
                    let Some(channel) = self.channel.as_ref() else {
                        return;
                    };
                    match channel.connection.receive::<PreviewControl>() {
                        Ok(control) => {
                            if let Err(reason) = control.validate(&channel.nonce) {
                                tracing::warn!(
                                    reason,
                                    "invalid PreviewControl received; disabling native local preview"
                                );
                                self.disable();
                                return;
                            }
                            Some(control)
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => None,
                        Err(error) => {
                            tracing::debug!(
                                %error,
                                "local preview pipe closed; disabling native local preview"
                            );
                            self.disable();
                            return;
                        }
                    }
                };
                let Some(control) = received else {
                    break;
                };
                self.handle_control(gpu, control);
            }
        }

        fn handle_control(&mut self, gpu: &Gpu, control: PreviewControl) {
            match control {
                PreviewControl::Configure {
                    target_gpu_device,
                    enabled,
                    ..
                } => {
                    if let Some(channel) = self.channel.as_mut() {
                        channel.configured_target_gpu = target_gpu_device.clone();
                        channel.configured_enabled = enabled;
                    }
                    if !self.downgraded_to_tier1 {
                        let target_luid = resolve_target_adapter_luid(
                            target_gpu_device.as_deref(),
                            &self.adapters,
                            self.default_luid,
                        );
                        let next_tier =
                            select_preview_tier(self.override_mode, self.capture_luid, target_luid);
                        if next_tier != self.tier {
                            tracing::info!(
                                previous = ?self.tier,
                                next = ?next_tier,
                                capture_luid = %self.capture_luid.to_hex(),
                                target_luid = %target_luid.to_hex(),
                                target_gpu_device = ?target_gpu_device,
                                "updated Windows local preview tier from Configure"
                            );
                            self.tier = next_tier;
                            self.tier0 = Tier0State::default();
                            self.tier1 = Tier1State::default();
                            self.admission = SourceFrameAdmission::default();
                            if self.tier.is_none() {
                                self.disable();
                                return;
                            }
                        }
                    }
                    self.apply_enabled(gpu, enabled);
                }
                PreviewControl::SetEnabled { enabled, .. } => {
                    if let Some(channel) = self.channel.as_mut() {
                        channel.configured_enabled = enabled;
                    }
                    self.apply_enabled(gpu, enabled);
                }
                PreviewControl::Release { release } => {
                    let removed = if self
                        .channel
                        .as_ref()
                        .is_some_and(|ch| ch.generation == release.generation)
                    {
                        self.leases.remove(&release.token)
                    } else {
                        None
                    };
                    if release.import_failed {
                        match decide_import_failure_action(
                            self.tier,
                            removed.as_ref().map(HeldLease::kind),
                        ) {
                            ImportFailureAction::DowngradeToTier1 => {
                                tracing::warn!(
                                    token = release.token,
                                    "Electron reported Tier 0 SharedBgra import_failed; dynamically downgrading local preview to Tier 1 CPU I420"
                                );
                                self.downgrade_to_tier1();
                            }
                            ImportFailureAction::Disable => {
                                tracing::warn!(
                                    token = release.token,
                                    "Electron reported Tier 1 CPU I420 import_failed; disabling native local preview"
                                );
                                self.disable();
                            }
                            ImportFailureAction::Ignore => {
                                tracing::debug!(
                                    token = release.token,
                                    generation = release.generation,
                                    tier = ?self.tier,
                                    "ignoring additional or stale import_failed local preview release"
                                );
                            }
                        }
                    }
                }
            }
        }

        fn apply_enabled(&mut self, gpu: &Gpu, enabled: bool) {
            let was_enabled = self.enabled;
            self.enabled = enabled;
            if !was_enabled && enabled {
                self.try_emit_retained(gpu);
            }
        }

        fn try_emit_retained(&mut self, gpu: &Gpu) {
            if self.channel.is_none()
                || !self.enabled
                || self.leases.len() >= MAX_LOCAL_PREVIEW_LEASES
            {
                return;
            }
            match self.tier {
                Some(PreviewTier::Tier0SameAdapter) => {
                    if self.tier0.in_flight.is_some() {
                        return;
                    }
                    let Some((retained_tex, res)) = self.tier0.retained.clone() else {
                        return;
                    };
                    let result = (|| -> Result<(), WindowsVideoError> {
                        let shared = SharedBgra::allocate(gpu, res)?;
                        let query = self.tier0.take_query(gpu)?;
                        // SAFETY: `retained_tex` is read-only and has identical BGRA8 format and
                        // `res` dimensions to `shared.texture`; `End` + `Flush` fences GPU copy.
                        unsafe {
                            gpu.context.CopyResource(&shared.texture, &retained_tex);
                            gpu.context.End(&query);
                            gpu.context.Flush();
                        }
                        self.tier0.in_flight = Some(Tier0InFlight {
                            shared,
                            query,
                            color_epoch: self.color_epoch,
                            started: Instant::now(),
                        });
                        Ok(())
                    })();
                    if let Err(error) = result {
                        tracing::warn!(
                            %error,
                            "Tier 0 retained static-screen preview resume failed; downgrading to Tier 1"
                        );
                        self.downgrade_to_tier1();
                    }
                }
                Some(PreviewTier::Tier1CrossAdapterCpu) => {
                    if let Some(packer) = self.tier1.packer.as_mut()
                        && packer.in_flight < MAX_LOCAL_PREVIEW_LEASES
                        && let Some(tx) = packer.tx.as_ref()
                    {
                        match tx.try_send(PackJob::EmitRetained {
                            color_epoch: self.color_epoch,
                        }) {
                            Ok(()) => {
                                packer.in_flight = packer.in_flight.saturating_add(1);
                            }
                            Err(TrySendError::Full(_)) => {}
                            Err(TrySendError::Disconnected(_)) => self.disable(),
                        }
                    }
                }
                None => {}
            }
        }

        fn poll_tier0(&mut self, gpu: &Gpu) {
            let poll_outcome = {
                let Some(in_flight) = self.tier0.in_flight.as_ref() else {
                    return;
                };
                match gpu.poll_event_query(&in_flight.query) {
                    Ok(true) => Some(Ok(())),
                    Ok(false) if in_flight.started.elapsed() > PREVIEW_GPU_QUERY_TIMEOUT => {
                        Some(Err(WindowsVideoError::Timeout))
                    }
                    Ok(false) => None,
                    Err(error) => Some(Err(error)),
                }
            };
            let Some(poll_outcome) = poll_outcome else {
                return;
            };
            let Some(in_flight) = self.tier0.in_flight.take() else {
                return;
            };
            if let Err(error) = poll_outcome {
                tracing::warn!(
                    %error,
                    "Tier 0 local preview query failed; downgrading to Tier 1 CPU I420"
                );
                self.downgrade_to_tier1();
                return;
            }
            self.tier0.return_query(in_flight.query);
            if in_flight.color_epoch != self.color_epoch {
                return;
            }
            self.tier0.retained = Some((
                in_flight.shared.texture.clone(),
                in_flight.shared.resolution,
            ));

            if !self.enabled || self.leases.len() >= MAX_LOCAL_PREVIEW_LEASES {
                return;
            }
            let preparation_us = in_flight
                .started
                .elapsed()
                .as_micros()
                .min(u128::from(u32::MAX)) as u32;
            let width = in_flight.shared.resolution.width();
            let height = in_flight.shared.resolution.height();
            let size = u64::from(width) * u64::from(height) * 4;
            let Some(channel) = self.channel.as_mut() else {
                return;
            };
            let Some(token) = channel.next_token() else {
                self.disable();
                return;
            };
            let frame = Frame {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce: *channel.nonce,
                generation: channel.generation,
                token,
                track_id: LOCAL_PREVIEW_TRACK_ID.to_owned(),
                width,
                height,
                rotation: 0,
                color: Color {
                    primaries: 1,
                    transfer: 13, // DXGI RGB_FULL_G22_NONE_P709 is sRGB.
                    matrix: 0,
                    full_range: Some(true),
                },
                preparation_us,
                cpu_readback: false,
                webrtc_deadline_us: 0,
                webrtc_clock_us: 0,
                decode_monotonic_us: monotonic_us(),
                decode_epoch_us: 0,
                mapping_handle: 0,
                size,
                texture: Some(SharedTexture {
                    nt_handle: in_flight.shared.handle(),
                    dxgi_format: DXGI_BGRA8,
                    source_format: DXGI_BGRA8,
                    adapter_luid: in_flight.shared.adapter_luid.clone(),
                    subresource: 0,
                    cpu_upload: false,
                }),
            };
            if let Err(reason) = frame.validate(&channel.nonce) {
                tracing::warn!(reason, "Tier 0 local preview frame failed local validation");
                return;
            }
            match channel.connection.send(&frame) {
                Ok(()) => {
                    self.leases.insert(
                        token,
                        HeldLease::SharedBgra {
                            _texture: in_flight.shared,
                        },
                    );
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    // Drop silently without stalling capture.
                }
                Err(error) => {
                    tracing::debug!(
                        %error,
                        "Tier 0 local preview pipe send failed; disabling native local preview"
                    );
                    self.disable();
                }
            }
        }

        fn poll_tier1_packer(&mut self) {
            loop {
                let result = {
                    let Some(packer) = self.tier1.packer.as_mut() else {
                        return;
                    };
                    let Some(rx) = packer.rx.as_ref() else {
                        return;
                    };
                    match rx.try_recv() {
                        Ok(result) => {
                            packer.in_flight = packer.in_flight.saturating_sub(1);
                            result
                        }
                        Err(mpsc::TryRecvError::Empty) => return,
                        Err(mpsc::TryRecvError::Disconnected) => {
                            self.disable();
                            return;
                        }
                    }
                };
                match result {
                    PackResult::Skipped { recycled_nv12 } => {
                        if let Some(buf) = recycled_nv12 {
                            self.tier1.recycle_nv12(buf);
                        }
                    }
                    PackResult::Packed {
                        pixels,
                        width,
                        height,
                        color_epoch,
                        preparation_us,
                        recycled_nv12,
                    } => {
                        if let Some(buf) = recycled_nv12 {
                            self.tier1.recycle_nv12(buf);
                        }
                        if !self.enabled
                            || color_epoch != self.color_epoch
                            || self.tier != Some(PreviewTier::Tier1CrossAdapterCpu)
                            || self.leases.len() >= MAX_LOCAL_PREVIEW_LEASES
                        {
                            continue;
                        }
                        let Some(channel) = self.channel.as_mut() else {
                            return;
                        };
                        let Some(token) = channel.next_token() else {
                            self.disable();
                            return;
                        };
                        let frame = Frame {
                            version: PRESENTATION_PROTOCOL_VERSION,
                            nonce: *channel.nonce,
                            generation: channel.generation,
                            token,
                            track_id: LOCAL_PREVIEW_TRACK_ID.to_owned(),
                            width,
                            height,
                            rotation: 0,
                            color: Color {
                                primaries: 1, // BT.709
                                transfer: 1,  // BT.709
                                matrix: 1,    // BT.709
                                full_range: Some(false),
                            },
                            preparation_us,
                            cpu_readback: true,
                            webrtc_deadline_us: 0,
                            webrtc_clock_us: 0,
                            decode_monotonic_us: monotonic_us(),
                            decode_epoch_us: 0,
                            mapping_handle: pixels.handle(),
                            size: i420_size(width, height),
                            texture: None,
                        };
                        if let Err(reason) = frame.validate(&channel.nonce) {
                            tracing::warn!(
                                reason,
                                "Tier 1 local preview frame failed local validation"
                            );
                            continue;
                        }
                        match channel.connection.send(&frame) {
                            Ok(()) => {
                                self.leases
                                    .insert(token, HeldLease::Pixels { _pixels: pixels });
                            }
                            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                                // Drop silently without stalling capture.
                            }
                            Err(error) => {
                                tracing::debug!(
                                    %error,
                                    "Tier 1 local preview pipe send failed; disabling native local preview"
                                );
                                self.disable();
                                return;
                            }
                        }
                    }
                }
            }
        }

        fn poll_tier1_staging(&mut self, gpu: &Gpu) {
            while let Some(&slot_idx) = self.tier1.in_flight_order.front() {
                let Some(slot) = self.tier1.staging_ring.get(slot_idx) else {
                    self.tier1.in_flight_order.pop_front();
                    continue;
                };
                let Some(meta) = slot.in_flight.as_ref() else {
                    self.tier1.in_flight_order.pop_front();
                    continue;
                };
                match gpu.poll_event_query(&slot.query) {
                    Ok(true) => {
                        self.tier1.in_flight_order.pop_front();
                        let width = meta.width;
                        let height = meta.height;
                        let color_epoch = meta.color_epoch;
                        let started = meta.started;
                        let mut nv12_buf = self.tier1.nv12_scratch.pop().unwrap_or_default();
                        let copy_result = read_retired_nv12_staging(
                            gpu,
                            &self.tier1.staging_ring[slot_idx].staging,
                            width,
                            height,
                            &mut nv12_buf,
                        );
                        self.tier1.staging_ring[slot_idx].in_flight = None;
                        match copy_result {
                            Ok(()) => {
                                let packer_at_capacity = self
                                    .tier1
                                    .packer
                                    .as_ref()
                                    .is_some_and(|p| p.in_flight >= MAX_LOCAL_PREVIEW_LEASES);
                                if !self.enabled
                                    || color_epoch != self.color_epoch
                                    || self.leases.len() >= MAX_LOCAL_PREVIEW_LEASES
                                    || packer_at_capacity
                                {
                                    self.tier1.recycle_nv12(nv12_buf);
                                    continue;
                                }
                                let send_result = self.tier1.packer.as_mut().and_then(|packer| {
                                    packer.tx.as_ref().map(|tx| {
                                        let res = tx.try_send(PackJob::PackNv12 {
                                            nv12: nv12_buf,
                                            width,
                                            height,
                                            color_epoch,
                                            started,
                                        });
                                        if res.is_ok() {
                                            packer.in_flight = packer.in_flight.saturating_add(1);
                                        }
                                        res
                                    })
                                });
                                match send_result {
                                    Some(Ok(())) => {}
                                    Some(Err(TrySendError::Full(PackJob::PackNv12 {
                                        nv12,
                                        ..
                                    }))) => {
                                        // Packer busy: drop preview frame silently without blocking.
                                        self.tier1.recycle_nv12(nv12);
                                    }
                                    Some(Err(TrySendError::Full(_))) => {}
                                    Some(Err(TrySendError::Disconnected(_))) | None => {
                                        self.disable();
                                        return;
                                    }
                                }
                            }
                            Err(error) => {
                                tracing::warn!(
                                    %error,
                                    "Tier 1 staging Map/copy failed; disabling native local preview"
                                );
                                self.disable();
                                return;
                            }
                        }
                    }
                    Ok(false) => {
                        if meta.started.elapsed() > PREVIEW_GPU_QUERY_TIMEOUT {
                            tracing::warn!(
                                "Tier 1 local preview staging query timed out; disabling native local preview"
                            );
                            self.disable();
                        }
                        break;
                    }
                    Err(error) => {
                        tracing::warn!(
                            %error,
                            "Tier 1 local preview staging query poll failed; disabling native local preview"
                        );
                        self.disable();
                        break;
                    }
                }
            }
        }

        fn downgrade_to_tier1(&mut self) {
            self.downgraded_to_tier1 = true;
            self.tier = Some(PreviewTier::Tier1CrossAdapterCpu);
            self.tier0 = Tier0State::default();
            self.admission = SourceFrameAdmission::default();
        }

        fn disable(&mut self) {
            self.tier = None;
            self.enabled = false;
            self.tier0 = Tier0State::default();
            self.tier1 = Tier1State::default();
            self.leases.clear();
            self.channel = None;
        }
    }

    struct StagingMapGuard<'a> {
        gpu: &'a Gpu,
        staging: &'a ID3D11Texture2D,
    }

    impl Drop for StagingMapGuard<'_> {
        fn drop(&mut self) {
            // SAFETY: constructed immediately after a successful `Map` on `self.staging`
            // subresource 0; guarantees `Unmap` runs on every return path, including unwind.
            unsafe {
                self.gpu.context.Unmap(self.staging, 0);
            }
        }
    }

    fn read_retired_nv12_staging(
        gpu: &Gpu,
        staging: &ID3D11Texture2D,
        width: u32,
        height: u32,
        out: &mut Vec<u8>,
    ) -> Result<(), WindowsVideoError> {
        if width < 2 || height < 2 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        // SAFETY: `staging` is a D3D11_USAGE_STAGING CPU-readable NV12 texture whose preceding
        // `CopyResource` has already retired via `D3D11_QUERY_EVENT`, so `Map` is instant.
        unsafe {
            gpu.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        }
        let _unmap_guard = StagingMapGuard { gpu, staging };

        let w = width as usize;
        let h = height as usize;
        let total_rows = h
            .checked_add(h / 2)
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        let row_pitch = mapped.RowPitch as usize;
        let max_offset_ok = total_rows
            .checked_sub(1)
            .and_then(|last_row| last_row.checked_mul(row_pitch))
            .and_then(|offset| offset.checked_add(w))
            .is_some_and(|end| end <= isize::MAX as usize);
        let total_bytes = total_rows
            .checked_mul(w)
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        if mapped.pData.is_null() || row_pitch < w || !max_offset_ok {
            return Err(WindowsVideoError::InvalidConfiguration);
        }

        out.clear();
        out.reserve(total_bytes);
        let base = mapped.pData.cast::<u8>();
        if row_pitch == w {
            // SAFETY: tightly packed NV12 staging allocation covers `total_rows * w` bytes
            // within `isize::MAX`.
            let src = unsafe { std::slice::from_raw_parts(base, total_bytes) };
            out.extend_from_slice(src);
        } else {
            for row in 0..total_rows {
                // SAFETY: NV12 subresource 0 stores `h` Y rows followed immediately by `h / 2`
                // interleaved UV rows, each spaced by `row_pitch >= w` with validated offset
                // bounds `<= isize::MAX`.
                let src_row = unsafe { std::slice::from_raw_parts(base.add(row * row_pitch), w) };
                out.extend_from_slice(src_row);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::{DXGI_ADAPTER_FLAG_SOFTWARE_BIT, MICROSOFT_VENDOR_ID, NVIDIA_VENDOR_ID};

    fn hw_adapter(
        low: u32,
        vendor_id: u32,
        device_id: u32,
        flags: u32,
        name: &str,
    ) -> HardwareAdapterInfo {
        HardwareAdapterInfo {
            luid: AdapterLuid { high: 0, low },
            vendor_id,
            device_id,
            dedicated_video_memory: 4 * 1024 * 1024 * 1024,
            description: name.to_owned(),
            flags,
        }
    }

    #[test]
    fn fit_preview_resolution_preserves_aspect_even_dims_and_never_upscales() {
        let res = |w, h| VideoResolution::new(w, h).expect("valid resolution");

        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(3840, 2160)),
            res(1280, 720)
        );
        assert_eq!(
            PreviewTier::Tier1CrossAdapterCpu.fit_resolution(res(3840, 2160)),
            res(960, 540)
        );
        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(2560, 1440)),
            res(1280, 720)
        );
        // 16:10 laptop display.
        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(1920, 1200)),
            res(1152, 720)
        );
        assert_eq!(
            PreviewTier::Tier1CrossAdapterCpu.fit_resolution(res(1920, 1200)),
            res(864, 540)
        );
        // Portrait monitor.
        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(1440, 2560)),
            res(404, 720)
        );
        // Never upscales small windows.
        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(640, 360)),
            res(640, 360)
        );
        // Odd small dimensions round down to even.
        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(641, 361)),
            res(640, 360)
        );
        // Extreme aspect ratio still clamps to >= 2.
        assert_eq!(
            PreviewTier::Tier1CrossAdapterCpu.fit_resolution(res(3840, 4)),
            res(960, 2)
        );
    }

    #[test]
    fn preview_tier_budgets_pace_120hz_wgc_timestamps_and_bound_dimensions() {
        use tungstn_media::admission::SourceFrameAdmission;

        let res = |w, h| VideoResolution::new(w, h).expect("valid resolution");
        assert_eq!(PreviewTier::Tier0SameAdapter.max_dimensions(), (1_280, 720));
        assert_eq!(
            PreviewTier::Tier1CrossAdapterCpu.max_dimensions(),
            (960, 540)
        );
        assert_eq!(
            PreviewTier::Tier0SameAdapter.fit_resolution(res(3840, 2160)),
            res(1280, 720)
        );
        assert_eq!(
            PreviewTier::Tier1CrossAdapterCpu.fit_resolution(res(3840, 2160)),
            res(960, 540)
        );
        assert_eq!(PreviewTier::Tier0SameAdapter.max_fps_millihertz(), 60_000);
        assert_eq!(
            PreviewTier::Tier1CrossAdapterCpu.max_fps_millihertz(),
            30_000
        );

        // 2 seconds of synthetic 120 Hz WGC capture timestamps (240 frames).
        let source_120hz: Vec<u64> = (0_u64..240)
            .map(|index| 1_000_000 + index * 1_000_000_000 / 120_000)
            .collect();

        let select_for_tier = |tier: PreviewTier| -> Vec<u64> {
            let mut admission = SourceFrameAdmission::default();
            source_120hz
                .iter()
                .copied()
                .filter(|&pts| admission.select(pts, None, tier.max_fps_millihertz()))
                .collect()
        };

        let tier0_selected = select_for_tier(PreviewTier::Tier0SameAdapter);
        let expected_tier0: Vec<u64> = source_120hz.iter().step_by(2).copied().collect();
        assert_eq!(tier0_selected.len(), 120);
        assert_eq!(tier0_selected, expected_tier0);

        let tier1_selected = select_for_tier(PreviewTier::Tier1CrossAdapterCpu);
        assert!(
            (60..=61).contains(&tier1_selected.len()),
            "expected Tier 1 to pace 2 s of 120 Hz capture to ~30 FPS (60..=61 frames), got {}",
            tier1_selected.len()
        );
        let tier1_indices: Vec<usize> = tier1_selected
            .iter()
            .map(|pts| {
                source_120hz
                    .binary_search(pts)
                    .expect("selected original 120 Hz timestamp")
            })
            .collect();
        assert!(
            tier1_indices[1..]
                .windows(2)
                .all(|pair| pair[1] - pair[0] == 4),
            "expected steady 4-refresh (30 FPS) steps for Tier 1, got {tier1_indices:?}"
        );
    }

    #[test]
    fn pci_device_resolution_matches_only_unique_hardware_adapter_and_selects_tier() {
        let amd = hw_adapter(1, 0x1002, 0x1638, 0, "AMD Radeon(TM) Graphics");
        let rtx = hw_adapter(2, NVIDIA_VENDOR_ID, 0x2520, 0, "NVIDIA RTX 3060 Laptop");
        let ms_sw = hw_adapter(
            3,
            MICROSOFT_VENDOR_ID,
            0x008c,
            DXGI_ADAPTER_FLAG_SOFTWARE_BIT,
            "Microsoft Basic Render Driver",
        );
        let adapters = vec![amd.clone(), rtx.clone(), ms_sw];
        let default_luid = amd.luid;

        // Unique match (case-insensitive) resolves target LUID accurately.
        assert_eq!(parse_pci_device_id("PCI:10DE:2520"), Some((0x10de, 0x2520)));
        assert_eq!(parse_pci_device_id("pci:1002:1638"), Some((0x1002, 0x1638)));
        assert_eq!(parse_pci_device_id("pci:0000:1234"), None);
        assert_eq!(parse_pci_device_id("gpu:10de:2520"), None);
        assert_eq!(parse_pci_device_id("pci:10de:2520:extra"), None);

        let target_amd =
            resolve_target_adapter_luid(Some("pci:1002:1638"), &adapters, default_luid);
        assert_eq!(target_amd, amd.luid);
        let target_rtx =
            resolve_target_adapter_luid(Some("PCI:10DE:2520"), &adapters, default_luid);
        assert_eq!(target_rtx, rtx.luid);

        // Optimus cross-adapter (capture on RTX 3060, Electron on AMD iGPU) -> Tier 1.
        assert_eq!(
            select_preview_tier(PreviewModeOverride::Auto, rtx.luid, target_amd),
            Some(PreviewTier::Tier1CrossAdapterCpu)
        );
        // Same-adapter (capture on RTX 3060, Electron on RTX 3060) -> Tier 0.
        assert_eq!(
            select_preview_tier(PreviewModeOverride::Auto, rtx.luid, target_rtx),
            Some(PreviewTier::Tier0SameAdapter)
        );

        // Unknown / missing / software / duplicate GPU falls back to default adapter 0.
        assert_eq!(
            resolve_target_adapter_luid(None, &adapters, default_luid),
            default_luid
        );
        assert_eq!(
            resolve_target_adapter_luid(Some("pci:8086:9a49"), &adapters, default_luid),
            default_luid
        );
        assert_eq!(
            resolve_target_adapter_luid(Some("pci:1414:008c"), &adapters, default_luid),
            default_luid
        );
        let dup_adapters = vec![
            amd,
            rtx.clone(),
            hw_adapter(4, NVIDIA_VENDOR_ID, 0x2520, 0, "NVIDIA RTX 3060 #2"),
        ];
        assert_eq!(
            resolve_target_adapter_luid(Some("pci:10de:2520"), &dup_adapters, default_luid),
            default_luid
        );

        // Explicit diagnostic overrides.
        assert_eq!(parse_preview_mode_override(None), PreviewModeOverride::Auto);
        assert_eq!(
            parse_preview_mode_override(Some("tier0")),
            PreviewModeOverride::Tier0
        );
        assert_eq!(
            parse_preview_mode_override(Some("NATIVE")),
            PreviewModeOverride::Tier0
        );
        assert_eq!(
            parse_preview_mode_override(Some("tier1")),
            PreviewModeOverride::Tier1
        );
        assert_eq!(
            parse_preview_mode_override(Some("cpu")),
            PreviewModeOverride::Tier1
        );
        assert_eq!(
            parse_preview_mode_override(Some("off")),
            PreviewModeOverride::Off
        );
        assert_eq!(
            parse_preview_mode_override(Some("encoded")),
            PreviewModeOverride::Off
        );
        assert_eq!(
            parse_preview_mode_override(Some("bogus")),
            PreviewModeOverride::Auto
        );
        assert_eq!(
            select_preview_tier(PreviewModeOverride::Tier0, rtx.luid, target_amd),
            Some(PreviewTier::Tier0SameAdapter)
        );
        assert_eq!(
            select_preview_tier(PreviewModeOverride::Tier1, rtx.luid, target_rtx),
            Some(PreviewTier::Tier1CrossAdapterCpu)
        );
        assert_eq!(
            select_preview_tier(PreviewModeOverride::Off, rtx.luid, target_rtx),
            None
        );
    }

    #[test]
    fn pack_nv12_to_i420_deinterleaves_both_tight_and_padded_row_pitch() {
        // Test with non-trivial padded pitch (width = 6, height = 4, pitch = 16).
        let width = 6_u32;
        let height = 4_u32;
        let pitch = 16_usize;
        let uv_offset = (height as usize) * pitch;
        let mut nv12 = vec![0xEE_u8; uv_offset + (height as usize / 2) * pitch];

        // Fill Y plane with unique byte per (y, x), leaving padding bytes as 0xEE.
        let mut expected_y = Vec::new();
        for y in 0..height as usize {
            for x in 0..width as usize {
                let val = (16 + y * 10 + x) as u8;
                nv12[y * pitch + x] = val;
                expected_y.push(val);
            }
        }
        // Fill interleaved UV plane with distinct U and V values per chroma sample.
        let mut expected_u = Vec::new();
        let mut expected_v = Vec::new();
        for cy in 0..(height as usize / 2) {
            for cx in 0..(width as usize / 2) {
                let u = (100 + cy * 10 + cx) as u8;
                let v = (200 + cy * 10 + cx) as u8;
                nv12[uv_offset + cy * pitch + cx * 2] = u;
                nv12[uv_offset + cy * pitch + cx * 2 + 1] = v;
                expected_u.push(u);
                expected_v.push(v);
            }
        }

        let mut i420 = Vec::new();
        pack_nv12_to_i420(&nv12, width, height, pitch, uv_offset, pitch, &mut i420)
            .expect("padded NV12->I420 pack");
        assert_eq!(i420.len() as u64, i420_size(width, height));

        let mut expected = Vec::new();
        expected.extend_from_slice(&expected_y);
        expected.extend_from_slice(&expected_u);
        expected.extend_from_slice(&expected_v);
        assert_eq!(i420, expected);

        // Also test tightly packed 960x540 buffer (exact Tier 1 resolution).
        let w = 960_u32;
        let h = 540_u32;
        let tight_y_len = (w * h) as usize;
        let tight_uv_len = tight_y_len / 2;
        let mut tight_nv12 = vec![0_u8; tight_y_len + tight_uv_len];
        for (idx, b) in tight_nv12[..tight_y_len].iter_mut().enumerate() {
            *b = (idx % 251) as u8;
        }
        for (pair_idx, pair) in tight_nv12[tight_y_len..].chunks_exact_mut(2).enumerate() {
            pair[0] = ((pair_idx * 3 + 5) % 251) as u8;
            pair[1] = ((pair_idx * 7 + 13) % 251) as u8;
        }
        pack_nv12_to_i420(
            &tight_nv12,
            w,
            h,
            w as usize,
            tight_y_len,
            w as usize,
            &mut i420,
        )
        .expect("tight 960x540 NV12->I420 pack");
        assert_eq!(i420.len(), 777_600);
        assert_eq!(&i420[..tight_y_len], &tight_nv12[..tight_y_len]);
        let chroma_len = tight_y_len / 4;
        for idx in 0..chroma_len {
            assert_eq!(i420[tight_y_len + idx], ((idx * 3 + 5) % 251) as u8);
            assert_eq!(
                i420[tight_y_len + chroma_len + idx],
                ((idx * 7 + 13) % 251) as u8
            );
        }

        // Reject odd dimensions and truncated buffers.
        assert!(pack_nv12_to_i420(&nv12, 5, 4, pitch, uv_offset, pitch, &mut i420).is_err());
        assert!(
            pack_nv12_to_i420(
                &nv12[..10],
                width,
                height,
                pitch,
                uv_offset,
                pitch,
                &mut i420
            )
            .is_err()
        );
    }

    #[test]
    fn import_failure_action_ignores_second_in_flight_tier0_after_downgrade() {
        // First in-flight Tier 0 SharedBgra failure downgrades cleanly to Tier 1.
        assert_eq!(
            decide_import_failure_action(
                Some(PreviewTier::Tier0SameAdapter),
                Some(LeaseKind::SharedBgra),
            ),
            ImportFailureAction::DowngradeToTier1
        );
        // Second simultaneous in-flight Tier 0 SharedBgra failure arriving AFTER the downgrade
        // must be a harmless no-op rather than disabling Tier 1.
        assert_eq!(
            decide_import_failure_action(
                Some(PreviewTier::Tier1CrossAdapterCpu),
                Some(LeaseKind::SharedBgra),
            ),
            ImportFailureAction::Ignore
        );
        // Unknown or stale tokens (e.g. from a prior generation) must be ignored.
        assert_eq!(
            decide_import_failure_action(Some(PreviewTier::Tier0SameAdapter), None),
            ImportFailureAction::Ignore
        );
        assert_eq!(
            decide_import_failure_action(Some(PreviewTier::Tier1CrossAdapterCpu), None),
            ImportFailureAction::Ignore
        );
        // A genuine Tier 1 CPU Pixels import failure disables native preview so Tier 2 takes over.
        assert_eq!(
            decide_import_failure_action(
                Some(PreviewTier::Tier1CrossAdapterCpu),
                Some(LeaseKind::Pixels),
            ),
            ImportFailureAction::Disable
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn tier1_packer_drop_never_deadlocks_when_result_channel_is_full() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};
        use tungstn_media_presentation_protocol::windows_preview::MAX_LOCAL_PREVIEW_LEASES;

        let packer = imp::Tier1Packer::spawn().expect("spawn Tier1Packer");
        let make_job = || imp::PackJob::PackNv12 {
            nv12: vec![0x80_u8; 4 * 4 * 3 / 2],
            width: 4,
            height: 4,
            color_epoch: 0,
            started: Instant::now(),
        };
        let tx = packer.tx.as_ref().expect("job tx");
        // Fill the `MAX_LOCAL_PREVIEW_LEASES`-slot result channel without draining it, then enqueue
        // one additional job (`MAX_LOCAL_PREVIEW_LEASES + 1` total) so the packer thread is parked
        // in a blocking `res_tx.send(...)` call.
        for _ in 0..(MAX_LOCAL_PREVIEW_LEASES + 1) {
            tx.send(make_job()).expect("enqueue pack job");
        }
        // Enqueue one final job (`MAX_LOCAL_PREVIEW_LEASES + 2` total) into the 1-slot job channel
        // to guarantee the worker already popped job #(MAX_LOCAL_PREVIEW_LEASES + 1) and reached
        // `res_tx.send(...)` on the full result channel.
        tx.send(make_job()).expect("enqueue final pack job");

        let (done_tx, done_rx) = mpsc::channel();
        std::thread::spawn(move || {
            drop(packer);
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("Tier1Packer::drop must never deadlock when result channel is full");
    }
}

#[cfg(all(test, target_os = "windows"))]
mod gpu_tests {
    #![allow(
        unsafe_code,
        reason = "D3D11 RTV clear for synthetic BGRA input in GPU preview integration test"
    )]

    use super::*;
    use crate::{gpu::Gpu, runtime::Runtime};
    use std::time::{Duration, Instant};
    use tungstn_media_presentation_protocol::{
        PRESENTATION_PROTOCOL_VERSION,
        windows::{DXGI_BGRA8, Frame, Release},
        windows_preview::PreviewControl,
        windows_transport::{Connection, Listener},
    };
    use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

    fn wait_for_frame(
        tap: &mut LocalPreviewTap,
        gpu: &Gpu,
        server: &Connection,
        timeout: Duration,
    ) -> Frame {
        let deadline = Instant::now() + timeout;
        loop {
            tap.poll(gpu);
            match server.receive::<Frame>() {
                Ok(frame) => return frame,
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(err) => panic!("preview pipe receive failed: {err}"),
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for local preview frame"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_local_preview_tier0_static_resume_and_dynamic_downgrade_to_tier1() {
        let _runtime = Runtime::new().expect("runtime");
        let gpu = Gpu::new().expect("default D3D11 GPU");
        let nonce = [0xAB_u8; 16];
        let path = format!(
            r"\\.\pipe\tungstn-present-preview-gpu-test-{}",
            uuid::Uuid::new_v4()
        );
        let listener = Listener::new(&path, true).expect("preview listener");
        let client = Connection::connect(&path, std::process::id()).expect("preview client");
        let server = listener
            .accept()
            .unwrap_or_else(|(_, err)| panic!("accept failed: {err}"));

        // Configure same-adapter preview enabled (no target_gpu_device -> default adapter 0 == gpu).
        server
            .send(&PreviewControl::Configure {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce,
                target_gpu_device: None,
                enabled: true,
            })
            .expect("send Configure");

        let mut tap = LocalPreviewTap::new(
            &gpu,
            WindowsLocalPreviewChannel::new(client, zeroize::Zeroizing::new(nonce)),
        );
        let control_handle = tap
            .control_wait_handle()
            .expect("active local preview tap exposes control wait handle");
        assert!(!control_handle.is_invalid());
        let src_size = VideoResolution::new(1920, 1080).expect("1080p");
        let bgra = gpu
            .texture(src_size, DXGI_FORMAT_B8G8R8A8_UNORM)
            .expect("BGRA8 input");
        let mut rtv = None;
        // SAFETY: owned BGRA8 render target texture cleared to solid teal.
        unsafe {
            gpu.device
                .CreateRenderTargetView(&bgra, None, Some(&mut rtv))
                .expect("create RTV");
            let rtv = rtv.expect("RTV");
            gpu.context
                .ClearRenderTargetView(&rtv, &[0.2, 0.6, 0.8, 1.0]);
        }

        // Poll Configure, submit 1 SDR frame -> expect Tier 0 1280x720 SharedBgra frame.
        tap.poll(&gpu);
        tap.submit_bgra(&gpu, &bgra, src_size, 100_000, true);
        let tier0_frame = wait_for_frame(&mut tap, &gpu, &server, Duration::from_secs(2));
        assert_eq!(tier0_frame.validate(&nonce), Ok(1280 * 720 * 4));
        assert_eq!(tier0_frame.width, 1280);
        assert_eq!(tier0_frame.height, 720);
        assert!(!tier0_frame.cpu_readback);
        let tex = tier0_frame
            .texture
            .as_ref()
            .expect("Tier 0 must send SharedTexture");
        assert_eq!(tex.dxgi_format, DXGI_BGRA8);
        assert_eq!(tex.source_format, DXGI_BGRA8);
        assert_eq!(tex.adapter_luid, gpu.luid);

        // Release frame 1 cleanly, disable, then re-enable -> expect static-screen resume frame!
        server
            .send(&PreviewControl::Release {
                release: Release {
                    version: PRESENTATION_PROTOCOL_VERSION,
                    nonce,
                    generation: tier0_frame.generation,
                    token: tier0_frame.token,
                    import_failed: false,
                    import_succeeded: true,
                    import_device: None,
                },
            })
            .expect("release tier0 frame");
        server
            .send(&PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce,
                enabled: false,
            })
            .expect("disable");
        tap.poll(&gpu);
        server
            .send(&PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce,
                enabled: true,
            })
            .expect("re-enable for static resume");
        let resumed_1 = wait_for_frame(&mut tap, &gpu, &server, Duration::from_secs(2));
        assert_eq!(resumed_1.width, 1280);
        assert_eq!(resumed_1.height, 720);
        assert!(resumed_1.texture.is_some());

        // Submit a 2nd simultaneous in-flight Tier 0 SharedBgra frame BEFORE releasing the 1st.
        tap.submit_bgra(&gpu, &bgra, src_size, 150_000, true);
        let resumed_2 = wait_for_frame(&mut tap, &gpu, &server, Duration::from_secs(2));
        assert_eq!(resumed_2.width, 1280);
        assert_eq!(resumed_2.height, 720);
        assert!(resumed_2.texture.is_some());

        // Report `import_failed: true` for BOTH simultaneous Tier 0 SharedBgra leases -> the 1st
        // must downgrade cleanly to Tier 1 and the 2nd must NOT disable Tier 1!
        for failed_frame in [&resumed_1, &resumed_2] {
            server
                .send(&PreviewControl::Release {
                    release: Release {
                        version: PRESENTATION_PROTOCOL_VERSION,
                        nonce,
                        generation: failed_frame.generation,
                        token: failed_frame.token,
                        import_failed: true,
                        import_succeeded: false,
                        import_device: None,
                    },
                })
                .expect("send import_failed release");
        }
        tap.poll(&gpu);

        // Submit next frame -> must produce Tier 1 960x540 CPU_I420 frame!
        tap.submit_bgra(&gpu, &bgra, src_size, 200_000, true);
        let tier1_frame = wait_for_frame(&mut tap, &gpu, &server, Duration::from_secs(2));
        assert_eq!(tier1_frame.validate(&nonce), Ok(i420_size(960, 540)));
        assert_eq!(tier1_frame.width, 960);
        assert_eq!(tier1_frame.height, 540);
        assert!(tier1_frame.texture.is_none());
        assert!(tier1_frame.cpu_readback);
        assert_eq!(tier1_frame.color.matrix, 1);
        assert_eq!(tier1_frame.color.full_range, Some(false));
        let i420_bytes = server
            .read_pixels(tier1_frame.mapping_handle, tier1_frame.size)
            .expect("read Tier 1 I420 pagefile mapping");
        assert_eq!(i420_bytes.len(), 777_600);
        assert!(i420_bytes.iter().any(|&b| b != 0));

        // Release Tier 1 frame, toggle off -> on, verify Tier 1 static-screen instant resume!
        server
            .send(&PreviewControl::Release {
                release: tier1_frame.release(),
            })
            .expect("release tier1 frame");
        server
            .send(&PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce,
                enabled: false,
            })
            .expect("disable tier1");
        tap.poll(&gpu);
        server
            .send(&PreviewControl::SetEnabled {
                version: PRESENTATION_PROTOCOL_VERSION,
                nonce,
                enabled: true,
            })
            .expect("re-enable tier1 static resume");
        let tier1_resumed = wait_for_frame(&mut tap, &gpu, &server, Duration::from_secs(2));
        assert_eq!(tier1_resumed.width, 960);
        assert_eq!(tier1_resumed.height, 540);
        assert!(tier1_resumed.texture.is_none());
        let resumed_bytes = server
            .read_pixels(tier1_resumed.mapping_handle, tier1_resumed.size)
            .expect("read resumed Tier 1 I420 mapping");
        assert_eq!(resumed_bytes, i420_bytes);

        let channel = tap.into_channel();
        assert!(channel.is_some());
    }
}

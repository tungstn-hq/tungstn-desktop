//! Single-thread Linux NVIDIA NVENC encoder session combining CUDA, Vulkan compute, and `tungstn-nvenc`.
//!
//! Because `tungstn_nvenc::NvencSession` is `!Send` (carrying `cros_codecs` AV1 parser state),
//! [`LinuxNvencEncoderSession`] is opened and owned directly on the dedicated `tungstn-nvenc-encode`
//! thread with the CUDA primary context pushed around every driver operation.
//!
//! Features:
//! - 4-slot 256-byte-pitched NV12 VRAM ring (`VulkanRgbToNv12Bridge` preferred, with automatic
//!   pure-Rust BT.709 + pinned `cuMemHostAlloc` fallback when `libvulkan.so.1` is absent).
//! - Pinned `retained_slot` holding the most recently encoded NV12 frame in VRAM for < 2 ms
//!   static-desktop PLI keyframe recovery with zero GPU conversion or SHM upload.
//! - `nvEncSetIOCudaStreams` bound to a dedicated non-blocking `CUstream` so CUDA waits on
//!   Vulkan's per-slot binary `OPAQUE_FD` semaphore completely on the GPU timeline.
//! - Quarantine drop (`mark_poisoned`) on `DeviceLost` or `Timeout` so worker teardown never hangs.

use std::{
    path::Path,
    time::{Duration, Instant},
};

use thiserror::Error;
use tracing::{debug, info, warn};
use tungstn_media::{EncodedAccessUnit, VideoCodec, VideoResolution};
use tungstn_nvenc::{
    NvencBufferFormat, NvencDeviceHandle, NvencError, NvencLibrary, NvencResourceId, NvencSession,
    NvencSessionConfig,
};

use crate::{DmaBufFrame, RawPixelFormat};

use super::{
    cuda::{
        CudaContext, CudaError, CudaLibrary, CudaPinnedHostBuffer, CudaPitchedNv12Buffer,
        CudaStream, convert_packed_rgb_to_nv12_bt709,
    },
    vulkan_bridge::{
        NV12_RING_SLOTS, VulkanBridgeError, VulkanCudaInteropRing, VulkanRgbToNv12Bridge,
    },
};

const LOCK_TIMEOUT: Duration = Duration::from_secs(2);

/// Configuration for opening a [`LinuxNvencEncoderSession`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LinuxNvencEncoderConfig {
    pub codec: VideoCodec,
    pub cuda_ordinal: i32,
    pub resolution: VideoResolution,
    pub initial_bitrate_bps: u64,
    pub initial_fps_millihertz: u32,
}

impl LinuxNvencEncoderConfig {
    /// Construct and validate a Linux NVENC encoder configuration.
    pub fn new(
        codec: VideoCodec,
        cuda_ordinal: i32,
        resolution: VideoResolution,
        initial_bitrate_bps: u64,
        initial_fps_millihertz: u32,
    ) -> Result<Self, LinuxNvencEncoderError> {
        if !matches!(codec, VideoCodec::H264 | VideoCodec::Av1) {
            return Err(LinuxNvencEncoderError::InvalidConfig(format!(
                "unsupported NVENC codec {codec:?}"
            )));
        }
        if cuda_ordinal < 0 {
            return Err(LinuxNvencEncoderError::InvalidConfig(format!(
                "invalid CUDA ordinal {cuda_ordinal}"
            )));
        }
        if resolution.width() < 2
            || resolution.height() < 2
            || !resolution.width().is_multiple_of(2)
            || !resolution.height().is_multiple_of(2)
        {
            return Err(LinuxNvencEncoderError::InvalidConfig(format!(
                "NVENC resolution {}x{} must be even and at least 2x2",
                resolution.width(),
                resolution.height()
            )));
        }
        if initial_bitrate_bps == 0 {
            return Err(LinuxNvencEncoderError::InvalidConfig(
                "initial bitrate must be non-zero".to_owned(),
            ));
        }
        if !(1_000..=240_000).contains(&initial_fps_millihertz) {
            return Err(LinuxNvencEncoderError::InvalidConfig(format!(
                "initial fps_millihertz {initial_fps_millihertz} outside 1000..=240000"
            )));
        }
        Ok(Self {
            codec,
            cuda_ordinal,
            resolution,
            initial_bitrate_bps,
            initial_fps_millihertz,
        })
    }
}

/// Active RGB -> NV12 ingress backend used by [`LinuxNvencEncoderSession`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinuxNvencInputPath {
    /// UUID-matched Vulkan 1.2 compute (`RGB_TO_NV12_SPV`) exporting a 4-slot NV12 ring via `OPAQUE_FD`.
    VulkanCompute,
    /// Pure-Rust BT.709 RGB -> NV12 + pinned `cuMemHostAlloc` + `cuMemcpy2DAsync` (when Vulkan is absent).
    CudaPinnedCpuFallback,
}

/// Typed errors returned by [`LinuxNvencEncoderSession`].
#[derive(Debug, Error)]
pub enum LinuxNvencEncoderError {
    #[error("invalid Linux NVENC configuration: {0}")]
    InvalidConfig(String),
    #[error("DMA-BUF import rejected by NVIDIA Vulkan device: {0}")]
    DmaBufImportRejected(String),
    #[error("no retained NV12 frame is available for static keyframe re-encoding")]
    NoRetainedFrame,
    #[error("NVENC session is poisoned after an unrecoverable GPU fault")]
    Poisoned,
    #[error(transparent)]
    Nvenc(#[from] NvencError),
    #[error("CUDA error: {detail}")]
    Cuda {
        detail: String,
        device_lost: bool,
        out_of_memory: bool,
    },
    #[error("Vulkan compute bridge error: {detail}")]
    Vulkan {
        detail: String,
        device_lost_or_timeout: bool,
    },
}

impl From<CudaError> for LinuxNvencEncoderError {
    fn from(error: CudaError) -> Self {
        Self::Cuda {
            device_lost: error.is_device_lost(),
            out_of_memory: error.is_out_of_memory(),
            detail: error.to_string(),
        }
    }
}

impl From<VulkanBridgeError> for LinuxNvencEncoderError {
    fn from(error: VulkanBridgeError) -> Self {
        if error.is_dma_buf_import_rejected() {
            return Self::DmaBufImportRejected(error.to_string());
        }
        Self::Vulkan {
            device_lost_or_timeout: error.is_device_lost_or_timeout(),
            detail: error.to_string(),
        }
    }
}

impl LinuxNvencEncoderError {
    /// Returns `true` when this error is a cross-GPU/layout DMA-BUF rejection that should trigger
    /// one-shot PipeWire shared-memory renegotiation rather than terminating capture.
    pub const fn is_dma_buf_import_rejected(&self) -> bool {
        matches!(self, Self::DmaBufImportRejected(_))
    }

    /// Returns `true` when this startup error should trigger automatic fallback to VA-API.
    pub const fn is_vaapi_fallback_eligible(&self) -> bool {
        matches!(
            self,
            Self::Nvenc(
                NvencError::SessionLimitOrOom { .. }
                    | NvencError::DeviceLost { .. }
                    | NvencError::InvalidApiVersion { .. }
            ) | Self::Cuda {
                out_of_memory: true,
                ..
            } | Self::Cuda {
                device_lost: true,
                ..
            }
        )
    }

    /// Returns `true` when this runtime error indicates a hung or lost GPU requiring quarantine drop.
    pub const fn is_fatal_gpu_fault(&self) -> bool {
        match self {
            Self::Nvenc(err) => {
                err.is_device_or_session_fatal() || matches!(err, NvencError::Timeout)
            }
            Self::Cuda { device_lost, .. } => *device_lost,
            Self::Vulkan {
                device_lost_or_timeout,
                ..
            } => *device_lost_or_timeout,
            Self::Poisoned => true,
            _ => false,
        }
    }
}

struct VulkanRingBackend {
    // Field drop order is critical: CUDA external memory/semaphore handles MUST drop before the
    // Vulkan bridge destroys the underlying exported VkDeviceMemory and VkSemaphore handles.
    interop: VulkanCudaInteropRing,
    bridge: Option<VulkanRgbToNv12Bridge>,
    resources: [NvencResourceId; NV12_RING_SLOTS],
}

struct CudaFallbackRingBackend {
    nv12_slots: Vec<CudaPitchedNv12Buffer>,
    resources: [NvencResourceId; NV12_RING_SLOTS],
    pinned_staging: CudaPinnedHostBuffer,
    host_pitch: usize,
    host_rows: usize,
}

enum NvencInputBackend {
    Vulkan(Box<VulkanRingBackend>),
    CudaPinned(CudaFallbackRingBackend),
}

impl NvencInputBackend {
    fn resource_ids(&self) -> [NvencResourceId; NV12_RING_SLOTS] {
        match self {
            Self::Vulkan(vk) => vk.resources,
            Self::CudaPinned(cuda) => cuda.resources,
        }
    }

    fn slot_device_ptr_and_pitch(&self, slot_index: usize) -> (u64, u32) {
        match self {
            Self::Vulkan(vk) => (vk.interop.slot_device_ptr(slot_index), vk.interop.pitch()),
            Self::CudaPinned(cuda) => (
                cuda.nv12_slots[slot_index].device_ptr(),
                cuda.nv12_slots[slot_index].pitch(),
            ),
        }
    }

    fn mark_poisoned(&mut self) {
        match self {
            Self::Vulkan(vk) => {
                vk.interop.mark_poisoned();
                if let Some(bridge) = vk.bridge.as_mut() {
                    bridge.mark_poisoned();
                }
            }
            Self::CudaPinned(cuda) => {
                for slot in &mut cuda.nv12_slots {
                    slot.mark_poisoned();
                }
                cuda.pinned_staging.mark_poisoned();
            }
        }
    }
}

/// Encoded output and per-stage timing breakdown from Stage 2 of the pipelined Vulkan -> NVENC path.
pub(crate) struct PipelinedEncodeOutput {
    pub(crate) au: EncodedAccessUnit,
    pub(crate) released_slot: Option<usize>,
    pub(crate) vk_wait: Duration,
    pub(crate) vk_completed_at: Instant,
    pub(crate) nvenc_time: Duration,
}

/// Owned, single-thread Linux NVENC encoding session with a 4-slot NV12 VRAM ring.
pub struct LinuxNvencEncoderSession {
    config: LinuxNvencEncoderConfig,
    driver_api_version: (u32, u32),
    // Stored in `Option` so `Drop` can push `cuda_ctx` first and release resources in strict
    // dependency order: NVENC -> Vulkan/CUDA ring buffers -> CUDA stream -> CUDA primary context.
    nvenc: Option<NvencSession>,
    input_backend: Option<NvencInputBackend>,
    nv12_upload_staging: Option<CudaPinnedHostBuffer>,
    cuda_stream: Option<CudaStream>,
    cuda_ctx: CudaContext,
    next_write_slot: usize,
    retained_slot: Option<usize>,
    poisoned: bool,
}

impl LinuxNvencEncoderSession {
    /// Open a live Linux NVENC session on `config.cuda_ordinal` with a 4-slot NV12 VRAM ring.
    pub fn open(config: LinuxNvencEncoderConfig) -> Result<Self, LinuxNvencEncoderError> {
        let lib = NvencLibrary::load()?;
        let driver_api_version = lib.driver_max_api_version();
        let cuda = CudaLibrary::load()?;
        let cuda_ctx = cuda.retain_primary_context(config.cuda_ordinal)?;
        let cuda_stream = cuda_ctx.create_non_blocking_stream()?;

        let width = config.resolution.width();
        let height = config.resolution.height();

        let (nvenc, input_backend) = {
            let _guard = cuda_ctx.push_current()?;
            let mut nvenc = NvencSession::open(
                lib,
                NvencDeviceHandle::Cuda(cuda_ctx.raw_ptr()),
                NvencSessionConfig {
                    codec: config.codec,
                    resolution: config.resolution,
                    initial_bitrate_bps: config.initial_bitrate_bps,
                    initial_fps_millihertz: config.initial_fps_millihertz,
                    enable_async_events: false,
                    buffer_format: NvencBufferFormat::Nv12,
                },
            )?;
            nvenc.set_iocuda_streams(cuda_stream.raw_ptr(), cuda_stream.raw_ptr())?;

            // Prefer UUID-matched Vulkan 1.2 compute bridge; fall back gracefully to pure-Rust BT.709
            // + pinned CUDA host upload when `libvulkan.so.1` or Vulkan interop is unavailable.
            let input_backend = match VulkanRgbToNv12Bridge::new(&cuda_ctx, width, height) {
                Ok((bridge, interop)) => {
                    let mut registered = Vec::with_capacity(NV12_RING_SLOTS);
                    for slot_idx in 0..NV12_RING_SLOTS {
                        match nvenc.register_cuda_nv12(
                            interop.slot_device_ptr(slot_idx),
                            width,
                            height,
                            interop.pitch(),
                        ) {
                            Ok(id) => registered.push(id),
                            Err(err) => {
                                for id in registered {
                                    let _ = nvenc.unregister_resource(id);
                                }
                                return Err(err.into());
                            }
                        }
                    }
                    let resources: [NvencResourceId; NV12_RING_SLOTS] =
                        registered.try_into().map_err(|_| {
                            LinuxNvencEncoderError::InvalidConfig(
                                "NV12 ring slot count mismatch".to_owned(),
                            )
                        })?;
                    info!(
                        device = cuda_ctx.device_info().name,
                        vulkan_device = bridge.device_name(),
                        render_node = ?bridge.render_node(),
                        codec = ?config.codec,
                        width,
                        height,
                        pitch = interop.pitch(),
                        "opened Linux NVENC session with Vulkan 1.2 compute 4-slot NV12 ring"
                    );
                    NvencInputBackend::Vulkan(Box::new(VulkanRingBackend {
                        interop,
                        bridge: Some(bridge),
                        resources,
                    }))
                }
                Err(vk_err) => {
                    warn!(
                        device = cuda_ctx.device_info().name,
                        error = %vk_err,
                        "Vulkan compute bridge unavailable; using pinned CUDA NV12 fallback ring"
                    );
                    let mut nv12_slots = Vec::with_capacity(NV12_RING_SLOTS);
                    let mut registered = Vec::with_capacity(NV12_RING_SLOTS);
                    for _ in 0..NV12_RING_SLOTS {
                        let buf = cuda_ctx.allocate_pitched_nv12(width, height)?;
                        match nvenc.register_cuda_nv12(buf.device_ptr(), width, height, buf.pitch())
                        {
                            Ok(id) => {
                                nv12_slots.push(buf);
                                registered.push(id);
                            }
                            Err(err) => {
                                for id in registered {
                                    let _ = nvenc.unregister_resource(id);
                                }
                                return Err(err.into());
                            }
                        }
                    }
                    let host_pitch = width as usize;
                    let host_rows = (height as usize) * 3 / 2;
                    let pinned_staging = cuda_ctx.allocate_pinned_host(host_pitch * host_rows)?;
                    let resources: [NvencResourceId; NV12_RING_SLOTS] =
                        registered.try_into().map_err(|_| {
                            LinuxNvencEncoderError::InvalidConfig(
                                "CUDA NV12 ring slot count mismatch".to_owned(),
                            )
                        })?;
                    NvencInputBackend::CudaPinned(CudaFallbackRingBackend {
                        nv12_slots,
                        resources,
                        pinned_staging,
                        host_pitch,
                        host_rows,
                    })
                }
            };
            (nvenc, input_backend)
        };

        Ok(Self {
            config,
            driver_api_version,
            nvenc: Some(nvenc),
            input_backend: Some(input_backend),
            nv12_upload_staging: None,
            cuda_stream: Some(cuda_stream),
            cuda_ctx,
            next_write_slot: 0,
            retained_slot: None,
            poisoned: false,
        })
    }

    /// Lightweight startup preflight verifying that `libnvidia-encode.so.1`, `libcuda.so.1`, and
    /// a real NVENC session slot can be opened on `cuda_ordinal` without hitting
    /// `SessionLimitOrOom`, `DeviceLost`, or `InvalidApiVersion`.
    pub fn preflight_session_available(
        codec: VideoCodec,
        cuda_ordinal: i32,
    ) -> Result<(), LinuxNvencEncoderError> {
        let lib = NvencLibrary::load()?;
        let cuda = CudaLibrary::load()?;
        let cuda_ctx = cuda.retain_primary_context(cuda_ordinal)?;
        let _guard = cuda_ctx.push_current()?;
        let resolution = VideoResolution::new(640, 360).map_err(|error| {
            LinuxNvencEncoderError::InvalidConfig(format!("invalid preflight resolution: {error}"))
        })?;
        let session = NvencSession::open(
            lib,
            NvencDeviceHandle::Cuda(cuda_ctx.raw_ptr()),
            NvencSessionConfig {
                codec,
                resolution,
                initial_bitrate_bps: 2_000_000,
                initial_fps_millihertz: 60_000,
                enable_async_events: false,
                buffer_format: NvencBufferFormat::Nv12,
            },
        )?;
        drop(session);
        Ok(())
    }

    /// Initial configuration for this session.
    pub const fn config(&self) -> LinuxNvencEncoderConfig {
        self.config
    }

    /// Active NVIDIA GPU device name.
    pub fn device_name(&self) -> &str {
        &self.cuda_ctx.device_info().name
    }

    /// Optional DRM render node reported by the UUID-matched Vulkan device.
    pub fn render_node(&self) -> Option<&Path> {
        match self.input_backend.as_ref() {
            Some(NvencInputBackend::Vulkan(vk)) => vk
                .bridge
                .as_ref()
                .and_then(VulkanRgbToNv12Bridge::render_node),
            _ => None,
        }
    }

    /// Maximum NVENC API `(major, minor)` supported by the installed NVIDIA driver.
    pub const fn driver_api_version(&self) -> (u32, u32) {
        self.driver_api_version
    }

    /// Active RGB -> NV12 conversion path.
    pub const fn active_input_path(&self) -> LinuxNvencInputPath {
        match self.input_backend.as_ref() {
            Some(NvencInputBackend::Vulkan(_)) => LinuxNvencInputPath::VulkanCompute,
            _ => LinuxNvencInputPath::CudaPinnedCpuFallback,
        }
    }

    /// Returns `true` if a retained NV12 frame is resident in VRAM for < 2 ms PLI recovery.
    pub const fn has_retained_frame(&self) -> bool {
        self.retained_slot.is_some()
    }

    /// Detach the pure-Vulkan Stage 1 converter so a dedicated `tungstn-nvenc-prep` thread can
    /// overlap DMA-BUF staging + RGB->NV12 compute with Stage 2 NVENC encoding. Call
    /// [`Self::restore_vulkan_bridge`] before dropping the session to preserve teardown ordering.
    pub(crate) fn take_vulkan_bridge(&mut self) -> Option<VulkanRgbToNv12Bridge> {
        match self.input_backend.as_mut() {
            Some(NvencInputBackend::Vulkan(vk)) => vk.bridge.take(),
            _ => None,
        }
    }

    /// Restore a previously detached [`VulkanRgbToNv12Bridge`] prior to session teardown.
    pub(crate) fn restore_vulkan_bridge(&mut self, bridge: VulkanRgbToNv12Bridge) {
        if let Some(NvencInputBackend::Vulkan(vk)) = self.input_backend.as_mut() {
            vk.bridge = Some(bridge);
        }
    }

    /// Stage 2 of pipelined encoding: wait on `slot_idx`'s Vulkan `OPAQUE_FD` binary semaphore on
    /// `cuda_stream`, encode `slot_idx` via NVENC, pin `slot_idx` as `retained_slot`, and return
    /// both the encoded access unit, any previously retained slot index now free for Stage 1, and
    /// separate Vulkan-wait vs pure-NVENC stage timings.
    pub(crate) fn encode_prepared_vulkan_slot_pipelined(
        &mut self,
        slot_idx: usize,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<PipelinedEncodeOutput, LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let prev_retained = self.retained_slot;
        let vk_wait_t0 = Instant::now();
        let (resource_id, sem_result) = {
            let _guard = self.cuda_ctx.push_current()?;
            let stream = self
                .cuda_stream
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            let backend = self
                .input_backend
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            match backend {
                NvencInputBackend::Vulkan(vk) => (
                    vk.resources[slot_idx],
                    stream
                        .wait_external_semaphore(
                            &self.cuda_ctx,
                            vk.interop.slot_cuda_semaphore(slot_idx),
                        )
                        .and_then(|()| stream.synchronize(&self.cuda_ctx)),
                ),
                NvencInputBackend::CudaPinned(_) => {
                    return Err(LinuxNvencEncoderError::InvalidConfig(
                        "encode_prepared_vulkan_slot_pipelined requires Vulkan compute backend"
                            .to_owned(),
                    ));
                }
            }
        };
        if let Err(err) = sem_result {
            let wrapped = LinuxNvencEncoderError::from(err);
            if wrapped.is_fatal_gpu_fault() {
                self.mark_poisoned();
            }
            return Err(wrapped);
        }
        let vk_completed_at = Instant::now();
        let vk_wait = vk_completed_at.duration_since(vk_wait_t0);
        let au = self.submit_and_lock_slot(slot_idx, resource_id, timestamp_us, force_keyframe)?;
        let nvenc_time = vk_completed_at.elapsed();
        let released_slot = prev_retained.filter(|&prev| prev != slot_idx);
        Ok(PipelinedEncodeOutput {
            au,
            released_slot,
            vk_wait,
            vk_completed_at,
            nvenc_time,
        })
    }

    /// Dynamically update target bitrate and framerate without forcing an IDR keyframe.
    pub fn reconfigure_rate(
        &mut self,
        bitrate_bps: u64,
        fps_millihertz: u32,
    ) -> Result<(), LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let res = {
            let _guard = self.cuda_ctx.push_current()?;
            let nvenc = self
                .nvenc
                .as_mut()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            nvenc.reconfigure_rate(bitrate_bps, fps_millihertz)
        };
        if let Err(err) = res {
            let wrapped = LinuxNvencEncoderError::Nvenc(err);
            if wrapped.is_fatal_gpu_fault() {
                self.mark_poisoned();
            }
            return Err(wrapped);
        }
        Ok(())
    }

    /// Stage 1 of DMA-BUF encoding: import `frame` into Vulkan, synchronize ingress/egress fences
    /// (`DMA_BUF_IOCTL_{EXPORT,IMPORT}_SYNC_FILE`), dispatch `RGB_TO_NV12_SPV` into the next free
    /// VRAM ring slot, and return that slot index so the caller can drop `CapturedFrameLease`
    /// immediately before calling [`Self::encode_prepared_vulkan_slot`].
    ///
    /// Returns [`LinuxNvencEncoderError::DmaBufImportRejected`] on incompatible cross-GPU DMA-BUF
    /// handles without poisoning the session.
    pub(crate) fn prepare_dma_buf_slot(
        &mut self,
        frame: &DmaBufFrame,
        format: RawPixelFormat,
    ) -> Result<usize, LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let slot_idx = self.select_write_slot();
        let backend = self
            .input_backend
            .as_mut()
            .ok_or(LinuxNvencEncoderError::Poisoned)?;
        match backend {
            NvencInputBackend::Vulkan(vk) => {
                let bridge = vk.bridge.as_mut().ok_or_else(|| {
                    LinuxNvencEncoderError::InvalidConfig(
                        "Vulkan compute bridge is detached for pipelined capture".to_owned(),
                    )
                })?;
                if let Err(err) = bridge.convert_dma_buf(slot_idx, frame, format) {
                    let wrapped = LinuxNvencEncoderError::from(err);
                    if wrapped.is_fatal_gpu_fault() {
                        self.mark_poisoned();
                    }
                    return Err(wrapped);
                }
                Ok(slot_idx)
            }
            NvencInputBackend::CudaPinned(_) => Err(LinuxNvencEncoderError::DmaBufImportRejected(
                "Vulkan compute bridge is unavailable for DMA-BUF import".to_owned(),
            )),
        }
    }

    /// Stage 2 of DMA-BUF encoding: wait on `slot_idx`'s Vulkan `OPAQUE_FD` binary semaphore on
    /// `cuda_stream` and encode `slot_idx` via NVENC.
    pub(crate) fn encode_prepared_vulkan_slot(
        &mut self,
        slot_idx: usize,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<EncodedAccessUnit, LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let (resource_id, sem_result) = {
            let _guard = self.cuda_ctx.push_current()?;
            let stream = self
                .cuda_stream
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            let backend = self
                .input_backend
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            match backend {
                NvencInputBackend::Vulkan(vk) => (
                    vk.resources[slot_idx],
                    stream.wait_external_semaphore(
                        &self.cuda_ctx,
                        vk.interop.slot_cuda_semaphore(slot_idx),
                    ),
                ),
                NvencInputBackend::CudaPinned(_) => {
                    return Err(LinuxNvencEncoderError::InvalidConfig(
                        "encode_prepared_vulkan_slot requires Vulkan compute backend".to_owned(),
                    ));
                }
            }
        };
        if let Err(err) = sem_result {
            let wrapped = LinuxNvencEncoderError::from(err);
            if wrapped.is_fatal_gpu_fault() {
                self.mark_poisoned();
            }
            return Err(wrapped);
        }
        self.submit_and_lock_slot(slot_idx, resource_id, timestamp_us, force_keyframe)
    }

    /// Convert and encode a PipeWire DMA-BUF frame in a single call.
    pub fn encode_dma_buf(
        &mut self,
        frame: &DmaBufFrame,
        format: RawPixelFormat,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<EncodedAccessUnit, LinuxNvencEncoderError> {
        let slot_idx = self.prepare_dma_buf_slot(frame, format)?;
        self.encode_prepared_vulkan_slot(slot_idx, timestamp_us, force_keyframe)
    }

    /// Run the production Vulkan DMA-BUF -> `RGB_TO_NV12_SPV` compute pass and read back the
    /// resulting tightly packed NV12 bytes from CUDA VRAM for BT.709 color-accuracy qualification.
    pub fn convert_dma_buf_and_readback_nv12(
        &mut self,
        frame: &DmaBufFrame,
        format: RawPixelFormat,
    ) -> Result<Vec<u8>, LinuxNvencEncoderError> {
        let slot_idx = self.prepare_dma_buf_slot(frame, format)?;
        let _guard = self.cuda_ctx.push_current()?;
        let stream = self
            .cuda_stream
            .as_ref()
            .ok_or(LinuxNvencEncoderError::Poisoned)?;
        let backend = self
            .input_backend
            .as_ref()
            .ok_or(LinuxNvencEncoderError::Poisoned)?;
        let NvencInputBackend::Vulkan(vk) = backend else {
            return Err(LinuxNvencEncoderError::DmaBufImportRejected(
                "Vulkan compute bridge unavailable".to_owned(),
            ));
        };
        stream.wait_external_semaphore(&self.cuda_ctx, vk.interop.slot_cuda_semaphore(slot_idx))?;
        stream.synchronize(&self.cuda_ctx)?;
        let dev_ptr = vk.interop.slot_device_ptr(slot_idx);
        let pitch = vk.interop.pitch() as usize;
        let width = self.config.resolution.width();
        let height = self.config.resolution.height();
        Ok(self
            .cuda_ctx
            .download_nv12_sync(dev_ptr, pitch, width, height)?)
    }

    /// Convert and encode a packed RGB/BGRA shared-memory frame through Vulkan `HOST_VISIBLE`
    /// staging (or pinned CUDA fallback when Vulkan is absent).
    #[allow(
        clippy::too_many_arguments,
        reason = "explicit SHM frame geometry, stride, pixel format, and timing avoid wrapper allocations"
    )]
    pub fn encode_packed_rgb_shm(
        &mut self,
        src: &[u8],
        src_width: u32,
        src_height: u32,
        src_stride: usize,
        format: RawPixelFormat,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<EncodedAccessUnit, LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let slot_idx = self.select_write_slot();
        let width = self.config.resolution.width();
        let height = self.config.resolution.height();

        let prep_result: Result<NvencResourceId, LinuxNvencEncoderError> = (|| {
            let _guard = self.cuda_ctx.push_current()?;
            let stream = self
                .cuda_stream
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            let backend = self
                .input_backend
                .as_mut()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;

            match backend {
                NvencInputBackend::Vulkan(vk) => {
                    let bridge = vk.bridge.as_mut().ok_or_else(|| {
                        LinuxNvencEncoderError::InvalidConfig(
                            "Vulkan compute bridge is detached for pipelined capture".to_owned(),
                        )
                    })?;
                    bridge.convert_shm(slot_idx, src, src_width, src_height, src_stride, format)?;
                    stream.wait_external_semaphore(
                        &self.cuda_ctx,
                        vk.interop.slot_cuda_semaphore(slot_idx),
                    )?;
                    Ok(vk.resources[slot_idx])
                }
                NvencInputBackend::CudaPinned(cuda) => {
                    convert_packed_rgb_to_nv12_bt709(
                        src,
                        src_width,
                        src_height,
                        src_stride,
                        format,
                        cuda.pinned_staging.as_mut_slice(),
                        width,
                        height,
                        cuda.host_pitch,
                    )?;
                    let dst = &cuda.nv12_slots[slot_idx];
                    stream.copy_host_to_device_2d_async(
                        &self.cuda_ctx,
                        &cuda.pinned_staging,
                        cuda.host_pitch,
                        dst.device_ptr(),
                        dst.pitch() as usize,
                        width as usize,
                        cuda.host_rows,
                    )?;
                    Ok(cuda.resources[slot_idx])
                }
            }
        })();

        let resource_id = match prep_result {
            Ok(id) => id,
            Err(err) => {
                if err.is_fatal_gpu_fault() {
                    self.mark_poisoned();
                }
                return Err(err);
            }
        };

        self.submit_and_lock_slot(slot_idx, resource_id, timestamp_us, force_keyframe)
    }

    /// Upload a tightly-pitched host NV12 frame into VRAM via pinned CUDA DMA and encode directly.
    ///
    /// Used by hardware VBV/CBR qualification stress tests at 1440p60 and 4K60.
    pub fn encode_nv12_host(
        &mut self,
        nv12_src: &[u8],
        src_pitch: usize,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<EncodedAccessUnit, LinuxNvencEncoderError> {
        let (au, _) =
            self.encode_nv12_host_inner(nv12_src, src_pitch, timestamp_us, force_keyframe, false)?;
        Ok(au)
    }

    /// Upload a host NV12 frame into VRAM, wait for the HtoD DMA transfer to complete, and return
    /// both the encoded access unit and the pure VRAM-resident NVENC encode duration (excluding
    /// host `memcpy` and PCIe upload overhead so latency reflects production zero-copy VRAM input).
    pub fn encode_nv12_host_timed(
        &mut self,
        nv12_src: &[u8],
        src_pitch: usize,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<(EncodedAccessUnit, Duration), LinuxNvencEncoderError> {
        self.encode_nv12_host_inner(nv12_src, src_pitch, timestamp_us, force_keyframe, true)
    }

    fn encode_nv12_host_inner(
        &mut self,
        nv12_src: &[u8],
        src_pitch: usize,
        timestamp_us: u64,
        force_keyframe: bool,
        sync_before_encode: bool,
    ) -> Result<(EncodedAccessUnit, Duration), LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let width = self.config.resolution.width() as usize;
        let total_rows = (self.config.resolution.height() as usize) * 3 / 2;
        if src_pitch < width || nv12_src.len() < src_pitch * total_rows {
            return Err(LinuxNvencEncoderError::InvalidConfig(
                "host NV12 buffer is smaller than pitch * height * 3 / 2".to_owned(),
            ));
        }

        let slot_idx = self.select_write_slot();
        let required_bytes = width * total_rows;
        if self
            .nv12_upload_staging
            .as_ref()
            .is_none_or(|buf| buf.len() < required_bytes)
        {
            self.nv12_upload_staging = Some(self.cuda_ctx.allocate_pinned_host(required_bytes)?);
        }
        let staging = self
            .nv12_upload_staging
            .as_mut()
            .ok_or(LinuxNvencEncoderError::Poisoned)?;
        let dst_host = staging.as_mut_slice();
        if src_pitch == width {
            dst_host[..required_bytes].copy_from_slice(&nv12_src[..required_bytes]);
        } else {
            for row in 0..total_rows {
                let s = row * src_pitch;
                let d = row * width;
                dst_host[d..d + width].copy_from_slice(&nv12_src[s..s + width]);
            }
        }

        let resource_id = {
            let _guard = self.cuda_ctx.push_current()?;
            let stream = self
                .cuda_stream
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            let backend = self
                .input_backend
                .as_ref()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            let (dev_ptr, dev_pitch) = backend.slot_device_ptr_and_pitch(slot_idx);
            let resource_id = backend.resource_ids()[slot_idx];

            stream.copy_host_to_device_2d_async(
                &self.cuda_ctx,
                staging,
                width,
                dev_ptr,
                dev_pitch as usize,
                width,
                total_rows,
            )?;
            if sync_before_encode {
                stream.synchronize(&self.cuda_ctx)?;
            }
            resource_id
        };
        let encode_t0 = std::time::Instant::now();
        let au = self.submit_and_lock_slot(slot_idx, resource_id, timestamp_us, force_keyframe)?;
        Ok((au, encode_t0.elapsed()))
    }

    /// Re-encode the pinned `retained_slot` NV12 VRAM surface as an immediate IDR keyframe
    /// (< 2 ms static-screen PLI recovery, zero conversion or SHM upload).
    pub fn reencode_retained_keyframe(
        &mut self,
        timestamp_us: u64,
    ) -> Result<EncodedAccessUnit, LinuxNvencEncoderError> {
        self.ensure_healthy()?;
        let slot_idx = self
            .retained_slot
            .ok_or(LinuxNvencEncoderError::NoRetainedFrame)?;
        let backend = self
            .input_backend
            .as_ref()
            .ok_or(LinuxNvencEncoderError::Poisoned)?;
        let resource_id = backend.resource_ids()[slot_idx];
        debug!(
            slot_idx,
            timestamp_us, "re-encoding retained NV12 VRAM slot for PLI keyframe"
        );
        self.submit_and_lock_slot(slot_idx, resource_id, timestamp_us, true)
    }

    /// Quarantine all NVENC, Vulkan, and CUDA handles so `Drop` skips driver teardown calls that
    /// could hang after a GPU reset or timeout.
    pub fn mark_poisoned(&mut self) {
        self.poisoned = true;
        if let Some(nvenc) = self.nvenc.as_mut() {
            nvenc.mark_poisoned();
        }
        if let Some(backend) = self.input_backend.as_mut() {
            backend.mark_poisoned();
        }
        if let Some(staging) = self.nv12_upload_staging.as_mut() {
            staging.mark_poisoned();
        }
        if let Some(stream) = self.cuda_stream.as_mut() {
            stream.mark_poisoned();
        }
        self.cuda_ctx.mark_poisoned();
    }

    fn ensure_healthy(&self) -> Result<(), LinuxNvencEncoderError> {
        if self.poisoned {
            return Err(LinuxNvencEncoderError::Poisoned);
        }
        Ok(())
    }

    fn select_write_slot(&mut self) -> usize {
        for _ in 0..NV12_RING_SLOTS {
            let candidate = self.next_write_slot;
            self.next_write_slot = (self.next_write_slot + 1) % NV12_RING_SLOTS;
            if self.retained_slot != Some(candidate) {
                return candidate;
            }
        }
        0
    }

    fn submit_and_lock_slot(
        &mut self,
        slot_idx: usize,
        resource_id: NvencResourceId,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<EncodedAccessUnit, LinuxNvencEncoderError> {
        let outcome = {
            let _guard = self.cuda_ctx.push_current()?;
            let nvenc = self
                .nvenc
                .as_mut()
                .ok_or(LinuxNvencEncoderError::Poisoned)?;
            nvenc
                .submit_frame(resource_id, timestamp_us, force_keyframe, slot_idx)
                .and_then(|token| nvenc.wait_and_lock(token, LOCK_TIMEOUT))
        };
        match outcome {
            Ok(au) => {
                self.retained_slot = Some(slot_idx);
                Ok(au)
            }
            Err(err) => {
                let wrapped = LinuxNvencEncoderError::Nvenc(err);
                if wrapped.is_fatal_gpu_fault() {
                    self.mark_poisoned();
                }
                Err(wrapped)
            }
        }
    }
}

impl Drop for LinuxNvencEncoderSession {
    fn drop(&mut self) {
        if self.poisoned {
            self.mark_poisoned();
            return;
        }
        // Push CUDA context before releasing NVENC, CUDA external interop handles, and stream.
        let _guard = self.cuda_ctx.push_current().ok();
        if let Some(stream) = self.cuda_stream.as_ref() {
            let _ = stream.synchronize(&self.cuda_ctx);
        }
        if let (Some(nvenc), Some(backend)) = (self.nvenc.as_mut(), self.input_backend.as_ref()) {
            for id in backend.resource_ids() {
                let _ = nvenc.unregister_resource(id);
            }
        }
        drop(self.nvenc.take());
        drop(self.input_backend.take());
        drop(self.nv12_upload_staging.take());
        drop(self.cuda_stream.take());
        // `_guard` pops before `self.cuda_ctx` drops cleanly.
    }
}

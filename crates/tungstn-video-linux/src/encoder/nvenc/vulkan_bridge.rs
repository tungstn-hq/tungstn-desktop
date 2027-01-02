//! Dynamic Vulkan 1.2 compute bridge for Linux NVENC zero-copy DMA-BUF and SHM -> NV12 conversion.
//!
//! `libvulkan.so.1` is loaded dynamically via `dlopen(..., RTLD_LAZY | RTLD_LOCAL)` and cached
//! for process lifetime so `tungstn-video-worker` carries zero `DT_NEEDED` dependency on
//! `libvulkan.so.1`. All Vulkan 1.2 C ABI structures and constants are derived directly from
//! the Khronos Vulkan 1.2 specification (`vulkan_core.h`) and Linux `<linux/dma-buf.h>`.
//!
//! Architecture:
//! - Matches the exact NVIDIA GPU via 16-byte `VkPhysicalDeviceIDProperties::deviceUUID == cuda_uuid`.
//! - Probes `VK_EXT_image_drm_format_modifier` + `VK_EXT_external_memory_dma_buf` non-fatally
//!   (never emitting `DRM_FORMAT_MOD_INVALID`; returning an empty inventory on `nvidia-drm.modeset=0`
//!   so PipeWire negotiates shared memory automatically).
//! - Allocates a 4-slot 256-byte-pitched linear NV12 VRAM ring (`VkBuffer` + dedicated device memory)
//!   exported once via `OPAQUE_FD` into [`CudaContext`] alongside 1 per-slot binary `OPAQUE_FD`
//!   semaphore for zero-stall GPU-to-GPU Vulkan -> CUDA synchronization.
//! - Runs the precompiled BT.709 limited-range 4×2 compute shader (`RGB_TO_NV12_SPV`) on both
//!   imported DMA-BUF images (with explicit `DMA_BUF_IOCTL_{EXPORT,IMPORT}_SYNC_FILE` fencing and
//!   graceful `poll` + `vkWaitForFences` fallback) and lazily allocated persistently-mapped SHM
//!   staging buffers.

use std::path::{Path, PathBuf};

use thiserror::Error;
use tracing::{debug, info, warn};

use crate::{DRM_FORMAT_MOD_INVALID, DmaBufFrame, RawPixelFormat};

use super::{
    cuda::{CudaContext, CudaError, CudaExternalMemory, CudaExternalSemaphore},
    rgb_to_nv12_spv::{RGB_TO_NV12_SPV, SPIRV_MAGIC, SPIRV_VERSION_1_5},
};

/// Number of NV12 VRAM ring slots shared between Vulkan compute and CUDA/NVENC.
///
/// Sizing: 1 converting + 1 in 2-slot handoff + 1 encoding + 1 pinned retained slot for
/// < 2 ms static-desktop PLI keyframe recovery.
pub(crate) const NV12_RING_SLOTS: usize = 4;

/// Row pitch alignment in bytes for linear NV12 VRAM buffers (satisfies NVENC + coalesced stores).
pub(crate) const NV12_PITCH_ALIGNMENT: u32 = 256;

/// Bounded wait timeout for slot fence retirement on normal operation (2 seconds).
const FENCE_WAIT_TIMEOUT_NS: u64 = 2_000_000_000;

/// Compute workgroup tile coverage matching `rgb_to_nv12.comp` (`local_size = 16x8`, `4x2` px/thread).
const SHADER_TILE_WIDTH: u32 = 16 * 4;
const SHADER_TILE_HEIGHT: u32 = 8 * 2;

/// Errors returned by dynamic Vulkan loading, device matching, DMA-BUF import, or compute dispatch.
#[derive(Debug, Error)]
pub(crate) enum VulkanBridgeError {
    #[error("libvulkan.so.1 is unavailable: {0}")]
    LibraryUnavailable(String),
    #[error("libvulkan.so.1 is missing required symbol `{0}`")]
    MissingSymbol(&'static str),
    #[error("no Vulkan 1.2 physical device matched the active CUDA device UUID")]
    DeviceUuidNotFound,
    #[error("Vulkan device lacks required extension `{0}`")]
    MissingRequiredExtension(&'static str),
    #[error("Vulkan device exposes no compute-capable queue family")]
    NoComputeQueueFamily,
    #[error("Vulkan device has no suitable memory type for {0}")]
    NoSuitableMemoryType(&'static str),
    #[error("Vulkan rejected DMA-BUF import: {0}")]
    DmaBufImportRejected(String),
    #[error("invalid Vulkan bridge argument: {0}")]
    InvalidArgument(&'static str),
    #[error("Vulkan device was lost")]
    DeviceLost,
    #[error("Vulkan fence wait timed out")]
    Timeout,
    #[error("Vulkan {operation} failed with VkResult({code})")]
    Vulkan { operation: &'static str, code: i32 },
    #[error(transparent)]
    Cuda(#[from] CudaError),
    #[error("OS error during {operation}: {source}")]
    Io {
        operation: &'static str,
        #[source]
        source: std::io::Error,
    },
}

impl VulkanBridgeError {
    /// Returns `true` when this error represents a cross-GPU or layout DMA-BUF import rejection
    /// that should trigger one-shot PipeWire shared-memory renegotiation.
    pub(crate) const fn is_dma_buf_import_rejected(&self) -> bool {
        matches!(self, Self::DmaBufImportRejected(_))
    }

    /// Returns `true` when this error represents an unrecoverable GPU/device hang or loss.
    pub(crate) const fn is_device_lost_or_timeout(&self) -> bool {
        matches!(self, Self::DeviceLost | Self::Timeout)
    }
}

/// One explicit Vulkan-verified DMA-BUF modifier for a packed RGB/BGRA capture format.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct VulkanDmaBufModifier {
    pub(crate) value: u64,
    pub(crate) plane_count: u32,
    pub(crate) supports_transfer_src: bool,
}

/// Vulkan-verified explicit DMA-BUF modifiers for one PipeWire raw format.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VulkanDmaBufFormatModifiers {
    pub(crate) format: RawPixelFormat,
    pub(crate) modifiers: Vec<VulkanDmaBufModifier>,
}

/// Non-fatal inventory of DMA-BUF modifiers importable by the UUID-matched Vulkan device.
///
/// An empty `formats` list (for example when `nvidia-drm.modeset=0` or DMA-BUF extensions are
/// absent) is non-fatal and causes PipeWire capture to negotiate shared memory directly.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct VulkanDmaBufInventory {
    device_name: Option<String>,
    render_node: Option<PathBuf>,
    formats: Vec<VulkanDmaBufFormatModifiers>,
}

impl VulkanDmaBufInventory {
    /// Returns `true` if zero DMA-BUF formats/modifiers are available for zero-copy import.
    pub(crate) fn is_empty(&self) -> bool {
        self.formats.is_empty()
    }

    /// Name of the UUID-matched Vulkan physical device, if found.
    pub(crate) fn device_name(&self) -> Option<&str> {
        self.device_name.as_deref()
    }

    /// Optional DRM render node path (e.g. `/dev/dri/renderD129`) reported via `VK_EXT_physical_device_drm`.
    pub(crate) fn render_node(&self) -> Option<&Path> {
        self.render_node.as_deref()
    }

    /// Verified explicit DMA-BUF modifier lists per PipeWire pixel format.
    pub(crate) fn formats(&self) -> &[VulkanDmaBufFormatModifiers] {
        &self.formats
    }

    /// Look up the DRM plane count for a negotiated `(format, modifier)` pair.
    pub(crate) fn plane_count_for(&self, format: RawPixelFormat, modifier: u64) -> Option<u32> {
        self.formats
            .iter()
            .find(|entry| entry.format == format)
            .and_then(|entry| {
                entry
                    .modifiers
                    .iter()
                    .find(|candidate| candidate.value == modifier)
            })
            .map(|candidate| candidate.plane_count)
    }

    /// Convert into `(RawPixelFormat, Vec<u64>)` pairs suitable for PipeWire `EnumFormat` pods.
    pub(crate) fn to_explicit_format_offers(&self) -> Vec<(RawPixelFormat, Vec<u64>)> {
        self.formats
            .iter()
            .map(|entry| {
                let mods = entry
                    .modifiers
                    .iter()
                    .map(|modifier| modifier.value)
                    .collect();
                (entry.format, mods)
            })
            .collect()
    }
}

/// Align `value` upward to the next multiple of `alignment` (which must be a power of two).
pub(crate) const fn align_up(value: u32, alignment: u32) -> u32 {
    let mask = alignment - 1;
    (value.saturating_add(mask)) & !mask
}

/// Probe explicit DMA-BUF modifiers importable by the Vulkan physical device matching `cuda_uuid`.
///
/// This probe is intentionally non-fatal: if `libvulkan.so.1` is absent, no Vulkan device matches
/// `cuda_uuid`, `VK_EXT_image_drm_format_modifier` / `VK_EXT_external_memory_dma_buf` are missing,
/// or `nvidia-drm.modeset=0` disables DMA-BUF modifiers, an empty [`VulkanDmaBufInventory`] is
/// returned so PipeWire falls back cleanly to shared memory without failing capture startup.
pub(crate) fn probe_vulkan_dma_buf_modifiers(cuda_uuid: [u8; 16]) -> VulkanDmaBufInventory {
    match ffi::probe_dma_buf_modifiers_inner(cuda_uuid) {
        Ok(inventory) => {
            if inventory.is_empty() {
                info!(
                    device = inventory.device_name().unwrap_or("unknown"),
                    render_node = ?inventory.render_node(),
                    "Vulkan DMA-BUF modifier probe returned no importable modifiers; using shared-memory fallback"
                );
            } else {
                let total_modifiers: usize = inventory
                    .formats()
                    .iter()
                    .map(|entry| entry.modifiers.len())
                    .sum();
                info!(
                    device = inventory.device_name().unwrap_or("unknown"),
                    render_node = ?inventory.render_node(),
                    formats = inventory.formats().len(),
                    total_modifiers,
                    "Vulkan DMA-BUF modifier probe succeeded"
                );
            }
            inventory
        }
        Err(error) => {
            warn!(
                %error,
                "Vulkan DMA-BUF modifier probe unavailable (non-fatal; PipeWire will negotiate SHM)"
            );
            VulkanDmaBufInventory::default()
        }
    }
}

/// CUDA-side external memory and binary semaphore handles imported from [`VulkanRgbToNv12Bridge`].
///
/// Decoupled from [`VulkanRgbToNv12Bridge`] so Stage 1 (Vulkan DMA-BUF copy + RGB->NV12 compute)
/// and Stage 2 (CUDA semaphore wait + NVENC hardware encode) execute concurrently on dedicated
/// threads while preserving strict teardown order (drop CUDA interop before Vulkan device).
pub(crate) struct VulkanCudaInteropRing {
    cuda_memories: [CudaExternalMemory; NV12_RING_SLOTS],
    cuda_semaphores: [CudaExternalSemaphore; NV12_RING_SLOTS],
    pitch: u32,
}

impl VulkanCudaInteropRing {
    /// Row pitch in bytes of every NV12 ring buffer (256-byte aligned).
    pub(crate) const fn pitch(&self) -> u32 {
        self.pitch
    }

    /// Imported CUDA `CUdeviceptr` backing `slot_index`'s linear NV12 output buffer.
    pub(crate) fn slot_device_ptr(&self, slot_index: usize) -> u64 {
        self.cuda_memories[slot_index].device_ptr()
    }

    /// Imported CUDA external binary semaphore signaled when `slot_index`'s compute pass completes.
    pub(crate) fn slot_cuda_semaphore(&self, slot_index: usize) -> &CudaExternalSemaphore {
        &self.cuda_semaphores[slot_index]
    }

    /// Quarantine all imported CUDA external handles so teardown skips driver free calls.
    pub(crate) fn mark_poisoned(&mut self) {
        for mem in &mut self.cuda_memories {
            mem.mark_poisoned();
        }
        for sem in &mut self.cuda_semaphores {
            sem.mark_poisoned();
        }
    }
}

/// Vulkan 1.2 compute converter owning a 4-slot 256 B-pitched NV12 ring exported into CUDA.
pub(crate) struct VulkanRgbToNv12Bridge {
    inner: ffi::VulkanBridgeInner,
    dst_width: u32,
    dst_height: u32,
    pitch: u32,
}

impl VulkanRgbToNv12Bridge {
    /// Initialize a Vulkan 1.2 compute device matching `cuda_ctx.uuid()`, compile `RGB_TO_NV12_SPV`,
    /// allocate the 4-slot NV12 VRAM ring, and export all 4 buffers + binary semaphores into `cuda_ctx`.
    pub(crate) fn new(
        cuda_ctx: &CudaContext,
        dst_width: u32,
        dst_height: u32,
    ) -> Result<(Self, VulkanCudaInteropRing), VulkanBridgeError> {
        if dst_width < 2
            || dst_height < 2
            || !dst_width.is_multiple_of(2)
            || !dst_height.is_multiple_of(2)
        {
            return Err(VulkanBridgeError::InvalidArgument(
                "NV12 output dimensions must be even and at least 2x2",
            ));
        }
        if RGB_TO_NV12_SPV.len() < 5
            || RGB_TO_NV12_SPV[0] != SPIRV_MAGIC
            || RGB_TO_NV12_SPV[1] != SPIRV_VERSION_1_5
        {
            return Err(VulkanBridgeError::InvalidArgument(
                "embedded RGB_TO_NV12_SPV shader header is invalid",
            ));
        }
        let pitch = align_up(dst_width, NV12_PITCH_ALIGNMENT);
        let nv12_height_rows = dst_height
            .checked_add(dst_height / 2)
            .ok_or(VulkanBridgeError::InvalidArgument("NV12 height overflow"))?;
        let nv12_size = u64::from(pitch)
            .checked_mul(u64::from(nv12_height_rows))
            .ok_or(VulkanBridgeError::InvalidArgument(
                "NV12 buffer size overflow",
            ))?;

        let (inner, cuda_memories, cuda_semaphores) =
            ffi::VulkanBridgeInner::create(cuda_ctx, nv12_size)?;
        debug!(
            device = inner.device_name(),
            render_node = ?inner.render_node(),
            dst_width,
            dst_height,
            pitch,
            nv12_size,
            dma_buf_import = inner.supports_dma_buf_import(),
            "initialized Vulkan 1.2 compute RGB->NV12 bridge with 4-slot CUDA interop ring"
        );
        Ok((
            Self {
                inner,
                dst_width,
                dst_height,
                pitch,
            },
            VulkanCudaInteropRing {
                cuda_memories,
                cuda_semaphores,
                pitch,
            },
        ))
    }

    /// Human-readable Vulkan physical device name.
    pub(crate) fn device_name(&self) -> &str {
        self.inner.device_name()
    }

    /// Optional DRM render node path reported by `VK_EXT_physical_device_drm`.
    pub(crate) fn render_node(&self) -> Option<&Path> {
        self.inner.render_node()
    }

    /// Import a PipeWire DMA-BUF image, synchronize ingress/egress fences, run `RGB_TO_NV12_SPV`
    /// into `slot_index`, and signal `slot_index`'s CUDA external binary semaphore.
    ///
    /// Returns [`VulkanBridgeError::DmaBufImportRejected`] on incompatible cross-GPU memory types
    /// (`memoryTypeBits == 0`), `VK_ERROR_INVALID_EXTERNAL_HANDLE`, or bind failure without
    /// poisoning the bridge so the caller can immediately renegotiate SHM.
    pub(crate) fn convert_dma_buf(
        &mut self,
        slot_index: usize,
        frame: &DmaBufFrame,
        format: RawPixelFormat,
    ) -> Result<(), VulkanBridgeError> {
        if slot_index >= NV12_RING_SLOTS {
            return Err(VulkanBridgeError::InvalidArgument(
                "NV12 ring slot index out of range",
            ));
        }
        self.inner.convert_dma_buf(
            slot_index,
            frame,
            format,
            self.dst_width,
            self.dst_height,
            self.pitch,
        )
    }

    /// Upload a CPU shared-memory frame into the lazily allocated persistently-mapped Vulkan
    /// staging buffer, copy to a device-local image, run `RGB_TO_NV12_SPV` into `slot_index`, and
    /// signal `slot_index`'s CUDA external binary semaphore.
    #[allow(
        clippy::too_many_arguments,
        reason = "explicit slot, source buffer geometry, stride, and pixel format avoid wrapper allocations"
    )]
    pub(crate) fn convert_shm(
        &mut self,
        slot_index: usize,
        src: &[u8],
        src_width: u32,
        src_height: u32,
        src_stride: usize,
        format: RawPixelFormat,
    ) -> Result<(), VulkanBridgeError> {
        if slot_index >= NV12_RING_SLOTS {
            return Err(VulkanBridgeError::InvalidArgument(
                "NV12 ring slot index out of range",
            ));
        }
        if src_width == 0 || src_height == 0 {
            return Err(VulkanBridgeError::InvalidArgument(
                "SHM source dimensions must be non-zero",
            ));
        }
        let min_stride = (src_width as usize)
            .checked_mul(4)
            .ok_or(VulkanBridgeError::InvalidArgument("SHM stride overflow"))?;
        let required_bytes = src_stride.checked_mul(src_height as usize).ok_or(
            VulkanBridgeError::InvalidArgument("SHM buffer size overflow"),
        )?;
        if src_stride < min_stride || src.len() < required_bytes {
            return Err(VulkanBridgeError::InvalidArgument(
                "SHM source buffer is smaller than declared stride and height",
            ));
        }
        self.inner.convert_shm(
            slot_index,
            src,
            src_width,
            src_height,
            src_stride,
            format,
            self.dst_width,
            self.dst_height,
            self.pitch,
        )
    }

    /// Quarantine all Vulkan and CUDA interop handles after a fatal timeout or `DEVICE_LOST` so
    /// teardown never hangs inside `vkDeviceWaitIdle` or driver free calls.
    pub(crate) fn mark_poisoned(&mut self) {
        self.inner.mark_poisoned();
    }
}

/// Push-constant payload matching `layout(push_constant)` in `rgb_to_nv12.comp` (28 bytes).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PushConstants {
    src_width: u32,
    src_height: u32,
    dst_width: u32,
    dst_height: u32,
    dst_pitch_u32: u32,
    swizzle_rb: u32,
    downscale_mode: u32,
}

impl PushConstants {
    const fn new(
        src_width: u32,
        src_height: u32,
        dst_width: u32,
        dst_height: u32,
        dst_pitch_bytes: u32,
    ) -> Self {
        Self {
            src_width,
            src_height,
            dst_width,
            dst_height,
            dst_pitch_u32: dst_pitch_bytes / 4,
            swizzle_rb: 0,
            downscale_mode: if src_width > dst_width || src_height > dst_height {
                1
            } else {
                0
            },
        }
    }
}

/// Filter, deduplicate, and order Vulkan-reported DRM modifiers for a single format.
///
/// Explicitly excludes `DRM_FORMAT_MOD_INVALID` and any modifier without
/// `VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT` or outside `1..=4` planes. Non-linear vendor modifiers
/// are ordered before `DRM_FORMAT_MOD_LINEAR` (`0`) so compositors prefer tiled layouts while
/// retaining linear as an explicit fallback.
fn filter_and_order_modifiers(raw: &[(u64, u32, u32)]) -> Vec<VulkanDmaBufModifier> {
    const VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT: u32 = 0x0000_0001;
    const VK_FORMAT_FEATURE_TRANSFER_SRC_BIT: u32 = 0x0000_4000;
    let mut out: Vec<VulkanDmaBufModifier> = raw
        .iter()
        .filter_map(|&(modifier, plane_count, features)| {
            if modifier == DRM_FORMAT_MOD_INVALID {
                return None;
            }
            if (features & VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT) == 0 {
                return None;
            }
            if !(1..=4).contains(&plane_count) {
                return None;
            }
            Some(VulkanDmaBufModifier {
                value: modifier,
                plane_count,
                supports_transfer_src: (features & VK_FORMAT_FEATURE_TRANSFER_SRC_BIT) != 0,
            })
        })
        .collect();
    out.sort_unstable_by_key(|entry| (entry.value == 0, entry.value));
    out.dedup_by_key(|entry| entry.value);
    out
}

mod ffi {
    #![allow(
        unsafe_code,
        reason = "dynamic dlopen/dlsym bindings to libvulkan.so.1 and Linux dma-buf sync ioctls"
    )]

    use std::{
        ffi::{CStr, c_char, c_int, c_void},
        mem::{self, size_of},
        os::fd::{AsRawFd, BorrowedFd, FromRawFd, IntoRawFd, OwnedFd, RawFd},
        path::{Path, PathBuf},
        ptr,
        sync::OnceLock,
    };

    use tracing::{debug, warn};

    use crate::{DRM_FORMAT_MOD_INVALID, DmaBufFrame, RawPixelFormat};

    use super::{
        CudaContext, CudaExternalMemory, CudaExternalSemaphore, FENCE_WAIT_TIMEOUT_NS,
        NV12_RING_SLOTS, PushConstants, RGB_TO_NV12_SPV, SHADER_TILE_HEIGHT, SHADER_TILE_WIDTH,
        VulkanBridgeError, VulkanDmaBufFormatModifiers, VulkanDmaBufInventory,
        VulkanDmaBufModifier, filter_and_order_modifiers,
    };

    // Vulkan 1.2 scalar types & handle aliases (64-bit Linux ABI).
    pub(super) type VkResult = i32;
    pub(super) type VkBool32 = u32;
    pub(super) type VkFlags = u32;
    pub(super) type VkDeviceSize = u64;
    pub(super) type VkStructureType = u32;
    pub(super) type VkFormat = i32;

    // Dispatchable handles (pointer-sized).
    pub(super) type VkInstance = *mut c_void;
    pub(super) type VkPhysicalDevice = *mut c_void;
    pub(super) type VkDevice = *mut c_void;
    pub(super) type VkQueue = *mut c_void;
    pub(super) type VkCommandBuffer = *mut c_void;

    // Non-dispatchable handles (always 64-bit in Vulkan 64-bit ABI).
    pub(super) type VkBuffer = u64;
    pub(super) type VkImage = u64;
    pub(super) type VkImageView = u64;
    pub(super) type VkDeviceMemory = u64;
    pub(super) type VkSemaphore = u64;
    pub(super) type VkFence = u64;
    pub(super) type VkSampler = u64;
    pub(super) type VkShaderModule = u64;
    pub(super) type VkDescriptorSetLayout = u64;
    pub(super) type VkPipelineLayout = u64;
    pub(super) type VkPipeline = u64;
    pub(super) type VkPipelineCache = u64;
    pub(super) type VkDescriptorPool = u64;
    pub(super) type VkDescriptorSet = u64;
    pub(super) type VkCommandPool = u64;
    pub(super) type VkBufferView = u64;

    pub(super) type PfnVkVoidFunction = unsafe extern "C" fn();
    pub(super) type PfnVkGetInstanceProcAddr =
        unsafe extern "C" fn(VkInstance, *const c_char) -> Option<PfnVkVoidFunction>;
    pub(super) type PfnVkGetDeviceProcAddr =
        unsafe extern "C" fn(VkDevice, *const c_char) -> Option<PfnVkVoidFunction>;

    // Vulkan API version & core result constants (verified against vulkan_core.h).
    pub(super) const VK_API_VERSION_1_2: u32 = (1 << 22) | (2 << 12);
    pub(super) const VK_SUCCESS: VkResult = 0;
    pub(super) const VK_TIMEOUT: VkResult = 2;
    pub(super) const VK_INCOMPLETE: VkResult = 5;
    pub(super) const VK_ERROR_DEVICE_LOST: VkResult = -4;
    pub(super) const VK_ERROR_INVALID_EXTERNAL_HANDLE: VkResult = -1_000_072_003;

    pub(super) const VK_FALSE: VkBool32 = 0;
    pub(super) const VK_TRUE: VkBool32 = 1;
    pub(super) const VK_WHOLE_SIZE: VkDeviceSize = u64::MAX;
    pub(super) const VK_MAX_PHYSICAL_DEVICE_NAME_SIZE: usize = 256;
    pub(super) const VK_MAX_EXTENSION_NAME_SIZE: usize = 256;
    pub(super) const VK_MAX_MEMORY_TYPES: usize = 32;
    pub(super) const VK_MAX_MEMORY_HEAPS: usize = 16;
    pub(super) const VK_UUID_SIZE: usize = 16;
    pub(super) const VK_LUID_SIZE: usize = 8;

    // VkStructureType values (verified against vulkan_core.h).
    const VK_STRUCTURE_TYPE_APPLICATION_INFO: VkStructureType = 0;
    const VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO: VkStructureType = 1;
    const VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO: VkStructureType = 2;
    const VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO: VkStructureType = 3;
    const VK_STRUCTURE_TYPE_SUBMIT_INFO: VkStructureType = 4;
    const VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO: VkStructureType = 5;
    const VK_STRUCTURE_TYPE_FENCE_CREATE_INFO: VkStructureType = 8;
    const VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO: VkStructureType = 9;
    const VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO: VkStructureType = 12;
    const VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO: VkStructureType = 14;
    const VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO: VkStructureType = 15;
    const VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO: VkStructureType = 16;
    const VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO: VkStructureType = 18;
    const VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO: VkStructureType = 29;
    const VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO: VkStructureType = 30;
    const VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO: VkStructureType = 31;
    const VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO: VkStructureType = 32;
    const VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO: VkStructureType = 33;
    const VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO: VkStructureType = 34;
    const VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET: VkStructureType = 35;
    const VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO: VkStructureType = 39;
    const VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO: VkStructureType = 40;
    const VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO: VkStructureType = 42;
    const VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER: VkStructureType = 44;
    const VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER: VkStructureType = 45;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2: VkStructureType = 1_000_059_001;
    const VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2: VkStructureType = 1_000_059_002;
    const VK_STRUCTURE_TYPE_IMAGE_FORMAT_PROPERTIES_2: VkStructureType = 1_000_059_003;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_FORMAT_INFO_2: VkStructureType = 1_000_059_004;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_EXTERNAL_IMAGE_FORMAT_INFO: VkStructureType =
        1_000_071_000;
    const VK_STRUCTURE_TYPE_EXTERNAL_IMAGE_FORMAT_PROPERTIES: VkStructureType = 1_000_071_001;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES: VkStructureType = 1_000_071_004;
    const VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_BUFFER_CREATE_INFO: VkStructureType = 1_000_072_000;
    const VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO: VkStructureType = 1_000_072_001;
    const VK_STRUCTURE_TYPE_EXPORT_MEMORY_ALLOCATE_INFO: VkStructureType = 1_000_072_002;
    const VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR: VkStructureType = 1_000_074_000;
    const VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR: VkStructureType = 1_000_074_001;
    const VK_STRUCTURE_TYPE_MEMORY_GET_FD_INFO_KHR: VkStructureType = 1_000_074_002;
    const VK_STRUCTURE_TYPE_EXPORT_SEMAPHORE_CREATE_INFO: VkStructureType = 1_000_077_000;
    const VK_STRUCTURE_TYPE_IMPORT_SEMAPHORE_FD_INFO_KHR: VkStructureType = 1_000_079_000;
    const VK_STRUCTURE_TYPE_SEMAPHORE_GET_FD_INFO_KHR: VkStructureType = 1_000_079_001;
    const VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO: VkStructureType = 1_000_127_001;
    const VK_STRUCTURE_TYPE_IMAGE_MEMORY_REQUIREMENTS_INFO_2: VkStructureType = 1_000_146_001;
    const VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2: VkStructureType = 1_000_146_003;
    const VK_STRUCTURE_TYPE_BIND_IMAGE_PLANE_MEMORY_INFO: VkStructureType = 1_000_156_002;
    const VK_STRUCTURE_TYPE_IMAGE_PLANE_MEMORY_REQUIREMENTS_INFO: VkStructureType = 1_000_156_003;
    const VK_STRUCTURE_TYPE_BIND_IMAGE_MEMORY_INFO: VkStructureType = 1_000_157_001;
    const VK_STRUCTURE_TYPE_DRM_FORMAT_MODIFIER_PROPERTIES_LIST_EXT: VkStructureType =
        1_000_158_000;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_DRM_FORMAT_MODIFIER_INFO_EXT: VkStructureType =
        1_000_158_002;
    const VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO_EXT: VkStructureType =
        1_000_158_004;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT: VkStructureType = 1_000_353_000;

    // Vulkan format, usage, tiling, aspect, stage, and access constants.
    const VK_FORMAT_R8G8B8A8_UNORM: VkFormat = 37;
    const VK_FORMAT_B8G8R8A8_UNORM: VkFormat = 44;

    const VK_IMAGE_TYPE_2D: u32 = 1;
    const VK_IMAGE_TILING_OPTIMAL: u32 = 0;
    const VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT: u32 = 1_000_158_000;
    const VK_IMAGE_USAGE_TRANSFER_SRC_BIT: VkFlags = 0x0000_0001;
    const VK_IMAGE_USAGE_TRANSFER_DST_BIT: VkFlags = 0x0000_0002;
    const VK_IMAGE_USAGE_SAMPLED_BIT: VkFlags = 0x0000_0004;
    const VK_IMAGE_CREATE_DISJOINT_BIT: VkFlags = 0x0000_0200;
    const VK_IMAGE_LAYOUT_UNDEFINED: u32 = 0;
    const VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL: u32 = 5;
    const VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL: u32 = 6;
    const VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL: u32 = 7;
    const VK_IMAGE_VIEW_TYPE_2D: u32 = 1;
    const VK_IMAGE_ASPECT_COLOR_BIT: VkFlags = 0x0000_0001;
    const VK_IMAGE_ASPECT_MEMORY_PLANE_0_BIT_EXT: VkFlags = 0x0000_0080;

    const VK_BUFFER_USAGE_TRANSFER_SRC_BIT: VkFlags = 0x0000_0001;
    const VK_BUFFER_USAGE_STORAGE_BUFFER_BIT: VkFlags = 0x0000_0020;
    const VK_SHARING_MODE_EXCLUSIVE: u32 = 0;

    const VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT: VkFlags = 0x0000_0001;
    const VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT: VkFlags = 0x0000_0002;
    const VK_MEMORY_PROPERTY_HOST_COHERENT_BIT: VkFlags = 0x0000_0004;

    const VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT: VkFlags = 0x0000_0001;
    const VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT: VkFlags = 0x0000_0200;
    const VK_EXTERNAL_MEMORY_FEATURE_IMPORTABLE_BIT: VkFlags = 0x0000_0004;

    const VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_OPAQUE_FD_BIT: VkFlags = 0x0000_0001;
    const VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT: VkFlags = 0x0000_0010;
    const VK_SEMAPHORE_IMPORT_TEMPORARY_BIT: VkFlags = 0x0000_0001;

    const VK_QUEUE_GRAPHICS_BIT: VkFlags = 0x0000_0001;
    const VK_QUEUE_COMPUTE_BIT: VkFlags = 0x0000_0002;
    const VK_QUEUE_TRANSFER_BIT: VkFlags = 0x0000_0004;

    const VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT: VkFlags = 0x0000_0001;
    const VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT: VkFlags = 0x0000_0800;
    const VK_PIPELINE_STAGE_TRANSFER_BIT: VkFlags = 0x0000_1000;
    const VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT: VkFlags = 0x0000_2000;

    const VK_ACCESS_SHADER_READ_BIT: VkFlags = 0x0000_0020;
    const VK_ACCESS_SHADER_WRITE_BIT: VkFlags = 0x0000_0040;
    const VK_ACCESS_TRANSFER_READ_BIT: VkFlags = 0x0000_0800;
    const VK_ACCESS_TRANSFER_WRITE_BIT: VkFlags = 0x0000_1000;
    const VK_ACCESS_MEMORY_READ_BIT: VkFlags = 0x0000_8000;

    const VK_SHADER_STAGE_COMPUTE_BIT: VkFlags = 0x0000_0020;
    const VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER: u32 = 1;
    const VK_DESCRIPTOR_TYPE_STORAGE_BUFFER: u32 = 7;
    const VK_PIPELINE_BIND_POINT_COMPUTE: u32 = 1;

    const VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT: VkFlags = 0x0000_0002;
    const VK_COMMAND_BUFFER_LEVEL_PRIMARY: u32 = 0;
    const VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT: VkFlags = 0x0000_0001;

    const VK_FILTER_LINEAR: u32 = 1;
    const VK_SAMPLER_MIPMAP_MODE_NEAREST: u32 = 0;
    const VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE: u32 = 2;
    const VK_BORDER_COLOR_FLOAT_TRANSPARENT_BLACK: u32 = 0;
    const VK_COMPONENT_SWIZZLE_IDENTITY: u32 = 0;
    const VK_COMPONENT_SWIZZLE_ONE: u32 = 2;

    const VK_QUEUE_FAMILY_IGNORED: u32 = !0_u32;
    const VK_QUEUE_FAMILY_EXTERNAL: u32 = !1_u32;
    const VK_QUEUE_FAMILY_FOREIGN_EXT: u32 = !2_u32;

    const VK_FENCE_CREATE_SIGNALED_BIT: VkFlags = 0x0000_0001;

    // Extension name strings.
    const EXT_EXTERNAL_MEMORY_FD: &CStr = c"VK_KHR_external_memory_fd";
    const EXT_EXTERNAL_SEMAPHORE_FD: &CStr = c"VK_KHR_external_semaphore_fd";
    const EXT_EXTERNAL_MEMORY_DMA_BUF: &CStr = c"VK_EXT_external_memory_dma_buf";
    const EXT_IMAGE_DRM_FORMAT_MODIFIER: &CStr = c"VK_EXT_image_drm_format_modifier";
    const EXT_QUEUE_FAMILY_FOREIGN: &CStr = c"VK_EXT_queue_family_foreign";
    const EXT_PHYSICAL_DEVICE_DRM: &CStr = c"VK_EXT_physical_device_drm";

    // Linux <linux/dma-buf.h> explicit sync ioctl definitions.
    const DMA_BUF_SYNC_READ: u32 = 1 << 0;
    pub(super) const DMA_BUF_IOCTL_EXPORT_SYNC_FILE: libc::Ioctl = 0xc008_6202_u32 as libc::Ioctl;
    pub(super) const DMA_BUF_IOCTL_IMPORT_SYNC_FILE: libc::Ioctl = 0x4008_6203_u32 as libc::Ioctl;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct DmaBufExportSyncFile {
        pub(super) flags: u32,
        pub(super) fd: c_int,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct DmaBufImportSyncFile {
        pub(super) flags: u32,
        pub(super) fd: c_int,
    }

    // Vulkan C ABI structs (layouts verified against vulkan_core.h via unit tests below).
    #[repr(C)]
    pub(super) struct VkApplicationInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) p_application_name: *const c_char,
        pub(super) application_version: u32,
        pub(super) p_engine_name: *const c_char,
        pub(super) engine_version: u32,
        pub(super) api_version: u32,
    }

    #[repr(C)]
    pub(super) struct VkInstanceCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) p_application_info: *const VkApplicationInfo,
        pub(super) enabled_layer_count: u32,
        pub(super) pp_enabled_layer_names: *const *const c_char,
        pub(super) enabled_extension_count: u32,
        pub(super) pp_enabled_extension_names: *const *const c_char,
    }

    #[repr(C, align(8))]
    #[derive(Clone, Copy)]
    pub(super) struct VkPhysicalDeviceLimitsRaw {
        // Exact 504-byte opaque payload matching `sizeof(VkPhysicalDeviceLimits)` (align 8).
        pub(super) _opaque: [u64; 63],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkPhysicalDeviceSparseProperties {
        pub(super) residency_standard_2d_block_shape: VkBool32,
        pub(super) residency_standard_2d_multisample_block_shape: VkBool32,
        pub(super) residency_standard_3d_block_shape: VkBool32,
        pub(super) residency_aligned_mip_size: VkBool32,
        pub(super) residency_non_resident_strict: VkBool32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkPhysicalDeviceProperties {
        pub(super) api_version: u32,
        pub(super) driver_version: u32,
        pub(super) vendor_id: u32,
        pub(super) device_id: u32,
        pub(super) device_type: u32,
        pub(super) device_name: [c_char; VK_MAX_PHYSICAL_DEVICE_NAME_SIZE],
        pub(super) pipeline_cache_uuid: [u8; VK_UUID_SIZE],
        pub(super) limits: VkPhysicalDeviceLimitsRaw,
        pub(super) sparse_properties: VkPhysicalDeviceSparseProperties,
    }

    #[repr(C)]
    pub(super) struct VkPhysicalDeviceProperties2 {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) properties: VkPhysicalDeviceProperties,
    }

    #[repr(C)]
    pub(super) struct VkPhysicalDeviceIDProperties {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) device_uuid: [u8; VK_UUID_SIZE],
        pub(super) driver_uuid: [u8; VK_UUID_SIZE],
        pub(super) device_luid: [u8; VK_LUID_SIZE],
        pub(super) device_node_mask: u32,
        pub(super) device_luid_valid: VkBool32,
    }

    #[repr(C)]
    pub(super) struct VkPhysicalDeviceDrmPropertiesEXT {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) has_primary: VkBool32,
        pub(super) has_render: VkBool32,
        pub(super) primary_major: i64,
        pub(super) primary_minor: i64,
        pub(super) render_major: i64,
        pub(super) render_minor: i64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkExtensionProperties {
        pub(super) extension_name: [c_char; VK_MAX_EXTENSION_NAME_SIZE],
        pub(super) spec_version: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkExtent3D {
        pub(super) width: u32,
        pub(super) height: u32,
        pub(super) depth: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkOffset3D {
        pub(super) x: i32,
        pub(super) y: i32,
        pub(super) z: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkQueueFamilyProperties {
        pub(super) queue_flags: VkFlags,
        pub(super) queue_count: u32,
        pub(super) timestamp_valid_bits: u32,
        pub(super) min_image_transfer_granularity: VkExtent3D,
    }

    #[repr(C)]
    pub(super) struct VkDeviceQueueCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) queue_family_index: u32,
        pub(super) queue_count: u32,
        pub(super) p_queue_priorities: *const f32,
    }

    #[repr(C)]
    pub(super) struct VkDeviceCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) queue_create_info_count: u32,
        pub(super) p_queue_create_infos: *const VkDeviceQueueCreateInfo,
        pub(super) enabled_layer_count: u32,
        pub(super) pp_enabled_layer_names: *const *const c_char,
        pub(super) enabled_extension_count: u32,
        pub(super) pp_enabled_extension_names: *const *const c_char,
        pub(super) p_enabled_features: *const c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkMemoryType {
        pub(super) property_flags: VkFlags,
        pub(super) heap_index: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkMemoryHeap {
        pub(super) size: VkDeviceSize,
        pub(super) flags: VkFlags,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkPhysicalDeviceMemoryProperties {
        pub(super) memory_type_count: u32,
        pub(super) memory_types: [VkMemoryType; VK_MAX_MEMORY_TYPES],
        pub(super) memory_heap_count: u32,
        pub(super) memory_heaps: [VkMemoryHeap; VK_MAX_MEMORY_HEAPS],
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub(super) struct VkFormatProperties {
        pub(super) linear_tiling_features: VkFlags,
        pub(super) optimal_tiling_features: VkFlags,
        pub(super) buffer_features: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkFormatProperties2 {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) format_properties: VkFormatProperties,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub(super) struct VkDrmFormatModifierPropertiesEXT {
        pub(super) drm_format_modifier: u64,
        pub(super) drm_format_modifier_plane_count: u32,
        pub(super) drm_format_modifier_tiling_features: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkDrmFormatModifierPropertiesListEXT {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) drm_format_modifier_count: u32,
        pub(super) p_drm_format_modifier_properties: *mut VkDrmFormatModifierPropertiesEXT,
    }

    #[repr(C)]
    pub(super) struct VkPhysicalDeviceImageDrmFormatModifierInfoEXT {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) drm_format_modifier: u64,
        pub(super) sharing_mode: u32,
        pub(super) queue_family_index_count: u32,
        pub(super) p_queue_family_indices: *const u32,
    }

    #[repr(C)]
    pub(super) struct VkPhysicalDeviceExternalImageFormatInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) handle_type: VkFlags,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub(super) struct VkExternalMemoryProperties {
        pub(super) external_memory_features: VkFlags,
        pub(super) export_from_imported_handle_types: VkFlags,
        pub(super) compatible_handle_types: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkExternalImageFormatProperties {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) external_memory_properties: VkExternalMemoryProperties,
    }

    #[repr(C)]
    pub(super) struct VkPhysicalDeviceImageFormatInfo2 {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) format: VkFormat,
        pub(super) image_type: u32,
        pub(super) tiling: u32,
        pub(super) usage: VkFlags,
        pub(super) flags: VkFlags,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkImageFormatProperties {
        pub(super) max_extent: VkExtent3D,
        pub(super) max_mip_levels: u32,
        pub(super) max_array_layers: u32,
        pub(super) sample_counts: VkFlags,
        pub(super) max_resource_size: VkDeviceSize,
    }

    #[repr(C)]
    pub(super) struct VkImageFormatProperties2 {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) image_format_properties: VkImageFormatProperties,
    }

    #[repr(C)]
    pub(super) struct VkExternalMemoryBufferCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) handle_types: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkExternalMemoryImageCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) handle_types: VkFlags,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkSubresourceLayout {
        pub(super) offset: VkDeviceSize,
        pub(super) size: VkDeviceSize,
        pub(super) row_pitch: VkDeviceSize,
        pub(super) array_pitch: VkDeviceSize,
        pub(super) depth_pitch: VkDeviceSize,
    }

    #[repr(C)]
    pub(super) struct VkImageDrmFormatModifierExplicitCreateInfoEXT {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) drm_format_modifier: u64,
        pub(super) drm_format_modifier_plane_count: u32,
        pub(super) p_plane_layouts: *const VkSubresourceLayout,
    }

    #[repr(C)]
    pub(super) struct VkBufferCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) size: VkDeviceSize,
        pub(super) usage: VkFlags,
        pub(super) sharing_mode: u32,
        pub(super) queue_family_index_count: u32,
        pub(super) p_queue_family_indices: *const u32,
    }

    #[repr(C)]
    pub(super) struct VkImageCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) image_type: u32,
        pub(super) format: VkFormat,
        pub(super) extent: VkExtent3D,
        pub(super) mip_levels: u32,
        pub(super) array_layers: u32,
        pub(super) samples: VkFlags,
        pub(super) tiling: u32,
        pub(super) usage: VkFlags,
        pub(super) sharing_mode: u32,
        pub(super) queue_family_index_count: u32,
        pub(super) p_queue_family_indices: *const u32,
        pub(super) initial_layout: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkComponentMapping {
        pub(super) r: u32,
        pub(super) g: u32,
        pub(super) b: u32,
        pub(super) a: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkImageSubresourceRange {
        pub(super) aspect_mask: VkFlags,
        pub(super) base_mip_level: u32,
        pub(super) level_count: u32,
        pub(super) base_array_layer: u32,
        pub(super) layer_count: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct VkImageSubresourceLayers {
        pub(super) aspect_mask: VkFlags,
        pub(super) mip_level: u32,
        pub(super) base_array_layer: u32,
        pub(super) layer_count: u32,
    }

    #[repr(C)]
    pub(super) struct VkImageViewCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) image: VkImage,
        pub(super) view_type: u32,
        pub(super) format: VkFormat,
        pub(super) components: VkComponentMapping,
        pub(super) subresource_range: VkImageSubresourceRange,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub(super) struct VkMemoryRequirements {
        pub(super) size: VkDeviceSize,
        pub(super) alignment: VkDeviceSize,
        pub(super) memory_type_bits: u32,
    }

    #[repr(C)]
    pub(super) struct VkMemoryRequirements2 {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) memory_requirements: VkMemoryRequirements,
    }

    #[repr(C)]
    pub(super) struct VkImageMemoryRequirementsInfo2 {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) image: VkImage,
    }

    #[repr(C)]
    pub(super) struct VkImagePlaneMemoryRequirementsInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) plane_aspect: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkBindImagePlaneMemoryInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) plane_aspect: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkBindImageMemoryInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) image: VkImage,
        pub(super) memory: VkDeviceMemory,
        pub(super) memory_offset: VkDeviceSize,
    }

    #[repr(C)]
    pub(super) struct VkMemoryAllocateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) allocation_size: VkDeviceSize,
        pub(super) memory_type_index: u32,
    }

    #[repr(C)]
    pub(super) struct VkExportMemoryAllocateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) handle_types: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkMemoryDedicatedAllocateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) image: VkImage,
        pub(super) buffer: VkBuffer,
    }

    #[repr(C)]
    pub(super) struct VkImportMemoryFdInfoKHR {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) handle_type: VkFlags,
        pub(super) fd: c_int,
    }

    #[repr(C)]
    pub(super) struct VkMemoryFdPropertiesKHR {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *mut c_void,
        pub(super) memory_type_bits: u32,
    }

    #[repr(C)]
    pub(super) struct VkMemoryGetFdInfoKHR {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) memory: VkDeviceMemory,
        pub(super) handle_type: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkSemaphoreCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkExportSemaphoreCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) handle_types: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkSemaphoreGetFdInfoKHR {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) semaphore: VkSemaphore,
        pub(super) handle_type: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkImportSemaphoreFdInfoKHR {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) semaphore: VkSemaphore,
        pub(super) flags: VkFlags,
        pub(super) handle_type: VkFlags,
        pub(super) fd: c_int,
    }

    #[repr(C)]
    pub(super) struct VkFenceCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
    }

    #[repr(C)]
    pub(super) struct VkShaderModuleCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) code_size: usize,
        pub(super) p_code: *const u32,
    }

    #[repr(C)]
    pub(super) struct VkPipelineShaderStageCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) stage: VkFlags,
        pub(super) module: VkShaderModule,
        pub(super) p_name: *const c_char,
        pub(super) p_specialization_info: *const c_void,
    }

    #[repr(C)]
    pub(super) struct VkComputePipelineCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) stage: VkPipelineShaderStageCreateInfo,
        pub(super) layout: VkPipelineLayout,
        pub(super) base_pipeline_handle: VkPipeline,
        pub(super) base_pipeline_index: i32,
    }

    #[repr(C)]
    pub(super) struct VkPushConstantRange {
        pub(super) stage_flags: VkFlags,
        pub(super) offset: u32,
        pub(super) size: u32,
    }

    #[repr(C)]
    pub(super) struct VkPipelineLayoutCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) set_layout_count: u32,
        pub(super) p_set_layouts: *const VkDescriptorSetLayout,
        pub(super) push_constant_range_count: u32,
        pub(super) p_push_constant_ranges: *const VkPushConstantRange,
    }

    #[repr(C)]
    pub(super) struct VkSamplerCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) mag_filter: u32,
        pub(super) min_filter: u32,
        pub(super) mipmap_mode: u32,
        pub(super) address_mode_u: u32,
        pub(super) address_mode_v: u32,
        pub(super) address_mode_w: u32,
        pub(super) mip_lod_bias: f32,
        pub(super) anisotropy_enable: VkBool32,
        pub(super) max_anisotropy: f32,
        pub(super) compare_enable: VkBool32,
        pub(super) compare_op: u32,
        pub(super) min_lod: f32,
        pub(super) max_lod: f32,
        pub(super) border_color: u32,
        pub(super) unnormalized_coordinates: VkBool32,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorSetLayoutBinding {
        pub(super) binding: u32,
        pub(super) descriptor_type: u32,
        pub(super) descriptor_count: u32,
        pub(super) stage_flags: VkFlags,
        pub(super) p_immutable_samplers: *const VkSampler,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorSetLayoutCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) binding_count: u32,
        pub(super) p_bindings: *const VkDescriptorSetLayoutBinding,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorPoolSize {
        pub(super) descriptor_type: u32,
        pub(super) descriptor_count: u32,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorPoolCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) max_sets: u32,
        pub(super) pool_size_count: u32,
        pub(super) p_pool_sizes: *const VkDescriptorPoolSize,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorSetAllocateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) descriptor_pool: VkDescriptorPool,
        pub(super) descriptor_set_count: u32,
        pub(super) p_set_layouts: *const VkDescriptorSetLayout,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorImageInfo {
        pub(super) sampler: VkSampler,
        pub(super) image_view: VkImageView,
        pub(super) image_layout: u32,
    }

    #[repr(C)]
    pub(super) struct VkDescriptorBufferInfo {
        pub(super) buffer: VkBuffer,
        pub(super) offset: VkDeviceSize,
        pub(super) range: VkDeviceSize,
    }

    #[repr(C)]
    pub(super) struct VkWriteDescriptorSet {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) dst_set: VkDescriptorSet,
        pub(super) dst_binding: u32,
        pub(super) dst_array_element: u32,
        pub(super) descriptor_count: u32,
        pub(super) descriptor_type: u32,
        pub(super) p_image_info: *const VkDescriptorImageInfo,
        pub(super) p_buffer_info: *const VkDescriptorBufferInfo,
        pub(super) p_texel_buffer_view: *const VkBufferView,
    }

    #[repr(C)]
    pub(super) struct VkCommandPoolCreateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) queue_family_index: u32,
    }

    #[repr(C)]
    pub(super) struct VkCommandBufferAllocateInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) command_pool: VkCommandPool,
        pub(super) level: u32,
        pub(super) command_buffer_count: u32,
    }

    #[repr(C)]
    pub(super) struct VkCommandBufferBeginInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) flags: VkFlags,
        pub(super) p_inheritance_info: *const c_void,
    }

    #[repr(C)]
    pub(super) struct VkImageMemoryBarrier {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) src_access_mask: VkFlags,
        pub(super) dst_access_mask: VkFlags,
        pub(super) old_layout: u32,
        pub(super) new_layout: u32,
        pub(super) src_queue_family_index: u32,
        pub(super) dst_queue_family_index: u32,
        pub(super) image: VkImage,
        pub(super) subresource_range: VkImageSubresourceRange,
    }

    #[repr(C)]
    pub(super) struct VkBufferMemoryBarrier {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) src_access_mask: VkFlags,
        pub(super) dst_access_mask: VkFlags,
        pub(super) src_queue_family_index: u32,
        pub(super) dst_queue_family_index: u32,
        pub(super) buffer: VkBuffer,
        pub(super) offset: VkDeviceSize,
        pub(super) size: VkDeviceSize,
    }

    #[repr(C)]
    pub(super) struct VkBufferImageCopy {
        pub(super) buffer_offset: VkDeviceSize,
        pub(super) buffer_row_length: u32,
        pub(super) buffer_image_height: u32,
        pub(super) image_subresource: VkImageSubresourceLayers,
        pub(super) image_offset: VkOffset3D,
        pub(super) image_extent: VkExtent3D,
    }

    #[repr(C)]
    pub(super) struct VkImageCopy {
        pub(super) src_subresource: VkImageSubresourceLayers,
        pub(super) src_offset: VkOffset3D,
        pub(super) dst_subresource: VkImageSubresourceLayers,
        pub(super) dst_offset: VkOffset3D,
        pub(super) extent: VkExtent3D,
    }

    #[repr(C)]
    pub(super) struct VkSubmitInfo {
        pub(super) s_type: VkStructureType,
        pub(super) p_next: *const c_void,
        pub(super) wait_semaphore_count: u32,
        pub(super) p_wait_semaphores: *const VkSemaphore,
        pub(super) p_wait_dst_stage_mask: *const VkFlags,
        pub(super) command_buffer_count: u32,
        pub(super) p_command_buffers: *const VkCommandBuffer,
        pub(super) signal_semaphore_count: u32,
        pub(super) p_signal_semaphores: *const VkSemaphore,
    }

    // Vulkan function pointer types (matching vulkan_core.h PFN_vk* signatures).
    type PfnVkCreateInstance = unsafe extern "C" fn(
        *const VkInstanceCreateInfo,
        *const c_void,
        *mut VkInstance,
    ) -> VkResult;
    type PfnVkDestroyInstance = unsafe extern "C" fn(VkInstance, *const c_void);
    type PfnVkEnumeratePhysicalDevices =
        unsafe extern "C" fn(VkInstance, *mut u32, *mut VkPhysicalDevice) -> VkResult;
    type PfnVkGetPhysicalDeviceProperties2 =
        unsafe extern "C" fn(VkPhysicalDevice, *mut VkPhysicalDeviceProperties2);
    type PfnVkEnumerateDeviceExtensionProperties = unsafe extern "C" fn(
        VkPhysicalDevice,
        *const c_char,
        *mut u32,
        *mut VkExtensionProperties,
    ) -> VkResult;
    type PfnVkGetPhysicalDeviceQueueFamilyProperties =
        unsafe extern "C" fn(VkPhysicalDevice, *mut u32, *mut VkQueueFamilyProperties);
    type PfnVkGetPhysicalDeviceMemoryProperties =
        unsafe extern "C" fn(VkPhysicalDevice, *mut VkPhysicalDeviceMemoryProperties);
    type PfnVkGetPhysicalDeviceFormatProperties2 =
        unsafe extern "C" fn(VkPhysicalDevice, VkFormat, *mut VkFormatProperties2);
    type PfnVkGetPhysicalDeviceImageFormatProperties2 = unsafe extern "C" fn(
        VkPhysicalDevice,
        *const VkPhysicalDeviceImageFormatInfo2,
        *mut VkImageFormatProperties2,
    ) -> VkResult;
    type PfnVkCreateDevice = unsafe extern "C" fn(
        VkPhysicalDevice,
        *const VkDeviceCreateInfo,
        *const c_void,
        *mut VkDevice,
    ) -> VkResult;
    type PfnVkDestroyDevice = unsafe extern "C" fn(VkDevice, *const c_void);
    type PfnVkGetDeviceQueue = unsafe extern "C" fn(VkDevice, u32, u32, *mut VkQueue);
    type PfnVkDeviceWaitIdle = unsafe extern "C" fn(VkDevice) -> VkResult;
    type PfnVkCreateBuffer = unsafe extern "C" fn(
        VkDevice,
        *const VkBufferCreateInfo,
        *const c_void,
        *mut VkBuffer,
    ) -> VkResult;
    type PfnVkDestroyBuffer = unsafe extern "C" fn(VkDevice, VkBuffer, *const c_void);
    type PfnVkGetBufferMemoryRequirements =
        unsafe extern "C" fn(VkDevice, VkBuffer, *mut VkMemoryRequirements);
    type PfnVkBindBufferMemory =
        unsafe extern "C" fn(VkDevice, VkBuffer, VkDeviceMemory, VkDeviceSize) -> VkResult;
    type PfnVkCreateImage = unsafe extern "C" fn(
        VkDevice,
        *const VkImageCreateInfo,
        *const c_void,
        *mut VkImage,
    ) -> VkResult;
    type PfnVkDestroyImage = unsafe extern "C" fn(VkDevice, VkImage, *const c_void);
    type PfnVkGetImageMemoryRequirements =
        unsafe extern "C" fn(VkDevice, VkImage, *mut VkMemoryRequirements);
    type PfnVkGetImageMemoryRequirements2 = unsafe extern "C" fn(
        VkDevice,
        *const VkImageMemoryRequirementsInfo2,
        *mut VkMemoryRequirements2,
    );
    type PfnVkBindImageMemory =
        unsafe extern "C" fn(VkDevice, VkImage, VkDeviceMemory, VkDeviceSize) -> VkResult;
    type PfnVkBindImageMemory2 =
        unsafe extern "C" fn(VkDevice, u32, *const VkBindImageMemoryInfo) -> VkResult;
    type PfnVkCreateImageView = unsafe extern "C" fn(
        VkDevice,
        *const VkImageViewCreateInfo,
        *const c_void,
        *mut VkImageView,
    ) -> VkResult;
    type PfnVkDestroyImageView = unsafe extern "C" fn(VkDevice, VkImageView, *const c_void);
    type PfnVkAllocateMemory = unsafe extern "C" fn(
        VkDevice,
        *const VkMemoryAllocateInfo,
        *const c_void,
        *mut VkDeviceMemory,
    ) -> VkResult;
    type PfnVkFreeMemory = unsafe extern "C" fn(VkDevice, VkDeviceMemory, *const c_void);
    type PfnVkMapMemory = unsafe extern "C" fn(
        VkDevice,
        VkDeviceMemory,
        VkDeviceSize,
        VkDeviceSize,
        VkFlags,
        *mut *mut c_void,
    ) -> VkResult;
    type PfnVkUnmapMemory = unsafe extern "C" fn(VkDevice, VkDeviceMemory);
    type PfnVkGetMemoryFdKHR =
        unsafe extern "C" fn(VkDevice, *const VkMemoryGetFdInfoKHR, *mut c_int) -> VkResult;
    type PfnVkGetMemoryFdPropertiesKHR =
        unsafe extern "C" fn(VkDevice, VkFlags, c_int, *mut VkMemoryFdPropertiesKHR) -> VkResult;
    type PfnVkCreateSemaphore = unsafe extern "C" fn(
        VkDevice,
        *const VkSemaphoreCreateInfo,
        *const c_void,
        *mut VkSemaphore,
    ) -> VkResult;
    type PfnVkDestroySemaphore = unsafe extern "C" fn(VkDevice, VkSemaphore, *const c_void);
    type PfnVkGetSemaphoreFdKHR =
        unsafe extern "C" fn(VkDevice, *const VkSemaphoreGetFdInfoKHR, *mut c_int) -> VkResult;
    type PfnVkImportSemaphoreFdKHR =
        unsafe extern "C" fn(VkDevice, *const VkImportSemaphoreFdInfoKHR) -> VkResult;
    type PfnVkCreateFence = unsafe extern "C" fn(
        VkDevice,
        *const VkFenceCreateInfo,
        *const c_void,
        *mut VkFence,
    ) -> VkResult;
    type PfnVkDestroyFence = unsafe extern "C" fn(VkDevice, VkFence, *const c_void);
    type PfnVkWaitForFences =
        unsafe extern "C" fn(VkDevice, u32, *const VkFence, VkBool32, u64) -> VkResult;
    type PfnVkResetFences = unsafe extern "C" fn(VkDevice, u32, *const VkFence) -> VkResult;
    type PfnVkCreateSampler = unsafe extern "C" fn(
        VkDevice,
        *const VkSamplerCreateInfo,
        *const c_void,
        *mut VkSampler,
    ) -> VkResult;
    type PfnVkDestroySampler = unsafe extern "C" fn(VkDevice, VkSampler, *const c_void);
    type PfnVkCreateShaderModule = unsafe extern "C" fn(
        VkDevice,
        *const VkShaderModuleCreateInfo,
        *const c_void,
        *mut VkShaderModule,
    ) -> VkResult;
    type PfnVkDestroyShaderModule = unsafe extern "C" fn(VkDevice, VkShaderModule, *const c_void);
    type PfnVkCreateDescriptorSetLayout = unsafe extern "C" fn(
        VkDevice,
        *const VkDescriptorSetLayoutCreateInfo,
        *const c_void,
        *mut VkDescriptorSetLayout,
    ) -> VkResult;
    type PfnVkDestroyDescriptorSetLayout =
        unsafe extern "C" fn(VkDevice, VkDescriptorSetLayout, *const c_void);
    type PfnVkCreatePipelineLayout = unsafe extern "C" fn(
        VkDevice,
        *const VkPipelineLayoutCreateInfo,
        *const c_void,
        *mut VkPipelineLayout,
    ) -> VkResult;
    type PfnVkDestroyPipelineLayout =
        unsafe extern "C" fn(VkDevice, VkPipelineLayout, *const c_void);
    type PfnVkCreateComputePipelines = unsafe extern "C" fn(
        VkDevice,
        VkPipelineCache,
        u32,
        *const VkComputePipelineCreateInfo,
        *const c_void,
        *mut VkPipeline,
    ) -> VkResult;
    type PfnVkDestroyPipeline = unsafe extern "C" fn(VkDevice, VkPipeline, *const c_void);
    type PfnVkCreateDescriptorPool = unsafe extern "C" fn(
        VkDevice,
        *const VkDescriptorPoolCreateInfo,
        *const c_void,
        *mut VkDescriptorPool,
    ) -> VkResult;
    type PfnVkDestroyDescriptorPool =
        unsafe extern "C" fn(VkDevice, VkDescriptorPool, *const c_void);
    type PfnVkAllocateDescriptorSets = unsafe extern "C" fn(
        VkDevice,
        *const VkDescriptorSetAllocateInfo,
        *mut VkDescriptorSet,
    ) -> VkResult;
    type PfnVkUpdateDescriptorSets =
        unsafe extern "C" fn(VkDevice, u32, *const VkWriteDescriptorSet, u32, *const c_void);
    type PfnVkCreateCommandPool = unsafe extern "C" fn(
        VkDevice,
        *const VkCommandPoolCreateInfo,
        *const c_void,
        *mut VkCommandPool,
    ) -> VkResult;
    type PfnVkDestroyCommandPool = unsafe extern "C" fn(VkDevice, VkCommandPool, *const c_void);
    type PfnVkAllocateCommandBuffers = unsafe extern "C" fn(
        VkDevice,
        *const VkCommandBufferAllocateInfo,
        *mut VkCommandBuffer,
    ) -> VkResult;
    type PfnVkResetCommandBuffer = unsafe extern "C" fn(VkCommandBuffer, VkFlags) -> VkResult;
    type PfnVkBeginCommandBuffer =
        unsafe extern "C" fn(VkCommandBuffer, *const VkCommandBufferBeginInfo) -> VkResult;
    type PfnVkEndCommandBuffer = unsafe extern "C" fn(VkCommandBuffer) -> VkResult;
    type PfnVkCmdPipelineBarrier = unsafe extern "C" fn(
        VkCommandBuffer,
        VkFlags,
        VkFlags,
        VkFlags,
        u32,
        *const c_void,
        u32,
        *const VkBufferMemoryBarrier,
        u32,
        *const VkImageMemoryBarrier,
    );
    type PfnVkCmdCopyBufferToImage = unsafe extern "C" fn(
        VkCommandBuffer,
        VkBuffer,
        VkImage,
        u32,
        u32,
        *const VkBufferImageCopy,
    );
    type PfnVkCmdCopyImage =
        unsafe extern "C" fn(VkCommandBuffer, VkImage, u32, VkImage, u32, u32, *const VkImageCopy);
    type PfnVkCmdBindPipeline = unsafe extern "C" fn(VkCommandBuffer, u32, VkPipeline);
    type PfnVkCmdBindDescriptorSets = unsafe extern "C" fn(
        VkCommandBuffer,
        u32,
        VkPipelineLayout,
        u32,
        u32,
        *const VkDescriptorSet,
        u32,
        *const u32,
    );
    type PfnVkCmdPushConstants =
        unsafe extern "C" fn(VkCommandBuffer, VkPipelineLayout, VkFlags, u32, u32, *const c_void);
    type PfnVkCmdDispatch = unsafe extern "C" fn(VkCommandBuffer, u32, u32, u32);
    type PfnVkQueueSubmit =
        unsafe extern "C" fn(VkQueue, u32, *const VkSubmitInfo, VkFence) -> VkResult;

    struct VulkanLoader {
        _lib: *mut c_void,
        get_instance_proc_addr: PfnVkGetInstanceProcAddr,
        create_instance: PfnVkCreateInstance,
    }

    // SAFETY: `VulkanLoader` holds process-lifetime immutable function pointers from `libvulkan.so.1`
    // and is never unloaded.
    unsafe impl Send for VulkanLoader {}
    // SAFETY: Immutable function pointers are safe to share across threads.
    unsafe impl Sync for VulkanLoader {}

    #[derive(Clone)]
    enum CachedLoaderError {
        Library(String),
        Symbol(&'static str),
    }

    static VULKAN_LOADER: OnceLock<Result<VulkanLoader, CachedLoaderError>> = OnceLock::new();

    fn load_vulkan_loader() -> Result<&'static VulkanLoader, VulkanBridgeError> {
        match VULKAN_LOADER.get_or_init(open_libvulkan) {
            Ok(loader) => Ok(loader),
            Err(CachedLoaderError::Library(detail)) => {
                Err(VulkanBridgeError::LibraryUnavailable(detail.clone()))
            }
            Err(CachedLoaderError::Symbol(sym)) => Err(VulkanBridgeError::MissingSymbol(sym)),
        }
    }

    fn open_libvulkan() -> Result<VulkanLoader, CachedLoaderError> {
        // SAFETY: `c"libvulkan.so.1"` is NUL-terminated; `RTLD_LAZY | RTLD_LOCAL` avoids polluting
        // global symbols and the handle is retained for process lifetime (never `dlclose`d).
        let lib = unsafe {
            libc::dlopen(
                c"libvulkan.so.1".as_ptr(),
                libc::RTLD_LAZY | libc::RTLD_LOCAL,
            )
        };
        if lib.is_null() {
            // SAFETY: `dlerror` returns a thread-local NUL-terminated string or null.
            let err_ptr = unsafe { libc::dlerror() };
            let detail = if err_ptr.is_null() {
                "dlopen returned null".to_owned()
            } else {
                // SAFETY: `err_ptr` is non-null and NUL-terminated per POSIX `dlerror`.
                unsafe { CStr::from_ptr(err_ptr) }
                    .to_string_lossy()
                    .into_owned()
            };
            return Err(CachedLoaderError::Library(detail));
        }

        // SAFETY: `lib` is a live dlopen handle and `c"vkGetInstanceProcAddr"` is NUL-terminated.
        let sym = unsafe { libc::dlsym(lib, c"vkGetInstanceProcAddr".as_ptr()) };
        if sym.is_null() {
            return Err(CachedLoaderError::Symbol("vkGetInstanceProcAddr"));
        }
        // SAFETY: POSIX guarantees `dlsym` returns a function pointer convertible to
        // `PfnVkGetInstanceProcAddr` (pointer-sized).
        let get_instance_proc_addr: PfnVkGetInstanceProcAddr =
            unsafe { mem::transmute_copy::<*mut c_void, PfnVkGetInstanceProcAddr>(&sym) };

        // SAFETY: Querying global `vkCreateInstance` with a null `VkInstance` is mandated by Vulkan.
        let create_fn =
            unsafe { get_instance_proc_addr(ptr::null_mut(), c"vkCreateInstance".as_ptr()) }
                .ok_or(CachedLoaderError::Symbol("vkCreateInstance"))?;
        // SAFETY: Returned `PFN_vkVoidFunction` matches `PfnVkCreateInstance`.
        let create_instance: PfnVkCreateInstance =
            unsafe { mem::transmute_copy::<PfnVkVoidFunction, PfnVkCreateInstance>(&create_fn) };

        Ok(VulkanLoader {
            _lib: lib,
            get_instance_proc_addr,
            create_instance,
        })
    }

    fn load_instance_fn<T: Copy>(
        loader: &VulkanLoader,
        instance: VkInstance,
        name: &CStr,
        label: &'static str,
    ) -> Result<T, VulkanBridgeError> {
        // SAFETY: `instance` is a live `VkInstance` and `name` is NUL-terminated.
        let raw = unsafe { (loader.get_instance_proc_addr)(instance, name.as_ptr()) }
            .ok_or(VulkanBridgeError::MissingSymbol(label))?;
        // SAFETY: Caller requests the exact Vulkan function pointer type matching `name`.
        Ok(unsafe { mem::transmute_copy::<PfnVkVoidFunction, T>(&raw) })
    }

    fn load_device_fn<T: Copy>(
        get_device_proc_addr: PfnVkGetDeviceProcAddr,
        device: VkDevice,
        name: &CStr,
        label: &'static str,
    ) -> Result<T, VulkanBridgeError> {
        // SAFETY: `device` is a live `VkDevice` and `name` is NUL-terminated.
        let raw = unsafe { get_device_proc_addr(device, name.as_ptr()) }
            .ok_or(VulkanBridgeError::MissingSymbol(label))?;
        // SAFETY: Caller requests the exact Vulkan function pointer type matching `name`.
        Ok(unsafe { mem::transmute_copy::<PfnVkVoidFunction, T>(&raw) })
    }

    fn load_device_fn_opt<T: Copy>(
        get_device_proc_addr: PfnVkGetDeviceProcAddr,
        device: VkDevice,
        name: &CStr,
    ) -> Option<T> {
        // SAFETY: `device` is a live `VkDevice` and `name` is NUL-terminated.
        let raw = unsafe { get_device_proc_addr(device, name.as_ptr()) }?;
        // SAFETY: Caller requests the exact Vulkan function pointer type matching `name`.
        Some(unsafe { mem::transmute_copy::<PfnVkVoidFunction, T>(&raw) })
    }

    fn check_vk(operation: &'static str, code: VkResult) -> Result<(), VulkanBridgeError> {
        match code {
            VK_SUCCESS => Ok(()),
            VK_ERROR_DEVICE_LOST => Err(VulkanBridgeError::DeviceLost),
            VK_TIMEOUT => Err(VulkanBridgeError::Timeout),
            other => Err(VulkanBridgeError::Vulkan {
                operation,
                code: other,
            }),
        }
    }

    struct InstanceFns {
        enumerate_physical_devices: PfnVkEnumeratePhysicalDevices,
        get_physical_device_properties2: PfnVkGetPhysicalDeviceProperties2,
        enumerate_device_extension_properties: PfnVkEnumerateDeviceExtensionProperties,
        get_physical_device_queue_family_properties: PfnVkGetPhysicalDeviceQueueFamilyProperties,
        get_physical_device_memory_properties: PfnVkGetPhysicalDeviceMemoryProperties,
        get_physical_device_format_properties2: PfnVkGetPhysicalDeviceFormatProperties2,
        get_physical_device_image_format_properties2: PfnVkGetPhysicalDeviceImageFormatProperties2,
        create_device: PfnVkCreateDevice,
        get_device_proc_addr: PfnVkGetDeviceProcAddr,
    }

    #[derive(Clone)]
    enum CachedInstanceError {
        Library(String),
        Symbol(&'static str),
        DeviceLost,
        Timeout,
        Vulkan { operation: &'static str, code: i32 },
    }

    impl CachedInstanceError {
        fn from_bridge_error(err: VulkanBridgeError) -> Self {
            match err {
                VulkanBridgeError::LibraryUnavailable(detail) => Self::Library(detail),
                VulkanBridgeError::MissingSymbol(sym) => Self::Symbol(sym),
                VulkanBridgeError::DeviceLost => Self::DeviceLost,
                VulkanBridgeError::Timeout => Self::Timeout,
                VulkanBridgeError::Vulkan { operation, code } => Self::Vulkan { operation, code },
                other => Self::Library(other.to_string()),
            }
        }

        fn to_bridge_error(&self) -> VulkanBridgeError {
            match self {
                Self::Library(detail) => VulkanBridgeError::LibraryUnavailable(detail.clone()),
                Self::Symbol(sym) => VulkanBridgeError::MissingSymbol(sym),
                Self::DeviceLost => VulkanBridgeError::DeviceLost,
                Self::Timeout => VulkanBridgeError::Timeout,
                Self::Vulkan { operation, code } => VulkanBridgeError::Vulkan {
                    operation,
                    code: *code,
                },
            }
        }
    }

    struct VulkanInstance {
        handle: VkInstance,
        fns: InstanceFns,
    }

    // SAFETY: `VulkanInstance` is initialized once in a process-lifetime `OnceLock` and is never
    // destroyed via `vkDestroyInstance`. Per Vulkan 1.2 host-synchronization rules,
    // `vkEnumeratePhysicalDevices`, `vkGetPhysicalDevice*`, and `vkCreateDevice` do not externally
    // synchronize `VkInstance` or `VkPhysicalDevice`.
    unsafe impl Send for VulkanInstance {}
    // SAFETY: Same as `Send` above — all instance-level queries and device creation calls used on
    // the shared process-lifetime `VkInstance` are thread-safe under Vulkan 1.2.
    unsafe impl Sync for VulkanInstance {}

    // Cache a single process-lifetime `VkInstance` (matching Khronos guidance and avoiding the
    // NVIDIA Linux Vulkan ICD quirk that leaks `/dev/nvidiactl` + `/dev/dri/renderD*` FDs across
    // repeated `vkCreateInstance`/`vkDestroyInstance` cycles within one process).
    static VULKAN_INSTANCE: OnceLock<Result<VulkanInstance, CachedInstanceError>> = OnceLock::new();

    impl VulkanInstance {
        fn shared() -> Result<&'static Self, VulkanBridgeError> {
            match VULKAN_INSTANCE
                .get_or_init(|| Self::create().map_err(CachedInstanceError::from_bridge_error))
            {
                Ok(instance) => Ok(instance),
                Err(err) => Err(err.to_bridge_error()),
            }
        }

        fn create() -> Result<Self, VulkanBridgeError> {
            let loader = load_vulkan_loader()?;
            let app_info = VkApplicationInfo {
                s_type: VK_STRUCTURE_TYPE_APPLICATION_INFO,
                p_next: ptr::null(),
                p_application_name: c"tungstn-video-worker".as_ptr(),
                application_version: 1,
                p_engine_name: c"tungstn-nvenc-vulkan".as_ptr(),
                engine_version: 1,
                api_version: VK_API_VERSION_1_2,
            };
            let create_info = VkInstanceCreateInfo {
                s_type: VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                p_application_info: &app_info,
                enabled_layer_count: 0,
                pp_enabled_layer_names: ptr::null(),
                enabled_extension_count: 0,
                pp_enabled_extension_names: ptr::null(),
            };
            let mut handle: VkInstance = ptr::null_mut();
            // SAFETY: `create_info` and `app_info` remain live for the duration of `vkCreateInstance`.
            let rc = unsafe { (loader.create_instance)(&create_info, ptr::null(), &mut handle) };
            check_vk("vkCreateInstance", rc)?;
            if handle.is_null() {
                return Err(VulkanBridgeError::Vulkan {
                    operation: "vkCreateInstance",
                    code: -1,
                });
            }

            let destroy_instance: PfnVkDestroyInstance =
                load_instance_fn(loader, handle, c"vkDestroyInstance", "vkDestroyInstance")?;

            let load_all = || -> Result<InstanceFns, VulkanBridgeError> {
                Ok(InstanceFns {
                    enumerate_physical_devices: load_instance_fn(
                        loader,
                        handle,
                        c"vkEnumeratePhysicalDevices",
                        "vkEnumeratePhysicalDevices",
                    )?,
                    get_physical_device_properties2: load_instance_fn(
                        loader,
                        handle,
                        c"vkGetPhysicalDeviceProperties2",
                        "vkGetPhysicalDeviceProperties2",
                    )?,
                    enumerate_device_extension_properties: load_instance_fn(
                        loader,
                        handle,
                        c"vkEnumerateDeviceExtensionProperties",
                        "vkEnumerateDeviceExtensionProperties",
                    )?,
                    get_physical_device_queue_family_properties: load_instance_fn(
                        loader,
                        handle,
                        c"vkGetPhysicalDeviceQueueFamilyProperties",
                        "vkGetPhysicalDeviceQueueFamilyProperties",
                    )?,
                    get_physical_device_memory_properties: load_instance_fn(
                        loader,
                        handle,
                        c"vkGetPhysicalDeviceMemoryProperties",
                        "vkGetPhysicalDeviceMemoryProperties",
                    )?,
                    get_physical_device_format_properties2: load_instance_fn(
                        loader,
                        handle,
                        c"vkGetPhysicalDeviceFormatProperties2",
                        "vkGetPhysicalDeviceFormatProperties2",
                    )?,
                    get_physical_device_image_format_properties2: load_instance_fn(
                        loader,
                        handle,
                        c"vkGetPhysicalDeviceImageFormatProperties2",
                        "vkGetPhysicalDeviceImageFormatProperties2",
                    )?,
                    create_device: load_instance_fn(
                        loader,
                        handle,
                        c"vkCreateDevice",
                        "vkCreateDevice",
                    )?,
                    get_device_proc_addr: load_instance_fn(
                        loader,
                        handle,
                        c"vkGetDeviceProcAddr",
                        "vkGetDeviceProcAddr",
                    )?,
                })
            };

            match load_all() {
                Ok(fns) => Ok(Self { handle, fns }),
                Err(err) => {
                    // SAFETY: Clean up newly created instance before returning symbol error.
                    unsafe { destroy_instance(handle, ptr::null()) };
                    Err(err)
                }
            }
        }

        fn find_physical_device_by_uuid(
            &self,
            cuda_uuid: [u8; 16],
        ) -> Result<MatchedPhysicalDevice, VulkanBridgeError> {
            let mut count: u32 = 0;
            // SAFETY: Count-only enumeration call with null output pointer.
            let rc = unsafe {
                (self.fns.enumerate_physical_devices)(self.handle, &mut count, ptr::null_mut())
            };
            check_vk("vkEnumeratePhysicalDevices(count)", rc)?;
            if count == 0 {
                return Err(VulkanBridgeError::DeviceUuidNotFound);
            }
            let mut devices = vec![ptr::null_mut(); count as usize];
            // SAFETY: `devices` has `count` writable slots.
            let rc = unsafe {
                (self.fns.enumerate_physical_devices)(self.handle, &mut count, devices.as_mut_ptr())
            };
            if rc != VK_SUCCESS && rc != VK_INCOMPLETE {
                check_vk("vkEnumeratePhysicalDevices", rc)?;
            }
            devices.truncate(count as usize);

            // Heap-allocate large `VkPhysicalDeviceProperties2` once to avoid large stack frames.
            let mut props2: Box<VkPhysicalDeviceProperties2> =
                // SAFETY: All-zero initialization before populating `s_type` and `p_next`.
                unsafe { Box::new(mem::zeroed()) };

            for phys_dev in devices {
                if phys_dev.is_null() {
                    continue;
                }
                let extensions = self.enumerate_device_extensions(phys_dev)?;
                let has_drm_props = has_extension(&extensions, EXT_PHYSICAL_DEVICE_DRM);

                let mut drm_props = VkPhysicalDeviceDrmPropertiesEXT {
                    s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT,
                    p_next: ptr::null_mut(),
                    has_primary: 0,
                    has_render: 0,
                    primary_major: 0,
                    primary_minor: 0,
                    render_major: 0,
                    render_minor: 0,
                };
                let mut id_props = VkPhysicalDeviceIDProperties {
                    s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES,
                    p_next: if has_drm_props {
                        (&mut drm_props as *mut VkPhysicalDeviceDrmPropertiesEXT).cast()
                    } else {
                        ptr::null_mut()
                    },
                    device_uuid: [0; VK_UUID_SIZE],
                    driver_uuid: [0; VK_UUID_SIZE],
                    device_luid: [0; VK_LUID_SIZE],
                    device_node_mask: 0,
                    device_luid_valid: 0,
                };
                props2.s_type = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2;
                props2.p_next = (&mut id_props as *mut VkPhysicalDeviceIDProperties).cast();

                // SAFETY: `phys_dev` is valid and `props2 -> id_props (-> drm_props)` chain is live.
                unsafe { (self.fns.get_physical_device_properties2)(phys_dev, &mut *props2) };

                if props2.properties.api_version < VK_API_VERSION_1_2 {
                    continue;
                }
                if id_props.device_uuid != cuda_uuid {
                    continue;
                }

                let mut name_buf = props2.properties.device_name;
                name_buf[VK_MAX_PHYSICAL_DEVICE_NAME_SIZE - 1] = 0;
                // SAFETY: `name_buf` is guaranteed NUL-terminated at or before the last byte.
                let device_name = unsafe { CStr::from_ptr(name_buf.as_ptr()) }
                    .to_string_lossy()
                    .into_owned();
                let render_node = if has_drm_props
                    && drm_props.has_render != 0
                    && drm_props.render_minor >= 128
                {
                    Some(PathBuf::from(format!(
                        "/dev/dri/renderD{}",
                        drm_props.render_minor
                    )))
                } else {
                    None
                };

                return Ok(MatchedPhysicalDevice {
                    handle: phys_dev,
                    device_name,
                    render_node,
                    extensions,
                });
            }

            Err(VulkanBridgeError::DeviceUuidNotFound)
        }

        fn enumerate_device_extensions(
            &self,
            phys_dev: VkPhysicalDevice,
        ) -> Result<Vec<String>, VulkanBridgeError> {
            let mut count: u32 = 0;
            // SAFETY: Count-only query for device extensions on a valid `VkPhysicalDevice`.
            let rc = unsafe {
                (self.fns.enumerate_device_extension_properties)(
                    phys_dev,
                    ptr::null(),
                    &mut count,
                    ptr::null_mut(),
                )
            };
            check_vk("vkEnumerateDeviceExtensionProperties(count)", rc)?;
            if count == 0 {
                return Ok(Vec::new());
            }
            let mut raw = vec![
                VkExtensionProperties {
                    extension_name: [0; VK_MAX_EXTENSION_NAME_SIZE],
                    spec_version: 0,
                };
                count as usize
            ];
            // SAFETY: `raw` has `count` writable elements.
            let rc = unsafe {
                (self.fns.enumerate_device_extension_properties)(
                    phys_dev,
                    ptr::null(),
                    &mut count,
                    raw.as_mut_ptr(),
                )
            };
            if rc != VK_SUCCESS && rc != VK_INCOMPLETE {
                check_vk("vkEnumerateDeviceExtensionProperties", rc)?;
            }
            raw.truncate(count as usize);
            let mut names = Vec::with_capacity(raw.len());
            for mut ext in raw {
                ext.extension_name[VK_MAX_EXTENSION_NAME_SIZE - 1] = 0;
                // SAFETY: `extension_name` is guaranteed NUL-terminated.
                let name = unsafe { CStr::from_ptr(ext.extension_name.as_ptr()) }
                    .to_string_lossy()
                    .into_owned();
                names.push(name);
            }
            Ok(names)
        }

        fn query_dma_buf_modifiers_for_format(
            &self,
            phys_dev: VkPhysicalDevice,
            vk_format: VkFormat,
        ) -> Vec<VulkanDmaBufModifier> {
            let mut mod_list = VkDrmFormatModifierPropertiesListEXT {
                s_type: VK_STRUCTURE_TYPE_DRM_FORMAT_MODIFIER_PROPERTIES_LIST_EXT,
                p_next: ptr::null_mut(),
                drm_format_modifier_count: 0,
                p_drm_format_modifier_properties: ptr::null_mut(),
            };
            let mut fmt_props = VkFormatProperties2 {
                s_type: VK_STRUCTURE_TYPE_FORMAT_PROPERTIES_2,
                p_next: (&mut mod_list as *mut VkDrmFormatModifierPropertiesListEXT).cast(),
                format_properties: VkFormatProperties::default(),
            };
            // SAFETY: Count-only query for DRM format modifiers on a device advertising
            // `VK_EXT_image_drm_format_modifier`.
            unsafe {
                (self.fns.get_physical_device_format_properties2)(
                    phys_dev,
                    vk_format,
                    &mut fmt_props,
                );
            }
            let count = (mod_list.drm_format_modifier_count as usize).min(4_096);
            if count == 0 {
                return Vec::new();
            }

            let mut props = vec![VkDrmFormatModifierPropertiesEXT::default(); count];
            mod_list.drm_format_modifier_count = count as u32;
            mod_list.p_drm_format_modifier_properties = props.as_mut_ptr();
            // SAFETY: `props` has `count` writable elements; pointers remain valid across the call.
            unsafe {
                (self.fns.get_physical_device_format_properties2)(
                    phys_dev,
                    vk_format,
                    &mut fmt_props,
                );
            }
            let written = (mod_list.drm_format_modifier_count as usize).min(props.len());
            props.truncate(written);

            let raw_tuples: Vec<(u64, u32, u32)> = props
                .iter()
                .map(|prop| {
                    (
                        prop.drm_format_modifier,
                        prop.drm_format_modifier_plane_count,
                        prop.drm_format_modifier_tiling_features,
                    )
                })
                .collect();
            let candidates = filter_and_order_modifiers(&raw_tuples);

            candidates
                .into_iter()
                .filter_map(|mut candidate| {
                    if !self.supports_dma_buf_import_with_usage(
                        phys_dev,
                        vk_format,
                        candidate.value,
                        candidate.plane_count,
                        VK_IMAGE_USAGE_SAMPLED_BIT,
                    ) {
                        return None;
                    }
                    if candidate.supports_transfer_src {
                        candidate.supports_transfer_src = self.supports_dma_buf_import_with_usage(
                            phys_dev,
                            vk_format,
                            candidate.value,
                            candidate.plane_count,
                            VK_IMAGE_USAGE_TRANSFER_SRC_BIT,
                        );
                    }
                    Some(candidate)
                })
                .collect()
        }

        fn supports_dma_buf_import_with_usage(
            &self,
            phys_dev: VkPhysicalDevice,
            vk_format: VkFormat,
            modifier: u64,
            plane_count: u32,
            usage: VkFlags,
        ) -> bool {
            let try_flags = |flags: VkFlags| -> bool {
                let drm_info = VkPhysicalDeviceImageDrmFormatModifierInfoEXT {
                    s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_DRM_FORMAT_MODIFIER_INFO_EXT,
                    p_next: ptr::null(),
                    drm_format_modifier: modifier,
                    sharing_mode: VK_SHARING_MODE_EXCLUSIVE,
                    queue_family_index_count: 0,
                    p_queue_family_indices: ptr::null(),
                };
                let ext_info = VkPhysicalDeviceExternalImageFormatInfo {
                    s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_EXTERNAL_IMAGE_FORMAT_INFO,
                    p_next: (&drm_info as *const VkPhysicalDeviceImageDrmFormatModifierInfoEXT)
                        .cast(),
                    handle_type: VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
                };
                let fmt_info = VkPhysicalDeviceImageFormatInfo2 {
                    s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_IMAGE_FORMAT_INFO_2,
                    p_next: (&ext_info as *const VkPhysicalDeviceExternalImageFormatInfo).cast(),
                    format: vk_format,
                    image_type: VK_IMAGE_TYPE_2D,
                    tiling: VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT,
                    usage,
                    flags,
                };
                let mut ext_props = VkExternalImageFormatProperties {
                    s_type: VK_STRUCTURE_TYPE_EXTERNAL_IMAGE_FORMAT_PROPERTIES,
                    p_next: ptr::null_mut(),
                    external_memory_properties: VkExternalMemoryProperties::default(),
                };
                let mut img_props = VkImageFormatProperties2 {
                    s_type: VK_STRUCTURE_TYPE_IMAGE_FORMAT_PROPERTIES_2,
                    p_next: (&mut ext_props as *mut VkExternalImageFormatProperties).cast(),
                    image_format_properties: VkImageFormatProperties {
                        max_extent: VkExtent3D {
                            width: 0,
                            height: 0,
                            depth: 0,
                        },
                        max_mip_levels: 0,
                        max_array_layers: 0,
                        sample_counts: 0,
                        max_resource_size: 0,
                    },
                };
                // SAFETY: All `pNext` input and output chains remain live for the duration of the query.
                let rc = unsafe {
                    (self.fns.get_physical_device_image_format_properties2)(
                        phys_dev,
                        &fmt_info,
                        &mut img_props,
                    )
                };
                rc == VK_SUCCESS
                    && (ext_props
                        .external_memory_properties
                        .external_memory_features
                        & VK_EXTERNAL_MEMORY_FEATURE_IMPORTABLE_BIT)
                        != 0
            };

            if try_flags(0) {
                return true;
            }
            plane_count > 1 && try_flags(VK_IMAGE_CREATE_DISJOINT_BIT)
        }
    }

    struct MatchedPhysicalDevice {
        handle: VkPhysicalDevice,
        device_name: String,
        render_node: Option<PathBuf>,
        extensions: Vec<String>,
    }

    fn has_extension(extensions: &[String], target: &CStr) -> bool {
        let Ok(name) = target.to_str() else {
            return false;
        };
        extensions.iter().any(|ext| ext == name)
    }

    pub(super) fn probe_dma_buf_modifiers_inner(
        cuda_uuid: [u8; 16],
    ) -> Result<VulkanDmaBufInventory, VulkanBridgeError> {
        let instance = VulkanInstance::shared()?;
        let matched = instance.find_physical_device_by_uuid(cuda_uuid)?;

        let has_dma_buf = has_extension(&matched.extensions, EXT_EXTERNAL_MEMORY_DMA_BUF)
            && has_extension(&matched.extensions, EXT_IMAGE_DRM_FORMAT_MODIFIER)
            && has_extension(&matched.extensions, EXT_EXTERNAL_MEMORY_FD);
        if !has_dma_buf {
            return Ok(VulkanDmaBufInventory {
                device_name: Some(matched.device_name),
                render_node: matched.render_node,
                formats: Vec::new(),
            });
        }

        let bgra_mods =
            instance.query_dma_buf_modifiers_for_format(matched.handle, VK_FORMAT_B8G8R8A8_UNORM);
        let rgba_mods =
            instance.query_dma_buf_modifiers_for_format(matched.handle, VK_FORMAT_R8G8B8A8_UNORM);

        let mut formats = Vec::with_capacity(4);
        if !bgra_mods.is_empty() {
            formats.push(VulkanDmaBufFormatModifiers {
                format: RawPixelFormat::Bgrx,
                modifiers: bgra_mods.clone(),
            });
            formats.push(VulkanDmaBufFormatModifiers {
                format: RawPixelFormat::Bgra,
                modifiers: bgra_mods,
            });
        }
        if !rgba_mods.is_empty() {
            formats.push(VulkanDmaBufFormatModifiers {
                format: RawPixelFormat::Rgbx,
                modifiers: rgba_mods.clone(),
            });
            formats.push(VulkanDmaBufFormatModifiers {
                format: RawPixelFormat::Rgba,
                modifiers: rgba_mods,
            });
        }

        Ok(VulkanDmaBufInventory {
            device_name: Some(matched.device_name),
            render_node: matched.render_node,
            formats,
        })
    }

    struct DeviceFns {
        destroy_device: PfnVkDestroyDevice,
        get_device_queue: PfnVkGetDeviceQueue,
        device_wait_idle: PfnVkDeviceWaitIdle,
        create_buffer: PfnVkCreateBuffer,
        destroy_buffer: PfnVkDestroyBuffer,
        get_buffer_memory_requirements: PfnVkGetBufferMemoryRequirements,
        bind_buffer_memory: PfnVkBindBufferMemory,
        create_image: PfnVkCreateImage,
        destroy_image: PfnVkDestroyImage,
        get_image_memory_requirements: PfnVkGetImageMemoryRequirements,
        get_image_memory_requirements2: PfnVkGetImageMemoryRequirements2,
        bind_image_memory: PfnVkBindImageMemory,
        bind_image_memory2: PfnVkBindImageMemory2,
        create_image_view: PfnVkCreateImageView,
        destroy_image_view: PfnVkDestroyImageView,
        allocate_memory: PfnVkAllocateMemory,
        free_memory: PfnVkFreeMemory,
        map_memory: PfnVkMapMemory,
        unmap_memory: PfnVkUnmapMemory,
        get_memory_fd_khr: PfnVkGetMemoryFdKHR,
        get_memory_fd_properties_khr: Option<PfnVkGetMemoryFdPropertiesKHR>,
        create_semaphore: PfnVkCreateSemaphore,
        destroy_semaphore: PfnVkDestroySemaphore,
        get_semaphore_fd_khr: PfnVkGetSemaphoreFdKHR,
        import_semaphore_fd_khr: PfnVkImportSemaphoreFdKHR,
        create_fence: PfnVkCreateFence,
        destroy_fence: PfnVkDestroyFence,
        wait_for_fences: PfnVkWaitForFences,
        reset_fences: PfnVkResetFences,
        create_sampler: PfnVkCreateSampler,
        destroy_sampler: PfnVkDestroySampler,
        create_shader_module: PfnVkCreateShaderModule,
        destroy_shader_module: PfnVkDestroyShaderModule,
        create_descriptor_set_layout: PfnVkCreateDescriptorSetLayout,
        destroy_descriptor_set_layout: PfnVkDestroyDescriptorSetLayout,
        create_pipeline_layout: PfnVkCreatePipelineLayout,
        destroy_pipeline_layout: PfnVkDestroyPipelineLayout,
        create_compute_pipelines: PfnVkCreateComputePipelines,
        destroy_pipeline: PfnVkDestroyPipeline,
        create_descriptor_pool: PfnVkCreateDescriptorPool,
        destroy_descriptor_pool: PfnVkDestroyDescriptorPool,
        allocate_descriptor_sets: PfnVkAllocateDescriptorSets,
        update_descriptor_sets: PfnVkUpdateDescriptorSets,
        create_command_pool: PfnVkCreateCommandPool,
        destroy_command_pool: PfnVkDestroyCommandPool,
        allocate_command_buffers: PfnVkAllocateCommandBuffers,
        reset_command_buffer: PfnVkResetCommandBuffer,
        begin_command_buffer: PfnVkBeginCommandBuffer,
        end_command_buffer: PfnVkEndCommandBuffer,
        cmd_pipeline_barrier: PfnVkCmdPipelineBarrier,
        cmd_copy_buffer_to_image: PfnVkCmdCopyBufferToImage,
        cmd_copy_image: PfnVkCmdCopyImage,
        cmd_bind_pipeline: PfnVkCmdBindPipeline,
        cmd_bind_descriptor_sets: PfnVkCmdBindDescriptorSets,
        cmd_push_constants: PfnVkCmdPushConstants,
        cmd_dispatch: PfnVkCmdDispatch,
        queue_submit: PfnVkQueueSubmit,
    }

    impl DeviceFns {
        fn load(
            get_device_proc_addr: PfnVkGetDeviceProcAddr,
            device: VkDevice,
        ) -> Result<Self, VulkanBridgeError> {
            Ok(Self {
                destroy_device: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyDevice",
                    "vkDestroyDevice",
                )?,
                get_device_queue: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkGetDeviceQueue",
                    "vkGetDeviceQueue",
                )?,
                device_wait_idle: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDeviceWaitIdle",
                    "vkDeviceWaitIdle",
                )?,
                create_buffer: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateBuffer",
                    "vkCreateBuffer",
                )?,
                destroy_buffer: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyBuffer",
                    "vkDestroyBuffer",
                )?,
                get_buffer_memory_requirements: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkGetBufferMemoryRequirements",
                    "vkGetBufferMemoryRequirements",
                )?,
                bind_buffer_memory: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkBindBufferMemory",
                    "vkBindBufferMemory",
                )?,
                create_image: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateImage",
                    "vkCreateImage",
                )?,
                destroy_image: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyImage",
                    "vkDestroyImage",
                )?,
                get_image_memory_requirements: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkGetImageMemoryRequirements",
                    "vkGetImageMemoryRequirements",
                )?,
                get_image_memory_requirements2: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkGetImageMemoryRequirements2",
                    "vkGetImageMemoryRequirements2",
                )?,
                bind_image_memory: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkBindImageMemory",
                    "vkBindImageMemory",
                )?,
                bind_image_memory2: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkBindImageMemory2",
                    "vkBindImageMemory2",
                )?,
                create_image_view: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateImageView",
                    "vkCreateImageView",
                )?,
                destroy_image_view: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyImageView",
                    "vkDestroyImageView",
                )?,
                allocate_memory: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkAllocateMemory",
                    "vkAllocateMemory",
                )?,
                free_memory: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkFreeMemory",
                    "vkFreeMemory",
                )?,
                map_memory: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkMapMemory",
                    "vkMapMemory",
                )?,
                unmap_memory: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkUnmapMemory",
                    "vkUnmapMemory",
                )?,
                get_memory_fd_khr: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkGetMemoryFdKHR",
                    "vkGetMemoryFdKHR",
                )?,
                get_memory_fd_properties_khr: load_device_fn_opt(
                    get_device_proc_addr,
                    device,
                    c"vkGetMemoryFdPropertiesKHR",
                ),
                create_semaphore: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateSemaphore",
                    "vkCreateSemaphore",
                )?,
                destroy_semaphore: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroySemaphore",
                    "vkDestroySemaphore",
                )?,
                get_semaphore_fd_khr: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkGetSemaphoreFdKHR",
                    "vkGetSemaphoreFdKHR",
                )?,
                import_semaphore_fd_khr: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkImportSemaphoreFdKHR",
                    "vkImportSemaphoreFdKHR",
                )?,
                create_fence: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateFence",
                    "vkCreateFence",
                )?,
                destroy_fence: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyFence",
                    "vkDestroyFence",
                )?,
                wait_for_fences: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkWaitForFences",
                    "vkWaitForFences",
                )?,
                reset_fences: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkResetFences",
                    "vkResetFences",
                )?,
                create_sampler: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateSampler",
                    "vkCreateSampler",
                )?,
                destroy_sampler: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroySampler",
                    "vkDestroySampler",
                )?,
                create_shader_module: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateShaderModule",
                    "vkCreateShaderModule",
                )?,
                destroy_shader_module: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyShaderModule",
                    "vkDestroyShaderModule",
                )?,
                create_descriptor_set_layout: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateDescriptorSetLayout",
                    "vkCreateDescriptorSetLayout",
                )?,
                destroy_descriptor_set_layout: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyDescriptorSetLayout",
                    "vkDestroyDescriptorSetLayout",
                )?,
                create_pipeline_layout: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreatePipelineLayout",
                    "vkCreatePipelineLayout",
                )?,
                destroy_pipeline_layout: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyPipelineLayout",
                    "vkDestroyPipelineLayout",
                )?,
                create_compute_pipelines: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateComputePipelines",
                    "vkCreateComputePipelines",
                )?,
                destroy_pipeline: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyPipeline",
                    "vkDestroyPipeline",
                )?,
                create_descriptor_pool: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateDescriptorPool",
                    "vkCreateDescriptorPool",
                )?,
                destroy_descriptor_pool: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyDescriptorPool",
                    "vkDestroyDescriptorPool",
                )?,
                allocate_descriptor_sets: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkAllocateDescriptorSets",
                    "vkAllocateDescriptorSets",
                )?,
                update_descriptor_sets: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkUpdateDescriptorSets",
                    "vkUpdateDescriptorSets",
                )?,
                create_command_pool: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCreateCommandPool",
                    "vkCreateCommandPool",
                )?,
                destroy_command_pool: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkDestroyCommandPool",
                    "vkDestroyCommandPool",
                )?,
                allocate_command_buffers: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkAllocateCommandBuffers",
                    "vkAllocateCommandBuffers",
                )?,
                reset_command_buffer: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkResetCommandBuffer",
                    "vkResetCommandBuffer",
                )?,
                begin_command_buffer: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkBeginCommandBuffer",
                    "vkBeginCommandBuffer",
                )?,
                end_command_buffer: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkEndCommandBuffer",
                    "vkEndCommandBuffer",
                )?,
                cmd_pipeline_barrier: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdPipelineBarrier",
                    "vkCmdPipelineBarrier",
                )?,
                cmd_copy_buffer_to_image: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdCopyBufferToImage",
                    "vkCmdCopyBufferToImage",
                )?,
                cmd_copy_image: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdCopyImage",
                    "vkCmdCopyImage",
                )?,
                cmd_bind_pipeline: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdBindPipeline",
                    "vkCmdBindPipeline",
                )?,
                cmd_bind_descriptor_sets: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdBindDescriptorSets",
                    "vkCmdBindDescriptorSets",
                )?,
                cmd_push_constants: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdPushConstants",
                    "vkCmdPushConstants",
                )?,
                cmd_dispatch: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkCmdDispatch",
                    "vkCmdDispatch",
                )?,
                queue_submit: load_device_fn(
                    get_device_proc_addr,
                    device,
                    c"vkQueueSubmit",
                    "vkQueueSubmit",
                )?,
            })
        }
    }

    const MAX_CACHED_DMA_BUF_IMPORTS: usize = 12;
    const DMA_BUF_CACHE_STALE_FRAMES: u64 = 180;

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct DmaBufImportKey {
        width: u32,
        height: u32,
        vk_format: VkFormat,
        modifier: u64,
        stage_linear: bool,
        disjoint: bool,
        alpha_swizzle_one: bool,
        planes: Vec<(u32, u32, usize)>,
        objects: Vec<(u64, u64)>,
    }

    struct CachedDmaBufImport {
        key: DmaBufImportKey,
        image: VkImage,
        image_view: VkImageView,
        memories: Vec<VkDeviceMemory>,
        _pinned_fds: Vec<OwnedFd>,
        last_used_seq: u64,
    }

    struct LinearDmaBufStaging {
        src_width: u32,
        src_height: u32,
        format: RawPixelFormat,
        image: VkImage,
        image_memory: VkDeviceMemory,
        image_view: VkImageView,
    }

    struct InFlightDmaBuf {
        image_view: VkImageView,
        image: VkImage,
        memories: Vec<VkDeviceMemory>,
        temp_semaphores: Vec<VkSemaphore>,
    }

    struct AsyncTransferContext {
        queue_family_index: u32,
        queue: VkQueue,
        command_pool: VkCommandPool,
    }

    struct Nv12RingSlot {
        nv12_buffer: VkBuffer,
        nv12_memory: VkDeviceMemory,
        vk_semaphore: VkSemaphore,
        descriptor_set: VkDescriptorSet,
        cmd_buf: VkCommandBuffer,
        fence: VkFence,
        fence_in_flight: bool,
        transfer_cmd_buf: VkCommandBuffer,
        transfer_done_sem: VkSemaphore,
        transfer_fence: VkFence,
        transfer_fence_in_flight: bool,
        in_flight_dma_buf: Option<InFlightDmaBuf>,
    }

    struct ShmStaging {
        src_width: u32,
        src_height: u32,
        format: RawPixelFormat,
        staging_buffer: VkBuffer,
        staging_memory: VkDeviceMemory,
        mapped_ptr: *mut u8,
        staging_size: usize,
        image: VkImage,
        image_memory: VkDeviceMemory,
        image_view: VkImageView,
    }

    pub(super) struct VulkanBridgeInner {
        device_name: String,
        render_node: Option<PathBuf>,
        supports_dma_buf_import: bool,
        supported_bgra_modifiers: Vec<VulkanDmaBufModifier>,
        supported_rgba_modifiers: Vec<VulkanDmaBufModifier>,
        external_queue_family: u32,
        queue_family_index: u32,
        mem_props: Box<VkPhysicalDeviceMemoryProperties>,
        device: VkDevice,
        fns: DeviceFns,
        queue: VkQueue,
        transfer: Option<AsyncTransferContext>,
        sampler: VkSampler,
        shader_module: VkShaderModule,
        descriptor_set_layout: VkDescriptorSetLayout,
        pipeline_layout: VkPipelineLayout,
        pipeline: VkPipeline,
        descriptor_pool: VkDescriptorPool,
        command_pool: VkCommandPool,
        slots: Vec<Nv12RingSlot>,
        dma_buf_cache: Vec<CachedDmaBufImport>,
        dma_buf_seq: u64,
        linear_staging: [Option<LinearDmaBufStaging>; NV12_RING_SLOTS],
        shm_staging: Option<ShmStaging>,
        last_shm_slot: Option<usize>,
        explicit_sync_supported: bool,
        poisoned: bool,
    }

    // SAFETY: `VulkanBridgeInner` is exclusively owned by the single capture/encode thread that
    // drives Vulkan queue submissions; moving ownership across threads at startup is valid in Vulkan.
    unsafe impl Send for VulkanBridgeInner {}

    impl VulkanBridgeInner {
        pub(super) fn create(
            cuda_ctx: &CudaContext,
            nv12_size: u64,
        ) -> Result<
            (
                Self,
                [CudaExternalMemory; NV12_RING_SLOTS],
                [CudaExternalSemaphore; NV12_RING_SLOTS],
            ),
            VulkanBridgeError,
        > {
            let instance = VulkanInstance::shared()?;
            let matched = instance.find_physical_device_by_uuid(cuda_ctx.uuid())?;

            if !has_extension(&matched.extensions, EXT_EXTERNAL_MEMORY_FD) {
                return Err(VulkanBridgeError::MissingRequiredExtension(
                    "VK_KHR_external_memory_fd",
                ));
            }
            if !has_extension(&matched.extensions, EXT_EXTERNAL_SEMAPHORE_FD) {
                return Err(VulkanBridgeError::MissingRequiredExtension(
                    "VK_KHR_external_semaphore_fd",
                ));
            }

            let mut enabled_extensions: Vec<*const c_char> = vec![
                EXT_EXTERNAL_MEMORY_FD.as_ptr(),
                EXT_EXTERNAL_SEMAPHORE_FD.as_ptr(),
            ];
            let supports_dma_buf_import =
                has_extension(&matched.extensions, EXT_EXTERNAL_MEMORY_DMA_BUF)
                    && has_extension(&matched.extensions, EXT_IMAGE_DRM_FORMAT_MODIFIER);
            if supports_dma_buf_import {
                enabled_extensions.push(EXT_EXTERNAL_MEMORY_DMA_BUF.as_ptr());
                enabled_extensions.push(EXT_IMAGE_DRM_FORMAT_MODIFIER.as_ptr());
            }
            let has_queue_foreign = has_extension(&matched.extensions, EXT_QUEUE_FAMILY_FOREIGN);
            if has_queue_foreign {
                enabled_extensions.push(EXT_QUEUE_FAMILY_FOREIGN.as_ptr());
            }
            let external_queue_family = if has_queue_foreign {
                VK_QUEUE_FAMILY_FOREIGN_EXT
            } else {
                VK_QUEUE_FAMILY_EXTERNAL
            };

            let (queue_family_index, transfer_qf) =
                select_queue_families(instance, matched.handle)?;
            let mut mem_props: Box<VkPhysicalDeviceMemoryProperties> =
                // SAFETY: All-zero initialization before driver populates memory properties.
                unsafe { Box::new(mem::zeroed()) };
            // SAFETY: `matched.handle` is valid and `mem_props` is writable storage.
            unsafe {
                (instance.fns.get_physical_device_memory_properties)(
                    matched.handle,
                    &mut *mem_props,
                );
            }

            let queue_priority: f32 = 1.0;
            let mut queue_infos = Vec::with_capacity(2);
            queue_infos.push(VkDeviceQueueCreateInfo {
                s_type: VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                queue_family_index,
                queue_count: 1,
                p_queue_priorities: &queue_priority,
            });
            if let Some(xfer_qf) = transfer_qf {
                queue_infos.push(VkDeviceQueueCreateInfo {
                    s_type: VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
                    p_next: ptr::null(),
                    flags: 0,
                    queue_family_index: xfer_qf,
                    queue_count: 1,
                    p_queue_priorities: &queue_priority,
                });
            }
            let device_info = VkDeviceCreateInfo {
                s_type: VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                queue_create_info_count: queue_infos.len() as u32,
                p_queue_create_infos: queue_infos.as_ptr(),
                enabled_layer_count: 0,
                pp_enabled_layer_names: ptr::null(),
                enabled_extension_count: enabled_extensions.len() as u32,
                pp_enabled_extension_names: enabled_extensions.as_ptr(),
                p_enabled_features: ptr::null(),
            };
            let mut device: VkDevice = ptr::null_mut();
            // SAFETY: `matched.handle` and `device_info` are valid for the duration of `vkCreateDevice`.
            let rc = unsafe {
                (instance.fns.create_device)(matched.handle, &device_info, ptr::null(), &mut device)
            };
            check_vk("vkCreateDevice", rc)?;

            let fns = match DeviceFns::load(instance.fns.get_device_proc_addr, device) {
                Ok(fns) => fns,
                Err(err) => {
                    if let Some(destroy_fn) = load_device_fn_opt::<PfnVkDestroyDevice>(
                        instance.fns.get_device_proc_addr,
                        device,
                        c"vkDestroyDevice",
                    ) {
                        // SAFETY: Clean up newly created device on symbol lookup failure.
                        unsafe { destroy_fn(device, ptr::null()) };
                    }
                    return Err(err);
                }
            };

            let mut queue: VkQueue = ptr::null_mut();
            // SAFETY: Queue index 0 was requested for `queue_family_index`.
            unsafe { (fns.get_device_queue)(device, queue_family_index, 0, &mut queue) };

            let transfer = transfer_qf.map(|xfer_qf| {
                let mut xfer_queue: VkQueue = ptr::null_mut();
                // SAFETY: Queue index 0 was requested for `xfer_qf`.
                unsafe { (fns.get_device_queue)(device, xfer_qf, 0, &mut xfer_queue) };
                AsyncTransferContext {
                    queue_family_index: xfer_qf,
                    queue: xfer_queue,
                    command_pool: 0,
                }
            });

            let (supported_bgra_modifiers, supported_rgba_modifiers) = if supports_dma_buf_import {
                (
                    instance.query_dma_buf_modifiers_for_format(
                        matched.handle,
                        VK_FORMAT_B8G8R8A8_UNORM,
                    ),
                    instance.query_dma_buf_modifiers_for_format(
                        matched.handle,
                        VK_FORMAT_R8G8B8A8_UNORM,
                    ),
                )
            } else {
                (Vec::new(), Vec::new())
            };

            let mut inner = Self {
                device_name: matched.device_name,
                render_node: matched.render_node,
                supports_dma_buf_import: supports_dma_buf_import
                    && fns.get_memory_fd_properties_khr.is_some(),
                supported_bgra_modifiers,
                supported_rgba_modifiers,
                external_queue_family,
                queue_family_index,
                mem_props,
                device,
                fns,
                queue,
                transfer,
                sampler: 0,
                shader_module: 0,
                descriptor_set_layout: 0,
                pipeline_layout: 0,
                pipeline: 0,
                descriptor_pool: 0,
                command_pool: 0,
                slots: Vec::with_capacity(NV12_RING_SLOTS),
                dma_buf_cache: Vec::with_capacity(MAX_CACHED_DMA_BUF_IMPORTS),
                dma_buf_seq: 0,
                linear_staging: [const { None }; NV12_RING_SLOTS],
                shm_staging: None,
                last_shm_slot: None,
                explicit_sync_supported: true,
                poisoned: false,
            };

            // Initialize static pipeline objects and the 4-slot NV12 CUDA-interop ring; if any step
            // fails, `Drop` cleans up all already-created handles in strict reverse order.
            inner.init_compute_pipeline()?;
            let (cuda_memories, cuda_semaphores) = inner.init_nv12_ring(cuda_ctx, nv12_size)?;
            if let Some(xfer) = inner.transfer.as_ref() {
                tracing::info!(
                    device = inner.device_name,
                    compute_qf = inner.queue_family_index,
                    transfer_qf = xfer.queue_family_index,
                    "enabled dedicated Vulkan async transfer queue for linear DMA-BUF staging"
                );
            }
            Ok((inner, cuda_memories, cuda_semaphores))
        }

        pub(super) fn device_name(&self) -> &str {
            &self.device_name
        }

        pub(super) fn render_node(&self) -> Option<&Path> {
            self.render_node.as_deref()
        }

        pub(super) const fn supports_dma_buf_import(&self) -> bool {
            self.supports_dma_buf_import
        }

        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }

        fn init_compute_pipeline(&mut self) -> Result<(), VulkanBridgeError> {
            // 1. Linear clamp-to-edge sampler.
            let sampler_info = VkSamplerCreateInfo {
                s_type: VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                mag_filter: VK_FILTER_LINEAR,
                min_filter: VK_FILTER_LINEAR,
                mipmap_mode: VK_SAMPLER_MIPMAP_MODE_NEAREST,
                address_mode_u: VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
                address_mode_v: VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
                address_mode_w: VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
                mip_lod_bias: 0.0,
                anisotropy_enable: VK_FALSE,
                max_anisotropy: 1.0,
                compare_enable: VK_FALSE,
                compare_op: 0,
                min_lod: 0.0,
                max_lod: 0.0,
                border_color: VK_BORDER_COLOR_FLOAT_TRANSPARENT_BLACK,
                unnormalized_coordinates: VK_FALSE,
            };
            // SAFETY: `self.device` and `sampler_info` are valid.
            let rc = unsafe {
                (self.fns.create_sampler)(
                    self.device,
                    &sampler_info,
                    ptr::null(),
                    &mut self.sampler,
                )
            };
            check_vk("vkCreateSampler", rc)?;

            // 2. Shader module from validated embedded SPIR-V words.
            let shader_info = VkShaderModuleCreateInfo {
                s_type: VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                code_size: std::mem::size_of_val(RGB_TO_NV12_SPV),
                p_code: RGB_TO_NV12_SPV.as_ptr(),
            };
            // SAFETY: `RGB_TO_NV12_SPV` is 4-byte-aligned static SPIR-V with valid `code_size`.
            let rc = unsafe {
                (self.fns.create_shader_module)(
                    self.device,
                    &shader_info,
                    ptr::null(),
                    &mut self.shader_module,
                )
            };
            check_vk("vkCreateShaderModule", rc)?;

            // 3. Descriptor set layout: binding 0 = combined image sampler, binding 1 = storage buffer.
            let bindings = [
                VkDescriptorSetLayoutBinding {
                    binding: 0,
                    descriptor_type: VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
                    descriptor_count: 1,
                    stage_flags: VK_SHADER_STAGE_COMPUTE_BIT,
                    p_immutable_samplers: ptr::null(),
                },
                VkDescriptorSetLayoutBinding {
                    binding: 1,
                    descriptor_type: VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,
                    descriptor_count: 1,
                    stage_flags: VK_SHADER_STAGE_COMPUTE_BIT,
                    p_immutable_samplers: ptr::null(),
                },
            ];
            let dsl_info = VkDescriptorSetLayoutCreateInfo {
                s_type: VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                binding_count: bindings.len() as u32,
                p_bindings: bindings.as_ptr(),
            };
            // SAFETY: `bindings` outlives `vkCreateDescriptorSetLayout`.
            let rc = unsafe {
                (self.fns.create_descriptor_set_layout)(
                    self.device,
                    &dsl_info,
                    ptr::null(),
                    &mut self.descriptor_set_layout,
                )
            };
            check_vk("vkCreateDescriptorSetLayout", rc)?;

            // 4. Pipeline layout with 28-byte push constants matching `rgb_to_nv12.comp`.
            let push_range = VkPushConstantRange {
                stage_flags: VK_SHADER_STAGE_COMPUTE_BIT,
                offset: 0,
                size: size_of::<PushConstants>() as u32,
            };
            let pl_info = VkPipelineLayoutCreateInfo {
                s_type: VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                set_layout_count: 1,
                p_set_layouts: &self.descriptor_set_layout,
                push_constant_range_count: 1,
                p_push_constant_ranges: &push_range,
            };
            // SAFETY: `self.descriptor_set_layout` and `push_range` are valid.
            let rc = unsafe {
                (self.fns.create_pipeline_layout)(
                    self.device,
                    &pl_info,
                    ptr::null(),
                    &mut self.pipeline_layout,
                )
            };
            check_vk("vkCreatePipelineLayout", rc)?;

            // 5. Compute pipeline.
            let pipeline_info = VkComputePipelineCreateInfo {
                s_type: VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                stage: VkPipelineShaderStageCreateInfo {
                    s_type: VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO,
                    p_next: ptr::null(),
                    flags: 0,
                    stage: VK_SHADER_STAGE_COMPUTE_BIT,
                    module: self.shader_module,
                    p_name: c"main".as_ptr(),
                    p_specialization_info: ptr::null(),
                },
                layout: self.pipeline_layout,
                base_pipeline_handle: 0,
                base_pipeline_index: -1,
            };
            // SAFETY: Shader module and pipeline layout are live; entry point `main` is valid.
            let rc = unsafe {
                (self.fns.create_compute_pipelines)(
                    self.device,
                    0,
                    1,
                    &pipeline_info,
                    ptr::null(),
                    &mut self.pipeline,
                )
            };
            check_vk("vkCreateComputePipelines", rc)?;

            // 6. Descriptor pool for the 4 ring slots.
            let pool_sizes = [
                VkDescriptorPoolSize {
                    descriptor_type: VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
                    descriptor_count: NV12_RING_SLOTS as u32,
                },
                VkDescriptorPoolSize {
                    descriptor_type: VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,
                    descriptor_count: NV12_RING_SLOTS as u32,
                },
            ];
            let pool_info = VkDescriptorPoolCreateInfo {
                s_type: VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                max_sets: NV12_RING_SLOTS as u32,
                pool_size_count: pool_sizes.len() as u32,
                p_pool_sizes: pool_sizes.as_ptr(),
            };
            // SAFETY: `pool_sizes` remains live across `vkCreateDescriptorPool`.
            let rc = unsafe {
                (self.fns.create_descriptor_pool)(
                    self.device,
                    &pool_info,
                    ptr::null(),
                    &mut self.descriptor_pool,
                )
            };
            check_vk("vkCreateDescriptorPool", rc)?;

            // 7. Resettable command pool for per-slot primary command buffers.
            let cmd_pool_info = VkCommandPoolCreateInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
                p_next: ptr::null(),
                flags: VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT,
                queue_family_index: self.queue_family_index,
            };
            // SAFETY: `self.queue_family_index` is valid on `self.device`.
            let rc = unsafe {
                (self.fns.create_command_pool)(
                    self.device,
                    &cmd_pool_info,
                    ptr::null(),
                    &mut self.command_pool,
                )
            };
            check_vk("vkCreateCommandPool", rc)?;

            if let Some(xfer) = self.transfer.as_mut() {
                let xfer_pool_info = VkCommandPoolCreateInfo {
                    s_type: VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
                    p_next: ptr::null(),
                    flags: VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT,
                    queue_family_index: xfer.queue_family_index,
                };
                // SAFETY: `xfer.queue_family_index` is valid on `self.device`.
                let rc = unsafe {
                    (self.fns.create_command_pool)(
                        self.device,
                        &xfer_pool_info,
                        ptr::null(),
                        &mut xfer.command_pool,
                    )
                };
                check_vk("vkCreateCommandPool(transfer)", rc)?;
            }
            Ok(())
        }

        fn init_nv12_ring(
            &mut self,
            cuda_ctx: &CudaContext,
            nv12_size: u64,
        ) -> Result<
            (
                [CudaExternalMemory; NV12_RING_SLOTS],
                [CudaExternalSemaphore; NV12_RING_SLOTS],
            ),
            VulkanBridgeError,
        > {
            let set_layouts = [self.descriptor_set_layout; NV12_RING_SLOTS];
            let alloc_sets = VkDescriptorSetAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
                p_next: ptr::null(),
                descriptor_pool: self.descriptor_pool,
                descriptor_set_count: NV12_RING_SLOTS as u32,
                p_set_layouts: set_layouts.as_ptr(),
            };
            let mut descriptor_sets = [0_u64; NV12_RING_SLOTS];
            // SAFETY: `descriptor_sets` has `NV12_RING_SLOTS` writable elements.
            let rc = unsafe {
                (self.fns.allocate_descriptor_sets)(
                    self.device,
                    &alloc_sets,
                    descriptor_sets.as_mut_ptr(),
                )
            };
            check_vk("vkAllocateDescriptorSets", rc)?;

            let alloc_cmds = VkCommandBufferAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
                p_next: ptr::null(),
                command_pool: self.command_pool,
                level: VK_COMMAND_BUFFER_LEVEL_PRIMARY,
                command_buffer_count: NV12_RING_SLOTS as u32,
            };
            let mut cmd_bufs = [ptr::null_mut(); NV12_RING_SLOTS];
            // SAFETY: `cmd_bufs` has `NV12_RING_SLOTS` writable elements.
            let rc = unsafe {
                (self.fns.allocate_command_buffers)(self.device, &alloc_cmds, cmd_bufs.as_mut_ptr())
            };
            check_vk("vkAllocateCommandBuffers", rc)?;

            let mut transfer_cmd_bufs = [ptr::null_mut(); NV12_RING_SLOTS];
            if let Some(xfer) = self.transfer.as_ref() {
                let alloc_xfer_cmds = VkCommandBufferAllocateInfo {
                    s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
                    p_next: ptr::null(),
                    command_pool: xfer.command_pool,
                    level: VK_COMMAND_BUFFER_LEVEL_PRIMARY,
                    command_buffer_count: NV12_RING_SLOTS as u32,
                };
                // SAFETY: `transfer_cmd_bufs` has `NV12_RING_SLOTS` writable elements.
                let rc = unsafe {
                    (self.fns.allocate_command_buffers)(
                        self.device,
                        &alloc_xfer_cmds,
                        transfer_cmd_bufs.as_mut_ptr(),
                    )
                };
                check_vk("vkAllocateCommandBuffers(transfer)", rc)?;
            }

            let mut cuda_memories = Vec::with_capacity(NV12_RING_SLOTS);
            let mut cuda_semaphores = Vec::with_capacity(NV12_RING_SLOTS);

            for slot_idx in 0..NV12_RING_SLOTS {
                let (nv12_buffer, nv12_memory, alloc_size) =
                    self.allocate_exportable_nv12_buffer(nv12_size)?;

                // Export OPAQUE_FD once and hand ownership to CUDA.
                let mem_fd = match self.export_memory_opaque_fd(nv12_memory) {
                    Ok(fd) => fd,
                    Err(err) => {
                        // SAFETY: Free partially created buffer/memory before returning error.
                        unsafe {
                            (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                            (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                        }
                        return Err(err);
                    }
                };
                let cuda_memory =
                    match cuda_ctx.import_external_memory_fd(mem_fd, alloc_size, 0, nv12_size) {
                        Ok(mem) => mem,
                        Err(err) => {
                            // SAFETY: Free buffer/memory on CUDA import failure.
                            unsafe {
                                (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                                (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                            }
                            return Err(err.into());
                        }
                    };

                // Create and export 1 per-slot binary OPAQUE_FD semaphore.
                let vk_semaphore = match self
                    .create_exportable_semaphore(VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_OPAQUE_FD_BIT)
                {
                    Ok(sem) => sem,
                    Err(err) => {
                        drop(cuda_memory);
                        // SAFETY: Free slot buffer/memory before returning.
                        unsafe {
                            (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                            (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                        }
                        return Err(err);
                    }
                };
                let sem_fd = match self.export_semaphore_fd(
                    vk_semaphore,
                    VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_OPAQUE_FD_BIT,
                ) {
                    Ok(Some(fd)) => fd,
                    Ok(None) => {
                        drop(cuda_memory);
                        // SAFETY: Free partially constructed slot resources.
                        unsafe {
                            (self.fns.destroy_semaphore)(self.device, vk_semaphore, ptr::null());
                            (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                            (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                        }
                        return Err(VulkanBridgeError::Vulkan {
                            operation: "vkGetSemaphoreFdKHR(OPAQUE_FD)",
                            code: -1,
                        });
                    }
                    Err(err) => {
                        drop(cuda_memory);
                        // SAFETY: Free partially constructed slot resources.
                        unsafe {
                            (self.fns.destroy_semaphore)(self.device, vk_semaphore, ptr::null());
                            (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                            (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                        }
                        return Err(err);
                    }
                };
                let cuda_semaphore = match cuda_ctx.import_external_semaphore_fd(sem_fd) {
                    Ok(sem) => sem,
                    Err(err) => {
                        drop(cuda_memory);
                        // SAFETY: Free partially constructed slot resources.
                        unsafe {
                            (self.fns.destroy_semaphore)(self.device, vk_semaphore, ptr::null());
                            (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                            (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                        }
                        return Err(err.into());
                    }
                };

                let fence_info = VkFenceCreateInfo {
                    s_type: VK_STRUCTURE_TYPE_FENCE_CREATE_INFO,
                    p_next: ptr::null(),
                    flags: VK_FENCE_CREATE_SIGNALED_BIT,
                };
                let mut fence: VkFence = 0;
                // SAFETY: `fence_info` is valid.
                let rc = unsafe {
                    (self.fns.create_fence)(self.device, &fence_info, ptr::null(), &mut fence)
                };
                if rc != VK_SUCCESS {
                    drop(cuda_semaphore);
                    drop(cuda_memory);
                    // SAFETY: Clean up slot handles on fence creation error.
                    unsafe {
                        (self.fns.destroy_semaphore)(self.device, vk_semaphore, ptr::null());
                        (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                        (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                    }
                    return check_vk("vkCreateFence", rc).map(|()| unreachable!());
                }

                // Permanently bind slot's NV12 storage buffer to descriptor binding 1.
                let buf_info = VkDescriptorBufferInfo {
                    buffer: nv12_buffer,
                    offset: 0,
                    range: nv12_size,
                };
                let write_buf = VkWriteDescriptorSet {
                    s_type: VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET,
                    p_next: ptr::null(),
                    dst_set: descriptor_sets[slot_idx],
                    dst_binding: 1,
                    dst_array_element: 0,
                    descriptor_count: 1,
                    descriptor_type: VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,
                    p_image_info: ptr::null(),
                    p_buffer_info: &buf_info,
                    p_texel_buffer_view: ptr::null(),
                };
                // SAFETY: `descriptor_sets[slot_idx]` and `nv12_buffer` are live and idle.
                unsafe {
                    (self.fns.update_descriptor_sets)(self.device, 1, &write_buf, 0, ptr::null());
                }

                let (transfer_done_sem, transfer_fence) = if self.transfer.is_some() {
                    let xfer_sem = match self.create_plain_semaphore() {
                        Ok(sem) => sem,
                        Err(err) => {
                            drop(cuda_semaphore);
                            drop(cuda_memory);
                            // SAFETY: Clean up slot handles on transfer semaphore error.
                            unsafe {
                                (self.fns.destroy_fence)(self.device, fence, ptr::null());
                                (self.fns.destroy_semaphore)(
                                    self.device,
                                    vk_semaphore,
                                    ptr::null(),
                                );
                                (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                                (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                            }
                            return Err(err);
                        }
                    };
                    let mut xfer_fence: VkFence = 0;
                    // SAFETY: `fence_info` is valid.
                    let rc = unsafe {
                        (self.fns.create_fence)(
                            self.device,
                            &fence_info,
                            ptr::null(),
                            &mut xfer_fence,
                        )
                    };
                    if rc != VK_SUCCESS {
                        drop(cuda_semaphore);
                        drop(cuda_memory);
                        // SAFETY: Clean up slot handles on transfer fence error.
                        unsafe {
                            (self.fns.destroy_semaphore)(self.device, xfer_sem, ptr::null());
                            (self.fns.destroy_fence)(self.device, fence, ptr::null());
                            (self.fns.destroy_semaphore)(self.device, vk_semaphore, ptr::null());
                            (self.fns.destroy_buffer)(self.device, nv12_buffer, ptr::null());
                            (self.fns.free_memory)(self.device, nv12_memory, ptr::null());
                        }
                        return check_vk("vkCreateFence(transfer)", rc).map(|()| unreachable!());
                    }
                    (xfer_sem, xfer_fence)
                } else {
                    (0, 0)
                };

                cuda_memories.push(cuda_memory);
                cuda_semaphores.push(cuda_semaphore);
                self.slots.push(Nv12RingSlot {
                    nv12_buffer,
                    nv12_memory,
                    vk_semaphore,
                    descriptor_set: descriptor_sets[slot_idx],
                    cmd_buf: cmd_bufs[slot_idx],
                    fence,
                    fence_in_flight: false,
                    transfer_cmd_buf: transfer_cmd_bufs[slot_idx],
                    transfer_done_sem,
                    transfer_fence,
                    transfer_fence_in_flight: false,
                    in_flight_dma_buf: None,
                });
            }

            let cuda_memories: [CudaExternalMemory; NV12_RING_SLOTS] =
                cuda_memories.try_into().map_err(|_| {
                    VulkanBridgeError::InvalidArgument("CUDA external memory slot count mismatch")
                })?;
            let cuda_semaphores: [CudaExternalSemaphore; NV12_RING_SLOTS] =
                cuda_semaphores.try_into().map_err(|_| {
                    VulkanBridgeError::InvalidArgument(
                        "CUDA external semaphore slot count mismatch",
                    )
                })?;
            Ok((cuda_memories, cuda_semaphores))
        }

        fn allocate_exportable_nv12_buffer(
            &self,
            nv12_size: u64,
        ) -> Result<(VkBuffer, VkDeviceMemory, u64), VulkanBridgeError> {
            let ext_buf = VkExternalMemoryBufferCreateInfo {
                s_type: VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_BUFFER_CREATE_INFO,
                p_next: ptr::null(),
                handle_types: VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT,
            };
            let buf_info = VkBufferCreateInfo {
                s_type: VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
                p_next: (&ext_buf as *const VkExternalMemoryBufferCreateInfo).cast(),
                flags: 0,
                size: nv12_size,
                usage: VK_BUFFER_USAGE_STORAGE_BUFFER_BIT,
                sharing_mode: VK_SHARING_MODE_EXCLUSIVE,
                queue_family_index_count: 0,
                p_queue_family_indices: ptr::null(),
            };
            let mut buffer: VkBuffer = 0;
            // SAFETY: `buf_info -> ext_buf` chain is valid for `vkCreateBuffer`.
            let rc = unsafe {
                (self.fns.create_buffer)(self.device, &buf_info, ptr::null(), &mut buffer)
            };
            check_vk("vkCreateBuffer(NV12)", rc)?;

            let mut mem_reqs = VkMemoryRequirements::default();
            // SAFETY: `buffer` is a live `VkBuffer`.
            unsafe {
                (self.fns.get_buffer_memory_requirements)(self.device, buffer, &mut mem_reqs);
            }
            let mem_type = self
                .find_memory_type(
                    mem_reqs.memory_type_bits,
                    VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT,
                )
                .ok_or_else(|| {
                    // SAFETY: Clean up `buffer` before returning error.
                    unsafe { (self.fns.destroy_buffer)(self.device, buffer, ptr::null()) };
                    VulkanBridgeError::NoSuitableMemoryType("DEVICE_LOCAL NV12 buffer")
                })?;

            let dedicated = VkMemoryDedicatedAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO,
                p_next: ptr::null(),
                image: 0,
                buffer,
            };
            let export_info = VkExportMemoryAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_EXPORT_MEMORY_ALLOCATE_INFO,
                p_next: (&dedicated as *const VkMemoryDedicatedAllocateInfo).cast(),
                handle_types: VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT,
            };
            let alloc_info = VkMemoryAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
                p_next: (&export_info as *const VkExportMemoryAllocateInfo).cast(),
                allocation_size: mem_reqs.size,
                memory_type_index: mem_type,
            };
            let mut memory: VkDeviceMemory = 0;
            // SAFETY: `alloc_info -> export_info -> dedicated` chain is live across allocation.
            let rc = unsafe {
                (self.fns.allocate_memory)(self.device, &alloc_info, ptr::null(), &mut memory)
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up `buffer` on allocation failure.
                unsafe { (self.fns.destroy_buffer)(self.device, buffer, ptr::null()) };
                return check_vk("vkAllocateMemory(NV12)", rc).map(|()| unreachable!());
            }

            // SAFETY: `buffer` and `memory` were created compatibly on `self.device`.
            let rc = unsafe { (self.fns.bind_buffer_memory)(self.device, buffer, memory, 0) };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up `buffer` and `memory` on bind failure.
                unsafe {
                    (self.fns.destroy_buffer)(self.device, buffer, ptr::null());
                    (self.fns.free_memory)(self.device, memory, ptr::null());
                }
                return check_vk("vkBindBufferMemory(NV12)", rc).map(|()| unreachable!());
            }

            Ok((buffer, memory, mem_reqs.size))
        }

        fn export_memory_opaque_fd(
            &self,
            memory: VkDeviceMemory,
        ) -> Result<OwnedFd, VulkanBridgeError> {
            let info = VkMemoryGetFdInfoKHR {
                s_type: VK_STRUCTURE_TYPE_MEMORY_GET_FD_INFO_KHR,
                p_next: ptr::null(),
                memory,
                handle_type: VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT,
            };
            let mut raw_fd: c_int = -1;
            // SAFETY: `memory` was allocated with `VK_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD_BIT`.
            let rc = unsafe { (self.fns.get_memory_fd_khr)(self.device, &info, &mut raw_fd) };
            check_vk("vkGetMemoryFdKHR", rc)?;
            if raw_fd < 0 {
                return Err(VulkanBridgeError::Vulkan {
                    operation: "vkGetMemoryFdKHR",
                    code: -1,
                });
            }
            // SAFETY: `vkGetMemoryFdKHR` returned a freshly owned POSIX file descriptor.
            Ok(unsafe { OwnedFd::from_raw_fd(raw_fd) })
        }

        fn create_exportable_semaphore(
            &self,
            handle_types: VkFlags,
        ) -> Result<VkSemaphore, VulkanBridgeError> {
            let export = VkExportSemaphoreCreateInfo {
                s_type: VK_STRUCTURE_TYPE_EXPORT_SEMAPHORE_CREATE_INFO,
                p_next: ptr::null(),
                handle_types,
            };
            let info = VkSemaphoreCreateInfo {
                s_type: VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO,
                p_next: (&export as *const VkExportSemaphoreCreateInfo).cast(),
                flags: 0,
            };
            let mut sem: VkSemaphore = 0;
            // SAFETY: `info -> export` chain is live across `vkCreateSemaphore`.
            let rc =
                unsafe { (self.fns.create_semaphore)(self.device, &info, ptr::null(), &mut sem) };
            check_vk("vkCreateSemaphore(export)", rc)?;
            Ok(sem)
        }

        fn create_plain_semaphore(&self) -> Result<VkSemaphore, VulkanBridgeError> {
            let info = VkSemaphoreCreateInfo {
                s_type: VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
            };
            let mut sem: VkSemaphore = 0;
            // SAFETY: `info` is valid.
            let rc =
                unsafe { (self.fns.create_semaphore)(self.device, &info, ptr::null(), &mut sem) };
            check_vk("vkCreateSemaphore", rc)?;
            Ok(sem)
        }

        /// Returns `Ok(None)` if `SYNC_FD` semaphore is already signaled (`fd == -1`).
        fn export_semaphore_fd(
            &self,
            semaphore: VkSemaphore,
            handle_type: VkFlags,
        ) -> Result<Option<OwnedFd>, VulkanBridgeError> {
            let info = VkSemaphoreGetFdInfoKHR {
                s_type: VK_STRUCTURE_TYPE_SEMAPHORE_GET_FD_INFO_KHR,
                p_next: ptr::null(),
                semaphore,
                handle_type,
            };
            let mut raw_fd: c_int = -1;
            // SAFETY: `semaphore` was created with matching export handle type.
            let rc = unsafe { (self.fns.get_semaphore_fd_khr)(self.device, &info, &mut raw_fd) };
            check_vk("vkGetSemaphoreFdKHR", rc)?;
            if raw_fd < 0 {
                return Ok(None);
            }
            // SAFETY: `vkGetSemaphoreFdKHR` returned a freshly owned POSIX file descriptor.
            Ok(Some(unsafe { OwnedFd::from_raw_fd(raw_fd) }))
        }

        fn import_sync_fd_semaphore(
            &self,
            sync_fd: OwnedFd,
        ) -> Result<VkSemaphore, VulkanBridgeError> {
            let sem = self.create_plain_semaphore()?;
            let info = VkImportSemaphoreFdInfoKHR {
                s_type: VK_STRUCTURE_TYPE_IMPORT_SEMAPHORE_FD_INFO_KHR,
                p_next: ptr::null(),
                semaphore: sem,
                flags: VK_SEMAPHORE_IMPORT_TEMPORARY_BIT,
                handle_type: VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT,
                fd: sync_fd.as_raw_fd(),
            };
            // SAFETY: `sem` is idle and `sync_fd` is a valid sync_file descriptor.
            let rc = unsafe { (self.fns.import_semaphore_fd_khr)(self.device, &info) };
            if rc != VK_SUCCESS {
                // SAFETY: Destroy temporary semaphore; `sync_fd` closes on drop per Vulkan spec.
                unsafe { (self.fns.destroy_semaphore)(self.device, sem, ptr::null()) };
                return check_vk("vkImportSemaphoreFdKHR", rc).map(|()| unreachable!());
            }
            // Per Vulkan spec, Vulkan assumes ownership of `sync_fd` on `VK_SUCCESS`.
            let _ = sync_fd.into_raw_fd();
            Ok(sem)
        }

        fn find_memory_type(&self, type_bits: u32, required_flags: VkFlags) -> Option<u32> {
            let count = (self.mem_props.memory_type_count as usize).min(VK_MAX_MEMORY_TYPES);
            for (idx, memory_type) in self.mem_props.memory_types[..count].iter().enumerate() {
                if (type_bits & (1_u32 << idx)) == 0 {
                    continue;
                }
                if (memory_type.property_flags & required_flags) == required_flags {
                    return Some(idx as u32);
                }
            }
            None
        }

        fn pick_imported_memory_type(&self, valid_bits: u32) -> Option<u32> {
            if valid_bits == 0 {
                return None;
            }
            // Prefer DEVICE_LOCAL when multiple memory types satisfy both image and DMA-BUF FD.
            if let Some(idx) =
                self.find_memory_type(valid_bits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT)
            {
                return Some(idx);
            }
            let count = (self.mem_props.memory_type_count as usize).min(VK_MAX_MEMORY_TYPES);
            for idx in 0..count {
                if (valid_bits & (1_u32 << idx)) != 0 {
                    return Some(idx as u32);
                }
            }
            None
        }

        pub(super) fn wait_slot_idle(
            &mut self,
            slot_index: usize,
        ) -> Result<(), VulkanBridgeError> {
            let slot = &mut self.slots[slot_index];
            if slot.fence_in_flight {
                // SAFETY: `slot.fence` is a valid live `VkFence` submitted on `self.queue`.
                let rc = unsafe {
                    (self.fns.wait_for_fences)(
                        self.device,
                        1,
                        &slot.fence,
                        VK_TRUE,
                        FENCE_WAIT_TIMEOUT_NS,
                    )
                };
                check_vk("vkWaitForFences", rc)?;
                slot.fence_in_flight = false;
            }
            if slot.transfer_fence_in_flight {
                // SAFETY: `slot.transfer_fence` is a valid live `VkFence` submitted on transfer queue.
                let rc = unsafe {
                    (self.fns.wait_for_fences)(
                        self.device,
                        1,
                        &slot.transfer_fence,
                        VK_TRUE,
                        FENCE_WAIT_TIMEOUT_NS,
                    )
                };
                check_vk("vkWaitForFences(transfer)", rc)?;
                slot.transfer_fence_in_flight = false;
            }
            if let Some(in_flight) = slot.in_flight_dma_buf.take() {
                destroy_in_flight_dma_buf(self.device, &self.fns, in_flight);
            }
            Ok(())
        }

        fn wait_all_slots_idle(&mut self) -> Result<(), VulkanBridgeError> {
            for idx in 0..self.slots.len() {
                self.wait_slot_idle(idx)?;
            }
            Ok(())
        }

        fn prune_stale_dma_buf_cache(&mut self) -> Result<(), VulkanBridgeError> {
            let seq = self.dma_buf_seq;
            let has_stale = self
                .dma_buf_cache
                .iter()
                .any(|entry| seq.saturating_sub(entry.last_used_seq) > DMA_BUF_CACHE_STALE_FRAMES);
            if !has_stale {
                return Ok(());
            }
            self.wait_all_slots_idle()?;
            let mut idx = 0;
            while idx < self.dma_buf_cache.len() {
                if seq.saturating_sub(self.dma_buf_cache[idx].last_used_seq)
                    > DMA_BUF_CACHE_STALE_FRAMES
                {
                    let stale = self.dma_buf_cache.swap_remove(idx);
                    destroy_cached_dma_buf(self.device, &self.fns, stale);
                } else {
                    idx += 1;
                }
            }
            Ok(())
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "imports or reuses a cached DMA-BUF VkImage with explicit format, modifier, and staging flags"
        )]
        fn acquire_dma_buf_import(
            &mut self,
            frame: &DmaBufFrame,
            vk_format: VkFormat,
            components: VkComponentMapping,
            modifier: u64,
            stage_linear: bool,
            get_fd_props: PfnVkGetMemoryFdPropertiesKHR,
        ) -> Result<(VkImage, VkImageView, Vec<VkDeviceMemory>, bool), VulkanBridgeError> {
            self.dma_buf_seq = self.dma_buf_seq.wrapping_add(1);
            let disjoint = frame.objects().len() > 1;
            let alpha_swizzle_one = components.a == VK_COMPONENT_SWIZZLE_ONE;
            let cache_key = dma_buf_cache_key(
                frame,
                vk_format,
                modifier,
                stage_linear,
                disjoint,
                alpha_swizzle_one,
            );

            if let Some(key) = cache_key.as_ref()
                && let Some(entry) = self.dma_buf_cache.iter_mut().find(|e| &e.key == key)
            {
                entry.last_used_seq = self.dma_buf_seq;
                let hit_image = entry.image;
                let hit_view = entry.image_view;
                self.prune_stale_dma_buf_cache()?;
                return Ok((hit_image, hit_view, Vec::new(), true));
            }

            let plane_layouts: Vec<VkSubresourceLayout> = frame
                .planes()
                .iter()
                .map(|plane| VkSubresourceLayout {
                    offset: u64::from(plane.offset()),
                    // Mandatory 0 per Vulkan spec VUID-VkImageDrmFormatModifierExplicitCreateInfoEXT-size-02267.
                    size: 0,
                    row_pitch: u64::from(plane.pitch()),
                    array_pitch: 0,
                    depth_pitch: 0,
                })
                .collect();

            let drm_create = VkImageDrmFormatModifierExplicitCreateInfoEXT {
                s_type: VK_STRUCTURE_TYPE_IMAGE_DRM_FORMAT_MODIFIER_EXPLICIT_CREATE_INFO_EXT,
                p_next: ptr::null(),
                drm_format_modifier: modifier,
                drm_format_modifier_plane_count: plane_layouts.len() as u32,
                p_plane_layouts: plane_layouts.as_ptr(),
            };
            let ext_create = VkExternalMemoryImageCreateInfo {
                s_type: VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_IMAGE_CREATE_INFO,
                p_next: (&drm_create as *const VkImageDrmFormatModifierExplicitCreateInfoEXT)
                    .cast(),
                handle_types: VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
            };
            let img_info = VkImageCreateInfo {
                s_type: VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
                p_next: (&ext_create as *const VkExternalMemoryImageCreateInfo).cast(),
                flags: if disjoint {
                    VK_IMAGE_CREATE_DISJOINT_BIT
                } else {
                    0
                },
                image_type: VK_IMAGE_TYPE_2D,
                format: vk_format,
                extent: VkExtent3D {
                    width: frame.width(),
                    height: frame.height(),
                    depth: 1,
                },
                mip_levels: 1,
                array_layers: 1,
                samples: 1,
                tiling: VK_IMAGE_TILING_DRM_FORMAT_MODIFIER_EXT,
                usage: if stage_linear {
                    VK_IMAGE_USAGE_TRANSFER_SRC_BIT
                } else {
                    VK_IMAGE_USAGE_SAMPLED_BIT
                },
                sharing_mode: VK_SHARING_MODE_EXCLUSIVE,
                queue_family_index_count: 0,
                p_queue_family_indices: ptr::null(),
                initial_layout: VK_IMAGE_LAYOUT_UNDEFINED,
            };
            let mut image: VkImage = 0;
            // SAFETY: `img_info -> ext_create -> drm_create` chain and `plane_layouts` remain live.
            let rc =
                unsafe { (self.fns.create_image)(self.device, &img_info, ptr::null(), &mut image) };
            if rc != VK_SUCCESS {
                return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                    "vkCreateImage(DRM modifier 0x{modifier:016x}) returned VkResult({rc})"
                )));
            }

            // Import and bind DMA-BUF memory (single-BO or disjoint multi-BO).
            let memories =
                match self.import_and_bind_dma_buf_image(image, frame, disjoint, get_fd_props) {
                    Ok(mems) => mems,
                    Err(err) => {
                        // SAFETY: Destroy image on import/bind rejection.
                        unsafe { (self.fns.destroy_image)(self.device, image, ptr::null()) };
                        return Err(err);
                    }
                };

            let image_view = if stage_linear {
                0
            } else {
                let view_info = VkImageViewCreateInfo {
                    s_type: VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
                    p_next: ptr::null(),
                    flags: 0,
                    image,
                    view_type: VK_IMAGE_VIEW_TYPE_2D,
                    format: vk_format,
                    components,
                    subresource_range: VkImageSubresourceRange {
                        aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                        base_mip_level: 0,
                        level_count: 1,
                        base_array_layer: 0,
                        layer_count: 1,
                    },
                };
                let mut view: VkImageView = 0;
                // SAFETY: `image` is bound and live.
                let rc = unsafe {
                    (self.fns.create_image_view)(self.device, &view_info, ptr::null(), &mut view)
                };
                if rc != VK_SUCCESS {
                    destroy_in_flight_dma_buf(
                        self.device,
                        &self.fns,
                        InFlightDmaBuf {
                            image_view: 0,
                            image,
                            memories,
                            temp_semaphores: Vec::new(),
                        },
                    );
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "vkCreateImageView failed with VkResult({rc})"
                    )));
                }
                view
            };

            if let Some(key) = cache_key {
                let pinned_fds: Result<Vec<OwnedFd>, VulkanBridgeError> = frame
                    .objects()
                    .iter()
                    .map(|obj| duplicate_fd(obj.file().as_raw_fd()))
                    .collect();
                if let Ok(pinned_fds) = pinned_fds {
                    self.prune_stale_dma_buf_cache()?;
                    if self.dma_buf_cache.len() >= MAX_CACHED_DMA_BUF_IMPORTS {
                        self.wait_all_slots_idle()?;
                        if let Some((lru_idx, _)) = self
                            .dma_buf_cache
                            .iter()
                            .enumerate()
                            .min_by_key(|(_, entry)| entry.last_used_seq)
                        {
                            let evicted = self.dma_buf_cache.swap_remove(lru_idx);
                            destroy_cached_dma_buf(self.device, &self.fns, evicted);
                        }
                    }
                    self.dma_buf_cache.push(CachedDmaBufImport {
                        key,
                        image,
                        image_view,
                        memories,
                        _pinned_fds: pinned_fds,
                        last_used_seq: self.dma_buf_seq,
                    });
                    return Ok((image, image_view, Vec::new(), true));
                }
            }

            Ok((image, image_view, memories, false))
        }

        pub(super) fn convert_dma_buf(
            &mut self,
            slot_index: usize,
            frame: &DmaBufFrame,
            format: RawPixelFormat,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
        ) -> Result<(), VulkanBridgeError> {
            if !self.supports_dma_buf_import {
                return Err(VulkanBridgeError::DmaBufImportRejected(
                    "Vulkan DMA-BUF import extensions are unavailable on this device".to_owned(),
                ));
            }
            let get_fd_props = self.fns.get_memory_fd_properties_khr.ok_or_else(|| {
                VulkanBridgeError::DmaBufImportRejected(
                    "vkGetMemoryFdPropertiesKHR is unavailable".to_owned(),
                )
            })?;

            // Wait for any previous submission on `slot_index` and retire its transient sync handles.
            self.wait_slot_idle(slot_index)?;

            let modifier = frame
                .objects()
                .first()
                .map(|obj| obj.modifier())
                .ok_or_else(|| {
                    VulkanBridgeError::DmaBufImportRejected("DMA-BUF frame has zero objects".into())
                })?;
            if modifier == DRM_FORMAT_MOD_INVALID {
                return Err(VulkanBridgeError::DmaBufImportRejected(
                    "DRM_FORMAT_MOD_INVALID is rejected for explicit Vulkan import".to_owned(),
                ));
            }

            let (vk_format, components) = map_pixel_format(format);
            let plane_count = frame.planes().len() as u32;
            // Enforce VUID-VkImageDrmFormatModifierExplicitCreateInfoEXT-drmFormatModifier-02264:
            // drivers are not required to reject foreign vendor modifiers inside `vkCreateImage`,
            // so validate `(vk_format, modifier, plane_count)` against the physical device's
            // verified DRM modifier inventory before creating the image.
            let supported_modifiers = if vk_format == VK_FORMAT_B8G8R8A8_UNORM {
                &self.supported_bgra_modifiers
            } else {
                &self.supported_rgba_modifiers
            };
            let Some(matched_mod) = supported_modifiers
                .iter()
                .find(|entry| entry.value == modifier && entry.plane_count == plane_count)
                .copied()
            else {
                return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                    "DRM format modifier 0x{modifier:016x} (planes={plane_count}) is not supported for {format:?} on {}",
                    self.device_name
                )));
            };

            // Linear (`modifier == 0`) DMA-BUFs on hybrid/Optimus hosts commonly reside in cross-GPU
            // system RAM (AMD/Intel GTT). Under live PCIe contention (e.g. 4K@144Hz PRIME display
            // scanout + capture), sampling linear GTT directly in the compute shader across two
            // scanlines stalls SM warps and starves concurrent NVENC/compositor work; always stage
            // linear DMA-BUFs once via sequential burst `vkCmdCopyImage` into a persistent
            // DEVICE_LOCAL OPTIMAL image when `TRANSFER_SRC` is supported.
            let stage_linear = modifier == 0 && matched_mod.supports_transfer_src;
            let (image, sampled_view, owned_memories, is_cached) = self.acquire_dma_buf_import(
                frame,
                vk_format,
                components,
                modifier,
                stage_linear,
                get_fd_props,
            )?;

            let (staging_image, descriptor_view) = if stage_linear {
                match self.ensure_linear_dma_buf_staging(
                    slot_index,
                    frame.width(),
                    frame.height(),
                    format,
                ) {
                    Ok((img, view)) => (Some(img), view),
                    Err(err) => {
                        if !is_cached {
                            destroy_in_flight_dma_buf(
                                self.device,
                                &self.fns,
                                InFlightDmaBuf {
                                    image_view: sampled_view,
                                    image,
                                    memories: owned_memories,
                                    temp_semaphores: Vec::new(),
                                },
                            );
                        }
                        return Err(err);
                    }
                }
            } else {
                (None, sampled_view)
            };

            let cleanup_uncached =
                |device: VkDevice,
                 fns: &DeviceFns,
                 is_cached: bool,
                 image: VkImage,
                 image_view: VkImageView,
                 memories: Vec<VkDeviceMemory>,
                 temp_semaphores: Vec<VkSemaphore>| {
                    if is_cached {
                        destroy_in_flight_dma_buf(
                            device,
                            fns,
                            InFlightDmaBuf {
                                image_view: 0,
                                image: 0,
                                memories: Vec::new(),
                                temp_semaphores,
                            },
                        );
                    } else {
                        destroy_in_flight_dma_buf(
                            device,
                            fns,
                            InFlightDmaBuf {
                                image_view,
                                image,
                                memories,
                                temp_semaphores,
                            },
                        );
                    }
                };

            let (wait_semaphores, wait_stages, mut use_explicit_sync) =
                match self.acquire_dma_buf_ingress_sync(frame, stage_linear) {
                    Ok(sync) => sync,
                    Err(err) => {
                        cleanup_uncached(
                            self.device,
                            &self.fns,
                            is_cached,
                            image,
                            sampled_view,
                            owned_memories,
                            Vec::new(),
                        );
                        return Err(err);
                    }
                };

            // Prepare optional egress SYNC_FD semaphore when explicit sync is active.
            let egress_sem = if use_explicit_sync {
                match self
                    .create_exportable_semaphore(VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT)
                {
                    Ok(sem) => Some(sem),
                    Err(err) => {
                        warn!(
                            %err,
                            "could not create SYNC_FD egress semaphore; using fence wait fallback"
                        );
                        use_explicit_sync = false;
                        None
                    }
                }
            } else {
                None
            };

            // Update descriptor binding 0 to the sampled image view (VRAM staging or direct DMA-BUF).
            let slot_ds = self.slots[slot_index].descriptor_set;
            let img_desc = VkDescriptorImageInfo {
                sampler: self.sampler,
                image_view: descriptor_view,
                image_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
            };
            let write_img = VkWriteDescriptorSet {
                s_type: VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET,
                p_next: ptr::null(),
                dst_set: slot_ds,
                dst_binding: 0,
                dst_array_element: 0,
                descriptor_count: 1,
                descriptor_type: VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
                p_image_info: &img_desc,
                p_buffer_info: ptr::null(),
                p_texel_buffer_view: ptr::null(),
            };
            // SAFETY: `slot_ds` is idle after `wait_slot_idle` and `descriptor_view` is live.
            unsafe {
                (self.fns.update_descriptor_sets)(self.device, 1, &write_img, 0, ptr::null());
            }

            let submit_res = if let (Some(dst_staging_image), Some(xfer_qf)) = (
                staging_image,
                self.transfer.as_ref().map(|t| t.queue_family_index),
            ) {
                self.submit_dma_buf_async_transfer_and_compute(
                    slot_index,
                    xfer_qf,
                    image,
                    dst_staging_image,
                    frame.width(),
                    frame.height(),
                    dst_width,
                    dst_height,
                    dst_pitch,
                    &wait_semaphores,
                    &wait_stages,
                    egress_sem,
                )
            } else {
                self.submit_dma_buf_single_queue(
                    slot_index,
                    image,
                    staging_image,
                    frame.width(),
                    frame.height(),
                    dst_width,
                    dst_height,
                    dst_pitch,
                    &wait_semaphores,
                    &wait_stages,
                    egress_sem,
                )
            };
            if let Err(err) = submit_res {
                let mut temps = wait_semaphores;
                if let Some(sem) = egress_sem {
                    temps.push(sem);
                }
                cleanup_uncached(
                    self.device,
                    &self.fns,
                    is_cached,
                    image,
                    sampled_view,
                    owned_memories,
                    temps,
                );
                return Err(err);
            }

            let mut temp_semaphores = wait_semaphores;
            let mut need_fence_wait = !use_explicit_sync;
            if let Some(sem) = egress_sem {
                temp_semaphores.push(sem);
                if self.attach_dma_buf_egress_sync(frame, sem) {
                    need_fence_wait = true;
                }
            }

            self.slots[slot_index].in_flight_dma_buf = Some(if is_cached {
                InFlightDmaBuf {
                    image_view: 0,
                    image: 0,
                    memories: Vec::new(),
                    temp_semaphores,
                }
            } else {
                InFlightDmaBuf {
                    image_view: sampled_view,
                    image,
                    memories: owned_memories,
                    temp_semaphores,
                }
            });

            if need_fence_wait {
                self.wait_slot_idle(slot_index)?;
            }
            Ok(())
        }

        fn acquire_dma_buf_ingress_sync(
            &mut self,
            frame: &DmaBufFrame,
            stage_linear: bool,
        ) -> Result<(Vec<VkSemaphore>, Vec<VkFlags>, bool), VulkanBridgeError> {
            let ingress_wait_stage = if stage_linear {
                VK_PIPELINE_STAGE_TRANSFER_BIT
            } else {
                VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT
            };
            let mut wait_semaphores: Vec<VkSemaphore> = Vec::with_capacity(frame.objects().len());
            let mut wait_stages: Vec<VkFlags> = Vec::with_capacity(frame.objects().len());
            let mut use_explicit_sync = self.explicit_sync_supported;
            if use_explicit_sync {
                for obj in frame.objects() {
                    match export_dma_buf_sync_file(obj.file().as_raw_fd()) {
                        Ok(Some(sync_fd)) => match self.import_sync_fd_semaphore(sync_fd) {
                            Ok(sem) => {
                                wait_semaphores.push(sem);
                                wait_stages.push(ingress_wait_stage);
                            }
                            Err(err) => {
                                for sem in wait_semaphores {
                                    // SAFETY: Clean up any already-imported ingress semaphores.
                                    unsafe {
                                        (self.fns.destroy_semaphore)(self.device, sem, ptr::null());
                                    }
                                }
                                return Err(err);
                            }
                        },
                        Ok(None) => {
                            // Kernel returned ENOTTY/EINVAL/ENOSYS -> fall back to poll + fence wait.
                            debug!(
                                "DMA_BUF_IOCTL_EXPORT_SYNC_FILE unsupported by kernel; falling back to poll + vkWaitForFences"
                            );
                            self.explicit_sync_supported = false;
                            use_explicit_sync = false;
                            for sem in wait_semaphores.drain(..) {
                                // SAFETY: Clean up any already-imported ingress semaphores.
                                unsafe {
                                    (self.fns.destroy_semaphore)(self.device, sem, ptr::null());
                                }
                            }
                            wait_stages.clear();
                            break;
                        }
                        Err(err) => {
                            for sem in wait_semaphores {
                                // SAFETY: Clean up any already-imported ingress semaphores.
                                unsafe {
                                    (self.fns.destroy_semaphore)(self.device, sem, ptr::null());
                                }
                            }
                            return Err(err);
                        }
                    }
                }
            }
            if !use_explicit_sync {
                for obj in frame.objects() {
                    poll_dma_buf_readable(obj.file().as_raw_fd(), 50)?;
                }
            }
            Ok((wait_semaphores, wait_stages, use_explicit_sync))
        }

        /// Exports `egress_sem` as a `SYNC_FD` and imports it onto every DMA-BUF object.
        /// Returns `true` when the caller must fall back to waiting on the Vulkan fence.
        fn attach_dma_buf_egress_sync(
            &mut self,
            frame: &DmaBufFrame,
            egress_sem: VkSemaphore,
        ) -> bool {
            match self
                .export_semaphore_fd(egress_sem, VK_EXTERNAL_SEMAPHORE_HANDLE_TYPE_SYNC_FD_BIT)
            {
                Ok(Some(sync_fd)) => {
                    for obj in frame.objects() {
                        match import_dma_buf_sync_file(obj.file().as_raw_fd(), sync_fd.as_raw_fd())
                        {
                            Ok(true) => {}
                            Ok(false) => {
                                self.explicit_sync_supported = false;
                                return true;
                            }
                            Err(err) => {
                                warn!(
                                    %err,
                                    "DMA_BUF_IOCTL_IMPORT_SYNC_FILE failed; waiting on Vulkan fence before releasing lease"
                                );
                                return true;
                            }
                        }
                    }
                    false
                }
                Ok(None) => false,
                Err(err) => {
                    warn!(
                        %err,
                        "vkGetSemaphoreFdKHR(SYNC_FD) failed; waiting on Vulkan fence before releasing lease"
                    );
                    true
                }
            }
        }

        fn import_and_bind_dma_buf_image(
            &self,
            image: VkImage,
            frame: &DmaBufFrame,
            disjoint: bool,
            get_fd_props: PfnVkGetMemoryFdPropertiesKHR,
        ) -> Result<Vec<VkDeviceMemory>, VulkanBridgeError> {
            if !disjoint {
                let obj = &frame.objects()[0];
                let raw_fd = obj.file().as_raw_fd();
                let mut mem_reqs = VkMemoryRequirements::default();
                // SAFETY: `image` is a valid non-disjoint `VkImage`.
                unsafe {
                    (self.fns.get_image_memory_requirements)(self.device, image, &mut mem_reqs);
                }

                let mut fd_props = VkMemoryFdPropertiesKHR {
                    s_type: VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR,
                    p_next: ptr::null_mut(),
                    memory_type_bits: 0,
                };
                // SAFETY: `raw_fd` is a live DMA-BUF FD owned by `frame`.
                let rc = unsafe {
                    get_fd_props(
                        self.device,
                        VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
                        raw_fd,
                        &mut fd_props,
                    )
                };
                if rc == VK_ERROR_INVALID_EXTERNAL_HANDLE {
                    return Err(VulkanBridgeError::DmaBufImportRejected(
                        "vkGetMemoryFdPropertiesKHR returned VK_ERROR_INVALID_EXTERNAL_HANDLE"
                            .to_owned(),
                    ));
                }
                if rc != VK_SUCCESS {
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "vkGetMemoryFdPropertiesKHR returned VkResult({rc})"
                    )));
                }
                let valid_bits = fd_props.memory_type_bits & mem_reqs.memory_type_bits;
                let Some(mem_type) = self.pick_imported_memory_type(valid_bits) else {
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "incompatible DMA-BUF memoryTypeBits (fd=0x{:x}, img=0x{:x}, valid=0)",
                        fd_props.memory_type_bits, mem_reqs.memory_type_bits
                    )));
                };

                let dup_fd = duplicate_fd(raw_fd)?;
                let dedicated = VkMemoryDedicatedAllocateInfo {
                    s_type: VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO,
                    p_next: ptr::null(),
                    image,
                    buffer: 0,
                };
                let import_info = VkImportMemoryFdInfoKHR {
                    s_type: VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR,
                    p_next: (&dedicated as *const VkMemoryDedicatedAllocateInfo).cast(),
                    handle_type: VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
                    fd: dup_fd.as_raw_fd(),
                };
                let alloc_info = VkMemoryAllocateInfo {
                    s_type: VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
                    p_next: (&import_info as *const VkImportMemoryFdInfoKHR).cast(),
                    allocation_size: mem_reqs.size,
                    memory_type_index: mem_type,
                };
                let mut memory: VkDeviceMemory = 0;
                // SAFETY: `alloc_info -> import_info -> dedicated` chain is live across allocation.
                let rc = unsafe {
                    (self.fns.allocate_memory)(self.device, &alloc_info, ptr::null(), &mut memory)
                };
                if rc == VK_ERROR_INVALID_EXTERNAL_HANDLE {
                    return Err(VulkanBridgeError::DmaBufImportRejected(
                        "vkAllocateMemory(DMA-BUF) returned VK_ERROR_INVALID_EXTERNAL_HANDLE"
                            .to_owned(),
                    ));
                }
                if rc != VK_SUCCESS {
                    // `dup_fd` is closed automatically on drop because Vulkan only takes ownership on success.
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "vkAllocateMemory(DMA-BUF) returned VkResult({rc})"
                    )));
                }
                // Vulkan now owns `dup_fd`.
                let _ = dup_fd.into_raw_fd();

                // SAFETY: `image` and `memory` were created compatibly on `self.device`.
                let rc = unsafe { (self.fns.bind_image_memory)(self.device, image, memory, 0) };
                if rc != VK_SUCCESS {
                    // SAFETY: Free memory before returning rejection error.
                    unsafe { (self.fns.free_memory)(self.device, memory, ptr::null()) };
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "vkBindImageMemory(DMA-BUF) returned VkResult({rc})"
                    )));
                }
                return Ok(vec![memory]);
            }

            // Disjoint multi-BO DMA-BUF import (1..=4 planes bound via `vkBindImageMemory2`).
            let plane_count = frame.planes().len();
            let mut memories = Vec::with_capacity(plane_count);
            let mut plane_bind_infos = Vec::with_capacity(plane_count);
            for (plane_idx, plane) in frame.planes().iter().enumerate() {
                let plane_aspect = VK_IMAGE_ASPECT_MEMORY_PLANE_0_BIT_EXT << plane_idx;
                let plane_req_info = VkImagePlaneMemoryRequirementsInfo {
                    s_type: VK_STRUCTURE_TYPE_IMAGE_PLANE_MEMORY_REQUIREMENTS_INFO,
                    p_next: ptr::null(),
                    plane_aspect,
                };
                let img_req_info = VkImageMemoryRequirementsInfo2 {
                    s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_REQUIREMENTS_INFO_2,
                    p_next: (&plane_req_info as *const VkImagePlaneMemoryRequirementsInfo).cast(),
                    image,
                };
                let mut mem_reqs2 = VkMemoryRequirements2 {
                    s_type: VK_STRUCTURE_TYPE_MEMORY_REQUIREMENTS_2,
                    p_next: ptr::null_mut(),
                    memory_requirements: VkMemoryRequirements::default(),
                };
                // SAFETY: `image` was created with `VK_IMAGE_CREATE_DISJOINT_BIT`.
                unsafe {
                    (self.fns.get_image_memory_requirements2)(
                        self.device,
                        &img_req_info,
                        &mut mem_reqs2,
                    );
                }

                let obj = &frame.objects()[plane.object_index()];
                let raw_fd = obj.file().as_raw_fd();
                let mut fd_props = VkMemoryFdPropertiesKHR {
                    s_type: VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR,
                    p_next: ptr::null_mut(),
                    memory_type_bits: 0,
                };
                // SAFETY: `raw_fd` is a live DMA-BUF FD owned by `frame`.
                let rc = unsafe {
                    get_fd_props(
                        self.device,
                        VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
                        raw_fd,
                        &mut fd_props,
                    )
                };
                if rc != VK_SUCCESS {
                    free_memories(self.device, &self.fns, memories);
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "vkGetMemoryFdPropertiesKHR(plane {plane_idx}) returned VkResult({rc})"
                    )));
                }
                let valid_bits =
                    fd_props.memory_type_bits & mem_reqs2.memory_requirements.memory_type_bits;
                let Some(mem_type) = self.pick_imported_memory_type(valid_bits) else {
                    free_memories(self.device, &self.fns, memories);
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "incompatible DMA-BUF memoryTypeBits on plane {plane_idx} (valid=0)"
                    )));
                };

                let dup_fd = match duplicate_fd(raw_fd) {
                    Ok(fd) => fd,
                    Err(err) => {
                        free_memories(self.device, &self.fns, memories);
                        return Err(err);
                    }
                };
                let import_info = VkImportMemoryFdInfoKHR {
                    s_type: VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR,
                    p_next: ptr::null(),
                    handle_type: VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,
                    fd: dup_fd.as_raw_fd(),
                };
                let alloc_info = VkMemoryAllocateInfo {
                    s_type: VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
                    p_next: (&import_info as *const VkImportMemoryFdInfoKHR).cast(),
                    allocation_size: mem_reqs2.memory_requirements.size,
                    memory_type_index: mem_type,
                };
                let mut memory: VkDeviceMemory = 0;
                // SAFETY: `alloc_info -> import_info` chain is valid (no dedicated info for disjoint).
                let rc = unsafe {
                    (self.fns.allocate_memory)(self.device, &alloc_info, ptr::null(), &mut memory)
                };
                if rc != VK_SUCCESS {
                    free_memories(self.device, &self.fns, memories);
                    return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                        "vkAllocateMemory(DMA-BUF plane {plane_idx}) returned VkResult({rc})"
                    )));
                }
                let _ = dup_fd.into_raw_fd();
                memories.push(memory);
                plane_bind_infos.push(VkBindImagePlaneMemoryInfo {
                    s_type: VK_STRUCTURE_TYPE_BIND_IMAGE_PLANE_MEMORY_INFO,
                    p_next: ptr::null(),
                    plane_aspect,
                });
            }

            let bind_infos: Vec<VkBindImageMemoryInfo> = memories
                .iter()
                .zip(plane_bind_infos.iter())
                .map(|(&memory, plane_info)| VkBindImageMemoryInfo {
                    s_type: VK_STRUCTURE_TYPE_BIND_IMAGE_MEMORY_INFO,
                    p_next: (plane_info as *const VkBindImagePlaneMemoryInfo).cast(),
                    image,
                    memory,
                    memory_offset: 0,
                })
                .collect();
            // SAFETY: `bind_infos` and `plane_bind_infos` remain live across `vkBindImageMemory2`.
            let rc = unsafe {
                (self.fns.bind_image_memory2)(
                    self.device,
                    bind_infos.len() as u32,
                    bind_infos.as_ptr(),
                )
            };
            if rc != VK_SUCCESS {
                free_memories(self.device, &self.fns, memories);
                return Err(VulkanBridgeError::DmaBufImportRejected(format!(
                    "vkBindImageMemory2(DMA-BUF) returned VkResult({rc})"
                )));
            }
            Ok(memories)
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "recording a single Vulkan compute pass with explicit source/destination geometry"
        )]
        fn record_dma_buf_compute(
            &self,
            cmd_buf: VkCommandBuffer,
            descriptor_set: VkDescriptorSet,
            nv12_buffer: VkBuffer,
            src_image: VkImage,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
        ) -> Result<(), VulkanBridgeError> {
            // SAFETY: `cmd_buf` is idle after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_command_buffer)(cmd_buf, 0) };
            check_vk("vkResetCommandBuffer", rc)?;

            let begin = VkCommandBufferBeginInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
                p_next: ptr::null(),
                flags: VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
                p_inheritance_info: ptr::null(),
            };
            // SAFETY: `cmd_buf` is freshly reset.
            let rc = unsafe { (self.fns.begin_command_buffer)(cmd_buf, &begin) };
            check_vk("vkBeginCommandBuffer", rc)?;

            let acquire_barrier = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: VK_ACCESS_SHADER_READ_BIT,
                old_layout: VK_IMAGE_LAYOUT_UNDEFINED,
                new_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                src_queue_family_index: self.external_queue_family,
                dst_queue_family_index: self.queue_family_index,
                image: src_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // SAFETY: `cmd_buf` is in recording state and `acquire_barrier` is valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    1,
                    &acquire_barrier,
                );
            }

            self.record_shader_dispatch_and_nv12_barrier(
                cmd_buf,
                descriptor_set,
                nv12_buffer,
                src_width,
                src_height,
                dst_width,
                dst_height,
                dst_pitch,
            );

            // Release DMA-BUF image back to external/foreign queue family.
            let release_barrier = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_SHADER_READ_BIT,
                dst_access_mask: 0,
                old_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                src_queue_family_index: self.queue_family_index,
                dst_queue_family_index: self.external_queue_family,
                image: src_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // SAFETY: `cmd_buf` is in recording state and `release_barrier` is valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    1,
                    &release_barrier,
                );
            }

            // SAFETY: Ends recording on `cmd_buf`.
            let rc = unsafe { (self.fns.end_command_buffer)(cmd_buf) };
            check_vk("vkEndCommandBuffer", rc)
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "recording a staged linear DMA-BUF -> optimal VRAM copy + compute pass"
        )]
        fn record_dma_buf_staged_compute(
            &self,
            cmd_buf: VkCommandBuffer,
            descriptor_set: VkDescriptorSet,
            nv12_buffer: VkBuffer,
            src_image: VkImage,
            staging_image: VkImage,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
        ) -> Result<(), VulkanBridgeError> {
            // SAFETY: `cmd_buf` is idle after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_command_buffer)(cmd_buf, 0) };
            check_vk("vkResetCommandBuffer(staged DMA-BUF)", rc)?;

            let begin = VkCommandBufferBeginInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
                p_next: ptr::null(),
                flags: VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
                p_inheritance_info: ptr::null(),
            };
            // SAFETY: `cmd_buf` is freshly reset.
            let rc = unsafe { (self.fns.begin_command_buffer)(cmd_buf, &begin) };
            check_vk("vkBeginCommandBuffer(staged DMA-BUF)", rc)?;

            // 1. Acquire linear DMA-BUF from external/foreign queue into TRANSFER_SRC_OPTIMAL.
            let acquire_src = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: VK_ACCESS_TRANSFER_READ_BIT,
                old_layout: VK_IMAGE_LAYOUT_UNDEFINED,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                src_queue_family_index: self.external_queue_family,
                dst_queue_family_index: self.queue_family_index,
                image: src_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // 2. Ensure any prior compute pass on `self.queue` finished reading `staging_image`
            //    before overwriting it in TRANSFER_DST_OPTIMAL.
            let staging_to_dst = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_SHADER_READ_BIT,
                dst_access_mask: VK_ACCESS_TRANSFER_WRITE_BIT,
                old_layout: VK_IMAGE_LAYOUT_UNDEFINED,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let pre_copy_barriers = [acquire_src, staging_to_dst];
            // SAFETY: `cmd_buf` is recording and both image barriers are valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    pre_copy_barriers.len() as u32,
                    pre_copy_barriers.as_ptr(),
                );
            }

            // 3. One sequential burst copy from linear (PCIe/GTT) DMA-BUF into tiled VRAM image.
            let copy_region = VkImageCopy {
                src_subresource: VkImageSubresourceLayers {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    mip_level: 0,
                    base_array_layer: 0,
                    layer_count: 1,
                },
                src_offset: VkOffset3D { x: 0, y: 0, z: 0 },
                dst_subresource: VkImageSubresourceLayers {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    mip_level: 0,
                    base_array_layer: 0,
                    layer_count: 1,
                },
                dst_offset: VkOffset3D { x: 0, y: 0, z: 0 },
                extent: VkExtent3D {
                    width: src_width,
                    height: src_height,
                    depth: 1,
                },
            };
            // SAFETY: Both images have identical dimensions and compatible formats.
            unsafe {
                (self.fns.cmd_copy_image)(
                    cmd_buf,
                    src_image,
                    VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                    staging_image,
                    VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                    1,
                    &copy_region,
                );
            }

            // 4. Release DMA-BUF back to external/foreign queue and transition VRAM staging image
            //    into SHADER_READ_ONLY_OPTIMAL for the RGB -> NV12 compute pass.
            let release_src = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_TRANSFER_READ_BIT,
                dst_access_mask: 0,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                src_queue_family_index: self.queue_family_index,
                dst_queue_family_index: self.external_queue_family,
                image: src_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let staging_to_shader = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_TRANSFER_WRITE_BIT,
                dst_access_mask: VK_ACCESS_SHADER_READ_BIT,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let post_copy_barriers = [release_src, staging_to_shader];
            // SAFETY: `cmd_buf` is recording and both post-copy barriers are valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    post_copy_barriers.len() as u32,
                    post_copy_barriers.as_ptr(),
                );
            }

            // 5. Run BT.709 RGB -> NV12 compute pass from DEVICE_LOCAL VRAM staging image.
            self.record_shader_dispatch_and_nv12_barrier(
                cmd_buf,
                descriptor_set,
                nv12_buffer,
                src_width,
                src_height,
                dst_width,
                dst_height,
                dst_pitch,
            );

            // SAFETY: Ends recording on `cmd_buf`.
            let rc = unsafe { (self.fns.end_command_buffer)(cmd_buf) };
            check_vk("vkEndCommandBuffer(staged DMA-BUF)", rc)
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "submitting a single-queue DMA-BUF Vulkan pass with explicit geometry and sync handles"
        )]
        fn submit_dma_buf_single_queue(
            &mut self,
            slot_index: usize,
            src_image: VkImage,
            staging_image: Option<VkImage>,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
            wait_semaphores: &[VkSemaphore],
            wait_stages: &[VkFlags],
            egress_sem: Option<VkSemaphore>,
        ) -> Result<(), VulkanBridgeError> {
            let slot_ds = self.slots[slot_index].descriptor_set;
            let slot_cmd = self.slots[slot_index].cmd_buf;
            let slot_nv12_buf = self.slots[slot_index].nv12_buffer;
            let slot_cuda_vk_sem = self.slots[slot_index].vk_semaphore;
            let slot_fence = self.slots[slot_index].fence;

            if let Some(dst_staging_image) = staging_image {
                self.record_dma_buf_staged_compute(
                    slot_cmd,
                    slot_ds,
                    slot_nv12_buf,
                    src_image,
                    dst_staging_image,
                    src_width,
                    src_height,
                    dst_width,
                    dst_height,
                    dst_pitch,
                )?;
            } else {
                self.record_dma_buf_compute(
                    slot_cmd,
                    slot_ds,
                    slot_nv12_buf,
                    src_image,
                    src_width,
                    src_height,
                    dst_width,
                    dst_height,
                    dst_pitch,
                )?;
            }

            // SAFETY: `slot_fence` is idle and signaled after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_fences)(self.device, 1, &slot_fence) };
            check_vk("vkResetFences", rc)?;

            let mut signal_sems = [slot_cuda_vk_sem, 0];
            let signal_count = if let Some(sem) = egress_sem {
                signal_sems[1] = sem;
                2
            } else {
                1
            };
            let submit = VkSubmitInfo {
                s_type: VK_STRUCTURE_TYPE_SUBMIT_INFO,
                p_next: ptr::null(),
                wait_semaphore_count: wait_semaphores.len() as u32,
                p_wait_semaphores: if wait_semaphores.is_empty() {
                    ptr::null()
                } else {
                    wait_semaphores.as_ptr()
                },
                p_wait_dst_stage_mask: if wait_stages.is_empty() {
                    ptr::null()
                } else {
                    wait_stages.as_ptr()
                },
                command_buffer_count: 1,
                p_command_buffers: &slot_cmd,
                signal_semaphore_count: signal_count,
                p_signal_semaphores: signal_sems.as_ptr(),
            };
            // SAFETY: All command buffers, semaphores, and fence remain live until fence signals.
            let rc = unsafe { (self.fns.queue_submit)(self.queue, 1, &submit, slot_fence) };
            check_vk("vkQueueSubmit(DMA-BUF)", rc)?;
            self.slots[slot_index].fence_in_flight = true;
            Ok(())
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "submitting a 2-queue async DMA transfer + compute pass with explicit geometry and sync handles"
        )]
        fn submit_dma_buf_async_transfer_and_compute(
            &mut self,
            slot_index: usize,
            transfer_qf: u32,
            src_image: VkImage,
            staging_image: VkImage,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
            wait_semaphores: &[VkSemaphore],
            wait_stages: &[VkFlags],
            egress_sem: Option<VkSemaphore>,
        ) -> Result<(), VulkanBridgeError> {
            let xfer_queue = self
                .transfer
                .as_ref()
                .ok_or(VulkanBridgeError::InvalidArgument(
                    "async transfer queue unavailable",
                ))?
                .queue;
            let slot_ds = self.slots[slot_index].descriptor_set;
            let slot_cmd = self.slots[slot_index].cmd_buf;
            let slot_nv12_buf = self.slots[slot_index].nv12_buffer;
            let slot_cuda_vk_sem = self.slots[slot_index].vk_semaphore;
            let slot_fence = self.slots[slot_index].fence;
            let xfer_cmd = self.slots[slot_index].transfer_cmd_buf;
            let xfer_done_sem = self.slots[slot_index].transfer_done_sem;
            let xfer_fence = self.slots[slot_index].transfer_fence;

            self.record_async_transfer_copy(
                xfer_cmd,
                transfer_qf,
                src_image,
                staging_image,
                src_width,
                src_height,
            )?;
            self.record_async_staged_compute(
                slot_cmd,
                transfer_qf,
                slot_ds,
                slot_nv12_buf,
                staging_image,
                src_width,
                src_height,
                dst_width,
                dst_height,
                dst_pitch,
            )?;

            let fences = [xfer_fence, slot_fence];
            // SAFETY: Both fences are idle and signaled after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_fences)(self.device, 2, fences.as_ptr()) };
            check_vk("vkResetFences(async transfer)", rc)?;

            // 1. Submit linear DMA-BUF -> optimal VRAM copy on the dedicated DMA copy engine
            //    (0% SM usage). Signal `egress_sem` as soon as the PCIe copy finishes so PipeWire's
            //    compositor can reuse the DMA-BUF before our VRAM compute shader even completes.
            let mut xfer_signals = [xfer_done_sem, 0];
            let xfer_signal_count = if let Some(sem) = egress_sem {
                xfer_signals[1] = sem;
                2
            } else {
                1
            };
            let xfer_submit = VkSubmitInfo {
                s_type: VK_STRUCTURE_TYPE_SUBMIT_INFO,
                p_next: ptr::null(),
                wait_semaphore_count: wait_semaphores.len() as u32,
                p_wait_semaphores: if wait_semaphores.is_empty() {
                    ptr::null()
                } else {
                    wait_semaphores.as_ptr()
                },
                p_wait_dst_stage_mask: if wait_stages.is_empty() {
                    ptr::null()
                } else {
                    wait_stages.as_ptr()
                },
                command_buffer_count: 1,
                p_command_buffers: &xfer_cmd,
                signal_semaphore_count: xfer_signal_count,
                p_signal_semaphores: xfer_signals.as_ptr(),
            };
            // SAFETY: `xfer_cmd`, semaphores, and `xfer_fence` remain live until `xfer_fence` signals.
            let rc = unsafe { (self.fns.queue_submit)(xfer_queue, 1, &xfer_submit, xfer_fence) };
            check_vk("vkQueueSubmit(async transfer)", rc)?;
            self.slots[slot_index].transfer_fence_in_flight = true;

            // 2. Submit VRAM -> VRAM BT.709 RGB->NV12 compute shader on compute queue waiting on
            //    `xfer_done_sem` at TOP_OF_PIPE (so the QFOT acquire barrier and layout transition
            //    never execute before QF 1 finishes copying), then signal `slot_cuda_vk_sem` for NVENC.
            let compute_wait_stage = VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT;
            let compute_submit = VkSubmitInfo {
                s_type: VK_STRUCTURE_TYPE_SUBMIT_INFO,
                p_next: ptr::null(),
                wait_semaphore_count: 1,
                p_wait_semaphores: &xfer_done_sem,
                p_wait_dst_stage_mask: &compute_wait_stage,
                command_buffer_count: 1,
                p_command_buffers: &slot_cmd,
                signal_semaphore_count: 1,
                p_signal_semaphores: &slot_cuda_vk_sem,
            };
            // SAFETY: `slot_cmd`, semaphores, and `slot_fence` remain live until `slot_fence` signals.
            let rc = unsafe { (self.fns.queue_submit)(self.queue, 1, &compute_submit, slot_fence) };
            check_vk("vkQueueSubmit(async compute)", rc)?;
            self.slots[slot_index].fence_in_flight = true;
            Ok(())
        }

        fn record_async_transfer_copy(
            &self,
            cmd_buf: VkCommandBuffer,
            transfer_qf: u32,
            src_image: VkImage,
            staging_image: VkImage,
            src_width: u32,
            src_height: u32,
        ) -> Result<(), VulkanBridgeError> {
            // SAFETY: `cmd_buf` is idle after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_command_buffer)(cmd_buf, 0) };
            check_vk("vkResetCommandBuffer(async transfer)", rc)?;

            let begin = VkCommandBufferBeginInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
                p_next: ptr::null(),
                flags: VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
                p_inheritance_info: ptr::null(),
            };
            // SAFETY: `cmd_buf` is freshly reset.
            let rc = unsafe { (self.fns.begin_command_buffer)(cmd_buf, &begin) };
            check_vk("vkBeginCommandBuffer(async transfer)", rc)?;

            let acquire_src = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: VK_ACCESS_TRANSFER_READ_BIT,
                old_layout: VK_IMAGE_LAYOUT_UNDEFINED,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                src_queue_family_index: self.external_queue_family,
                dst_queue_family_index: transfer_qf,
                image: src_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // Prior slot compute submission already completed before `wait_slot_idle`, so
            // transitioning from `UNDEFINED` discards contents and grants ownership to `transfer_qf`.
            let staging_to_dst = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: VK_ACCESS_TRANSFER_WRITE_BIT,
                old_layout: VK_IMAGE_LAYOUT_UNDEFINED,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let pre_barriers = [acquire_src, staging_to_dst];
            // SAFETY: `cmd_buf` is recording and both image barriers are valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    pre_barriers.len() as u32,
                    pre_barriers.as_ptr(),
                );
            }

            let copy_region = VkImageCopy {
                src_subresource: VkImageSubresourceLayers {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    mip_level: 0,
                    base_array_layer: 0,
                    layer_count: 1,
                },
                src_offset: VkOffset3D { x: 0, y: 0, z: 0 },
                dst_subresource: VkImageSubresourceLayers {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    mip_level: 0,
                    base_array_layer: 0,
                    layer_count: 1,
                },
                dst_offset: VkOffset3D { x: 0, y: 0, z: 0 },
                extent: VkExtent3D {
                    width: src_width,
                    height: src_height,
                    depth: 1,
                },
            };
            // SAFETY: Both images have identical dimensions and compatible formats.
            unsafe {
                (self.fns.cmd_copy_image)(
                    cmd_buf,
                    src_image,
                    VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                    staging_image,
                    VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                    1,
                    &copy_region,
                );
            }

            let release_src = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_TRANSFER_READ_BIT,
                dst_access_mask: 0,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL,
                src_queue_family_index: transfer_qf,
                dst_queue_family_index: self.external_queue_family,
                image: src_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let release_staging = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_TRANSFER_WRITE_BIT,
                dst_access_mask: 0,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                src_queue_family_index: transfer_qf,
                dst_queue_family_index: self.queue_family_index,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let post_barriers = [release_src, release_staging];
            // SAFETY: `cmd_buf` is recording and both queue-release barriers are valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    post_barriers.len() as u32,
                    post_barriers.as_ptr(),
                );
            }

            // SAFETY: Ends recording on `cmd_buf`.
            let rc = unsafe { (self.fns.end_command_buffer)(cmd_buf) };
            check_vk("vkEndCommandBuffer(async transfer)", rc)
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "recording the compute half of a 2-queue async transfer + compute pass"
        )]
        fn record_async_staged_compute(
            &self,
            cmd_buf: VkCommandBuffer,
            transfer_qf: u32,
            descriptor_set: VkDescriptorSet,
            nv12_buffer: VkBuffer,
            staging_image: VkImage,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
        ) -> Result<(), VulkanBridgeError> {
            // SAFETY: `cmd_buf` is idle after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_command_buffer)(cmd_buf, 0) };
            check_vk("vkResetCommandBuffer(async compute)", rc)?;

            let begin = VkCommandBufferBeginInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
                p_next: ptr::null(),
                flags: VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
                p_inheritance_info: ptr::null(),
            };
            // SAFETY: `cmd_buf` is freshly reset.
            let rc = unsafe { (self.fns.begin_command_buffer)(cmd_buf, &begin) };
            check_vk("vkBeginCommandBuffer(async compute)", rc)?;

            let acquire_staging = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: 0,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                src_queue_family_index: transfer_qf,
                dst_queue_family_index: self.queue_family_index,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // SAFETY: `cmd_buf` is recording and `acquire_staging` matches `release_staging`.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    1,
                    &acquire_staging,
                );
            }

            let staging_to_shader = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: VK_ACCESS_SHADER_READ_BIT,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // SAFETY: `cmd_buf` is recording and `staging_to_shader` transitions owned image on compute queue.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    1,
                    &staging_to_shader,
                );
            }

            self.record_shader_dispatch_and_nv12_barrier(
                cmd_buf,
                descriptor_set,
                nv12_buffer,
                src_width,
                src_height,
                dst_width,
                dst_height,
                dst_pitch,
            );

            // SAFETY: Ends recording on `cmd_buf`.
            let rc = unsafe { (self.fns.end_command_buffer)(cmd_buf) };
            check_vk("vkEndCommandBuffer(async compute)", rc)
        }

        fn ensure_linear_dma_buf_staging(
            &mut self,
            slot_index: usize,
            src_width: u32,
            src_height: u32,
            format: RawPixelFormat,
        ) -> Result<(VkImage, VkImageView), VulkanBridgeError> {
            if let Some(existing) = &self.linear_staging[slot_index]
                && existing.src_width == src_width
                && existing.src_height == src_height
                && existing.format == format
            {
                return Ok((existing.image, existing.image_view));
            }
            if self.linear_staging[slot_index].is_some() {
                self.wait_all_slots_idle()?;
                for slot_staging in &mut self.linear_staging {
                    if let Some(old) = slot_staging.take() {
                        destroy_linear_dma_buf_staging(self.device, &self.fns, old);
                    }
                }
            }

            let (vk_format, components) = map_pixel_format(format);
            let img_info = VkImageCreateInfo {
                s_type: VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                image_type: VK_IMAGE_TYPE_2D,
                format: vk_format,
                extent: VkExtent3D {
                    width: src_width,
                    height: src_height,
                    depth: 1,
                },
                mip_levels: 1,
                array_layers: 1,
                samples: 1,
                tiling: VK_IMAGE_TILING_OPTIMAL,
                usage: VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT,
                sharing_mode: VK_SHARING_MODE_EXCLUSIVE,
                queue_family_index_count: 0,
                p_queue_family_indices: ptr::null(),
                initial_layout: VK_IMAGE_LAYOUT_UNDEFINED,
            };
            let mut image: VkImage = 0;
            // SAFETY: `img_info` is valid.
            let rc =
                unsafe { (self.fns.create_image)(self.device, &img_info, ptr::null(), &mut image) };
            check_vk("vkCreateImage(linear DMA-BUF staging)", rc)?;

            let mut img_reqs = VkMemoryRequirements::default();
            // SAFETY: `image` is live.
            unsafe {
                (self.fns.get_image_memory_requirements)(self.device, image, &mut img_reqs);
            }
            let dev_mem_type = self
                .find_memory_type(
                    img_reqs.memory_type_bits,
                    VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT,
                )
                .or_else(|| self.pick_imported_memory_type(img_reqs.memory_type_bits))
                .ok_or_else(|| {
                    // SAFETY: Clean up `image` before returning error.
                    unsafe { (self.fns.destroy_image)(self.device, image, ptr::null()) };
                    VulkanBridgeError::NoSuitableMemoryType("linear DMA-BUF VRAM staging image")
                })?;

            let img_alloc = VkMemoryAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
                p_next: ptr::null(),
                allocation_size: img_reqs.size,
                memory_type_index: dev_mem_type,
            };
            let mut image_memory: VkDeviceMemory = 0;
            // SAFETY: `img_alloc` is valid.
            let rc = unsafe {
                (self.fns.allocate_memory)(self.device, &img_alloc, ptr::null(), &mut image_memory)
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up `image` before returning error.
                unsafe { (self.fns.destroy_image)(self.device, image, ptr::null()) };
                return check_vk("vkAllocateMemory(linear DMA-BUF staging)", rc)
                    .map(|()| unreachable!());
            }

            // SAFETY: Bind `image_memory` to `image`.
            let rc = unsafe { (self.fns.bind_image_memory)(self.device, image, image_memory, 0) };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up image and memory on bind error.
                unsafe {
                    (self.fns.destroy_image)(self.device, image, ptr::null());
                    (self.fns.free_memory)(self.device, image_memory, ptr::null());
                }
                return check_vk("vkBindImageMemory(linear DMA-BUF staging)", rc)
                    .map(|()| unreachable!());
            }

            let view_info = VkImageViewCreateInfo {
                s_type: VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                image,
                view_type: VK_IMAGE_VIEW_TYPE_2D,
                format: vk_format,
                components,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let mut image_view: VkImageView = 0;
            // SAFETY: `image` is bound and live.
            let rc = unsafe {
                (self.fns.create_image_view)(self.device, &view_info, ptr::null(), &mut image_view)
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up image and memory on view error.
                unsafe {
                    (self.fns.destroy_image)(self.device, image, ptr::null());
                    (self.fns.free_memory)(self.device, image_memory, ptr::null());
                }
                return check_vk("vkCreateImageView(linear DMA-BUF staging)", rc)
                    .map(|()| unreachable!());
            }

            self.linear_staging[slot_index] = Some(LinearDmaBufStaging {
                src_width,
                src_height,
                format,
                image,
                image_memory,
                image_view,
            });
            Ok((image, image_view))
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "recording a single SHM upload + compute pass with explicit source/destination geometry"
        )]
        pub(super) fn convert_shm(
            &mut self,
            slot_index: usize,
            src: &[u8],
            src_width: u32,
            src_height: u32,
            src_stride: usize,
            format: RawPixelFormat,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
        ) -> Result<(), VulkanBridgeError> {
            // Ensure previous SHM upload/shader finished reading the staging buffer/image before
            // overwriting staging memory or resizing staging resources.
            if let Some(prev_slot) = self.last_shm_slot {
                self.wait_slot_idle(prev_slot)?;
            }
            self.wait_slot_idle(slot_index)?;
            self.ensure_shm_staging(src_width, src_height, format)?;

            let (staging_buffer, staging_image, staging_view) = {
                let staging =
                    self.shm_staging
                        .as_mut()
                        .ok_or(VulkanBridgeError::InvalidArgument(
                            "SHM staging buffer failed to initialize",
                        ))?;
                let row_bytes = (src_width as usize) * 4;
                let packed_len = row_bytes * (src_height as usize);
                debug_assert!(packed_len <= staging.staging_size);
                if src_stride == row_bytes {
                    // SAFETY: `staging.mapped_ptr` is persistently mapped HOST_COHERENT memory of
                    // at least `packed_len` bytes, and no GPU submission is currently reading it.
                    unsafe {
                        ptr::copy_nonoverlapping(src.as_ptr(), staging.mapped_ptr, packed_len);
                    }
                } else {
                    for row in 0..(src_height as usize) {
                        let src_off = row * src_stride;
                        let dst_off = row * row_bytes;
                        // SAFETY: Source and destination row slices are within validated bounds and
                        // non-overlapping.
                        unsafe {
                            ptr::copy_nonoverlapping(
                                src.as_ptr().add(src_off),
                                staging.mapped_ptr.add(dst_off),
                                row_bytes,
                            );
                        }
                    }
                }
                (staging.staging_buffer, staging.image, staging.image_view)
            };

            let slot_ds = self.slots[slot_index].descriptor_set;
            let slot_cmd = self.slots[slot_index].cmd_buf;
            let slot_nv12_buf = self.slots[slot_index].nv12_buffer;
            let slot_cuda_vk_sem = self.slots[slot_index].vk_semaphore;
            let slot_fence = self.slots[slot_index].fence;

            let img_desc = VkDescriptorImageInfo {
                sampler: self.sampler,
                image_view: staging_view,
                image_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
            };
            let write_img = VkWriteDescriptorSet {
                s_type: VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET,
                p_next: ptr::null(),
                dst_set: slot_ds,
                dst_binding: 0,
                dst_array_element: 0,
                descriptor_count: 1,
                descriptor_type: VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER,
                p_image_info: &img_desc,
                p_buffer_info: ptr::null(),
                p_texel_buffer_view: ptr::null(),
            };
            // SAFETY: `slot_ds` is idle and `staging_view` is live.
            unsafe {
                (self.fns.update_descriptor_sets)(self.device, 1, &write_img, 0, ptr::null());
            }

            // SAFETY: `slot_cmd` is idle after `wait_slot_idle`.
            let rc = unsafe { (self.fns.reset_command_buffer)(slot_cmd, 0) };
            check_vk("vkResetCommandBuffer(SHM)", rc)?;

            let begin = VkCommandBufferBeginInfo {
                s_type: VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,
                p_next: ptr::null(),
                flags: VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT,
                p_inheritance_info: ptr::null(),
            };
            // SAFETY: `slot_cmd` is freshly reset.
            let rc = unsafe { (self.fns.begin_command_buffer)(slot_cmd, &begin) };
            check_vk("vkBeginCommandBuffer(SHM)", rc)?;

            let to_transfer = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: 0,
                dst_access_mask: VK_ACCESS_TRANSFER_WRITE_BIT,
                old_layout: VK_IMAGE_LAYOUT_UNDEFINED,
                new_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // SAFETY: `slot_cmd` is recording and `to_transfer` is valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    slot_cmd,
                    VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    1,
                    &to_transfer,
                );
            }

            let copy_region = VkBufferImageCopy {
                buffer_offset: 0,
                buffer_row_length: 0,
                buffer_image_height: 0,
                image_subresource: VkImageSubresourceLayers {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    mip_level: 0,
                    base_array_layer: 0,
                    layer_count: 1,
                },
                image_offset: VkOffset3D { x: 0, y: 0, z: 0 },
                image_extent: VkExtent3D {
                    width: src_width,
                    height: src_height,
                    depth: 1,
                },
            };
            // SAFETY: `staging_buffer` and `staging_image` dimensions match `copy_region`.
            unsafe {
                (self.fns.cmd_copy_buffer_to_image)(
                    slot_cmd,
                    staging_buffer,
                    staging_image,
                    VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                    1,
                    &copy_region,
                );
            }

            let to_shader = VkImageMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_TRANSFER_WRITE_BIT,
                dst_access_mask: VK_ACCESS_SHADER_READ_BIT,
                old_layout: VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
                new_layout: VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                image: staging_image,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            // SAFETY: `slot_cmd` is recording and `to_shader` is valid.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    slot_cmd,
                    VK_PIPELINE_STAGE_TRANSFER_BIT,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    0,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    1,
                    &to_shader,
                );
            }

            self.record_shader_dispatch_and_nv12_barrier(
                slot_cmd,
                slot_ds,
                slot_nv12_buf,
                src_width,
                src_height,
                dst_width,
                dst_height,
                dst_pitch,
            );

            // SAFETY: Ends recording on `slot_cmd`.
            let rc = unsafe { (self.fns.end_command_buffer)(slot_cmd) };
            check_vk("vkEndCommandBuffer(SHM)", rc)?;

            // SAFETY: `slot_fence` is idle and signaled.
            let rc = unsafe { (self.fns.reset_fences)(self.device, 1, &slot_fence) };
            check_vk("vkResetFences(SHM)", rc)?;

            let submit = VkSubmitInfo {
                s_type: VK_STRUCTURE_TYPE_SUBMIT_INFO,
                p_next: ptr::null(),
                wait_semaphore_count: 0,
                p_wait_semaphores: ptr::null(),
                p_wait_dst_stage_mask: ptr::null(),
                command_buffer_count: 1,
                p_command_buffers: &slot_cmd,
                signal_semaphore_count: 1,
                p_signal_semaphores: &slot_cuda_vk_sem,
            };
            // SAFETY: Command buffer, semaphore, and fence are live and valid.
            let rc = unsafe { (self.fns.queue_submit)(self.queue, 1, &submit, slot_fence) };
            check_vk("vkQueueSubmit(SHM)", rc)?;

            self.slots[slot_index].fence_in_flight = true;
            self.last_shm_slot = Some(slot_index);
            Ok(())
        }

        #[allow(
            clippy::too_many_arguments,
            reason = "shared shader dispatch + NV12 barrier helper for DMA-BUF and SHM paths"
        )]
        fn record_shader_dispatch_and_nv12_barrier(
            &self,
            cmd_buf: VkCommandBuffer,
            descriptor_set: VkDescriptorSet,
            nv12_buffer: VkBuffer,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            dst_pitch: u32,
        ) {
            let push = PushConstants::new(src_width, src_height, dst_width, dst_height, dst_pitch);
            let group_x = dst_width.div_ceil(SHADER_TILE_WIDTH);
            let group_y = dst_height.div_ceil(SHADER_TILE_HEIGHT);
            // SAFETY: `cmd_buf` is recording; pipeline, layout, and descriptor set are live.
            unsafe {
                (self.fns.cmd_bind_pipeline)(
                    cmd_buf,
                    VK_PIPELINE_BIND_POINT_COMPUTE,
                    self.pipeline,
                );
                (self.fns.cmd_bind_descriptor_sets)(
                    cmd_buf,
                    VK_PIPELINE_BIND_POINT_COMPUTE,
                    self.pipeline_layout,
                    0,
                    1,
                    &descriptor_set,
                    0,
                    ptr::null(),
                );
                (self.fns.cmd_push_constants)(
                    cmd_buf,
                    self.pipeline_layout,
                    VK_SHADER_STAGE_COMPUTE_BIT,
                    0,
                    size_of::<PushConstants>() as u32,
                    (&push as *const PushConstants).cast(),
                );
                (self.fns.cmd_dispatch)(cmd_buf, group_x, group_y, 1);
            }

            let nv12_barrier = VkBufferMemoryBarrier {
                s_type: VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER,
                p_next: ptr::null(),
                src_access_mask: VK_ACCESS_SHADER_WRITE_BIT,
                dst_access_mask: VK_ACCESS_MEMORY_READ_BIT,
                src_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                dst_queue_family_index: VK_QUEUE_FAMILY_IGNORED,
                buffer: nv12_buffer,
                offset: 0,
                size: VK_WHOLE_SIZE,
            };
            // SAFETY: Ensures compute writes are made available prior to the binary semaphore signal.
            unsafe {
                (self.fns.cmd_pipeline_barrier)(
                    cmd_buf,
                    VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                    VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
                    0,
                    0,
                    ptr::null(),
                    1,
                    &nv12_barrier,
                    0,
                    ptr::null(),
                );
            }
        }

        fn ensure_shm_staging(
            &mut self,
            src_width: u32,
            src_height: u32,
            format: RawPixelFormat,
        ) -> Result<(), VulkanBridgeError> {
            if let Some(existing) = &self.shm_staging
                && existing.src_width == src_width
                && existing.src_height == src_height
                && existing.format == format
            {
                return Ok(());
            }
            if let Some(old) = self.shm_staging.take() {
                destroy_shm_staging(self.device, &self.fns, old);
            }

            let staging_size = (src_width as usize)
                .checked_mul(src_height as usize)
                .and_then(|px| px.checked_mul(4))
                .ok_or(VulkanBridgeError::InvalidArgument(
                    "SHM staging size overflow",
                ))?;

            // 1. Persistently-mapped HOST_VISIBLE | HOST_COHERENT staging buffer.
            let buf_info = VkBufferCreateInfo {
                s_type: VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                size: staging_size as u64,
                usage: VK_BUFFER_USAGE_TRANSFER_SRC_BIT,
                sharing_mode: VK_SHARING_MODE_EXCLUSIVE,
                queue_family_index_count: 0,
                p_queue_family_indices: ptr::null(),
            };
            let mut staging_buffer: VkBuffer = 0;
            // SAFETY: `buf_info` is valid.
            let rc = unsafe {
                (self.fns.create_buffer)(self.device, &buf_info, ptr::null(), &mut staging_buffer)
            };
            check_vk("vkCreateBuffer(SHM staging)", rc)?;

            let mut buf_reqs = VkMemoryRequirements::default();
            // SAFETY: `staging_buffer` is live.
            unsafe {
                (self.fns.get_buffer_memory_requirements)(
                    self.device,
                    staging_buffer,
                    &mut buf_reqs,
                );
            }
            let host_mem_type = self
                .find_memory_type(
                    buf_reqs.memory_type_bits,
                    VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT,
                )
                .ok_or_else(|| {
                    // SAFETY: Clean up buffer on missing memory type.
                    unsafe { (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null()) };
                    VulkanBridgeError::NoSuitableMemoryType("HOST_VISIBLE|HOST_COHERENT staging")
                })?;

            let buf_alloc = VkMemoryAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
                p_next: ptr::null(),
                allocation_size: buf_reqs.size,
                memory_type_index: host_mem_type,
            };
            let mut staging_memory: VkDeviceMemory = 0;
            // SAFETY: `buf_alloc` is valid.
            let rc = unsafe {
                (self.fns.allocate_memory)(
                    self.device,
                    &buf_alloc,
                    ptr::null(),
                    &mut staging_memory,
                )
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up `staging_buffer` before returning error.
                unsafe { (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null()) };
                return check_vk("vkAllocateMemory(SHM staging)", rc);
            }

            // SAFETY: Bind `staging_memory` to `staging_buffer`.
            let rc = unsafe {
                (self.fns.bind_buffer_memory)(self.device, staging_buffer, staging_memory, 0)
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up buffer and memory on bind error.
                unsafe {
                    (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                    (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                }
                return check_vk("vkBindBufferMemory(SHM staging)", rc);
            }

            let mut mapped: *mut c_void = ptr::null_mut();
            // SAFETY: `staging_memory` is HOST_VISIBLE and not yet mapped.
            let rc = unsafe {
                (self.fns.map_memory)(
                    self.device,
                    staging_memory,
                    0,
                    staging_size as u64,
                    0,
                    &mut mapped,
                )
            };
            if rc != VK_SUCCESS || mapped.is_null() {
                // SAFETY: Clean up staging buffer/memory on map failure.
                unsafe {
                    (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                    (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                }
                return check_vk(
                    "vkMapMemory(SHM staging)",
                    if rc == VK_SUCCESS { -1 } else { rc },
                );
            }

            // 2. Device-local optimal-tiling sampled image for compute shader input.
            let (vk_format, components) = map_pixel_format(format);
            let img_info = VkImageCreateInfo {
                s_type: VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                image_type: VK_IMAGE_TYPE_2D,
                format: vk_format,
                extent: VkExtent3D {
                    width: src_width,
                    height: src_height,
                    depth: 1,
                },
                mip_levels: 1,
                array_layers: 1,
                samples: 1,
                tiling: VK_IMAGE_TILING_OPTIMAL,
                usage: VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT,
                sharing_mode: VK_SHARING_MODE_EXCLUSIVE,
                queue_family_index_count: 0,
                p_queue_family_indices: ptr::null(),
                initial_layout: VK_IMAGE_LAYOUT_UNDEFINED,
            };
            let mut image: VkImage = 0;
            // SAFETY: `img_info` is valid.
            let rc =
                unsafe { (self.fns.create_image)(self.device, &img_info, ptr::null(), &mut image) };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up staging buffer before returning error.
                unsafe {
                    (self.fns.unmap_memory)(self.device, staging_memory);
                    (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                    (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                }
                return check_vk("vkCreateImage(SHM)", rc);
            }

            let mut img_reqs = VkMemoryRequirements::default();
            // SAFETY: `image` is live.
            unsafe {
                (self.fns.get_image_memory_requirements)(self.device, image, &mut img_reqs);
            }
            let dev_mem_type = self
                .find_memory_type(
                    img_reqs.memory_type_bits,
                    VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT,
                )
                .or_else(|| self.pick_imported_memory_type(img_reqs.memory_type_bits))
                .ok_or_else(|| {
                    // SAFETY: Clean up all partially created SHM staging resources.
                    unsafe {
                        (self.fns.destroy_image)(self.device, image, ptr::null());
                        (self.fns.unmap_memory)(self.device, staging_memory);
                        (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                        (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                    }
                    VulkanBridgeError::NoSuitableMemoryType("SHM source image")
                })?;

            let img_alloc = VkMemoryAllocateInfo {
                s_type: VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
                p_next: ptr::null(),
                allocation_size: img_reqs.size,
                memory_type_index: dev_mem_type,
            };
            let mut image_memory: VkDeviceMemory = 0;
            // SAFETY: `img_alloc` is valid.
            let rc = unsafe {
                (self.fns.allocate_memory)(self.device, &img_alloc, ptr::null(), &mut image_memory)
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up partially created SHM staging resources.
                unsafe {
                    (self.fns.destroy_image)(self.device, image, ptr::null());
                    (self.fns.unmap_memory)(self.device, staging_memory);
                    (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                    (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                }
                return check_vk("vkAllocateMemory(SHM image)", rc);
            }

            // SAFETY: Bind `image_memory` to `image`.
            let rc = unsafe { (self.fns.bind_image_memory)(self.device, image, image_memory, 0) };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up partially created SHM staging resources.
                unsafe {
                    (self.fns.destroy_image)(self.device, image, ptr::null());
                    (self.fns.free_memory)(self.device, image_memory, ptr::null());
                    (self.fns.unmap_memory)(self.device, staging_memory);
                    (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                    (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                }
                return check_vk("vkBindImageMemory(SHM image)", rc);
            }

            let view_info = VkImageViewCreateInfo {
                s_type: VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO,
                p_next: ptr::null(),
                flags: 0,
                image,
                view_type: VK_IMAGE_VIEW_TYPE_2D,
                format: vk_format,
                components,
                subresource_range: VkImageSubresourceRange {
                    aspect_mask: VK_IMAGE_ASPECT_COLOR_BIT,
                    base_mip_level: 0,
                    level_count: 1,
                    base_array_layer: 0,
                    layer_count: 1,
                },
            };
            let mut image_view: VkImageView = 0;
            // SAFETY: `image` is bound and live.
            let rc = unsafe {
                (self.fns.create_image_view)(self.device, &view_info, ptr::null(), &mut image_view)
            };
            if rc != VK_SUCCESS {
                // SAFETY: Clean up partially created SHM staging resources.
                unsafe {
                    (self.fns.destroy_image)(self.device, image, ptr::null());
                    (self.fns.free_memory)(self.device, image_memory, ptr::null());
                    (self.fns.unmap_memory)(self.device, staging_memory);
                    (self.fns.destroy_buffer)(self.device, staging_buffer, ptr::null());
                    (self.fns.free_memory)(self.device, staging_memory, ptr::null());
                }
                return check_vk("vkCreateImageView(SHM image)", rc);
            }

            self.shm_staging = Some(ShmStaging {
                src_width,
                src_height,
                format,
                staging_buffer,
                staging_memory,
                mapped_ptr: mapped.cast(),
                staging_size,
                image,
                image_memory,
                image_view,
            });
            Ok(())
        }
    }

    impl Drop for VulkanBridgeInner {
        fn drop(&mut self) {
            if self.poisoned {
                return;
            }
            if !self.device.is_null() {
                // SAFETY: Wait for all queued compute work before tearing down Vulkan objects.
                let _ = unsafe { (self.fns.device_wait_idle)(self.device) };

                if let Some(staging) = self.shm_staging.take() {
                    destroy_shm_staging(self.device, &self.fns, staging);
                }
                for slot_staging in &mut self.linear_staging {
                    if let Some(staging) = slot_staging.take() {
                        destroy_linear_dma_buf_staging(self.device, &self.fns, staging);
                    }
                }
                for cached in self.dma_buf_cache.drain(..) {
                    destroy_cached_dma_buf(self.device, &self.fns, cached);
                }

                for mut slot in self.slots.drain(..) {
                    if let Some(in_flight) = slot.in_flight_dma_buf.take() {
                        destroy_in_flight_dma_buf(self.device, &self.fns, in_flight);
                    }
                    // SAFETY: Device is idle; each handle was created on `self.device`.
                    unsafe {
                        if slot.transfer_fence != 0 {
                            (self.fns.destroy_fence)(self.device, slot.transfer_fence, ptr::null());
                        }
                        if slot.transfer_done_sem != 0 {
                            (self.fns.destroy_semaphore)(
                                self.device,
                                slot.transfer_done_sem,
                                ptr::null(),
                            );
                        }
                        if slot.fence != 0 {
                            (self.fns.destroy_fence)(self.device, slot.fence, ptr::null());
                        }
                        if slot.vk_semaphore != 0 {
                            (self.fns.destroy_semaphore)(
                                self.device,
                                slot.vk_semaphore,
                                ptr::null(),
                            );
                        }
                        if slot.nv12_buffer != 0 {
                            (self.fns.destroy_buffer)(self.device, slot.nv12_buffer, ptr::null());
                        }
                        if slot.nv12_memory != 0 {
                            (self.fns.free_memory)(self.device, slot.nv12_memory, ptr::null());
                        }
                    }
                }

                // SAFETY: Device is idle; destroy static compute pipeline resources in reverse order.
                unsafe {
                    if let Some(xfer) = self.transfer.take()
                        && xfer.command_pool != 0
                    {
                        (self.fns.destroy_command_pool)(
                            self.device,
                            xfer.command_pool,
                            ptr::null(),
                        );
                    }
                    if self.command_pool != 0 {
                        (self.fns.destroy_command_pool)(
                            self.device,
                            self.command_pool,
                            ptr::null(),
                        );
                    }
                    if self.descriptor_pool != 0 {
                        (self.fns.destroy_descriptor_pool)(
                            self.device,
                            self.descriptor_pool,
                            ptr::null(),
                        );
                    }
                    if self.pipeline != 0 {
                        (self.fns.destroy_pipeline)(self.device, self.pipeline, ptr::null());
                    }
                    if self.pipeline_layout != 0 {
                        (self.fns.destroy_pipeline_layout)(
                            self.device,
                            self.pipeline_layout,
                            ptr::null(),
                        );
                    }
                    if self.descriptor_set_layout != 0 {
                        (self.fns.destroy_descriptor_set_layout)(
                            self.device,
                            self.descriptor_set_layout,
                            ptr::null(),
                        );
                    }
                    if self.shader_module != 0 {
                        (self.fns.destroy_shader_module)(
                            self.device,
                            self.shader_module,
                            ptr::null(),
                        );
                    }
                    if self.sampler != 0 {
                        (self.fns.destroy_sampler)(self.device, self.sampler, ptr::null());
                    }
                    (self.fns.destroy_device)(self.device, ptr::null());
                }
            }
        }
    }

    fn destroy_cached_dma_buf(device: VkDevice, fns: &DeviceFns, cached: CachedDmaBufImport) {
        // SAFETY: Caller verified all submissions referencing `cached` have completed or device is idle.
        unsafe {
            if cached.image_view != 0 {
                (fns.destroy_image_view)(device, cached.image_view, ptr::null());
            }
            if cached.image != 0 {
                (fns.destroy_image)(device, cached.image, ptr::null());
            }
            free_memories(device, fns, cached.memories);
        }
    }

    fn destroy_linear_dma_buf_staging(
        device: VkDevice,
        fns: &DeviceFns,
        staging: LinearDmaBufStaging,
    ) {
        // SAFETY: Caller verified all submissions referencing `staging` have completed or device is idle.
        unsafe {
            if staging.image_view != 0 {
                (fns.destroy_image_view)(device, staging.image_view, ptr::null());
            }
            if staging.image != 0 {
                (fns.destroy_image)(device, staging.image, ptr::null());
            }
            if staging.image_memory != 0 {
                (fns.free_memory)(device, staging.image_memory, ptr::null());
            }
        }
    }

    fn dma_buf_cache_key(
        frame: &DmaBufFrame,
        vk_format: VkFormat,
        modifier: u64,
        stage_linear: bool,
        disjoint: bool,
        alpha_swizzle_one: bool,
    ) -> Option<DmaBufImportKey> {
        let mut objects = Vec::with_capacity(frame.objects().len());
        for obj in frame.objects() {
            // SAFETY: `libc::stat` is a POD C struct zero-initialized prior to `fstat`.
            let mut st: libc::stat = unsafe { mem::zeroed() };
            // SAFETY: `obj.file().as_raw_fd()` is a live open DMA-BUF FD and `&mut st` is valid.
            let rc = unsafe { libc::fstat(obj.file().as_raw_fd(), &mut st) };
            if rc != 0 || st.st_ino == 0 {
                return None;
            }
            objects.push((st.st_dev, st.st_ino));
        }
        let planes = frame
            .planes()
            .iter()
            .map(|p| (p.offset(), p.pitch(), p.object_index()))
            .collect();
        Some(DmaBufImportKey {
            width: frame.width(),
            height: frame.height(),
            vk_format,
            modifier,
            stage_linear,
            disjoint,
            alpha_swizzle_one,
            planes,
            objects,
        })
    }

    fn destroy_in_flight_dma_buf(device: VkDevice, fns: &DeviceFns, in_flight: InFlightDmaBuf) {
        // SAFETY: Caller verified the fence for this submission has signaled or device is idle.
        unsafe {
            for sem in in_flight.temp_semaphores {
                if sem != 0 {
                    (fns.destroy_semaphore)(device, sem, ptr::null());
                }
            }
            if in_flight.image_view != 0 {
                (fns.destroy_image_view)(device, in_flight.image_view, ptr::null());
            }
            if in_flight.image != 0 {
                (fns.destroy_image)(device, in_flight.image, ptr::null());
            }
            free_memories(device, fns, in_flight.memories);
        }
    }

    fn free_memories(device: VkDevice, fns: &DeviceFns, memories: Vec<VkDeviceMemory>) {
        for mem in memories {
            if mem != 0 {
                // SAFETY: `mem` is a valid device memory handle no longer in use by any submission.
                unsafe { (fns.free_memory)(device, mem, ptr::null()) };
            }
        }
    }

    fn destroy_shm_staging(device: VkDevice, fns: &DeviceFns, staging: ShmStaging) {
        // SAFETY: Caller verified prior SHM submission fence signaled or device is idle.
        unsafe {
            if staging.image_view != 0 {
                (fns.destroy_image_view)(device, staging.image_view, ptr::null());
            }
            if staging.image != 0 {
                (fns.destroy_image)(device, staging.image, ptr::null());
            }
            if staging.image_memory != 0 {
                (fns.free_memory)(device, staging.image_memory, ptr::null());
            }
            if staging.staging_memory != 0 {
                (fns.unmap_memory)(device, staging.staging_memory);
            }
            if staging.staging_buffer != 0 {
                (fns.destroy_buffer)(device, staging.staging_buffer, ptr::null());
            }
            if staging.staging_memory != 0 {
                (fns.free_memory)(device, staging.staging_memory, ptr::null());
            }
        }
    }

    fn select_queue_families(
        instance: &VulkanInstance,
        phys_dev: VkPhysicalDevice,
    ) -> Result<(u32, Option<u32>), VulkanBridgeError> {
        let mut count: u32 = 0;
        // SAFETY: Count-only query for queue families on a valid `VkPhysicalDevice`.
        unsafe {
            (instance.fns.get_physical_device_queue_family_properties)(
                phys_dev,
                &mut count,
                ptr::null_mut(),
            );
        }
        if count == 0 {
            return Err(VulkanBridgeError::NoComputeQueueFamily);
        }
        let mut families = vec![
            VkQueueFamilyProperties {
                queue_flags: 0,
                queue_count: 0,
                timestamp_valid_bits: 0,
                min_image_transfer_granularity: VkExtent3D {
                    width: 0,
                    height: 0,
                    depth: 0,
                },
            };
            count as usize
        ];
        // SAFETY: `families` has `count` writable elements.
        unsafe {
            (instance.fns.get_physical_device_queue_family_properties)(
                phys_dev,
                &mut count,
                families.as_mut_ptr(),
            );
        }
        // Prefer a combined GRAPHICS|COMPUTE queue family (family 0 on NVIDIA) so all DRM image
        // modifiers and optimal-image transfer ops are guaranteed supported; fall back to any COMPUTE.
        let compute_qf = families
            .iter()
            .enumerate()
            .find(|(_, props)| {
                props.queue_count > 0
                    && (props.queue_flags & (VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT))
                        == (VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT)
            })
            .or_else(|| {
                families.iter().enumerate().find(|(_, props)| {
                    props.queue_count > 0 && (props.queue_flags & VK_QUEUE_COMPUTE_BIT) != 0
                })
            })
            .map(|(idx, _)| idx as u32)
            .ok_or(VulkanBridgeError::NoComputeQueueFamily)?;

        // Also select a dedicated async DMA transfer queue family (TRANSFER without GRAPHICS or
        // COMPUTE, e.g. family 1 on NVIDIA Ampere) with 1x1x1 image copy granularity so linear
        // cross-GPU DMA-BUF staging runs on the hardware copy engine with 0% SM contention.
        let transfer_qf = families
            .iter()
            .enumerate()
            .find(|(idx, props)| {
                (*idx as u32) != compute_qf
                    && props.queue_count > 0
                    && (props.queue_flags & VK_QUEUE_TRANSFER_BIT) != 0
                    && (props.queue_flags & (VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT)) == 0
                    && props.min_image_transfer_granularity.width == 1
                    && props.min_image_transfer_granularity.height == 1
                    && props.min_image_transfer_granularity.depth == 1
            })
            .map(|(idx, _)| idx as u32);

        Ok((compute_qf, transfer_qf))
    }

    fn map_pixel_format(format: RawPixelFormat) -> (VkFormat, VkComponentMapping) {
        let alpha = match format {
            RawPixelFormat::Bgrx | RawPixelFormat::Rgbx => VK_COMPONENT_SWIZZLE_ONE,
            RawPixelFormat::Bgra | RawPixelFormat::Rgba => VK_COMPONENT_SWIZZLE_IDENTITY,
        };
        let vk_format = match format {
            RawPixelFormat::Bgrx | RawPixelFormat::Bgra => VK_FORMAT_B8G8R8A8_UNORM,
            RawPixelFormat::Rgbx | RawPixelFormat::Rgba => VK_FORMAT_R8G8B8A8_UNORM,
        };
        (
            vk_format,
            VkComponentMapping {
                r: VK_COMPONENT_SWIZZLE_IDENTITY,
                g: VK_COMPONENT_SWIZZLE_IDENTITY,
                b: VK_COMPONENT_SWIZZLE_IDENTITY,
                a: alpha,
            },
        )
    }

    fn duplicate_fd(raw_fd: RawFd) -> Result<OwnedFd, VulkanBridgeError> {
        // SAFETY: `raw_fd` is borrowed from a live `DmaBufObject`'s `File` solely to dup it.
        unsafe { BorrowedFd::borrow_raw(raw_fd) }
            .try_clone_to_owned()
            .map_err(|source| VulkanBridgeError::Io {
                operation: "DMA-BUF dup",
                source,
            })
    }

    fn is_ioctl_unsupported(errno: Option<i32>) -> bool {
        matches!(errno, Some(libc::ENOTTY | libc::EINVAL | libc::ENOSYS))
    }

    /// Export a Linux `sync_file` FD representing pending writers on `dma_buf_fd`.
    ///
    /// Returns `Ok(None)` when the kernel does not implement `DMA_BUF_IOCTL_EXPORT_SYNC_FILE`
    /// (`ENOTTY`/`EINVAL`/`ENOSYS`) so the caller can fall back gracefully to `poll` + fence wait.
    fn export_dma_buf_sync_file(dma_buf_fd: RawFd) -> Result<Option<OwnedFd>, VulkanBridgeError> {
        let mut req = DmaBufExportSyncFile {
            flags: DMA_BUF_SYNC_READ,
            fd: -1,
        };
        loop {
            // SAFETY: `dma_buf_fd` is a valid live DMA-BUF descriptor and `req` matches the kernel
            // `struct dma_buf_export_sync_file` layout for `DMA_BUF_IOCTL_EXPORT_SYNC_FILE`.
            let rc = unsafe { libc::ioctl(dma_buf_fd, DMA_BUF_IOCTL_EXPORT_SYNC_FILE, &mut req) };
            if rc == 0 {
                if req.fd < 0 {
                    return Ok(None);
                }
                // SAFETY: Kernel returned a freshly owned `sync_file` FD.
                return Ok(Some(unsafe { OwnedFd::from_raw_fd(req.fd) }));
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            if is_ioctl_unsupported(err.raw_os_error()) {
                return Ok(None);
            }
            return Err(VulkanBridgeError::Io {
                operation: "DMA_BUF_IOCTL_EXPORT_SYNC_FILE",
                source: err,
            });
        }
    }

    /// Attach an exported GPU read-completion `sync_file` onto `dma_buf_fd`.
    ///
    /// Returns `Ok(true)` on success, `Ok(false)` when unsupported by the kernel (`ENOTTY`/`EINVAL`/`ENOSYS`).
    fn import_dma_buf_sync_file(
        dma_buf_fd: RawFd,
        sync_fd: RawFd,
    ) -> Result<bool, VulkanBridgeError> {
        let req = DmaBufImportSyncFile {
            flags: DMA_BUF_SYNC_READ,
            fd: sync_fd,
        };
        loop {
            // SAFETY: Both descriptors are live and `req` matches `struct dma_buf_import_sync_file`.
            let rc = unsafe { libc::ioctl(dma_buf_fd, DMA_BUF_IOCTL_IMPORT_SYNC_FILE, &req) };
            if rc == 0 {
                return Ok(true);
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            if is_ioctl_unsupported(err.raw_os_error()) {
                return Ok(false);
            }
            return Err(VulkanBridgeError::Io {
                operation: "DMA_BUF_IOCTL_IMPORT_SYNC_FILE",
                source: err,
            });
        }
    }

    fn poll_dma_buf_readable(
        dma_buf_fd: RawFd,
        timeout_ms: c_int,
    ) -> Result<(), VulkanBridgeError> {
        let mut pfd = libc::pollfd {
            fd: dma_buf_fd,
            events: libc::POLLIN,
            revents: 0,
        };
        loop {
            // SAFETY: `pfd` points to 1 valid `pollfd` struct with a live file descriptor.
            let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
            if rc >= 0 {
                return Ok(());
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(VulkanBridgeError::Io {
                operation: "poll(DMA-BUF)",
                source: err,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use std::mem::{offset_of, size_of};

    use super::*;

    #[test]
    fn vulkan_physical_device_and_modifier_ffi_abi() {
        assert_eq!(
            ffi::DMA_BUF_IOCTL_EXPORT_SYNC_FILE,
            0xc008_6202_u32 as libc::Ioctl
        );
        assert_eq!(
            ffi::DMA_BUF_IOCTL_IMPORT_SYNC_FILE,
            0x4008_6203_u32 as libc::Ioctl
        );
        assert_eq!(size_of::<ffi::DmaBufExportSyncFile>(), 8);
        assert_eq!(size_of::<ffi::DmaBufImportSyncFile>(), 8);
        assert_eq!(ffi::VK_API_VERSION_1_2, 0x0040_2000);

        assert_eq!(size_of::<ffi::VkPhysicalDeviceLimitsRaw>(), 504);
        assert_eq!(size_of::<ffi::VkPhysicalDeviceProperties>(), 824);
        assert_eq!(offset_of!(ffi::VkPhysicalDeviceProperties, vendor_id), 8);
        assert_eq!(offset_of!(ffi::VkPhysicalDeviceProperties, device_name), 20);
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceProperties, pipeline_cache_uuid),
            276
        );
        assert_eq!(offset_of!(ffi::VkPhysicalDeviceProperties, limits), 296);
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceProperties, sparse_properties),
            800
        );

        assert_eq!(size_of::<ffi::VkPhysicalDeviceProperties2>(), 840);
        assert_eq!(offset_of!(ffi::VkPhysicalDeviceProperties2, properties), 16);

        assert_eq!(size_of::<ffi::VkPhysicalDeviceIDProperties>(), 64);
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceIDProperties, device_uuid),
            16
        );
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceIDProperties, device_luid_valid),
            60
        );

        assert_eq!(size_of::<ffi::VkPhysicalDeviceDrmPropertiesEXT>(), 56);
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceDrmPropertiesEXT, has_primary),
            16
        );
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceDrmPropertiesEXT, has_render),
            20
        );
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceDrmPropertiesEXT, render_major),
            40
        );
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceDrmPropertiesEXT, render_minor),
            48
        );

        assert_eq!(size_of::<ffi::VkDrmFormatModifierPropertiesEXT>(), 16);
        assert_eq!(size_of::<ffi::VkDrmFormatModifierPropertiesListEXT>(), 32);
        assert_eq!(
            size_of::<ffi::VkPhysicalDeviceImageDrmFormatModifierInfoEXT>(),
            40
        );
        assert_eq!(
            size_of::<ffi::VkPhysicalDeviceExternalImageFormatInfo>(),
            24
        );
        assert_eq!(size_of::<ffi::VkExternalImageFormatProperties>(), 32);
        assert_eq!(size_of::<ffi::VkPhysicalDeviceImageFormatInfo2>(), 40);
        assert_eq!(size_of::<ffi::VkImageFormatProperties2>(), 48);
        assert_eq!(
            offset_of!(ffi::VkImageFormatProperties2, image_format_properties),
            16
        );
        assert_eq!(size_of::<ffi::VkPhysicalDeviceMemoryProperties>(), 520);
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceMemoryProperties, memory_types),
            4
        );
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceMemoryProperties, memory_heap_count),
            260
        );
        assert_eq!(
            offset_of!(ffi::VkPhysicalDeviceMemoryProperties, memory_heaps),
            264
        );
    }

    #[test]
    fn vulkan_memory_sync_and_pipeline_ffi_abi() {
        assert_eq!(size_of::<ffi::VkExternalMemoryImageCreateInfo>(), 24);
        assert_eq!(
            size_of::<ffi::VkImageDrmFormatModifierExplicitCreateInfoEXT>(),
            40
        );
        assert_eq!(size_of::<ffi::VkSubresourceLayout>(), 40);
        assert_eq!(size_of::<ffi::VkMemoryFdPropertiesKHR>(), 24);
        assert_eq!(size_of::<ffi::VkImportMemoryFdInfoKHR>(), 24);
        assert_eq!(size_of::<ffi::VkMemoryGetFdInfoKHR>(), 32);
        assert_eq!(size_of::<ffi::VkExportMemoryAllocateInfo>(), 24);
        assert_eq!(size_of::<ffi::VkMemoryDedicatedAllocateInfo>(), 32);
        assert_eq!(size_of::<ffi::VkExternalMemoryBufferCreateInfo>(), 24);
        assert_eq!(size_of::<ffi::VkExportSemaphoreCreateInfo>(), 24);
        assert_eq!(size_of::<ffi::VkSemaphoreGetFdInfoKHR>(), 32);
        assert_eq!(size_of::<ffi::VkImportSemaphoreFdInfoKHR>(), 40);
        assert_eq!(size_of::<ffi::VkBindImageMemoryInfo>(), 40);
        assert_eq!(size_of::<ffi::VkBindImagePlaneMemoryInfo>(), 24);
        assert_eq!(size_of::<ffi::VkImageMemoryRequirementsInfo2>(), 24);
        assert_eq!(size_of::<ffi::VkImagePlaneMemoryRequirementsInfo>(), 24);
        assert_eq!(size_of::<ffi::VkMemoryRequirements2>(), 40);
        assert_eq!(
            offset_of!(ffi::VkMemoryRequirements2, memory_requirements),
            16
        );
        assert_eq!(size_of::<ffi::VkBufferCreateInfo>(), 56);
        assert_eq!(size_of::<ffi::VkImageCreateInfo>(), 88);
        assert_eq!(size_of::<ffi::VkImageViewCreateInfo>(), 80);
        assert_eq!(size_of::<ffi::VkSamplerCreateInfo>(), 80);
        assert_eq!(size_of::<ffi::VkWriteDescriptorSet>(), 64);
        assert_eq!(size_of::<ffi::VkImageMemoryBarrier>(), 72);
        assert_eq!(size_of::<ffi::VkBufferMemoryBarrier>(), 56);
        assert_eq!(size_of::<ffi::VkBufferImageCopy>(), 56);
        assert_eq!(size_of::<ffi::VkImageCopy>(), 68);
        assert_eq!(size_of::<ffi::VkSubmitInfo>(), 72);
        assert_eq!(size_of::<PushConstants>(), 28);
    }

    #[test]
    fn modifier_filter_drops_invalid_sentinel_unsampled_and_excess_planes() {
        let nvidia_tiled = 0x0300_0000_0060_6014_u64;
        let filtered = filter_and_order_modifiers(&[
            (DRM_FORMAT_MOD_INVALID, 1, 0x1),
            (0, 1, 0x4001),
            (nvidia_tiled, 1, 0x1),
            (nvidia_tiled, 1, 0x1),          // duplicate
            (0x0300_0000_0060_6015, 0, 0x1), // 0 planes
            (0x0300_0000_0060_6016, 5, 0x1), // >4 planes
            (0x0300_0000_0060_6017, 1, 0x0), // not sampled
        ]);
        assert_eq!(
            filtered,
            vec![
                VulkanDmaBufModifier {
                    value: nvidia_tiled,
                    plane_count: 1,
                    supports_transfer_src: false,
                },
                VulkanDmaBufModifier {
                    value: 0,
                    plane_count: 1,
                    supports_transfer_src: true,
                },
            ]
        );
    }

    #[test]
    fn align_up_rounds_nv12_pitch_to_256_bytes() {
        assert_eq!(align_up(640, NV12_PITCH_ALIGNMENT), 768);
        assert_eq!(align_up(1_920, NV12_PITCH_ALIGNMENT), 2_048);
        assert_eq!(align_up(2_560, NV12_PITCH_ALIGNMENT), 2_560);
        assert_eq!(align_up(3_840, NV12_PITCH_ALIGNMENT), 3_840);
    }
}

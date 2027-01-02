//! Runtime-loaded CUDA Driver API bindings for Linux NVENC and Vulkan interop.
//!
//! All FFI types, constants, and function signatures are derived exclusively from
//! the pinned MIT `FFmpeg/nv-codec-headers` (`dynlink_cuda.h` / `dynlink_loader.h`).
//! `libcuda.so.1` is loaded dynamically via `dlopen(..., RTLD_LAZY | RTLD_LOCAL)`
//! and cached for process lifetime so `tungstn-video-worker` carries zero `DT_NEEDED`
//! dependency on CUDA or NVIDIA driver libraries.

use std::{ffi::c_void, os::fd::OwnedFd};

use thiserror::Error;

use crate::RawPixelFormat;

/// Errors returned by dynamic CUDA Driver API loading and operations.
#[derive(Debug, Error)]
pub(crate) enum CudaError {
    #[error("libcuda.so.1 is unavailable: {0}")]
    LibraryUnavailable(String),
    #[error("libcuda.so.1 is missing required symbol `{0}`")]
    MissingSymbol(&'static str),
    #[error("CUDA driver reported zero usable GPU devices")]
    NoDevices,
    #[error("CUDA external memory/semaphore interop symbols are unavailable in this driver")]
    ExternalInteropUnsupported,
    #[error("CUDA {operation} failed with {name} ({code})")]
    Driver {
        operation: &'static str,
        code: u32,
        name: String,
    },
    #[error("invalid CUDA argument: {0}")]
    InvalidArgument(&'static str),
}

impl CudaError {
    /// Returns `true` when the driver reported an unrecoverable device/context loss.
    pub(crate) const fn is_device_lost(&self) -> bool {
        matches!(
            self,
            Self::Driver {
                code: ffi::CUDA_ERROR_LAUNCH_TIMEOUT
                    | ffi::CUDA_ERROR_CONTEXT_IS_DESTROYED
                    | ffi::CUDA_ERROR_LAUNCH_FAILED,
                ..
            }
        )
    }

    /// Returns `true` when the driver ran out of device or host memory.
    pub(crate) const fn is_out_of_memory(&self) -> bool {
        matches!(
            self,
            Self::Driver {
                code: ffi::CUDA_ERROR_OUT_OF_MEMORY,
                ..
            }
        )
    }
}

/// Static metadata for one enumerated CUDA device.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CudaDeviceInfo {
    pub(crate) ordinal: i32,
    pub(crate) name: String,
    pub(crate) uuid: [u8; 16],
    pub(crate) pci_bus_id: Option<String>,
    pub(crate) driver_version: i32,
}

/// Process-lifetime handle to the dynamically loaded CUDA Driver API (`libcuda.so.1`).
pub(crate) struct CudaLibrary {
    symbols: &'static ffi::CudaSymbols,
}

impl CudaLibrary {
    /// Load `libcuda.so.1` via `dlopen` (cached once per process) and run `cuInit(0)`.
    pub(crate) fn load() -> Result<Self, CudaError> {
        let symbols = ffi::load_symbols()?;
        symbols.init()?;
        Ok(Self { symbols })
    }

    /// Enumerate all CUDA-capable NVIDIA devices visible to this process.
    pub(crate) fn enumerate_devices(&self) -> Result<Vec<CudaDeviceInfo>, CudaError> {
        let count = self.symbols.device_count()?;
        if count <= 0 {
            return Err(CudaError::NoDevices);
        }
        let driver_version = self.symbols.driver_version().unwrap_or(0);
        let mut devices = Vec::with_capacity(count as usize);
        for ordinal in 0..count {
            let dev = self.symbols.device_get(ordinal)?;
            let name = self.symbols.device_name(dev)?;
            let uuid = self.symbols.device_uuid(dev)?;
            let pci_bus_id = self.symbols.device_pci_bus_id(dev).ok();
            devices.push(CudaDeviceInfo {
                ordinal,
                name,
                uuid,
                pci_bus_id,
                driver_version,
            });
        }
        Ok(devices)
    }

    /// Retain the primary CUDA context for `ordinal` configured with `CU_CTX_SCHED_BLOCKING_SYNC`.
    pub(crate) fn retain_primary_context(&self, ordinal: i32) -> Result<CudaContext, CudaError> {
        let dev = self.symbols.device_get(ordinal)?;
        let name = self.symbols.device_name(dev)?;
        let uuid = self.symbols.device_uuid(dev)?;
        let pci_bus_id = self.symbols.device_pci_bus_id(dev).ok();
        let driver_version = self.symbols.driver_version().unwrap_or(0);
        let handle = self.symbols.retain_primary_ctx(dev)?;
        Ok(CudaContext {
            handle,
            info: CudaDeviceInfo {
                ordinal,
                name,
                uuid,
                pci_bus_id,
                driver_version,
            },
        })
    }
}

/// Owned reference to a CUDA primary context retained via `cuDevicePrimaryCtxRetain`.
///
/// The context is pushed/popped explicitly around each driver call via [`CudaContext::push_current`]
/// so it can safely move to the dedicated NVENC encode thread.
pub(crate) struct CudaContext {
    handle: ffi::PrimaryContextHandle,
    info: CudaDeviceInfo,
}

impl CudaContext {
    /// Raw `CUcontext` pointer for `NvencDeviceHandle::Cuda`.
    pub(crate) fn raw_ptr(&self) -> *mut c_void {
        self.handle.raw_ptr()
    }

    /// Device metadata captured when the context was retained.
    pub(crate) fn device_info(&self) -> &CudaDeviceInfo {
        &self.info
    }

    /// 16-byte GPU UUID matching `VkPhysicalDeviceIDProperties::deviceUUID`.
    pub(crate) const fn uuid(&self) -> [u8; 16] {
        self.info.uuid
    }

    /// Push this context onto the calling thread's CUDA context stack until the guard drops.
    pub(crate) fn push_current(&self) -> Result<CudaCtxGuard<'_>, CudaError> {
        self.handle.push_current()
    }

    /// Quarantine this context after an unrecoverable timeout or device-lost fault so teardown
    /// cannot hang inside `cuDevicePrimaryCtxRelease`.
    pub(crate) fn mark_poisoned(&mut self) {
        self.handle.mark_poisoned();
    }

    /// Create a dedicated non-blocking CUDA stream bound to this context.
    pub(crate) fn create_non_blocking_stream(&self) -> Result<CudaStream, CudaError> {
        let _guard = self.push_current()?;
        let handle = self.handle.symbols().create_non_blocking_stream()?;
        Ok(CudaStream { handle })
    }

    /// Import a Vulkan-exported `OPAQUE_FD` device allocation and map a linear device buffer slice.
    ///
    /// Ownership of `fd` transfers to the CUDA driver on success; on failure `fd` is closed cleanly.
    pub(crate) fn import_external_memory_fd(
        &self,
        fd: OwnedFd,
        allocation_size: u64,
        buffer_offset: u64,
        buffer_size: u64,
    ) -> Result<CudaExternalMemory, CudaError> {
        if allocation_size == 0 || buffer_size == 0 {
            return Err(CudaError::InvalidArgument(
                "external memory allocation and mapped buffer sizes must be non-zero",
            ));
        }
        let end = buffer_offset
            .checked_add(buffer_size)
            .ok_or(CudaError::InvalidArgument("external memory range overflow"))?;
        if end > allocation_size {
            return Err(CudaError::InvalidArgument(
                "mapped buffer slice exceeds external memory allocation size",
            ));
        }
        let _guard = self.push_current()?;
        let handle = self.handle.symbols().import_external_memory_fd(
            fd,
            allocation_size,
            buffer_offset,
            buffer_size,
        )?;
        Ok(CudaExternalMemory { handle })
    }

    /// Import a Vulkan-exported binary `OPAQUE_FD` semaphore for stream ordering.
    ///
    /// Ownership of `fd` transfers to the CUDA driver on success; on failure `fd` is closed cleanly.
    pub(crate) fn import_external_semaphore_fd(
        &self,
        fd: OwnedFd,
    ) -> Result<CudaExternalSemaphore, CudaError> {
        let _guard = self.push_current()?;
        let handle = self.handle.symbols().import_external_semaphore_fd(fd)?;
        Ok(CudaExternalSemaphore { handle })
    }

    /// Allocate a 2D-pitched linear NV12 device buffer (`width` bytes × `height * 3 / 2` rows).
    pub(crate) fn allocate_pitched_nv12(
        &self,
        width: u32,
        height: u32,
    ) -> Result<CudaPitchedNv12Buffer, CudaError> {
        if width < 2 || height < 2 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
            return Err(CudaError::InvalidArgument(
                "NV12 dimensions must be even and at least 2x2",
            ));
        }
        let total_rows = height
            .checked_add(height / 2)
            .ok_or(CudaError::InvalidArgument("NV12 height overflow"))?;
        let _guard = self.push_current()?;
        let handle = self
            .handle
            .symbols()
            .alloc_pitch(width as usize, total_rows as usize)?;
        Ok(CudaPitchedNv12Buffer { handle })
    }

    /// Allocate a page-locked host buffer via `cuMemHostAlloc` for async DMA transfers.
    pub(crate) fn allocate_pinned_host(
        &self,
        byte_len: usize,
    ) -> Result<CudaPinnedHostBuffer, CudaError> {
        if byte_len == 0 {
            return Err(CudaError::InvalidArgument(
                "pinned host buffer length must be non-zero",
            ));
        }
        let _guard = self.push_current()?;
        let handle = self.handle.symbols().alloc_pinned_host(byte_len)?;
        Ok(CudaPinnedHostBuffer { handle })
    }

    /// Synchronously copy a 2D-pitched NV12 VRAM surface into a tightly packed host `Vec<u8>`.
    ///
    /// Used by hardware qualification tests to verify Vulkan compute BT.709 NV12 output.
    pub(crate) fn download_nv12_sync(
        &self,
        device_ptr: u64,
        device_pitch: usize,
        width: u32,
        height: u32,
    ) -> Result<Vec<u8>, CudaError> {
        if width < 2 || height < 2 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
            return Err(CudaError::InvalidArgument(
                "NV12 readback dimensions must be even and at least 2x2",
            ));
        }
        let width_bytes = width as usize;
        if device_pitch < width_bytes {
            return Err(CudaError::InvalidArgument(
                "device pitch is smaller than frame width",
            ));
        }
        let total_rows = (height as usize) * 3 / 2;
        let total_bytes = width_bytes
            .checked_mul(total_rows)
            .ok_or(CudaError::InvalidArgument("NV12 readback size overflow"))?;
        let mut host = vec![0_u8; total_bytes];
        let _guard = self.push_current()?;
        self.handle.symbols().memcpy_2d_dtoh_sync(
            device_ptr,
            device_pitch,
            &mut host,
            width_bytes,
            width_bytes,
            total_rows,
        )?;
        Ok(host)
    }
}

/// RAII guard restoring the thread's previous CUDA context on drop.
pub(crate) struct CudaCtxGuard<'a> {
    _guard: ffi::CtxPushGuard<'a>,
}

/// Owned non-blocking CUDA stream (`CU_STREAM_NON_BLOCKING`).
pub(crate) struct CudaStream {
    handle: ffi::StreamHandle,
}

impl CudaStream {
    /// Raw `CUstream` pointer for `nvEncSetIOCudaStreams`.
    pub(crate) fn raw_ptr(&self) -> *mut c_void {
        self.handle.raw_ptr()
    }

    /// Enqueue a GPU-side wait on a Vulkan-signaled `OPAQUE_FD` binary semaphore.
    pub(crate) fn wait_external_semaphore(
        &self,
        ctx: &CudaContext,
        semaphore: &CudaExternalSemaphore,
    ) -> Result<(), CudaError> {
        let _guard = ctx.push_current()?;
        self.handle.wait_external_semaphore(&semaphore.handle)
    }

    /// Enqueue an asynchronous 2D host-to-device copy from pinned memory into a pitched device surface.
    #[allow(
        clippy::too_many_arguments,
        reason = "explicit 2D DMA source/destination pointers and pitches mirror CUDA_MEMCPY2D"
    )]
    pub(crate) fn copy_host_to_device_2d_async(
        &self,
        ctx: &CudaContext,
        src: &CudaPinnedHostBuffer,
        src_pitch: usize,
        dst_device_ptr: u64,
        dst_pitch: usize,
        width_in_bytes: usize,
        height: usize,
    ) -> Result<(), CudaError> {
        if src_pitch < width_in_bytes || dst_pitch < width_in_bytes {
            return Err(CudaError::InvalidArgument(
                "copy pitch is smaller than row width",
            ));
        }
        let required = src_pitch
            .checked_mul(height)
            .ok_or(CudaError::InvalidArgument("source copy size overflow"))?;
        if required > src.len() {
            return Err(CudaError::InvalidArgument(
                "source pinned buffer is smaller than the requested 2D transfer",
            ));
        }
        let _guard = ctx.push_current()?;
        self.handle.memcpy_2d_htod_async(
            src.handle.as_ptr(),
            src_pitch,
            dst_device_ptr,
            dst_pitch,
            width_in_bytes,
            height,
        )
    }

    /// Block until all previously enqueued work on this stream completes.
    pub(crate) fn synchronize(&self, ctx: &CudaContext) -> Result<(), CudaError> {
        let _guard = ctx.push_current()?;
        self.handle.synchronize()
    }

    /// Quarantine this stream so teardown skips `cuStreamDestroy_v2`.
    pub(crate) fn mark_poisoned(&mut self) {
        self.handle.mark_poisoned();
    }
}

/// Imported Vulkan `OPAQUE_FD` memory object plus its mapped linear `CUdeviceptr`.
pub(crate) struct CudaExternalMemory {
    handle: ffi::ExternalMemoryHandle,
}

impl CudaExternalMemory {
    /// Device virtual address of the mapped NV12 buffer (suitable for `nvEncRegisterResource`).
    pub(crate) const fn device_ptr(&self) -> u64 {
        self.handle.device_ptr()
    }

    /// Quarantine on fatal GPU fault so drop skips `cuMemFree_v2` / `cuDestroyExternalMemory`.
    pub(crate) fn mark_poisoned(&mut self) {
        self.handle.mark_poisoned();
    }
}

/// Imported Vulkan binary `OPAQUE_FD` semaphore.
pub(crate) struct CudaExternalSemaphore {
    handle: ffi::ExternalSemaphoreHandle,
}

impl CudaExternalSemaphore {
    /// Quarantine on fatal GPU fault so drop skips `cuDestroyExternalSemaphore`.
    pub(crate) fn mark_poisoned(&mut self) {
        self.handle.mark_poisoned();
    }
}

/// CUDA-owned 2D-pitched NV12 VRAM buffer (`cuMemAllocPitch_v2`).
pub(crate) struct CudaPitchedNv12Buffer {
    handle: ffi::PitchedDeviceHandle,
}

impl CudaPitchedNv12Buffer {
    /// Device virtual address (`CUdeviceptr`).
    pub(crate) const fn device_ptr(&self) -> u64 {
        self.handle.device_ptr()
    }

    /// Row pitch in bytes assigned by `cuMemAllocPitch_v2`.
    pub(crate) const fn pitch(&self) -> u32 {
        self.handle.pitch()
    }

    /// Quarantine on fatal GPU fault so drop skips `cuMemFree_v2`.
    pub(crate) fn mark_poisoned(&mut self) {
        self.handle.mark_poisoned();
    }
}

/// Page-locked host memory (`cuMemHostAlloc`) for async DMA upload into CUDA VRAM.
pub(crate) struct CudaPinnedHostBuffer {
    handle: ffi::PinnedHostHandle,
}

impl CudaPinnedHostBuffer {
    /// Byte length of the pinned allocation.
    pub(crate) const fn len(&self) -> usize {
        self.handle.len()
    }

    /// Mutable view of the pinned host allocation.
    pub(crate) fn as_mut_slice(&mut self) -> &mut [u8] {
        self.handle.as_mut_slice()
    }

    /// Quarantine on fatal GPU fault so drop skips `cuMemFreeHost`.
    pub(crate) fn mark_poisoned(&mut self) {
        self.handle.mark_poisoned();
    }
}

/// Pure-Rust Rec.709 limited-range packed RGB/BGRA -> NV12 converter.
///
/// Uses the exact same BT.709 limited-range matrix (`Y in [16, 235]`, `Cb/Cr in [16, 240]`) and
/// left-cosited 4:2:0 chroma siting (`(top_left + bot_left) * 0.5`) as `rgb_to_nv12.comp`.
/// Used when `libvulkan.so.1` is absent on the SHM fallback path.
#[allow(
    clippy::too_many_arguments,
    reason = "explicit source/destination geometry and pitches keep the fallback converter allocation-free"
)]
pub(crate) fn convert_packed_rgb_to_nv12_bt709(
    src: &[u8],
    src_width: u32,
    src_height: u32,
    src_stride: usize,
    format: RawPixelFormat,
    dst: &mut [u8],
    dst_width: u32,
    dst_height: u32,
    dst_pitch: usize,
) -> Result<(), CudaError> {
    if src_width == 0
        || src_height == 0
        || dst_width < 2
        || dst_height < 2
        || !dst_width.is_multiple_of(2)
        || !dst_height.is_multiple_of(2)
    {
        return Err(CudaError::InvalidArgument(
            "RGB-to-NV12 dimensions must be non-zero with even output size",
        ));
    }
    let min_src_stride = (src_width as usize) * 4;
    if src_stride < min_src_stride || src.len() < src_stride * (src_height as usize) {
        return Err(CudaError::InvalidArgument(
            "source RGB buffer is smaller than declared stride and height",
        ));
    }
    let uv_offset = dst_pitch * (dst_height as usize);
    let required_dst = dst_pitch * ((dst_height as usize) * 3 / 2);
    if dst_pitch < (dst_width as usize) || dst.len() < required_dst {
        return Err(CudaError::InvalidArgument(
            "destination NV12 buffer is smaller than declared pitch and height",
        ));
    }

    let bgra_order = matches!(format, RawPixelFormat::Bgra | RawPixelFormat::Bgrx);
    let sw = src_width as usize;
    let sh = src_height as usize;
    let dw = dst_width as usize;
    let dh = dst_height as usize;

    for dy_pair in 0..(dh / 2) {
        let y0 = dy_pair * 2;
        let y1 = y0 + 1;
        let sy0 = (y0 * sh) / dh;
        let sy1 = (y1 * sh) / dh;
        let src_row0 = &src[sy0 * src_stride..sy0 * src_stride + sw * 4];
        let src_row1 = &src[sy1 * src_stride..sy1 * src_stride + sw * 4];
        let dst_y0 = y0 * dst_pitch;
        let dst_y1 = y1 * dst_pitch;
        let dst_uv = uv_offset + dy_pair * dst_pitch;

        for dx_pair in 0..(dw / 2) {
            let x0 = dx_pair * 2;
            let x1 = x0 + 1;
            let sx0 = (x0 * sw) / dw;
            let sx1 = (x1 * sw) / dw;

            let c00 = load_rgb_f32(src_row0, sx0, bgra_order);
            let c10 = load_rgb_f32(src_row0, sx1, bgra_order);
            let c01 = load_rgb_f32(src_row1, sx0, bgra_order);
            let c11 = load_rgb_f32(src_row1, sx1, bgra_order);

            dst[dst_y0 + x0] = bt709_y(c00);
            dst[dst_y0 + x1] = bt709_y(c10);
            dst[dst_y1 + x0] = bt709_y(c01);
            dst[dst_y1 + x1] = bt709_y(c11);

            let ch = [
                0.5 * (c00[0] + c01[0]),
                0.5 * (c00[1] + c01[1]),
                0.5 * (c00[2] + c01[2]),
            ];
            dst[dst_uv + x0] = bt709_cb(ch);
            dst[dst_uv + x1] = bt709_cr(ch);
        }
    }
    Ok(())
}

/// Populate a synthetic BT.709 limited-range moving NV12 test frame directly into `dst`.
///
/// Used by the Vulkan-independent 4-frame live capability probe so probe latency stays minimal.
pub(crate) fn fill_synthetic_nv12_pattern(
    dst: &mut [u8],
    width: u32,
    height: u32,
    pitch: usize,
    frame_index: u32,
) {
    let w = width as usize;
    let h = height as usize;
    let shift = ((frame_index as usize) * 19) % w.max(1);
    for row in 0..h {
        let row_start = row * pitch;
        let row_slice = &mut dst[row_start..row_start + w];
        for (col, pixel) in row_slice.iter_mut().enumerate() {
            let phase = (col + shift + (row / 2)) % 220;
            *pixel = 16_u8.saturating_add(phase as u8);
        }
    }
    let uv_base = h * pitch;
    for row in 0..(h / 2) {
        let row_start = uv_base + row * pitch;
        let row_slice = &mut dst[row_start..row_start + w];
        let cb = 96_u8.wrapping_add(((frame_index * 11 + row as u32) % 64) as u8);
        let cr = 160_u8.wrapping_sub(((frame_index * 7 + row as u32) % 64) as u8);
        for pair in row_slice.as_chunks_mut::<2>().0 {
            pair[0] = cb;
            pair[1] = cr;
        }
    }
}

#[inline]
fn load_rgb_f32(row: &[u8], x: usize, bgra_order: bool) -> [f32; 3] {
    let off = x * 4;
    if bgra_order {
        [
            f32::from(row[off + 2]) / 255.0,
            f32::from(row[off + 1]) / 255.0,
            f32::from(row[off]) / 255.0,
        ]
    } else {
        [
            f32::from(row[off]) / 255.0,
            f32::from(row[off + 1]) / 255.0,
            f32::from(row[off + 2]) / 255.0,
        ]
    }
}

#[inline]
fn bt709_y(c: [f32; 3]) -> u8 {
    let y = 16.0 + 219.0 * (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]);
    y.round().clamp(16.0, 235.0) as u8
}

#[inline]
fn bt709_cb(c: [f32; 3]) -> u8 {
    let cb = 128.0 + 224.0 * (-0.114_572 * c[0] - 0.385_428 * c[1] + 0.5 * c[2]);
    cb.round().clamp(16.0, 240.0) as u8
}

#[inline]
fn bt709_cr(c: [f32; 3]) -> u8 {
    let cr = 128.0 + 224.0 * (0.5 * c[0] - 0.454_153 * c[1] - 0.045_847 * c[2]);
    cr.round().clamp(16.0, 240.0) as u8
}

mod ffi {
    #![allow(
        unsafe_code,
        reason = "dynamic dlopen/dlsym bindings to libcuda.so.1 derived from MIT nv-codec-headers dynlink_cuda.h"
    )]

    use std::{
        ffi::{CStr, c_char, c_int, c_uint, c_void},
        mem::{self, MaybeUninit},
        os::fd::{AsRawFd, IntoRawFd, OwnedFd},
        ptr, slice,
        sync::OnceLock,
    };

    use super::{CudaCtxGuard, CudaError};

    pub(super) const CUDA_SUCCESS: u32 = 0;
    pub(super) const CUDA_ERROR_OUT_OF_MEMORY: u32 = 2;
    pub(super) const CUDA_ERROR_LAUNCH_TIMEOUT: u32 = 702;
    pub(super) const CUDA_ERROR_PRIMARY_CONTEXT_ACTIVE: u32 = 708;
    pub(super) const CUDA_ERROR_CONTEXT_IS_DESTROYED: u32 = 709;
    pub(super) const CUDA_ERROR_LAUNCH_FAILED: u32 = 719;

    const CU_CTX_SCHED_BLOCKING_SYNC: c_uint = 4;
    const CU_STREAM_NON_BLOCKING: c_uint = 1;
    const CU_MEMORYTYPE_HOST: c_uint = 1;
    const CU_MEMORYTYPE_DEVICE: c_uint = 2;
    const CU_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD: c_uint = 1;
    const CU_EXTERNAL_SEMAPHORE_HANDLE_TYPE_OPAQUE_FD: c_uint = 1;

    pub(super) type CuResult = c_uint;
    pub(super) type CuDevice = c_int;
    pub(super) type CuContext = *mut c_void;
    pub(super) type CuStream = *mut c_void;
    pub(super) type CuDevicePtr = u64;
    pub(super) type CuExternalMemory = *mut c_void;
    pub(super) type CuExternalSemaphore = *mut c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CuUuid {
        pub(super) bytes: [u8; 16],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CudaMemcpy2D {
        pub(super) src_x_in_bytes: usize,
        pub(super) src_y: usize,
        pub(super) src_memory_type: c_uint,
        pub(super) src_host: *const c_void,
        pub(super) src_device: CuDevicePtr,
        pub(super) src_array: *mut c_void,
        pub(super) src_pitch: usize,
        pub(super) dst_x_in_bytes: usize,
        pub(super) dst_y: usize,
        pub(super) dst_memory_type: c_uint,
        pub(super) dst_host: *mut c_void,
        pub(super) dst_device: CuDevicePtr,
        pub(super) dst_array: *mut c_void,
        pub(super) dst_pitch: usize,
        pub(super) width_in_bytes: usize,
        pub(super) height: usize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) union ExternalHandleUnion {
        pub(super) fd: c_int,
        pub(super) win32: [*mut c_void; 2],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CudaExternalMemoryHandleDesc {
        pub(super) handle_type: c_uint,
        pub(super) handle: ExternalHandleUnion,
        pub(super) size: u64,
        pub(super) flags: c_uint,
        pub(super) reserved: [c_uint; 16],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CudaExternalMemoryBufferDesc {
        pub(super) offset: u64,
        pub(super) size: u64,
        pub(super) flags: c_uint,
        pub(super) reserved: [c_uint; 16],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CudaExternalSemaphoreHandleDesc {
        pub(super) handle_type: c_uint,
        pub(super) handle: ExternalHandleUnion,
        pub(super) flags: c_uint,
        pub(super) reserved: [c_uint; 16],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CudaExternalSemaphoreWaitParamsInner {
        pub(super) fence_value: u64,
        pub(super) reserved: [c_uint; 16],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct CudaExternalSemaphoreWaitParams {
        pub(super) params: CudaExternalSemaphoreWaitParamsInner,
        pub(super) flags: c_uint,
        pub(super) reserved: [c_uint; 16],
    }

    type FnCuInit = unsafe extern "C" fn(c_uint) -> CuResult;
    type FnCuDriverGetVersion = unsafe extern "C" fn(*mut c_int) -> CuResult;
    type FnCuDeviceGetCount = unsafe extern "C" fn(*mut c_int) -> CuResult;
    type FnCuDeviceGet = unsafe extern "C" fn(*mut CuDevice, c_int) -> CuResult;
    type FnCuDeviceGetName = unsafe extern "C" fn(*mut c_char, c_int, CuDevice) -> CuResult;
    type FnCuDeviceGetUuid = unsafe extern "C" fn(*mut CuUuid, CuDevice) -> CuResult;
    type FnCuDeviceGetPciBusId = unsafe extern "C" fn(*mut c_char, c_int, CuDevice) -> CuResult;
    type FnCuDevicePrimaryCtxSetFlags = unsafe extern "C" fn(CuDevice, c_uint) -> CuResult;
    type FnCuDevicePrimaryCtxRetain = unsafe extern "C" fn(*mut CuContext, CuDevice) -> CuResult;
    type FnCuDevicePrimaryCtxRelease = unsafe extern "C" fn(CuDevice) -> CuResult;
    type FnCuCtxPushCurrent = unsafe extern "C" fn(CuContext) -> CuResult;
    type FnCuCtxPopCurrent = unsafe extern "C" fn(*mut CuContext) -> CuResult;
    type FnCuStreamCreate = unsafe extern "C" fn(*mut CuStream, c_uint) -> CuResult;
    type FnCuStreamSynchronize = unsafe extern "C" fn(CuStream) -> CuResult;
    type FnCuStreamDestroy = unsafe extern "C" fn(CuStream) -> CuResult;
    type FnCuImportExternalMemory = unsafe extern "C" fn(
        *mut CuExternalMemory,
        *const CudaExternalMemoryHandleDesc,
    ) -> CuResult;
    type FnCuExternalMemoryGetMappedBuffer = unsafe extern "C" fn(
        *mut CuDevicePtr,
        CuExternalMemory,
        *const CudaExternalMemoryBufferDesc,
    ) -> CuResult;
    type FnCuDestroyExternalMemory = unsafe extern "C" fn(CuExternalMemory) -> CuResult;
    type FnCuImportExternalSemaphore = unsafe extern "C" fn(
        *mut CuExternalSemaphore,
        *const CudaExternalSemaphoreHandleDesc,
    ) -> CuResult;
    type FnCuWaitExternalSemaphoresAsync = unsafe extern "C" fn(
        *const CuExternalSemaphore,
        *const CudaExternalSemaphoreWaitParams,
        c_uint,
        CuStream,
    ) -> CuResult;
    type FnCuDestroyExternalSemaphore = unsafe extern "C" fn(CuExternalSemaphore) -> CuResult;
    type FnCuMemAllocPitch =
        unsafe extern "C" fn(*mut CuDevicePtr, *mut usize, usize, usize, c_uint) -> CuResult;
    type FnCuMemFree = unsafe extern "C" fn(CuDevicePtr) -> CuResult;
    type FnCuMemHostAlloc = unsafe extern "C" fn(*mut *mut c_void, usize, c_uint) -> CuResult;
    type FnCuMemFreeHost = unsafe extern "C" fn(*mut c_void) -> CuResult;
    type FnCuMemcpy2D = unsafe extern "C" fn(*const CudaMemcpy2D) -> CuResult;
    type FnCuMemcpy2DAsync = unsafe extern "C" fn(*const CudaMemcpy2D, CuStream) -> CuResult;
    type FnCuGetErrorName = unsafe extern "C" fn(CuResult, *mut *const c_char) -> CuResult;

    pub(super) struct CudaSymbols {
        _lib: *mut c_void,
        cu_init: FnCuInit,
        cu_driver_get_version: FnCuDriverGetVersion,
        cu_device_get_count: FnCuDeviceGetCount,
        cu_device_get: FnCuDeviceGet,
        cu_device_get_name: FnCuDeviceGetName,
        cu_device_get_uuid: FnCuDeviceGetUuid,
        cu_device_get_pci_bus_id: Option<FnCuDeviceGetPciBusId>,
        cu_device_primary_ctx_set_flags: FnCuDevicePrimaryCtxSetFlags,
        cu_device_primary_ctx_retain: FnCuDevicePrimaryCtxRetain,
        cu_device_primary_ctx_release: FnCuDevicePrimaryCtxRelease,
        cu_ctx_push_current: FnCuCtxPushCurrent,
        cu_ctx_pop_current: FnCuCtxPopCurrent,
        cu_stream_create: FnCuStreamCreate,
        cu_stream_synchronize: FnCuStreamSynchronize,
        cu_stream_destroy: FnCuStreamDestroy,
        cu_import_external_memory: Option<FnCuImportExternalMemory>,
        cu_external_memory_get_mapped_buffer: Option<FnCuExternalMemoryGetMappedBuffer>,
        cu_destroy_external_memory: Option<FnCuDestroyExternalMemory>,
        cu_import_external_semaphore: Option<FnCuImportExternalSemaphore>,
        cu_wait_external_semaphores_async: Option<FnCuWaitExternalSemaphoresAsync>,
        cu_destroy_external_semaphore: Option<FnCuDestroyExternalSemaphore>,
        cu_mem_alloc_pitch: FnCuMemAllocPitch,
        cu_mem_free: FnCuMemFree,
        cu_mem_host_alloc: FnCuMemHostAlloc,
        cu_mem_free_host: FnCuMemFreeHost,
        cu_memcpy_2d: FnCuMemcpy2D,
        cu_memcpy_2d_async: FnCuMemcpy2DAsync,
        cu_get_error_name: Option<FnCuGetErrorName>,
    }

    // SAFETY: `CudaSymbols` holds process-lifetime immutable function pointers resolved from
    // `libcuda.so.1` via `dlopen` and is never unloaded.
    unsafe impl Send for CudaSymbols {}
    // SAFETY: All fields are immutable function pointers safe to read concurrently across threads.
    unsafe impl Sync for CudaSymbols {}

    static CUDA_SYMBOLS: OnceLock<Result<CudaSymbols, CachedLoadError>> = OnceLock::new();

    #[derive(Clone)]
    enum CachedLoadError {
        Library(String),
        Symbol(&'static str),
    }

    pub(super) fn load_symbols() -> Result<&'static CudaSymbols, CudaError> {
        match CUDA_SYMBOLS.get_or_init(open_libcuda) {
            Ok(symbols) => Ok(symbols),
            Err(CachedLoadError::Library(detail)) => {
                Err(CudaError::LibraryUnavailable(detail.clone()))
            }
            Err(CachedLoadError::Symbol(sym)) => Err(CudaError::MissingSymbol(sym)),
        }
    }

    fn open_libcuda() -> Result<CudaSymbols, CachedLoadError> {
        // SAFETY: `c"libcuda.so.1"` is NUL-terminated; `RTLD_LAZY | RTLD_LOCAL` loads the driver
        // without polluting the global symbol table. Handle is kept for process lifetime.
        let lib =
            unsafe { libc::dlopen(c"libcuda.so.1".as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL) };
        if lib.is_null() {
            // SAFETY: `dlerror` returns a thread-local NUL-terminated error string or null.
            let err_ptr = unsafe { libc::dlerror() };
            let detail = if err_ptr.is_null() {
                "dlopen returned null".to_owned()
            } else {
                // SAFETY: `err_ptr` is non-null and NUL-terminated per POSIX `dlerror`.
                unsafe { CStr::from_ptr(err_ptr) }
                    .to_string_lossy()
                    .into_owned()
            };
            return Err(CachedLoadError::Library(detail));
        }

        // SAFETY: All symbols below match the exact C ABI signatures in `dynlink_cuda.h`.
        let symbols = CudaSymbols {
            _lib: lib,
            cu_init: load_required(lib, c"cuInit", "cuInit")?,
            cu_driver_get_version: load_required(lib, c"cuDriverGetVersion", "cuDriverGetVersion")?,
            cu_device_get_count: load_required(lib, c"cuDeviceGetCount", "cuDeviceGetCount")?,
            cu_device_get: load_required(lib, c"cuDeviceGet", "cuDeviceGet")?,
            cu_device_get_name: load_required(lib, c"cuDeviceGetName", "cuDeviceGetName")?,
            cu_device_get_uuid: load_opt(lib, c"cuDeviceGetUuid_v2")
                .or_else(|| load_opt(lib, c"cuDeviceGetUuid"))
                .ok_or(CachedLoadError::Symbol("cuDeviceGetUuid_v2"))?,
            cu_device_get_pci_bus_id: load_opt(lib, c"cuDeviceGetPCIBusId"),
            cu_device_primary_ctx_set_flags: load_opt(lib, c"cuDevicePrimaryCtxSetFlags_v2")
                .or_else(|| load_opt(lib, c"cuDevicePrimaryCtxSetFlags"))
                .ok_or(CachedLoadError::Symbol("cuDevicePrimaryCtxSetFlags"))?,
            cu_device_primary_ctx_retain: load_required(
                lib,
                c"cuDevicePrimaryCtxRetain",
                "cuDevicePrimaryCtxRetain",
            )?,
            cu_device_primary_ctx_release: load_opt(lib, c"cuDevicePrimaryCtxRelease_v2")
                .or_else(|| load_opt(lib, c"cuDevicePrimaryCtxRelease"))
                .ok_or(CachedLoadError::Symbol("cuDevicePrimaryCtxRelease_v2"))?,
            cu_ctx_push_current: load_required(lib, c"cuCtxPushCurrent_v2", "cuCtxPushCurrent_v2")?,
            cu_ctx_pop_current: load_required(lib, c"cuCtxPopCurrent_v2", "cuCtxPopCurrent_v2")?,
            cu_stream_create: load_required(lib, c"cuStreamCreate", "cuStreamCreate")?,
            cu_stream_synchronize: load_required(
                lib,
                c"cuStreamSynchronize",
                "cuStreamSynchronize",
            )?,
            cu_stream_destroy: load_required(lib, c"cuStreamDestroy_v2", "cuStreamDestroy_v2")?,
            cu_import_external_memory: load_opt(lib, c"cuImportExternalMemory"),
            cu_external_memory_get_mapped_buffer: load_opt(lib, c"cuExternalMemoryGetMappedBuffer"),
            cu_destroy_external_memory: load_opt(lib, c"cuDestroyExternalMemory"),
            cu_import_external_semaphore: load_opt(lib, c"cuImportExternalSemaphore"),
            cu_wait_external_semaphores_async: load_opt(lib, c"cuWaitExternalSemaphoresAsync"),
            cu_destroy_external_semaphore: load_opt(lib, c"cuDestroyExternalSemaphore"),
            cu_mem_alloc_pitch: load_required(lib, c"cuMemAllocPitch_v2", "cuMemAllocPitch_v2")?,
            cu_mem_free: load_required(lib, c"cuMemFree_v2", "cuMemFree_v2")?,
            cu_mem_host_alloc: load_required(lib, c"cuMemHostAlloc", "cuMemHostAlloc")?,
            cu_mem_free_host: load_required(lib, c"cuMemFreeHost", "cuMemFreeHost")?,
            cu_memcpy_2d: load_required(lib, c"cuMemcpy2D_v2", "cuMemcpy2D_v2")?,
            cu_memcpy_2d_async: load_required(lib, c"cuMemcpy2DAsync_v2", "cuMemcpy2DAsync_v2")?,
            cu_get_error_name: load_opt(lib, c"cuGetErrorName"),
        };
        Ok(symbols)
    }

    fn load_opt<T: Copy>(lib: *mut c_void, name: &CStr) -> Option<T> {
        // SAFETY: `lib` is a valid non-null dlopen handle and `name` is NUL-terminated.
        let sym = unsafe { libc::dlsym(lib, name.as_ptr()) };
        if sym.is_null() {
            return None;
        }
        // SAFETY: POSIX guarantees `dlsym` returns a function pointer convertible to `T`
        // (same size as `*mut c_void`) when `T` matches the exported C function signature.
        Some(unsafe { mem::transmute_copy::<*mut c_void, T>(&sym) })
    }

    fn load_required<T: Copy>(
        lib: *mut c_void,
        name: &CStr,
        label: &'static str,
    ) -> Result<T, CachedLoadError> {
        load_opt(lib, name).ok_or(CachedLoadError::Symbol(label))
    }

    impl CudaSymbols {
        fn check(&self, operation: &'static str, code: CuResult) -> Result<(), CudaError> {
            if code == CUDA_SUCCESS {
                return Ok(());
            }
            let name = self.error_name(code);
            Err(CudaError::Driver {
                operation,
                code,
                name,
            })
        }

        fn error_name(&self, code: CuResult) -> String {
            if let Some(get_name) = self.cu_get_error_name {
                let mut ptr = ptr::null();
                // SAFETY: `ptr` is valid writable output storage for `cuGetErrorName`.
                let rc = unsafe { get_name(code, &mut ptr) };
                if rc == CUDA_SUCCESS && !ptr.is_null() {
                    // SAFETY: `cuGetErrorName` returns a static NUL-terminated ASCII string.
                    return unsafe { CStr::from_ptr(ptr) }
                        .to_string_lossy()
                        .into_owned();
                }
            }
            format!("CUDA_ERROR_{code}")
        }

        pub(super) fn init(&self) -> Result<(), CudaError> {
            // SAFETY: `cuInit(0)` is thread-safe and idempotent per CUDA Driver API specification.
            let rc = unsafe { (self.cu_init)(0) };
            self.check("cuInit", rc)
        }

        pub(super) fn driver_version(&self) -> Result<i32, CudaError> {
            let mut version: c_int = 0;
            // SAFETY: `version` is valid writable output storage.
            let rc = unsafe { (self.cu_driver_get_version)(&mut version) };
            self.check("cuDriverGetVersion", rc)?;
            Ok(version)
        }

        pub(super) fn device_count(&self) -> Result<i32, CudaError> {
            let mut count: c_int = 0;
            // SAFETY: `count` is valid writable output storage.
            let rc = unsafe { (self.cu_device_get_count)(&mut count) };
            self.check("cuDeviceGetCount", rc)?;
            Ok(count)
        }

        pub(super) fn device_get(&self, ordinal: i32) -> Result<CuDevice, CudaError> {
            let mut dev: CuDevice = 0;
            // SAFETY: `dev` is valid writable output storage.
            let rc = unsafe { (self.cu_device_get)(&mut dev, ordinal) };
            self.check("cuDeviceGet", rc)?;
            Ok(dev)
        }

        pub(super) fn device_name(&self, dev: CuDevice) -> Result<String, CudaError> {
            let mut buf = [0 as c_char; 256];
            // SAFETY: `buf` is a valid 256-byte buffer writable by `cuDeviceGetName`.
            let rc =
                unsafe { (self.cu_device_get_name)(buf.as_mut_ptr(), buf.len() as c_int, dev) };
            self.check("cuDeviceGetName", rc)?;
            buf[255] = 0;
            // SAFETY: `buf` is NUL-terminated at or before index 255.
            Ok(unsafe { CStr::from_ptr(buf.as_ptr()) }
                .to_string_lossy()
                .into_owned())
        }

        pub(super) fn device_uuid(&self, dev: CuDevice) -> Result<[u8; 16], CudaError> {
            let mut uuid = CuUuid { bytes: [0; 16] };
            // SAFETY: `uuid` is valid 16-byte writable output storage.
            let rc = unsafe { (self.cu_device_get_uuid)(&mut uuid, dev) };
            self.check("cuDeviceGetUuid", rc)?;
            Ok(uuid.bytes)
        }

        pub(super) fn device_pci_bus_id(&self, dev: CuDevice) -> Result<String, CudaError> {
            let get_pci = self
                .cu_device_get_pci_bus_id
                .ok_or(CudaError::MissingSymbol("cuDeviceGetPCIBusId"))?;
            let mut buf = [0 as c_char; 64];
            // SAFETY: `buf` is a valid 64-byte buffer writable by `cuDeviceGetPCIBusId`.
            let rc = unsafe { get_pci(buf.as_mut_ptr(), buf.len() as c_int, dev) };
            self.check("cuDeviceGetPCIBusId", rc)?;
            buf[63] = 0;
            // SAFETY: `buf` is NUL-terminated at or before index 63.
            Ok(unsafe { CStr::from_ptr(buf.as_ptr()) }
                .to_string_lossy()
                .into_owned())
        }

        pub(super) fn retain_primary_ctx(
            &'static self,
            dev: CuDevice,
        ) -> Result<PrimaryContextHandle, CudaError> {
            // SAFETY: `dev` is a validated `CUdevice` handle. Setting `CU_CTX_SCHED_BLOCKING_SYNC`
            // prevents busy-spinning on CPU while waiting for GPU/NVENC completions.
            let flags_rc =
                unsafe { (self.cu_device_primary_ctx_set_flags)(dev, CU_CTX_SCHED_BLOCKING_SYNC) };
            if flags_rc != CUDA_SUCCESS && flags_rc != CUDA_ERROR_PRIMARY_CONTEXT_ACTIVE {
                self.check("cuDevicePrimaryCtxSetFlags", flags_rc)?;
            }
            let mut raw: CuContext = ptr::null_mut();
            // SAFETY: `raw` is valid writable output storage for `cuDevicePrimaryCtxRetain`.
            let rc = unsafe { (self.cu_device_primary_ctx_retain)(&mut raw, dev) };
            self.check("cuDevicePrimaryCtxRetain", rc)?;
            if raw.is_null() {
                return Err(CudaError::Driver {
                    operation: "cuDevicePrimaryCtxRetain",
                    code: 999,
                    name: "null CUcontext returned".to_owned(),
                });
            }
            Ok(PrimaryContextHandle {
                symbols: self,
                device: dev,
                raw,
                poisoned: false,
            })
        }

        pub(super) fn create_non_blocking_stream(&'static self) -> Result<StreamHandle, CudaError> {
            let mut raw: CuStream = ptr::null_mut();
            // SAFETY: A valid CUDA context is current on this thread and `raw` is writable.
            let rc = unsafe { (self.cu_stream_create)(&mut raw, CU_STREAM_NON_BLOCKING) };
            self.check("cuStreamCreate", rc)?;
            Ok(StreamHandle {
                symbols: self,
                raw,
                poisoned: false,
            })
        }

        pub(super) fn import_external_memory_fd(
            &'static self,
            fd: OwnedFd,
            allocation_size: u64,
            buffer_offset: u64,
            buffer_size: u64,
        ) -> Result<ExternalMemoryHandle, CudaError> {
            let import_fn = self
                .cu_import_external_memory
                .ok_or(CudaError::ExternalInteropUnsupported)?;
            let map_fn = self
                .cu_external_memory_get_mapped_buffer
                .ok_or(CudaError::ExternalInteropUnsupported)?;
            let destroy_fn = self
                .cu_destroy_external_memory
                .ok_or(CudaError::ExternalInteropUnsupported)?;

            let mut desc: CudaExternalMemoryHandleDesc =
                // SAFETY: All-zero initialization matches the required zeroed `reserved` fields
                // and union padding before populating `handle_type`, `handle.fd`, and `size`.
                unsafe { mem::zeroed() };
            desc.handle_type = CU_EXTERNAL_MEMORY_HANDLE_TYPE_OPAQUE_FD;
            desc.handle.fd = fd.as_raw_fd();
            desc.size = allocation_size;
            desc.flags = 0;

            let mut ext_mem: CuExternalMemory = ptr::null_mut();
            // SAFETY: `desc` is properly initialized and a CUDA context is current.
            let rc = unsafe { import_fn(&mut ext_mem, &desc) };
            self.check("cuImportExternalMemory", rc)?;
            // Per CUDA Driver API specification, CUDA assumes FD ownership on success only.
            let _ = fd.into_raw_fd();

            let mut buf_desc: CudaExternalMemoryBufferDesc =
                // SAFETY: Zero-initializes all `reserved` and `flags` fields.
                unsafe { mem::zeroed() };
            buf_desc.offset = buffer_offset;
            buf_desc.size = buffer_size;
            let mut dev_ptr: CuDevicePtr = 0;
            // SAFETY: `ext_mem` is a live imported external memory handle and `buf_desc` is valid.
            let map_rc = unsafe { map_fn(&mut dev_ptr, ext_mem, &buf_desc) };
            if map_rc != CUDA_SUCCESS {
                // SAFETY: Mapping failed; clean up the imported external memory object immediately.
                let _ = unsafe { destroy_fn(ext_mem) };
                self.check("cuExternalMemoryGetMappedBuffer", map_rc)?;
            }

            Ok(ExternalMemoryHandle {
                symbols: self,
                ext_mem,
                dev_ptr,
                poisoned: false,
            })
        }

        pub(super) fn import_external_semaphore_fd(
            &'static self,
            fd: OwnedFd,
        ) -> Result<ExternalSemaphoreHandle, CudaError> {
            let import_fn = self
                .cu_import_external_semaphore
                .ok_or(CudaError::ExternalInteropUnsupported)?;
            let _wait_fn = self
                .cu_wait_external_semaphores_async
                .ok_or(CudaError::ExternalInteropUnsupported)?;
            let _destroy_fn = self
                .cu_destroy_external_semaphore
                .ok_or(CudaError::ExternalInteropUnsupported)?;

            let mut desc: CudaExternalSemaphoreHandleDesc =
                // SAFETY: Zero-initializes union padding and all `reserved` fields.
                unsafe { mem::zeroed() };
            desc.handle_type = CU_EXTERNAL_SEMAPHORE_HANDLE_TYPE_OPAQUE_FD;
            desc.handle.fd = fd.as_raw_fd();
            desc.flags = 0;

            let mut ext_sem: CuExternalSemaphore = ptr::null_mut();
            // SAFETY: `desc` is valid and a CUDA context is current on this thread.
            let rc = unsafe { import_fn(&mut ext_sem, &desc) };
            self.check("cuImportExternalSemaphore", rc)?;
            // Per CUDA Driver API specification, CUDA assumes FD ownership on success only.
            let _ = fd.into_raw_fd();

            Ok(ExternalSemaphoreHandle {
                symbols: self,
                ext_sem,
                poisoned: false,
            })
        }

        pub(super) fn alloc_pitch(
            &'static self,
            width_in_bytes: usize,
            height: usize,
        ) -> Result<PitchedDeviceHandle, CudaError> {
            let mut dev_ptr: CuDevicePtr = 0;
            let mut pitch: usize = 0;
            // SAFETY: Current CUDA context is active; output pointers are valid.
            let rc = unsafe {
                (self.cu_mem_alloc_pitch)(&mut dev_ptr, &mut pitch, width_in_bytes, height, 16)
            };
            self.check("cuMemAllocPitch_v2", rc)?;
            let pitch_u32 = u32::try_from(pitch).map_err(|_| {
                // SAFETY: Free allocation before returning error on out-of-range pitch.
                let _ = unsafe { (self.cu_mem_free)(dev_ptr) };
                CudaError::InvalidArgument("CUDA pitch exceeds u32")
            })?;
            Ok(PitchedDeviceHandle {
                symbols: self,
                dev_ptr,
                pitch: pitch_u32,
                poisoned: false,
            })
        }

        pub(super) fn alloc_pinned_host(
            &'static self,
            byte_len: usize,
        ) -> Result<PinnedHostHandle, CudaError> {
            let mut ptr: *mut c_void = ptr::null_mut();
            // SAFETY: Current CUDA context is active; `ptr` is valid writable output storage.
            let rc = unsafe { (self.cu_mem_host_alloc)(&mut ptr, byte_len, 0) };
            self.check("cuMemHostAlloc", rc)?;
            if ptr.is_null() {
                return Err(CudaError::Driver {
                    operation: "cuMemHostAlloc",
                    code: CUDA_ERROR_OUT_OF_MEMORY,
                    name: "null host pointer returned".to_owned(),
                });
            }
            // SAFETY: Zero-initialize the newly allocated pinned memory before exposing a `&mut [u8]`.
            unsafe { ptr::write_bytes(ptr.cast::<u8>(), 0, byte_len) };
            Ok(PinnedHostHandle {
                symbols: self,
                ptr: ptr.cast::<u8>(),
                len: byte_len,
                poisoned: false,
            })
        }

        pub(super) fn memcpy_2d_dtoh_sync(
            &self,
            src_device: CuDevicePtr,
            src_pitch: usize,
            dst_host: &mut [u8],
            dst_pitch: usize,
            width_in_bytes: usize,
            height: usize,
        ) -> Result<(), CudaError> {
            let copy = CudaMemcpy2D {
                src_x_in_bytes: 0,
                src_y: 0,
                src_memory_type: CU_MEMORYTYPE_DEVICE,
                src_host: ptr::null(),
                src_device,
                src_array: ptr::null_mut(),
                src_pitch,
                dst_x_in_bytes: 0,
                dst_y: 0,
                dst_memory_type: CU_MEMORYTYPE_HOST,
                dst_host: dst_host.as_mut_ptr().cast(),
                dst_device: 0,
                dst_array: ptr::null_mut(),
                dst_pitch,
                width_in_bytes,
                height,
            };
            // SAFETY: `dst_host` is validated to hold `dst_pitch * height` bytes and a CUDA context
            // is current on this thread.
            let rc = unsafe { (self.cu_memcpy_2d)(&copy) };
            self.check("cuMemcpy2D_v2", rc)
        }
    }

    pub(super) struct PrimaryContextHandle {
        symbols: &'static CudaSymbols,
        device: CuDevice,
        raw: CuContext,
        poisoned: bool,
    }

    // SAFETY: CUDA primary contexts are thread-movable; each thread binds the context explicitly
    // through `cuCtxPushCurrent_v2` / `cuCtxPopCurrent_v2` while accessing it.
    unsafe impl Send for PrimaryContextHandle {}

    impl PrimaryContextHandle {
        pub(super) fn symbols(&self) -> &'static CudaSymbols {
            self.symbols
        }

        pub(super) fn raw_ptr(&self) -> *mut c_void {
            self.raw
        }

        pub(super) fn push_current(&self) -> Result<CudaCtxGuard<'_>, CudaError> {
            // SAFETY: `self.raw` is a retained primary `CUcontext` valid for `&self`'s lifetime.
            let rc = unsafe { (self.symbols.cu_ctx_push_current)(self.raw) };
            self.symbols.check("cuCtxPushCurrent_v2", rc)?;
            Ok(CudaCtxGuard {
                _guard: CtxPushGuard {
                    symbols: self.symbols,
                    _marker: std::marker::PhantomData,
                },
            })
        }

        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }
    }

    impl Drop for PrimaryContextHandle {
        fn drop(&mut self) {
            if self.poisoned {
                return;
            }
            // SAFETY: Matches the successful `cuDevicePrimaryCtxRetain` call for `self.device`.
            let _ = unsafe { (self.symbols.cu_device_primary_ctx_release)(self.device) };
        }
    }

    pub(super) struct CtxPushGuard<'a> {
        symbols: &'static CudaSymbols,
        _marker: std::marker::PhantomData<&'a PrimaryContextHandle>,
    }

    impl Drop for CtxPushGuard<'_> {
        fn drop(&mut self) {
            let mut popped: MaybeUninit<CuContext> = MaybeUninit::uninit();
            // SAFETY: Balances the `cuCtxPushCurrent_v2` call that created this guard on the same thread.
            let _ = unsafe { (self.symbols.cu_ctx_pop_current)(popped.as_mut_ptr()) };
        }
    }

    pub(super) struct StreamHandle {
        symbols: &'static CudaSymbols,
        raw: CuStream,
        poisoned: bool,
    }

    // SAFETY: CUDA streams are opaque driver handles movable to the owning worker thread.
    unsafe impl Send for StreamHandle {}

    impl StreamHandle {
        pub(super) fn raw_ptr(&self) -> *mut c_void {
            self.raw
        }

        pub(super) fn wait_external_semaphore(
            &self,
            sem: &ExternalSemaphoreHandle,
        ) -> Result<(), CudaError> {
            let wait_fn = self
                .symbols
                .cu_wait_external_semaphores_async
                .ok_or(CudaError::ExternalInteropUnsupported)?;
            // SAFETY: For binary `OPAQUE_FD` semaphores, all wait-param fields must be zero.
            let params: CudaExternalSemaphoreWaitParams = unsafe { mem::zeroed() };
            // SAFETY: `sem.ext_sem` and `self.raw` are live handles belonging to the current context.
            let rc = unsafe { wait_fn(&sem.ext_sem, &params, 1, self.raw) };
            self.symbols.check("cuWaitExternalSemaphoresAsync", rc)
        }

        pub(super) fn memcpy_2d_htod_async(
            &self,
            src_host: *const u8,
            src_pitch: usize,
            dst_device: CuDevicePtr,
            dst_pitch: usize,
            width_in_bytes: usize,
            height: usize,
        ) -> Result<(), CudaError> {
            let copy = CudaMemcpy2D {
                src_x_in_bytes: 0,
                src_y: 0,
                src_memory_type: CU_MEMORYTYPE_HOST,
                src_host: src_host.cast(),
                src_device: 0,
                src_array: ptr::null_mut(),
                src_pitch,
                dst_x_in_bytes: 0,
                dst_y: 0,
                dst_memory_type: CU_MEMORYTYPE_DEVICE,
                dst_host: ptr::null_mut(),
                dst_device,
                dst_array: ptr::null_mut(),
                dst_pitch,
                width_in_bytes,
                height,
            };
            // SAFETY: Caller verified bounds of `src_host`, and `self.raw` is a valid stream.
            let rc = unsafe { (self.symbols.cu_memcpy_2d_async)(&copy, self.raw) };
            self.symbols.check("cuMemcpy2DAsync_v2", rc)
        }

        pub(super) fn synchronize(&self) -> Result<(), CudaError> {
            // SAFETY: `self.raw` is a live `CUstream` on the current context.
            let rc = unsafe { (self.symbols.cu_stream_synchronize)(self.raw) };
            self.symbols.check("cuStreamSynchronize", rc)
        }

        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }
    }

    impl Drop for StreamHandle {
        fn drop(&mut self) {
            if self.poisoned || self.raw.is_null() {
                return;
            }
            // SAFETY: `self.raw` was created by `cuStreamCreate` and has not been destroyed yet.
            let _ = unsafe { (self.symbols.cu_stream_destroy)(self.raw) };
        }
    }

    pub(super) struct ExternalMemoryHandle {
        symbols: &'static CudaSymbols,
        ext_mem: CuExternalMemory,
        dev_ptr: CuDevicePtr,
        poisoned: bool,
    }

    // SAFETY: External memory handles are movable to the single owning encode thread.
    unsafe impl Send for ExternalMemoryHandle {}

    impl ExternalMemoryHandle {
        pub(super) const fn device_ptr(&self) -> u64 {
            self.dev_ptr
        }

        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }
    }

    impl Drop for ExternalMemoryHandle {
        fn drop(&mut self) {
            if self.poisoned {
                return;
            }
            if self.dev_ptr != 0 {
                // SAFETY: `cuExternalMemoryGetMappedBuffer` requires freeing the mapped device
                // pointer via `cuMemFree_v2` prior to destroying the external memory object.
                let _ = unsafe { (self.symbols.cu_mem_free)(self.dev_ptr) };
            }
            if !self.ext_mem.is_null()
                && let Some(destroy_fn) = self.symbols.cu_destroy_external_memory
            {
                // SAFETY: `self.ext_mem` is a valid imported external memory handle.
                let _ = unsafe { destroy_fn(self.ext_mem) };
            }
        }
    }

    pub(super) struct ExternalSemaphoreHandle {
        symbols: &'static CudaSymbols,
        ext_sem: CuExternalSemaphore,
        poisoned: bool,
    }

    // SAFETY: External semaphore handles are movable to the single owning encode thread.
    unsafe impl Send for ExternalSemaphoreHandle {}

    impl ExternalSemaphoreHandle {
        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }
    }

    impl Drop for ExternalSemaphoreHandle {
        fn drop(&mut self) {
            if self.poisoned || self.ext_sem.is_null() {
                return;
            }
            if let Some(destroy_fn) = self.symbols.cu_destroy_external_semaphore {
                // SAFETY: `self.ext_sem` is a valid imported external semaphore handle.
                let _ = unsafe { destroy_fn(self.ext_sem) };
            }
        }
    }

    pub(super) struct PitchedDeviceHandle {
        symbols: &'static CudaSymbols,
        dev_ptr: CuDevicePtr,
        pitch: u32,
        poisoned: bool,
    }

    // SAFETY: Device memory addresses are movable to the single owning encode thread.
    unsafe impl Send for PitchedDeviceHandle {}

    impl PitchedDeviceHandle {
        pub(super) const fn device_ptr(&self) -> u64 {
            self.dev_ptr
        }

        pub(super) const fn pitch(&self) -> u32 {
            self.pitch
        }

        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }
    }

    impl Drop for PitchedDeviceHandle {
        fn drop(&mut self) {
            if self.poisoned || self.dev_ptr == 0 {
                return;
            }
            // SAFETY: `self.dev_ptr` was allocated by `cuMemAllocPitch_v2`.
            let _ = unsafe { (self.symbols.cu_mem_free)(self.dev_ptr) };
        }
    }

    pub(super) struct PinnedHostHandle {
        symbols: &'static CudaSymbols,
        ptr: *mut u8,
        len: usize,
        poisoned: bool,
    }

    // SAFETY: Page-locked host buffer has exclusive ownership and is movable across threads.
    unsafe impl Send for PinnedHostHandle {}

    impl PinnedHostHandle {
        pub(super) const fn len(&self) -> usize {
            self.len
        }

        pub(super) const fn as_ptr(&self) -> *const u8 {
            self.ptr
        }

        pub(super) fn as_mut_slice(&mut self) -> &mut [u8] {
            // SAFETY: `self.ptr` points to `self.len` initialized, exclusively owned bytes.
            unsafe { slice::from_raw_parts_mut(self.ptr, self.len) }
        }

        pub(super) fn mark_poisoned(&mut self) {
            self.poisoned = true;
        }
    }

    impl Drop for PinnedHostHandle {
        fn drop(&mut self) {
            if self.poisoned || self.ptr.is_null() {
                return;
            }
            // SAFETY: `self.ptr` was allocated by `cuMemHostAlloc` and is freed once.
            let _ = unsafe { (self.symbols.cu_mem_free_host)(self.ptr.cast()) };
        }
    }
}

#[cfg(test)]
mod tests {
    use std::mem::{offset_of, size_of};

    use super::*;

    #[test]
    fn cuda_ffi_structs_match_dynlink_cuda_header_abi() {
        assert_eq!(size_of::<ffi::CuUuid>(), 16);

        assert_eq!(size_of::<ffi::CudaMemcpy2D>(), 128);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, src_memory_type), 16);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, src_host), 24);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, src_device), 32);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, dst_memory_type), 72);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, dst_host), 80);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, dst_device), 88);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, width_in_bytes), 112);
        assert_eq!(offset_of!(ffi::CudaMemcpy2D, height), 120);

        assert_eq!(size_of::<ffi::CudaExternalMemoryHandleDesc>(), 104);
        assert_eq!(
            offset_of!(ffi::CudaExternalMemoryHandleDesc, handle_type),
            0
        );
        assert_eq!(offset_of!(ffi::CudaExternalMemoryHandleDesc, handle), 8);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryHandleDesc, size), 24);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryHandleDesc, flags), 32);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryHandleDesc, reserved), 36);

        assert_eq!(size_of::<ffi::CudaExternalMemoryBufferDesc>(), 88);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryBufferDesc, offset), 0);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryBufferDesc, size), 8);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryBufferDesc, flags), 16);
        assert_eq!(offset_of!(ffi::CudaExternalMemoryBufferDesc, reserved), 20);

        assert_eq!(size_of::<ffi::CudaExternalSemaphoreHandleDesc>(), 96);
        assert_eq!(
            offset_of!(ffi::CudaExternalSemaphoreHandleDesc, handle_type),
            0
        );
        assert_eq!(offset_of!(ffi::CudaExternalSemaphoreHandleDesc, handle), 8);
        assert_eq!(offset_of!(ffi::CudaExternalSemaphoreHandleDesc, flags), 24);
        assert_eq!(
            offset_of!(ffi::CudaExternalSemaphoreHandleDesc, reserved),
            28
        );

        assert_eq!(size_of::<ffi::CudaExternalSemaphoreWaitParams>(), 144);
        assert_eq!(offset_of!(ffi::CudaExternalSemaphoreWaitParams, params), 0);
        assert_eq!(offset_of!(ffi::CudaExternalSemaphoreWaitParams, flags), 72);
        assert_eq!(
            offset_of!(ffi::CudaExternalSemaphoreWaitParams, reserved),
            76
        );
    }

    #[test]
    fn bt709_rgb_to_nv12_matches_limited_range_primaries_for_bgra_and_rgba() {
        let cases: [([u8; 3], (u8, u8, u8)); 5] = [
            ([0, 0, 0], (16, 128, 128)),
            ([255, 255, 255], (235, 128, 128)),
            ([255, 0, 0], (63, 102, 240)),
            ([0, 255, 0], (173, 42, 26)),
            ([0, 0, 255], (32, 240, 118)),
        ];

        for (rgb, (exp_y, exp_cb, exp_cr)) in cases {
            for format in [RawPixelFormat::Bgra, RawPixelFormat::Rgba] {
                let px = match format {
                    RawPixelFormat::Bgra | RawPixelFormat::Bgrx => [rgb[2], rgb[1], rgb[0], 255],
                    RawPixelFormat::Rgba | RawPixelFormat::Rgbx => [rgb[0], rgb[1], rgb[2], 255],
                };
                let mut src = Vec::with_capacity(4 * 4 * 4);
                for _ in 0..16 {
                    src.extend_from_slice(&px);
                }
                let mut dst = vec![0_u8; 256 * 6];
                convert_packed_rgb_to_nv12_bt709(&src, 4, 4, 16, format, &mut dst, 4, 4, 256)
                    .expect("conversion should succeed");

                for row in 0..4 {
                    for col in 0..4 {
                        assert_eq!(
                            dst[row * 256 + col],
                            exp_y,
                            "Y mismatch for {rgb:?} {format:?}"
                        );
                    }
                }
                let uv_base = 4 * 256;
                for row in 0..2 {
                    for col in (0..4).step_by(2) {
                        assert_eq!(
                            dst[uv_base + row * 256 + col],
                            exp_cb,
                            "Cb mismatch for {rgb:?} {format:?}"
                        );
                        assert_eq!(
                            dst[uv_base + row * 256 + col + 1],
                            exp_cr,
                            "Cr mismatch for {rgb:?} {format:?}"
                        );
                    }
                }
            }
        }
    }
}

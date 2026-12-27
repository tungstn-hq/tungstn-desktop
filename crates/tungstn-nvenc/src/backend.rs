//! Internal backend abstraction decoupling safe NVENC core logic from raw FFI for GPU-less testing.

use std::{ffi::c_void, time::Duration};

use crate::{error::NvencError, ffi::sys};

/// Opaque handle representing an opened NVENC session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct SessionHandle(pub(crate) usize);

impl SessionHandle {
    pub(crate) const fn as_ptr(self) -> *mut c_void {
        self.0 as *mut c_void
    }
}

/// Opaque handle representing an allocated NVENC output bitstream buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct BitstreamHandle(pub(crate) usize);

impl BitstreamHandle {
    pub(crate) const fn as_ptr(self) -> *mut c_void {
        self.0 as *mut c_void
    }
}

/// Opaque handle representing a registered CUDA or D3D11 input resource.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct RegisteredHandle(pub(crate) usize);

impl RegisteredHandle {
    pub(crate) const fn as_ptr(self) -> *mut c_void {
        self.0 as *mut c_void
    }
}

/// Opaque handle representing a mapped NVENC input buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct MappedHandle(pub(crate) usize);

impl MappedHandle {
    pub(crate) const fn as_ptr(self) -> *mut c_void {
        self.0 as *mut c_void
    }
}

/// Opaque handle representing a platform async completion event registered with NVENC.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct EventHandle(pub(crate) usize);

impl EventHandle {
    pub(crate) const fn as_ptr(self) -> *mut c_void {
        self.0 as *mut c_void
    }
}

/// Copied payload and metadata retrieved from a locked NVENC output bitstream buffer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LockOutput {
    pub(crate) bytes: Vec<u8>,
    pub(crate) output_timestamp: u64,
    pub(crate) picture_type: u32,
}

/// Low-level driver operations implemented by [`crate::ffi::backend::FfiNvencBackend`] in
/// production and deterministic mock backends in unit tests.
pub(crate) trait NvencBackend: Send {
    fn get_encode_guids(&mut self, session: SessionHandle) -> Result<Vec<sys::Guid>, NvencError>;

    fn get_encode_profile_guids(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
    ) -> Result<Vec<sys::Guid>, NvencError>;

    fn get_input_formats(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
    ) -> Result<Vec<u32>, NvencError>;

    fn get_encode_caps(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
        cap: u32,
    ) -> Result<i32, NvencError>;

    fn get_preset_config_ex(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
        preset_guid: sys::Guid,
        tuning_info: u32,
        preset_config: &mut sys::NV_ENC_PRESET_CONFIG,
    ) -> Result<(), NvencError>;

    fn initialize_encoder(
        &mut self,
        session: SessionHandle,
        init_params: &mut sys::NV_ENC_INITIALIZE_PARAMS,
        encode_config: &mut sys::NV_ENC_CONFIG,
    ) -> Result<(), NvencError>;

    fn reconfigure_encoder(
        &mut self,
        session: SessionHandle,
        reconfig_params: &mut sys::NV_ENC_RECONFIGURE_PARAMS,
        encode_config: &mut sys::NV_ENC_CONFIG,
    ) -> Result<(), NvencError>;

    fn create_bitstream_buffer(
        &mut self,
        session: SessionHandle,
    ) -> Result<BitstreamHandle, NvencError>;

    fn destroy_bitstream_buffer(
        &mut self,
        session: SessionHandle,
        buffer: BitstreamHandle,
    ) -> Result<(), NvencError>;

    #[allow(
        clippy::too_many_arguments,
        reason = "mirrors NV_ENC_REGISTER_RESOURCE C ABI registration fields directly"
    )]
    fn register_resource(
        &mut self,
        session: SessionHandle,
        resource_type: u32,
        resource_ptr: usize,
        width: u32,
        height: u32,
        pitch: u32,
        buffer_format: u32,
    ) -> Result<RegisteredHandle, NvencError>;

    fn unregister_resource(
        &mut self,
        session: SessionHandle,
        handle: RegisteredHandle,
    ) -> Result<(), NvencError>;

    fn map_input_resource(
        &mut self,
        session: SessionHandle,
        registered: RegisteredHandle,
    ) -> Result<(MappedHandle, u32), NvencError>;

    fn unmap_input_resource(
        &mut self,
        session: SessionHandle,
        mapped: MappedHandle,
    ) -> Result<(), NvencError>;

    fn set_io_cuda_streams(
        &mut self,
        session: SessionHandle,
        input_stream: usize,
        output_stream: usize,
    ) -> Result<(), NvencError>;

    fn create_async_event(&mut self, session: SessionHandle) -> Result<EventHandle, NvencError>;

    fn destroy_async_event(
        &mut self,
        session: SessionHandle,
        event: EventHandle,
    ) -> Result<(), NvencError>;

    fn reset_async_event(&mut self, event: EventHandle) -> Result<(), NvencError>;

    /// Waits for `event` up to `timeout`; returns `Ok(true)` if signaled, `Ok(false)` on timeout.
    fn wait_async_event(
        &mut self,
        event: EventHandle,
        timeout: Duration,
    ) -> Result<bool, NvencError>;

    fn encode_picture(
        &mut self,
        session: SessionHandle,
        pic_params: &mut sys::NV_ENC_PIC_PARAMS,
    ) -> Result<(), NvencError>;

    /// Locks, copies, and unlocks `bitstream`; returns `Ok(None)` when `do_not_wait` observes
    /// `NV_ENC_ERR_LOCK_BUSY`.
    fn lock_bitstream(
        &mut self,
        session: SessionHandle,
        bitstream: BitstreamHandle,
        do_not_wait: bool,
    ) -> Result<Option<LockOutput>, NvencError>;

    fn destroy_session(&mut self, session: SessionHandle) -> Result<(), NvencError>;
}

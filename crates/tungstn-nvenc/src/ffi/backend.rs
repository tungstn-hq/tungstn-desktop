//! Real NVENC 12.1 FFI implementation of [`NvencBackend`].

use std::{
    ffi::{CStr, c_int, c_void},
    time::Duration,
};

use crate::{
    NvencDeviceHandle,
    backend::{
        BitstreamHandle, EventHandle, LockOutput, MappedHandle, NvencBackend, RegisteredHandle,
        SessionHandle,
    },
    error::{NvencError, map_status},
    ffi::{
        boxed_zeroed,
        loader::{NVENC_INIT_LOCK, NvencLibrary},
        sys, zero_pod,
    },
};

/// Live NVENC FFI backend wrapping a dynamically loaded `NV_ENCODE_API_FUNCTION_LIST`.
pub(crate) struct FfiNvencBackend {
    table: Box<sys::NV_ENCODE_API_FUNCTION_LIST>,
    /// Heap-pinned `[input_stream, output_stream]` storage so pointers passed to
    /// `nvEncSetIOCudaStreams` remain stable for the lifetime of the session.
    io_cuda_streams: Box<[*mut c_void; 2]>,
    /// Reusable heap parameter block for `nvEncMapInputResource` (avoids per-frame heap alloc).
    map_params: Box<sys::NV_ENC_MAP_INPUT_RESOURCE>,
    /// Reusable heap parameter block for `nvEncLockBitstream` (avoids per-frame heap alloc).
    lock_params: Box<sys::NV_ENC_LOCK_BITSTREAM>,
}

// SAFETY: `FfiNvencBackend` is exclusively owned by one `NvencSession` (serialized access).
// Transferring ownership across threads is safe when callers uphold CUDA/D3D11 device affinity.
unsafe impl Send for FfiNvencBackend {}

impl FfiNvencBackend {
    /// Creates an FFI backend and opens a session under the process-global `NVENC_INIT_LOCK`
    /// guarding `NvEncodeAPICreateInstance` + `nvEncOpenEncodeSessionEx` together.
    pub(crate) fn open_session(
        lib: &'static NvencLibrary,
        device: NvencDeviceHandle,
    ) -> Result<(Self, SessionHandle), NvencError> {
        let (device_type, device_ptr) = match device {
            NvencDeviceHandle::Cuda(ptr) => (sys::NV_ENC_DEVICE_TYPE_CUDA, ptr),
            NvencDeviceHandle::Direct3D11(ptr) => (sys::NV_ENC_DEVICE_TYPE_DIRECTX, ptr),
        };
        if device_ptr.is_null() {
            return Err(NvencError::InvalidConfig(
                "NVENC device handle pointer must not be null".to_owned(),
            ));
        }

        let _guard = NVENC_INIT_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let table = lib.create_function_list()?;
        let open_fn = table.nvEncOpenEncodeSessionEx.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncOpenEncodeSessionEx entry point".to_owned())
        })?;

        let mut params = boxed_zeroed::<sys::NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS>();
        params.version = sys::NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        params.deviceType = device_type;
        params.device = device_ptr;
        params.apiVersion = sys::NVENCAPI_VERSION;

        let mut encoder: *mut c_void = std::ptr::null_mut();
        // SAFETY: `NVENC_INIT_LOCK` is held; `params` is properly initialized with API 12.1
        // version and non-null caller device handle; `encoder` is a valid out-pointer.
        let status = unsafe { open_fn(std::ptr::from_mut(&mut *params), &raw mut encoder) };
        if status != sys::NV_ENC_SUCCESS {
            return Err(map_status("nvEncOpenEncodeSessionEx", status, None));
        }
        if encoder.is_null() {
            return Err(NvencError::Api {
                op: "nvEncOpenEncodeSessionEx",
                status: sys::NV_ENC_ERR_GENERIC,
                detail: "driver succeeded without returning an encoder handle".to_owned(),
            });
        }

        let backend = Self {
            table,
            io_cuda_streams: Box::new([std::ptr::null_mut(), std::ptr::null_mut()]),
            map_params: boxed_zeroed::<sys::NV_ENC_MAP_INPUT_RESOURCE>(),
            lock_params: boxed_zeroed::<sys::NV_ENC_LOCK_BITSTREAM>(),
        };
        Ok((backend, SessionHandle(encoder as usize)))
    }

    fn last_error_detail(&self, session: SessionHandle) -> Option<String> {
        let get_err = self.table.nvEncGetLastErrorString?;
        let encoder = session.as_ptr();
        if encoder.is_null() {
            return None;
        }
        // SAFETY: `encoder` is a live session handle; `nvEncGetLastErrorString` returns either
        // null or a driver-owned NUL-terminated diagnostic string valid until the next API call.
        let ptr = unsafe { get_err(encoder) };
        if ptr.is_null() {
            return None;
        }
        // SAFETY: non-null C string returned by `nvEncGetLastErrorString`.
        let text = unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .trim()
            .to_owned();
        if text.is_empty() { None } else { Some(text) }
    }

    fn check(
        &self,
        session: SessionHandle,
        op: &'static str,
        status: u32,
    ) -> Result<(), NvencError> {
        if status == sys::NV_ENC_SUCCESS {
            Ok(())
        } else {
            Err(map_status(op, status, self.last_error_detail(session)))
        }
    }
}

impl NvencBackend for FfiNvencBackend {
    fn get_encode_guids(&mut self, session: SessionHandle) -> Result<Vec<sys::Guid>, NvencError> {
        let count_fn = self.table.nvEncGetEncodeGUIDCount.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncGetEncodeGUIDCount".to_owned())
        })?;
        let list_fn = self
            .table
            .nvEncGetEncodeGUIDs
            .ok_or_else(|| NvencError::LibraryNotFound("missing nvEncGetEncodeGUIDs".to_owned()))?;

        let mut count = 0_u32;
        // SAFETY: `session` is a live NVENC handle; `count` is a valid out-pointer.
        let status = unsafe { count_fn(session.as_ptr(), &raw mut count) };
        self.check(session, "nvEncGetEncodeGUIDCount", status)?;
        if count == 0 {
            return Ok(Vec::new());
        }

        let mut guids = vec![sys::Guid::default(); count as usize];
        let mut returned = 0_u32;
        // SAFETY: `guids` has capacity `count`; driver writes at most `count` GUIDs into `guids`.
        let status = unsafe {
            list_fn(
                session.as_ptr(),
                guids.as_mut_ptr(),
                count,
                &raw mut returned,
            )
        };
        self.check(session, "nvEncGetEncodeGUIDs", status)?;
        guids.truncate((returned as usize).min(guids.len()));
        Ok(guids)
    }

    fn get_encode_profile_guids(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
    ) -> Result<Vec<sys::Guid>, NvencError> {
        let count_fn = self.table.nvEncGetEncodeProfileGUIDCount.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncGetEncodeProfileGUIDCount".to_owned())
        })?;
        let list_fn = self.table.nvEncGetEncodeProfileGUIDs.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncGetEncodeProfileGUIDs".to_owned())
        })?;

        let mut count = 0_u32;
        // SAFETY: `session` is live and `count` is a valid out-pointer.
        let status = unsafe { count_fn(session.as_ptr(), codec_guid, &raw mut count) };
        self.check(session, "nvEncGetEncodeProfileGUIDCount", status)?;
        if count == 0 {
            return Ok(Vec::new());
        }

        let mut guids = vec![sys::Guid::default(); count as usize];
        let mut returned = 0_u32;
        // SAFETY: `guids` holds `count` writable `Guid` entries.
        let status = unsafe {
            list_fn(
                session.as_ptr(),
                codec_guid,
                guids.as_mut_ptr(),
                count,
                &raw mut returned,
            )
        };
        self.check(session, "nvEncGetEncodeProfileGUIDs", status)?;
        guids.truncate((returned as usize).min(guids.len()));
        Ok(guids)
    }

    fn get_input_formats(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
    ) -> Result<Vec<u32>, NvencError> {
        let count_fn = self.table.nvEncGetInputFormatCount.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncGetInputFormatCount".to_owned())
        })?;
        let list_fn = self.table.nvEncGetInputFormats.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncGetInputFormats".to_owned())
        })?;

        let mut count = 0_u32;
        // SAFETY: `session` is live and `count` is a valid out-pointer.
        let status = unsafe { count_fn(session.as_ptr(), codec_guid, &raw mut count) };
        self.check(session, "nvEncGetInputFormatCount", status)?;
        if count == 0 {
            return Ok(Vec::new());
        }

        let mut formats = vec![0_u32; count as usize];
        let mut returned = 0_u32;
        // SAFETY: `formats` has space for `count` `NV_ENC_BUFFER_FORMAT` (`u32`) elements.
        let status = unsafe {
            list_fn(
                session.as_ptr(),
                codec_guid,
                formats.as_mut_ptr(),
                count,
                &raw mut returned,
            )
        };
        self.check(session, "nvEncGetInputFormats", status)?;
        formats.truncate((returned as usize).min(formats.len()));
        Ok(formats)
    }

    fn get_encode_caps(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
        cap: u32,
    ) -> Result<i32, NvencError> {
        let caps_fn = self
            .table
            .nvEncGetEncodeCaps
            .ok_or_else(|| NvencError::LibraryNotFound("missing nvEncGetEncodeCaps".to_owned()))?;
        let mut params = boxed_zeroed::<sys::NV_ENC_CAPS_PARAM>();
        params.version = sys::NV_ENC_CAPS_PARAM_VER;
        params.capsToQuery = cap;
        let mut val: c_int = 0;
        // SAFETY: `session` is live; `params` and `val` are valid pointers for the call.
        let status = unsafe {
            caps_fn(
                session.as_ptr(),
                codec_guid,
                std::ptr::from_mut(&mut *params),
                &raw mut val,
            )
        };
        self.check(session, "nvEncGetEncodeCaps", status)?;
        Ok(val)
    }

    fn get_preset_config_ex(
        &mut self,
        session: SessionHandle,
        codec_guid: sys::Guid,
        preset_guid: sys::Guid,
        tuning_info: u32,
        preset_config: &mut sys::NV_ENC_PRESET_CONFIG,
    ) -> Result<(), NvencError> {
        let preset_fn = self.table.nvEncGetEncodePresetConfigEx.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncGetEncodePresetConfigEx".to_owned())
        })?;
        preset_config.version = sys::NV_ENC_PRESET_CONFIG_VER;
        preset_config.presetCfg.version = sys::NV_ENC_CONFIG_VER;
        // SAFETY: `session` is live and `preset_config` is a valid heap-allocated struct with
        // API 12.1 version fields initialized.
        let status = unsafe {
            preset_fn(
                session.as_ptr(),
                codec_guid,
                preset_guid,
                tuning_info,
                std::ptr::from_mut(preset_config),
            )
        };
        self.check(session, "nvEncGetEncodePresetConfigEx", status)
    }

    fn initialize_encoder(
        &mut self,
        session: SessionHandle,
        init_params: &mut sys::NV_ENC_INITIALIZE_PARAMS,
        encode_config: &mut sys::NV_ENC_CONFIG,
    ) -> Result<(), NvencError> {
        let init_fn = self.table.nvEncInitializeEncoder.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncInitializeEncoder".to_owned())
        })?;
        init_params.encodeConfig = std::ptr::from_mut(encode_config);
        // SAFETY: `session` is live; `init_params` and `encode_config` stay valid and pinned in
        // place for the entire duration of `nvEncInitializeEncoder`.
        let status = unsafe { init_fn(session.as_ptr(), std::ptr::from_mut(init_params)) };
        init_params.encodeConfig = std::ptr::null_mut();
        self.check(session, "nvEncInitializeEncoder", status)
    }

    fn reconfigure_encoder(
        &mut self,
        session: SessionHandle,
        reconfig_params: &mut sys::NV_ENC_RECONFIGURE_PARAMS,
        encode_config: &mut sys::NV_ENC_CONFIG,
    ) -> Result<(), NvencError> {
        let reconf_fn = self.table.nvEncReconfigureEncoder.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncReconfigureEncoder".to_owned())
        })?;
        reconfig_params.reInitEncodeParams.encodeConfig = std::ptr::from_mut(encode_config);
        // SAFETY: `session` is initialized; `reconfig_params` and `encode_config` stay live
        // across `nvEncReconfigureEncoder`.
        let status = unsafe { reconf_fn(session.as_ptr(), std::ptr::from_mut(reconfig_params)) };
        reconfig_params.reInitEncodeParams.encodeConfig = std::ptr::null_mut();
        self.check(session, "nvEncReconfigureEncoder", status)
    }

    fn create_bitstream_buffer(
        &mut self,
        session: SessionHandle,
    ) -> Result<BitstreamHandle, NvencError> {
        let create_fn = self.table.nvEncCreateBitstreamBuffer.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncCreateBitstreamBuffer".to_owned())
        })?;
        let mut params = boxed_zeroed::<sys::NV_ENC_CREATE_BITSTREAM_BUFFER>();
        params.version = sys::NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        // SAFETY: `session` is initialized and `params` is a valid heap struct.
        let status = unsafe { create_fn(session.as_ptr(), std::ptr::from_mut(&mut *params)) };
        self.check(session, "nvEncCreateBitstreamBuffer", status)?;
        if params.bitstreamBuffer.is_null() {
            return Err(NvencError::Api {
                op: "nvEncCreateBitstreamBuffer",
                status: sys::NV_ENC_ERR_GENERIC,
                detail: "driver returned null bitstream buffer".to_owned(),
            });
        }
        Ok(BitstreamHandle(params.bitstreamBuffer as usize))
    }

    fn destroy_bitstream_buffer(
        &mut self,
        session: SessionHandle,
        buffer: BitstreamHandle,
    ) -> Result<(), NvencError> {
        let destroy_fn = self.table.nvEncDestroyBitstreamBuffer.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncDestroyBitstreamBuffer".to_owned())
        })?;
        // SAFETY: `buffer` was created by `nvEncCreateBitstreamBuffer` on `session` and is not locked.
        let status = unsafe { destroy_fn(session.as_ptr(), buffer.as_ptr()) };
        self.check(session, "nvEncDestroyBitstreamBuffer", status)
    }

    fn register_resource(
        &mut self,
        session: SessionHandle,
        resource_type: u32,
        resource_ptr: usize,
        width: u32,
        height: u32,
        pitch: u32,
        buffer_format: u32,
    ) -> Result<RegisteredHandle, NvencError> {
        let reg_fn = self.table.nvEncRegisterResource.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncRegisterResource".to_owned())
        })?;
        let mut params = boxed_zeroed::<sys::NV_ENC_REGISTER_RESOURCE>();
        params.version = sys::NV_ENC_REGISTER_RESOURCE_VER;
        params.resourceType = resource_type;
        params.width = width;
        params.height = height;
        params.pitch = pitch;
        params.subResourceIndex = 0;
        params.resourceToRegister = resource_ptr as *mut c_void;
        params.bufferFormat = buffer_format;
        params.bufferUsage = sys::NV_ENC_INPUT_IMAGE;
        // SAFETY: caller guarantees `resource_ptr` is a live CUDA device pointer or D3D11
        // texture owned on the session's device until unregistered.
        let status = unsafe { reg_fn(session.as_ptr(), std::ptr::from_mut(&mut *params)) };
        self.check(session, "nvEncRegisterResource", status)?;
        if params.registeredResource.is_null() {
            return Err(NvencError::Api {
                op: "nvEncRegisterResource",
                status: sys::NV_ENC_ERR_GENERIC,
                detail: "driver returned null registered resource handle".to_owned(),
            });
        }
        Ok(RegisteredHandle(params.registeredResource as usize))
    }

    fn unregister_resource(
        &mut self,
        session: SessionHandle,
        handle: RegisteredHandle,
    ) -> Result<(), NvencError> {
        let unreg_fn = self.table.nvEncUnregisterResource.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncUnregisterResource".to_owned())
        })?;
        // SAFETY: `handle` was returned by `nvEncRegisterResource` and is not currently mapped.
        let status = unsafe { unreg_fn(session.as_ptr(), handle.as_ptr()) };
        self.check(session, "nvEncUnregisterResource", status)
    }

    fn map_input_resource(
        &mut self,
        session: SessionHandle,
        registered: RegisteredHandle,
    ) -> Result<(MappedHandle, u32), NvencError> {
        let map_fn = self.table.nvEncMapInputResource.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncMapInputResource".to_owned())
        })?;
        zero_pod(&mut *self.map_params);
        self.map_params.version = sys::NV_ENC_MAP_INPUT_RESOURCE_VER;
        self.map_params.registeredResource = registered.as_ptr();
        // SAFETY: `registered` is a valid registered resource handle on `session`; `self.map_params`
        // is a zeroed, heap-pinned `NV_ENC_MAP_INPUT_RESOURCE` with API 12.1 version initialized.
        let status = unsafe { map_fn(session.as_ptr(), std::ptr::from_mut(&mut *self.map_params)) };
        let mapped_resource = self.map_params.mappedResource;
        let mapped_buffer_fmt = self.map_params.mappedBufferFmt;
        self.check(session, "nvEncMapInputResource", status)?;
        if mapped_resource.is_null() {
            return Err(NvencError::Api {
                op: "nvEncMapInputResource",
                status: sys::NV_ENC_ERR_MAP_FAILED,
                detail: "driver returned null mapped resource pointer".to_owned(),
            });
        }
        Ok((MappedHandle(mapped_resource as usize), mapped_buffer_fmt))
    }

    fn unmap_input_resource(
        &mut self,
        session: SessionHandle,
        mapped: MappedHandle,
    ) -> Result<(), NvencError> {
        let unmap_fn = self.table.nvEncUnmapInputResource.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncUnmapInputResource".to_owned())
        })?;
        // SAFETY: `mapped` was returned by `nvEncMapInputResource` on `session`.
        let status = unsafe { unmap_fn(session.as_ptr(), mapped.as_ptr()) };
        self.check(session, "nvEncUnmapInputResource", status)
    }

    fn set_io_cuda_streams(
        &mut self,
        session: SessionHandle,
        input_stream: usize,
        output_stream: usize,
    ) -> Result<(), NvencError> {
        let set_fn = self.table.nvEncSetIOCudaStreams.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncSetIOCudaStreams".to_owned())
        })?;
        // Per `nvEncodeAPI.h`, `NV_ENC_CUSTREAM_PTR` is a pointer TO a `CUstream` variable
        // (i.e. `CUstream*`), not a raw `CUstream` handle. Store both `CUstream` handles in our
        // heap-pinned pair and pass pointers to those slots.
        self.io_cuda_streams[0] = input_stream as *mut c_void;
        self.io_cuda_streams[1] = output_stream as *mut c_void;
        let in_ptr = std::ptr::from_mut(&mut self.io_cuda_streams[0]).cast::<c_void>();
        let out_ptr = std::ptr::from_mut(&mut self.io_cuda_streams[1]).cast::<c_void>();
        // SAFETY: `session` is a live CUDA NVENC session and `in_ptr`/`out_ptr` point to valid
        // `CUstream` handles (null handle selects the CUDA default stream).
        let status = unsafe { set_fn(session.as_ptr(), in_ptr, out_ptr) };
        self.check(session, "nvEncSetIOCudaStreams", status)
    }

    fn create_async_event(&mut self, session: SessionHandle) -> Result<EventHandle, NvencError> {
        let event = platform_event::create()?;
        let reg_fn = self.table.nvEncRegisterAsyncEvent.ok_or_else(|| {
            platform_event::close(event);
            NvencError::LibraryNotFound("missing nvEncRegisterAsyncEvent".to_owned())
        })?;
        let mut params = boxed_zeroed::<sys::NV_ENC_EVENT_PARAMS>();
        params.version = sys::NV_ENC_EVENT_PARAMS_VER;
        params.completionEvent = event.as_ptr();
        // SAFETY: `event` is a freshly created OS event handle registered with `session`.
        let status = unsafe { reg_fn(session.as_ptr(), std::ptr::from_mut(&mut *params)) };
        if status != sys::NV_ENC_SUCCESS {
            platform_event::close(event);
            return Err(map_status(
                "nvEncRegisterAsyncEvent",
                status,
                self.last_error_detail(session),
            ));
        }
        Ok(event)
    }

    fn destroy_async_event(
        &mut self,
        session: SessionHandle,
        event: EventHandle,
    ) -> Result<(), NvencError> {
        let mut unreg_result = Ok(());
        if let Some(unreg_fn) = self.table.nvEncUnregisterAsyncEvent {
            let mut params = boxed_zeroed::<sys::NV_ENC_EVENT_PARAMS>();
            params.version = sys::NV_ENC_EVENT_PARAMS_VER;
            params.completionEvent = event.as_ptr();
            // SAFETY: `event` was registered with `session` via `nvEncRegisterAsyncEvent`.
            let status = unsafe { unreg_fn(session.as_ptr(), std::ptr::from_mut(&mut *params)) };
            unreg_result = self.check(session, "nvEncUnregisterAsyncEvent", status);
        }
        platform_event::close(event);
        unreg_result
    }

    fn reset_async_event(&mut self, event: EventHandle) -> Result<(), NvencError> {
        platform_event::reset(event)
    }

    fn wait_async_event(
        &mut self,
        event: EventHandle,
        timeout: Duration,
    ) -> Result<bool, NvencError> {
        platform_event::wait(event, timeout)
    }

    fn encode_picture(
        &mut self,
        session: SessionHandle,
        pic_params: &mut sys::NV_ENC_PIC_PARAMS,
    ) -> Result<(), NvencError> {
        let encode_fn = self
            .table
            .nvEncEncodePicture
            .ok_or_else(|| NvencError::LibraryNotFound("missing nvEncEncodePicture".to_owned()))?;
        // SAFETY: `session` is initialized; `pic_params` references a mapped input resource,
        // unlocked output bitstream buffer, and optional registered async completion event.
        let status = unsafe { encode_fn(session.as_ptr(), std::ptr::from_mut(pic_params)) };
        self.check(session, "nvEncEncodePicture", status)
    }

    fn lock_bitstream(
        &mut self,
        session: SessionHandle,
        bitstream: BitstreamHandle,
        do_not_wait: bool,
    ) -> Result<Option<LockOutput>, NvencError> {
        let lock_fn = self
            .table
            .nvEncLockBitstream
            .ok_or_else(|| NvencError::LibraryNotFound("missing nvEncLockBitstream".to_owned()))?;
        let unlock_fn = self.table.nvEncUnlockBitstream.ok_or_else(|| {
            NvencError::LibraryNotFound("missing nvEncUnlockBitstream".to_owned())
        })?;

        zero_pod(&mut *self.lock_params);
        self.lock_params.version = sys::NV_ENC_LOCK_BITSTREAM_VER;
        self.lock_params.outputBitstream = bitstream.as_ptr();
        if do_not_wait {
            self.lock_params.bitfields = sys::LOCK_FLAG_DO_NOT_WAIT;
        }

        // SAFETY: `bitstream` is a valid output buffer submitted to `session`; `self.lock_params`
        // is a zeroed, heap-pinned `NV_ENC_LOCK_BITSTREAM` with API 12.1 version initialized.
        let status =
            unsafe { lock_fn(session.as_ptr(), std::ptr::from_mut(&mut *self.lock_params)) };
        if do_not_wait && status == sys::NV_ENC_ERR_LOCK_BUSY {
            return Ok(None);
        }
        self.check(session, "nvEncLockBitstream", status)?;

        // Always copy the encoded bytes and unlock immediately so the driver buffer is never
        // left locked even on malformed output.
        let copy_result = copy_locked_bitstream(&self.lock_params);
        // SAFETY: `nvEncLockBitstream` succeeded for `bitstream`; unlock unconditionally.
        let unlock_status = unsafe { unlock_fn(session.as_ptr(), bitstream.as_ptr()) };
        self.check(session, "nvEncUnlockBitstream", unlock_status)?;

        copy_result.map(Some)
    }

    fn destroy_session(&mut self, session: SessionHandle) -> Result<(), NvencError> {
        let destroy_fn = self
            .table
            .nvEncDestroyEncoder
            .ok_or_else(|| NvencError::LibraryNotFound("missing nvEncDestroyEncoder".to_owned()))?;
        // SAFETY: `session` is live and all resources/buffers/events have already been released.
        let status = unsafe { destroy_fn(session.as_ptr()) };
        self.check(session, "nvEncDestroyEncoder", status)
    }
}

fn copy_locked_bitstream(params: &sys::NV_ENC_LOCK_BITSTREAM) -> Result<LockOutput, NvencError> {
    const MAX_LOCK_BYTES: u32 = 16 * 1024 * 1024;
    if params.bitstreamBufferPtr.is_null()
        || params.bitstreamSizeInBytes == 0
        || params.bitstreamSizeInBytes > MAX_LOCK_BYTES
    {
        return Err(NvencError::BitstreamContract(format!(
            "NVENC locked bitstream pointer/size invalid (null={}, size={})",
            params.bitstreamBufferPtr.is_null(),
            params.bitstreamSizeInBytes
        )));
    }
    // SAFETY: `nvEncLockBitstream` guarantees `bitstreamBufferPtr` is readable for
    // `bitstreamSizeInBytes` bytes until `nvEncUnlockBitstream` is called.
    let bytes = unsafe {
        std::slice::from_raw_parts(
            params.bitstreamBufferPtr.cast::<u8>(),
            params.bitstreamSizeInBytes as usize,
        )
    }
    .to_vec();
    Ok(LockOutput {
        bytes,
        output_timestamp: params.outputTimeStamp,
        picture_type: params.pictureType,
    })
}

#[cfg(target_os = "windows")]
mod platform_event {
    use std::time::Duration;
    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{CreateEventW, ResetEvent, WaitForSingleObject},
    };

    use crate::{backend::EventHandle, error::NvencError};

    pub(super) fn create() -> Result<EventHandle, NvencError> {
        // Manual-reset event: stays signaled after `WaitForMultipleObjects` wakes the capture loop
        // so the subsequent `try_lock_ready` / `wait_and_lock` check still observes completion.
        // SAFETY: valid null security descriptor and unnamed manual-reset Win32 event.
        let handle =
            unsafe { CreateEventW(None, true, false, None) }.map_err(|error| NvencError::Api {
                op: "CreateEventW",
                status: 0,
                detail: error.to_string(),
            })?;
        Ok(EventHandle(handle.0 as usize))
    }

    pub(super) fn reset(event: EventHandle) -> Result<(), NvencError> {
        // SAFETY: `event` is a live Win32 event handle owned by this session.
        unsafe { ResetEvent(HANDLE(event.as_ptr())) }.map_err(|error| NvencError::Api {
            op: "ResetEvent",
            status: 0,
            detail: error.to_string(),
        })
    }

    pub(super) fn wait(event: EventHandle, timeout: Duration) -> Result<bool, NvencError> {
        let millis = timeout.as_millis().min(u128::from(u32::MAX - 1)) as u32;
        // SAFETY: `event` is a live Win32 event handle owned by this session.
        let wait_result = unsafe { WaitForSingleObject(HANDLE(event.as_ptr()), millis) };
        if wait_result == WAIT_OBJECT_0 {
            Ok(true)
        } else if wait_result == WAIT_TIMEOUT {
            Ok(false)
        } else {
            Err(NvencError::Api {
                op: "WaitForSingleObject",
                status: wait_result.0,
                detail: format!(
                    "unexpected WaitForSingleObject result 0x{:08x}",
                    wait_result.0
                ),
            })
        }
    }

    pub(super) fn close(event: EventHandle) {
        if !event.as_ptr().is_null() {
            // SAFETY: `event` is an owned Win32 event handle closed once on teardown.
            unsafe {
                let _ = CloseHandle(HANDLE(event.as_ptr()));
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod platform_event {
    use std::time::Duration;

    use crate::{backend::EventHandle, error::NvencError};

    pub(super) fn create() -> Result<EventHandle, NvencError> {
        Err(NvencError::UnsupportedParam {
            op: "create_async_event",
            detail: "NVENC async events are only supported on Windows".to_owned(),
        })
    }

    pub(super) fn reset(_event: EventHandle) -> Result<(), NvencError> {
        Ok(())
    }

    pub(super) fn wait(_event: EventHandle, _timeout: Duration) -> Result<bool, NvencError> {
        Ok(true)
    }

    pub(super) fn close(_event: EventHandle) {}
}

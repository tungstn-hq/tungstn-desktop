//! Safe NVENC session lifecycle, resource ownership, async/sync frame encoding, and quarantine drop.

use std::{collections::HashMap, ffi::c_void, time::Duration};

use tungstn_media::{EncodedAccessUnit, MediaTimestamp, VideoCodec, codec::EncoderConfig};

use crate::{
    MAX_KEYFRAME_INTERVAL_US, NvencCapabilities, NvencDeviceHandle, NvencResourceId,
    NvencSessionConfig, NvencSubmitToken, OUTPUT_SLOT_COUNT, av1_opt_in_enabled,
    backend::{
        BitstreamHandle, EventHandle, MappedHandle, NvencBackend, RegisteredHandle, SessionHandle,
    },
    bitstream::{Av1BitstreamNormalizer, H264BitstreamNormalizer},
    config::{
        codec_and_profile_guids, populate_init_structs, populate_pic_params,
        populate_reconfigure_structs,
    },
    error::NvencError,
    ffi::{boxed_zeroed, copy_pod, loader::NvencLibrary, sys},
    probe::{probe_capabilities_on_session, probe_codec_on_session},
    rate_control::{compute_rate_control, select_preset_plan},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeviceKind {
    Cuda,
    Direct3D11,
}

#[derive(Clone, Copy, Debug)]
struct RegisteredResourceEntry {
    handle: RegisteredHandle,
    width: u32,
    height: u32,
    pitch: u32,
    in_flight: bool,
}

#[derive(Clone, Copy, Debug)]
struct InFlightSubmission {
    token_id: u64,
    resource_id: NvencResourceId,
    mapped: MappedHandle,
    timestamp_us: u64,
}

#[derive(Debug)]
struct OutputSlot {
    bitstream: BitstreamHandle,
    event: Option<EventHandle>,
    in_flight: Option<InFlightSubmission>,
}

enum CodecNormalizer {
    H264(H264BitstreamNormalizer),
    Av1(Box<Av1BitstreamNormalizer>),
}

/// Safe, single-owner NVENC hardware encoder session backed by CUDA (Linux) or D3D11 (Windows).
///
/// Allocates [`OUTPUT_SLOT_COUNT`] (`4`) output bitstream buffers (and 4 OS completion events when
/// asynchronous mode is active), manages registered external input resources by opaque
/// [`NvencResourceId`], enforces zero-IDR CBR reconfiguration, and normalizes every output frame
/// to Tungstn's WebRTC H.264 / AV1 contracts.
pub struct NvencSession {
    backend: Box<dyn NvencBackend>,
    session: SessionHandle,
    device_kind: DeviceKind,
    session_config: NvencSessionConfig,
    capabilities: NvencCapabilities,
    use_async: bool,
    active_bitrate_bps: u64,
    active_fps_millihertz: u32,
    encode_config: Box<sys::NV_ENC_CONFIG>,
    init_params: Box<sys::NV_ENC_INITIALIZE_PARAMS>,
    reconfig_params: Box<sys::NV_ENC_RECONFIGURE_PARAMS>,
    pic_params: Box<sys::NV_ENC_PIC_PARAMS>,
    output_slots: Vec<OutputSlot>,
    resources: HashMap<NvencResourceId, RegisteredResourceEntry>,
    next_resource_id: u64,
    next_token_id: u64,
    next_frame_idx: u32,
    last_submitted_keyframe_us: Option<u64>,
    normalizer: CodecNormalizer,
    poisoned: bool,
}

impl NvencSession {
    /// Opens a temporary NVENC session on `device`, queries hardware codec and rate-control
    /// capabilities, and closes the temporary session before returning.
    pub fn probe_capabilities(
        lib: &'static NvencLibrary,
        device: NvencDeviceHandle,
    ) -> Result<NvencCapabilities, NvencError> {
        let (mut backend, session) =
            crate::ffi::backend::FfiNvencBackend::open_session(lib, device)?;
        let result = probe_capabilities_on_session(&mut backend, session);
        let _ = backend.destroy_session(session);
        result
    }

    /// Opens and initializes a live NVENC session on `device` with Tungstn's reconciled CBR/VBV
    /// low-latency configuration.
    ///
    /// AV1 sessions are refused with [`NvencError::UnsupportedCodec`] unless
    /// [`av1_opt_in_enabled`] returns `true` (`TUNGSTN_NVENC_AV1=1`).
    pub fn open(
        lib: &'static NvencLibrary,
        device: NvencDeviceHandle,
        config: NvencSessionConfig,
    ) -> Result<Self, NvencError> {
        let device_kind = match device {
            NvencDeviceHandle::Cuda(_) => DeviceKind::Cuda,
            NvencDeviceHandle::Direct3D11(_) => DeviceKind::Direct3D11,
        };
        if config.codec == VideoCodec::Av1 && !av1_opt_in_enabled() {
            return Err(NvencError::UnsupportedCodec);
        }
        let (backend, session) = crate::ffi::backend::FfiNvencBackend::open_session(lib, device)?;
        Self::open_with_backend(Box::new(backend), session, device_kind, config)
    }

    fn open_with_backend(
        mut backend: Box<dyn NvencBackend>,
        session: SessionHandle,
        device_kind: DeviceKind,
        config: NvencSessionConfig,
    ) -> Result<Self, NvencError> {
        let result = Self::init_on_opened_session(backend.as_mut(), session, device_kind, config);
        match result {
            Ok(parts) => Ok(Self {
                backend,
                session,
                device_kind,
                session_config: config,
                capabilities: parts.capabilities,
                use_async: parts.use_async,
                active_bitrate_bps: config.initial_bitrate_bps,
                active_fps_millihertz: config.initial_fps_millihertz,
                encode_config: parts.encode_config,
                init_params: parts.init_params,
                reconfig_params: boxed_zeroed::<sys::NV_ENC_RECONFIGURE_PARAMS>(),
                pic_params: boxed_zeroed::<sys::NV_ENC_PIC_PARAMS>(),
                output_slots: parts.output_slots,
                resources: HashMap::new(),
                next_resource_id: 1,
                next_token_id: 1,
                next_frame_idx: 0,
                last_submitted_keyframe_us: None,
                normalizer: match config.codec {
                    VideoCodec::H264 => CodecNormalizer::H264(H264BitstreamNormalizer::default()),
                    VideoCodec::Av1 => CodecNormalizer::Av1(Box::default()),
                    _ => return Err(NvencError::UnsupportedCodec),
                },
                poisoned: false,
            }),
            Err(error) => {
                let _ = backend.destroy_session(session);
                Err(error)
            }
        }
    }

    fn init_on_opened_session(
        backend: &mut dyn NvencBackend,
        session: SessionHandle,
        _device_kind: DeviceKind,
        config: NvencSessionConfig,
    ) -> Result<InitializedParts, NvencError> {
        let encoder_cfg = EncoderConfig {
            codec: config.codec,
            resolution: config.resolution,
            bitrate_bps: config.initial_bitrate_bps,
            fps_millihertz: config.initial_fps_millihertz,
        };
        if !encoder_cfg.is_valid() {
            return Err(NvencError::InvalidConfig(format!(
                "invalid NVENC encoder config: {encoder_cfg:?}"
            )));
        }

        let encode_guids = backend.get_encode_guids(session)?;
        let codec_caps = probe_codec_on_session(backend, session, &encode_guids, config.codec)?
            .ok_or(NvencError::UnsupportedCodec)?;
        if !codec_caps.cbr_supported {
            return Err(NvencError::UnsupportedCodec);
        }
        let width = config.resolution.width();
        let height = config.resolution.height();
        if (codec_caps.min_width > 0 && width < codec_caps.min_width)
            || (codec_caps.max_width > 0 && width > codec_caps.max_width)
            || (codec_caps.min_height > 0 && height < codec_caps.min_height)
            || (codec_caps.max_height > 0 && height > codec_caps.max_height)
        {
            return Err(NvencError::InvalidConfig(format!(
                "resolution {width}x{height} outside NVENC limits {}x{}..={}x{}",
                codec_caps.min_width,
                codec_caps.min_height,
                codec_caps.max_width,
                codec_caps.max_height
            )));
        }

        let capabilities = probe_capabilities_on_session(backend, session)?;
        let use_async = config.enable_async_events && codec_caps.async_encode_support;
        let rate = compute_rate_control(
            config.initial_bitrate_bps,
            config.initial_fps_millihertz,
            config.initial_fps_millihertz,
        )?;
        let plan = select_preset_plan(config.resolution, config.initial_fps_millihertz);
        let (codec_guid, _) = codec_and_profile_guids(config.codec)?;

        let mut preset_cfg_box = boxed_zeroed::<sys::NV_ENC_PRESET_CONFIG>();
        let mut encode_config = boxed_zeroed::<sys::NV_ENC_CONFIG>();
        let mut init_params = boxed_zeroed::<sys::NV_ENC_INITIALIZE_PARAMS>();

        let mut selected = plan.primary;
        let init_result = attempt_init(
            backend,
            session,
            codec_guid,
            &config,
            selected,
            rate,
            use_async,
            &mut preset_cfg_box,
            &mut encode_config,
            &mut init_params,
        );
        if let Err(primary_err) = init_result {
            if primary_err.is_retryable_init_param_error()
                && let Some(fallback) = plan.fallback
            {
                tracing::warn!(
                    codec = ?config.codec,
                    primary_preset = selected.preset_name,
                    fallback_preset = fallback.preset_name,
                    error = %primary_err,
                    "primary NVENC low-latency 2-pass init rejected; falling back to ultra-low-latency single-pass"
                );
                selected = fallback;
                attempt_init(
                    backend,
                    session,
                    codec_guid,
                    &config,
                    selected,
                    rate,
                    use_async,
                    &mut preset_cfg_box,
                    &mut encode_config,
                    &mut init_params,
                )?;
            } else {
                return Err(primary_err);
            }
        }

        tracing::info!(
            codec = ?config.codec,
            width,
            height,
            bitrate_bps = config.initial_bitrate_bps,
            fps_millihertz = config.initial_fps_millihertz,
            preset = selected.preset_name,
            tuning_info = selected.tuning_info,
            multi_pass = selected.multi_pass,
            async_events = use_async,
            "initialized NVENC session"
        );

        let mut output_slots = Vec::with_capacity(OUTPUT_SLOT_COUNT);
        for _ in 0..OUTPUT_SLOT_COUNT {
            let bitstream = match backend.create_bitstream_buffer(session) {
                Ok(buf) => buf,
                Err(error) => {
                    cleanup_slots(backend, session, &mut output_slots);
                    return Err(error);
                }
            };
            let event = if use_async {
                match backend.create_async_event(session) {
                    Ok(ev) => Some(ev),
                    Err(error) => {
                        let _ = backend.destroy_bitstream_buffer(session, bitstream);
                        cleanup_slots(backend, session, &mut output_slots);
                        return Err(error);
                    }
                }
            } else {
                None
            };
            output_slots.push(OutputSlot {
                bitstream,
                event,
                in_flight: None,
            });
        }

        Ok(InitializedParts {
            capabilities,
            use_async,
            encode_config,
            init_params,
            output_slots,
        })
    }

    /// Returns the current effective [`EncoderConfig`] (reflecting dynamic rate updates).
    pub fn config(&self) -> EncoderConfig {
        EncoderConfig {
            codec: self.session_config.codec,
            resolution: self.session_config.resolution,
            bitrate_bps: self.active_bitrate_bps,
            fps_millihertz: self.active_fps_millihertz,
        }
    }

    /// Returns the initial [`NvencSessionConfig`] used to open this session.
    pub const fn session_config(&self) -> &NvencSessionConfig {
        &self.session_config
    }

    /// Returns the hardware capabilities probed for this session's device.
    pub const fn capabilities(&self) -> &NvencCapabilities {
        &self.capabilities
    }

    /// Returns `true` when this session was initialized with asynchronous OS completion events.
    pub const fn is_async_enabled(&self) -> bool {
        self.use_async
    }

    /// Registers an external CUDA linear NV12 device pointer (`CUdeviceptr`) with this session.
    pub fn register_cuda_nv12(
        &mut self,
        dev_ptr: u64,
        width: u32,
        height: u32,
        pitch: u32,
    ) -> Result<NvencResourceId, NvencError> {
        self.ensure_healthy()?;
        if self.device_kind != DeviceKind::Cuda {
            return Err(NvencError::InvalidConfig(
                "register_cuda_nv12 requires a CUDA NVENC session".to_owned(),
            ));
        }
        if dev_ptr == 0 || width == 0 || height == 0 || pitch < width || !pitch.is_multiple_of(4) {
            return Err(NvencError::InvalidConfig(format!(
                "invalid CUDA NV12 resource geometry: ptr=0x{dev_ptr:x}, {width}x{height}, pitch={pitch}"
            )));
        }
        let ptr_usize = usize::try_from(dev_ptr).map_err(|_| {
            NvencError::InvalidConfig("CUDA device pointer exceeds host pointer width".to_owned())
        })?;
        let handle = self.backend.register_resource(
            self.session,
            sys::NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR,
            ptr_usize,
            width,
            height,
            pitch,
            sys::NV_ENC_BUFFER_FORMAT_NV12,
        )?;
        Ok(self.insert_resource(handle, width, height, pitch))
    }

    /// Registers an external D3D11 NV12 `ID3D11Texture2D` pointer with this session.
    pub fn register_d3d11_nv12(
        &mut self,
        texture_ptr: *mut c_void,
        width: u32,
        height: u32,
    ) -> Result<NvencResourceId, NvencError> {
        self.ensure_healthy()?;
        if self.device_kind != DeviceKind::Direct3D11 {
            return Err(NvencError::InvalidConfig(
                "register_d3d11_nv12 requires a Direct3D11 NVENC session".to_owned(),
            ));
        }
        if texture_ptr.is_null() || width == 0 || height == 0 {
            return Err(NvencError::InvalidConfig(format!(
                "invalid D3D11 NV12 texture resource: null={}, {width}x{height}",
                texture_ptr.is_null()
            )));
        }
        let handle = self.backend.register_resource(
            self.session,
            sys::NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX,
            texture_ptr as usize,
            width,
            height,
            0,
            sys::NV_ENC_BUFFER_FORMAT_NV12,
        )?;
        Ok(self.insert_resource(handle, width, height, 0))
    }

    /// Unregisters a previously registered input resource. Fails if the resource is in flight.
    pub fn unregister_resource(&mut self, id: NvencResourceId) -> Result<(), NvencError> {
        self.ensure_healthy()?;
        let Some(entry) = self.resources.get(&id).copied() else {
            return Err(NvencError::InvalidConfig(format!(
                "unknown NVENC resource id {}",
                id.0
            )));
        };
        if entry.in_flight {
            return Err(NvencError::InvalidConfig(format!(
                "cannot unregister NVENC resource {} while mapped/in-flight",
                id.0
            )));
        }
        self.backend
            .unregister_resource(self.session, entry.handle)?;
        self.resources.remove(&id);
        Ok(())
    }

    /// Binds input and output `CUstream` handles to a CUDA NVENC session via
    /// `nvEncSetIOCudaStreams`.
    ///
    /// Pass the `CUstream` handles directly (`std::ptr::null_mut()` selects the default CUDA
    /// stream). `NvencSession` handles the `NV_ENC_CUSTREAM_PTR` (`CUstream*`) indirection
    /// internally using stable heap-pinned storage.
    pub fn set_iocuda_streams(
        &mut self,
        input: *mut c_void,
        output: *mut c_void,
    ) -> Result<(), NvencError> {
        self.ensure_healthy()?;
        if self.device_kind != DeviceKind::Cuda {
            return Err(NvencError::InvalidConfig(
                "set_iocuda_streams requires a CUDA NVENC session".to_owned(),
            ));
        }
        self.backend
            .set_io_cuda_streams(self.session, input as usize, output as usize)
    }

    /// Dynamically updates target bitrate and cadence without triggering an encoder reset or IDR.
    ///
    /// `frameRateNum`/`frameRateDen` remain fixed at their initial values while `averageBitRate`
    /// is scaled proportionally (`encoder_bps * initial_fps_mhz / active_fps_mhz`) and the 150 ms
    /// VBV window is sized from the real `encoder_bps`.
    pub fn reconfigure_rate(
        &mut self,
        bitrate_bps: u64,
        fps_millihertz: u32,
    ) -> Result<(), NvencError> {
        self.ensure_healthy()?;
        let rate = compute_rate_control(
            bitrate_bps,
            fps_millihertz,
            self.session_config.initial_fps_millihertz,
        )?;
        if bitrate_bps == self.active_bitrate_bps && fps_millihertz == self.active_fps_millihertz {
            return Ok(());
        }

        let mut previous_rc = boxed_zeroed::<sys::NV_ENC_RC_PARAMS>();
        copy_pod(&mut *previous_rc, &self.encode_config.rcParams);

        populate_reconfigure_structs(
            rate,
            &self.init_params,
            &mut self.encode_config,
            &mut self.reconfig_params,
        );

        match self.backend.reconfigure_encoder(
            self.session,
            &mut self.reconfig_params,
            &mut self.encode_config,
        ) {
            Ok(()) => {
                self.active_bitrate_bps = bitrate_bps;
                self.active_fps_millihertz = fps_millihertz;
                Ok(())
            }
            Err(error) => {
                copy_pod(&mut self.encode_config.rcParams, &previous_rc);
                Err(error)
            }
        }
    }

    /// Maps `resource`, submits one frame into output `slot_idx` (`0..OUTPUT_SLOT_COUNT`), and
    /// returns an opaque [`NvencSubmitToken`] for retrieval via [`Self::wait_and_lock`] or
    /// [`Self::try_lock_ready`].
    ///
    /// Automatically enforces a keyframe on the first frame and whenever at least
    /// [`MAX_KEYFRAME_INTERVAL_US`] (30 s) has elapsed since the previous keyframe submission.
    pub fn submit_frame(
        &mut self,
        resource: NvencResourceId,
        timestamp_us: u64,
        force_keyframe: bool,
        slot_idx: usize,
    ) -> Result<NvencSubmitToken, NvencError> {
        self.ensure_healthy()?;
        if slot_idx >= self.output_slots.len() {
            return Err(NvencError::InvalidConfig(format!(
                "output slot_idx {slot_idx} out of range 0..{}",
                self.output_slots.len()
            )));
        }
        if self.output_slots[slot_idx].in_flight.is_some() {
            return Err(NvencError::InvalidConfig(format!(
                "output slot {slot_idx} already has an in-flight frame"
            )));
        }
        let res_entry = self.resources.get(&resource).copied().ok_or_else(|| {
            NvencError::InvalidConfig(format!("unknown NVENC resource id {}", resource.0))
        })?;
        if res_entry.in_flight {
            return Err(NvencError::InvalidConfig(format!(
                "NVENC resource {} is already in-flight",
                resource.0
            )));
        }
        if res_entry.width != self.session_config.resolution.width()
            || res_entry.height != self.session_config.resolution.height()
        {
            return Err(NvencError::InvalidConfig(format!(
                "resource dimensions {}x{} do not match session {}x{}",
                res_entry.width,
                res_entry.height,
                self.session_config.resolution.width(),
                self.session_config.resolution.height()
            )));
        }

        let keyframe_due = force_keyframe
            || self
                .last_submitted_keyframe_us
                .is_none_or(|last| timestamp_us.saturating_sub(last) >= MAX_KEYFRAME_INTERVAL_US);

        let (mapped, mapped_fmt) = self
            .backend
            .map_input_resource(self.session, res_entry.handle)?;

        let slot_bitstream = self.output_slots[slot_idx].bitstream;
        let slot_event = self.output_slots[slot_idx].event;
        if let Some(ev) = slot_event
            && let Err(error) = self.backend.reset_async_event(ev)
        {
            let _ = self.backend.unmap_input_resource(self.session, mapped);
            return Err(error);
        }

        populate_pic_params(
            &mut self.pic_params,
            res_entry.width,
            res_entry.height,
            res_entry.pitch,
            self.next_frame_idx,
            timestamp_us,
            keyframe_due,
            mapped,
            mapped_fmt,
            slot_bitstream,
            slot_event,
        );

        if let Err(error) = self
            .backend
            .encode_picture(self.session, &mut self.pic_params)
        {
            if !matches!(error, NvencError::DeviceLost { .. }) {
                let _ = self.backend.unmap_input_resource(self.session, mapped);
            }
            return Err(error);
        }

        let token_id = self.next_token_id;
        self.next_token_id = self.next_token_id.wrapping_add(1).max(1);
        self.next_frame_idx = self.next_frame_idx.wrapping_add(1);
        if keyframe_due {
            self.last_submitted_keyframe_us = Some(timestamp_us);
        }
        if let Some(entry) = self.resources.get_mut(&resource) {
            entry.in_flight = true;
        }
        self.output_slots[slot_idx].in_flight = Some(InFlightSubmission {
            token_id,
            resource_id: resource,
            mapped,
            timestamp_us,
        });

        Ok(NvencSubmitToken {
            id: token_id,
            slot_idx,
            resource,
            timestamp_us,
        })
    }

    /// Waits up to `timeout` for `token` to complete, locks/unlocks its output buffer, unmaps
    /// its input resource, and returns the normalized [`EncodedAccessUnit`].
    pub fn wait_and_lock(
        &mut self,
        token: NvencSubmitToken,
        timeout: Duration,
    ) -> Result<EncodedAccessUnit, NvencError> {
        self.ensure_healthy()?;
        let (_, event) = self.validate_in_flight(token)?;
        if let Some(ev) = event {
            let ready = self.backend.wait_async_event(ev, timeout)?;
            if !ready {
                return Err(NvencError::Timeout);
            }
        }
        self.lock_and_complete(token, false)?
            .ok_or(NvencError::Timeout)
    }

    /// Non-blockingly checks whether `token` has completed and returns `Ok(Some(au))` when ready
    /// or `Ok(None)` if hardware encoding is still in progress.
    pub fn try_lock_ready(
        &mut self,
        token: NvencSubmitToken,
    ) -> Result<Option<EncodedAccessUnit>, NvencError> {
        self.ensure_healthy()?;
        let (_, event) = self.validate_in_flight(token)?;
        if let Some(ev) = event {
            let ready = self.backend.wait_async_event(ev, Duration::ZERO)?;
            if !ready {
                return Ok(None);
            }
            return self.lock_and_complete(token, false);
        }
        self.lock_and_complete(token, true)
    }

    /// Returns the raw OS completion event handle (Win32 `HANDLE`) associated with output
    /// `slot_idx`, or `None` when running synchronously or if `slot_idx` is out of range.
    pub fn async_event_handle(&self, slot_idx: usize) -> Option<*mut c_void> {
        if !self.use_async {
            return None;
        }
        self.output_slots
            .get(slot_idx)
            .and_then(|slot| slot.event)
            .map(EventHandle::as_ptr)
    }

    /// Quarantines this session after a fatal timeout or device loss.
    ///
    /// Subsequent API calls fail with [`NvencError::Poisoned`], and [`Drop`] skips driver
    /// destruction calls so a wedged driver handle cannot hang worker shutdown.
    pub fn mark_poisoned(&mut self) {
        self.poisoned = true;
    }

    fn ensure_healthy(&self) -> Result<(), NvencError> {
        if self.poisoned {
            Err(NvencError::Poisoned)
        } else {
            Ok(())
        }
    }

    fn insert_resource(
        &mut self,
        handle: RegisteredHandle,
        width: u32,
        height: u32,
        pitch: u32,
    ) -> NvencResourceId {
        let id = NvencResourceId(self.next_resource_id);
        self.next_resource_id = self.next_resource_id.wrapping_add(1).max(1);
        self.resources.insert(
            id,
            RegisteredResourceEntry {
                handle,
                width,
                height,
                pitch,
                in_flight: false,
            },
        );
        id
    }

    fn validate_in_flight(
        &self,
        token: NvencSubmitToken,
    ) -> Result<(InFlightSubmission, Option<EventHandle>), NvencError> {
        let slot = self.output_slots.get(token.slot_idx).ok_or_else(|| {
            NvencError::InvalidConfig(format!("invalid submit token slot {}", token.slot_idx))
        })?;
        let Some(sub) = slot.in_flight else {
            return Err(NvencError::InvalidConfig(format!(
                "output slot {} has no in-flight submission",
                token.slot_idx
            )));
        };
        if sub.token_id != token.id {
            return Err(NvencError::InvalidConfig(format!(
                "stale NVENC submit token {} for slot {}",
                token.id, token.slot_idx
            )));
        }
        Ok((sub, slot.event))
    }

    fn lock_and_complete(
        &mut self,
        token: NvencSubmitToken,
        do_not_wait: bool,
    ) -> Result<Option<EncodedAccessUnit>, NvencError> {
        let (sub, event) = self.validate_in_flight(token)?;
        let bitstream = self.output_slots[token.slot_idx].bitstream;

        let locked = match self
            .backend
            .lock_bitstream(self.session, bitstream, do_not_wait)
        {
            Ok(Some(output)) => output,
            Ok(None) => return Ok(None),
            Err(error) => {
                if !matches!(error, NvencError::DeviceLost { .. }) {
                    self.release_in_flight_slot(token.slot_idx, sub, event);
                }
                return Err(error);
            }
        };

        // Always release mapped input + slot occupancy before normalizing so bitstream errors
        // never leak mapped driver handles.
        self.release_in_flight_slot(token.slot_idx, sub, event);

        if locked.output_timestamp != sub.timestamp_us {
            return Err(NvencError::BitstreamContract(format!(
                "NVENC output timestamp {} does not match submitted {}",
                locked.output_timestamp, sub.timestamp_us
            )));
        }

        let resolution = self.session_config.resolution;
        let (payload, frame_type, epoch) = match &mut self.normalizer {
            CodecNormalizer::H264(norm) => norm.normalize_owned(locked.bytes)?,
            CodecNormalizer::Av1(norm) => {
                let is_key = matches!(
                    locked.picture_type,
                    sys::NV_ENC_PIC_TYPE_IDR | sys::NV_ENC_PIC_TYPE_I
                );
                norm.normalize(&locked.bytes, is_key, resolution)?
            }
        };

        let unit = EncodedAccessUnit::new(
            self.session_config.codec,
            payload,
            MediaTimestamp::from_micros(locked.output_timestamp),
            frame_type,
            resolution,
            epoch,
        )
        .map_err(|error| NvencError::BitstreamContract(error.to_string()))?;
        Ok(Some(unit))
    }

    fn release_in_flight_slot(
        &mut self,
        slot_idx: usize,
        sub: InFlightSubmission,
        event: Option<EventHandle>,
    ) {
        self.output_slots[slot_idx].in_flight = None;
        if let Some(entry) = self.resources.get_mut(&sub.resource_id) {
            entry.in_flight = false;
        }
        let _ = self.backend.unmap_input_resource(self.session, sub.mapped);
        if let Some(ev) = event {
            let _ = self.backend.reset_async_event(ev);
        }
    }
}

impl Drop for NvencSession {
    fn drop(&mut self) {
        if self.poisoned {
            tracing::warn!(
                codec = ?self.session_config.codec,
                "quarantining poisoned NVENC session handles to avoid driver hang on teardown"
            );
            return;
        }

        // Unmap any still-mapped inputs first, then unregister resources, destroy output slots,
        // and destroy the NVENC encoder handle.
        for slot in &mut self.output_slots {
            if let Some(sub) = slot.in_flight.take() {
                if let Some(entry) = self.resources.get_mut(&sub.resource_id) {
                    entry.in_flight = false;
                }
                let _ = self.backend.unmap_input_resource(self.session, sub.mapped);
            }
        }

        let handles: Vec<RegisteredHandle> =
            self.resources.drain().map(|(_, e)| e.handle).collect();
        for handle in handles {
            let _ = self.backend.unregister_resource(self.session, handle);
        }

        cleanup_slots(self.backend.as_mut(), self.session, &mut self.output_slots);
        let _ = self.backend.destroy_session(self.session);
    }
}

struct InitializedParts {
    capabilities: NvencCapabilities,
    use_async: bool,
    encode_config: Box<sys::NV_ENC_CONFIG>,
    init_params: Box<sys::NV_ENC_INITIALIZE_PARAMS>,
    output_slots: Vec<OutputSlot>,
}

#[allow(
    clippy::too_many_arguments,
    reason = "internal helper factoring primary + fallback initialization attempt"
)]
fn attempt_init(
    backend: &mut dyn NvencBackend,
    session: SessionHandle,
    codec_guid: sys::Guid,
    config: &NvencSessionConfig,
    preset: crate::rate_control::PresetSelection,
    rate: crate::rate_control::RateControlValues,
    use_async: bool,
    preset_cfg_box: &mut sys::NV_ENC_PRESET_CONFIG,
    encode_config: &mut sys::NV_ENC_CONFIG,
    init_params: &mut sys::NV_ENC_INITIALIZE_PARAMS,
) -> Result<(), NvencError> {
    backend.get_preset_config_ex(
        session,
        codec_guid,
        preset.preset_guid,
        preset.tuning_info,
        preset_cfg_box,
    )?;
    populate_init_structs(
        config,
        preset,
        rate,
        use_async,
        &preset_cfg_box.presetCfg,
        encode_config,
        init_params,
    )?;
    backend.initialize_encoder(session, init_params, encode_config)
}

fn cleanup_slots(
    backend: &mut dyn NvencBackend,
    session: SessionHandle,
    slots: &mut Vec<OutputSlot>,
) {
    for slot in slots.drain(..) {
        let _ = backend.destroy_bitstream_buffer(session, slot.bitstream);
        if let Some(ev) = slot.event {
            let _ = backend.destroy_async_event(session, ev);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{NvencBufferFormat, error::map_status};
    use std::sync::{Arc, Mutex};
    use tungstn_media::{CodecConfigEpoch, EncodedFrameType, VideoResolution};

    const H264_KEY_RAW: &[u8] = &[
        0, 0, 1, 0x0c, 0xff, 0x80, // filler stripped
        0, 0, 1, 0x67, 0x42, 0x00, 0x1f, // NVENC 42 00 1f -> 42 e0 1f
        0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS
        0, 0, 1, 0x65, 0x88, 0x84, // IDR
    ];
    const H264_DELTA_RAW: &[u8] = &[0, 0, 1, 0x41, 0x9a, 0x02];

    const AV1_KEY_RAW: &[u8] = &[
        0x12, 0, 0x0a, 0x0b, 2, 0, 0, 4, 0x19, 0xbf, 0xff, 0x12, 0xbe, 0x40, 0x10, 0x32, 0x0f,
        0x10, 0, 0x85, 0xa0, 4, 0x10, 0x20, 0x80, 0, 0, 0, 0xec, 0x89, 0x5c, 0xa8,
    ];
    const AV1_DELTA_RAW: &[u8] = &[
        0x12, 0, 0x32, 0x12, 0x30, 2, 0x3f, 0x40, 0, 0, 0x22, 0x46, 0, 0, 0, 0x80, 0, 0x80, 0,
        0x94, 0x5f, 0x40,
    ];

    #[derive(Default)]
    struct MockState {
        codecs: Vec<sys::Guid>,
        async_supported: bool,
        fail_first_init_status: Option<u32>,
        init_attempts: Vec<(u32, u32)>,
        reconfigs: Vec<(u32, u32, u32, u32, u32)>,
        io_streams: Option<(usize, usize)>,
        registered: usize,
        unregistered: usize,
        mapped: usize,
        unmapped: usize,
        created_bitstreams: usize,
        destroyed_bitstreams: usize,
        created_events: usize,
        destroyed_events: usize,
        destroyed_session: bool,
        event_ready: bool,
        lock_busy_once: bool,
        submitted: HashMap<usize, (u64, u32, bool)>,
        force_device_lost_on_encode: bool,
        force_av1: bool,
        rc_modes_mask: Option<i32>,
    }

    struct MockBackend {
        state: Arc<Mutex<MockState>>,
        next_handle: usize,
    }

    impl MockBackend {
        fn new(state: Arc<Mutex<MockState>>) -> Self {
            Self {
                state,
                next_handle: 0x1000,
            }
        }

        fn alloc(&mut self) -> usize {
            let h = self.next_handle;
            self.next_handle += 0x10;
            h
        }
    }

    impl NvencBackend for MockBackend {
        fn get_encode_guids(
            &mut self,
            _session: SessionHandle,
        ) -> Result<Vec<sys::Guid>, NvencError> {
            Ok(self.state.lock().expect("mock").codecs.clone())
        }

        fn get_encode_profile_guids(
            &mut self,
            _session: SessionHandle,
            codec_guid: sys::Guid,
        ) -> Result<Vec<sys::Guid>, NvencError> {
            if codec_guid == sys::NV_ENC_CODEC_H264_GUID {
                Ok(vec![sys::NV_ENC_H264_PROFILE_BASELINE_GUID])
            } else if codec_guid == sys::NV_ENC_CODEC_AV1_GUID {
                Ok(vec![sys::NV_ENC_AV1_PROFILE_MAIN_GUID])
            } else {
                Ok(Vec::new())
            }
        }

        fn get_input_formats(
            &mut self,
            _session: SessionHandle,
            _codec_guid: sys::Guid,
        ) -> Result<Vec<u32>, NvencError> {
            Ok(vec![sys::NV_ENC_BUFFER_FORMAT_NV12])
        }

        fn get_encode_caps(
            &mut self,
            _session: SessionHandle,
            _codec_guid: sys::Guid,
            cap: u32,
        ) -> Result<i32, NvencError> {
            let st = self.state.lock().expect("mock");
            Ok(match cap {
                sys::NV_ENC_CAPS_SUPPORTED_RATECONTROL_MODES => st
                    .rc_modes_mask
                    .unwrap_or((sys::NV_ENC_PARAMS_RC_VBR | sys::NV_ENC_PARAMS_RC_CBR) as i32),
                sys::NV_ENC_CAPS_ASYNC_ENCODE_SUPPORT => i32::from(st.async_supported),
                sys::NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE => 1,
                sys::NV_ENC_CAPS_WIDTH_MIN => 64,
                sys::NV_ENC_CAPS_HEIGHT_MIN => 64,
                sys::NV_ENC_CAPS_WIDTH_MAX => 4096,
                sys::NV_ENC_CAPS_HEIGHT_MAX => 4096,
                _ => 0,
            })
        }

        fn get_preset_config_ex(
            &mut self,
            _session: SessionHandle,
            _codec_guid: sys::Guid,
            _preset_guid: sys::Guid,
            _tuning_info: u32,
            preset_config: &mut sys::NV_ENC_PRESET_CONFIG,
        ) -> Result<(), NvencError> {
            preset_config.version = sys::NV_ENC_PRESET_CONFIG_VER;
            preset_config.presetCfg.version = sys::NV_ENC_CONFIG_VER;
            Ok(())
        }

        fn initialize_encoder(
            &mut self,
            _session: SessionHandle,
            init_params: &mut sys::NV_ENC_INITIALIZE_PARAMS,
            encode_config: &mut sys::NV_ENC_CONFIG,
        ) -> Result<(), NvencError> {
            let mut st = self.state.lock().expect("mock");
            st.init_attempts
                .push((init_params.tuningInfo, encode_config.rcParams.multiPass));
            if let Some(status) = st.fail_first_init_status.take() {
                return Err(map_status("nvEncInitializeEncoder", status, None));
            }
            Ok(())
        }

        fn reconfigure_encoder(
            &mut self,
            _session: SessionHandle,
            reconfig_params: &mut sys::NV_ENC_RECONFIGURE_PARAMS,
            encode_config: &mut sys::NV_ENC_CONFIG,
        ) -> Result<(), NvencError> {
            let mut st = self.state.lock().expect("mock");
            st.reconfigs.push((
                encode_config.rcParams.averageBitRate,
                encode_config.rcParams.vbvBufferSize,
                reconfig_params.reInitEncodeParams.frameRateNum,
                reconfig_params.reInitEncodeParams.frameRateDen,
                reconfig_params.bitfields,
            ));
            Ok(())
        }

        fn create_bitstream_buffer(
            &mut self,
            _session: SessionHandle,
        ) -> Result<BitstreamHandle, NvencError> {
            self.state.lock().expect("mock").created_bitstreams += 1;
            Ok(BitstreamHandle(self.alloc()))
        }

        fn destroy_bitstream_buffer(
            &mut self,
            _session: SessionHandle,
            _buffer: BitstreamHandle,
        ) -> Result<(), NvencError> {
            self.state.lock().expect("mock").destroyed_bitstreams += 1;
            Ok(())
        }

        fn register_resource(
            &mut self,
            _session: SessionHandle,
            _resource_type: u32,
            _resource_ptr: usize,
            _width: u32,
            _height: u32,
            _pitch: u32,
            _buffer_format: u32,
        ) -> Result<RegisteredHandle, NvencError> {
            self.state.lock().expect("mock").registered += 1;
            Ok(RegisteredHandle(self.alloc()))
        }

        fn unregister_resource(
            &mut self,
            _session: SessionHandle,
            _handle: RegisteredHandle,
        ) -> Result<(), NvencError> {
            self.state.lock().expect("mock").unregistered += 1;
            Ok(())
        }

        fn map_input_resource(
            &mut self,
            _session: SessionHandle,
            _registered: RegisteredHandle,
        ) -> Result<(MappedHandle, u32), NvencError> {
            self.state.lock().expect("mock").mapped += 1;
            Ok((MappedHandle(self.alloc()), sys::NV_ENC_BUFFER_FORMAT_NV12))
        }

        fn unmap_input_resource(
            &mut self,
            _session: SessionHandle,
            _mapped: MappedHandle,
        ) -> Result<(), NvencError> {
            self.state.lock().expect("mock").unmapped += 1;
            Ok(())
        }

        fn set_io_cuda_streams(
            &mut self,
            _session: SessionHandle,
            input_stream: usize,
            output_stream: usize,
        ) -> Result<(), NvencError> {
            self.state.lock().expect("mock").io_streams = Some((input_stream, output_stream));
            Ok(())
        }

        fn create_async_event(
            &mut self,
            _session: SessionHandle,
        ) -> Result<EventHandle, NvencError> {
            self.state.lock().expect("mock").created_events += 1;
            Ok(EventHandle(self.alloc()))
        }

        fn destroy_async_event(
            &mut self,
            _session: SessionHandle,
            _event: EventHandle,
        ) -> Result<(), NvencError> {
            self.state.lock().expect("mock").destroyed_events += 1;
            Ok(())
        }

        fn reset_async_event(&mut self, _event: EventHandle) -> Result<(), NvencError> {
            Ok(())
        }

        fn wait_async_event(
            &mut self,
            _event: EventHandle,
            _timeout: Duration,
        ) -> Result<bool, NvencError> {
            Ok(self.state.lock().expect("mock").event_ready)
        }

        fn encode_picture(
            &mut self,
            _session: SessionHandle,
            pic_params: &mut sys::NV_ENC_PIC_PARAMS,
        ) -> Result<(), NvencError> {
            let mut st = self.state.lock().expect("mock");
            if st.force_device_lost_on_encode {
                return Err(map_status(
                    "nvEncEncodePicture",
                    sys::NV_ENC_ERR_DEVICE_NOT_EXIST,
                    None,
                ));
            }
            let force_idr = (pic_params.encodePicFlags & sys::NV_ENC_PIC_FLAG_FORCEIDR) != 0;
            st.submitted.insert(
                pic_params.outputBitstream as usize,
                (
                    pic_params.inputTimeStamp,
                    pic_params.encodePicFlags,
                    force_idr,
                ),
            );
            Ok(())
        }

        fn lock_bitstream(
            &mut self,
            _session: SessionHandle,
            bitstream: BitstreamHandle,
            do_not_wait: bool,
        ) -> Result<Option<crate::backend::LockOutput>, NvencError> {
            let mut st = self.state.lock().expect("mock");
            if do_not_wait && st.lock_busy_once {
                st.lock_busy_once = false;
                return Ok(None);
            }
            let (ts, _flags, force_idr) = st
                .submitted
                .remove(&bitstream.0)
                .expect("submitted frame for bitstream");
            let (bytes, picture_type) = if st.force_av1 {
                if force_idr {
                    (AV1_KEY_RAW.to_vec(), sys::NV_ENC_PIC_TYPE_IDR)
                } else {
                    (AV1_DELTA_RAW.to_vec(), sys::NV_ENC_PIC_TYPE_P)
                }
            } else if force_idr {
                (H264_KEY_RAW.to_vec(), sys::NV_ENC_PIC_TYPE_IDR)
            } else {
                (H264_DELTA_RAW.to_vec(), sys::NV_ENC_PIC_TYPE_P)
            };
            Ok(Some(crate::backend::LockOutput {
                bytes,
                output_timestamp: ts,
                picture_type,
            }))
        }

        fn destroy_session(&mut self, _session: SessionHandle) -> Result<(), NvencError> {
            self.state.lock().expect("mock").destroyed_session = true;
            Ok(())
        }
    }

    #[test]
    fn h264_session_fallback_reconfigure_4frame_probe_and_clean_teardown() {
        let state = Arc::new(Mutex::new(MockState {
            codecs: vec![sys::NV_ENC_CODEC_H264_GUID],
            async_supported: false,
            fail_first_init_status: Some(sys::NV_ENC_ERR_UNSUPPORTED_PARAM),
            lock_busy_once: true,
            ..Default::default()
        }));

        let config = NvencSessionConfig {
            codec: VideoCodec::H264,
            resolution: VideoResolution::new(640, 360).expect("640x360"),
            initial_bitrate_bps: 2_000_000,
            initial_fps_millihertz: 60_000,
            enable_async_events: true, // ignored cleanly because async_supported=false
            buffer_format: NvencBufferFormat::Nv12,
        };

        let mut session = NvencSession::open_with_backend(
            Box::new(MockBackend::new(state.clone())),
            SessionHandle(0x9999),
            DeviceKind::Cuda,
            config,
        )
        .expect("open with automatic ULL fallback");

        assert!(!session.is_async_enabled());
        assert!(session.async_event_handle(0).is_none());
        {
            let st = state.lock().expect("mock");
            assert_eq!(
                st.init_attempts,
                vec![
                    (
                        sys::NV_ENC_TUNING_INFO_LOW_LATENCY,
                        sys::NV_ENC_TWO_PASS_QUARTER_RESOLUTION
                    ),
                    (
                        sys::NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                        sys::NV_ENC_MULTI_PASS_DISABLED
                    ),
                ]
            );
            assert_eq!(st.created_bitstreams, OUTPUT_SLOT_COUNT);
            assert_eq!(st.created_events, 0);
        }

        session
            .set_iocuda_streams(0x1234 as *mut c_void, 0x5678 as *mut c_void)
            .expect("set_iocuda_streams");
        assert_eq!(
            state.lock().expect("mock").io_streams,
            Some((0x1234, 0x5678))
        );

        let res = session
            .register_cuda_nv12(0xdead_beef, 640, 360, 768)
            .expect("register cuda");

        // Frame 0: Key @ 2M/60fps; first try_lock_ready observes LOCK_BUSY -> None, then succeeds.
        let tok0 = session.submit_frame(res, 1_000_000, true, 0).expect("f0");
        assert!(session.try_lock_ready(tok0).expect("busy").is_none());
        let au0 = session.try_lock_ready(tok0).expect("ready").expect("au0");
        assert_eq!(au0.frame_type(), EncodedFrameType::Key);
        assert_eq!(au0.timestamp().as_micros(), 1_000_000);
        assert_eq!(au0.codec_config_epoch(), CodecConfigEpoch::INITIAL);
        assert_eq!(&au0.payload()[4..8], &[0x67, 0x42, 0xe0, 0x1f]);

        // Frame 1: Delta
        let tok1 = session.submit_frame(res, 1_033_333, false, 1).expect("f1");
        let au1 = session
            .wait_and_lock(tok1, Duration::from_secs(1))
            .expect("au1");
        assert_eq!(au1.frame_type(), EncodedFrameType::Delta);
        assert_eq!(au1.timestamp().as_micros(), 1_033_333);

        // Rate change: 1M @ 30fps (frameRateNum/Den stay 60/1, resetEncoder=0, forceIDR=0)
        session
            .reconfigure_rate(1_000_000, 30_000)
            .expect("reconf 1");
        let tok2 = session.submit_frame(res, 1_066_666, true, 2).expect("f2");
        let au2 = session
            .wait_and_lock(tok2, Duration::from_secs(1))
            .expect("au2");
        assert_eq!(au2.frame_type(), EncodedFrameType::Key);
        assert_eq!(au2.codec_config_epoch(), CodecConfigEpoch::INITIAL);

        // Rate change: 2M @ 59.94fps + Delta -> must remain Delta with unchanged epoch!
        session
            .reconfigure_rate(2_000_000, 59_940)
            .expect("reconf 2");
        let tok3 = session.submit_frame(res, 1_100_000, false, 3).expect("f3");
        let au3 = session
            .wait_and_lock(tok3, Duration::from_secs(1))
            .expect("au3");
        assert_eq!(au3.frame_type(), EncodedFrameType::Delta);
        assert_eq!(au3.codec_config_epoch(), CodecConfigEpoch::INITIAL);

        // 30-second keyframe backstop forces IDR even with force_keyframe=false!
        let tok4 = session
            .submit_frame(res, 1_066_666 + MAX_KEYFRAME_INTERVAL_US, false, 0)
            .expect("f4 backstop");
        let au4 = session
            .wait_and_lock(tok4, Duration::from_secs(1))
            .expect("au4");
        assert_eq!(au4.frame_type(), EncodedFrameType::Key);

        session.unregister_resource(res).expect("unreg");
        drop(session);

        let st = state.lock().expect("mock");
        assert_eq!(st.reconfigs.len(), 2);
        // Reconf 1: 1M @ 30fps -> encoder_bps=950k, scaled=1_900_000, vbv=142_500, fps=60/1, flags=0
        assert_eq!(st.reconfigs[0], (1_900_000, 142_500, 60, 1, 0));
        assert_eq!(st.reconfigs[1].2, 60);
        assert_eq!(st.reconfigs[1].3, 1);
        assert_eq!(st.reconfigs[1].4, 0);
        assert_eq!(st.registered, 1);
        assert_eq!(st.unregistered, 1);
        assert_eq!(st.mapped, 5);
        assert_eq!(st.unmapped, 5);
        assert_eq!(st.destroyed_bitstreams, OUTPUT_SLOT_COUNT);
        assert!(st.destroyed_session);
    }

    #[test]
    fn async_d3d11_timeout_and_poisoned_quarantine_skips_driver_teardown() {
        let state = Arc::new(Mutex::new(MockState {
            codecs: vec![sys::NV_ENC_CODEC_H264_GUID, sys::NV_ENC_CODEC_AV1_GUID],
            async_supported: true,
            event_ready: false,
            force_av1: true,
            ..Default::default()
        }));

        let config = NvencSessionConfig {
            codec: VideoCodec::Av1,
            resolution: VideoResolution::new(128, 128).expect("128x128"),
            initial_bitrate_bps: 4_000_000,
            initial_fps_millihertz: 60_000,
            enable_async_events: true,
            buffer_format: NvencBufferFormat::Nv12,
        };

        let mut session = NvencSession::open_with_backend(
            Box::new(MockBackend::new(state.clone())),
            SessionHandle(0x7777),
            DeviceKind::Direct3D11,
            config,
        )
        .expect("open async av1");

        assert!(session.is_async_enabled());
        assert!(session.async_event_handle(0).is_some());
        assert!(session.async_event_handle(OUTPUT_SLOT_COUNT).is_none());

        let res = session
            .register_d3d11_nv12(0xabcd as *mut c_void, 128, 128)
            .expect("reg d3d11");

        // Async event not signaled -> try_lock_ready returns Ok(None), wait_and_lock returns Timeout.
        let tok = session.submit_frame(res, 42_000, true, 0).expect("submit");
        assert!(session.try_lock_ready(tok).expect("poll").is_none());
        assert_eq!(
            session.wait_and_lock(tok, Duration::from_millis(1)),
            Err(NvencError::Timeout)
        );

        // Once signaled, AV1 AU validates cleanly through Av1Samples!
        state.lock().expect("mock").event_ready = true;
        let au = session
            .wait_and_lock(tok, Duration::from_millis(10))
            .expect("av1 au");
        assert_eq!(au.codec(), VideoCodec::Av1);
        assert_eq!(au.frame_type(), EncodedFrameType::Key);

        // Submit delta, then simulate fatal timeout -> mark_poisoned -> drop must quarantine!
        state.lock().expect("mock").event_ready = false;
        let tok2 = session
            .submit_frame(res, 58_667, false, 1)
            .expect("submit 2");
        assert_eq!(
            session.wait_and_lock(tok2, Duration::from_millis(1)),
            Err(NvencError::Timeout)
        );
        session.mark_poisoned();
        assert_eq!(
            session.submit_frame(res, 75_000, false, 2),
            Err(NvencError::Poisoned)
        );
        drop(session);

        let st = state.lock().expect("mock");
        assert_eq!(st.created_events, OUTPUT_SLOT_COUNT);
        assert_eq!(st.destroyed_events, 0);
        assert_eq!(st.destroyed_bitstreams, 0);
        assert_eq!(st.unregistered, 0);
        assert!(!st.destroyed_session);
    }

    #[test]
    fn probe_and_open_require_cbr_bit_in_ratecontrol_mask() {
        let with_cbr = Arc::new(Mutex::new(MockState {
            codecs: vec![sys::NV_ENC_CODEC_H264_GUID],
            rc_modes_mask: Some(0x3), // VBR (0x1) | CBR (0x2), matching live RTX 3060 hardware
            ..Default::default()
        }));
        let mut backend_ok = MockBackend::new(with_cbr);
        let caps_ok = probe_capabilities_on_session(&mut backend_ok, SessionHandle(0x1111))
            .expect("probe with 0x3");
        assert_eq!(caps_ok.supported_codecs, vec![VideoCodec::H264]);
        assert!(caps_ok.cbr_supported);

        let vbr_only = Arc::new(Mutex::new(MockState {
            codecs: vec![sys::NV_ENC_CODEC_H264_GUID],
            rc_modes_mask: Some(0x1), // VBR only, no CBR
            ..Default::default()
        }));
        let mut backend_vbr = MockBackend::new(vbr_only.clone());
        let caps_vbr = probe_capabilities_on_session(&mut backend_vbr, SessionHandle(0x2222))
            .expect("probe with 0x1");
        assert!(caps_vbr.supported_codecs.is_empty());
        assert!(!caps_vbr.cbr_supported);

        let config = NvencSessionConfig {
            codec: VideoCodec::H264,
            resolution: VideoResolution::new(640, 360).expect("640x360"),
            initial_bitrate_bps: 2_000_000,
            initial_fps_millihertz: 60_000,
            enable_async_events: false,
            buffer_format: NvencBufferFormat::Nv12,
        };
        let open_err = NvencSession::open_with_backend(
            Box::new(MockBackend::new(vbr_only)),
            SessionHandle(0x3333),
            DeviceKind::Cuda,
            config,
        )
        .err()
        .expect("VBR-only device must be rejected");
        assert_eq!(open_err, NvencError::UnsupportedCodec);
    }

    #[test]
    fn device_lost_is_surfaced_cleanly() {
        let state = Arc::new(Mutex::new(MockState {
            codecs: vec![sys::NV_ENC_CODEC_H264_GUID],
            force_device_lost_on_encode: true,
            ..Default::default()
        }));
        let config = NvencSessionConfig {
            codec: VideoCodec::H264,
            resolution: VideoResolution::new(640, 360).expect("640x360"),
            initial_bitrate_bps: 2_000_000,
            initial_fps_millihertz: 60_000,
            enable_async_events: false,
            buffer_format: NvencBufferFormat::Nv12,
        };
        let mut session = NvencSession::open_with_backend(
            Box::new(MockBackend::new(state)),
            SessionHandle(0x5555),
            DeviceKind::Cuda,
            config,
        )
        .expect("open");
        let res = session
            .register_cuda_nv12(0x1000, 640, 360, 768)
            .expect("reg");
        assert!(matches!(
            session.submit_frame(res, 1_000, true, 0),
            Err(NvencError::DeviceLost { .. })
        ));
    }
}

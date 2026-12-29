//! Direct3D 11 native NVIDIA NVENC encoder backed by `tungstn-nvenc`.
//!
//! Uses a 5-slot pre-registered D3D11 NV12 ring (3 in-flight + 1 converting + 1 pinned
//! `retained_slot` for zero-copy static-desktop PLI keyframe recovery), cached
//! `ID3D11VideoProcessorOutputView` handles per slot, and `enableEncodeAsync = 1` with
//! `OUTPUT_SLOT_COUNT` (`4`) Win32 completion events.

#![allow(
    unsafe_code,
    reason = "audited D3D11 COM pointer handoff into tungstn-nvenc and D3D11CopyResource/GetDeviceRemovedReason"
)]

use crate::{
    WindowsVideoError,
    display_color::DisplayColorMode,
    gpu::{CachedNv12OutputView, Converter, Gpu},
};
use std::{
    cell::RefCell,
    collections::VecDeque,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tungstn_media::{
    ScreenShareSource, ScreenShareStageTiming, VideoCodec,
    codec::{EncoderConfig, EncoderOutput, EncoderSession, MAX_PENDING_ENCODER_FRAMES},
};
use tungstn_nvenc::{
    NvencBufferFormat, NvencCapabilities, NvencDeviceHandle, NvencError, NvencLibrary,
    NvencResourceId, NvencSession, NvencSessionConfig, NvencSubmitToken, OUTPUT_SLOT_COUNT,
};
use windows::{
    Win32::{
        Foundation::HANDLE,
        Graphics::{
            Direct3D11::{ID3D11Device, ID3D11DeviceContext, ID3D11Query, ID3D11Texture2D},
            Dxgi::Common::DXGI_FORMAT_NV12,
        },
    },
    core::Interface,
};

/// 5 pre-registered NV12 D3D11 surfaces: up to 3 in-flight in NVENC + 1 actively being converted
/// by the D3D11 video processor + 1 pinned `retained_slot` for static-desktop PLI recovery.
pub(crate) const NVENC_RING_SLOTS: usize = 5;

/// Upper bound on any single NVENC frame completion before quarantining the session.
const NVENC_COMPLETION_TIMEOUT: Duration = Duration::from_secs(2);

struct NvencRingSlot {
    texture: ID3D11Texture2D,
    resource_id: NvencResourceId,
    output_view: Option<CachedNv12OutputView>,
    in_flight: bool,
}

#[derive(Clone, Copy)]
struct InFlightEntry {
    token: NvencSubmitToken,
    ring_slot: usize,
    output_slot: usize,
    submitted_at: Instant,
}

/// Mutable single-thread NVENC session state.
///
/// Field declaration order is load-bearing: `session` drops BEFORE `ring` so every registered
/// D3D11 texture is unmapped and unregistered by `NvencSession::drop` while its `ID3D11Texture2D`
/// COM reference is still alive (or cleanly quarantined when poisoned).
struct NvencState {
    session: NvencSession,
    ring: Vec<NvencRingSlot>,
    config: EncoderConfig,
    pending: VecDeque<InFlightEntry>,
    output_slot_busy: [bool; OUTPUT_SLOT_COUNT],
    next_output_slot: usize,
    retained_slot: Option<usize>,
    last_submitted_us: Option<u64>,
    last_output_us: Option<u64>,
}

impl NvencState {
    fn find_free_write_slot(&self) -> Option<usize> {
        self.ring
            .iter()
            .enumerate()
            .find(|(idx, slot)| !slot.in_flight && self.retained_slot != Some(*idx))
            .map(|(idx, _)| idx)
    }

    fn allocate_output_slot(&mut self) -> Option<usize> {
        for offset in 0..OUTPUT_SLOT_COUNT {
            let idx = (self.next_output_slot + offset) % OUTPUT_SLOT_COUNT;
            if !self.output_slot_busy[idx] {
                self.next_output_slot = (idx + 1) % OUTPUT_SLOT_COUNT;
                return Some(idx);
            }
        }
        None
    }
}

/// D3D11-backed hardware NVIDIA NVENC encoder owning a pre-registered 5-slot NV12 ring.
///
/// Field declaration order is load-bearing: `state` (holding `NvencSession` and ring textures)
/// drops BEFORE `context` and `device`.
pub(crate) struct NvencD3D11Encoder {
    state: RefCell<NvencState>,
    context: ID3D11DeviceContext,
    device: ID3D11Device,
    luid: String,
    adapter_name: String,
    id: String,
    pub output: Arc<EncoderOutput<WindowsVideoError>>,
}

impl NvencD3D11Encoder {
    /// Probes NVENC hardware capabilities on `gpu` by opening and immediately closing a temporary
    /// session.
    pub(crate) fn probe_capabilities(
        gpu: &Gpu,
    ) -> Result<(NvencCapabilities, (u32, u32)), WindowsVideoError> {
        let lib = NvencLibrary::load().map_err(|error| map_nvenc_error(error, Some(gpu)))?;
        let caps = NvencSession::probe_capabilities(
            lib,
            NvencDeviceHandle::Direct3D11(gpu.device.as_raw()),
        )
        .map_err(|error| map_nvenc_error(error, Some(gpu)))?;
        Ok((caps, lib.driver_max_api_version()))
    }

    /// Opens a live D3D11 NVENC session on `gpu` and pre-registers all 5 NV12 ring textures.
    pub(crate) fn new(
        gpu: &Gpu,
        config: EncoderConfig,
        output: Arc<EncoderOutput<WindowsVideoError>>,
    ) -> Result<Self, WindowsVideoError> {
        if !config.is_valid() {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        if config.codec == VideoCodec::Av1 && !tungstn_nvenc::av1_opt_in_enabled() {
            return Err(WindowsVideoError::EncoderUnavailable);
        }
        let lib = NvencLibrary::load().map_err(|error| map_nvenc_error(error, Some(gpu)))?;
        let mut session = NvencSession::open(
            lib,
            NvencDeviceHandle::Direct3D11(gpu.device.as_raw()),
            NvencSessionConfig {
                codec: config.codec,
                resolution: config.resolution,
                initial_bitrate_bps: config.bitrate_bps,
                initial_fps_millihertz: config.fps_millihertz,
                enable_async_events: true,
                buffer_format: NvencBufferFormat::Nv12,
            },
        )
        .map_err(|error| map_nvenc_error(error, Some(gpu)))?;

        let width = config.resolution.width();
        let height = config.resolution.height();
        let mut ring = Vec::with_capacity(NVENC_RING_SLOTS);
        for _ in 0..NVENC_RING_SLOTS {
            let texture = gpu.texture(config.resolution, DXGI_FORMAT_NV12)?;
            let resource_id = session
                .register_d3d11_nv12(texture.as_raw(), width, height)
                .map_err(|error| map_nvenc_error(error, Some(gpu)))?;
            ring.push(NvencRingSlot {
                texture,
                resource_id,
                output_view: None,
                in_flight: false,
            });
        }

        let adapter_name = sanitize_adapter_name(gpu.description());
        let codec_tag = match config.codec {
            VideoCodec::H264 => "h264",
            VideoCodec::Av1 => "av1",
            _ => return Err(WindowsVideoError::EncoderUnavailable),
        };
        let id = format!("nvenc-{codec_tag}:{}:{adapter_name}", gpu.luid);

        let luid_raw = gpu.luid_raw();
        tracing::info!(
            implementation = %id,
            luid = %gpu.luid,
            luid_high = luid_raw.high,
            luid_low = luid_raw.low,
            vendor_id = %format!("0x{:04x}", gpu.vendor_id()),
            adapter = %adapter_name,
            codec = ?config.codec,
            width,
            height,
            bitrate_bps = config.bitrate_bps,
            fps_millihertz = config.fps_millihertz,
            async_events = session.is_async_enabled(),
            ring_slots = NVENC_RING_SLOTS,
            "opened Windows D3D11 NVENC encoder"
        );

        Ok(Self {
            state: RefCell::new(NvencState {
                session,
                ring,
                config,
                pending: VecDeque::with_capacity(MAX_PENDING_ENCODER_FRAMES),
                output_slot_busy: [false; OUTPUT_SLOT_COUNT],
                next_output_slot: 0,
                retained_slot: None,
                last_submitted_us: None,
                last_output_us: None,
            }),
            context: gpu.context.clone(),
            device: gpu.device.clone(),
            luid: gpu.luid.clone(),
            adapter_name,
            id,
            output,
        })
    }

    /// Pre-creates cached `ID3D11VideoProcessorOutputView` state for every NV12 ring slot so the
    /// capture loop performs zero per-frame output view allocations.
    pub(crate) fn attach_converter_views(
        &self,
        gpu: &Gpu,
        converter: &Converter,
    ) -> Result<(), WindowsVideoError> {
        let mut state = self.state.borrow_mut();
        for slot in &mut state.ring {
            slot.output_view = Some(converter.create_nv12_output_view(gpu, &slot.texture)?);
        }
        Ok(())
    }

    /// Returns `true` when the encoder has capacity for another frame (`pending < 3` and a free
    /// pre-registered NV12 write slot is available).
    pub(crate) fn can_admit(&self) -> bool {
        let state = self.state.borrow();
        state.pending.len() < MAX_PENDING_ENCODER_FRAMES
            && self.output.can_admit()
            && state.find_free_write_slot().is_some()
    }

    /// Returns `true` when at least one encoded frame is currently in flight.
    pub(crate) fn has_pending(&self) -> bool {
        !self.state.borrow().pending.is_empty()
    }

    /// Returns `true` when this encoder is using Win32 asynchronous NVENC completion events.
    pub(crate) fn is_async_enabled(&self) -> bool {
        self.state.borrow().session.is_async_enabled()
    }

    /// Returns the Win32 `HANDLE` for the oldest in-flight frame's async completion event, if any.
    pub(crate) fn oldest_async_event(&self) -> Option<HANDLE> {
        let state = self.state.borrow();
        let oldest = state.pending.front()?;
        state
            .session
            .async_event_handle(oldest.output_slot)
            .map(HANDLE)
    }

    /// Quarantines the underlying `NvencSession` after a fatal timeout or `DeviceLost` so drop
    /// cannot hang on wedged driver handles.
    pub(crate) fn mark_poisoned(&self) {
        self.state.borrow_mut().session.mark_poisoned();
    }

    /// Clears the pinned static-desktop `retained_slot` (called on display color-mode changes).
    pub(crate) fn clear_retained(&self) {
        self.state.borrow_mut().retained_slot = None;
    }

    /// Returns `true` when a previously submitted NV12 slot is pinned for PLI keyframe recovery.
    pub(crate) fn has_retained(&self) -> bool {
        self.state.borrow().retained_slot.is_some()
    }

    /// Converts `input` directly into a free pre-registered NV12 ring slot via
    /// [`Converter::convert_into_nv12_async`] (`Flush()` only, zero `gpu.wait()`).
    ///
    /// Returns `Ok(None)` when `input` has a stale pre-`Recreate` DXGI format; returns
    /// `Ok(Some(slot_idx))` ready for [`Self::submit_slot`].
    #[allow(
        clippy::too_many_arguments,
        reason = "zero-copy capture frame conversion directly into a pre-registered NVENC ring slot"
    )]
    pub(crate) fn convert_into_free_slot(
        &self,
        gpu: &Gpu,
        converter: &mut Converter,
        input: &ID3D11Texture2D,
        source: ScreenShareSource,
        mode: DisplayColorMode,
        completion_query: Option<&ID3D11Query>,
    ) -> Result<Option<usize>, WindowsVideoError> {
        let mut state = self.state.borrow_mut();
        let slot_idx = state
            .find_free_write_slot()
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        let slot = &mut state.ring[slot_idx];
        if slot.output_view.is_none() {
            slot.output_view = Some(converter.create_nv12_output_view(gpu, &slot.texture)?);
        }
        let cached_view = slot
            .output_view
            .as_mut()
            .ok_or(WindowsVideoError::EncoderUnavailable)?;
        let converted = converter.convert_into_nv12_async(
            gpu,
            input,
            source,
            mode,
            &slot.texture,
            cached_view,
            completion_query,
        )?;
        if converted {
            Ok(Some(slot_idx))
        } else {
            Ok(None)
        }
    }

    /// Converts an SDR BGRA8 `input` texture directly into a free pre-registered NV12 ring slot
    /// via [`Converter::convert_sdr_into_nv12_async`] (`Flush()` only, zero `gpu.wait()`).
    ///
    /// Returns `Ok(None)` when `input` is not `DXGI_FORMAT_B8G8R8A8_UNORM`; returns
    /// `Ok(Some(slot_idx))` ready for [`Self::submit_slot`].
    pub(crate) fn convert_sdr_into_free_slot(
        &self,
        gpu: &Gpu,
        converter: &Converter,
        input: &ID3D11Texture2D,
        completion_query: Option<&ID3D11Query>,
    ) -> Result<Option<usize>, WindowsVideoError> {
        let mut state = self.state.borrow_mut();
        let slot_idx = state
            .find_free_write_slot()
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        let slot = &mut state.ring[slot_idx];
        if slot.output_view.is_none() {
            slot.output_view = Some(converter.create_nv12_output_view(gpu, &slot.texture)?);
        }
        let cached_view = slot
            .output_view
            .as_ref()
            .ok_or(WindowsVideoError::EncoderUnavailable)?;
        let converted =
            converter.convert_sdr_into_nv12_async(gpu, input, cached_view, completion_query)?;
        if converted {
            Ok(Some(slot_idx))
        } else {
            Ok(None)
        }
    }

    /// Submits an already-populated NV12 ring slot (`0..NVENC_RING_SLOTS`) to NVENC.
    ///
    /// Precondition: callers must invoke [`Self::poll`] beforehand in the current turn to drain
    /// completed output bitstreams and free in-flight slots before submitting.
    pub(crate) fn submit_slot(
        &self,
        slot_idx: usize,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<bool, WindowsVideoError> {
        let mut state = self.state.borrow_mut();
        if state.pending.len() >= MAX_PENDING_ENCODER_FRAMES || !self.output.can_admit() {
            return Ok(false);
        }
        if slot_idx >= state.ring.len() || state.ring[slot_idx].in_flight {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        if state
            .last_submitted_us
            .is_some_and(|last| timestamp_us <= last)
        {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let output_slot = state
            .allocate_output_slot()
            .ok_or(WindowsVideoError::InvalidConfiguration)?;
        let resource_id = state.ring[slot_idx].resource_id;
        let token =
            match state
                .session
                .submit_frame(resource_id, timestamp_us, force_keyframe, output_slot)
            {
                Ok(token) => token,
                Err(error) => return Err(self.handle_session_error(&mut state, error)),
            };

        state.ring[slot_idx].in_flight = true;
        state.output_slot_busy[output_slot] = true;
        state.retained_slot = Some(slot_idx);
        state.last_submitted_us = Some(timestamp_us);
        state.pending.push_back(InFlightEntry {
            token,
            ring_slot: slot_idx,
            output_slot,
            submitted_at: Instant::now(),
        });
        self.output.stats.pending.fetch_add(1, Ordering::AcqRel);
        self.output.stats.submitted.fetch_add(1, Ordering::Relaxed);
        Ok(true)
    }

    /// Re-encodes the pinned `retained_slot` directly as a keyframe for static-desktop PLI
    /// recovery without any GPU copy or conversion.
    pub(crate) fn encode_retained_keyframe(
        &self,
        timestamp_us: u64,
    ) -> Result<bool, WindowsVideoError> {
        self.poll()?;
        let retained_slot = {
            let state = self.state.borrow();
            let Some(slot_idx) = state.retained_slot else {
                return Ok(false);
            };
            if state.ring[slot_idx].in_flight
                || state.pending.len() >= MAX_PENDING_ENCODER_FRAMES
                || !self.output.can_admit()
            {
                return Ok(false);
            }
            slot_idx
        };
        self.submit_slot(retained_slot, timestamp_us, true)
    }

    /// Non-blockingly drains completed NVENC output bitstreams in FIFO order.
    pub(crate) fn poll(&self) -> Result<(), WindowsVideoError> {
        let mut state = self.state.borrow_mut();
        for _ in 0..OUTPUT_SLOT_COUNT {
            let Some(front) = state.pending.front().copied() else {
                break;
            };
            match state.session.try_lock_ready(front.token) {
                Ok(Some(unit)) => {
                    self.complete_front_entry(&mut state, front, unit)?;
                }
                Ok(None) => break,
                Err(error) => {
                    return Err(self.handle_session_error(&mut state, error));
                }
            }
        }

        if state
            .pending
            .front()
            .is_some_and(|entry| entry.submitted_at.elapsed() > NVENC_COMPLETION_TIMEOUT)
        {
            self.log_device_removed_reason("NVENC poll timeout");
            state.session.mark_poisoned();
            return Err(WindowsVideoError::Timeout);
        }
        Ok(())
    }

    fn complete_front_entry(
        &self,
        state: &mut NvencState,
        front: InFlightEntry,
        unit: tungstn_media::EncodedAccessUnit,
    ) -> Result<(), WindowsVideoError> {
        let _ = state.pending.pop_front();
        state.ring[front.ring_slot].in_flight = false;
        state.output_slot_busy[front.output_slot] = false;
        self.output.stats.pending.fetch_sub(1, Ordering::AcqRel);

        let timestamp_us = unit.timestamp().as_micros();
        if state
            .last_output_us
            .is_some_and(|last| timestamp_us <= last)
        {
            return Err(WindowsVideoError::Platform(
                "NVENC reordered or repeated output timestamps".to_owned(),
            ));
        }
        state.last_output_us = Some(timestamp_us);
        self.output.deliver(unit);
        Ok(())
    }

    fn handle_session_error(&self, state: &mut NvencState, error: NvencError) -> WindowsVideoError {
        if matches!(
            error,
            NvencError::DeviceLost { .. } | NvencError::Timeout | NvencError::Poisoned
        ) {
            self.log_device_removed_reason("NVENC fatal session error");
            state.session.mark_poisoned();
        }
        map_nvenc_error(error, None)
    }

    fn log_device_removed_reason(&self, context_label: &'static str) {
        // SAFETY: owned ID3D11Device; read-only status query for TDR diagnostics.
        let reason = unsafe { self.device.GetDeviceRemovedReason() };
        tracing::error!(
            implementation = %self.id,
            luid = %self.luid,
            adapter = %self.adapter_name,
            device_removed_reason = ?reason,
            "{context_label}"
        );
    }
}

impl EncoderSession for NvencD3D11Encoder {
    type Frame = ID3D11Texture2D;
    type Error = WindowsVideoError;

    fn config(&self) -> EncoderConfig {
        self.state.borrow().config
    }

    fn implementation_id(&self) -> &str {
        &self.id
    }

    fn set_rate(&mut self, bitrate_bps: u64, fps_millihertz: u32) -> Result<(), Self::Error> {
        if !EncoderConfig::valid_rate(bitrate_bps, fps_millihertz) {
            return Err(WindowsVideoError::InvalidConfiguration);
        }
        let mut state = self.state.borrow_mut();
        if let Err(error) = state.session.reconfigure_rate(bitrate_bps, fps_millihertz) {
            return Err(self.handle_session_error(&mut state, error));
        }
        state.config.bitrate_bps = bitrate_bps;
        state.config.fps_millihertz = fps_millihertz;
        Ok(())
    }

    fn encode(
        &mut self,
        frame: &ID3D11Texture2D,
        timestamp_us: u64,
        force_keyframe: bool,
    ) -> Result<bool, Self::Error> {
        self.poll()?;
        let slot_idx = {
            let state = self.state.borrow();
            if state.pending.len() >= MAX_PENDING_ENCODER_FRAMES || !self.output.can_admit() {
                return Ok(false);
            }
            let Some(slot_idx) = state.find_free_write_slot() else {
                return Ok(false);
            };
            // SAFETY: both `frame` and our pre-registered ring texture are same-device NV12
            // ID3D11Texture2D resources of matching dimensions; CopyResource + Flush keeps this
            // path strictly on the GPU without per-frame nvEncRegisterResource churn.
            unsafe {
                self.context
                    .CopyResource(&state.ring[slot_idx].texture, frame);
                self.context.Flush();
            }
            slot_idx
        };
        self.submit_slot(slot_idx, timestamp_us, force_keyframe)
    }

    fn complete(&self) -> Result<(), Self::Error> {
        let mut state = self.state.borrow_mut();
        while let Some(front) = state.pending.front().copied() {
            let remaining = NVENC_COMPLETION_TIMEOUT
                .checked_sub(front.submitted_at.elapsed())
                .unwrap_or(Duration::ZERO);
            if remaining.is_zero() {
                match state.session.try_lock_ready(front.token) {
                    Ok(Some(unit)) => {
                        self.complete_front_entry(&mut state, front, unit)?;
                        continue;
                    }
                    Ok(None) => {
                        self.log_device_removed_reason("NVENC complete timeout");
                        state.session.mark_poisoned();
                        return Err(WindowsVideoError::Timeout);
                    }
                    Err(error) => {
                        return Err(self.handle_session_error(&mut state, error));
                    }
                }
            }
            match state.session.wait_and_lock(front.token, remaining) {
                Ok(unit) => {
                    self.complete_front_entry(&mut state, front, unit)?;
                }
                Err(error) => {
                    return Err(self.handle_session_error(&mut state, error));
                }
            }
        }
        Ok(())
    }

    fn timings(&self) -> (ScreenShareStageTiming, ScreenShareStageTiming) {
        Default::default()
    }
}

fn sanitize_adapter_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .take(180)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "NVIDIA".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn map_nvenc_error(error: NvencError, gpu: Option<&Gpu>) -> WindowsVideoError {
    match error {
        NvencError::DeviceLost { op, detail } => {
            if let Some(gpu) = gpu {
                tracing::error!(
                    luid = %gpu.luid,
                    adapter = %gpu.description(),
                    device_removed_reason = ?gpu.device_removed_reason(),
                    op,
                    detail,
                    "NVENC reported DeviceLost"
                );
            }
            WindowsVideoError::DeviceLost
        }
        NvencError::Timeout => WindowsVideoError::Timeout,
        NvencError::Poisoned => WindowsVideoError::DeviceLost,
        NvencError::LibraryNotFound(_)
        | NvencError::UnsupportedDriverApi { .. }
        | NvencError::InvalidApiVersion { .. }
        | NvencError::SessionLimitOrOom { .. }
        | NvencError::UnsupportedCodec
        | NvencError::UnsupportedParam { .. } => WindowsVideoError::EncoderUnavailable,
        NvencError::InvalidConfig(_) => WindowsVideoError::InvalidConfiguration,
        NvencError::BitstreamContract(detail) => {
            WindowsVideoError::Platform(format!("NVENC bitstream contract violation: {detail}"))
        }
        NvencError::Api { op, status, detail } => {
            WindowsVideoError::Platform(format!("NVENC {op} failed (status {status}): {detail}"))
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod gpu_tests {
    use super::*;
    use crate::{
        gpu::{enumerate_hardware_adapters, select_nvidia_adapter},
        runtime::Runtime,
    };
    use std::num::NonZeroU64;
    use tungstn_media::{
        EncodedAccessUnit, EncodedFrameReceiver, EncodedFrameType, VideoResolution,
        encoded_frame_channel,
    };
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT,
    };

    fn drain_encoded(receiver: &mut EncodedFrameReceiver, out: &mut Vec<EncodedAccessUnit>) {
        while let Ok(unit) = receiver.try_recv() {
            out.push(unit);
        }
    }

    fn retire_ready_queries(
        gpu: &Gpu,
        pending: &mut VecDeque<(ID3D11Query, Instant)>,
        pool: &mut Vec<ID3D11Query>,
    ) -> usize {
        let mut retired = 0;
        while let Some((done, elapsed)) = pending.front().map(|(query, submitted_at)| {
            (
                gpu.poll_event_query(query).expect("poll pending query"),
                submitted_at.elapsed(),
            )
        }) {
            if done {
                if let Some((done_query, _)) = pending.pop_front() {
                    pool.push(done_query);
                    retired += 1;
                }
            } else {
                assert!(
                    elapsed < Duration::from_secs(1),
                    "GPU conversion query stalled without retiring"
                );
                break;
            }
        }
        retired
    }

    fn drain_all_queries(
        gpu: &Gpu,
        pending: &mut VecDeque<(ID3D11Query, Instant)>,
        pool: &mut Vec<ID3D11Query>,
    ) -> usize {
        let mut retired = 0;
        let deadline = Instant::now() + Duration::from_secs(1);
        while !pending.is_empty() {
            retired += retire_ready_queries(gpu, pending, pool);
            if pending.is_empty() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "timed out draining {} pending GPU queries",
                pending.len()
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        retired
    }

    fn wait_for_admission(
        gpu: &Gpu,
        encoder: &NvencD3D11Encoder,
        receiver: &mut EncodedFrameReceiver,
        encoded: &mut Vec<EncodedAccessUnit>,
        pending: &mut VecDeque<(ID3D11Query, Instant)>,
        pool: &mut Vec<ID3D11Query>,
    ) -> usize {
        let mut retired = 0;
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            encoder.poll().expect("poll encoder");
            drain_encoded(receiver, encoded);
            retired += retire_ready_queries(gpu, pending, pool);
            if encoder.can_admit() && pending.len() < 4 {
                return retired;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for NVENC admission (pending_queries={})",
                pending.len()
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    #[ignore = "requires Windows hardware GPU / Media Foundation hardware codecs; run with -- --ignored --test-threads=1"]
    fn gpu_nvenc_pipelined_120_frame_sdr_hdr_and_retained_keyframe() {
        let _runtime = Runtime::new().expect("runtime");
        let adapters = enumerate_hardware_adapters().expect("enumerate adapters");
        let Some(nvidia) = select_nvidia_adapter(&adapters, None) else {
            return;
        };
        if NvencLibrary::load().is_err() {
            return;
        }

        let gpu = Gpu::new_for_luid(nvidia.luid).expect("NVIDIA D3D11 GPU");
        let resolution = VideoResolution::new(640, 360).expect("640x360");
        let (sender, mut receiver) = encoded_frame_channel(4).expect("channel");
        let output = Arc::new(EncoderOutput::new(sender));
        let mut encoder = NvencD3D11Encoder::new(
            &gpu,
            EncoderConfig {
                codec: VideoCodec::H264,
                resolution,
                bitrate_bps: 2_000_000,
                fps_millihertz: 60_000,
            },
            output,
        )
        .expect("open NVENC H.264 encoder");

        let mut converter = Converter::new(&gpu, resolution, resolution).expect("converter");
        encoder
            .attach_converter_views(&gpu, &converter)
            .expect("attach converter views");

        let bgra_tex = gpu
            .texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)
            .expect("BGRA8 texture");
        let fp16_tex = gpu
            .texture(resolution, DXGI_FORMAT_R16G16B16A16_FLOAT)
            .expect("FP16 texture");
        let source = ScreenShareSource::WindowsDisplay {
            monitor: NonZeroU64::new(1).expect("nonzero"),
            device_name_hash: 0,
        };
        let hdr_mode = DisplayColorMode::Hdr {
            sdr_white_level_milli: 2_500,
            max_luminance_nits: 1_000,
        };

        assert!(
            encoder
                .convert_sdr_into_free_slot(&gpu, &converter, &fp16_tex, None)
                .expect("SDR mismatch check")
                .is_none()
        );

        let mut query_pool: Vec<ID3D11Query> = Vec::new();
        let mut pending_queries: VecDeque<(ID3D11Query, Instant)> = VecDeque::new();
        let mut encoded_units: Vec<EncodedAccessUnit> = Vec::with_capacity(121);
        let mut retired_queries = 0_usize;
        let mut mode = DisplayColorMode::Sdr;

        for frame_idx in 0_u64..120 {
            if frame_idx == 40 {
                encoder
                    .set_rate(4_000_000, 60_000)
                    .expect("mid-stream set_rate");
            }
            if frame_idx == 60 {
                retired_queries += drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
                converter.set_mode(&gpu, hdr_mode).expect("switch to HDR");
                encoder.clear_retained();
                mode = hdr_mode;
            }
            if frame_idx == 90 {
                retired_queries += drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
                converter
                    .set_mode(&gpu, DisplayColorMode::Sdr)
                    .expect("switch back to SDR");
                encoder.clear_retained();
                mode = DisplayColorMode::Sdr;
            }

            retired_queries += wait_for_admission(
                &gpu,
                &encoder,
                &mut receiver,
                &mut encoded_units,
                &mut pending_queries,
                &mut query_pool,
            );

            let query = match query_pool.pop() {
                Some(reused) => reused,
                None => gpu.create_event_query().expect("create event query"),
            };
            let input_tex = if mode.uses_fp16() {
                &fp16_tex
            } else {
                &bgra_tex
            };
            let slot_idx = encoder
                .convert_into_free_slot(&gpu, &mut converter, input_tex, source, mode, Some(&query))
                .expect("convert into free slot")
                .expect("matching DXGI format");

            let timestamp_us = 1_000_000 + frame_idx * 16_667;
            assert!(
                encoder
                    .submit_slot(slot_idx, timestamp_us, frame_idx == 0)
                    .expect("submit slot"),
                "submit_slot rejected frame {frame_idx} after can_admit"
            );

            if gpu
                .poll_event_query(&query)
                .expect("post-submit poll_event_query")
            {
                query_pool.push(query);
                retired_queries += 1;
            } else {
                pending_queries.push_back((query, Instant::now()));
            }

            encoder.poll().expect("post-submit encoder poll");
            drain_encoded(&mut receiver, &mut encoded_units);
            retired_queries += retire_ready_queries(&gpu, &mut pending_queries, &mut query_pool);
        }

        retired_queries += drain_all_queries(&gpu, &mut pending_queries, &mut query_pool);
        assert_eq!(
            retired_queries, 120,
            "all 120 conversion queries must retire"
        );
        encoder.complete().expect("complete 120 pipelined frames");
        drain_encoded(&mut receiver, &mut encoded_units);
        assert_eq!(encoded_units.len(), 120, "all 120 frames must be encoded");
        assert_eq!(encoded_units[0].frame_type(), EncodedFrameType::Key);

        assert!(encoder.has_retained());
        let retained_ts = 1_000_000 + 120 * 16_667;
        assert!(
            encoder
                .encode_retained_keyframe(retained_ts)
                .expect("encode retained keyframe")
        );
        encoder.complete().expect("complete retained keyframe");
        drain_encoded(&mut receiver, &mut encoded_units);
        assert_eq!(encoded_units.len(), 121);
        let retained_unit = encoded_units.last().expect("retained access unit");
        assert_eq!(retained_unit.frame_type(), EncodedFrameType::Key);
        assert_eq!(retained_unit.timestamp().as_micros(), retained_ts);

        for pair in encoded_units.windows(2) {
            assert!(
                pair[1].timestamp().as_micros() > pair[0].timestamp().as_micros(),
                "encoded timestamps must strictly increase"
            );
        }
    }
}

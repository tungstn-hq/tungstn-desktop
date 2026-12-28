//! Permission-free capability probe: synthetic pixels exercise the actual hardware
//! conversion/encoder, including quiet first output, zero-IDR dynamic rate changes,
//! and a subsequent delta frame.
//!
//! On hosts with a hardware NVIDIA DXGI adapter (`0x10DE`), probes NVENC sequentially
//! (never holding two NVENC sessions simultaneously) for H.264 by default and AV1 only
//! when `TUNGSTN_NVENC_AV1=1`, falling back per codec to Media Foundation hardware MFT.
#![allow(
    unsafe_code,
    reason = "audited upload of bounded synthetic probe pixels to D3D11"
)]
use crate::{
    WindowsVideoError,
    encoder::{
        Encoder, WindowsEncoderPreference, hardware_encoders_for, subtype,
        windows_encoder_preference,
    },
    gpu::{
        AdapterLuid, Converter, Gpu, HardwareAdapterInfo, enumerate_hardware_adapters,
        select_nvidia_adapter,
    },
    nvenc::NvencD3D11Encoder,
    runtime::Runtime,
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tungstn_media::{
    CodecConfigEpoch, EncodedAccessUnit, EncodedFrameReceiver, EncodedFrameType, VideoCodec,
    VideoResolution,
    codec::{EncoderConfig, EncoderOutput, EncoderSession},
    encoded_frame_channel,
};
use tungstn_nvenc::{NvencCapabilities, av1_opt_in_enabled};
use windows::{
    Graphics::Capture::GraphicsCaptureSession,
    Win32::Graphics::{Direct3D11::ID3D11Texture2D, Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM},
};

#[derive(Default, Debug)]
pub struct WindowsEncoderCapabilities {
    pub capture_supported: bool,
    pub detected_hardware: Vec<VideoCodec>,
    pub locally_usable_hardware: Vec<VideoCodec>,
    pub publishable_hardware: Vec<VideoCodec>,
    pub implementations: Vec<String>,
    pub failure: Option<String>,
}

pub fn probe_encoder_capabilities() -> WindowsEncoderCapabilities {
    let mut report = WindowsEncoderCapabilities::default();
    if let Err(error) = inventory(&mut report) {
        report.failure = Some(error.to_string());
    }
    report
}

pub fn probe_access_units() -> Result<Vec<EncodedAccessUnit>, WindowsVideoError> {
    probe_codec_access_units(VideoCodec::H264)
}

pub fn probe_codec_access_units(
    codec: VideoCodec,
) -> Result<Vec<EncodedAccessUnit>, WindowsVideoError> {
    let _runtime = Runtime::new()?;
    let preference = windows_encoder_preference();
    let nvenc_info = discover_nvidia_nvenc(preference);
    let nvenc_candidate = nvenc_info
        .as_ref()
        .is_some_and(|info| info.caps.publishable_codecs().contains(&codec));
    let mf_candidate = preference != WindowsEncoderPreference::Nvenc
        && !hardware_encoders_for(subtype(codec)?)?.is_empty();

    probe_for_codec(
        codec,
        preference,
        nvenc_info.as_ref().map(|info| &info.adapter),
        nvenc_candidate,
        mf_candidate,
    )
    .map(|(_, units)| units)
}

struct DiscoveredNvenc {
    adapter: HardwareAdapterInfo,
    caps: NvencCapabilities,
}

fn discover_nvidia_nvenc(preference: WindowsEncoderPreference) -> Option<DiscoveredNvenc> {
    if preference == WindowsEncoderPreference::MediaFoundation {
        tracing::info!("TUNGSTN_WINDOWS_ENCODER=mf; skipping NVIDIA NVENC capability probe");
        return None;
    }

    let adapters = match enumerate_hardware_adapters() {
        Ok(adapters) => adapters,
        Err(error) => {
            tracing::warn!(
                error = %error,
                "failed to enumerate DXGI hardware adapters for NVENC probe"
            );
            return None;
        }
    };
    let Some(adapter) = select_nvidia_adapter(&adapters, None) else {
        tracing::debug!(
            adapter_count = adapters.len(),
            "no hardware NVIDIA DXGI adapter (0x10DE) found; using Media Foundation probe"
        );
        return None;
    };

    let gpu = match Gpu::new_for_luid(adapter.luid) {
        Ok(gpu) => gpu,
        Err(error) => {
            tracing::warn!(
                luid = %adapter.luid.to_hex(),
                adapter = %adapter.description,
                error = %error,
                "failed to open D3D11 device on NVIDIA adapter for NVENC probe"
            );
            return None;
        }
    };

    match NvencD3D11Encoder::probe_capabilities(&gpu) {
        Ok((caps, (max_major, max_minor))) => {
            let publishable = caps.publishable_codecs();
            tracing::info!(
                luid = %adapter.luid.to_hex(),
                vendor_id = %format!("0x{:04x}", adapter.vendor_id),
                device_id = %format!("0x{:04x}", adapter.device_id),
                adapter = %adapter.description,
                driver_nvenc_api = %format!("{max_major}.{max_minor}"),
                supported_codecs = ?caps.supported_codecs,
                publishable_codecs = ?publishable,
                av1_opt_in = av1_opt_in_enabled(),
                async_encode_support = caps.async_encode_support,
                dyn_bitrate_change = caps.dyn_bitrate_change,
                "probed NVIDIA NVENC D3D11 capabilities"
            );
            Some(DiscoveredNvenc { adapter, caps })
        }
        Err(error) => {
            tracing::info!(
                luid = %adapter.luid.to_hex(),
                adapter = %adapter.description,
                error = %error,
                "NVIDIA NVENC unavailable during capability probe; Media Foundation remains eligible"
            );
            None
        }
    }
}

fn inventory(report: &mut WindowsEncoderCapabilities) -> Result<(), WindowsVideoError> {
    let _runtime = Runtime::new()?;
    report.capture_supported = GraphicsCaptureSession::IsSupported().unwrap_or(false);
    let preference = windows_encoder_preference();
    let nvenc_info = discover_nvidia_nvenc(preference);
    let mut failures = Vec::new();

    for codec in [VideoCodec::H264, VideoCodec::Av1] {
        let nvenc_candidate = nvenc_info
            .as_ref()
            .is_some_and(|info| info.caps.publishable_codecs().contains(&codec));
        let mf_candidate = preference != WindowsEncoderPreference::Nvenc
            && !hardware_encoders_for(subtype(codec)?)?.is_empty();

        if !nvenc_candidate && !mf_candidate {
            continue;
        }
        report.detected_hardware.push(codec);
        match probe_for_codec(
            codec,
            preference,
            nvenc_info.as_ref().map(|info| &info.adapter),
            nvenc_candidate,
            mf_candidate,
        ) {
            Ok((implementation, _)) => {
                report.implementations.push(implementation);
                report.locally_usable_hardware.push(codec);
                if report.capture_supported {
                    report.publishable_hardware.push(codec);
                }
            }
            Err(error) => failures.push(format!("{codec:?}: {error}")),
        }
    }

    if !failures.is_empty() {
        report.failure = Some(failures.join("; "));
    }
    Ok(())
}

fn probe_for_codec(
    codec: VideoCodec,
    preference: WindowsEncoderPreference,
    nvenc_adapter: Option<&HardwareAdapterInfo>,
    nvenc_candidate: bool,
    mf_candidate: bool,
) -> Result<(String, Vec<EncodedAccessUnit>), WindowsVideoError> {
    if codec == VideoCodec::Av1
        && preference == WindowsEncoderPreference::Nvenc
        && !av1_opt_in_enabled()
    {
        return Err(WindowsVideoError::EncoderUnavailable);
    }

    if nvenc_candidate && let Some(adapter) = nvenc_adapter {
        match probe_nvenc(codec, adapter.luid) {
            Ok(result) => {
                tracing::info!(
                    codec = ?codec,
                    implementation = %result.0,
                    luid = %adapter.luid.to_hex(),
                    adapter = %adapter.description,
                    "Windows NVENC 4-frame live probe succeeded"
                );
                return Ok(result);
            }
            Err(error) => {
                if mf_candidate && preference == WindowsEncoderPreference::Auto {
                    tracing::warn!(
                        codec = ?codec,
                        luid = %adapter.luid.to_hex(),
                        adapter = %adapter.description,
                        error = %error,
                        "Windows NVENC 4-frame live probe failed; falling back to Media Foundation"
                    );
                } else {
                    tracing::warn!(
                        codec = ?codec,
                        luid = %adapter.luid.to_hex(),
                        adapter = %adapter.description,
                        error = %error,
                        "Windows NVENC 4-frame live probe failed"
                    );
                    return Err(error);
                }
            }
        }
    }

    if mf_candidate {
        return probe_mf(codec);
    }

    Err(WindowsVideoError::EncoderUnavailable)
}

fn probe_nvenc(
    codec: VideoCodec,
    adapter_luid: AdapterLuid,
) -> Result<(String, Vec<EncodedAccessUnit>), WindowsVideoError> {
    let gpu = Gpu::new_for_luid(adapter_luid)?;
    let resolution =
        VideoResolution::new(640, 360).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let (sender, mut receiver) =
        encoded_frame_channel(3).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let output = Arc::new(EncoderOutput::new(sender));
    let mut encoder = Encoder::new_nvenc(
        &gpu,
        EncoderConfig {
            codec,
            resolution,
            bitrate_bps: 2_000_000,
            fps_millihertz: 60_000,
        },
        output,
    )?;
    let units = match run_four_frame_probe(&gpu, &mut encoder, &mut receiver, resolution, true) {
        Ok(units) => units,
        Err(error) => {
            if matches!(
                error,
                WindowsVideoError::DeviceLost | WindowsVideoError::Timeout
            ) {
                encoder.mark_poisoned();
            }
            return Err(error);
        }
    };
    Ok((encoder.implementation_id().to_owned(), units))
}

fn probe_mf(codec: VideoCodec) -> Result<(String, Vec<EncodedAccessUnit>), WindowsVideoError> {
    let gpu = Gpu::new()?;
    let resolution =
        VideoResolution::new(640, 360).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let (sender, mut receiver) =
        encoded_frame_channel(3).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let output = Arc::new(EncoderOutput::new(sender));
    let mut encoder = Encoder::new_mf(
        &gpu,
        EncoderConfig {
            codec,
            resolution,
            bitrate_bps: 2_000_000,
            fps_millihertz: 60_000,
        },
        output,
    )?;
    let units = run_four_frame_probe(&gpu, &mut encoder, &mut receiver, resolution, false)?;
    Ok((encoder.implementation_id().to_owned(), units))
}

struct ProbeContext<'a> {
    gpu: &'a Gpu,
    converter: Converter,
    receiver: &'a mut EncodedFrameReceiver,
    require_stable_epoch: bool,
    initial_epoch: Option<CodecConfigEpoch>,
}

impl ProbeContext<'_> {
    fn validate_unit(
        &mut self,
        unit: &EncodedAccessUnit,
        timestamp: u64,
        force_keyframe: bool,
    ) -> Result<(), WindowsVideoError> {
        let expected = if force_keyframe {
            EncodedFrameType::Key
        } else {
            EncodedFrameType::Delta
        };
        if unit.frame_type() != expected || unit.timestamp().as_micros() != timestamp {
            return Err(WindowsVideoError::EncoderUnavailable);
        }
        if let Some(first_epoch) = self.initial_epoch {
            if self.require_stable_epoch && unit.codec_config_epoch() != first_epoch {
                return Err(WindowsVideoError::EncoderUnavailable);
            }
        } else {
            self.initial_epoch = Some(unit.codec_config_epoch());
        }
        Ok(())
    }
}

fn upload_probe_bgra_texture(
    gpu: &Gpu,
    resolution: VideoResolution,
    index: usize,
) -> Result<ID3D11Texture2D, WindowsVideoError> {
    let width = resolution.width();
    let height = resolution.height();
    if width == 0 || height == 0 {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    let row_pitch = width
        .checked_mul(4)
        .ok_or(WindowsVideoError::InvalidConfiguration)?;
    let pixel_count = usize::try_from(
        width
            .checked_mul(height)
            .ok_or(WindowsVideoError::InvalidConfiguration)?,
    )
    .map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let total_bytes = usize::try_from(
        row_pitch
            .checked_mul(height)
            .ok_or(WindowsVideoError::InvalidConfiguration)?,
    )
    .map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let width_usize =
        usize::try_from(width).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let pixels = (0..pixel_count)
        .flat_map(|pixel| {
            [
                // Low-frequency chroma remains measurable after 4:2:0 filtering.
                ((pixel % width_usize) / 32 + index * 16) as u8,
                ((pixel / width_usize) / 2) as u8,
                180,
                255,
            ]
        })
        .collect::<Vec<_>>();
    if pixels.len() != total_bytes {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    let texture = gpu.texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)?;
    // SAFETY: `pixels` holds `row_pitch * height` tightly packed BGRA8 bytes covering every texel
    // of `texture` (`resolution`). `UpdateSubresource` copies the data before returning; both
    // NVENC (event query) and MF (`gpu.wait`) fence conversion completion before the probe frame
    // finishes.
    unsafe {
        gpu.context
            .UpdateSubresource(&texture, 0, None, pixels.as_ptr().cast(), row_pitch, 0);
    }
    Ok(texture)
}

fn probe_nvenc_frame(
    ctx: &mut ProbeContext<'_>,
    nvenc: &NvencD3D11Encoder,
    texture: &ID3D11Texture2D,
    timestamp: u64,
    force_keyframe: bool,
) -> Result<EncodedAccessUnit, WindowsVideoError> {
    let deadline = Instant::now() + Duration::from_secs(2);
    nvenc.poll()?;
    while !nvenc.can_admit() {
        nvenc.poll()?;
        if nvenc.can_admit() {
            break;
        }
        if Instant::now() >= deadline {
            nvenc.mark_poisoned();
            return Err(WindowsVideoError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(1));
    }

    let query = ctx.gpu.create_event_query()?;
    let slot_idx = nvenc
        .convert_sdr_into_free_slot(ctx.gpu, &ctx.converter, texture, Some(&query))?
        .ok_or(WindowsVideoError::EncoderUnavailable)?;
    if !nvenc.submit_slot(slot_idx, timestamp, force_keyframe)? {
        return Err(WindowsVideoError::EncoderUnavailable);
    }
    let mut query_done = ctx.gpu.poll_event_query(&query)?;

    // No extra input to unstick first-frame buffering. Also gates D3D11_QUERY_EVENT retirement
    // on the same zero-copy async conversion path used by live WGC capture.
    let mut received = None;
    loop {
        nvenc.poll()?;
        if !query_done {
            query_done = ctx.gpu.poll_event_query(&query)?;
        }
        if received.is_none()
            && let Ok(unit) = ctx.receiver.try_recv()
        {
            ctx.validate_unit(&unit, timestamp, force_keyframe)?;
            received = Some(unit);
        }
        if query_done && let Some(unit) = received.take() {
            return Ok(unit);
        }
        if Instant::now() >= deadline {
            nvenc.mark_poisoned();
            return Err(WindowsVideoError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn probe_mf_frame(
    ctx: &mut ProbeContext<'_>,
    encoder: &mut Encoder,
    texture: &ID3D11Texture2D,
    timestamp: u64,
    force_keyframe: bool,
) -> Result<EncodedAccessUnit, WindowsVideoError> {
    let converted = ctx.converter.convert(ctx.gpu, texture)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    while !encoder.encode(&converted, timestamp, force_keyframe)? {
        if Instant::now() >= deadline {
            encoder.mark_poisoned();
            return Err(WindowsVideoError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    // No extra input to unstick first-frame buffering. This is also the quiet-source gate.
    loop {
        encoder.poll()?;
        if let Ok(unit) = ctx.receiver.try_recv() {
            ctx.validate_unit(&unit, timestamp, force_keyframe)?;
            return Ok(unit);
        }
        if Instant::now() >= deadline {
            encoder.mark_poisoned();
            return Err(WindowsVideoError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// Unified sequential single-session 4-frame live probe:
/// 0: Key @ 2 Mbps / 60 fps
/// 1: Delta @ 2 Mbps / 60 fps
/// 2: `set_rate(1 Mbps, 30 fps)` + Key (unchanged `CodecConfigEpoch` on NVENC)
/// 3: `set_rate(2 Mbps, 59.94 fps)` + Delta (proves zero-IDR reconfigure & unchanged epoch)
fn run_four_frame_probe(
    gpu: &Gpu,
    encoder: &mut Encoder,
    receiver: &mut EncodedFrameReceiver,
    resolution: VideoResolution,
    require_stable_epoch: bool,
) -> Result<Vec<EncodedAccessUnit>, WindowsVideoError> {
    let converter = Converter::new(gpu, resolution, resolution)?;
    if let Some(nvenc) = encoder.as_nvenc() {
        nvenc.attach_converter_views(gpu, &converter)?;
    }
    let mut ctx = ProbeContext {
        gpu,
        converter,
        receiver,
        require_stable_epoch,
        initial_epoch: None,
    };
    let mut units = Vec::with_capacity(4);

    for index in 0..4 {
        if index == 2 {
            encoder.set_rate(1_000_000, 30_000)?;
        }
        if index == 3 {
            encoder.set_rate(2_000_000, 59_940)?;
        }
        let texture = upload_probe_bgra_texture(ctx.gpu, resolution, index)?;
        let timestamp = 1_000_000 + index as u64 * 33_333;
        let force_keyframe = index == 0 || index == 2;
        let unit = if let Some(nvenc) = encoder.as_nvenc() {
            probe_nvenc_frame(&mut ctx, nvenc, &texture, timestamp, force_keyframe)?
        } else {
            probe_mf_frame(&mut ctx, encoder, &texture, timestamp, force_keyframe)?
        };
        units.push(unit);
        encoder.complete()?;
    }
    encoder.complete()?;
    Ok(units)
}

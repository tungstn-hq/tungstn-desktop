//! Explicit synthetic rate-control qualification; excluded from normal worker builds.
#![allow(
    unsafe_code,
    reason = "bounded synthetic pixel upload to an owned D3D11 texture"
)]
use crate::{
    WindowsVideoError,
    encoder::{Encoder, WindowsEncoderPreference, windows_encoder_preference},
    gpu::{Converter, Gpu, enumerate_hardware_adapters, select_nvidia_adapter},
    runtime::Runtime,
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tungstn_media::{
    EncodedFrameType, VideoCodec, VideoResolution,
    codec::{EncoderConfig, EncoderOutput, EncoderSession},
    encoded_frame_channel,
};
use tungstn_nvenc::{NvencLibrary, av1_opt_in_enabled};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

#[derive(Debug, serde::Serialize)]
pub struct RatePeriod {
    target_bps: u64,
    fps_millihertz: u32,
    delivered: usize,
    elapsed_ms: u128,
    last_second_bps: u64,
    encode_p50_us: u128,
    encode_p95_us: u128,
    h264_last_qp: Option<i16>,
}

#[derive(Debug, serde::Serialize)]
pub struct RateReport {
    implementation: String,
    width: u32,
    height: u32,
    pattern_block_size: u32,
    periods: Vec<RatePeriod>,
}

fn open_gpu_and_encoder(
    codec: VideoCodec,
    resolution: VideoResolution,
    output: Arc<EncoderOutput<WindowsVideoError>>,
) -> Result<(Gpu, Encoder), WindowsVideoError> {
    let config = EncoderConfig {
        codec,
        resolution,
        bitrate_bps: 50_000_000,
        fps_millihertz: 60_000,
    };
    let preference = windows_encoder_preference();
    let nvenc_allowed = preference != WindowsEncoderPreference::MediaFoundation
        && (codec != VideoCodec::Av1 || av1_opt_in_enabled());

    if nvenc_allowed && NvencLibrary::load().is_ok() {
        let adapters = enumerate_hardware_adapters().unwrap_or_default();
        if let Some(nv_adapter) = select_nvidia_adapter(&adapters, None) {
            match Gpu::new_for_luid(nv_adapter.luid).and_then(|gpu| {
                Encoder::new_nvenc(&gpu, config, output.clone()).map(|enc| (gpu, enc))
            }) {
                Ok(pair) => return Ok(pair),
                Err(error) => {
                    if preference == WindowsEncoderPreference::Nvenc {
                        return Err(error);
                    }
                    tracing::warn!(
                        luid = %nv_adapter.luid.to_hex(),
                        adapter = %nv_adapter.description,
                        codec = ?codec,
                        error = %error,
                        "NVENC rate qualification open failed; falling back to Media Foundation"
                    );
                }
            }
        } else if preference == WindowsEncoderPreference::Nvenc {
            return Err(WindowsVideoError::EncoderUnavailable);
        }
    } else if preference == WindowsEncoderPreference::Nvenc {
        return Err(WindowsVideoError::EncoderUnavailable);
    }

    let gpu = Gpu::new()?;
    let encoder = Encoder::new_mf(&gpu, config, output)?;
    Ok((gpu, encoder))
}

pub fn probe_rate(
    codec: VideoCodec,
    resolution: VideoResolution,
    pixel_noise: bool,
    change_fps: bool,
) -> Result<RateReport, WindowsVideoError> {
    if !matches!(
        (resolution.width(), resolution.height()),
        (1920, 1080) | (2560, 1440) | (3840, 2160)
    ) {
        return Err(WindowsVideoError::InvalidConfiguration);
    }
    let _runtime = Runtime::new()?;
    let (sender, mut receiver) =
        encoded_frame_channel(3).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let (gpu, mut encoder) =
        open_gpu_and_encoder(codec, resolution, Arc::new(EncoderOutput::new(sender)))?;
    let converter = Converter::new(&gpu, resolution, resolution)?;
    // Three immutable, deterministic patterns put sustained pressure on the encoder.
    // These are synthetic sources; admitted NV12 samples use the production three-slot budget.
    let mut sources = Vec::new();
    let mut random = 0x3141_5926_u32;
    let block = if pixel_noise {
        1
    } else {
        8 * (resolution.width() / 1920).max(1)
    };
    for _ in 0..3 {
        let noise: Vec<_> = (0..resolution.width() * resolution.height() / (block * block))
            .map(|_| {
                random ^= random << 13;
                random ^= random >> 17;
                random ^= random << 5;
                if pixel_noise {
                    [random as u8, (random >> 8) as u8, (random >> 16) as u8, 255]
                } else {
                    [
                        64 + (random as u8 >> 1),
                        64 + ((random >> 8) as u8 >> 1),
                        64 + ((random >> 16) as u8 >> 1),
                        255,
                    ]
                }
            })
            .collect();
        let pixels: Vec<u8> = (0..resolution.width() * resolution.height())
            .flat_map(|pixel| {
                noise[((pixel / resolution.width() / block) * (resolution.width() / block)
                    + (pixel % resolution.width() / block)) as usize]
            })
            .collect();
        let source = gpu.texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)?;
        // SAFETY: complete tightly packed BGRA allocation, copied synchronously before drop.
        unsafe {
            gpu.context.UpdateSubresource(
                &source,
                0,
                None,
                pixels.as_ptr().cast(),
                resolution.width() * 4,
                0,
            );
        }
        sources.push(source);
    }
    let mut report = RateReport {
        implementation: encoder.implementation_id().to_owned(),
        width: resolution.width(),
        height: resolution.height(),
        pattern_block_size: block,
        periods: Vec::new(),
    };
    let start = Instant::now();
    let mut phase_time_us = 0;
    let mut h264 = cros_codecs::codec::h264::parser::Parser::default();
    for (phase, bitrate) in [50_000_000, 25_000_000, 50_000_000].into_iter().enumerate() {
        let fps_millihertz = if change_fps {
            [60_000, 30_000, 59_940][phase]
        } else {
            60_000
        };
        encoder.set_rate(bitrate, fps_millihertz)?;
        let phase_start = Instant::now();
        let mut bytes = Vec::new();
        let mut timings = Vec::new();
        let mut last_qp = None;
        for index in 0..120 {
            let frame = phase * 120 + index;
            let elapsed = Duration::from_micros(
                phase_time_us + index as u64 * 1_000_000_000 / u64::from(fps_millihertz),
            );
            if let Some(delay) = (start + elapsed).checked_duration_since(Instant::now()) {
                std::thread::sleep(delay);
            }
            let begin = Instant::now();
            let texture = converter.convert(&gpu, &sources[frame % sources.len()])?;
            let timestamp = 1_000_000 + elapsed.as_micros() as u64;
            let deadline = begin + Duration::from_secs(2);
            while !encoder.encode(&texture, timestamp, index == 0)? {
                if Instant::now() > deadline {
                    encoder.mark_poisoned();
                    return Err(WindowsVideoError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            loop {
                encoder.poll()?;
                if let Ok(unit) = receiver.try_recv() {
                    if unit.timestamp().as_micros() != timestamp
                        || (index == 0 && unit.frame_type() != EncodedFrameType::Key)
                    {
                        return Err(WindowsVideoError::EncoderUnavailable);
                    }
                    bytes.push(unit.payload().len() as u64);
                    timings.push(begin.elapsed().as_micros());
                    if codec == VideoCodec::H264 {
                        last_qp = h264_qp(&mut h264, unit.payload())?;
                    }
                    break;
                }
                if Instant::now() > deadline {
                    encoder.mark_poisoned();
                    return Err(WindowsVideoError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        encoder.complete()?;
        phase_time_us += 120 * 1_000_000_000 / u64::from(fps_millihertz);
        timings.sort_unstable();
        let count = fps_millihertz.div_ceil(1000) as usize;
        report.periods.push(RatePeriod {
            target_bps: bitrate,
            fps_millihertz,
            delivered: bytes.len(),
            elapsed_ms: phase_start.elapsed().as_millis(),
            last_second_bps: bytes[120 - count..].iter().sum::<u64>()
                * 8
                * u64::from(fps_millihertz)
                / (count as u64 * 1000),
            encode_p50_us: timings[60],
            encode_p95_us: timings[114],
            h264_last_qp: last_qp,
        });
    }
    Ok(report)
}

fn h264_qp(
    parser: &mut cros_codecs::codec::h264::parser::Parser,
    bytes: &[u8],
) -> Result<Option<i16>, WindowsVideoError> {
    use cros_codecs::codec::h264::parser::{Nalu, NaluType};
    let mut cursor = std::io::Cursor::new(bytes);
    let mut qp = None;
    while let Ok(nalu) = Nalu::next(&mut cursor) {
        match nalu.header.type_ {
            NaluType::Sps => {
                let sps = parser
                    .parse_sps(&nalu)
                    .map_err(WindowsVideoError::Platform)?;
                if !sps.vui_parameters.timing_info_present_flag
                    || u64::from(sps.vui_parameters.time_scale)
                        != u64::from(sps.vui_parameters.num_units_in_tick) * 120
                {
                    return Err(WindowsVideoError::Platform(
                        "H264 bitstream cadence disagrees with requested 60 FPS".into(),
                    ));
                }
            }
            NaluType::Pps => {
                parser
                    .parse_pps(&nalu)
                    .map_err(WindowsVideoError::Platform)?;
            }
            NaluType::Slice | NaluType::SliceIdr => {
                let slice = parser
                    .parse_slice_header(nalu)
                    .map_err(WindowsVideoError::Platform)?;
                let pps = parser
                    .get_pps(slice.header.pic_parameter_set_id)
                    .ok_or(WindowsVideoError::InvalidConfiguration)?;
                qp = Some(
                    26 + i16::from(pps.pic_init_qp_minus26)
                        + i16::from(slice.header.slice_qp_delta),
                );
            }
            _ => {}
        }
    }
    Ok(qp)
}

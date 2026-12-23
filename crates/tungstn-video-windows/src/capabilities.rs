//! Permission-free capability probe: synthetic pixels exercise the actual hardware
//! conversion/encoder, including quiet first output and a subsequent delta frame.
#![allow(
    unsafe_code,
    reason = "audited upload of bounded synthetic probe pixels to D3D11"
)]
use crate::{
    WindowsVideoError,
    encoder::{Encoder, hardware_encoders_for, subtype},
    gpu::{Converter, Gpu},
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
use windows::{
    Graphics::Capture::GraphicsCaptureSession,
    Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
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
pub fn probe_access_units() -> Result<Vec<tungstn_media::EncodedAccessUnit>, WindowsVideoError> {
    probe_codec_access_units(VideoCodec::H264)
}
pub fn probe_codec_access_units(
    codec: VideoCodec,
) -> Result<Vec<tungstn_media::EncodedAccessUnit>, WindowsVideoError> {
    probe(codec).map(|(_, units)| units)
}
fn inventory(report: &mut WindowsEncoderCapabilities) -> Result<(), WindowsVideoError> {
    let _runtime = Runtime::new()?;
    report.capture_supported = GraphicsCaptureSession::IsSupported().unwrap_or(false);
    let mut failures = Vec::new();
    for codec in [VideoCodec::H264, VideoCodec::Av1] {
        if hardware_encoders_for(subtype(codec)?)?.is_empty() {
            continue;
        }
        report.detected_hardware.push(codec);
        match probe(codec) {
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
fn probe(
    codec: VideoCodec,
) -> Result<(String, Vec<tungstn_media::EncodedAccessUnit>), WindowsVideoError> {
    let _runtime = Runtime::new()?;
    let gpu = Gpu::new()?;
    let resolution =
        VideoResolution::new(640, 360).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let (sender, mut receiver) =
        encoded_frame_channel(3).map_err(|_| WindowsVideoError::InvalidConfiguration)?;
    let output = Arc::new(EncoderOutput::new(sender));
    let mut encoder = Encoder::new(
        &gpu,
        EncoderConfig {
            codec,
            resolution,
            bitrate_bps: 2_000_000,
            fps_millihertz: 60_000,
        },
        output,
    )?;
    let converter = Converter::new(&gpu, resolution, resolution)?;
    let mut units = Vec::new();
    for index in 0..4 {
        if index == 2 {
            encoder.set_rate(1_000_000, 30_000)?;
        }
        if index == 3 {
            encoder.set_rate(2_000_000, 59_940)?;
        }
        let pixels = (0..640 * 360)
            .flat_map(|pixel| {
                [
                    // Low-frequency chroma remains measurable after 4:2:0 filtering.
                    ((pixel % 640) / 32 + index * 16) as u8,
                    ((pixel / 640) / 2) as u8,
                    180,
                    255,
                ]
            })
            .collect::<Vec<_>>();
        let texture = gpu.texture(resolution, DXGI_FORMAT_B8G8R8A8_UNORM)?;
        // SAFETY: immutable tightly packed BGRA data covers every texel. UpdateSubresource
        // copies the data before returning; conversion explicitly waits for GPU completion.
        unsafe {
            gpu.context
                .UpdateSubresource(&texture, 0, None, pixels.as_ptr().cast(), 640 * 4, 0);
        }
        let converted = converter.convert(&gpu, &texture)?;
        let timestamp = 1_000_000 + index as u64 * 33_333;
        let deadline = Instant::now() + Duration::from_secs(2);
        while !encoder.encode(&converted, timestamp, index == 0 || index == 2)? {
            if Instant::now() >= deadline {
                return Err(WindowsVideoError::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        // No extra input to unstick first-frame buffering. This is also the quiet-source gate.
        loop {
            encoder.poll()?;
            if let Ok(unit) = receiver.try_recv() {
                let expected = if index == 0 || index == 2 {
                    EncodedFrameType::Key
                } else {
                    EncodedFrameType::Delta
                };
                if unit.frame_type() != expected || unit.timestamp().as_micros() != timestamp {
                    return Err(WindowsVideoError::EncoderUnavailable);
                }
                units.push(unit);
                break;
            }
            if Instant::now() >= deadline {
                return Err(WindowsVideoError::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        encoder.complete()?;
    }
    encoder.complete()?;
    Ok((encoder.implementation_id().to_owned(), units))
}

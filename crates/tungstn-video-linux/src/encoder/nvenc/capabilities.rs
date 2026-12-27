//! Linux NVIDIA NVENC capability discovery and sequential 4-frame live hardware probe.
//!
//! Runs completely without Vulkan (using CUDA primary context + 1 pinned host buffer + 1 pitched
//! NV12 surface) so startup probing stays fast (< 25 ms on NVIDIA hosts, < 1 ms on non-NVIDIA
//! hosts where `dlopen("libnvidia-encode.so.1")` returns `LibraryNotFound`).
//!
//! Never holds more than one live NVENC session at a time so consumer GPUs with concurrent
//! session limits are probed sequentially without self-exhaustion.

use std::time::Duration;

use tungstn_media::{EncodedAccessUnit, EncodedFrameType, VideoCodec, VideoResolution};
use tungstn_nvenc::{
    NvencBufferFormat, NvencDeviceHandle, NvencLibrary, NvencSession, NvencSessionConfig,
};

use super::cuda::{CudaContext, CudaDeviceInfo, CudaLibrary, fill_synthetic_nv12_pattern};

const PROBE_WIDTH: u32 = 640;
const PROBE_HEIGHT: u32 = 360;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// Non-fatal diagnostic recorded while probing Linux NVENC availability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinuxNvencProbeIssue {
    pub device: String,
    pub codec: Option<VideoCodec>,
    pub detail: String,
}

/// Verified hardware capabilities for one NVIDIA CUDA/NVENC device on Linux.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinuxNvencDeviceCapabilities {
    cuda_ordinal: i32,
    name: String,
    uuid: [u8; 16],
    pci_bus_id: Option<String>,
    cuda_driver_version: i32,
    async_encode_support: bool,
    dyn_bitrate_change: bool,
    cbr_supported: bool,
    min_width: u32,
    max_width: u32,
    min_height: u32,
    max_height: u32,
    detected_codecs: Vec<VideoCodec>,
    publishable_codecs: Vec<VideoCodec>,
}

impl LinuxNvencDeviceCapabilities {
    /// CUDA device ordinal (`0..device_count`).
    pub const fn cuda_ordinal(&self) -> i32 {
        self.cuda_ordinal
    }

    /// Human-readable NVIDIA GPU name reported by `cuDeviceGetName`.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// 16-byte GPU UUID matching `VkPhysicalDeviceIDProperties::deviceUUID`.
    pub const fn uuid(&self) -> [u8; 16] {
        self.uuid
    }

    /// Optional PCI bus ID (`domain:bus:device.func`) reported by `cuDeviceGetPCIBusId`.
    pub fn pci_bus_id(&self) -> Option<&str> {
        self.pci_bus_id.as_deref()
    }

    /// CUDA driver version integer reported by `cuDriverGetVersion` (e.g. `13000` for CUDA 13.0).
    pub const fn cuda_driver_version(&self) -> i32 {
        self.cuda_driver_version
    }

    /// Whether the NVIDIA driver supports asynchronous OS completion events on Linux (expected `false`).
    pub const fn async_encode_support(&self) -> bool {
        self.async_encode_support
    }

    /// Whether dynamic bitrate reconfiguration without encoder reset is supported.
    pub const fn dyn_bitrate_change(&self) -> bool {
        self.dyn_bitrate_change
    }

    /// Whether strict CBR rate control (`NV_ENC_PARAMS_RC_CBR`) is supported.
    pub const fn cbr_supported(&self) -> bool {
        self.cbr_supported
    }

    /// Minimum supported encoded width in pixels.
    pub const fn min_width(&self) -> u32 {
        self.min_width
    }

    /// Maximum supported encoded width in pixels.
    pub const fn max_width(&self) -> u32 {
        self.max_width
    }

    /// Minimum supported encoded height in pixels.
    pub const fn min_height(&self) -> u32 {
        self.min_height
    }

    /// Maximum supported encoded height in pixels.
    pub const fn max_height(&self) -> u32 {
        self.max_height
    }

    /// All Tungstn codecs reported as hardware-supported by the NVENC driver on this GPU.
    pub fn detected_codecs(&self) -> &[VideoCodec] {
        &self.detected_codecs
    }

    /// Codecs verified end-to-end by the sequential 4-frame live probe (respecting `TUNGSTN_NVENC_AV1=1`).
    pub fn publishable_codecs(&self) -> &[VideoCodec] {
        &self.publishable_codecs
    }

    /// Returns `true` if `codec` was detected in hardware on this device.
    pub fn supports_codec(&self, codec: VideoCodec) -> bool {
        self.detected_codecs.contains(&codec)
    }

    /// Returns `true` if `codec` passed the live 4-frame publication probe on this device.
    pub fn can_publish_codec(&self, codec: VideoCodec) -> bool {
        self.publishable_codecs.contains(&codec)
    }
}

/// Complete Linux NVENC capability probe report across all visible CUDA GPUs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinuxNvencProbeReport {
    driver_api_version: Option<(u32, u32)>,
    devices: Vec<LinuxNvencDeviceCapabilities>,
    issues: Vec<LinuxNvencProbeIssue>,
}

impl LinuxNvencProbeReport {
    /// Maximum NVENC API `(major, minor)` supported by `libnvidia-encode.so.1` (e.g. `(13, 0)` on Driver 590).
    pub const fn driver_api_version(&self) -> Option<(u32, u32)> {
        self.driver_api_version
    }

    /// All NVIDIA CUDA devices probed.
    pub fn devices(&self) -> &[LinuxNvencDeviceCapabilities] {
        &self.devices
    }

    /// Non-fatal diagnostics captured during probing.
    pub fn issues(&self) -> &[LinuxNvencProbeIssue] {
        &self.issues
    }

    /// Returns `true` if any probed GPU reported hardware support for `codec`.
    pub fn supports_codec(&self, codec: VideoCodec) -> bool {
        self.devices
            .iter()
            .any(|device| device.supports_codec(codec))
    }

    /// Returns `true` if any probed GPU passed the 4-frame live probe for `codec`.
    pub fn can_publish_codec(&self, codec: VideoCodec) -> bool {
        self.devices
            .iter()
            .any(|device| device.can_publish_codec(codec))
    }

    /// Select the preferred NVIDIA GPU for encoding `codec`.
    pub fn preferred_device_for(&self, codec: VideoCodec) -> Option<&LinuxNvencDeviceCapabilities> {
        self.devices
            .iter()
            .find(|device| device.can_publish_codec(codec))
    }
}

/// Returns `true` when experimental NVENC AV1 encoding is explicitly opted in (`TUNGSTN_NVENC_AV1=1`).
pub fn nvenc_av1_opt_in_enabled() -> bool {
    tungstn_nvenc::av1_opt_in_enabled()
}

/// Probe Linux NVIDIA NVENC availability and run the sequential 4-frame live probe per eligible codec.
///
/// On non-NVIDIA hosts this fails immediately at `dlopen("libnvidia-encode.so.1")` in < 1 ms and
/// returns an empty report so VA-API continues without regression.
pub fn probe_linux_nvenc_capabilities() -> LinuxNvencProbeReport {
    let lib = match NvencLibrary::load() {
        Ok(lib) => lib,
        Err(error) => {
            tracing::debug!(%error, "Linux NVENC runtime library unavailable");
            return LinuxNvencProbeReport {
                driver_api_version: None,
                devices: Vec::new(),
                issues: vec![LinuxNvencProbeIssue {
                    device: "libnvidia-encode.so.1".to_owned(),
                    codec: None,
                    detail: error.to_string(),
                }],
            };
        }
    };
    let driver_api_version = Some(lib.driver_max_api_version());

    let cuda = match CudaLibrary::load() {
        Ok(cuda) => cuda,
        Err(error) => {
            tracing::debug!(%error, "libcuda.so.1 unavailable for Linux NVENC probe");
            return LinuxNvencProbeReport {
                driver_api_version,
                devices: Vec::new(),
                issues: vec![LinuxNvencProbeIssue {
                    device: "libcuda.so.1".to_owned(),
                    codec: None,
                    detail: error.to_string(),
                }],
            };
        }
    };

    let cuda_devices = match cuda.enumerate_devices() {
        Ok(devices) => devices,
        Err(error) => {
            return LinuxNvencProbeReport {
                driver_api_version,
                devices: Vec::new(),
                issues: vec![LinuxNvencProbeIssue {
                    device: "cuda".to_owned(),
                    codec: None,
                    detail: error.to_string(),
                }],
            };
        }
    };

    let mut report = LinuxNvencProbeReport {
        driver_api_version,
        devices: Vec::with_capacity(cuda_devices.len()),
        issues: Vec::new(),
    };

    for info in cuda_devices {
        probe_single_cuda_device(lib, &cuda, info, &mut report);
    }

    report
}

fn probe_single_cuda_device(
    lib: &'static NvencLibrary,
    cuda: &CudaLibrary,
    info: CudaDeviceInfo,
    report: &mut LinuxNvencProbeReport,
) {
    let ctx = match cuda.retain_primary_context(info.ordinal) {
        Ok(ctx) => ctx,
        Err(error) => {
            report.issues.push(LinuxNvencProbeIssue {
                device: info.name,
                codec: None,
                detail: format!("could not retain CUDA primary context: {error}"),
            });
            return;
        }
    };

    let caps = {
        let _guard = match ctx.push_current() {
            Ok(guard) => guard,
            Err(error) => {
                report.issues.push(LinuxNvencProbeIssue {
                    device: info.name,
                    codec: None,
                    detail: format!("could not push CUDA context: {error}"),
                });
                return;
            }
        };
        match NvencSession::probe_capabilities(lib, NvencDeviceHandle::Cuda(ctx.raw_ptr())) {
            Ok(caps) => caps,
            Err(error) => {
                report.issues.push(LinuxNvencProbeIssue {
                    device: info.name,
                    codec: None,
                    detail: format!("NVENC capability query failed: {error}"),
                });
                return;
            }
        }
    };

    // Candidate codecs already respect `TUNGSTN_NVENC_AV1=1` (H.264 default-on; AV1 opt-in).
    let candidates = caps.publishable_codecs();
    let mut publishable_codecs = Vec::with_capacity(candidates.len());

    // Sequentially probe each candidate codec one session at a time (never 2 concurrent sessions).
    for codec in candidates {
        match run_four_frame_live_probe(lib, &ctx, codec) {
            Ok(()) => {
                tracing::info!(
                    device = %info.name,
                    ordinal = info.ordinal,
                    ?codec,
                    "Linux NVENC 4-frame live probe succeeded"
                );
                publishable_codecs.push(codec);
            }
            Err(detail) => {
                tracing::warn!(
                    device = %info.name,
                    ordinal = info.ordinal,
                    ?codec,
                    %detail,
                    "Linux NVENC 4-frame live probe rejected codec"
                );
                report.issues.push(LinuxNvencProbeIssue {
                    device: info.name.clone(),
                    codec: Some(codec),
                    detail,
                });
            }
        }
    }

    report.devices.push(LinuxNvencDeviceCapabilities {
        cuda_ordinal: info.ordinal,
        name: info.name,
        uuid: info.uuid,
        pci_bus_id: info.pci_bus_id,
        cuda_driver_version: info.driver_version,
        async_encode_support: caps.async_encode_support,
        dyn_bitrate_change: caps.dyn_bitrate_change,
        cbr_supported: caps.cbr_supported,
        min_width: caps.min_width,
        max_width: caps.max_width,
        min_height: caps.min_height,
        max_height: caps.max_height,
        detected_codecs: caps.supported_codecs,
        publishable_codecs,
    });
}

/// Unified sequential single-session 4-frame live NVENC probe at 640x360 NV12:
/// 1. Frame 0: Key @ 2 Mbps / 60 fps -> immediate 1-in/1-out, PTS 0, `42e0xx` or AV1 OBU.
/// 2. Frame 1: Delta @ 2 Mbps / 60 fps -> immediate 1-in/1-out, PTS 16_667, non-IDR.
/// 3. `reconfigure_rate(1_000_000, 30_000)` + Frame 2: Key -> valid IDR, unchanged epoch.
/// 4. `reconfigure_rate(2_000_000, 59_940)` + Frame 3: Delta -> MUST be Delta, unchanged epoch.
fn run_four_frame_live_probe(
    lib: &'static NvencLibrary,
    ctx: &CudaContext,
    codec: VideoCodec,
) -> Result<(), String> {
    let resolution = VideoResolution::new(PROBE_WIDTH, PROBE_HEIGHT)
        .map_err(|error| format!("invalid probe resolution: {error}"))?;
    let stream = ctx
        .create_non_blocking_stream()
        .map_err(|error| format!("could not create probe CUDA stream: {error}"))?;
    let device_nv12 = ctx
        .allocate_pitched_nv12(PROBE_WIDTH, PROBE_HEIGHT)
        .map_err(|error| format!("could not allocate probe NV12 VRAM buffer: {error}"))?;
    let host_pitch = PROBE_WIDTH as usize;
    let host_rows = (PROBE_HEIGHT as usize) * 3 / 2;
    let mut pinned_host = ctx
        .allocate_pinned_host(host_pitch * host_rows)
        .map_err(|error| format!("could not allocate probe pinned host buffer: {error}"))?;

    let _guard = ctx
        .push_current()
        .map_err(|error| format!("could not push CUDA context: {error}"))?;
    let config = NvencSessionConfig {
        codec,
        resolution,
        initial_bitrate_bps: 2_000_000,
        initial_fps_millihertz: 60_000,
        enable_async_events: false,
        buffer_format: NvencBufferFormat::Nv12,
    };
    let mut session = NvencSession::open(lib, NvencDeviceHandle::Cuda(ctx.raw_ptr()), config)
        .map_err(|error| format!("NvencSession::open failed: {error}"))?;
    session
        .set_iocuda_streams(stream.raw_ptr(), stream.raw_ptr())
        .map_err(|error| format!("nvEncSetIOCudaStreams failed: {error}"))?;

    let resource = session
        .register_cuda_nv12(
            device_nv12.device_ptr(),
            PROBE_WIDTH,
            PROBE_HEIGHT,
            device_nv12.pitch(),
        )
        .map_err(|error| format!("register_cuda_nv12 failed: {error}"))?;

    let probe_result = (|| -> Result<(), String> {
        let mut encode_one = |session: &mut NvencSession,
                              frame_idx: u32,
                              pts_us: u64,
                              force_keyframe: bool,
                              slot_idx: usize|
         -> Result<EncodedAccessUnit, String> {
            fill_synthetic_nv12_pattern(
                pinned_host.as_mut_slice(),
                PROBE_WIDTH,
                PROBE_HEIGHT,
                host_pitch,
                frame_idx,
            );
            stream
                .copy_host_to_device_2d_async(
                    ctx,
                    &pinned_host,
                    host_pitch,
                    device_nv12.device_ptr(),
                    device_nv12.pitch() as usize,
                    PROBE_WIDTH as usize,
                    host_rows,
                )
                .map_err(|error| format!("frame {frame_idx} upload failed: {error}"))?;
            let token = session
                .submit_frame(resource, pts_us, force_keyframe, slot_idx)
                .map_err(|error| format!("frame {frame_idx} submit_frame failed: {error}"))?;
            session
                .wait_and_lock(token, PROBE_TIMEOUT)
                .map_err(|error| format!("frame {frame_idx} wait_and_lock failed: {error}"))
        };

        // Frame 0: Key @ 2 Mbps / 60 fps.
        let au0 = encode_one(&mut session, 0, 0, true, 0)?;
        verify_probe_access_unit(&au0, codec, EncodedFrameType::Key, 0)?;
        let epoch0 = au0.codec_config_epoch();

        // Frame 1: Delta @ 2 Mbps / 60 fps.
        let au1 = encode_one(&mut session, 1, 16_667, false, 1)?;
        verify_probe_access_unit(&au1, codec, EncodedFrameType::Delta, 16_667)?;
        if au1.codec_config_epoch() != epoch0 {
            return Err(format!(
                "frame 1 unexpectedly changed codec config epoch from {:?} to {:?}",
                epoch0,
                au1.codec_config_epoch()
            ));
        }

        // Dynamic rate change #1 + Frame 2: Key.
        session
            .reconfigure_rate(1_000_000, 30_000)
            .map_err(|error| format!("reconfigure_rate(1M/30fps) failed: {error}"))?;
        let au2 = encode_one(&mut session, 2, 50_000, true, 2)?;
        verify_probe_access_unit(&au2, codec, EncodedFrameType::Key, 50_000)?;
        if au2.codec_config_epoch() != epoch0 {
            return Err(format!(
                "frame 2 changed codec config epoch across rate reconfigure ({:?} -> {:?})",
                epoch0,
                au2.codec_config_epoch()
            ));
        }

        // Dynamic rate change #2 + Frame 3: MUST be Delta (proves zero-IDR reconfigure!).
        session
            .reconfigure_rate(2_000_000, 59_940)
            .map_err(|error| format!("reconfigure_rate(2M/59.94fps) failed: {error}"))?;
        let au3 = encode_one(&mut session, 3, 66_683, false, 3)?;
        verify_probe_access_unit(&au3, codec, EncodedFrameType::Delta, 66_683)?;
        if au3.codec_config_epoch() != epoch0 {
            return Err(format!(
                "frame 3 changed codec config epoch across zero-IDR reconfigure ({:?} -> {:?})",
                epoch0,
                au3.codec_config_epoch()
            ));
        }

        Ok(())
    })();

    let _ = stream.synchronize(ctx);
    let _ = session.unregister_resource(resource);
    drop(session);
    probe_result
}

fn verify_probe_access_unit(
    au: &EncodedAccessUnit,
    expected_codec: VideoCodec,
    expected_type: EncodedFrameType,
    expected_pts_us: u64,
) -> Result<(), String> {
    if au.codec() != expected_codec {
        return Err(format!(
            "probe codec mismatch: expected {expected_codec:?}, got {:?}",
            au.codec()
        ));
    }
    if au.frame_type() != expected_type {
        return Err(format!(
            "probe frame type mismatch at pts={expected_pts_us}: expected {expected_type:?}, got {:?}",
            au.frame_type()
        ));
    }
    if au.timestamp().as_micros() != expected_pts_us {
        return Err(format!(
            "probe timestamp mismatch: expected {expected_pts_us} us, got {} us",
            au.timestamp().as_micros()
        ));
    }
    if au.payload().is_empty() {
        return Err(format!("probe frame at pts={expected_pts_us} was empty"));
    }
    if expected_codec == VideoCodec::H264 {
        verify_h264_probe_bitstream(au.payload(), expected_type == EncodedFrameType::Key)?;
    }
    Ok(())
}

/// Verify Annex-B H.264 probe output satisfies Tungstn's WebRTC Constrained Baseline (`42e0xx`)
/// and zero-filler-NAL contract.
pub(crate) fn verify_h264_probe_bitstream(bytes: &[u8], expect_key: bool) -> Result<(), String> {
    let nals = split_annex_b_nals(bytes);
    if nals.is_empty() {
        return Err("H.264 access unit has no Annex-B NAL units".to_owned());
    }
    let mut saw_sps = false;
    let mut saw_pps = false;
    let mut saw_idr = false;
    let mut saw_non_idr = false;

    for nal in nals {
        let Some(&header) = nal.first() else {
            return Err("empty H.264 NAL unit".to_owned());
        };
        let nal_type = header & 0x1F;
        match nal_type {
            7 => {
                if nal.len() < 4 {
                    return Err("truncated H.264 SPS NAL unit".to_owned());
                }
                if nal[1] != 0x42 || (nal[2] & 0xE0) != 0xE0 {
                    return Err(format!(
                        "H.264 SPS is not Constrained Baseline 42e0xx (got {:02x} {:02x} {:02x})",
                        nal[1], nal[2], nal[3]
                    ));
                }
                saw_sps = true;
            }
            8 => saw_pps = true,
            5 => saw_idr = true,
            1 => saw_non_idr = true,
            12 => {
                return Err("H.264 access unit contains unstripped filler NAL type 12".to_owned());
            }
            _ => {}
        }
    }

    if expect_key {
        if !(saw_sps && saw_pps && saw_idr) {
            return Err(format!(
                "H.264 keyframe is not self-contained (sps={saw_sps}, pps={saw_pps}, idr={saw_idr})"
            ));
        }
    } else if saw_idr || !saw_non_idr {
        return Err(format!(
            "H.264 delta frame violation (idr={saw_idr}, non_idr={saw_non_idr})"
        ));
    }
    Ok(())
}

fn split_annex_b_nals(bytes: &[u8]) -> Vec<&[u8]> {
    let mut nals = Vec::new();
    let mut i = 0;
    let mut current_start: Option<usize> = None;
    while i < bytes.len() {
        let sc_len = if i + 4 <= bytes.len() && bytes[i..i + 4] == [0, 0, 0, 1] {
            Some(4)
        } else if i + 3 <= bytes.len() && bytes[i..i + 3] == [0, 0, 1] {
            Some(3)
        } else {
            None
        };
        if let Some(len) = sc_len {
            if let Some(start) = current_start {
                let mut end = i;
                while end > start && bytes[end - 1] == 0 {
                    end -= 1;
                }
                if end > start {
                    nals.push(&bytes[start..end]);
                }
            }
            i += len;
            current_start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(start) = current_start
        && start < bytes.len()
    {
        nals.push(&bytes[start..]);
    }
    nals
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h264_probe_bitstream_verifier_accepts_42e0_key_and_delta_and_rejects_filler() {
        let valid_key = [
            0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, // SPS 42e01f
            0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS
            0, 0, 0, 1, 0x65, 0x88, 0x84, // IDR
        ];
        assert!(verify_h264_probe_bitstream(&valid_key, true).is_ok());
        assert!(verify_h264_probe_bitstream(&valid_key, false).is_err());

        let valid_delta = [0, 0, 0, 1, 0x41, 0x9a, 0x22];
        assert!(verify_h264_probe_bitstream(&valid_delta, false).is_ok());

        let bad_sps = [
            0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f, // un-normalized 42001f
            0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, // PPS
            0, 0, 0, 1, 0x65, 0x88, 0x84, // IDR
        ];
        assert!(verify_h264_probe_bitstream(&bad_sps, true).is_err());

        let with_filler = [
            0, 0, 0, 1, 0x41, 0x9a, 0x22, // delta
            0, 0, 0, 1, 0x0c, 0xff, 0x80, // filler
        ];
        assert!(verify_h264_probe_bitstream(&with_filler, false).is_err());
    }
}

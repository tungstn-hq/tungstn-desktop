//! Live RTX 3060 + AMD Renoir hybrid hardware qualification suite for Linux native NVENC.
//!
//! All tests are `#[ignore]` so GPU-less CI stays deterministic. Run on an NVIDIA host via:
//! ```text
//! cargo test --release -p tungstn-video-linux --test nvenc_qualification -- --ignored --nocapture --test-threads=1
//! ```

#![cfg(target_os = "linux")]

use std::{
    fs::{self, File, OpenOptions},
    io::Cursor,
    path::{Path, PathBuf},
    time::Instant,
};

use cros_codecs::codec::h264::parser::{Nalu, NaluType, Parser};
use tungstn_media::{EncodedFrameType, VideoCodec, VideoResolution};
use tungstn_video_linux::{
    DmaBufFrame, DmaBufObject, DmaBufPlane, LinuxNvencEncoderConfig, LinuxNvencEncoderSession,
    LinuxNvencInputPath, RawPixelFormat, probe_dma_buf_modifiers, probe_linux_nvenc_capabilities,
    probe_vaapi_encoder_capabilities,
};

fn count_open_fds() -> usize {
    fs::read_dir("/proc/self/fd")
        .expect("/proc/self/fd must be readable on Linux")
        .count()
}

fn snapshot_open_fds() -> std::collections::BTreeMap<i32, String> {
    let mut map = std::collections::BTreeMap::new();
    for entry in fs::read_dir("/proc/self/fd")
        .expect("/proc/self/fd must be readable on Linux")
        .flatten()
    {
        if let Ok(fd) = entry.file_name().to_string_lossy().parse::<i32>() {
            let target = fs::read_link(entry.path())
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "<unreadable>".to_owned());
            map.insert(fd, target);
        }
    }
    map
}

fn read_thread_cpu_ns() -> u64 {
    if let Ok(schedstat) = fs::read_to_string("/proc/thread-self/schedstat")
        && let Some(first) = schedstat.split_whitespace().next()
        && let Ok(ns) = first.parse::<u64>()
    {
        return ns;
    }
    if let Ok(stat) = fs::read_to_string("/proc/thread-self/stat")
        && let Some(after_comm) = stat.rsplit_once(')').map(|(_, rest)| rest)
    {
        let mut fields = after_comm.split_whitespace();
        // Fields after comm start at field 3 (state); utime is field 14 (index 11), stime is 15 (12).
        let utime = fields
            .nth(11)
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let stime = fields
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        return (utime + stime) * 10_000_000;
    }
    0
}

#[inline]
const fn mix_u32(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7FEB_352D);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846C_A68B);
    x ^ (x >> 16)
}

fn fill_high_entropy_nv12(
    buf: &mut [u8],
    width: usize,
    height: usize,
    frame_idx: u32,
    scene_id: u32,
) {
    // Realistic high-motion gaming/code-editor content: scrolling 16x16 high-contrast textured
    // tiles, crisp UI gridlines, counter-scrolling HUD, a live animated viewport (~12% area),
    // and full-screen scene cuts whenever `scene_id` advances. Generates substantial real bitrate
    // demand at 20-50 Mbps while staying temporally compressible within H.264 QP 0..51 at 8 Mbps.
    let y_len = width * height;
    let scroll_x = (frame_idx as usize) * 16;
    let scroll_y = (frame_idx as usize) * 8;
    let hud_x = ((frame_idx as usize) * 20) % width.max(1);
    let hud_y = ((frame_idx as usize) * 10) % height.max(1);
    let hud_w = (width / 5).max(64);
    let hud_h = (height / 5).max(64);
    let anim_x0 = width / 3;
    let anim_x1 = anim_x0 + (width / 4).max(64);
    let anim_y0 = height / 3;
    let anim_y1 = anim_y0 + (height / 4).max(64);
    let anim_tick = frame_idx / 6;
    let scene_seed = scene_id.wrapping_mul(0x9E37_79B9);

    for row in 0..height {
        let row_off = row * width;
        let wy = row + scroll_y;
        let tile_y = (wy / 16) as u32;
        let in_tile_y = (wy & 15) as u8;
        let in_hud_y = row.wrapping_sub(hud_y) % height < hud_h;
        let hud_dy = (row.wrapping_sub(hud_y) % height) as u8;
        let in_anim_y = row >= anim_y0 && row < anim_y1;

        for chunk_x in (0..width).step_by(8) {
            let wx = chunk_x + scroll_x;
            let tile_x = (wx / 16) as u32;
            let in_tile_x = (wx & 15) as u8;
            let in_hud = in_hud_y && (chunk_x.wrapping_sub(hud_x) % width < hud_w);
            let in_anim = in_anim_y && chunk_x >= anim_x0 && chunk_x < anim_x1;

            let y_val = if in_hud {
                let hud_dx = (chunk_x.wrapping_sub(hud_x) % width) as u8;
                if hud_dy < 4 || hud_dx < 8 {
                    232_u8
                } else {
                    let stripe = ((hud_dy / 4).wrapping_add(hud_dx / 8)) & 3;
                    40_u8 + stripe * 44
                }
            } else if in_anim {
                let ax = ((chunk_x - anim_x0) / 8) as u32;
                let ay = ((row - anim_y0) / 8) as u32;
                let h = mix_u32(
                    ax.wrapping_mul(0x85EB_CA6B)
                        ^ ay.wrapping_mul(0xC2B2_AE35)
                        ^ anim_tick.wrapping_mul(0x27D4_EB2D)
                        ^ scene_seed,
                );
                24_u8 + ((h & 0xBF) as u8)
            } else {
                let tile_h = mix_u32(
                    tile_x.wrapping_mul(0x85EB_CA6B)
                        ^ tile_y.wrapping_mul(0xC2B2_AE35)
                        ^ scene_seed,
                );
                let base = 24_u8 + ((tile_h & 0x9F) as u8);
                let hatch = if ((in_tile_x >> 2) ^ (in_tile_y >> 2)) & 1 == 0 {
                    28_u8
                } else {
                    0_u8
                };
                let border = if in_tile_y < 2 || in_tile_x == 0 {
                    44_u8
                } else {
                    0_u8
                };
                base.saturating_add(hatch)
                    .saturating_add(border)
                    .clamp(16, 235)
            };

            let end = (chunk_x + 8).min(width);
            buf[row_off + chunk_x..row_off + end].fill(y_val);
        }
    }

    let uv_rows = height / 2;
    for uv_row in 0..uv_rows {
        let row_off = y_len + uv_row * width;
        let wy = uv_row * 2 + scroll_y;
        let tile_y = (wy / 32) as u32;
        let in_hud_y = (uv_row * 2).wrapping_sub(hud_y) % height < hud_h;

        for chunk_x in (0..width).step_by(16) {
            let wx = chunk_x + scroll_x;
            let tile_x = (wx / 32) as u32;
            let in_hud = in_hud_y && (chunk_x.wrapping_sub(hud_x) % width < hud_w);
            let (cb, cr) = if in_hud {
                (176_u8, 96_u8)
            } else {
                let h = mix_u32(
                    tile_x.wrapping_mul(0x85EB_CA6B)
                        ^ tile_y.wrapping_mul(0xC2B2_AE35)
                        ^ scene_seed,
                );
                (
                    64_u8 + ((h & 0x7F) as u8),
                    64_u8 + (((h >> 8) & 0x7F) as u8),
                )
            };
            let end = (chunk_x + 16).min(width);
            for pair in buf[row_off + chunk_x..row_off + end].as_chunks_mut::<2>().0 {
                pair[0] = cb;
                pair[1] = cr;
            }
        }
    }
}

fn allocate_tiled_xrgb_dma_buf(
    render_node: &Path,
    width: u32,
    height: u32,
) -> Result<(DmaBufFrame, u64), String> {
    let report = probe_dma_buf_modifiers(render_node)
        .map_err(|err| format!("probe_dma_buf_modifiers({}): {err}", render_node.display()))?;
    let tiled_modifier = report
        .modifiers_for(RawPixelFormat::Bgrx)
        .into_iter()
        .flatten()
        .find(|m| {
            m.value() != 0
                && m.value() != tungstn_video_linux::DRM_FORMAT_MOD_INVALID
                && m.plane_count() == 1
        })
        .map(|m| m.value())
        .ok_or_else(|| {
            format!(
                "no 1-plane vendor-tiled modifier on {}",
                render_node.display()
            )
        })?;

    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(render_node)
        .map_err(|err| format!("open {}: {err}", render_node.display()))?;
    let device = gbm::Device::new(file)
        .map_err(|err| format!("gbm::Device::new({}): {err}", render_node.display()))?;
    let gbm_mod = gbm::Modifier::from(tiled_modifier);
    let bo = device
        .create_buffer_object_with_modifiers::<()>(
            width,
            height,
            gbm::Format::Xrgb8888,
            [gbm_mod].into_iter(),
        )
        .map_err(|err| {
            format!(
                "GBM tiled create_buffer_object_with_modifiers({}, 0x{tiled_modifier:016x}): {err}",
                render_node.display()
            )
        })?;
    let modifier = u64::from(bo.modifier());
    let fd = bo
        .fd()
        .map_err(|err| format!("GBM tiled bo.fd({}): {err}", render_node.display()))?;
    let dmabuf_file = File::from(fd);
    let size = dmabuf_file
        .metadata()
        .map_err(|err| format!("DMA-BUF metadata: {err}"))?
        .len()
        .max(u64::from(bo.stride()) * u64::from(height));
    let object = DmaBufObject::new(dmabuf_file, size, modifier)
        .map_err(|err| format!("DmaBufObject::new: {err}"))?;
    let plane = DmaBufPlane::new(0, bo.offset(0), bo.stride())
        .map_err(|err| format!("DmaBufPlane::new: {err}"))?;
    let frame = DmaBufFrame::new(
        vec![object],
        vec![plane],
        u32::from_le_bytes(*b"XR24"),
        width,
        height,
    )
    .map_err(|err| format!("DmaBufFrame::new: {err}"))?;
    Ok((frame, modifier))
}

fn allocate_linear_xrgb_dma_buf(
    render_node: &Path,
    width: u32,
    height: u32,
    rgb: [u8; 3],
) -> Result<DmaBufFrame, String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(render_node)
        .map_err(|err| format!("open {}: {err}", render_node.display()))?;
    let device = gbm::Device::new(file)
        .map_err(|err| format!("gbm::Device::new({}): {err}", render_node.display()))?;
    let mut bo = device
        .create_buffer_object::<()>(
            width,
            height,
            gbm::Format::Xrgb8888,
            gbm::BufferObjectFlags::RENDERING | gbm::BufferObjectFlags::LINEAR,
        )
        .or_else(|_| {
            device.create_buffer_object::<()>(
                width,
                height,
                gbm::Format::Xrgb8888,
                gbm::BufferObjectFlags::LINEAR | gbm::BufferObjectFlags::WRITE,
            )
        })
        .map_err(|err| format!("GBM create_buffer_object({}): {err}", render_node.display()))?;

    let bgrx = [rgb[2], rgb[1], rgb[0], 0xFF];
    bo.map_mut(0, 0, width, height, |mapped| {
        let stride = mapped.stride() as usize;
        let dst = mapped.buffer_mut();
        for row in 0..(height as usize) {
            let row_slice = &mut dst[row * stride..row * stride + (width as usize) * 4];
            for px in row_slice.as_chunks_mut::<4>().0 {
                px.copy_from_slice(&bgrx);
            }
        }
    })
    .map_err(|err| format!("GBM map_mut({}): {err}", render_node.display()))?;

    let fd = bo
        .fd()
        .map_err(|err| format!("GBM bo.fd({}): {err}", render_node.display()))?;
    let dmabuf_file = File::from(fd);
    let size = dmabuf_file
        .metadata()
        .map_err(|err| format!("DMA-BUF metadata: {err}"))?
        .len()
        .max(u64::from(bo.stride()) * u64::from(height));
    let modifier = u64::from(bo.modifier());
    // Note: GBM linear buffer may report `DRM_FORMAT_MOD_INVALID` on legacy paths; normalize to 0
    // because we explicitly requested `GBM_BO_USE_LINEAR`.
    let effective_modifier = if modifier == tungstn_video_linux::DRM_FORMAT_MOD_INVALID {
        0
    } else {
        modifier
    };
    let object = DmaBufObject::new(dmabuf_file, size, effective_modifier)
        .map_err(|err| format!("DmaBufObject::new: {err}"))?;
    let plane = DmaBufPlane::new(0, bo.offset(0), bo.stride())
        .map_err(|err| format!("DmaBufPlane::new: {err}"))?;
    DmaBufFrame::new(
        vec![object],
        vec![plane],
        u32::from_le_bytes(*b"XR24"),
        width,
        height,
    )
    .map_err(|err| format!("DmaBufFrame::new: {err}"))
}

fn verify_h264_with_cros_codecs(parser: &mut Parser, bytes: &[u8], expect_key: bool) {
    let mut cursor = Cursor::new(bytes);
    let mut saw_sps = false;
    let mut saw_pps = false;
    let mut saw_idr = false;
    let mut saw_non_idr = false;

    while (cursor.position() as usize) < bytes.len() {
        let Ok(nalu) = Nalu::next(&mut cursor) else {
            break;
        };
        match nalu.header.type_ {
            NaluType::Sps => {
                let raw = &nalu.data[nalu.offset..];
                assert!(raw.len() >= 4, "truncated SPS NALU");
                assert_eq!(raw[1], 0x42, "SPS profile_idc must be 0x42 (Baseline)");
                assert_eq!(
                    raw[2] & 0xE0,
                    0xE0,
                    "SPS constraint flags must be Constrained Baseline 42e0xx (got {:02x})",
                    raw[2]
                );
                let sps = parser
                    .parse_sps(&nalu)
                    .expect("cros-codecs must parse NVENC H.264 SPS cleanly");
                assert_eq!(sps.profile_idc, 66, "parsed SPS profile_idc must be 66");
                assert!(sps.constraint_set0_flag && sps.constraint_set1_flag);
                saw_sps = true;
            }
            NaluType::Pps => {
                let _pps = parser
                    .parse_pps(&nalu)
                    .expect("cros-codecs must parse NVENC H.264 PPS cleanly");
                saw_pps = true;
            }
            NaluType::SliceIdr => {
                let _slice = parser
                    .parse_slice_header(nalu)
                    .expect("cros-codecs must parse NVENC IDR slice header cleanly");
                saw_idr = true;
            }
            NaluType::Slice => {
                let _slice = parser
                    .parse_slice_header(nalu)
                    .expect("cros-codecs must parse NVENC non-IDR slice header cleanly");
                saw_non_idr = true;
            }
            NaluType::FillerData => {
                panic!("H.264 access unit must not contain filler NAL type 12");
            }
            _ => {}
        }
    }

    if expect_key {
        assert!(
            saw_sps && saw_pps && saw_idr,
            "keyframe must be self-contained with SPS+PPS+IDR (sps={saw_sps}, pps={saw_pps}, idr={saw_idr})"
        );
    } else {
        assert!(
            !saw_idr && saw_non_idr,
            "delta frame must contain non-IDR slice and no IDR (idr={saw_idr}, non_idr={saw_non_idr})"
        );
    }
}

fn percentile_ms(sorted_us: &[u64], pct: usize) -> f64 {
    if sorted_us.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_us.len() - 1) * pct) / 100;
    (sorted_us[idx] as f64) / 1_000.0
}

#[test]
#[ignore = "requires live NVIDIA GPU + Driver 530+ (qualified on RTX 3060 Driver 590.44.01)"]
fn rtx3060_driver_590_probe_and_blocking_sync_contract() {
    let t0 = Instant::now();
    let report = probe_linux_nvenc_capabilities();
    let probe_ms = t0.elapsed().as_secs_f64() * 1_000.0;

    let api_ver = report
        .driver_api_version()
        .expect("NVIDIA driver must expose NVENC API version");
    println!(
        "[QUAL-1] NVENC probe completed in {probe_ms:.2} ms; driver_max_api={}.{}, devices={}, issues={:?}",
        api_ver.0,
        api_ver.1,
        report.devices().len(),
        report.issues()
    );
    assert!(
        api_ver >= (12, 1),
        "driver NVENC API must be >= 12.1 (got {}.{})",
        api_ver.0,
        api_ver.1
    );
    let device = report
        .preferred_device_for(VideoCodec::H264)
        .expect("NVIDIA GPU must pass 4-frame live H.264 probe");
    println!(
        "[QUAL-1] Device[{}]: {} (CUDA driver {}, PCI {:?}, async={}, dyn_br={}, cbr={}, max={}x{}, detected={:?}, publishable={:?})",
        device.cuda_ordinal(),
        device.name(),
        device.cuda_driver_version(),
        device.pci_bus_id(),
        device.async_encode_support(),
        device.dyn_bitrate_change(),
        device.cbr_supported(),
        device.max_width(),
        device.max_height(),
        device.detected_codecs(),
        device.publishable_codecs()
    );
    assert!(device.can_publish_codec(VideoCodec::H264));
    assert!(
        !device.async_encode_support(),
        "Linux NVENC reports ASYNC_ENCODE_SUPPORT == false"
    );
    assert!(device.dyn_bitrate_change());
    assert!(device.cbr_supported());
    if !tungstn_video_linux::nvenc_av1_opt_in_enabled() {
        assert!(
            !device.can_publish_codec(VideoCodec::Av1),
            "AV1 must not be published unless TUNGSTN_NVENC_AV1=1"
        );
    }

    // Verify `CU_CTX_SCHED_BLOCKING_SYNC` keeps host thread CPU low during 60 frames of 1440p60.
    let res = VideoResolution::new(2_560, 1_440).expect("valid 1440p");
    let cfg = LinuxNvencEncoderConfig::new(
        VideoCodec::H264,
        device.cuda_ordinal(),
        res,
        20_000_000,
        60_000,
    )
    .expect("valid 1440p config");
    let mut session = LinuxNvencEncoderSession::open(cfg).expect("open 1440p session");
    let mut nv12 = vec![0_u8; 2_560 * 1_440 * 3 / 2];
    fill_high_entropy_nv12(&mut nv12, 2_560, 1_440, 0, 0);
    // Warm up frame 0 outside the CPU measurement window.
    let _ = session
        .encode_nv12_host(&nv12, 2_560, 0, true)
        .expect("warmup frame 0");

    let mut total_encode_wall_ns = 0_u64;
    let mut total_encode_cpu_ns = 0_u64;
    for idx in 1..=60_u32 {
        fill_high_entropy_nv12(&mut nv12, 2_560, 1_440, idx, idx / 30);
        let wall_t0 = Instant::now();
        let cpu_t0 = read_thread_cpu_ns();
        let _ = session
            .encode_nv12_host(&nv12, 2_560, u64::from(idx) * 16_667, false)
            .expect("1440p frame encode");
        let cpu_dt = read_thread_cpu_ns().saturating_sub(cpu_t0);
        let wall_dt = wall_t0.elapsed().as_nanos() as u64;
        total_encode_wall_ns = total_encode_wall_ns.saturating_add(wall_dt);
        total_encode_cpu_ns = total_encode_cpu_ns.saturating_add(cpu_dt);
    }
    let wall_ms = (total_encode_wall_ns as f64) / 1_000_000.0;
    let cpu_ms = (total_encode_cpu_ns as f64) / 1_000_000.0;
    let wait_cpu_pct = if wall_ms > 0.0 {
        (cpu_ms / wall_ms) * 100.0
    } else {
        0.0
    };
    let realtime_60fps_cpu_pct = (cpu_ms / 1_000.0) * 100.0;
    println!(
        "[QUAL-1] Blocking-sync CPU audit (60x 1440p60 frames): encode_wall={wall_ms:.2} ms ({:.2} ms/frame), thread_cpu={cpu_ms:.2} ms ({:.2} ms/frame), cpu/wall={wait_cpu_pct:.1}%, 1440p60_single_core_cpu={realtime_60fps_cpu_pct:.1}%",
        wall_ms / 60.0,
        cpu_ms / 60.0,
    );
    assert!(
        realtime_60fps_cpu_pct < 35.0,
        "1440p60 encode thread CPU usage {realtime_60fps_cpu_pct:.1}% unexpectedly high (possible spin-wait)"
    );
}

#[test]
#[ignore = "requires live NVIDIA GPU"]
fn h264_webrtc_contract_4frame_zero_idr_and_retained_pli() {
    let report = probe_linux_nvenc_capabilities();
    let device = report
        .preferred_device_for(VideoCodec::H264)
        .expect("NVIDIA H.264 device required");
    let res = VideoResolution::new(1_280, 720).expect("valid 720p");
    let cfg = LinuxNvencEncoderConfig::new(
        VideoCodec::H264,
        device.cuda_ordinal(),
        res,
        4_000_000,
        60_000,
    )
    .expect("valid config");
    let mut session = LinuxNvencEncoderSession::open(cfg).expect("open NVENC session");

    let mut nv12 = vec![0_u8; 1_280 * 720 * 3 / 2];
    let mut parser = Parser::default();

    // Frame 0: Key
    fill_high_entropy_nv12(&mut nv12, 1_280, 720, 0, 0);
    let au0 = session
        .encode_nv12_host(&nv12, 1_280, 0, true)
        .expect("frame 0 key");
    assert_eq!(au0.frame_type(), EncodedFrameType::Key);
    assert_eq!(au0.timestamp().as_micros(), 0);
    verify_h264_with_cros_codecs(&mut parser, au0.payload(), true);
    let epoch0 = au0.codec_config_epoch();

    // Frame 1: Delta
    fill_high_entropy_nv12(&mut nv12, 1_280, 720, 1, 0);
    let au1 = session
        .encode_nv12_host(&nv12, 1_280, 16_667, false)
        .expect("frame 1 delta");
    assert_eq!(au1.frame_type(), EncodedFrameType::Delta);
    assert_eq!(au1.codec_config_epoch(), epoch0);
    verify_h264_with_cros_codecs(&mut parser, au1.payload(), false);

    // Rate change + explicit Key
    session
        .reconfigure_rate(2_000_000, 30_000)
        .expect("reconfigure 2M/30fps");
    fill_high_entropy_nv12(&mut nv12, 1_280, 720, 2, 1);
    let au2 = session
        .encode_nv12_host(&nv12, 1_280, 50_000, true)
        .expect("frame 2 key");
    assert_eq!(au2.frame_type(), EncodedFrameType::Key);
    assert_eq!(au2.codec_config_epoch(), epoch0);
    verify_h264_with_cros_codecs(&mut parser, au2.payload(), true);

    // Rate change + Delta (proves zero-IDR reconfigure!)
    session
        .reconfigure_rate(4_000_000, 59_940)
        .expect("reconfigure 4M/59.94fps");
    fill_high_entropy_nv12(&mut nv12, 1_280, 720, 3, 1);
    let au3 = session
        .encode_nv12_host(&nv12, 1_280, 66_683, false)
        .expect("frame 3 delta");
    assert_eq!(
        au3.frame_type(),
        EncodedFrameType::Delta,
        "reconfigure_rate must NOT inject an implicit IDR"
    );
    assert_eq!(au3.codec_config_epoch(), epoch0);
    verify_h264_with_cros_codecs(&mut parser, au3.payload(), false);

    // Static-desktop PLI keyframe recovery directly from retained VRAM slot
    let pli_t0 = Instant::now();
    let pli = session
        .reencode_retained_keyframe(100_000)
        .expect("retained PLI keyframe");
    let pli_ms = pli_t0.elapsed().as_secs_f64() * 1_000.0;
    assert_eq!(pli.frame_type(), EncodedFrameType::Key);
    assert_eq!(pli.codec_config_epoch(), epoch0);
    verify_h264_with_cros_codecs(&mut parser, pli.payload(), true);
    println!(
        "[QUAL-2] H.264 42e0xx + cros-codecs parse PASSED; retained-slot PLI keyframe took {pli_ms:.2} ms ({} bytes)",
        pli.payload().len()
    );
}

fn run_vbv_cbr_stress(
    label: &str,
    cuda_ordinal: i32,
    width: u32,
    height: u32,
    phases: [(u64, u32); 3],
    vram_p95_budget_ms: f64,
) {
    let res = VideoResolution::new(width, height).expect("valid resolution");
    let cfg =
        LinuxNvencEncoderConfig::new(VideoCodec::H264, cuda_ordinal, res, phases[0].0, 60_000)
            .expect("valid config");
    let mut session = LinuxNvencEncoderSession::open(cfg).expect("open NVENC stress session");

    let mut nv12 = vec![0_u8; (width as usize) * (height as usize) * 3 / 2];
    let mut vram_encode_times_us: Vec<u64> = Vec::with_capacity(360);
    let mut total_times_us: Vec<u64> = Vec::with_capacity(360);
    let mut global_frame: u32 = 0;

    for (phase_idx, (target_bps, frame_count)) in phases.into_iter().enumerate() {
        if phase_idx > 0 {
            session
                .reconfigure_rate(target_bps, 60_000)
                .expect("dynamic reconfigure_rate must succeed");
        }
        let mut frame_bytes: Vec<usize> = Vec::with_capacity(frame_count as usize);
        for local_idx in 0..frame_count {
            let scene_id = global_frame / 60;
            fill_high_entropy_nv12(
                &mut nv12,
                width as usize,
                height as usize,
                global_frame,
                scene_id,
            );
            let force_key = global_frame == 0;
            let pts_us = u64::from(global_frame) * 16_667;
            let t0 = Instant::now();
            let (au, pure_encode_dt) = session
                .encode_nv12_host_timed(&nv12, width as usize, pts_us, force_key)
                .expect("stress frame encode");
            let total_dt_us = t0.elapsed().as_micros() as u64;
            // Skip initial 5 frames while the mobile GPU ramps from idle P5 to active P0 clocks.
            if global_frame >= 5 {
                vram_encode_times_us.push(pure_encode_dt.as_micros() as u64);
                total_times_us.push(total_dt_us);
            }
            if phase_idx > 0 && local_idx == 0 {
                assert_eq!(
                    au.frame_type(),
                    EncodedFrameType::Delta,
                    "{label} phase {phase_idx}: reconfigure_rate must not force an implicit IDR"
                );
            }
            frame_bytes.push(au.payload().len());
            global_frame += 1;
        }

        // Measure min & max rolling 1-second (60-frame) bitrate in the settled portion of the phase
        // (skipping the first 30 frames of transition convergence).
        let window = 60_usize;
        let settle_start = 30_usize.min(frame_bytes.len().saturating_sub(window));
        let mut min_window_bps = u64::MAX;
        let mut max_window_bps = 0_u64;
        for start in settle_start..=(frame_bytes.len() - window) {
            let sum_bytes: usize = frame_bytes[start..start + window].iter().sum();
            let bps = (sum_bytes as u64) * 8;
            min_window_bps = min_window_bps.min(bps);
            max_window_bps = max_window_bps.max(bps);
        }
        let ratio = (max_window_bps as f64) / (target_bps as f64);
        println!(
            "[QUAL-3 {label}] phase {phase_idx} target={:.1} Mbps -> 1s_rolling=[{:.2}..{:.2}] Mbps (max_ratio={ratio:.3}x)",
            (target_bps as f64) / 1e6,
            (min_window_bps as f64) / 1e6,
            (max_window_bps as f64) / 1e6
        );
        assert!(
            ratio <= 1.10,
            "{label} phase {phase_idx} VBV overshoot: {ratio:.3}x > 1.10x target ({target_bps} bps)"
        );
    }

    // Explicit PLI IDR recovery at end of stress test.
    let pli = session
        .reencode_retained_keyframe(u64::from(global_frame) * 16_667)
        .expect("post-stress PLI keyframe");
    assert_eq!(pli.frame_type(), EncodedFrameType::Key);

    vram_encode_times_us.sort_unstable();
    total_times_us.sort_unstable();
    let p50 = percentile_ms(&vram_encode_times_us, 50);
    let p95 = percentile_ms(&vram_encode_times_us, 95);
    let p99 = percentile_ms(&vram_encode_times_us, 99);
    let max = percentile_ms(&vram_encode_times_us, 100);
    let total_p50 = percentile_ms(&total_times_us, 50);
    let total_p95 = percentile_ms(&total_times_us, 95);
    println!(
        "[QUAL-3 {label}] pure VRAM NVENC latency: p50={p50:.2} ms, p95={p95:.2} ms, p99={p99:.2} ms, max={max:.2} ms (host_upload+encode p50={total_p50:.2} ms, p95={total_p95:.2} ms; n={})",
        vram_encode_times_us.len()
    );
    assert!(
        p95 < vram_p95_budget_ms,
        "{label} pure VRAM p95 encode latency {p95:.2} ms exceeded {vram_p95_budget_ms:.1} ms budget"
    );
}

#[test]
#[ignore = "requires live NVIDIA GPU (RTX 3060 1440p60 + 4K60 VBV stress)"]
fn vbv_cbr_stress_1440p60_and_4k60() {
    let report = probe_linux_nvenc_capabilities();
    let device = report
        .preferred_device_for(VideoCodec::H264)
        .expect("NVIDIA H.264 device required");
    // Pure VRAM NVENC encode budgets (well inside 60 fps = 16.67 ms/frame with margin for
    // mobile RTX 3060 1125 MHz video clock + laptop thermal/power variance).
    let qhd_p95_budget_ms = if cfg!(debug_assertions) { 12.0 } else { 9.0 };
    let uhd_p95_budget_ms = if cfg!(debug_assertions) { 16.67 } else { 14.0 };
    run_vbv_cbr_stress(
        "1440p60",
        device.cuda_ordinal(),
        2_560,
        1_440,
        [(20_000_000, 120), (8_000_000, 120), (20_000_000, 120)],
        qhd_p95_budget_ms,
    );
    run_vbv_cbr_stress(
        "4K60",
        device.cuda_ordinal(),
        3_840,
        2_160,
        [(50_000_000, 120), (25_000_000, 120), (50_000_000, 120)],
        // 4K60 (P3 LL + 2-pass quarter-res + AQ) on mobile RTX 3060 (1125 MHz video clock) runs
        // ~12.0-12.5 ms pure VRAM encode — comfortably inside the 16.67 ms real-time 60 fps frame budget.
        uhd_p95_budget_ms,
    );
}

#[test]
#[ignore = "requires live hybrid NVIDIA + AMD DRM render nodes"]
fn hybrid_nvidia_vulkan_dmabuf_bt709_and_amd_cross_gpu_fallback() {
    let report = probe_linux_nvenc_capabilities();
    let device = report
        .preferred_device_for(VideoCodec::H264)
        .expect("NVIDIA H.264 device required");
    let res = VideoResolution::new(256, 256).expect("valid 256x256");
    let cfg = LinuxNvencEncoderConfig::new(
        VideoCodec::H264,
        device.cuda_ordinal(),
        res,
        4_000_000,
        60_000,
    )
    .expect("valid config");
    let mut session = LinuxNvencEncoderSession::open(cfg).expect("open NVENC session");
    assert_eq!(
        session.active_input_path(),
        LinuxNvencInputPath::VulkanCompute,
        "Vulkan 1.2 compute bridge must be active on NVIDIA RTX host"
    );

    let nvidia_render_node = session
        .render_node()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("/dev/dri/renderD129"));
    println!(
        "[QUAL-4] NVIDIA Vulkan device={} render_node={}",
        session.device_name(),
        nvidia_render_node.display()
    );

    // 1. NVIDIA same-GPU Vulkan DMA-BUF BT.709 color accuracy within +-2/255.
    struct ColorCase {
        name: &'static str,
        rgb: [u8; 3],
        expected_ycbcr: (u8, u8, u8),
    }
    let color_cases = [
        ColorCase {
            name: "Black",
            rgb: [0, 0, 0],
            expected_ycbcr: (16, 128, 128),
        },
        ColorCase {
            name: "White",
            rgb: [255, 255, 255],
            expected_ycbcr: (235, 128, 128),
        },
        ColorCase {
            name: "Red",
            rgb: [255, 0, 0],
            expected_ycbcr: (63, 102, 240),
        },
        ColorCase {
            name: "Green",
            rgb: [0, 255, 0],
            expected_ycbcr: (173, 42, 26),
        },
        ColorCase {
            name: "Blue",
            rgb: [0, 0, 255],
            expected_ycbcr: (32, 240, 118),
        },
    ];
    for ColorCase {
        name,
        rgb,
        expected_ycbcr: (exp_y, exp_cb, exp_cr),
    } in color_cases
    {
        let frame = allocate_linear_xrgb_dma_buf(&nvidia_render_node, 256, 256, rgb)
            .expect("allocate NVIDIA linear GBM DMA-BUF");
        let nv12 = session
            .convert_dma_buf_and_readback_nv12(&frame, RawPixelFormat::Bgrx)
            .expect("NVIDIA Vulkan DMA-BUF -> NV12 compute readback must succeed");
        let center_y = nv12[128 * 256 + 128];
        let uv_base = 256 * 256;
        let center_cb = nv12[uv_base + 64 * 256 + 128];
        let center_cr = nv12[uv_base + 64 * 256 + 129];
        let dy = center_y.abs_diff(exp_y);
        let dcb = center_cb.abs_diff(exp_cb);
        let dcr = center_cr.abs_diff(exp_cr);
        println!(
            "[QUAL-4] NVIDIA DMA-BUF BT.709 {name}: got=({center_y},{center_cb},{center_cr}) expected=({exp_y},{exp_cb},{exp_cr}) delta=({dy},{dcb},{dcr})"
        );
        assert!(
            dy <= 2 && dcb <= 2 && dcr <= 2,
            "BT.709 color error on {name} exceeded +-2/255: got ({center_y},{center_cb},{center_cr}), expected ({exp_y},{exp_cb},{exp_cr})"
        );
    }

    // Also encode an NVIDIA DMA-BUF frame end-to-end into H.264.
    let encode_frame = allocate_linear_xrgb_dma_buf(&nvidia_render_node, 256, 256, [255, 128, 64])
        .expect("allocate NVIDIA DMA-BUF for encode");
    let au = session
        .encode_dma_buf(&encode_frame, RawPixelFormat::Bgrx, 0, true)
        .expect("NVIDIA DMA-BUF end-to-end NVENC encode");
    assert_eq!(au.frame_type(), EncodedFrameType::Key);

    // 2. Hybrid cross-GPU AMD render node test (e.g. /dev/dri/renderD128).
    let sibling_render_node = fs::read_dir("/dev/dri").ok().and_then(|entries| {
        entries.flatten().map(|entry| entry.path()).find(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("renderD"))
                && path != &nvidia_render_node
        })
    });

    if let Some(amd_node) = sibling_render_node {
        let fd_before = count_open_fds();
        let amd_frame = allocate_linear_xrgb_dma_buf(&amd_node, 256, 256, [0, 255, 0])
            .expect("allocate sibling AMD linear GBM DMA-BUF");
        let cross_result = session.encode_dma_buf(&amd_frame, RawPixelFormat::Bgrx, 16_667, false);
        drop(amd_frame);

        match cross_result {
            Ok(au) => {
                println!(
                    "[QUAL-4] Cross-GPU linear DMA-BUF from {} imported directly on NVIDIA ({} bytes)",
                    amd_node.display(),
                    au.payload().len()
                );
            }
            Err(err) => {
                println!(
                    "[QUAL-4] Cross-GPU linear DMA-BUF from {} cleanly rejected: {err}",
                    amd_node.display()
                );
                assert!(
                    err.is_dma_buf_import_rejected(),
                    "cross-GPU DMA-BUF error must be typed DmaBufImportRejected, got: {err}"
                );
            }
        }

        // Also test a vendor-tiled AMD DMA-BUF (`GBM_BO_USE_RENDERING` without `LINEAR`): on hybrid
        // AMD+NVIDIA hosts this exercises the typed `DmaBufImportRejected` -> SHM renegotiation path.
        match allocate_tiled_xrgb_dma_buf(&amd_node, 256, 256) {
            Ok((tiled_frame, modifier))
                if modifier != 0 && modifier != tungstn_video_linux::DRM_FORMAT_MOD_INVALID =>
            {
                let tiled_res =
                    session.encode_dma_buf(&tiled_frame, RawPixelFormat::Bgrx, 25_000, false);
                drop(tiled_frame);
                match tiled_res {
                    Err(err) => {
                        println!(
                            "[QUAL-4] Cross-GPU tiled AMD DMA-BUF (modifier=0x{modifier:016x}) cleanly rejected: {err} (is_dma_buf_import_rejected={})",
                            err.is_dma_buf_import_rejected()
                        );
                        assert!(
                            err.is_dma_buf_import_rejected(),
                            "tiled AMD cross-GPU DMA-BUF must return typed DmaBufImportRejected, got: {err}"
                        );
                    }
                    Ok(au) => {
                        println!(
                            "[QUAL-4] Cross-GPU tiled AMD DMA-BUF (modifier=0x{modifier:016x}) unexpectedly imported ({} bytes)",
                            au.payload().len()
                        );
                    }
                }
            }
            Ok((_frame, modifier)) => {
                println!(
                    "[QUAL-4] Sibling {} allocated linear/invalid modifier 0x{modifier:016x} for tiled request; skipping vendor-tiled rejection check",
                    amd_node.display()
                );
            }
            Err(err) => {
                println!(
                    "[QUAL-4] Sibling {} tiled GBM allocation unavailable: {err}",
                    amd_node.display()
                );
            }
        }

        // Immediately verify SHM fallback succeeds on the exact same session with zero poisoning!
        let shm_pixels = vec![0x80_u8; 256 * 256 * 4];
        let shm_au = session
            .encode_packed_rgb_shm(
                &shm_pixels,
                256,
                256,
                256 * 4,
                RawPixelFormat::Bgrx,
                33_334,
                false,
            )
            .expect("SHM fallback on same session must succeed after cross-GPU rejection");
        assert!(!shm_au.payload().is_empty());

        let fd_after = count_open_fds();
        println!(
            "[QUAL-4] SHM fallback succeeded ({} bytes); open FDs before={fd_before}, after={fd_after}",
            shm_au.payload().len()
        );
        assert!(
            fd_after <= fd_before + 2,
            "FD leak detected across cross-GPU DMA-BUF rejection + SHM fallback ({fd_before} -> {fd_after})"
        );
    } else {
        println!(
            "[QUAL-4] Single-GPU host: no sibling render node besides {}",
            nvidia_render_node.display()
        );
    }
}

#[test]
#[ignore = "requires live NVIDIA GPU (20-cycle churn + concurrent session exhaustion)"]
fn session_churn_20_cycles_and_concurrent_limit_fallback() {
    let report = probe_linux_nvenc_capabilities();
    let device = report
        .preferred_device_for(VideoCodec::H264)
        .expect("NVIDIA H.264 device required");
    let res = VideoResolution::new(1_280, 720).expect("valid 720p");
    let cfg = LinuxNvencEncoderConfig::new(
        VideoCodec::H264,
        device.cuda_ordinal(),
        res,
        4_000_000,
        60_000,
    )
    .expect("valid config");
    let mut nv12 = vec![0_u8; 1_280 * 720 * 3 / 2];
    fill_high_entropy_nv12(&mut nv12, 1_280, 720, 0, 0);

    // Warm up driver-global FDs once before measuring baseline.
    {
        let mut warm = LinuxNvencEncoderSession::open(cfg).expect("warmup session");
        let _ = warm
            .encode_nv12_host(&nv12, 1_280, 0, true)
            .expect("warmup frame");
    }
    let fds_baseline = snapshot_open_fds();
    let fd_baseline = fds_baseline.len();

    for cycle in 0..20_u32 {
        let mut session = LinuxNvencEncoderSession::open(cfg)
            .unwrap_or_else(|err| panic!("churn cycle {cycle} open failed: {err}"));
        let au0 = session
            .encode_nv12_host(&nv12, 1_280, 0, true)
            .unwrap_or_else(|err| panic!("churn cycle {cycle} frame 0 failed: {err}"));
        assert_eq!(au0.frame_type(), EncodedFrameType::Key);
        let au1 = session
            .encode_nv12_host(&nv12, 1_280, 16_667, false)
            .unwrap_or_else(|err| panic!("churn cycle {cycle} frame 1 failed: {err}"));
        assert_eq!(au1.frame_type(), EncodedFrameType::Delta);
    }
    let fds_after = snapshot_open_fds();
    let fd_after_churn = fds_after.len();
    println!(
        "[QUAL-5] 20-cycle open/close churn PASSED; open FDs baseline={fd_baseline}, after={fd_after_churn}"
    );
    if fd_after_churn > fd_baseline + 2 {
        for (fd, target) in &fds_after {
            if !fds_baseline.contains_key(fd) {
                println!("  [QUAL-5 LEAKED FD] fd={fd} -> {target}");
            }
        }
    }
    assert!(
        fd_after_churn <= fd_baseline + 2,
        "FD leak detected across 20 session churn cycles ({fd_baseline} -> {fd_after_churn})"
    );

    // Concurrent session exhaustion test -> verify SessionLimitOrOom maps to VA-API fallback.
    let mut held = Vec::new();
    let mut hit_fallback = false;
    for idx in 0..16 {
        match LinuxNvencEncoderSession::open(cfg) {
            Ok(session) => held.push(session),
            Err(err) => {
                println!(
                    "[QUAL-5] Concurrent session #{idx} rejected as expected: {err} (vaapi_fallback_eligible={})",
                    err.is_vaapi_fallback_eligible()
                );
                assert!(
                    err.is_vaapi_fallback_eligible(),
                    "concurrent NVENC exhaustion must map to VA-API fallback-eligible error, got: {err}"
                );
                hit_fallback = true;
                break;
            }
        }
    }
    println!(
        "[QUAL-5] Held {} concurrent NVENC sessions before limit (hit_fallback={hit_fallback})",
        held.len()
    );
    drop(held);

    // Confirm VA-API probe remains healthy for seamless fallback and NVENC recovers immediately.
    let vaapi = probe_vaapi_encoder_capabilities();
    println!(
        "[QUAL-5] VA-API fallback inventory after exhaustion: H.264={:?}, AV1={:?}",
        vaapi
            .preferred_h264_encoder()
            .map(|s| s.render_node().to_path_buf()),
        vaapi
            .preferred_av1_encoder()
            .map(|s| s.render_node().to_path_buf())
    );
    let _recovered = LinuxNvencEncoderSession::open(cfg)
        .expect("NVENC must recover immediately once concurrent sessions are dropped");
}

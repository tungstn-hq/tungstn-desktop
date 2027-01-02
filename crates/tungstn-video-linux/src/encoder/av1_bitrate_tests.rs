use super::*;
use std::{
    borrow::Borrow,
    time::{Duration, Instant},
};

// Synthetic content only. Run explicitly on a VA-API host; normal tests do not touch a GPU.
// Keep the budget assertions strict: extreme color noise at 5 Mbps still exposes
// an overshoot limit on RX 9070 XT / Mesa 26.2.2, even at maximum quantization.
#[test]
#[ignore = "requires a VA-API encoder; exercises bitrate changes with synthetic 4K frames"]
fn hardware_bitrate_limits_preserve_every_frame() {
    check_bitrate_limits(50_000_000, Content::Noise);
}

#[test]
#[ignore = "requires a VA-API encoder; exercises abrupt synthetic 4K scene changes"]
fn hardware_scene_changes_respect_bitrate_limits() {
    check_bitrate_limits(50_000_000, Content::SceneChanges);
}

#[test]
#[ignore = "requires a VA-API encoder; exercises 4K encoding at a tighter bitrate"]
fn hardware_low_bitrate_limits_preserve_every_frame() {
    check_bitrate_limits(10_000_000, Content::Noise);
}

#[test]
#[ignore = "requires a VA-API encoder; exercises 4K scene changes at a tighter bitrate"]
fn hardware_low_bitrate_scene_changes_respect_limits() {
    check_bitrate_limits(10_000_000, Content::SceneChanges);
}

#[test]
#[ignore = "requires a VA-API encoder; delays output feedback across three 4K frames"]
fn hardware_scene_changes_with_delayed_feedback_respect_limits() {
    check_bitrate_limits_with_inflight_frames(50_000_000, Content::SceneChanges, 3);
}

#[test]
#[ignore = "requires a VA-API encoder; delays feedback at a tighter 4K bitrate"]
fn hardware_low_bitrate_with_delayed_feedback_respects_limits() {
    check_bitrate_limits_with_inflight_frames(10_000_000, Content::SceneChanges, 3);
}

#[test]
#[ignore = "requires a VA-API encoder; exercises full-range synthetic 4K color changes"]
fn hardware_color_scene_changes_respect_bitrate_limits() {
    check_bitrate_limits(50_000_000, Content::ColorSceneChanges);
}

#[test]
#[ignore = "requires a VA-API encoder; exercises 4K color changes at a tighter bitrate"]
fn hardware_low_bitrate_color_scene_changes_respect_limits() {
    check_bitrate_limits(10_000_000, Content::ColorSceneChanges);
}

#[test]
#[ignore = "requires a VA-API encoder; verifies sharp qindex on 4K60 bimodal desktop content"]
fn hardware_desktop_bimodal_preserves_sharp_qindex() {
    check_desktop_bimodal(30_000_000, true);
    check_desktop_bimodal(6_000_000, false);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Content {
    Noise,
    SceneChanges,
    ColorSceneChanges,
}

fn check_bitrate_limits(high_bitrate: u64, content: Content) {
    check_bitrate_limits_with_inflight_frames(high_bitrate, content, 1);
}

fn check_bitrate_limits_with_inflight_frames(
    high_bitrate: u64,
    content: Content,
    in_flight: usize,
) {
    let scene_changes = content != Content::Noise;
    let color = content == Content::ColorSceneChanges;
    let report = crate::probe_vaapi_encoder_capabilities();
    let selection = report.preferred_av1_encoder().expect("VA-API AV1 encoder");
    let config =
        VaapiAv1EncoderConfig::new(3840, 2160, 60, high_bitrate, VideoCodecProfile::Av1Profile0)
            .expect("configuration");
    let mut encoder =
        VaapiAv1EncoderSession::open(selection.render_node(), selection.entrypoint(), config)
            .expect("encoder");
    let mut attributes = [
        libva::VAConfigAttribType::VAConfigAttribMaxFrameSize,
        libva::VAConfigAttribType::VAConfigAttribFrameSizeToleranceSupport,
        libva::VAConfigAttribType::VAConfigAttribRateControl,
        libva::VAConfigAttribType::VAConfigAttribEncQualityRange,
    ]
    .map(|type_| libva::VAConfigAttrib { type_, value: 0 });
    encoder
        .display()
        .get_config_attributes(
            libva::VAProfile::VAProfileAV1Profile0,
            match selection.entrypoint() {
                VaapiEncoderEntrypoint::Slice => libva::VAEntrypoint::VAEntrypointEncSlice,
                VaapiEncoderEntrypoint::LowPowerSlice => {
                    libva::VAEntrypoint::VAEntrypointEncSliceLP
                }
            },
            &mut attributes,
        )
        .expect("rate-control capabilities");
    eprintln!(
        "device={} high_bitrate={high_bitrate} content={content:?} attributes={attributes:?}",
        selection.render_node().display()
    );

    let patterns: Vec<Vec<u8>> = (1..=4_u32)
        .map(|seed| {
            let mut state = seed;
            (0..3840 * 2160 * 3 / 2)
                .map(|_| {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    if color {
                        16 + (state as u8 % 220)
                    } else {
                        96 + (state as u8 & 63)
                    }
                })
                .collect()
        })
        .collect();
    let started = Instant::now();
    let mut sizes = Vec::new();
    // IVF preserves frame boundaries and timestamps for independent decoder checks.
    let mut stream = Vec::from(&b"DKIF\0\0\x20\0AV01"[..]);
    stream.extend_from_slice(&3840_u16.to_le_bytes());
    stream.extend_from_slice(&2160_u16.to_le_bytes());
    stream.extend_from_slice(&60_u32.to_le_bytes());
    stream.extend_from_slice(&1_u32.to_le_bytes());
    stream.extend_from_slice(&360_u32.to_le_bytes());
    stream.extend_from_slice(&0_u32.to_le_bytes());
    for i in 0..360_usize {
        if i == 120 || i == 240 {
            encoder
                .tune(
                    if i == 120 {
                        high_bitrate / 2
                    } else {
                        high_bitrate
                    },
                    60,
                )
                .expect("bitrate change without changing FPS");
        }
        let input = encoder
            .acquire_input_surface()
            .expect("available input surface");
        {
            let surface: &libva::Surface<()> = input.borrow();
            let mut image = libva::Image::derive_from(surface, (3840, 2160)).expect("map NV12");
            assert_eq!(image.image().format.fourcc, libva::VA_FOURCC_NV12);
            let pitch = image.image().pitches[0] as usize;
            let offset = image.image().offsets[0] as usize;
            let uv_pitch = image.image().pitches[1] as usize;
            let uv_offset = image.image().offsets[1] as usize;
            let data = image.as_mut();
            data.fill(128);
            if !scene_changes || i % 120 >= 30 {
                for y in 0..2160 {
                    data[offset + y * pitch..offset + y * pitch + 3840]
                        .copy_from_slice(&patterns[i % patterns.len()][y * 3840..(y + 1) * 3840]);
                }
                if color {
                    for y in 0..1080 {
                        let start = 3840 * 2160 + y * 3840;
                        data[uv_offset + y * uv_pitch..uv_offset + y * uv_pitch + 3840]
                            .copy_from_slice(&patterns[i % patterns.len()][start..start + 3840]);
                    }
                }
            }
        }
        let timestamp = i as u64 * 1_000_000_000 / 60;
        encoder
            .encode(input, timestamp, i == 0 || i == 180)
            .expect("encode");
        if !(i + 1).is_multiple_of(in_flight) && i != 359 {
            continue;
        }
        while sizes.len() <= i {
            let output_index = sizes.len();
            let deadline = Instant::now() + Duration::from_secs(1);
            let output = loop {
                if let Some(output) = encoder.poll().expect("poll") {
                    break output;
                }
                assert!(
                    Instant::now() < deadline,
                    "AV1 input {output_index} did not complete"
                );
                std::thread::yield_now();
            };
            assert_eq!(
                output.timestamp_ns,
                output_index as u64 * 1_000_000_000 / 60
            );
            assert_eq!(output.is_keyframe, output_index == 0 || output_index == 180);
            sizes.push(output.bitstream.len());
            stream.extend_from_slice(&(output.bitstream.len() as u32).to_le_bytes());
            stream.extend_from_slice(&(output_index as u64).to_le_bytes());
            stream.extend_from_slice(&output.bitstream);
        }
        assert!(encoder.poll().expect("poll empty").is_none());
    }
    assert_eq!(sizes.len(), 360);
    eprintln!("360 frames completed in {:?}", started.elapsed());
    for (second, frames) in sizes.as_chunks::<60>().0.iter().enumerate() {
        eprintln!(
            "second={second} payload_bps={} max_frame_bytes={}",
            frames.iter().sum::<usize>() * 8,
            frames.iter().max().expect("frames")
        );
    }
    if let Some(path) = std::env::var_os("TUNGSTN_AV1_BITRATE_TEST_DUMP") {
        let path = std::path::PathBuf::from(path).with_extension(format!(
            "{high_bitrate}-{content:?}-inflight{in_flight}.ivf"
        ));
        std::fs::write(path, stream).expect("write synthetic IVF stream");
    }
    // Check every one-second window, including bitrate transitions and the keyframe.
    // Compare against the requested budget integrated over the same frames.
    let mut worst_window = (0, 0_u64, 1_u64);
    for (first, frames) in sizes.windows(60).enumerate() {
        let budget: u64 = (first..first + 60)
            .map(|i| {
                if (120..240).contains(&i) {
                    high_bitrate / 2
                } else {
                    high_bitrate
                }
            })
            .sum::<u64>()
            / 60;
        let actual = frames.iter().sum::<usize>() as u64 * 8;
        if u128::from(actual) * u128::from(worst_window.2)
            > u128::from(worst_window.1) * u128::from(budget)
        {
            worst_window = (first, actual, budget);
        }
    }
    let (first, actual, budget) = worst_window;
    eprintln!("worst rolling window {first}: {actual} bits / {budget}-bit budget");
    assert!(
        actual <= budget,
        "window {first}: {actual} bits exceeds {budget}-bit budget"
    );
}

fn check_desktop_bimodal(bitrate_bps: u64, enforce_high_bitrate_targets: bool) {
    const WIDTH: usize = 3840;
    const HEIGHT: usize = 2160;
    const CANVAS_HEIGHT: usize = HEIGHT * 2;
    const FPS: u32 = 60;
    const TOTAL_FRAMES: usize = 360;
    const STATIC_KEYFRAME_INDEX: usize = 120;

    let report = crate::probe_vaapi_encoder_capabilities();
    let selection = report.preferred_av1_encoder().expect("VA-API AV1 encoder");
    let config = VaapiAv1EncoderConfig::new(
        WIDTH as u32,
        HEIGHT as u32,
        FPS,
        bitrate_bps,
        VideoCodecProfile::Av1Profile0,
    )
    .expect("configuration");
    let mut encoder =
        VaapiAv1EncoderSession::open(selection.render_node(), selection.entrypoint(), config)
            .expect("encoder");

    let (canvas_y, canvas_uv) = build_desktop_canvas(WIDTH, CANVAS_HEIGHT);
    let mut parser = Parser::default();
    let mut sizes = Vec::with_capacity(TOTAL_FRAMES);
    let mut q_indices = Vec::with_capacity(TOTAL_FRAMES);
    let mut min_q_indices = Vec::with_capacity(TOTAL_FRAMES);
    let mut delta_q_flags = Vec::with_capacity(TOTAL_FRAMES);
    let mut scroll_y = 0_usize;

    for i in 0..TOTAL_FRAMES {
        let is_scrolling = i < 60 || (150..240).contains(&i) || i >= 300;
        if is_scrolling && i > 0 {
            scroll_y = (scroll_y + 24) % HEIGHT;
        }
        let force_keyframe = i == 0 || i == STATIC_KEYFRAME_INDEX;
        let submitted_min_q = encoder.rate_control.effective_min_qindex(force_keyframe);
        let input = encoder
            .acquire_input_surface()
            .expect("available input surface");
        {
            let surface: &libva::Surface<()> = input.borrow();
            let mut image = libva::Image::derive_from(surface, (WIDTH as u32, HEIGHT as u32))
                .expect("map NV12");
            assert_eq!(image.image().format.fourcc, libva::VA_FOURCC_NV12);
            let pitch = image.image().pitches[0] as usize;
            let offset = image.image().offsets[0] as usize;
            let uv_pitch = image.image().pitches[1] as usize;
            let uv_offset = image.image().offsets[1] as usize;
            let data = image.as_mut();
            let uv_scroll = (scroll_y / 2) * 2;
            for y in 0..HEIGHT {
                let src_row = (scroll_y + y) * WIDTH;
                data[offset + y * pitch..offset + y * pitch + WIDTH]
                    .copy_from_slice(&canvas_y[src_row..src_row + WIDTH]);
            }
            for y in 0..HEIGHT / 2 {
                let src_row = (uv_scroll / 2 + y) * WIDTH;
                data[uv_offset + y * uv_pitch..uv_offset + y * uv_pitch + WIDTH]
                    .copy_from_slice(&canvas_uv[src_row..src_row + WIDTH]);
            }
            // During active bursts, animate a bounded 1024x768 embedded media/chart widget
            // with deterministic moving high-contrast stripes and gradients so active scroll
            // bursts genuinely demand ~22..27 Mbps at Q=24 without introducing random noise
            // that exceeds 30 Mbps.
            if is_scrolling {
                let pane_x0: usize = 2192;
                let pane_x1: usize = 3216;
                let pane_y0: usize = 256;
                let pane_y1: usize = 1024;
                for y in pane_y0..pane_y1 {
                    let row = offset + y * pitch;
                    let dy = y - pane_y0;
                    for x in pane_x0..pane_x1 {
                        let dx = x - pane_x0;
                        let wave =
                            ((dx.wrapping_mul(3) + dy.wrapping_mul(5) + i * 19) & 0xff) as u8;
                        let checker = ((((dx + i * 5) / 4) ^ ((dy + i * 3) / 4)) & 1) as u8;
                        data[row + x] = if checker != 0 {
                            48 + (wave / 2)
                        } else {
                            112 + (wave / 2)
                        };
                    }
                }
            }
        }
        let timestamp = i as u64 * 1_000_000_000 / u64::from(FPS);
        encoder
            .encode(input, timestamp, force_keyframe)
            .expect("encode");
        let deadline = Instant::now() + Duration::from_secs(1);
        let output = loop {
            if let Some(output) = encoder.poll().expect("poll") {
                break output;
            }
            assert!(Instant::now() < deadline, "AV1 desktop frame {i} timed out");
            std::thread::yield_now();
        };
        assert_eq!(output.is_keyframe, force_keyframe);
        let (base_q_idx, delta_q_present) = extract_quant_info(&mut parser, &output.bitstream);
        sizes.push(output.bitstream.len());
        q_indices.push(base_q_idx);
        min_q_indices.push(submitted_min_q);
        delta_q_flags.push(delta_q_present);
    }

    let mut worst_1s_bits = 0_u64;
    for frames in sizes.windows(FPS as usize) {
        let bits = frames.iter().sum::<usize>() as u64 * 8;
        worst_1s_bits = worst_1s_bits.max(bits);
    }

    let mut active_q: Vec<u8> = (160..240).chain(310..360).map(|i| q_indices[i]).collect();
    active_q.sort_unstable();
    let median_active_q = active_q[active_q.len() / 2];

    let mut active_min_q: Vec<u32> = (160..240)
        .chain(310..360)
        .map(|i| min_q_indices[i])
        .collect();
    active_min_q.sort_unstable();
    let median_active_min_q = active_min_q[active_min_q.len() / 2];

    let active_bytes: usize = (160..240).chain(310..360).map(|i| sizes[i]).sum();
    let active_frames = (240 - 160) + (360 - 310);
    let active_bps = (active_bytes as f64 * 8.0 * f64::from(FPS)) / active_frames as f64;
    let active_utilization = active_bps / bitrate_bps as f64;
    let static_kf_q = q_indices[STATIC_KEYFRAME_INDEX];
    let static_kf_min_q = min_q_indices[STATIC_KEYFRAME_INDEX];
    let static_kf_bytes = sizes[STATIC_KEYFRAME_INDEX];
    let uses_delta_q = delta_q_flags[STATIC_KEYFRAME_INDEX];

    eprintln!(
        "desktop bimodal bitrate={bitrate_bps} worst_1s_bits={worst_1s_bits} \
         median_active_min_q={median_active_min_q} median_active_q={median_active_q} \
         static_kf_min_q={static_kf_min_q} static_kf_q={static_kf_q} \
         delta_q_present={uses_delta_q} static_kf_bytes={static_kf_bytes} \
         active_utilization={active_utilization:.3}"
    );

    assert!(
        worst_1s_bits <= bitrate_bps,
        "desktop bimodal {bitrate_bps} bps: worst 1s {worst_1s_bits} exceeds {bitrate_bps}"
    );
    if enforce_high_bitrate_targets {
        assert!(
            median_active_min_q <= 75,
            "desktop bimodal {bitrate_bps} bps: median active min_qindex {median_active_min_q} > 75"
        );
        assert!(
            static_kf_min_q <= 80,
            "desktop bimodal {bitrate_bps} bps: static keyframe min_qindex {static_kf_min_q} > 80"
        );
        if !uses_delta_q {
            assert!(
                median_active_q <= 75,
                "desktop bimodal {bitrate_bps} bps: median active base_q_idx {median_active_q} > 75"
            );
            assert!(
                static_kf_q <= 80,
                "desktop bimodal {bitrate_bps} bps: static keyframe base_q_idx {static_kf_q} > 80"
            );
        } else {
            // Mesa / AMD VCN 5.0 keeps frame-header base_q_idx at cros-codecs' midpoint
            // `(min_q + 255) / 2` and modulates per-superblock QP via `delta_q_present = 1`.
            assert!(
                u32::from(median_active_q) <= (75 + 255) / 2,
                "desktop bimodal {bitrate_bps} bps: median active base_q_idx {median_active_q} exceeds midpoint bound"
            );
            assert!(
                u32::from(static_kf_q) <= (80 + 255) / 2,
                "desktop bimodal {bitrate_bps} bps: static keyframe base_q_idx {static_kf_q} exceeds midpoint bound"
            );
        }
        assert!(
            active_utilization >= 0.70,
            "desktop bimodal {bitrate_bps} bps: active utilization {active_utilization:.3} < 0.70"
        );
    }
}

fn build_desktop_canvas(width: usize, height: usize) -> (Vec<u8>, Vec<u8>) {
    // Clean 6x8 monochrome glyph bitmaps rendered at 2x (12x16 px) for realistic 4K UI text.
    const GLYPHS: [[u8; 8]; 8] = [
        [0x1e, 0x33, 0x33, 0x3f, 0x33, 0x33, 0x33, 0x00], // A
        [0x3f, 0x30, 0x30, 0x3e, 0x30, 0x30, 0x3f, 0x00], // E
        [0x3f, 0x30, 0x30, 0x3e, 0x30, 0x30, 0x30, 0x00], // F
        [0x33, 0x33, 0x33, 0x3f, 0x33, 0x33, 0x33, 0x00], // H
        [0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x3f, 0x00], // L
        [0x1e, 0x33, 0x33, 0x33, 0x33, 0x33, 0x1e, 0x00], // O
        [0x3f, 0x0c, 0x0c, 0x0c, 0x0c, 0x0c, 0x0c, 0x00], // T
        [0x1e, 0x33, 0x30, 0x30, 0x30, 0x33, 0x1e, 0x00], // C
    ];

    let mut y_plane = vec![26_u8; width * height];
    let mut uv_plane = vec![128_u8; width * (height / 2)];

    for y in 0..height {
        let row = y * width;
        let in_grid_h = y % 270 < 2;
        let line_idx = y / 32;
        let line_y = y % 32;
        let blank_line = line_idx % 9 == 8;
        let indent_chars = (line_idx % 4) * 3;
        let line_len_chars = 24 + ((line_idx * 17) % 62);

        for x in 0..width {
            let in_grid_v =
                x == 420 || x == 421 || x == 2160 || x == 2161 || x == 3240 || x == 3241;
            if in_grid_h || in_grid_v {
                y_plane[row + x] = 92;
                continue;
            }
            if x < 420 {
                // Sidebar file-tree rows.
                if (6..22).contains(&line_y) && (32..320).contains(&x) && !blank_line {
                    let item_len = 96 + ((line_idx * 29) % 180);
                    if x < 32 + item_len {
                        let cell_x = (x - 32) / 14;
                        let gx = ((x - 32) % 14) / 2;
                        let gy = (line_y - 6) / 2;
                        if gx < 6 && ((cell_x + line_idx) % 7 != 0) {
                            let glyph = GLYPHS[(line_idx + cell_x * 3) % GLYPHS.len()];
                            if ((glyph[gy] >> (5 - gx)) & 1) != 0 {
                                y_plane[row + x] = 212;
                            }
                        }
                    }
                }
                continue;
            }
            if x >= 3242 {
                // Right inspector cards with clean borders, progress bars, and crisp trend line.
                let local_x = x - 3242;
                let card_y = y % 270;
                if (24..246).contains(&card_y) && (28..570).contains(&local_x) {
                    let is_border = card_y == 24
                        || card_y == 245
                        || local_x == 28
                        || local_x == 569
                        || card_y == 72;
                    let wave = 156
                        + ((((local_x / 6).wrapping_mul(11) + (y / 270) * 19) % 56) as isize - 28);
                    let on_wave =
                        (card_y as isize).abs_diff(wave) <= 1 && card_y > 88 && card_y < 228;
                    if is_border {
                        y_plane[row + x] = 136;
                    } else if on_wave {
                        y_plane[row + x] = 228;
                    } else if (40..54).contains(&card_y) && (48..320).contains(&local_x) {
                        y_plane[row + x] = 188;
                    } else {
                        y_plane[row + x] = 36;
                    }
                }
                continue;
            }

            // Two main code/document columns: crisp high-contrast synthetic text glyphs.
            let pane_x = if x < 2160 { x - 422 } else { x - 2162 };
            if blank_line || !(6..22).contains(&line_y) || pane_x < 48 {
                continue;
            }
            let char_idx = (pane_x - 48) / 14;
            let sub_x = (pane_x - 48) % 14;
            if char_idx < indent_chars || char_idx >= indent_chars + line_len_chars || sub_x >= 12 {
                continue;
            }
            let word_gap = (char_idx.wrapping_add(line_idx * 5)) % 8 == 7;
            if word_gap {
                continue;
            }
            let glyph = GLYPHS[(line_idx * 7 + char_idx * 13) % GLYPHS.len()];
            let gx = sub_x / 2;
            let gy = (line_y - 6) / 2;
            if ((glyph[gy] >> (5 - gx)) & 1) != 0 {
                y_plane[row + x] = if (char_idx / 8) % 3 == 0 { 235 } else { 205 };
            }
        }
    }

    // Subtle syntax-highlighting chroma bands in UV plane (NV12 interleaved U, V).
    for y in 0..height / 2 {
        let row = y * width;
        let line_idx = (y * 2) / 32;
        let (u_val, v_val) = match line_idx % 4 {
            0 => (116_u8, 148_u8),
            1 => (144_u8, 118_u8),
            2 => (124_u8, 136_u8),
            _ => (136_u8, 128_u8),
        };
        for pair in 0..width / 2 {
            let x = pair * 2;
            uv_plane[row + x] = u_val;
            uv_plane[row + x + 1] = v_val;
        }
    }

    (y_plane, uv_plane)
}

fn extract_quant_info(parser: &mut Parser, bitstream: &[u8]) -> (u8, bool) {
    let mut offset = 0usize;
    let mut frame_header = None;
    while offset < bitstream.len() {
        let action = parser
            .read_obu(&bitstream[offset..])
            .expect("encoded OBU should parse");
        match action {
            ObuAction::Drop(bytes_used) => offset += bytes_used as usize,
            ObuAction::Process(obu) => {
                let bytes_used = obu.bytes_used;
                match parser
                    .parse_obu(obu)
                    .expect("encoded OBU payload should parse")
                {
                    ParsedObu::FrameHeader(header) => frame_header = Some(header),
                    ParsedObu::Frame(frame) => {
                        parser
                            .ref_frame_update(&frame.header)
                            .expect("ref frame update");
                        frame_header = Some(frame.header);
                    }
                    _ => {}
                }
                offset += bytes_used;
            }
        }
    }
    let header = frame_header.expect("access unit should contain a frame header");
    if header.obu_header.obu_type == ObuType::FrameHeader {
        parser.ref_frame_update(&header).expect("ref frame update");
    }
    (
        u8::try_from(header.quantization_params.base_q_idx).unwrap_or(u8::MAX),
        header.quantization_params.delta_q_present,
    )
}

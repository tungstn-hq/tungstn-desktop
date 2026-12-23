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
    for (second, frames) in sizes.chunks_exact(60).enumerate() {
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

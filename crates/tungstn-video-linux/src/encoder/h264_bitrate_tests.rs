use super::*;
use std::{borrow::Borrow, time::Instant};

// Synthetic content only. Run explicitly on a VA-API host; normal tests do not touch a GPU.
#[test]
#[ignore = "requires a VA-API encoder; exercises bitrate changes with synthetic 4K frames"]
fn hardware_bitrate_limits_preserve_every_frame() {
    check_bitrate_limits(false);
}

#[test]
#[ignore = "requires a VA-API encoder; exercises abrupt synthetic 4K scene changes"]
fn hardware_scene_changes_respect_bitrate_limits() {
    check_bitrate_limits(true);
}

fn check_bitrate_limits(scene_changes: bool) {
    let report = crate::probe_vaapi_encoder_capabilities();
    let selection = report
        .preferred_h264_encoder()
        .expect("VA-API H.264 encoder");
    let config = VaapiH264EncoderConfig::new(
        3840,
        2160,
        60,
        50_000_000,
        VideoCodecProfile::H264ConstrainedBaseline,
    )
    .expect("configuration");
    let mut encoder =
        VaapiH264EncoderSession::open(selection.render_node(), selection.entrypoint(), config)
            .expect("encoder");
    let mut attributes = [
        libva::VAConfigAttribType::VAConfigAttribMaxFrameSize,
        libva::VAConfigAttribType::VAConfigAttribFrameSizeToleranceSupport,
        libva::VAConfigAttribType::VAConfigAttribRateControl,
    ]
    .map(|type_| libva::VAConfigAttrib { type_, value: 0 });
    encoder
        .display()
        .get_config_attributes(
            libva::VAProfile::VAProfileH264ConstrainedBaseline,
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
        "device={} scene_changes={scene_changes} bitrate attributes={attributes:?}",
        selection.render_node().display()
    );

    let patterns: Vec<Vec<u8>> = (1..=4_u32)
        .map(|seed| {
            let mut state = seed;
            (0..3840 * 2160)
                .map(|_| {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    96 + (state as u8 & 63)
                })
                .collect()
        })
        .collect();
    let started = Instant::now();
    let mut sizes = Vec::new();
    let mut stream = Vec::new();
    for i in 0..360_usize {
        if i == 120 || i == 240 {
            encoder
                .tune(if i == 120 { 25_000_000 } else { 50_000_000 }, 60)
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
            let data = image.as_mut();
            data.fill(128);
            if !scene_changes || i % 120 >= 30 {
                for y in 0..2160 {
                    data[offset + y * pitch..offset + y * pitch + 3840]
                        .copy_from_slice(&patterns[i % patterns.len()][y * 3840..(y + 1) * 3840]);
                }
            }
        }
        let timestamp = i as u64 * 1_000_000_000 / 60;
        encoder
            .encode(input, timestamp, i == 0 || i == 180)
            .expect("encode");
        encoder.drain().expect("complete submitted input");
        let output = encoder
            .poll()
            .expect("poll")
            .expect("output for every input");
        assert_eq!(output.timestamp_ns, timestamp);
        assert_eq!(output.is_keyframe, i == 0 || i == 180);
        assert!(encoder.poll().expect("poll empty").is_none());
        sizes.push(output.bitstream.len());
        stream.extend_from_slice(&output.bitstream);
    }
    eprintln!("360 frames completed in {:?}", started.elapsed());
    for (second, frames) in sizes.as_chunks::<60>().0.iter().enumerate() {
        eprintln!(
            "second={second} payload_bps={} max_frame_bytes={}",
            frames.iter().sum::<usize>() * 8,
            frames.iter().max().expect("frames")
        );
    }
    // Check every one-second window, including the bitrate transitions and IDR.
    // Compare against the requested budget integrated over the same frames.
    for (first, frames) in sizes.windows(60).enumerate() {
        let budget: u64 = (first..first + 60)
            .map(|i| {
                if (120..240).contains(&i) {
                    25_000_000
                } else {
                    50_000_000
                }
            })
            .sum::<u64>()
            / 60;
        let actual = frames.iter().sum::<usize>() as u64 * 8;
        assert!(
            actual <= budget,
            "window {first}: {actual} bits exceeds {budget}-bit budget"
        );
    }
    if let Some(path) = std::env::var_os("TUNGSTN_H264_BITRATE_TEST_DUMP") {
        let path = std::path::PathBuf::from(path).with_extension(if scene_changes {
            "scene.h264"
        } else {
            "noise.h264"
        });
        std::fs::write(path, stream).expect("write synthetic elementary stream");
    }
}

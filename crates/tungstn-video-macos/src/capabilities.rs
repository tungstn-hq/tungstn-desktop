//! Encoder-only preflight. Never enumerates screens or requests Screen Recording permission.

use crate::{
    MacCaptureError, check_status,
    encoder::{EncoderConfig, EncoderOutput, codec_type},
    encoder_backend::Encoder,
    surfaces::{SurfacePool, fill_probe},
};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType,
};
use objc2_video_toolbox::{
    VTCopyVideoEncoderList, kVTVideoEncoderList_CodecType,
    kVTVideoEncoderList_IsHardwareAccelerated,
};
use std::{
    ptr::{self, NonNull},
    sync::{Arc, atomic::Ordering},
};
use tungstn_media::codec::EncoderSession;
use tungstn_media::{CodecConfigEpoch, VideoCodec, VideoResolution, encoded_frame_channel};

#[derive(Clone, Debug, Default)]
pub struct MacEncoderCapabilities {
    pub capture_supported: bool,
    pub detected_hardware: Vec<VideoCodec>,
    pub usable_hardware: Vec<VideoCodec>,
}

impl MacEncoderCapabilities {
    pub fn publishable_hardware(&self) -> impl Iterator<Item = VideoCodec> + '_ {
        // AV1 local output validation is implemented, but no macOS hardware encoder has passed
        // the encrypted interoperability gate in native-rust-macos-screen-sharing-plan.md yet.
        // Do not turn future positive device detection into an unqualified product promise.
        self.usable_hardware
            .iter()
            .copied()
            .filter(|codec| *codec == VideoCodec::H264)
    }
}

pub fn probe_encoder_capabilities() -> MacEncoderCapabilities {
    let capture_supported = objc2::available!(macos = 12.3);
    let detected_hardware = detected_encoders().unwrap_or_default();
    let usable_hardware = detected_hardware
        .iter()
        .copied()
        .filter(|codec| probe_output(*codec).is_ok())
        .collect();
    MacEncoderCapabilities {
        capture_supported,
        detected_hardware,
        usable_hardware,
    }
}

#[allow(
    unsafe_code,
    reason = "read VideoToolbox's retained typed encoder inventory through checked CF downcasts"
)]
fn detected_encoders() -> Result<Vec<VideoCodec>, MacCaptureError> {
    let mut list: *const CFArray = ptr::null();
    // SAFETY: initialized CFArray out slot; Copy returns a +1 reference and accepts null options.
    check_status("encoder inventory", unsafe {
        VTCopyVideoEncoderList(None, NonNull::from(&mut list))
    })?;
    let list = NonNull::new(list.cast_mut()).ok_or(MacCaptureError::EncoderUnavailable)?;
    // SAFETY: own the +1 array, whose documented members are CF dictionaries with CF values.
    let list = unsafe { CFRetained::from_raw(list) };
    // SAFETY: VTCopyVideoEncoderList documents an array of encoder attribute dictionaries.
    let list = unsafe { list.cast_unchecked::<CFDictionary<CFString, CFType>>() };
    let mut codecs = Vec::new();
    for entry in list {
        // SAFETY: exported immutable keys; runtime downcasts validate each returned CF value.
        let hardware =
            unsafe { entry.get(kVTVideoEncoderList_IsHardwareAccelerated) }.is_some_and(|value| {
                value
                    .downcast_ref::<CFBoolean>()
                    .is_some_and(CFBoolean::as_bool)
            });
        if !hardware {
            continue;
        }
        // SAFETY: CodecType is documented as a CFNumber, checked below before extraction.
        let value = unsafe { entry.get(kVTVideoEncoderList_CodecType) };
        let value = value
            .as_ref()
            .and_then(|value| value.downcast_ref::<CFNumber>())
            .and_then(CFNumber::as_i64);
        for codec in [VideoCodec::H264, VideoCodec::Av1] {
            if value == Some(i64::from(codec_type(codec)?)) && !codecs.contains(&codec) {
                codecs.push(codec);
            }
        }
    }
    Ok(codecs)
}

fn probe_output(codec: VideoCodec) -> Result<(), MacCaptureError> {
    let (frames, _receiver) = encoded_frame_channel(4).expect("nonzero probe capacity");
    let output = Arc::new(EncoderOutput::new(frames));
    let resolution = VideoResolution::new(1280, 720).expect("probe dimensions");
    let mut encoder = Encoder::open(
        EncoderConfig {
            codec,
            resolution,
            bitrate_bps: 4_000_000,
            fps_millihertz: 30_000,
        },
        output.clone(),
        CodecConfigEpoch::INITIAL,
    )?;
    let pool = SurfacePool::new(resolution)?;
    let buffer = pool
        .allocate(&encoder)?
        .ok_or(MacCaptureError::EncoderUnavailable)?;
    fill_probe(&buffer)?;
    for (timestamp, key) in [(1_000_000, true), (1_033_333, false)] {
        if !encoder.encode(&buffer, timestamp, key)? {
            return Err(MacCaptureError::EncoderUnavailable);
        }
        encoder.complete()?;
    }
    if output
        .error
        .lock()
        .expect("probe error mutex poisoned")
        .is_some()
        || output.stats.encoded.load(Ordering::Acquire) != 2
        || output.stats.keyframes.load(Ordering::Acquire) != 1
    {
        return Err(MacCaptureError::EncoderUnavailable);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_av1_output_alone_does_not_satisfy_hardware_interoperability_qualification() {
        let capabilities = MacEncoderCapabilities {
            capture_supported: true,
            detected_hardware: vec![VideoCodec::H264, VideoCodec::Av1],
            usable_hardware: vec![VideoCodec::H264, VideoCodec::Av1],
        };
        assert_eq!(
            capabilities.publishable_hardware().collect::<Vec<_>>(),
            [VideoCodec::H264]
        );
    }

    #[test]
    #[ignore = "requires a real VideoToolbox AV1 hardware encoder; does not qualify encrypted interoperability"]
    fn hardware_av1_produces_valid_key_and_delta_samples() {
        probe_output(VideoCodec::Av1).expect("hardware AV1 probe");
    }

    #[test]
    #[ignore = "requires real macOS VideoToolbox hardware; run explicitly on the capture host"]
    fn hardware_h264_produces_valid_key_and_delta_samples() {
        probe_output(VideoCodec::H264).expect("hardware H.264 probe");
    }

    #[test]
    #[ignore = "requires the selected hardware encoder; validates quiet-source output and live rate changes"]
    fn hardware_h264_delivers_each_quiet_frame_without_eos_or_following_input() {
        use std::time::Duration;
        use tungstn_media::EncodedFrameType;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("test runtime");
        let (frames, mut receiver) = encoded_frame_channel(4).expect("capacity");
        let output = Arc::new(EncoderOutput::new(frames));
        let resolution = VideoResolution::new(1280, 720).expect("resolution");
        let mut encoder = Encoder::open(
            EncoderConfig {
                codec: VideoCodec::H264,
                resolution,
                bitrate_bps: 4_000_000,
                fps_millihertz: 60_000,
            },
            output.clone(),
            CodecConfigEpoch::INITIAL,
        )
        .expect("selected hardware encoder");
        let surfaces = SurfacePool::new(resolution).expect("surface pool");
        for (timestamp, fps, force) in [
            (1_000_000, 60_000, true),
            (2_000_000, 30_000, false),
            (3_000_000, 59_940, true),
        ] {
            encoder.set_rate(2_000_000, fps).expect("live rate update");
            let frame = surfaces.allocate(&encoder).expect("pool").expect("frame");
            fill_probe(&frame).expect("probe pixels");
            assert!(encoder.encode(&frame, timestamp, force).expect("admission"));
            drop(frame); // The accepted encoder input must own its storage.
            let unit = runtime.block_on(async {
                tokio::time::timeout(Duration::from_secs(2), receiver.recv())
                    .await
                    .expect("quiet input did not produce output")
                    .expect("encoder output channel")
            });
            assert_eq!(unit.timestamp().as_micros(), timestamp);
            assert_eq!(
                unit.frame_type(),
                if force {
                    EncodedFrameType::Key
                } else {
                    EncodedFrameType::Delta
                }
            );
            // A barrier must keep the session reusable for the following input.
            encoder.complete().expect("nonterminal completion");
        }
        assert_eq!(output.stats.pending.load(Ordering::Acquire), 0);
    }

    #[cfg(feature = "ffmpeg-videotoolbox")]
    #[test]
    #[ignore = "requires TUNGSTN_MACOS_ENCODER=ffmpeg and real hardware; exercises native rate-control drops"]
    fn hardware_ffmpeg_rate_control_drops_preserve_reference_chain() {
        use std::time::{Duration, Instant};
        use tungstn_media::EncodedFrameType;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("test runtime");
        let (frames, mut receiver) = encoded_frame_channel(4).expect("capacity");
        let output = Arc::new(EncoderOutput::new(frames));
        let resolution = VideoResolution::new(1280, 720).expect("resolution");
        let mut encoder = Encoder::open(
            EncoderConfig {
                codec: VideoCodec::H264,
                resolution,
                bitrate_bps: 10_000,
                fps_millihertz: 60_000,
            },
            output.clone(),
            CodecConfigEpoch::INITIAL,
        )
        .expect("selected hardware encoder");
        assert_eq!(encoder.implementation_id(), "ffmpeg.h264_videotoolbox");
        let surfaces = SurfacePool::new(resolution).expect("surface pool");
        let frame = surfaces.allocate(&encoder).expect("pool").expect("frame");
        fill_probe(&frame).expect("synthetic pixels");
        let started = Instant::now();
        let mut keys = 0;
        let mut deltas = 0;
        for index in 0..180 {
            let deadline = started + Duration::from_micros(index * 1_000_000 / 60);
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
            let before = output.stats.delivered.load(Ordering::Acquire);
            assert!(
                encoder
                    .encode(&frame, 1_000_000 + index * 1_000_000 / 60, index == 0)
                    .expect("admission")
            );
            encoder.complete().expect("input completion");
            assert_eq!(output.stats.pending.load(Ordering::Acquire), 0);
            if output.stats.delivered.load(Ordering::Acquire) > before {
                let unit = runtime.block_on(async {
                    tokio::time::timeout(Duration::from_secs(1), receiver.recv())
                        .await
                        .expect("completed output")
                        .expect("open output channel")
                });
                match unit.frame_type() {
                    EncodedFrameType::Key => keys += 1,
                    EncodedFrameType::Delta => deltas += 1,
                }
            }
        }
        let dropped = output.stats.dropped.load(Ordering::Acquire);
        eprintln!("rate_control frames=180 keys={keys} deltas={deltas} dropped={dropped}");
        assert!(
            dropped > 0,
            "fixture must exercise native rate-control drops"
        );
        assert_eq!(
            keys, 1,
            "native input drops must not cause unsolicited recovery keys"
        );
        assert!(
            deltas > 0,
            "reference chain must continue after native drops"
        );
        assert_eq!(keys + deltas + dropped, 180);
    }

    #[test]
    #[ignore = "requires real VideoToolbox hardware; synthetic buffers only, no screen capture"]
    fn hardware_encoder_pool_is_bounded_reusable_and_tracks_rate_changes() {
        let (frames, _receiver) = encoded_frame_channel(4).expect("capacity");
        let resolution = VideoResolution::new(1728, 1116).expect("resolution");
        let mut encoder = Encoder::open(
            EncoderConfig {
                codec: VideoCodec::H264,
                resolution,
                bitrate_bps: 8_000_000,
                fps_millihertz: 60_000,
            },
            Arc::new(EncoderOutput::new(frames)),
            CodecConfigEpoch::INITIAL,
        )
        .expect("hardware encoder");
        let pool = SurfacePool::new(resolution).expect("snapshot transfer");
        for fps in [60_000, 30_000, 59_940, 60_000] {
            encoder.set_rate(8_000_000, fps).expect("rate change");
            let mut held = Vec::new();
            for _ in 0..crate::metrics::MAX_IN_FLIGHT + 2 {
                held.push(
                    pool.allocate(&encoder)
                        .expect("native allocation")
                        .expect("within budget"),
                );
            }
            assert!(
                pool.allocate(&encoder)
                    .expect("bounded allocation")
                    .is_none()
            );
            for _ in 0..20 {
                drop(held.pop());
                held.push(
                    pool.allocate(&encoder)
                        .expect("recycled allocation")
                        .expect("released slot reusable"),
                );
            }
        }
    }

    #[test]
    #[ignore = "requires real H.264 hardware; synthetic transfer/encode throughput, not live FPS qualification"]
    fn hardware_h264_sustains_bounded_synthetic_transfer_and_encoding() {
        use std::time::{Duration, Instant};
        use tungstn_media::{EncodedFrameType, ScreenShareStageTiming};
        const FRAME_COUNT: u64 = 300;
        let (frames, mut receiver) = encoded_frame_channel(4).expect("capacity");
        let output = Arc::new(EncoderOutput::new(frames));
        let resolution = VideoResolution::new(1728, 1116).expect("resolution");
        let mut encoder = Encoder::open(
            EncoderConfig {
                codec: VideoCodec::H264,
                resolution,
                bitrate_bps: 8_000_000,
                fps_millihertz: 60_000,
            },
            output.clone(),
            CodecConfigEpoch::INITIAL,
        )
        .expect("hardware encoder");
        assert!(!encoder.implementation_id().is_empty());
        let pool = SurfacePool::new(resolution).expect("transfer session");
        let source = pool
            .allocate(&encoder)
            .expect("source allocation")
            .expect("source budget");
        fill_probe(&source).expect("synthetic source only");
        // Only owned encoded bytes cross this thread boundary, exactly as in the worker.
        let consumer = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("receiver runtime")
                .block_on(async move {
                    let mut last_timestamp = 0;
                    let mut keys = 0;
                    for _ in 0..FRAME_COUNT {
                        let frame = tokio::time::timeout(Duration::from_secs(15), receiver.recv())
                            .await
                            .expect("bounded receive wait")
                            .expect("encoded output");
                        assert_eq!(frame.resolution(), resolution);
                        assert!(frame.timestamp().as_micros() > last_timestamp);
                        last_timestamp = frame.timestamp().as_micros();
                        keys += u64::from(frame.frame_type() == EncodedFrameType::Key);
                    }
                    keys
                })
        });
        let started = Instant::now();
        let mut transfer = ScreenShareStageTiming::default();
        for index in 0..FRAME_COUNT {
            while !output.can_admit() {
                assert!(
                    started.elapsed() < Duration::from_secs(10),
                    "hardware failed to drain"
                );
                std::thread::park_timeout(Duration::from_micros(100));
            }
            let before_transfer = Instant::now();
            let snapshot = pool
                .snapshot(&encoder, &source)
                .expect("native transfer")
                .expect("bounded surface available");
            crate::metrics::record_timing(&mut transfer, before_transfer.elapsed(), 60_000);
            assert!(
                encoder
                    .encode(&snapshot, 1_000_000 + index * 1_000_000 / 60, index == 0)
                    .expect("hardware submission")
            );
            assert!(
                output.stats.pending.load(Ordering::Acquire)
                    <= crate::metrics::MAX_IN_FLIGHT as u64
            );
        }
        encoder.complete().expect("hardware drain");
        let elapsed = started.elapsed();
        let keys = consumer.join().expect("valid ordered output");
        let (submit, completion) = encoder.timings();
        assert_eq!(keys, 1, "one keyframe followed by valid deltas");
        assert_eq!(output.stats.pending.load(Ordering::Acquire), 0);
        assert_eq!(output.stats.encoded.load(Ordering::Acquire), FRAME_COUNT);
        assert_eq!(output.stats.delivered.load(Ordering::Acquire), FRAME_COUNT);
        assert_eq!(output.stats.dropped.load(Ordering::Acquire), 0);
        assert_eq!(submit.samples, FRAME_COUNT);
        assert_eq!(completion.samples, FRAME_COUNT);
        assert!(output.error.lock().expect("error state").is_none());
        eprintln!(
            "encoder={} synthetic_frames={FRAME_COUNT} elapsed_ms={} throughput_fps={:.1} transfer={transfer:?} submit={submit:?} completion={completion:?}",
            encoder.implementation_id(),
            elapsed.as_millis(),
            FRAME_COUNT as f64 / elapsed.as_secs_f64()
        );
        // Opt-in test: deliberately loose ceiling catches stalls, not a CI promise about FPS.
        assert!(
            elapsed < Duration::from_secs(10),
            "sustained synthetic encoding stalled"
        );
    }

    #[test]
    #[ignore = "requires local macOS hardware; inventories encoders without opening screen capture"]
    fn report_local_hardware_capabilities() {
        eprintln!("{:#?}", probe_encoder_capabilities());
    }
}
